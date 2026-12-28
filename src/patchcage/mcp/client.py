from __future__ import annotations

import asyncio
import json
from typing import Any

from mcp import Client, StdioServerParameters
from mcp.shared.exceptions import MCPError
from mcp.types import REQUEST_TIMEOUT

# Must exceed the largest legitimate result: a max-size patch (limits.patch_bytes,
# default 65_536) returns from get_current_diff with git-regenerated overhead, and
# read_file's 64_000-byte content cap grows under JSON escaping.
MAX_RESULT_BYTES = 256_000


class MCPToolError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _parse_tool_error(text: str) -> MCPToolError:
    for part in text.split(":"):
        token = part.strip().split()[0] if part.strip() else ""
        if (
            token.startswith("DENY_")
            or token.endswith("_FAILED")
            or token
            in {
                "SEARCH_TIMEOUT",
                "TOOL_ERROR",
                "RESULT_TOO_LARGE",
                "UNSTRUCTURED_RESULT",
            }
        ):
            return MCPToolError(token, text)
    return MCPToolError("TOOL_ERROR", text)


def _is_mcp_timeout(error: Exception) -> bool:
    if isinstance(error, ExceptionGroup):
        return all(_is_mcp_timeout(inner) for inner in error.exceptions)
    return isinstance(error, MCPError) and error.code == REQUEST_TIMEOUT


class WorkspaceMCPClient:
    def __init__(self, container_id: str, *, timeout_seconds: float = 90) -> None:
        self._params = StdioServerParameters(
            command="docker",
            args=[
                "exec",
                "-i",
                "-u",
                "1000:1000",
                "-w",
                "/workspace",
                "-e",
                "PYTHONUNBUFFERED=1",
                container_id,
                "python",
                "-I",
                "-m",
                "patchcage_workspace",
            ],
        )
        self._timeout_seconds = timeout_seconds
        self._client: Client | None = None

    async def __aenter__(self) -> WorkspaceMCPClient:
        # MCP v2 applies this limit per request, so model work between calls may idle.
        self._client = Client(self._params, read_timeout_seconds=self._timeout_seconds)
        try:
            # Auto-discovery uses its own SDK timeout; bound the whole startup too.
            async with asyncio.timeout(self._timeout_seconds):
                await self._client.__aenter__()
        except Exception as error:
            self._client = None
            if isinstance(error, TimeoutError) or _is_mcp_timeout(error):
                raise MCPToolError("MCP_TIMEOUT", "workspace MCP request timed out") from None
            raise
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> None:
        assert self._client is not None
        try:
            await self._client.__aexit__(exc_type, exc, tb)
        except Exception as error:
            if _is_mcp_timeout(error):
                raise MCPToolError("MCP_TIMEOUT", "workspace MCP request timed out") from None
            # SDK task groups can wrap the body exception even after a clean teardown.
            while (
                error is not exc
                and isinstance(error, ExceptionGroup)
                and len(error.exceptions) == 1
            ):
                error = error.exceptions[0]
            if error is exc:
                return None
            raise
        finally:
            self._client = None

    @property
    def client(self) -> Client:
        if self._client is None:
            raise RuntimeError("MCP client is not connected")
        return self._client

    async def list_tools(self) -> dict[str, dict[str, Any]]:
        result = await self.client.list_tools()
        return {
            tool.name: {"description": tool.description or "", "input_schema": tool.input_schema}
            for tool in result.tools
        }

    async def call(self, name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        result = await self.client.call_tool(name, arguments or {})
        if result.is_error:
            text = ""
            if result.content:
                block = result.content[0]
                text = getattr(block, "text", str(block))
            raise _parse_tool_error(text)
        payload = result.structured_content
        if payload is None:
            raise MCPToolError("UNSTRUCTURED_RESULT", f"{name} returned no structured content")
        encoded = json.dumps(payload)
        if len(encoded.encode()) > MAX_RESULT_BYTES:
            raise MCPToolError(
                "RESULT_TOO_LARGE",
                f"{name} result exceeded {MAX_RESULT_BYTES} bytes",
            )
        if not isinstance(payload, dict):
            raise MCPToolError("UNSTRUCTURED_RESULT", f"{name} structured content is not an object")
        return payload
