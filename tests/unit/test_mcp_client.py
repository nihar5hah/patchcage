"""Exercise the installed MCP SDK over stdio, without Docker or a model."""

from __future__ import annotations

import asyncio
import sys
from unittest.mock import AsyncMock

import pytest
from mcp import Client, StdioServerParameters
from mcp.shared.exceptions import MCPError
from mcp.types import REQUEST_TIMEOUT

from patchcage.gateway.base import InvalidModelOutput, ModelUnavailable
from patchcage.mcp import MCPToolError, WorkspaceMCPClient

SERVER = """
import asyncio
from mcp.server import MCPServer

server = MCPServer("timeout-fixture")

@server.tool()
async def echo(delay: float = 0) -> dict[str, bool]:
    await asyncio.sleep(delay)
    return {"ok": True}

server.run(transport="stdio")
"""


def _stdio_workspace(monkeypatch: pytest.MonkeyPatch, code: str = SERVER) -> WorkspaceMCPClient:
    params = StdioServerParameters(command=sys.executable, args=["-c", code])
    monkeypatch.setattr("patchcage.mcp.client.StdioServerParameters", lambda **kwargs: params)
    return WorkspaceMCPClient("unused", timeout_seconds=2)


async def test_idle_between_requests_does_not_expire_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with asyncio.timeout(8):
        async with _stdio_workspace(monkeypatch) as client:
            assert "echo" in await client.list_tools()
            assert await client.call("echo") == {"ok": True}
            await asyncio.sleep(2.5)
            assert await client.call("echo") == {"ok": True}


@pytest.mark.parametrize("operation", ["initialize", "call"])
async def test_request_timeout_has_safe_diagnosis(
    monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    code = "import time; time.sleep(60)" if operation == "initialize" else SERVER
    async with asyncio.timeout(8):
        with pytest.raises(MCPToolError, match="^workspace MCP request timed out$") as caught:
            async with _stdio_workspace(monkeypatch, code) as client:
                await client.call("echo", {"delay": 60})
    assert caught.value.code == "MCP_TIMEOUT"


@pytest.mark.parametrize(
    "error",
    [
        ModelUnavailable("synthetic unavailable"),
        InvalidModelOutput("synthetic invalid output"),
        ExceptionGroup("original body group", [ModelUnavailable("synthetic unavailable")]),
    ],
)
async def test_stdio_teardown_preserves_body_exception_identity(
    monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    workspace = _stdio_workspace(monkeypatch)
    async with asyncio.timeout(8):
        with pytest.raises(type(error)) as caught:
            async with workspace as client:
                assert await client.call("echo") == {"ok": True}
                raise error
    assert caught.value is error
    assert workspace._client is None


@pytest.mark.parametrize(
    "error",
    [
        TimeoutError("non-MCP timeout"),
        ExceptionGroup(
            "mixed failure",
            [MCPError(REQUEST_TIMEOUT, "fixture timeout"), ValueError("fixture failure")],
        ),
    ],
)
async def test_other_session_errors_are_not_reclassified(
    monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    with pytest.raises(type(error)) as caught:
        async with _stdio_workspace(monkeypatch):
            raise error
    assert caught.value is error


@pytest.mark.parametrize(
    "teardown_kind", ["independent", "timeout", "singleton", "mixed", "duplicate", "base"]
)
async def test_separate_teardown_errors_are_preserved(
    monkeypatch: pytest.MonkeyPatch, teardown_kind: str
) -> None:
    body_error = ModelUnavailable("synthetic unavailable")
    teardown_error = ValueError("synthetic teardown failure")
    errors = {
        "independent": teardown_error,
        "timeout": TimeoutError("non-MCP teardown timeout"),
        "singleton": ExceptionGroup("separate error", [ModelUnavailable(str(body_error))]),
        "mixed": ExceptionGroup(
            "mixed teardown", [ExceptionGroup("body wrapper", [body_error]), teardown_error]
        ),
        "duplicate": ExceptionGroup("duplicate body", [body_error, body_error]),
        "base": BaseExceptionGroup("mixed cancellation", [body_error, asyncio.CancelledError()]),
    }
    exit_error = errors[teardown_kind]
    sdk_client = AsyncMock(spec=Client)
    sdk_client.__aexit__.side_effect = exit_error
    monkeypatch.setattr("patchcage.mcp.client.Client", lambda *args, **kwargs: sdk_client)
    workspace = WorkspaceMCPClient("unused")

    with pytest.raises(type(exit_error)) as caught:
        async with workspace:
            raise body_error

    assert caught.value is exit_error
    assert workspace._client is None


async def test_timeout_diagnosis_does_not_include_peer_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(MCPToolError) as caught:
        async with _stdio_workspace(monkeypatch):
            raise MCPError(REQUEST_TIMEOUT, "private-response-marker")
    assert str(caught.value) == "workspace MCP request timed out"
