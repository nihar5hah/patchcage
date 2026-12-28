"""Runner tests: scripted gateways + in-memory sessions, no Docker."""

from __future__ import annotations

import asyncio
import hashlib
import json
from functools import partial
from pathlib import Path
from typing import Any

import pytest

from patchcage.domain import (
    AgentAction,
    CheckResult,
    CheckStatus,
    CompletionAction,
    Finding,
    FindingSource,
    PatchAction,
    ProjectManifest,
    RunPhase,
    ToolAction,
)
from patchcage.gateway import (
    InvalidModelOutput,
    ModelHealth,
    ModelUnavailable,
    ScriptedGateway,
)
from patchcage.harness.context import LAST_TOOL_RESULT_LIMIT, AgentContext
from patchcage.harness.runner import (
    _KEPT_RESULT_HEADER,
    _REJECTION_PREFIX,
    HarnessRunner,
    RunRequest,
    _rejection_note,
)
from patchcage.snapshot import SnapshotArtifact, SnapshotError

PROJECT_ROOT = Path(__file__).resolve().parents[2]
FIX_PATCH = PROJECT_ROOT / "tests" / "fixtures" / "sql_injection_fix.patch"

ALL_TOOLS = [
    "get_finding",
    "list_files",
    "read_file",
    "search_code",
    "get_repository_status",
    "propose_patch",
    "get_current_diff",
    "discard_patch",
]


def _manifest(extra_limits: dict[str, int] | None = None) -> ProjectManifest:
    spec: dict[str, Any] = {
        "version": 1,
        "project": {"name": "demo", "language": "python"},
        "runtime": {"image": "patchcage/python-demo:dev"},
        "scope": {
            "readable": ["src/**", "tests/**"],
            "writable": ["src/**"],
            "blocked": [".git/**"],
        },
        "checks": {
            "compile": {
                "argv": ["python", "-m", "compileall", "-q", "src"],
                "timeout_seconds": 30,
            },
            "scanner": {
                "argv": ["semgrep", "scan", "--error", "--json"],
                "timeout_seconds": 60,
                "baseline_expectation": "finding_present",
                "patched_expectation": "finding_absent",
            },
            "unit": {"argv": ["pytest", "-q"], "timeout_seconds": 60},
            "security": {
                "argv": ["python", "oracle.py"],
                "timeout_seconds": 60,
                "baseline_expectation": "vulnerability_reproduced",
                "baseline_required_marker": "PATCHCAGE_VULNERABILITY_REPRODUCED",
            },
        },
    }
    if extra_limits:
        spec["limits"] = extra_limits
    return ProjectManifest.model_validate(spec)


def _finding() -> Finding:
    return Finding(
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


def _ok(name: str) -> CheckResult:
    return CheckResult(
        name=name, status=CheckStatus.PASSED, exit_code=0, duration_ms=1, summary="ok"
    )


def _failed(name: str, summary: str = "boom") -> CheckResult:
    return CheckResult(
        name=name, status=CheckStatus.FAILED, exit_code=1, duration_ms=1, summary=summary
    )


def _baseline_script() -> list[CheckResult]:
    return [
        _ok("compile"),
        _failed("scanner", "semgrep: 1 finding"),  # exit 1 with --error = finding present
        _failed("security", "PATCHCAGE_VULNERABILITY_REPRODUCED"),
        _ok("unit"),
    ]


def _verified_script() -> list[CheckResult]:
    return [_ok("compile"), _ok("scanner"), _ok("security"), _ok("unit")]


def _read_action() -> ToolAction:
    return ToolAction(
        type="tool",
        tool="read_file",
        arguments={"path": "src/demo_app/search.py"},
        summary="Inspect the vulnerable query.",
    )


def _patch_action(diff: str | None = None) -> PatchAction:
    return PatchAction(
        type="patch",
        diff=diff if diff is not None else FIX_PATCH.read_text(),
        summary="Parameterize the query.",
    )


def _complete_action() -> CompletionAction:
    return CompletionAction(type="complete", summary="Done.", evidence_ids=())


def _snapshot(
    repository: Path, commit: str, *, blocked_patterns: tuple[str, ...]
) -> SnapshotArtifact:
    return SnapshotArtifact(
        commit_sha=commit,
        raw_sha256="0" * 64,
        snapshot_sha256="0" * 64,
        sanitized_archive_sha256="0" * 64,
        entries=(),
        archive=b"",
    )


def _regenerate_diff(diff: str) -> str:
    """Mimic git's regenerated diff text: an index line the model never sent.

    Keeps the candidate-diff hash distinct from the submitted-diff hash, like
    the real workspace — the loop supervisor must track one hash domain.
    """
    if not diff:
        return diff
    first, _, rest = diff.partition("\n")
    return f"{first}\nindex 0000000..1111111 100644\n{rest}"


class FakeSession:
    """In-memory WorkspaceSession. Host checks are consumed from a script."""

    def __init__(self, check_script: list[CheckResult]) -> None:
        self._check_script = list(check_script)
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self._diff = ""
        self.baseline_sha = "0" * 40
        self.image_id = "sha256:" + "a" * 64
        self.closed = False

    async def __aenter__(self) -> FakeSession:
        return self

    async def __aexit__(self, *args: object) -> None:
        self.closed = True

    async def list_tools(self) -> dict[str, dict[str, Any]]:
        return {
            name: {"description": name, "input_schema": {"type": "object"}} for name in ALL_TOOLS
        }

    async def call(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((tool, arguments))
        if tool == "propose_patch":
            self._diff = str(arguments["diff"])
            return {
                "applied": True,
                "sha256": hashlib.sha256(self._diff.encode()).hexdigest(),
                "files": ["src/demo_app/search.py"],
            }
        if tool == "get_current_diff":
            regenerated = _regenerate_diff(self._diff)
            return {"diff": regenerated, "dirty": bool(self._diff)}
        return {}

    def run_host_check(self, name: str, *, timeout_seconds: float) -> CheckResult:
        assert self._check_script, f"no scripted check result left for {name}"
        result = self._check_script.pop(0)
        assert result.name == name, f"runner asked for {name}, script has {result.name}"
        return result


class Rig:
    """Builds a runner over scripted sessions and records events."""

    def __init__(
        self,
        gateway: object,
        session_scripts: list[list[CheckResult]],
        tmp_path: Path,
        extra_limits: dict[str, int] | None = None,
    ) -> None:
        self.sessions = [FakeSession(script) for script in session_scripts]
        self._session_index = 0
        self._extra_limits = extra_limits
        self.events: list = []
        self.run_dir = tmp_path / "run"
        self.runner = self._build(gateway)

    def _build(self, gateway: object) -> HarnessRunner:
        return HarnessRunner(
            gateway=gateway,  # type: ignore[arg-type]
            session_factory=self._next_session,
            run_dir=self.run_dir,
            snapshotter=_snapshot,
            on_event=self.events.append,
        )

    def _next_session(self, snapshot: SnapshotArtifact) -> FakeSession:
        session = self.sessions[self._session_index]
        self._session_index += 1
        return session

    async def run(self) -> object:
        request = RunRequest(
            repo=Path("/tmp/demo"),
            commit="0" * 40,
            manifest=_manifest(self._extra_limits),
            finding=_finding(),
        )
        return await self.runner.run(request)

    def phases(self) -> list[str]:
        return [e.payload["phase"] for e in self.events if e.event_type == "phase"]


async def test_happy_path_reaches_awaiting_approval(tmp_path: Path) -> None:
    gateway = ScriptedGateway([_read_action(), _patch_action()])
    rig = Rig(gateway, [_baseline_script() + _verified_script(), _verified_script()], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.AWAITING_APPROVAL
    assert rig.phases() == [
        "preflight_validated",
        "snapshot_ready",
        "baseline_verified",
        "investigating",
        "finding_confirmed",
        "patch_enabled",
        "patch_validating",
        "working_verification",
        "clean_replay_verified",
        "awaiting_approval",
    ]
    assert result.candidate_patch is not None
    state = json.loads((rig.run_dir / "run_state.json").read_text())
    assert state["phase"] == "awaiting_approval"
    on_disk = (rig.run_dir / "candidate.patch").read_text()
    assert hashlib.sha256(on_disk.encode()).hexdigest() == state["candidate_sha256"]
    assert all(session.closed for session in rig.sessions)
    evidence = json.loads((rig.run_dir / "evidence.json").read_text())
    assert evidence["provenance"]["commit_sha"] == "0" * 40
    assert evidence["provenance"]["image_id"] == "sha256:" + "a" * 64
    assert evidence["provenance"]["model_id"] == "scripted"
    assert "prompt_profile" not in evidence["provenance"]
    assert gateway.seen_contexts[0].tool_schemas["read_file"]["input_schema"]


async def test_check_is_model_free_and_preserves_host_verdicts(tmp_path: Path) -> None:
    from patchcage.engine_cli import ExportError, export_run

    class ForbiddenGateway:
        async def health(self) -> ModelHealth:
            pytest.fail("check must not call model health")

        async def next_action(self, context: object) -> AgentAction:
            pytest.fail("check must not request a model action")

    rig = Rig(ForbiddenGateway(), [_baseline_script()], tmp_path)
    request = RunRequest(
        repo=Path("/tmp/demo"), commit="0" * 40, manifest=_manifest(), finding=_finding()
    )
    result = await rig.runner.check(request)

    assert result.phase.value == "check_passed"
    assert result.candidate_patch is None
    assert result.candidate_sha256 is None
    assert rig.sessions[0].closed
    assert rig.sessions[0].calls == []
    assert rig.phases() == [
        "preflight_validated",
        "snapshot_ready",
        "baseline_verified",
        "check_passed",
    ]
    checks = [check.model_dump(mode="json") for check in result.check_results]
    assert [check["expectation"] for check in checks] == [
        "passed",
        "finding_present",
        "vulnerability_reproduced",
        "passed",
    ]
    assert all(check["stage"] == "baseline" and check["attempt"] == 1 for check in checks)
    assert all(check["expectation_met"] is True for check in checks)
    assert checks[1]["status"] == checks[2]["status"] == "failed"
    assert [event.payload for event in rig.events if event.event_type == "check_result"] == checks
    evidence = json.loads((rig.run_dir / "evidence.json").read_text())
    assert evidence["checks"] == checks
    assert "model_id" not in evidence["provenance"]
    assert not (rig.run_dir / "candidate.patch").exists()
    with pytest.raises(ExportError, match="not awaiting_approval"):
        export_run(rig.run_dir, tmp_path / "export")
    with pytest.raises(RuntimeError, match="single-use"):
        await rig.runner.check(request)


@pytest.mark.parametrize(
    ("check_only", "expire_after"),
    [(True, 0), (True, 1), (True, 4)]
    + [(False, count) for count in (0, 1, 4, 5, 8, 9, 12, 13)],
)
async def test_host_checks_stop_at_run_deadline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    check_only: bool,
    expire_after: int,
) -> None:
    from patchcage.engine_cli import ExportError, export_run
    from patchcage.harness.budgets import BudgetTracker

    now = 0.0
    completed: list[str] = []
    monkeypatch.setattr(
        "patchcage.harness.runner.BudgetTracker", partial(BudgetTracker, clock=lambda: now)
    )

    class TimedSession(FakeSession):
        async def __aenter__(self) -> TimedSession:
            nonlocal now
            if not completed:
                now = 1.0 if expire_after == 0 else 0.75
            return self

        def run_host_check(self, name: str, *, timeout_seconds: float) -> CheckResult:
            nonlocal now
            assert timeout_seconds == pytest.approx(0.25)
            result = super().run_host_check(name, timeout_seconds=timeout_seconds)
            completed.append(name)
            if len(completed) == expire_after:
                now = 1.0
            return result

        async def __aexit__(self, *args: object) -> None:
            nonlocal now
            await super().__aexit__(*args)
            # The thirteenth boundary is clean replay teardown, after all checks.
            if expire_after == 13 and len(completed) == 12:
                now = 1.0

    scripts = [_baseline_script() + _verified_script(), _verified_script()]
    rig = Rig(None if check_only else ScriptedGateway([_patch_action()]), scripts, tmp_path)
    rig.sessions = [TimedSession(script) for script in scripts]
    request = RunRequest(
        repo=tmp_path,
        commit="0" * 40,
        manifest=_manifest({"run_wall_clock_seconds": 1}),
        finding=_finding(),
    )

    result = await (rig.runner.check(request) if check_only else rig.runner.run(request))

    assert result.phase is RunPhase.BUDGET_EXHAUSTED
    assert "run_wall_clock_seconds" in result.detail
    assert len(completed) == min(expire_after, 12)
    assert len(result.check_results) == len(completed)
    assert all(session.closed for session in rig.sessions[: rig._session_index])
    assert result.candidate_patch is None
    assert result.candidate_sha256 is None
    assert not (rig.run_dir / "candidate.patch").exists()
    state = json.loads((rig.run_dir / "run_state.json").read_text())
    assert state["phase"] == "budget_exhausted"
    assert state["detail"] == result.detail
    evidence = json.loads((rig.run_dir / "evidence.json").read_text())
    checks = [check.model_dump(mode="json") for check in result.check_results]
    assert evidence["checks"] == checks
    assert [event.payload for event in rig.events if event.event_type == "check_result"] == checks
    with pytest.raises(ExportError, match="not awaiting_approval"):
        export_run(rig.run_dir, tmp_path / "export")


@pytest.mark.parametrize("fail_preflight", [True, False])
async def test_gateway_transport_error_is_safe_to_persist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fail_preflight: bool
) -> None:
    import httpx

    from patchcage.gateway import OpenAICompatGateway

    monkeypatch.delenv("PATCHCAGE_MODEL_API_KEY", raising=False)
    monkeypatch.delenv("PATCHCAGE_MODEL_HTTP_HEADERS", raising=False)
    endpoint = "https://synthetic-user:synthetic-pass@fixture.invalid/v1?api_key=synthetic-query"
    endpoint += "#synthetic-fragment"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and not fail_preflight:
            return httpx.Response(200, json={"data": []})
        raise httpx.ConnectError(f"offline failure: {request.url}", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        gateway = OpenAICompatGateway(endpoint, "test-model", client=client)
        rig = Rig(gateway, [_baseline_script()], tmp_path)
        result = await rig.run()

    assert result.phase is RunPhase.MODEL_UNAVAILABLE
    assert "unreachable" in result.detail
    assert "synthetic-" not in result.detail
    assert "fixture.invalid" not in result.detail
    state = json.loads((rig.run_dir / "run_state.json").read_text())
    assert state["detail"] == result.detail


async def test_verification_metadata_distinguishes_working_attempts_and_replay(
    tmp_path: Path,
) -> None:
    failing = [_ok("compile"), _ok("scanner"), _ok("security"), _failed("unit")]
    rig = Rig(
        ScriptedGateway([_patch_action(), _patch_action()]),
        [_baseline_script() + failing + _verified_script(), _verified_script()],
        tmp_path,
    )
    result = await rig.run()

    assert result.phase is RunPhase.AWAITING_APPROVAL
    checks = [check.model_dump(mode="json") for check in result.check_results]
    assert [(check["stage"], check["attempt"]) for check in checks] == (
        [("baseline", 1)] * 4
        + [("working", 1)] * 4
        + [("working", 2)] * 4
        + [("clean_replay", 1)] * 4
    )
    assert checks[7]["expectation_met"] is False
    assert checks[9]["expectation"] == checks[13]["expectation"] == "finding_absent"
    assert all(check["expectation_met"] is True for check in checks[8:])
    evidence = json.loads((rig.run_dir / "evidence.json").read_text())
    assert evidence["checks"] == checks
    assert [event.payload for event in rig.events if event.event_type == "check_result"] == checks


@pytest.mark.parametrize(
    ("failed_check", "phase"),
    [
        (None, "check_passed"),
        ("compile", "baseline_failed"),
        ("scanner", "finding_not_reproducible"),
        ("security", "finding_not_reproducible"),
        ("unit", "baseline_failed"),
    ],
)
def test_check_cli_uses_shared_lifecycle_without_models(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    failed_check: str | None,
    phase: str,
) -> None:
    from patchcage.engine_cli import main

    script = _baseline_script()
    if failed_check is not None:
        index = next(i for i, check in enumerate(script) if check.name == failed_check)
        script[index] = _failed(failed_check)  # No security reproduction marker.
        if failed_check == "scanner":
            script[index] = script[index].model_copy(update={"exit_code": 2})
    session = FakeSession(script)
    head_repos: list[Path] = []

    def head(repo: Path) -> str:
        head_repos.append(repo)
        return "0" * 40

    def forbidden(*args: Any, **kwargs: Any) -> Any:
        pytest.fail("check must not resolve a profile, construct a gateway, or run remediation")

    monkeypatch.setattr("patchcage.engine_cli._repo_head", head)
    monkeypatch.setattr("patchcage.engine_cli.DockerRuntime", object)
    monkeypatch.setattr(
        "patchcage.engine_cli.docker_session_factory", lambda **kwargs: lambda snapshot: session
    )
    monkeypatch.setattr(
        "patchcage.engine_cli.HarnessRunner", partial(HarnessRunner, snapshotter=_snapshot)
    )
    for name in ("OpenAICompatGateway", "ScriptedGateway", "load_prompt_profile"):
        monkeypatch.setattr(f"patchcage.engine_cli.{name}", forbidden)
    monkeypatch.setattr(HarnessRunner, "run", forbidden)
    monkeypatch.setattr(session, "list_tools", forbidden)
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(
        _manifest()
        .model_copy(update={"prompt_profile": "missing-profile"})
        .model_dump_json(by_alias=True)
    )
    finding_path = tmp_path / "finding.json"
    finding_path.write_text(_finding().model_dump_json())
    run_dir = tmp_path / "check"

    code = main(
        [
            "check",
            "--repo",
            str(tmp_path),
            "--manifest",
            str(manifest_path),
            "--finding",
            str(finding_path),
            "--run-dir",
            str(run_dir),
        ]
    )

    assert code == (0 if failed_check is None else 1)
    captured = capsys.readouterr()
    assert captured.err == ""
    events = [json.loads(line) for line in captured.out.splitlines()]
    result = events[-1]
    assert result["event_type"] == "result"
    assert result["status"] == phase
    assert result["diff_ref"] is None
    evidence = json.loads(Path(result["evidence_path"]).read_text())
    assert evidence["phase"] == phase
    assert result["checks"] == evidence["checks"]
    assert [event["payload"] for event in events if event["event_type"] == "check_result"] == (
        result["checks"]
    )
    assert all(check["stage"] == "baseline" for check in result["checks"])
    assert result["checks"][-1]["expectation_met"] is (failed_check is None)
    assert head_repos == [tmp_path]
    assert session.closed
    assert session.calls == []
    assert not (run_dir / "candidate.patch").exists()


async def test_no_gateway_requires_check_and_still_allows_it(tmp_path: Path) -> None:
    rig = Rig(None, [_baseline_script()], tmp_path)
    request = RunRequest(repo=tmp_path, commit="0" * 40, manifest=_manifest(), finding=_finding())
    with pytest.raises(ValueError, match="requires a model gateway"):
        await rig.runner.run(request)
    assert not rig.run_dir.exists()
    result = await rig.runner.check(request)
    assert result.phase.value == "check_passed"


async def test_check_cancellation_closes_session_and_persists_state(tmp_path: Path) -> None:
    class CancelCheckSession(FakeSession):
        def run_host_check(self, name: str, *, timeout_seconds: float) -> CheckResult:
            raise asyncio.CancelledError

    session = CancelCheckSession([])
    runner = HarnessRunner(
        session_factory=lambda snapshot: session,
        run_dir=tmp_path / "run",
        snapshotter=_snapshot,
    )
    request = RunRequest(repo=tmp_path, commit="0" * 40, manifest=_manifest(), finding=_finding())
    with pytest.raises(asyncio.CancelledError):
        await runner.check(request)
    assert session.closed
    state = json.loads((tmp_path / "run" / "run_state.json").read_text())
    assert state["phase"] == "cancelled"
    assert not (tmp_path / "run" / "candidate.patch").exists()


async def test_check_recomputes_untrusted_expectation_metadata(tmp_path: Path) -> None:
    bogus = _failed("compile").model_copy(
        update={
            "stage": "clean_replay",
            "attempt": 99,
            "expectation_met": True,
        }
    )
    rig = Rig(None, [[bogus]], tmp_path)
    request = RunRequest(repo=tmp_path, commit="0" * 40, manifest=_manifest(), finding=_finding())
    result = await rig.runner.check(request)
    assert result.phase is RunPhase.BASELINE_FAILED
    check = result.check_results[0]
    assert check.stage == "baseline"
    assert check.attempt == 1
    assert check.expectation_met is False


async def test_prompt_profile_recorded_in_evidence(tmp_path: Path) -> None:
    from patchcage.prompt_profiles import load_prompt_profile

    gateway = ScriptedGateway([_read_action(), _patch_action()])
    rig = Rig(gateway, [_baseline_script() + _verified_script(), _verified_script()], tmp_path)
    profile = load_prompt_profile("reverse-engineer")
    request = RunRequest(
        repo=Path("/tmp/demo"),
        commit="0" * 40,
        manifest=_manifest(),
        finding=_finding(),
        prompt_profile=profile.reference(),
    )

    result = await rig.runner.run(request)

    assert result.phase is RunPhase.AWAITING_APPROVAL
    evidence = json.loads((rig.run_dir / "evidence.json").read_text())
    recorded = evidence["provenance"]["prompt_profile"]
    assert recorded == {"name": "reverse-engineer", "sha256": profile.reference().sha256}


async def test_large_tool_result_is_bounded_and_run_can_continue(tmp_path: Path) -> None:
    from patchcage.harness.context import LAST_TOOL_RESULT_LIMIT, OUTCOME_LIMIT, record_turn
    from patchcage.harness.runner import _cap_outcome

    rig = Rig(
        ScriptedGateway([_read_action(), _patch_action()]),
        [_baseline_script() + _verified_script(), _verified_script()],
        tmp_path,
    )
    original_call = rig.sessions[0].call

    async def large_read(tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        if tool == "read_file":
            return {"content": "x" * 9000}
        return await original_call(tool, arguments)

    rig.sessions[0].call = large_read  # type: ignore[method-assign]
    result = await rig.run()
    assert result.phase is RunPhase.AWAITING_APPROVAL
    gateway = rig.runner._gateway
    assert isinstance(gateway, ScriptedGateway)
    assert len(gateway.seen_contexts[-1].last_tool_result or "") <= LAST_TOOL_RESULT_LIMIT
    record = record_turn(_read_action(), _cap_outcome("x" * 2000))
    assert len(record.outcome) <= OUTCOME_LIMIT


async def test_persist_failure_never_reports_success(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rig = Rig(
        ScriptedGateway([_patch_action()]),
        [_baseline_script() + _verified_script(), _verified_script()],
        tmp_path,
    )
    write = Path.write_text

    def disk_full(path: Path, *args: Any, **kwargs: Any) -> int:
        if path.name == "evidence.json":
            raise OSError("disk full")
        return write(path, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", disk_full)
    with pytest.raises(OSError, match="disk full"):
        await rig.run()
    assert not (rig.run_dir / "run_state.json").exists()
    assert not any(event.event_type == "run_finished" for event in rig.events)


async def test_model_unavailable_at_preflight(tmp_path: Path) -> None:
    gateway = ScriptedGateway([], healthy=False)
    rig = Rig(gateway, [[]], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.MODEL_UNAVAILABLE
    assert rig.sessions[0].closed is False  # sandbox never opened


async def test_snapshot_rejection_maps_to_source_rejected(tmp_path: Path) -> None:
    def rejecting(
        repository: Path, commit: str, *, blocked_patterns: tuple[str, ...]
    ) -> SnapshotArtifact:
        raise SnapshotError("NOT_A_GIT_REPOSITORY", "not a Git worktree")

    rig = Rig(ScriptedGateway([]), [[]], tmp_path)
    rig.runner = HarnessRunner(
        gateway=ScriptedGateway([]),
        session_factory=lambda snapshot: rig.sessions.pop(0),
        run_dir=rig.run_dir,
        snapshotter=rejecting,
        on_event=rig.events.append,
    )

    result = await rig.run()

    assert result.phase is RunPhase.SOURCE_REJECTED


async def test_invalid_output_budget_exhaustion(tmp_path: Path) -> None:
    class AlwaysInvalid:
        async def health(self) -> ModelHealth:
            return ModelHealth(ok=True)

        async def next_action(self, context: object) -> AgentAction:
            raise InvalidModelOutput("endpoint reached its output token limit")

    rig = Rig(AlwaysInvalid(), [_baseline_script()], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.INVALID_MODEL_OUTPUT
    assert "output token limit" in result.detail
    state = json.loads((rig.run_dir / "run_state.json").read_text())
    assert state["detail"] == result.detail


async def test_completion_before_patch_is_rejected(tmp_path: Path) -> None:
    gateway = ScriptedGateway([_complete_action(), _patch_action()])
    rig = Rig(gateway, [_baseline_script() + _verified_script(), _verified_script()], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.AWAITING_APPROVAL
    seen = gateway.seen_contexts[-1]
    assert seen.last_tool_result is not None
    assert "rejected" in seen.last_tool_result


async def test_host_policy_rejects_blocked_patch_then_recovers(tmp_path: Path) -> None:
    evil = (
        "diff --git a/.git/config b/.git/config\n"
        "--- a/.git/config\n+++ b/.git/config\n@@ -1 +1 @@\n-x\n+pwned\n"
    )
    gateway = ScriptedGateway([_patch_action(evil), _patch_action()])
    rig = Rig(gateway, [_baseline_script() + _verified_script(), _verified_script()], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.AWAITING_APPROVAL
    seen = gateway.seen_contexts[-1]
    assert seen.last_tool_result is not None
    assert "rejected by host policy" in seen.last_tool_result


async def test_unknown_tool_is_a_policy_violation(tmp_path: Path) -> None:
    rogue = ToolAction(type="tool", tool="delete_everything", arguments={}, summary="Chaos.")
    gateway = ScriptedGateway([rogue, _patch_action()])
    rig = Rig(gateway, [_baseline_script() + _verified_script(), _verified_script()], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.AWAITING_APPROVAL
    seen = gateway.seen_contexts[-1]
    assert seen.last_tool_result is not None
    assert "unknown or host-only tool" in seen.last_tool_result


async def test_propose_patch_tool_is_hidden_from_the_model(tmp_path: Path) -> None:
    gateway = ScriptedGateway([_patch_action()])
    rig = Rig(gateway, [_baseline_script() + _verified_script(), _verified_script()], tmp_path)

    await rig.run()

    assert "propose_patch" not in gateway.seen_contexts[0].available_tools
    assert "read_file" in gateway.seen_contexts[0].available_tools


async def test_repair_loop_after_failed_verification(tmp_path: Path) -> None:
    first_ladder = [_ok("compile"), _ok("scanner"), _ok("security"), _failed("unit", "1 failed")]
    gateway = ScriptedGateway([_patch_action(), _patch_action()])
    rig = Rig(
        gateway,
        [_baseline_script() + first_ladder + _verified_script(), _verified_script()],
        tmp_path,
    )

    result = await rig.run()

    assert result.phase is RunPhase.AWAITING_APPROVAL
    assert "repairing" in rig.phases()
    seen = gateway.seen_contexts[-1]
    assert seen.last_tool_result is not None
    assert "verification failed" in seen.last_tool_result
    assert seen.check_results[-1].name == "unit"


async def test_verification_failure_after_repair_budget(tmp_path: Path) -> None:
    failing = [_ok("compile"), _ok("scanner"), _ok("security"), _failed("unit")]
    # Two repairs allowed by default limits; all three ladders fail.
    gateway = ScriptedGateway([_patch_action(), _patch_action(), _patch_action()])
    rig = Rig(
        gateway,
        [_baseline_script() + failing + failing + failing],
        tmp_path,
    )

    result = await rig.run()

    assert result.phase is RunPhase.VERIFICATION_FAILED


async def test_patch_oscillation_is_blocked(tmp_path: Path) -> None:
    patch_a = (
        "diff --git a/src/a.py b/src/a.py\n--- a/src/a.py\n+++ b/src/a.py\n@@ -1 +1 @@\n-a\n+b\n"
    )
    patch_b = (
        "diff --git a/src/a.py b/src/a.py\n--- a/src/a.py\n+++ b/src/a.py\n@@ -1 +1 @@\n-a\n+c\n"
    )
    failing = [_ok("compile"), _ok("scanner"), _ok("security"), _failed("unit")]
    gateway = ScriptedGateway(
        [_patch_action(patch_a), _patch_action(patch_b), _patch_action(patch_a), _patch_action()]
    )
    rig = Rig(
        gateway,
        [_baseline_script() + failing + failing + _verified_script(), _verified_script()],
        tmp_path,
        extra_limits={"patch_attempts": 4},
    )

    result = await rig.run()

    assert result.phase is RunPhase.AWAITING_APPROVAL
    outcomes = [
        turn.outcome for context in gateway.seen_contexts for turn in context.recent_actions
    ]
    assert any("oscillat" in outcome for outcome in outcomes)


async def test_stagnation_ends_the_run(tmp_path: Path) -> None:
    gateway = ScriptedGateway([_complete_action()] * 10)
    rig = Rig(gateway, [_baseline_script()], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.BUDGET_EXHAUSTED


async def test_baseline_without_reproduction_is_rejected(tmp_path: Path) -> None:
    not_reproduced = [
        _ok("compile"),
        _failed("scanner", "semgrep: 1 finding"),
        _ok("security"),  # oracle did not reproduce
    ]
    rig = Rig(ScriptedGateway([_patch_action()]), [not_reproduced], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.FINDING_NOT_REPRODUCIBLE


async def test_model_unavailable_mid_run(tmp_path: Path) -> None:
    class DyingGateway:
        async def health(self) -> ModelHealth:
            return ModelHealth(ok=True)

        async def next_action(self, context: object) -> AgentAction:
            raise ModelUnavailable("connection reset")

    rig = Rig(DyingGateway(), [_baseline_script()], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.MODEL_UNAVAILABLE
    state = json.loads((rig.run_dir / "run_state.json").read_text())
    assert state["phase"] == "model_unavailable"
    assert rig.sessions[0].closed


async def test_clean_replay_failure_ends_the_run(tmp_path: Path) -> None:
    gateway = ScriptedGateway([_patch_action()])
    replay_fail = [_ok("compile"), _failed("scanner"), _ok("security"), _ok("unit")]
    rig = Rig(gateway, [_baseline_script() + _verified_script(), replay_fail], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.CLEAN_REPLAY_FAILED
    assert all(check.stage == "clean_replay" for check in result.check_results[-4:])
    assert result.check_results[-3].expectation_met is False
    state = json.loads((rig.run_dir / "run_state.json").read_text())
    assert state["phase"] == "clean_replay_failed"


async def test_unexpected_session_error_persists_sandbox_error(tmp_path: Path) -> None:
    class BoomDiffSession(FakeSession):
        async def call(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
            if tool == "get_current_diff":
                raise RuntimeError("mcp pipe closed")
            return await super().call(tool, arguments)

    gateway = ScriptedGateway([_patch_action()])
    work = BoomDiffSession(_baseline_script() + _verified_script())
    runner = HarnessRunner(
        gateway=gateway,
        session_factory=lambda snapshot: work,
        run_dir=tmp_path / "run",
        snapshotter=_snapshot,
    )
    request = RunRequest(
        repo=Path("/tmp/demo"),
        commit="0" * 40,
        manifest=_manifest(),
        finding=_finding(),
    )

    result = await runner.run(request)

    assert result.phase is RunPhase.SANDBOX_ERROR
    state = json.loads((tmp_path / "run" / "run_state.json").read_text())
    assert state["phase"] == "sandbox_error"
    assert work.closed


async def test_teardown_cancel_does_not_overwrite_concluded_run(tmp_path: Path) -> None:
    class CancelOnExit(FakeSession):
        async def __aexit__(self, *args: object) -> None:
            self.closed = True
            raise asyncio.CancelledError

    gateway = ScriptedGateway([_patch_action()])
    work = CancelOnExit(_baseline_script() + _verified_script())
    replay = FakeSession(_verified_script())
    sessions = [work, replay]
    index = {"n": 0}

    def factory(snapshot: SnapshotArtifact) -> FakeSession:
        session = sessions[index["n"]]
        index["n"] += 1
        return session

    runner = HarnessRunner(
        gateway=gateway,
        session_factory=factory,
        run_dir=tmp_path / "run",
        snapshotter=_snapshot,
    )
    request = RunRequest(
        repo=Path("/tmp/demo"),
        commit="0" * 40,
        manifest=_manifest(),
        finding=_finding(),
    )

    result = await runner.run(request)

    assert result.phase is RunPhase.AWAITING_APPROVAL
    state = json.loads((tmp_path / "run" / "run_state.json").read_text())
    assert state["phase"] == "awaiting_approval"
    assert work.closed


async def test_teardown_error_does_not_overwrite_concluded_run(tmp_path: Path) -> None:
    class BoomOnExit(FakeSession):
        async def __aexit__(self, *args: object) -> None:
            self.closed = True
            raise RuntimeError("mcp cleanup failed")

    gateway = ScriptedGateway([_patch_action()])
    work = BoomOnExit(_baseline_script() + _verified_script())
    replay = FakeSession(_verified_script())
    sessions = [work, replay]
    index = {"n": 0}

    def factory(snapshot: SnapshotArtifact) -> FakeSession:
        session = sessions[index["n"]]
        index["n"] += 1
        return session

    runner = HarnessRunner(
        gateway=gateway,
        session_factory=factory,
        run_dir=tmp_path / "run",
        snapshotter=_snapshot,
    )
    request = RunRequest(
        repo=Path("/tmp/demo"),
        commit="0" * 40,
        manifest=_manifest(),
        finding=_finding(),
    )

    result = await runner.run(request)

    assert result.phase is RunPhase.AWAITING_APPROVAL
    state = json.loads((tmp_path / "run" / "run_state.json").read_text())
    assert state["phase"] == "awaiting_approval"
    assert work.closed


async def test_cancellation_marks_state_and_propagates(tmp_path: Path) -> None:
    class CancellingGateway:
        async def health(self) -> ModelHealth:
            return ModelHealth(ok=True)

        async def next_action(self, context: object) -> AgentAction:
            raise asyncio.CancelledError

    rig = Rig(CancellingGateway(), [_baseline_script()], tmp_path)

    with pytest.raises(asyncio.CancelledError):
        await rig.run()

    state = json.loads((rig.run_dir / "run_state.json").read_text())
    assert state["phase"] == "cancelled"
    assert rig.sessions[0].closed


async def test_cancel_persist_failure_does_not_replace_cancelled_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    class CancellingGateway:
        async def health(self) -> ModelHealth:
            return ModelHealth(ok=True)

        async def next_action(self, context: object) -> AgentAction:
            raise asyncio.CancelledError

    def boom_persist(self: HarnessRunner, result: object) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(HarnessRunner, "_persist", boom_persist)
    rig = Rig(CancellingGateway(), [_baseline_script()], tmp_path)

    with pytest.raises(asyncio.CancelledError):
        await rig.run()

    assert "persist failed during cancel" in capsys.readouterr().err
    assert not (rig.run_dir / "run_state.json").exists()
    assert rig.sessions[0].closed


async def test_invalid_output_keeps_last_tool_result(tmp_path: Path) -> None:
    """An empty reply between a read and a patch must not erase what was read."""

    class FlakyGateway(ScriptedGateway):
        def __init__(self) -> None:
            super().__init__([_read_action(), _patch_action()])
            self._failures = 2

        async def next_action(self, context: AgentContext) -> AgentAction:
            if len(self.seen_contexts) == 1 and self._failures:
                self._failures -= 1
                self.seen_contexts.append(context)
                raise InvalidModelOutput("endpoint response had no message content")
            return await super().next_action(context)

    gateway = FlakyGateway()
    rig = Rig(gateway, [_baseline_script() + _verified_script(), _verified_script()], tmp_path)

    result = await rig.run()

    assert result.phase is RunPhase.AWAITING_APPROVAL
    after_read = gateway.seen_contexts[1].last_tool_result or ""
    for seen in gateway.seen_contexts[2:4]:
        text = seen.last_tool_result or ""
        assert "previous output rejected by the host" in text
        assert after_read and after_read in text
        assert text.count("previous output rejected") == 1
        assert len(text) <= LAST_TOOL_RESULT_LIMIT


@pytest.mark.parametrize(
    "error_len",
    [
        LAST_TOOL_RESULT_LIMIT + 500,
        LAST_TOOL_RESULT_LIMIT - len(_REJECTION_PREFIX) - len(_KEPT_RESULT_HEADER),
        LAST_TOOL_RESULT_LIMIT - len(_REJECTION_PREFIX) - len(_KEPT_RESULT_HEADER) - 5,
        200,
    ],
)
def test_rejection_note_caps_combined_length_at_limit(error_len: int) -> None:
    error = "e" * error_len
    previous = "p" * LAST_TOOL_RESULT_LIMIT

    result = _rejection_note(error, previous)

    assert len(result) <= LAST_TOOL_RESULT_LIMIT
    assert result.startswith(_REJECTION_PREFIX)
    if error_len == 200:
        assert _KEPT_RESULT_HEADER in result
        assert len(result) == LAST_TOOL_RESULT_LIMIT
        assert result.endswith("…[truncated]")
    else:
        assert _KEPT_RESULT_HEADER not in result
