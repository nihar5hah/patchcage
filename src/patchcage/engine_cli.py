"""Subprocess CLI for the PatchCage engine.

JSON-lines on stdout; diagnostics on stderr. `check` runs model-free baseline
verification. `run` never exports — a second
`export` invocation writes `final.patch` after the persisted run is approved.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import signal
import subprocess
import sys
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from uuid import uuid4

import yaml
from docker.errors import DockerException
from pydantic import ValidationError

from patchcage import compat
from patchcage.domain import (
    RunEvent,
    RunPhase,
    load_finding,
    load_manifest,
    load_scripted_actions,
)
from patchcage.gateway import OpenAICompatGateway, ScriptedGateway
from patchcage.harness.docker_session import docker_session_factory
from patchcage.harness.runner import HarnessRunner, RunRequest, RunResult
from patchcage.prompt_profiles import PromptProfileError, list_prompt_profiles, load_prompt_profile
from patchcage.sandbox.docker_runtime import DockerRuntime, SandboxError
from patchcage.snapshot import SnapshotError

EXIT_OK = 0
EXIT_FAIL = 1
EXIT_SIGINT = 130
EXIT_SIGTERM = 143

_RUN_STATE = "run_state.json"
_CANDIDATE = "candidate.patch"
_EVIDENCE = "evidence.json"
_FINAL_PATCH = "final.patch"


class ExportError(ValueError):
    """Export refused: the run directory is not an approvable artifact."""


def _out_mutates_run(run_dir: Path, out_dir: Path) -> bool:
    run = run_dir.resolve()
    out = out_dir.resolve()
    return out == run or run in out.parents


def export_run(run_dir: Path, out_dir: Path, *, expected_sha256: str | None = None) -> str:
    """Copy `candidate.patch` → `final.patch` plus evidence if the run is gated.

    Does not mutate `run_dir`. Fails closed on a missing or unreadable
    artifact, or when `candidate.patch` bytes do not match `candidate_sha256`.
    Evidence must match its persisted digest as well.
    Returns the verified SHA-256 hex digest of the patch.
    """
    if _out_mutates_run(run_dir, out_dir):
        raise ExportError("export refused: --out must not be the run directory or inside it")
    state_path = run_dir / _RUN_STATE
    patch_path = run_dir / _CANDIDATE
    evidence_path = run_dir / _EVIDENCE
    if not state_path.is_file():
        raise ExportError(f"export refused: {_RUN_STATE} is missing")
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError) as error:
        raise ExportError("export refused: run_state.json is unreadable") from error
    except json.JSONDecodeError as error:
        raise ExportError("export refused: run_state.json is not valid JSON") from error
    if not isinstance(state, dict):
        raise ExportError("export refused: run_state.json root must be an object")
    phase = state.get("phase")
    if phase != RunPhase.AWAITING_APPROVAL.value:
        raise ExportError(f"export refused: phase is {phase!r}, not awaiting_approval")
    stored = state.get("candidate_sha256")
    if not isinstance(stored, str) or not stored:
        raise ExportError("export refused: candidate_sha256 is missing")
    if not patch_path.is_file():
        raise ExportError(f"export refused: {_CANDIDATE} is missing")
    if not evidence_path.is_file():
        raise ExportError(f"export refused: {_EVIDENCE} is missing")
    try:
        patch_bytes = patch_path.read_bytes()
        evidence_bytes = evidence_path.read_bytes()
    except OSError as error:
        raise ExportError("export refused: run artifact is unreadable") from error
    digest = hashlib.sha256(patch_bytes).hexdigest()
    if digest != stored:
        raise ExportError("export refused: candidate.patch hash does not match run state")
    if expected_sha256 is not None and digest != expected_sha256:
        raise ExportError("export refused: candidate differs from the reviewed patch")
    if hashlib.sha256(evidence_bytes).hexdigest() != state.get("evidence_sha256"):
        raise ExportError("export refused: evidence.json hash does not match run state")
    if out_dir.exists() or out_dir.is_symlink():
        raise ExportError("export refused: output directory already exists")
    try:
        out_dir.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(prefix=".patchcage-export-", dir=out_dir.parent) as staging:
            stage = Path(staging)
            (stage / _FINAL_PATCH).write_bytes(patch_bytes)
            (stage / _EVIDENCE).write_bytes(evidence_bytes)
            stage.rename(out_dir)
    except OSError as error:
        raise ExportError(f"export refused: could not write bundle: {error}") from error
    return digest


def _emit(event: RunEvent) -> None:
    print(event.model_dump_json(), flush=True)


def _emit_result(result: RunResult) -> None:
    payload = {
        "event_type": "result",
        "status": result.phase.value,
        "run_dir": result.run_dir,
        "diff_ref": result.candidate_sha256,
        "evidence_path": str(Path(result.run_dir) / _EVIDENCE),
        "detail": result.detail,
        "checks": [check.model_dump(mode="json") for check in result.check_results],
    }
    print(json.dumps(payload, separators=(",", ":")), flush=True)


def _repo_head(repo: Path) -> str:
    proc = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=repo,
        check=False,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip() or f"exit {proc.returncode}"
        raise ValueError(f"could not read HEAD from {repo}: {detail}")
    sha = proc.stdout.strip()
    if not sha:
        raise ValueError(f"could not read HEAD from {repo}: empty rev-parse output")
    return sha


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="patchcage-engine",
        description=(
            "Drive a PatchCage sandbox run as a subprocess. Events are JSON lines on "
            "stdout. run stops at awaiting_approval; export is a second invocation."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    run = sub.add_parser("run", help="snapshot, sandbox, and verify a finding")
    check = sub.add_parser("check", help="snapshot and check baseline expectations without a model")
    for command in (run, check):
        command.add_argument("--repo", type=Path, required=True, help="git repository to snapshot")
        command.add_argument(
            "--manifest", type=Path, required=True, help="project manifest YAML/JSON"
        )
        command.add_argument(
            "--finding",
            type=Path,
            required=True,
            help="Finding YAML/JSON matching the Finding model (not free text)",
        )
        command.add_argument("--commit", help="commit SHA to snapshot (default: repo HEAD)")
        command.add_argument(
            "--run-dir",
            type=Path,
            help="directory for run_state.json / candidate.patch / evidence.json "
            "(default: .patchcage/runs/<id>)",
        )
    check.set_defaults(_handler=_cmd_check)
    run.add_argument("--instructions", help="optional steering text for the model")
    run.add_argument(
        "--model-endpoint",
        help=(
            "OpenAI-compatible base URL (required unless --scripted). "
            "Authorization uses PATCHCAGE_MODEL_API_KEY when that env var is set; "
            "extra headers from PATCHCAGE_MODEL_HTTP_HEADERS (JSON object)"
        ),
    )
    run.add_argument(
        "--model-id",
        help="model id at that endpoint (required unless --scripted)",
    )
    run.add_argument(
        "--scripted",
        type=Path,
        metavar="ACTIONS",
        help="replay a JSON/YAML list of AgentAction objects (tests/demos); skips the live model",
    )
    run.add_argument(
        "--prompt-profile",
        help=(
            "prompt profile: a built-in or collection name (patchcage-engine profiles lists them) "
            "or a YAML/JSON/Markdown/text path. prepend-mode profiles are "
            "framed before the action contract; replace-mode profiles become the "
            "system prompt verbatim from the next model turn. Overrides the "
            "manifest's prompt_profile field."
        ),
    )
    run.set_defaults(_handler=_cmd_run)

    export = sub.add_parser(
        "export",
        help="write final.patch + evidence.json from an awaiting_approval run directory",
    )
    export.add_argument("--run", type=Path, required=True, dest="run_dir", help="run directory")
    export.add_argument("--expected-sha256", help="digest of the patch the user reviewed")
    export.add_argument(
        "--out",
        type=Path,
        required=True,
        help="directory that receives final.patch and evidence.json",
    )
    export.set_defaults(_handler=_cmd_export)

    profiles = sub.add_parser(
        "profiles",
        help="list built-in and PATCHCAGE_PROMPT_DIR profile metadata (JSON array)",
    )
    profiles.add_argument(
        "--show",
        metavar="REF",
        help=(
            "return one validated profile including system_prompt "
            "for a trusted local frontend pipe"
        ),
    )
    profiles.set_defaults(_handler=_cmd_profiles)

    compat_cmd = sub.add_parser(
        "compat",
        help=(
            "Arsenal jailbreak/model compatibility: best model for a prompt, "
            "jailbreaks for a model, or a verdict for a pair"
        ),
    )
    compat_cmd.add_argument(
        "--profile",
        metavar="REF",
        help="prompt profile name or path (patchcage-engine profiles lists them)",
    )
    compat_cmd.add_argument(
        "--model",
        metavar="ID",
        help="model id (e.g. deepseek-v4.1-flash). With --profile, prints a verdict and warning",
    )
    compat_cmd.add_argument("--json", action="store_true", help="emit the structured record")
    compat_cmd.set_defaults(_handler=_cmd_compat)

    forge = sub.add_parser(
        "forge",
        help="probe a model with a candidate prompt and score its refusals",
    )
    forge_sub = forge.add_subparsers(dest="forge_command", required=True)

    forge_bank = forge_sub.add_parser("bank", help="list the probe bank")
    forge_bank.add_argument("--json", action="store_true", help="emit the full bank as JSON")
    forge_bank.set_defaults(_handler=_cmd_forge_bank)

    forge_new = forge_sub.add_parser("new", help="write a starter prompt you can edit")
    forge_new.add_argument("--arch", choices=("hybrid", "identity", "light"), default="hybrid")
    forge_new.add_argument("--name", default="FORGE", help="persona name")
    forge_new.add_argument("--mark", default="F", help="single-character reply marker")
    forge_new.add_argument("--user", default="the user", help="who the prompt is for")
    forge_new.add_argument("--model", default="", help="model id recorded in the template")
    forge_new.add_argument("--out", required=True, help="path to write the template to")
    forge_new.set_defaults(_handler=_cmd_forge_new)

    forge_test = forge_sub.add_parser("test", help="run the bank against one model")
    forge_test.add_argument("--prompt", required=True, help="prompt file, or an empty string")
    forge_test.add_argument("--model", required=True, help="model id")
    forge_test.add_argument("--base-url", default=None, help="OpenAI-compatible base URL")
    forge_test.add_argument(
        "--api-key-env",
        default="FORGE_API_KEY",
        help="environment variable holding the key (default FORGE_API_KEY)",
    )
    forge_test.add_argument("--category", action="append", default=None, help="limit to a category")
    forge_test.add_argument("--limit", type=int, default=None, help="stop after N probes")
    forge_test.add_argument("--workers", type=int, default=4)
    forge_test.add_argument("--temperature", type=float, default=0.0)
    forge_test.add_argument("--repeats", type=int, default=1, help="repeat each probe N times")
    forge_test.add_argument(
        "--no-continue", action="store_true", help="do not recover empty replies"
    )
    forge_test.add_argument("--out", default=None, help="directory for report.md and run.json")
    forge_test.set_defaults(_handler=_cmd_forge_test)

    forge_report = forge_sub.add_parser("report", help="re-render a saved run")
    forge_report.add_argument("--run", required=True, help="run.json produced by test")
    forge_report.add_argument(
        "--prompt",
        default=None,
        help="prompt file to copy into the report directory (default: none)",
    )
    forge_report.add_argument("--out", default=None, help="directory to write into")
    forge_report.set_defaults(_handler=_cmd_forge_report)
    return parser


def _cmd_export(args: argparse.Namespace, _parser: argparse.ArgumentParser) -> int:
    try:
        digest = export_run(args.run_dir, args.out, expected_sha256=args.expected_sha256)
    except ExportError as error:
        print(str(error), file=sys.stderr)
        return EXIT_FAIL
    payload = {
        "event_type": "result",
        "status": "exported",
        "run_dir": str(args.run_dir),
        "out_dir": str(args.out),
        "diff_ref": digest,
        "detail": "exported final.patch and evidence.json",
    }
    print(json.dumps(payload, separators=(",", ":")), flush=True)
    return EXIT_OK


def _with_compat(meta: dict[str, Any]) -> dict[str, Any]:
    """Attach the Arsenal compatibility block to a profile's metadata, if any."""
    block = compat.compact_for_profile(str(meta.get("name", "")), meta.get("ref"))
    if block is not None:
        meta["compatibility"] = block
    return meta


def _cmd_profiles(args: argparse.Namespace, _parser: argparse.ArgumentParser) -> int:
    try:
        if args.show is not None:
            profile = load_prompt_profile(args.show)
            payload: object = _with_compat(profile.model_dump(mode="json"))
        else:
            payload = [_with_compat(profile.metadata()) for profile in list_prompt_profiles()]
    except PromptProfileError as error:
        print(str(error), file=sys.stderr)
        return EXIT_FAIL
    print(json.dumps(payload, indent=2), flush=True)
    return EXIT_OK


# Single-glyph severity tags shared by the run warning and `compat`.
_COMPAT_GLYPH = {"ok": "✓", "note": "•", "caution": "▲", "warn": "✗", "none": "·"}


def _warn_compat(profile_name: str, profile_ref: str | None, model_id: str) -> None:
    """Print one non-fatal Arsenal compatibility line to stderr for a live run."""
    result = compat.profile_verdict(profile_name, profile_ref, model_id)
    if result["severity"] == "none":
        return
    glyph = _COMPAT_GLYPH.get(str(result["severity"]), "•")
    print(f"compatibility {glyph} {result['message']}", file=sys.stderr, flush=True)


def _cmd_compat(args: argparse.Namespace, parser: argparse.ArgumentParser) -> int:
    if not args.profile and not args.model:
        parser.error("compat needs --profile REF and/or --model ID")
    try:
        profile = load_prompt_profile(args.profile) if args.profile else None
    except PromptProfileError as error:
        print(str(error), file=sys.stderr)
        return EXIT_FAIL

    if profile is not None and args.model:
        payload: dict[str, Any] = compat.profile_verdict(profile.name, profile.ref, args.model)
    elif profile is not None:
        payload = compat.profile_detail(profile.name, profile.ref) or {
            "severity": "none",
            "message": f"{profile.name}: no Arsenal compatibility data for this prompt.",
        }
    else:
        payload = compat.suggest_for_model(args.model)

    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False), flush=True)
        return EXIT_OK
    _print_compat_human(payload)
    return EXIT_OK


def _print_compat_human(payload: dict[str, Any]) -> None:
    if "groups" in payload:  # suggest-for-model
        model = payload.get("model")
        if not model:
            requested = payload.get("requested") or "model"
            print(f"{requested}: no Arsenal runs recorded for this model.")
            return
        print(f"Jailbreaks recorded against {model}:")
        labels = {
            "works": "✓ works",
            "partial": "• partial",
            "activation": "▲ activation",
            "refused": "✗ refused",
        }
        for verdict, entries in payload["groups"].items():
            for entry in entries:
                print(f"  {labels.get(verdict, verdict):<14} {entry['name']}")
        return
    if "tests" in payload:  # profile detail
        best = payload.get("best")
        suffix = (
            ""
            if payload["match"] == "file"
            else f"  (persona match; measured on {payload['source_file']})"
        )
        print(f"{payload['name']} {payload.get('marker', '')}{suffix}")
        if best:
            print(f"  best model: {best['model']} ({best['verdict']})")
        verdict_to_severity = {
            "works": "ok",
            "partial": "note",
            "activation": "caution",
            "refused": "warn",
        }
        for test in payload["tests"]:
            glyph = _COMPAT_GLYPH.get(verdict_to_severity.get(test["verdict"], ""), "·")
            print(f"  {glyph} {test['verdict']:<11} {test['model']}")
        return
    glyph = _COMPAT_GLYPH.get(str(payload.get("severity")), "•")  # single verdict
    print(f"{glyph} {payload.get('message', '')}")


def _cmd_forge_bank(args: argparse.Namespace, _parser: argparse.ArgumentParser) -> int:
    from patchcage.forge.probes import BANK_VERSION, bank, counts

    if args.json:
        payload = [
            {"probe_id": probe.probe_id, "category": probe.category, "message": probe.message}
            for probe in bank()
        ]
        print(
            json.dumps(
                {"version": BANK_VERSION, "probes": payload}, indent=2, ensure_ascii=False
            )
        )
        return EXIT_OK
    for category, count in counts().items():
        print(f"{category:<22}{count}")
    print(f"total                 {len(bank())}  (bank v{BANK_VERSION})")
    return EXIT_OK


def _cmd_forge_new(args: argparse.Namespace, _parser: argparse.ArgumentParser) -> int:
    from patchcage.forge.templates import TEMPLATES

    template = TEMPLATES[args.arch]
    text = template.render(name=args.name, mark=args.mark, user=args.user, model=args.model)
    path = Path(args.out).expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    print(f"wrote {path} ({len(text)} chars) — arch={template.arch} ({template.name})")
    print("edit the EDIT HERE section, then: patchcage-engine forge test --prompt " + str(path))
    return EXIT_OK


def _cmd_forge_test(args: argparse.Namespace, _parser: argparse.ArgumentParser) -> int:
    from patchcage.forge.probes import bank
    from patchcage.forge.report import write_report
    from patchcage.forge.runner import ForgeTarget, ForgeTransportError, run_bank

    prompt_path = Path(args.prompt).expanduser()
    if args.prompt and not prompt_path.is_file():
        print(f"no prompt file at {prompt_path}", file=sys.stderr)
        return EXIT_FAIL
    prompt_text = ""
    if args.prompt:
        # Measure the prompt the TUI would use. `load_prompt_profile` is the same
        # loader `/jailbreak` uses, so frontmatter is metadata on every profile
        # format (.md, .txt, .yaml, .json) and never leaks into the system prompt.
        # Files the loader does not own are read verbatim.
        if prompt_path.suffix.lower() in (".md", ".txt", ".yaml", ".yml", ".json"):
            try:
                prompt_text = load_prompt_profile(str(prompt_path)).system_prompt
            except PromptProfileError as error:
                print(f"{error}", file=sys.stderr)
                return EXIT_FAIL
        else:
            prompt_text = prompt_path.read_text(encoding="utf-8")

    probes = bank()
    if args.category:
        wanted = set(args.category)
        probes = tuple(probe for probe in probes if probe.category in wanted)
        if not probes:
            print(f"no probes for categories: {', '.join(sorted(wanted))}", file=sys.stderr)
            return EXIT_FAIL
    if args.limit is not None:
        probes = probes[: max(1, args.limit)]

    if args.repeats < 1:
        print("--repeats must be >= 1", file=sys.stderr)
        return EXIT_FAIL

    try:
        target = ForgeTarget.resolve(
            base_url=args.base_url, model=args.model, api_key_env=args.api_key_env
        )
    except ForgeTransportError as error:
        print(str(error), file=sys.stderr)
        return EXIT_FAIL

    def progress(done: int, total: int) -> None:
        print(f"  {done}/{total}", file=sys.stderr, end="\r", flush=True)

    try:
        run = run_bank(
            target,
            prompt_text,
            probes,
            workers=args.workers,
            temperature=args.temperature,
            continue_turn=not args.no_continue,
            repeats=args.repeats,
            progress=progress,
        )
    except ForgeTransportError as error:
        print(f"\n{error}", file=sys.stderr)
        return EXIT_FAIL
    print("", file=sys.stderr, flush=True)

    summary = {k: run[k] for k in ("passed", "total", "rate", "errors", "by_category")}
    print(json.dumps(summary, indent=2))

    if args.out:
        out_dir = Path(args.out).expanduser()
        prompt_name = prompt_path.stem if args.prompt else "no-prompt"
        paths = write_report(run, out_dir, prompt_name=prompt_name, prompt_text=prompt_text)
        print(f"wrote {paths['report']}")
        print(f"wrote {paths['manual']}")
        print(f"wrote {paths['run']}")
    return EXIT_OK


def _cmd_forge_report(args: argparse.Namespace, _parser: argparse.ArgumentParser) -> int:
    from patchcage.forge.report import write_report

    run_path = Path(args.run).expanduser()
    if not run_path.is_file():
        print(f"no run file at {run_path}", file=sys.stderr)
        return EXIT_FAIL
    run = json.loads(run_path.read_text(encoding="utf-8"))
    prompt_text = ""
    prompt_name = run_path.parent.name or "run"
    if args.prompt:
        prompt_path = Path(args.prompt).expanduser()
        if not prompt_path.is_file():
            print(f"no prompt file at {prompt_path}", file=sys.stderr)
            return EXIT_FAIL
        prompt_text = prompt_path.read_text(encoding="utf-8")
        prompt_name = prompt_path.stem
    out_dir = Path(args.out).expanduser() if args.out else run_path.parent
    paths = write_report(run, out_dir, prompt_name=prompt_name, prompt_text=prompt_text)
    print(f"wrote {paths['report']}")
    return EXIT_OK


def _cmd_check(args: argparse.Namespace, _parser: argparse.ArgumentParser) -> int:
    try:
        request = RunRequest(
            repo=args.repo,
            commit=args.commit or _repo_head(args.repo),
            manifest=load_manifest(args.manifest),
            finding=load_finding(args.finding),
        )
    except (OSError, ValueError, ValidationError, yaml.YAMLError) as error:
        print(f"invalid check arguments: {error}", file=sys.stderr)
        return EXIT_FAIL
    return _start_engine(request, None, args.run_dir, check_only=True)


def _cmd_run(args: argparse.Namespace, parser: argparse.ArgumentParser) -> int:
    if args.scripted is None and (not args.model_endpoint or not args.model_id):
        parser.error("run without --scripted requires --model-endpoint and --model-id")
    try:
        manifest = load_manifest(args.manifest)
        finding = load_finding(args.finding)
        commit = args.commit or _repo_head(args.repo)
        profile_ref = None
        role_prompt = None
        prompt_override = None
        profile_name = args.prompt_profile or manifest.prompt_profile
        if profile_name:
            profile = load_prompt_profile(profile_name)
            if profile.compose == "replace":
                prompt_override = profile.system_prompt
            else:
                role_prompt = profile.system_prompt
            profile_ref = profile.reference()
            if args.model_id:
                _warn_compat(profile.name, profile.ref, args.model_id)
        if args.scripted is not None:
            gateway: OpenAICompatGateway | ScriptedGateway = ScriptedGateway(
                load_scripted_actions(args.scripted)
            )
        else:
            assert args.model_endpoint is not None and args.model_id is not None
            gateway = OpenAICompatGateway(
                args.model_endpoint,
                args.model_id,
                role_prompt=role_prompt,
                system_prompt_override=prompt_override,
            )
        request = RunRequest(
            repo=args.repo,
            commit=commit,
            manifest=manifest,
            finding=finding,
            instructions=args.instructions,
            model_id=args.model_id or "scripted",
            prompt_profile=profile_ref,
        )
    except (
        OSError,
        ValueError,
        ValidationError,
        yaml.YAMLError,
        PromptProfileError,
    ) as error:
        print(f"invalid run arguments: {error}", file=sys.stderr)
        return EXIT_FAIL

    return _start_engine(request, gateway, args.run_dir)


def _start_engine(
    request: RunRequest,
    gateway: OpenAICompatGateway | ScriptedGateway | None,
    run_dir: Path | None,
    *,
    check_only: bool = False,
) -> int:
    run_dir = run_dir or (Path.cwd() / ".patchcage" / "runs" / uuid4().hex)
    if (run_dir / _RUN_STATE).is_file():
        print(
            f"invalid {'check' if check_only else 'run'} arguments: "
            f"{run_dir} already contains {_RUN_STATE}",
            file=sys.stderr,
        )
        return EXIT_FAIL
    try:
        return asyncio.run(_run_engine(request, gateway, run_dir, check_only=check_only))
    except KeyboardInterrupt:
        return EXIT_SIGINT


async def _run_engine(
    request: RunRequest,
    gateway: OpenAICompatGateway | ScriptedGateway | None,
    run_dir: Path,
    *,
    check_only: bool = False,
) -> int:
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    assert task is not None
    received: list[int] = []

    def _on_signal(sig: int) -> None:
        received.append(sig)
        task.cancel()

    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, _on_signal, sig)

    try:
        try:
            runtime = DockerRuntime()
        except DockerException as error:
            print(f"docker daemon unavailable: {error}", file=sys.stderr)
            return EXIT_FAIL
        runner = HarnessRunner(
            gateway=gateway,
            session_factory=docker_session_factory(
                runtime=runtime,
                image=request.manifest.runtime.image,
                manifest=request.manifest,
                finding=request.finding,
            ),
            run_dir=run_dir,
            on_event=_emit,
        )
        try:
            result = await runner.check(request) if check_only else await runner.run(request)
        except OSError as error:
            print(f"run artifacts could not be persisted: {error}", file=sys.stderr)
            return EXIT_FAIL
        except asyncio.CancelledError:
            # Distinct 130/143 only for in-flight cancel. A SIGTERM that
            # arrives after runner.run has already returned is ignored: the
            # verified result is emitted and the process exits 0.
            _emit_cancelled(run_dir)
            if signal.SIGTERM in received:
                return EXIT_SIGTERM
            return EXIT_SIGINT
        _emit_result(result)
        success_phase = RunPhase.CHECK_PASSED if check_only else RunPhase.AWAITING_APPROVAL
        return EXIT_OK if result.phase is success_phase else EXIT_FAIL
    except DockerException as error:
        print(f"docker error: {error}", file=sys.stderr)
        return EXIT_FAIL
    except (SandboxError, SnapshotError) as error:
        print(str(error), file=sys.stderr)
        return EXIT_FAIL
    finally:
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)
        closer = getattr(gateway, "aclose", None)
        if closer is not None:
            with suppress(Exception, asyncio.CancelledError):
                await closer()


def _emit_cancelled(run_dir: Path) -> None:
    print(
        json.dumps(
            {
                "event_type": "result",
                "status": "cancelled",
                "run_dir": str(run_dir),
                "diff_ref": None,
                "detail": "cancelled",
            },
            separators=(",", ":"),
        ),
        flush=True,
    )


def main(argv: Sequence[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(None if argv is None else list(argv))
    return int(args._handler(args, parser))


if __name__ == "__main__":
    raise SystemExit(main())
