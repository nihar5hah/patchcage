"""DockerWorkspaceSession leak path — no Docker daemon required."""

from __future__ import annotations

import asyncio
from unittest.mock import Mock

import pytest

from patchcage.domain import CheckResult, CheckStatus, Finding, FindingSource, ProjectManifest
from patchcage.harness.docker_session import DockerWorkspaceSession
from patchcage.sandbox.docker_runtime import Sandbox
from patchcage.snapshot import SnapshotArtifact


def _manifest() -> ProjectManifest:
    return ProjectManifest.model_validate(
        {
            "version": 1,
            "project": {"name": "demo", "language": "python"},
            "runtime": {"image": "patchcage/python-demo:dev"},
            "scope": {
                "readable": ["src/**"],
                "writable": ["src/**"],
                "blocked": [".git/**"],
            },
            "checks": {
                "compile": {"argv": ["true"], "timeout_seconds": 1},
                "scanner": {"argv": ["true"], "timeout_seconds": 1},
                "unit": {"argv": ["true"], "timeout_seconds": 1},
                "security": {"argv": ["true"], "timeout_seconds": 1},
            },
        }
    )


def _finding() -> Finding:
    return Finding(
        id="sql-1",
        source=FindingSource.MANUAL,
        title="SQL injection",
        description="User input reaches SQL.",
        severity="high",
        file_path="src/app.py",
        verification_recipe="sql_injection_oracle",
    )


def _snapshot() -> SnapshotArtifact:
    return SnapshotArtifact(
        commit_sha="0" * 40,
        raw_sha256="0" * 64,
        snapshot_sha256="0" * 64,
        sanitized_archive_sha256="0" * 64,
        entries=(),
        archive=b"",
    )


class FakeRuntime:
    def __init__(self) -> None:
        self.cleaned: list[Sandbox] = []
        self.sandbox = Sandbox(
            run_id="run-1",
            image_id="img",
            volume_name="vol",
            container_id="ctr",
            baseline_sha="0" * 40,
        )

    def create_work_sandbox(self, **kwargs: object) -> Sandbox:
        return self.sandbox

    def cleanup(self, sandbox: Sandbox) -> None:
        self.cleaned.append(sandbox)


@pytest.mark.parametrize("name", ["compile", "scanner", "security", "unit"])
@pytest.mark.parametrize(
    ("timeout", "setup_seconds", "expected"),
    [(0.25, 0.0, 0.25), (0.25, 0.125, 0.125), (0.25, 0.5, 0.0), (5.0, 0.125, 1.0)],
)
def test_host_check_caps_process_timeout_by_remaining_run_budget(
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    timeout: float,
    setup_seconds: float,
    expected: float,
) -> None:
    now = 0.0
    check = Mock(id="check-container")

    class CheckRuntime(FakeRuntime):
        def create_check_container(self, sandbox: Sandbox) -> Mock:
            nonlocal now
            assert sandbox is self.sandbox
            now += setup_seconds
            return check

    runtime = CheckRuntime()
    result = CheckResult(
        name=name, status=CheckStatus.PASSED, exit_code=0, duration_ms=1, summary="fixture"
    )
    command = Mock(return_value=result)
    monkeypatch.setattr("patchcage.sandbox.check_runner.monotonic", lambda: now)
    monkeypatch.setattr("patchcage.sandbox.check_runner.run_local_command", command)
    session = DockerWorkspaceSession(
        runtime=runtime,  # type: ignore[arg-type]
        image="patchcage/python-demo:dev",
        snapshot=_snapshot(),
        manifest=_manifest(),
        finding=_finding(),
    )
    session._sandbox = runtime.sandbox

    assert session.run_host_check(name, timeout_seconds=timeout) is result
    assert command.call_args.kwargs["timeout_seconds"] == pytest.approx(expected)
    assert command.call_args.kwargs["name"] == name
    check.remove.assert_called_once_with(force=True)


class BoomMCP:
    def __init__(self, container_id: str) -> None:
        self.container_id = container_id

    async def __aenter__(self) -> BoomMCP:
        raise RuntimeError("mcp failed")

    async def __aexit__(self, *args: object) -> None:
        return None


class BoomMCPExit:
    def __init__(self, container_id: str) -> None:
        self.container_id = container_id

    async def __aenter__(self) -> BoomMCPExit:
        return self

    async def __aexit__(self, *args: object) -> None:
        raise RuntimeError("mcp exit failed")


async def test_mcp_connect_failure_cleans_up_sandbox(monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = FakeRuntime()
    monkeypatch.setattr(
        "patchcage.harness.docker_session.WorkspaceMCPClient", BoomMCP
    )
    session = DockerWorkspaceSession(
        runtime=runtime,  # type: ignore[arg-type]
        image="patchcage/python-demo:dev",
        snapshot=_snapshot(),
        manifest=_manifest(),
        finding=_finding(),
    )

    with pytest.raises(RuntimeError, match="mcp failed"):
        await session.__aenter__()

    assert runtime.cleaned == [runtime.sandbox]
    assert session._sandbox is None
    assert session._mcp is None


async def test_cleanup_failure_does_not_replace_cancelled_error(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    class BoomCleanup(FakeRuntime):
        def cleanup(self, sandbox: Sandbox) -> None:
            self.cleaned.append(sandbox)
            raise RuntimeError("cleanup failed")

    runtime = BoomCleanup()
    monkeypatch.setattr(
        "patchcage.harness.docker_session.WorkspaceMCPClient", BoomMCPExit
    )
    session = DockerWorkspaceSession(
        runtime=runtime,  # type: ignore[arg-type]
        image="patchcage/python-demo:dev",
        snapshot=_snapshot(),
        manifest=_manifest(),
        finding=_finding(),
    )
    await session.__aenter__()
    await session.__aexit__(asyncio.CancelledError, asyncio.CancelledError(), None)
    assert runtime.cleaned == [runtime.sandbox]
    assert session._sandbox is None
    err = capsys.readouterr().err
    assert "mcp close failed during cancel" in err
    assert "sandbox cleanup failed during cancel" in err


async def test_mcp_exit_failure_still_cleans_up_sandbox(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = FakeRuntime()
    monkeypatch.setattr(
        "patchcage.harness.docker_session.WorkspaceMCPClient", BoomMCPExit
    )
    session = DockerWorkspaceSession(
        runtime=runtime,  # type: ignore[arg-type]
        image="patchcage/python-demo:dev",
        snapshot=_snapshot(),
        manifest=_manifest(),
        finding=_finding(),
    )

    await session.__aenter__()
    with pytest.raises(RuntimeError, match="mcp exit failed"):
        await session.__aexit__(None, None, None)

    assert runtime.cleaned == [runtime.sandbox]
    assert session._sandbox is None
    assert session._mcp is None
