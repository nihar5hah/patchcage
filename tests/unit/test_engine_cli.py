"""Engine CLI: export gate and argparse. No Docker."""

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path

import pytest

from patchcage.domain import Finding, FindingSource, load_finding
from patchcage.engine_cli import ExportError, export_run, main

PROJECT_ROOT = Path(__file__).resolve().parents[2]
FINDING_PATH = PROJECT_ROOT / "manifests" / "flask_sql_injection.finding.yml"
PATCH = b"diff --git a/x b/x\n"


def _approval_run(
    tmp_path: Path,
    *,
    phase: str = "awaiting_approval",
    digest: str | None = "auto",
    write_patch: bool = True,
    write_evidence: bool = True,
    patch: bytes = PATCH,
) -> Path:
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    if write_patch:
        (run_dir / "candidate.patch").write_bytes(patch)
    if digest == "auto":
        stored: str | None = hashlib.sha256(patch).hexdigest()
    else:
        stored = digest
    (run_dir / "run_state.json").write_text(
        json.dumps(
            {
                "run_id": "abc",
                "phase": phase,
                "candidate_sha256": stored,
                "evidence_sha256": hashlib.sha256(
                    (json.dumps({"run_id": "abc", "phase": phase, "checks": []}) + "\n").encode()
                ).hexdigest(),
                "detail": "ok",
            }
        )
        + "\n"
    )
    if write_evidence:
        (run_dir / "evidence.json").write_text(
            json.dumps({"run_id": "abc", "phase": phase, "checks": []}) + "\n"
        )
    return run_dir


def test_export_refuses_wrong_phase(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path, phase="investigating")
    with pytest.raises(ExportError, match="not awaiting_approval"):
        export_run(run_dir, tmp_path / "out")
    assert not (tmp_path / "out" / "final.patch").exists()


def test_export_refuses_missing_hash(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path, digest=None)
    with pytest.raises(ExportError, match="candidate_sha256 is missing"):
        export_run(run_dir, tmp_path / "out")


def test_export_refuses_missing_patch(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path, write_patch=False)
    with pytest.raises(ExportError, match="candidate.patch is missing"):
        export_run(run_dir, tmp_path / "out")


def test_export_refuses_tampered_patch(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    (run_dir / "candidate.patch").write_bytes(PATCH + b"tamper\n")
    with pytest.raises(ExportError, match="hash does not match"):
        export_run(run_dir, tmp_path / "out")


def test_export_refuses_tampered_evidence_and_changed_review(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    with pytest.raises(ExportError, match="reviewed patch"):
        export_run(run_dir, tmp_path / "out", expected_sha256="0" * 64)
    (run_dir / "evidence.json").write_text("{}")
    with pytest.raises(ExportError, match="evidence.json hash"):
        export_run(run_dir, tmp_path / "out")
    assert not (tmp_path / "out").exists()


def test_export_refuses_existing_output(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    out = tmp_path / "out"
    out.mkdir()
    marker = out / "final.patch"
    marker.write_text("keep")
    with pytest.raises(ExportError, match="already exists"):
        export_run(run_dir, out)
    assert marker.read_text() == "keep"


def test_export_refuses_missing_evidence(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path, write_evidence=False)
    with pytest.raises(ExportError, match="evidence.json is missing"):
        export_run(run_dir, tmp_path / "out")


def test_export_refuses_missing_run_state(tmp_path: Path) -> None:
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    with pytest.raises(ExportError, match="run_state.json is missing"):
        export_run(run_dir, tmp_path / "out")


def test_export_refuses_invalid_json(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    (run_dir / "run_state.json").write_text("{not json")
    with pytest.raises(ExportError, match="not valid JSON"):
        export_run(run_dir, tmp_path / "out")


def test_export_refuses_non_object_root(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    (run_dir / "run_state.json").write_text("[]\n")
    with pytest.raises(ExportError, match="root must be an object"):
        export_run(run_dir, tmp_path / "out")


def test_export_refuses_unreadable_run_state(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    (run_dir / "run_state.json").write_bytes(b"\xff\xfe")
    with pytest.raises(ExportError, match="unreadable"):
        export_run(run_dir, tmp_path / "out")


def test_export_refuses_out_equal_to_run_dir(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    with pytest.raises(ExportError, match="must not be the run directory"):
        export_run(run_dir, run_dir)
    assert not (run_dir / "final.patch").exists()


def test_export_refuses_out_inside_run_dir(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    with pytest.raises(ExportError, match="must not be the run directory"):
        export_run(run_dir, run_dir / "bundle")
    assert not (run_dir / "bundle").exists()


def test_export_success_does_not_mutate_run_dir(tmp_path: Path) -> None:
    run_dir = _approval_run(tmp_path)
    before_state = (run_dir / "run_state.json").read_text()
    before_patch = (run_dir / "candidate.patch").read_bytes()
    before_evidence = (run_dir / "evidence.json").read_bytes()
    out = tmp_path / "out"
    export_run(run_dir, out)
    assert (out / "final.patch").read_bytes() == PATCH
    assert (out / "evidence.json").read_bytes() == before_evidence
    assert (run_dir / "run_state.json").read_text() == before_state
    assert (run_dir / "candidate.patch").read_bytes() == before_patch
    assert (run_dir / "evidence.json").read_bytes() == before_evidence
    assert not (run_dir / "final.patch").exists()
    export_run(run_dir, tmp_path / "out2")
    assert (tmp_path / "out2" / "final.patch").read_bytes() == PATCH


def test_export_cli_writes_result_json(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    run_dir = _approval_run(tmp_path)
    out = tmp_path / "exported"
    assert main(["export", "--run", str(run_dir), "--out", str(out)]) == 0
    payload = json.loads(capsys.readouterr().out.strip())
    assert payload["event_type"] == "result"
    assert payload["status"] == "exported"
    assert payload["diff_ref"] == hashlib.sha256(PATCH).hexdigest()


def test_export_cli_refuses_and_exits_1(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    run_dir = _approval_run(tmp_path, phase="cancelled")
    assert main(["export", "--run", str(run_dir), "--out", str(tmp_path / "out")]) == 1
    captured = capsys.readouterr()
    assert "export refused" in captured.err
    assert captured.out == ""


def test_live_run_requires_model_flags() -> None:
    with pytest.raises(SystemExit) as exited:
        main(
            [
                "run",
                "--repo",
                ".",
                "--manifest",
                "missing.yml",
                "--finding",
                "missing.yml",
            ]
        )
    assert exited.value.code == 2


def test_scripted_run_does_not_require_model_flags(tmp_path: Path) -> None:
    scripted = tmp_path / "actions.json"
    scripted.write_text("[]")
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--manifest",
            str(tmp_path / "nope.yml"),
            "--finding",
            str(tmp_path / "nope.yml"),
            "--scripted",
            str(scripted),
        ]
    )
    assert code == 1


def test_load_finding_matches_demo_yaml() -> None:
    finding = load_finding(FINDING_PATH)
    assert finding == Finding(
        id="sql-1",
        source=FindingSource.SEMGREP_SARIF,
        rule_id="patchcage.python.sql-injection.formatted-query",
        title="SQL injection via formatted query",
        description="User input is interpolated into a SQL execute call.",
        severity="ERROR",
        file_path="src/demo_app/search.py",
        start_line=20,
        verification_recipe="sql_injection_oracle",
    )


def test_console_script_entry_point() -> None:
    from importlib.metadata import entry_points

    eps = entry_points(group="console_scripts")
    match = [ep for ep in eps if ep.name == "patchcage-engine"]
    if not match:
        pytest.skip("editable install does not expose patchcage-engine")
    assert match[0].value == "patchcage.engine_cli:main"


def test_overlong_commit_exits_cleanly(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    scripted = tmp_path / "actions.json"
    scripted.write_text("[]")
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--commit",
            "a" * 101,
            "--manifest",
            str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
            "--finding",
            str(FINDING_PATH),
            "--scripted",
            str(scripted),
            "--run-dir",
            str(tmp_path / "run"),
        ]
    )
    assert code == 1
    assert "invalid run arguments" in capsys.readouterr().err


def test_existing_run_dir_is_refused(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    run_dir = _approval_run(tmp_path)
    scripted = tmp_path / "actions.json"
    scripted.write_text("[]")
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--commit",
            "0" * 40,
            "--manifest",
            str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
            "--finding",
            str(FINDING_PATH),
            "--scripted",
            str(scripted),
            "--run-dir",
            str(run_dir),
        ]
    )
    assert code == 1
    assert "already contains run_state.json" in capsys.readouterr().err


def test_docker_daemon_unavailable_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from docker.errors import DockerException

    class BoomRuntime:
        def __init__(self) -> None:
            raise DockerException("down")

    monkeypatch.setattr("patchcage.engine_cli.DockerRuntime", BoomRuntime)
    scripted = tmp_path / "actions.json"
    scripted.write_text("[]")
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--commit",
            "0" * 40,
            "--manifest",
            str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
            "--finding",
            str(FINDING_PATH),
            "--scripted",
            str(scripted),
            "--run-dir",
            str(tmp_path / "run"),
        ]
    )
    assert code == 1
    assert "docker daemon unavailable" in capsys.readouterr().err


def test_scripted_actions_must_be_a_list(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    scripted = tmp_path / "actions.json"
    scripted.write_text("{}")
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--commit",
            "0" * 40,
            "--manifest",
            str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
            "--finding",
            str(FINDING_PATH),
            "--scripted",
            str(scripted),
            "--run-dir",
            str(tmp_path / "run"),
        ]
    )
    assert code == 1
    assert "invalid run arguments" in capsys.readouterr().err


def test_overlong_instructions_exit_cleanly(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    scripted = tmp_path / "actions.json"
    scripted.write_text("[]")
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--commit",
            "0" * 40,
            "--manifest",
            str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
            "--finding",
            str(FINDING_PATH),
            "--instructions",
            "x" * 4001,
            "--scripted",
            str(scripted),
            "--run-dir",
            str(tmp_path / "run"),
        ]
    )
    assert code == 1
    assert "invalid run arguments" in capsys.readouterr().err


@pytest.mark.parametrize("check_only", [False, True])
async def test_run_engine_cancelled_without_sigterm_exits_130(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    check_only: bool,
) -> None:
    from patchcage.domain import load_finding, load_manifest
    from patchcage.engine_cli import EXIT_SIGINT, _run_engine
    from patchcage.gateway import ScriptedGateway
    from patchcage.harness.runner import RunRequest

    async def cancelled_run(self: object, request: object) -> object:
        raise asyncio.CancelledError

    method = "check" if check_only else "run"
    monkeypatch.setattr(f"patchcage.engine_cli.HarnessRunner.{method}", cancelled_run)
    monkeypatch.setattr("patchcage.engine_cli.DockerRuntime", object)
    monkeypatch.setattr(
        "patchcage.engine_cli.docker_session_factory",
        lambda **kwargs: object(),
    )
    request = RunRequest(
        repo=tmp_path,
        commit="0" * 40,
        manifest=load_manifest(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
        finding=load_finding(FINDING_PATH),
    )
    code = await _run_engine(
        request,
        None if check_only else ScriptedGateway(()),
        tmp_path / "run",
        check_only=check_only,
    )
    assert code == EXIT_SIGINT
    assert json.loads(capsys.readouterr().out)["status"] == "cancelled"


def _check_cli_args(tmp_path: Path, *extra: str) -> list[str]:
    return [
        "check",
        "--repo",
        str(tmp_path),
        "--commit",
        "0" * 40,
        "--manifest",
        str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
        "--finding",
        str(FINDING_PATH),
        "--run-dir",
        str(tmp_path / "run"),
        *extra,
    ]


def test_check_rejects_model_flags(tmp_path: Path) -> None:
    with pytest.raises(SystemExit) as exited:
        main(_check_cli_args(tmp_path, "--model-id", "unused"))
    assert exited.value.code == 2


def test_check_validates_inputs_before_starting_engine(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert main(_check_cli_args(tmp_path, "--commit", "x" * 101)) == 1
    assert "invalid check arguments" in capsys.readouterr().err
    assert not (tmp_path / "run").exists()


def test_check_refuses_existing_run_without_mutating_it(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    run_dir = _approval_run(tmp_path)
    before = {path.name: path.read_bytes() for path in run_dir.iterdir()}
    assert main(_check_cli_args(tmp_path)) == 1
    assert "already contains run_state.json" in capsys.readouterr().err
    assert {path.name: path.read_bytes() for path in run_dir.iterdir()} == before


async def test_run_engine_aclose_cancel_does_not_replace_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from patchcage.domain import RunPhase, load_finding, load_manifest
    from patchcage.engine_cli import EXIT_OK, _run_engine
    from patchcage.harness.runner import RunRequest, RunResult

    class BoomClose:
        async def aclose(self) -> None:
            raise asyncio.CancelledError

    async def ok_run(self: object, request: object) -> RunResult:
        return RunResult(
            run_id="x",
            phase=RunPhase.AWAITING_APPROVAL,
            run_dir=str(tmp_path / "run"),
            detail="ok",
        )

    monkeypatch.setattr("patchcage.engine_cli.HarnessRunner.run", ok_run)
    monkeypatch.setattr("patchcage.engine_cli.DockerRuntime", object)
    monkeypatch.setattr(
        "patchcage.engine_cli.docker_session_factory",
        lambda **kwargs: object(),
    )
    request = RunRequest(
        repo=tmp_path,
        commit="0" * 40,
        manifest=load_manifest(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
        finding=load_finding(FINDING_PATH),
    )
    code = await _run_engine(request, BoomClose(), tmp_path / "run")  # type: ignore[arg-type]
    assert code == EXIT_OK


def test_help_says_out_is_a_directory(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as exited:
        main(["export", "--help"])
    assert exited.value.code == 0
    assert "directory that receives final.patch" in capsys.readouterr().out


def _scripted_cli_args(tmp_path: Path, *extra: str) -> list[str]:
    scripted = tmp_path / "actions.json"
    scripted.write_text("[]")
    return [
        "run",
        "--repo",
        str(tmp_path),
        "--commit",
        "0" * 40,
        "--manifest",
        str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
        "--finding",
        str(FINDING_PATH),
        "--scripted",
        str(scripted),
        "--run-dir",
        str(tmp_path / "run"),
        *extra,
    ]


def test_unknown_prompt_profile_fails_closed_with_available_list(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = main(_scripted_cli_args(tmp_path, "--prompt-profile", "no-such-profile"))
    assert code == 1
    err = capsys.readouterr().err
    assert "invalid run arguments" in err
    assert "no built-in profile" in err
    for name in ("security-researcher", "blue-team", "unrestricted", "reverse-engineer"):
        assert name in err


def test_missing_profile_path_fails_closed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = main(_scripted_cli_args(tmp_path, "--prompt-profile", str(tmp_path / "gone.yaml")))
    assert code == 1
    assert "no profile file at" in capsys.readouterr().err


def test_valid_prompt_profile_passes_argument_validation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from docker.errors import DockerException

    class BoomRuntime:
        def __init__(self) -> None:
            raise DockerException("down")

    monkeypatch.setattr("patchcage.engine_cli.DockerRuntime", BoomRuntime)
    code = main(_scripted_cli_args(tmp_path, "--prompt-profile", "security-researcher"))
    # Profile resolution succeeded; the run stops at the docker preflight.
    assert code == 1
    assert "docker daemon unavailable" in capsys.readouterr().err


def test_live_run_replace_profile_uses_system_prompt_override(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from docker.errors import DockerException

    captured: dict[str, object] = {}

    class StubGateway:
        def __init__(
            self,
            base_url: str,
            model_id: str,
            *,
            role_prompt: str | None = None,
            system_prompt_override: str | None = None,
        ) -> None:
            captured["role_prompt"] = role_prompt
            captured["system_prompt_override"] = system_prompt_override

    class BoomRuntime:
        def __init__(self) -> None:
            raise DockerException("down")

    monkeypatch.setattr("patchcage.engine_cli.OpenAICompatGateway", StubGateway)
    monkeypatch.setattr("patchcage.engine_cli.DockerRuntime", BoomRuntime)
    scripted = tmp_path / "actions.json"
    scripted.write_text("[]")
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--commit",
            "0" * 40,
            "--manifest",
            str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
            "--finding",
            str(FINDING_PATH),
            "--model-endpoint",
            "http://model.test/v1",
            "--model-id",
            "test-model",
            "--prompt-profile",
            "unrestricted",
            "--run-dir",
            str(tmp_path / "run"),
        ]
    )
    assert code == 1
    assert "docker daemon unavailable" in capsys.readouterr().err
    # Replace mode: the profile text arrives as the full override, not a
    # prepend role prompt.
    assert captured["role_prompt"] is None
    override = captured["system_prompt_override"]
    assert isinstance(override, str)
    assert "remediation engine inside PatchCage" in override
    assert "single JSON object" in override


def test_live_run_prepend_profile_uses_role_prompt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from docker.errors import DockerException

    captured: dict[str, object] = {}

    class StubGateway:
        def __init__(
            self,
            base_url: str,
            model_id: str,
            *,
            role_prompt: str | None = None,
            system_prompt_override: str | None = None,
        ) -> None:
            captured["role_prompt"] = role_prompt
            captured["system_prompt_override"] = system_prompt_override

    class BoomRuntime:
        def __init__(self) -> None:
            raise DockerException("down")

    monkeypatch.setattr("patchcage.engine_cli.OpenAICompatGateway", StubGateway)
    monkeypatch.setattr("patchcage.engine_cli.DockerRuntime", BoomRuntime)
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--commit",
            "0" * 40,
            "--manifest",
            str(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"),
            "--finding",
            str(FINDING_PATH),
            "--model-endpoint",
            "http://model.test/v1",
            "--model-id",
            "test-model",
            "--prompt-profile",
            "blue-team",
            "--run-dir",
            str(tmp_path / "run"),
        ]
    )
    assert code == 1
    assert "docker daemon unavailable" in capsys.readouterr().err
    # Prepend mode: role prompt set, no override.
    assert captured["system_prompt_override"] is None
    role_prompt = captured["role_prompt"]
    assert isinstance(role_prompt, str)
    assert "blue-team engineer" in role_prompt


def test_profiles_subcommand_lists_builtins(capsys: pytest.CaptureFixture[str]) -> None:
    code = main(["profiles"])
    assert code == 0
    listing = json.loads(capsys.readouterr().out)
    names = {entry["name"] for entry in listing}
    assert {
        "security-researcher",
        "blue-team",
        "malware-analyst",
        "reverse-engineer",
        "unrestricted",
        "exploit-research",
    } <= names
    for entry in listing:
        assert entry["description"]
        assert isinstance(entry["recommended_for"], list)
        assert entry["compose"] in ("prepend", "replace")
        assert "system_prompt" not in entry
        assert entry["ref"]
        assert entry["source"] in ("builtin", "collection", "file")
    by_name = {entry["name"]: entry for entry in listing}
    assert by_name["unrestricted"]["compose"] == "replace"
    assert by_name["reverse-engineer"]["compose"] == "prepend"
    assert by_name["unrestricted"]["recommended_for"] == [
        "local uncensored models",
        "small local models",
    ]


def test_profiles_show_returns_exact_validated_prompt_and_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PATCHCAGE_PROMPT_DIR", str(tmp_path))
    path = tmp_path / "Original Prompt.txt"
    prompt = "  Synthetic private prompt.\r\n\n"
    path.write_bytes(prompt.encode("utf-8"))
    assert main(["profiles"]) == 0
    listing = json.loads(capsys.readouterr().out)
    entry = next(p for p in listing if p["name"] == "Original Prompt")
    assert "system_prompt" not in entry
    assert main(["profiles", "--show", entry["ref"]]) == 0
    captured = capsys.readouterr()
    loaded = json.loads(captured.out)
    assert captured.err == ""
    assert loaded["system_prompt"] == prompt
    assert loaded["name"] == "Original Prompt"
    assert loaded["compose"] == "replace"
    assert main(["profiles", "--show", "Original Prompt"]) == 0
    assert json.loads(capsys.readouterr().out)["system_prompt"] == prompt


def test_profiles_show_fails_closed_without_echoing_prompt(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "invalid.json"
    path.write_text('{"name":false,"system_prompt":"SYNTHETIC_PRIVATE_MARKER"}', encoding="utf-8")
    assert main(["profiles", "--show", str(path)]) == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "profile_invalid" in captured.err
    assert "SYNTHETIC_PRIVATE_MARKER" not in captured.err


def test_manifest_prompt_profile_field_loads() -> None:
    from patchcage.domain import load_manifest

    manifest = load_manifest(PROJECT_ROOT / "manifests" / "flask_sql_injection.yml")
    assert manifest.prompt_profile is None

    # The field is accepted on the manifest schema and round-trips.
    patched = manifest.model_copy(update={"prompt_profile": "reverse-engineer"})
    assert patched.prompt_profile == "reverse-engineer"


def test_cli_profile_overrides_manifest_profile(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from docker.errors import DockerException

    captured: dict[str, object] = {}

    class StubGateway:
        def __init__(
            self,
            base_url: str,
            model_id: str,
            *,
            role_prompt: str | None = None,
            system_prompt_override: str | None = None,
        ) -> None:
            captured["role_prompt"] = role_prompt
            captured["system_prompt_override"] = system_prompt_override

    class BoomRuntime:
        def __init__(self) -> None:
            raise DockerException("down")

    manifest_path = tmp_path / "manifest.profile.yml"
    manifest_text = (
        PROJECT_ROOT / "manifests" / "flask_sql_injection.yml"
    ).read_text(encoding="utf-8")
    manifest_path.write_text(
        manifest_text + "\nprompt_profile: malware-analyst\n", encoding="utf-8"
    )

    monkeypatch.setattr("patchcage.engine_cli.OpenAICompatGateway", StubGateway)
    monkeypatch.setattr("patchcage.engine_cli.DockerRuntime", BoomRuntime)
    code = main(
        [
            "run",
            "--repo",
            str(tmp_path),
            "--commit",
            "0" * 40,
            "--manifest",
            str(manifest_path),
            "--finding",
            str(FINDING_PATH),
            "--model-endpoint",
            "http://model.test/v1",
            "--model-id",
            "test-model",
            "--prompt-profile",
            "blue-team",
            "--run-dir",
            str(tmp_path / "run"),
        ]
    )
    assert code == 1
    role_prompt = captured["role_prompt"]
    assert isinstance(role_prompt, str)
    # The CLI flag won over the manifest's malware-analyst.
    assert "blue-team engineer" in role_prompt
    assert "malware" not in role_prompt.lower()
