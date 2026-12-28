"""Gateway tests. No live endpoints: httpx.MockTransport only."""

from __future__ import annotations

import json
import ssl
from collections.abc import AsyncIterator, Callable

import httpx
import pytest

from patchcage.domain import (
    Finding,
    FindingSource,
    PatchAction,
    RunLimits,
    RunPhase,
    ToolAction,
)
from patchcage.gateway import (
    InvalidModelOutput,
    ModelUnavailable,
    OpenAICompatGateway,
    ScriptedGateway,
    ScriptExhaustedError,
)
from patchcage.harness.budgets import BudgetTracker
from patchcage.harness.context import AgentContext, build_context

BASE_URL = "http://model.test/v1/"  # trailing slash on purpose
KEY = "test-key-123"


def _context() -> AgentContext:
    finding = Finding(
        id="finding-1",
        source=FindingSource.MANUAL,
        title="SQL injection",
        description="User input reaches SQL.",
        severity="high",
        file_path="src/app.py",
        verification_recipe="sql_injection_oracle",
    )
    return build_context(
        finding=finding,
        phase=RunPhase.INVESTIGATING,
        budgets=BudgetTracker(limits=RunLimits()).snapshot(),
        available_tools=("read_file", "search_code"),
    )


def _tool_payload() -> str:
    return json.dumps(
        {
            "type": "tool",
            "tool": "read_file",
            "arguments": {"path": "src/app.py"},
            "summary": "Inspect the query.",
        }
    )


def _completion(content: str) -> httpx.Response:
    return httpx.Response(
        200,
        json={"choices": [{"message": {"role": "assistant", "content": content}}]},
    )


def _gateway(handler: Callable[[httpx.Request], httpx.Response]) -> OpenAICompatGateway:
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return OpenAICompatGateway(BASE_URL, "test-model", client=client)


@pytest.fixture
def tls_error() -> ssl.SSLError:
    return ssl.SSLError(ssl.SSL_ERROR_SSL, "[SSL: SSLV3_ALERT_BAD_RECORD_MAC] synthetic")


async def test_scripted_gateway_replays_actions_in_order() -> None:
    actions = [
        ToolAction(type="tool", tool="read_file", arguments={"path": "a.py"}, summary="Read."),
        PatchAction(type="patch", diff="diff --git a/a.py b/a.py\n", summary="Fix."),
    ]
    gateway = ScriptedGateway(actions)

    first = await gateway.next_action(_context())
    second = await gateway.next_action(_context())

    assert first == actions[0]
    assert second == actions[1]
    assert len(gateway.seen_contexts) == 2


async def test_scripted_gateway_raises_when_exhausted() -> None:
    gateway = ScriptedGateway([])
    with pytest.raises(ScriptExhaustedError):
        await gateway.next_action(_context())


async def test_scripted_gateway_health_flag() -> None:
    assert (await ScriptedGateway([]).health()).ok
    assert not (await ScriptedGateway([], healthy=False).health()).ok


async def test_openai_compat_parses_valid_action(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return _completion(_tool_payload())

    action = await _gateway(handler).next_action(_context())

    assert isinstance(action, ToolAction)
    assert len(seen) == 1
    request = seen[0]
    assert request.url == httpx.URL("http://model.test/v1/chat/completions")
    assert request.headers["Authorization"] == f"Bearer {KEY}"
    body = json.loads(request.content)
    assert body["model"] == "test-model"
    assert body["max_tokens"] == 4096
    assert body["response_format"] == {"type": "json_object"}
    assert body["messages"][0]["role"] == "system"


@pytest.mark.parametrize(
    ("base_url", "model_id", "effort"),
    [
        ("https://opencode.ai/zen/go/v1/", "glm-5.3-flash", "low"),
        ("https://opencode.ai/inference/go/v1", "glm-5.3-flash", "low"),
        (BASE_URL, "glm-5.3-flash", None),
        ("https://opencode.ai/zen/go/v1", "other-model", None),
    ],
)
async def test_opencode_go_glm_flash_bounds_reasoning(
    base_url: str,
    model_id: str,
    effort: str | None,
) -> None:
    bodies: list[dict[str, object]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        bodies.append(body)
        if effort is not None and body.get("reasoning_effort") != effort:
            return httpx.Response(
                200, json={"choices": [{"finish_reason": "length", "message": {"content": None}}]},
            )
        if "response_format" in body:
            return httpx.Response(400, json={"error": "unsupported response_format"})
        return _completion(_tool_payload())

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        gateway = OpenAICompatGateway(base_url, model_id, client=client)
        assert isinstance(await gateway.next_action(_context()), ToolAction)

    assert len(bodies) == 2
    assert all(body.get("reasoning_effort") == effort for body in bodies)
    assert all(body["max_tokens"] == 4096 for body in bodies)


async def test_endpoint_output_is_bounded_while_streaming() -> None:
    class Flood(httpx.AsyncByteStream):
        consumed = 0
        closed = False

        async def __aiter__(self) -> AsyncIterator[bytes]:
            for _ in range(1000):
                self.consumed += 1
                yield b"x" * 8192

        async def aclose(self) -> None:
            self.closed = True

    stream = Flood()
    gateway = _gateway(lambda _: httpx.Response(200, stream=stream))
    with pytest.raises(InvalidModelOutput, match="size cap"):
        await gateway.next_action(_context())
    assert stream.consumed < 130
    assert stream.closed


def test_openai_compat_headers_merge_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    monkeypatch.setenv(
        "PATCHCAGE_MODEL_HTTP_HEADERS",
        json.dumps({"api-key": "azure-key"}),
    )
    headers = _gateway(lambda r: _completion(_tool_payload()))._headers()
    assert headers["Authorization"] == f"Bearer {KEY}"
    assert headers["api-key"] == "azure-key"


def test_openai_compat_extra_authorization_wins(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    monkeypatch.setenv(
        "PATCHCAGE_MODEL_HTTP_HEADERS",
        json.dumps({"Authorization": "Bearer extra"}),
    )
    headers = _gateway(lambda r: _completion(_tool_payload()))._headers()
    assert headers["Authorization"] == "Bearer extra"
    assert sum(1 for key in headers if key.lower() == "authorization") == 1


async def test_openai_compat_invalid_extra_headers_fail_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = "{not json"
    monkeypatch.setenv("PATCHCAGE_MODEL_HTTP_HEADERS", raw)
    health = await _gateway(lambda r: _completion(_tool_payload())).health()
    assert health.ok is False
    assert health.detail == "invalid extra headers"
    assert raw not in health.detail
    with pytest.raises(ModelUnavailable) as excinfo:
        await _gateway(lambda r: _completion(_tool_payload())).next_action(_context())
    assert raw not in str(excinfo.value)
    assert "PATCHCAGE_MODEL_HTTP_HEADERS" in str(excinfo.value)


@pytest.mark.parametrize(
    "error_body",
    [
        {"error": "unknown field response_format"},
        {"error": {"message": "This model does not support json_schema or json_object"}},
    ],
)
async def test_openai_compat_retries_without_json_object_on_400(
    monkeypatch: pytest.MonkeyPatch,
    error_body: dict[str, object],
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    bodies: list[dict[str, object]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        bodies.append(body)
        if "response_format" in body:
            return httpx.Response(400, json=error_body)
        return _completion(_tool_payload())

    action = await _gateway(handler).next_action(_context())

    assert isinstance(action, ToolAction)
    assert len(bodies) == 2
    assert bodies[0]["response_format"] == {"type": "json_object"}
    assert "response_format" not in bodies[1]


@pytest.mark.parametrize(
    "error_body",
    [
        {"error": "invalid model"},
        {"error": {"message": "max_tokens too large"}},
        None,
    ],
)
async def test_openai_compat_does_not_retry_unrelated_400(
    monkeypatch: pytest.MonkeyPatch,
    error_body: dict[str, object] | None,
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if error_body is None:
            return httpx.Response(400)
        return httpx.Response(400, json=error_body)

    with pytest.raises(ModelUnavailable, match="HTTP 400"):
        await _gateway(handler).next_action(_context())
    assert calls == 1


async def test_openai_compat_retries_once_after_malformed_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    calls: list[dict[str, object]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if len(calls) == 1:
            return _completion("```json\n definitely not the schema")
        return _completion(_tool_payload())

    action = await _gateway(handler).next_action(_context())

    assert isinstance(action, ToolAction)
    assert len(calls) == 2
    retry_messages = calls[1]["messages"]
    assert [m["role"] for m in retry_messages] == ["system", "user", "assistant", "user"]


async def test_openai_compat_raises_after_repeated_malformed_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)

    def handler(request: httpx.Request) -> httpx.Response:
        return _completion("not json at all")

    with pytest.raises(InvalidModelOutput):
        await _gateway(handler).next_action(_context())


@pytest.mark.parametrize(
    "content",
    ["private-model-text", json.dumps({"type": "private-model-text"})],
)
async def test_invalid_action_error_does_not_echo_model_text(content: str) -> None:
    with pytest.raises(InvalidModelOutput) as excinfo:
        await _gateway(lambda _: _completion(content)).next_action(_context())

    assert "private-model-text" not in str(excinfo.value)
    if content.startswith("{"):
        assert "union_tag_invalid" in str(excinfo.value)


@pytest.mark.parametrize("content", [None, '{"type":', _tool_payload()])
@pytest.mark.parametrize("reported_reasoning", [4096, "private-usage"])
async def test_reasoning_exhaustion_reports_token_limit_without_echoing_reasoning(
    content: str | None,
    reported_reasoning: int | str,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "length",
                        "message": {"content": content, "reasoning_content": "private-reasoning"},
                    }
                ],
                "usage": {"completion_tokens_details": {"reasoning_tokens": reported_reasoning}},
            },
        )

    with pytest.raises(InvalidModelOutput, match="token limit") as excinfo:
        await _gateway(handler).next_action(_context())
    assert "private-reasoning" not in str(excinfo.value)
    assert "private-usage" not in str(excinfo.value)
    assert "max_tokens=4096" in str(excinfo.value)
    assert ("reasoning_tokens=4096" in str(excinfo.value)) == (reported_reasoning == 4096)


async def test_openai_compat_missing_api_key_still_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("PATCHCAGE_MODEL_API_KEY", raising=False)
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return _completion(_tool_payload())

    action = await _gateway(handler).next_action(_context())

    assert isinstance(action, ToolAction)
    assert "Authorization" not in seen[0].headers


async def test_openai_compat_timeout_maps_to_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(ModelUnavailable, match="timed out"):
        await _gateway(handler).next_action(_context())


@pytest.mark.parametrize("during_body", [False, True], ids=["request", "response-body"])
async def test_openai_compat_tls_error_maps_to_unavailable(
    tls_error: ssl.SSLError,
    during_body: bool,
) -> None:
    calls = 0

    class BrokenStream(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b"partial"
            raise tls_error

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if during_body:
            return httpx.Response(200, stream=BrokenStream())
        raise tls_error

    with pytest.raises(ModelUnavailable, match="endpoint unreachable") as excinfo:
        await _gateway(handler).next_action(_context())
    assert calls == 1
    assert excinfo.value.__cause__ is tls_error
    assert str(tls_error) not in str(excinfo.value)


async def test_openai_compat_error_redacts_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": f"bad key {KEY}"})

    with pytest.raises(ModelUnavailable) as excinfo:
        await _gateway(handler).next_action(_context())
    assert KEY not in str(excinfo.value)
    assert "401" in str(excinfo.value)


@pytest.mark.parametrize(
    "error_type", [httpx.ConnectError, httpx.ReadTimeout, httpx.InvalidURL, ssl.SSLError]
)
@pytest.mark.parametrize("with_userinfo", [False, True])
async def test_openai_compat_transport_errors_omit_endpoint(
    monkeypatch: pytest.MonkeyPatch, error_type: type[Exception], with_userinfo: bool
) -> None:
    monkeypatch.delenv("PATCHCAGE_MODEL_API_KEY", raising=False)
    monkeypatch.delenv("PATCHCAGE_MODEL_HTTP_HEADERS", raising=False)
    userinfo = "synthetic-user:synthetic-pass@" if with_userinfo else ""
    endpoint = f"https://{userinfo}fixture.invalid/v1?api_key=synthetic-query#synthetic-fragment"

    def handler(request: httpx.Request) -> httpx.Response:
        raise error_type(f"offline failure: {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        gateway = OpenAICompatGateway(endpoint, "test-model", client=client)
        health = await gateway.health()
        assert not health.ok
        assert health.detail == "endpoint unreachable"
        with pytest.raises(ModelUnavailable) as excinfo:
            await gateway.next_action(_context())
        expected = "timed out" if error_type is httpx.ReadTimeout else "unreachable"
        assert str(excinfo.value) == f"model endpoint {expected}"


async def test_openai_compat_response_without_content_is_invalid(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"choices": [{"message": {}}]})

    with pytest.raises(InvalidModelOutput):
        await _gateway(handler).next_action(_context())


async def test_openai_compat_health(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)

    def up(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/models"
        return httpx.Response(200, json={"data": []})

    assert (await _gateway(up).health()).ok

    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    health = await _gateway(down).health()
    assert not health.ok
    assert "unreachable" in health.detail


async def test_openai_compat_health_tls_error(tls_error: ssl.SSLError) -> None:
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        raise tls_error

    health = await _gateway(handler).health()
    assert not health.ok
    assert "unreachable" in health.detail
    assert str(tls_error) not in health.detail
    assert calls == 1


async def test_openai_compat_health_invalid_url() -> None:
    gateway = OpenAICompatGateway("http://127.0.0.1:notaport", "test-model")
    try:
        health = await gateway.health()
        assert not health.ok
        assert "unreachable" in health.detail
    finally:
        await gateway.aclose()


async def test_openai_compat_health_without_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PATCHCAGE_MODEL_API_KEY", raising=False)
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"data": []})

    assert (await _gateway(handler).health()).ok
    assert seen[0].url.path == "/v1/models"
    assert "Authorization" not in seen[0].headers


async def test_openai_compat_role_prompt_composes_contract_last(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    from patchcage.prompt_profiles import load_prompt_profile

    profile = load_prompt_profile("unrestricted")
    captured: dict[str, str] = {}
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        body = json.loads(request.content)
        captured["system"] = body["messages"][0]["content"]
        return _completion(_tool_payload())

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    gateway = OpenAICompatGateway(
        BASE_URL,
        "test-model",
        client=client,
        role_prompt=profile.system_prompt,
    )

    assert isinstance(await gateway.next_action(_context()), ToolAction)

    system = captured["system"]
    # Role context leads, the action contract closes — the envelope rules
    # the host parses are always the final instructions the model reads.
    assert system.startswith(profile.system_prompt.strip())
    assert system.endswith(
        "- A failed baseline scanner or security check means the finding was reproduced,\n"
        "  not that the harness is broken.\n"
    )
    assert system.count("Reply with a single JSON object") == 1
    await client.aclose()


async def test_openai_compat_role_prompt_none_keeps_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    captured: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        captured["system"] = body["messages"][0]["content"]
        return _completion(_tool_payload())

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    gateway = OpenAICompatGateway(BASE_URL, "test-model", client=client)

    assert isinstance(await gateway.next_action(_context()), ToolAction)

    from patchcage.gateway.openai_compat import _SYSTEM_PROMPT

    assert captured["system"] == _SYSTEM_PROMPT
    await client.aclose()


async def test_openai_compat_override_replaces_system_prompt_verbatim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PATCHCAGE_MODEL_API_KEY", KEY)
    from patchcage.prompt_profiles import load_prompt_profile

    profile = load_prompt_profile("unrestricted")
    captured: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        captured["system"] = body["messages"][0]["content"]
        return _completion(_tool_payload())

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    gateway = OpenAICompatGateway(
        BASE_URL,
        "test-model",
        client=client,
        system_prompt_override=profile.system_prompt,
    )

    assert isinstance(await gateway.next_action(_context()), ToolAction)

    # Replace mode: the system message IS the profile text, byte-for-byte.
    # No harness contract is appended after it.
    assert captured["system"] == profile.system_prompt
    assert captured["system"].endswith("work log entry, because that is what it is.\n")
    await client.aclose()


async def test_openai_compat_blank_override_is_rejected() -> None:
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: _completion("")))
    with pytest.raises(ValueError, match="system_prompt_override"):
        OpenAICompatGateway(
            BASE_URL, "test-model", client=client, system_prompt_override="   "
        )
    await client.aclose()
