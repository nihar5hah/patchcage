"""Authenticated REST contracts with mock HTTP transport; no live ARTEX requests."""

from __future__ import annotations

import importlib.util
import io
import json
import signal
import socket
import subprocess
import threading
import time
from contextlib import contextmanager, suppress
from pathlib import Path

import httpx
import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/artex_bridge.py"


@pytest.fixture
def api_bridge(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("artex_bridge_api_tests", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    (tmp_path / "docker-compose.yml").write_text("services: {}\n")
    for name in ("ARTEX_API_TOKEN", "ARTEX_ADMIN_PASSWORD", "ARTEX_URL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(module, "compose_command", lambda *args, **kwargs: ["fixture-compose"])
    # Exercise both native Compose configuration reads without running Compose.
    def run(argv, **kwargs):
        content = {
            "services": {"artex": {
                "environment": {
                    "ARTEX_API_TOKEN": "fixture-token",
                    "ARTEX_ADMIN_PASSWORD": "fixture-password",
                    "ARTEX_URL": "",
                },
                "ports": [{"target": 8787, "published": "9876", "host_ip": "0.0.0.0"}],
            }},
        }
        return subprocess.CompletedProcess(argv, 0, json.dumps(content), "")
    monkeypatch.setattr(module, "_run_compose_process", run)
    return module, ["--compose-dir", str(tmp_path)]


def _transport(monkeypatch, handler):
    real_client = httpx.Client
    clients = []

    def client(**kwargs):
        clients.append(kwargs)
        return real_client(**kwargs, transport=httpx.MockTransport(handler))

    monkeypatch.setattr(httpx, "Client", client)
    return clients


def test_task_create_sends_actual_upstream_schema_and_keeps_auth_private(
    api_bridge, monkeypatch, capsys
):
    bridge, flags = api_bridge
    requests = []

    def handler(request):
        requests.append(request)
        assert request.url == "http://127.0.0.1:9876/api/tasks"
        assert request.headers["Authorization"] == "Bearer fixture-token"
        assert json.loads(request.content) == {
            "description": "Inspect explicit target http://fixture.invalid",
            "goal": "Find SQL injection", "name": "Fixture task", "timeout_seconds": 120,
            "llm_profile_ids": [3, 5],
        }
        return httpx.Response(201, json={
            "id": "7", "status": "running", "token": "unexpected-secret",
            "headers": {"Authorization": "Bearer fixture-token"},
            "description": "reflected fixture-password fixture-token",
        })

    clients = _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-create", "--description",
                        "Inspect explicit target http://fixture.invalid",
                        "--goal", "Find SQL injection",
                        "--name", "Fixture task", "--timeout-seconds", "120",
                        "--llm-profile-id", "3", "--llm-profile-id", "5"]) == 0
    captured = capsys.readouterr()
    result = json.loads(captured.out)
    assert result["action"] == "task-create"
    assert result["data"]["id"] == "7"
    assert "token" not in result["data"] and "headers" not in result["data"]
    assert "fixture-token" not in captured.out + captured.err
    assert "fixture-password" not in captured.out + captured.err
    assert len(requests) == 1
    assert all(not client["follow_redirects"] and not client["trust_env"] for client in clients)


def test_private_environment_password_login_and_token_refresh(api_bridge, monkeypatch, capsys):
    bridge, flags = api_bridge
    monkeypatch.setenv("ARTEX_API_TOKEN", "expired-token")
    monkeypatch.setenv("ARTEX_ADMIN_PASSWORD", "private-password")
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if request.url.path == "/api/auth/login":
            assert json.loads(request.content) == {
                "username": "ARTEX", "password": "private-password",
            }
            return httpx.Response(200, json={"token": "fresh-private-token"})
        if request.headers["Authorization"] == "Bearer expired-token":
            return httpx.Response(401, json={"error": "reflected private-password"})
        assert request.headers["Authorization"] == "Bearer fresh-private-token"
        return httpx.Response(200, json={"tasks": [], "active": ""})

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-list"]) == 0
    output = capsys.readouterr().out
    assert json.loads(output)["data"] == {"tasks": [], "active": ""}
    assert seen == ["/api/tasks", "/api/auth/login", "/api/tasks"]
    assert all(secret not in output for secret in (
        "expired-token", "private-password", "fresh-private-token",
    ))


@pytest.fixture
def browser_session(api_bridge, monkeypatch):
    bridge, flags = api_bridge
    monkeypatch.setenv("DSH_SUBPROCESS_CONTROL", "pipe")
    channel = {"bytes": b"", "opened": False, "closed": False}

    @contextmanager
    def fdopen(fd, mode):
        assert (fd, mode) == (7, "wb")
        channel["opened"] = True
        with io.BytesIO() as output:
            try:
                yield output
            finally:
                channel["bytes"] = output.getvalue()
                channel["closed"] = True

    monkeypatch.setattr(bridge.os, "fdopen", fdopen)

    def check_writable(fd, data):
        assert (fd, data) == (7, b"")
        return 0

    monkeypatch.setattr(bridge.os, "write", check_writable)
    return bridge, [*flags, "browser-session", "--expected-api-url",
                    "http://127.0.0.1:9876///"], channel


@pytest.mark.parametrize("initial_token", ["", "expired-private-token"])
def test_browser_session_refresh_stays_private_on_native_control_channel(
    browser_session, monkeypatch, capsys, watch_clock, initial_token,
):
    bridge, args, channel = browser_session
    monkeypatch.setenv("ARTEX_API_TOKEN", initial_token)
    monkeypatch.setenv("ARTEX_ADMIN_PASSWORD", "private-password")
    token = "fresh.private_token-~"
    seen = []

    def handler(request):
        assert channel["opened"] and not channel["closed"]
        assert channel["bytes"] == b""
        assert request.extensions["timeout"]["read"] == 10 - watch_clock["now"]
        seen.append((request.method, request.url.path))
        watch_clock["now"] += 2
        if request.url.path == "/api/auth/login":
            assert request.method == "POST"
            assert json.loads(request.content) == {
                "username": "ARTEX", "password": "private-password",
            }
            return httpx.Response(200, json={"token": token})
        assert request.method == "GET"
        assert request.url.path == "/api/tasks"
        assert dict(request.url.params) == {"page": "1", "limit": "1"}
        if request.headers["Authorization"] == "Bearer expired-private-token":
            return httpx.Response(401, json={"error": "private-password"})
        assert request.headers["Authorization"] == f"Bearer {token}"
        return httpx.Response(200, json={"tasks": [{"token": token}]})

    clients = _transport(monkeypatch, handler)
    assert bridge.main(args) == 0
    captured = capsys.readouterr()
    assert json.loads(captured.out) == {
        "ok": True, "action": "browser-session", "url": "http://127.0.0.1:9876",
        "authenticated": True,
    }
    assert captured.err == ""
    assert all(value not in captured.out for value in (
        "expired-private-token", "private-password", token,
    ))
    assert channel == {"bytes": token.encode("ascii"), "opened": True, "closed": True}
    expected = [("POST", "/api/auth/login"), ("GET", "/api/tasks")]
    assert seen == ([("GET", "/api/tasks")] if initial_token else []) + expected
    assert all(not client["follow_redirects"] and not client["trust_env"] for client in clients)


@pytest.mark.parametrize("token", ["a", "A" * 3800], ids=["short", "maximum"])
def test_browser_session_reuses_valid_token_without_login(
    browser_session, monkeypatch, capsys, token,
):
    bridge, args, channel = browser_session
    monkeypatch.setenv("ARTEX_API_TOKEN", token)
    seen = []

    def handler(request):
        seen.append(str(request.url))
        assert request.method == "GET"
        assert request.headers["Authorization"] == f"Bearer {token}"
        return httpx.Response(200, json={"tasks": []})

    _transport(monkeypatch, handler)
    assert bridge.main(args) == 0
    assert channel == {"bytes": token.encode("ascii"), "opened": True, "closed": True}
    assert seen == ["http://127.0.0.1:9876/api/tasks?page=1&limit=1"]
    assert json.loads(capsys.readouterr().out)["authenticated"] is True


@pytest.mark.parametrize("expected_url", [
    "http://127.0.0.1:8787", "https://127.0.0.1:9876", "http://localhost:9876",
    "http://127.0.0.1:9876/prefix", "", "not-a-url", "ftp://fixture.invalid",
    "http://private-password@fixture.invalid", "http://fixture.invalid?token=fixture-token",
    "http://fixture.invalid#fixture-token", "http://fixture.invalid/\n",
    "http://[invalid", "http://fixture.invalid:70000",
])
def test_browser_session_expected_url_guard_prevents_all_http_and_login(
    browser_session, monkeypatch, capsys, expected_url,
):
    bridge, args, channel = browser_session
    args[-1] = expected_url
    monkeypatch.setenv("ARTEX_ADMIN_PASSWORD", "private-password")
    clients = _transport(monkeypatch, lambda request: pytest.fail("HTTP/login request made"))
    assert bridge.main(args) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert clients == [] and channel["closed"] and channel["bytes"] == b""
    assert all(secret not in captured.out + captured.err for secret in (
        "private-password", "fixture-token",
    ))


@pytest.mark.parametrize("marker", [None, "", "inherit", "PIPE", "7"])
def test_browser_session_requires_native_control_marker_before_http(
    browser_session, monkeypatch, capsys, marker,
):
    bridge, args, channel = browser_session
    if marker is None:
        monkeypatch.delenv("DSH_SUBPROCESS_CONTROL", raising=False)
    else:
        monkeypatch.setenv("DSH_SUBPROCESS_CONTROL", marker)
    clients = _transport(monkeypatch, lambda request: pytest.fail("HTTP/login request made"))
    assert bridge.main(args) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert clients == [] and channel == {"bytes": b"", "opened": False, "closed": False}
    assert "fixture-" not in captured.out + captured.err


@pytest.mark.parametrize("stage", ["open", "writable"])
def test_browser_session_requires_writable_descriptor_before_http(
    browser_session, monkeypatch, capsys, stage,
):
    bridge, args, channel = browser_session

    def missing_fd(fd, mode):
        assert (fd, mode) == (7, "wb" if stage == "open" else b"")
        raise OSError("fixture-token fixture-password")

    if stage == "open":
        monkeypatch.setattr(bridge.os, "fdopen", missing_fd)
    else:
        monkeypatch.setattr(bridge.os, "write", missing_fd)
    clients = _transport(monkeypatch, lambda request: pytest.fail("HTTP/login request made"))
    assert bridge.main(args) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert clients == [] and channel["bytes"] == b""
    assert channel["closed"] == (stage == "writable")
    assert "fixture-" not in captured.out + captured.err


@pytest.mark.parametrize("source", ["saved", "login"])
@pytest.mark.parametrize("token", [
    None, 7, "", " ", "unsafe token", "unsafe\ttoken", "unsafe\r\ntoken", "unsafe\x00token",
    "unsafe\x1ftoken", "unsafe\x7ftoken", "unsafeé", "unsafe;token", "unsafe=token",
    'unsafe"token', "unsafe/token", "unsafe\\token", "A" * 3801,
], ids=["null", "integer", "empty", "space", "embedded-space", "tab", "crlf", "nul",
        "control", "del", "unicode", "semicolon", "equals", "quote", "slash", "backslash",
        "oversized"])
def test_browser_session_rejects_malformed_token_even_if_api_accepts_it(
    browser_session, monkeypatch, capsys, source, token,
):
    bridge, args, channel = browser_session
    if source == "saved":
        read_model = bridge.read_compose_model

        def model(*args, **kwargs):
            data = read_model(*args, **kwargs)
            data["services"]["artex"]["environment"]["ARTEX_API_TOKEN"] = token
            return data

        monkeypatch.setattr(bridge, "read_compose_model", model)
    else:
        monkeypatch.setenv("ARTEX_ADMIN_PASSWORD", "private-password")

    def handler(request):
        if request.url.path == "/api/auth/login":
            return httpx.Response(200, json={"token": token})
        return httpx.Response(200, json={"tasks": []})

    _transport(monkeypatch, handler)
    assert bridge.main(args) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert channel["closed"] and channel["bytes"] == b""
    assert captured.err == ""
    assert all(value not in captured.out for value in (
        "private-password", "unsafe", "A" * 100,
    ))


@pytest.mark.parametrize("failure", ["auth", "connect", "timeout", "invalid-json"])
def test_browser_session_auth_or_transport_failure_has_no_secret_diagnostics(
    browser_session, monkeypatch, capsys, failure,
):
    bridge, args, channel = browser_session
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if failure == "auth":
            return httpx.Response(401, json={"error": "fixture-token fixture-password"})
        if failure == "connect":
            raise httpx.ConnectError("fixture-token fixture-password")
        if failure == "timeout":
            raise httpx.ReadTimeout("fixture-token fixture-password")
        return httpx.Response(200, content=b"fixture-token fixture-password")

    _transport(monkeypatch, handler)
    assert bridge.main(args) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert channel["closed"] and channel["bytes"] == b""
    assert seen == (["/api/tasks", "/api/auth/login"] if failure == "auth" else ["/api/tasks"])
    assert "fixture-" not in captured.out + captured.err


def test_browser_session_login_and_validation_share_ten_second_budget(
    browser_session, monkeypatch, capsys, watch_clock,
):
    bridge, args, channel = browser_session
    seen = []

    def handler(request):
        seen.append(request.url.path)
        assert request.extensions["timeout"]["read"] == 10 - watch_clock["now"]
        if request.url.path == "/api/tasks":
            watch_clock["now"] += 6
            return httpx.Response(401, json={"error": "fixture-token"})
        watch_clock["now"] += 4
        return httpx.Response(200, json={"token": "fresh-private-token"})

    _transport(monkeypatch, handler)
    assert bridge.main(args) == 1
    assert seen == ["/api/tasks", "/api/auth/login"]
    assert channel["closed"] and channel["bytes"] == b""
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert "fresh-private-token" not in captured.out + captured.err


@pytest.mark.parametrize("failure", ["write", "close"])
def test_browser_session_control_failure_is_private_and_closes_descriptor(
    browser_session, monkeypatch, capsys, failure,
):
    bridge, args, channel = browser_session

    class FailedChannel(io.BytesIO):
        def write(self, value):
            if failure == "write":
                raise OSError("fixture-token fixture-password")
            return super().write(value)

        def close(self):
            super().close()
            if failure == "close":
                raise OSError("fixture-token fixture-password")

    output = FailedChannel()
    monkeypatch.setattr(bridge.os, "fdopen", lambda fd, mode: output)
    _transport(monkeypatch, lambda request: httpx.Response(200, json={"tasks": []}))
    assert bridge.main(args) == 1
    assert output.closed and channel["bytes"] == b""
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert "fixture-" not in captured.out + captured.err


@pytest.mark.parametrize("extra", [[], ["--session-file", "/private/fixture-password"]])
def test_browser_session_requires_expected_url_and_has_no_session_file_option(
    browser_session, monkeypatch, capsys, extra,
):
    bridge, args, channel = browser_session
    if not extra:
        args = args[:-2]
    clients = _transport(monkeypatch, lambda request: pytest.fail("HTTP/login request made"))
    assert bridge.main([*args, *extra]) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert clients == [] and not channel["opened"]
    assert "fixture-password" not in captured.out + captured.err


def test_browser_session_parser_and_configuration_errors_do_not_echo_private_values(
    browser_session, monkeypatch, capsys,
):
    bridge, args, channel = browser_session
    clients = _transport(monkeypatch, lambda request: pytest.fail("HTTP/login request made"))
    monkeypatch.setattr(bridge.sys, "argv", ["artex_bridge", *args, "private-password"])
    assert bridge.main() == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert "private-password" not in captured.out + captured.err
    args[1] += "/fixture-password"
    assert bridge.main(args) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert "fixture-password" not in captured.out + captured.err
    assert clients == [] and channel["closed"] and channel["bytes"] == b""


@pytest.mark.parametrize("action,args,path,method,payload", [
    ("task-get", ["--task-id", "7"], "/api/tasks/7", "GET", None),
    ("task-control", ["--task-id", "7", "--action", "pause"],
     "/api/tasks/7/control", "POST", {"action": "pause"}),
    ("findings-api", ["--finding-id", "9"], "/api/exploration/findings/9", "GET", None),
])
def test_rest_actions_use_fixed_routes(
    api_bridge, monkeypatch, capsys, action, args, path, method, payload,
):
    bridge, flags = api_bridge

    def handler(request):
        assert request.url.path == path
        assert request.method == method
        assert (json.loads(request.content) if request.content else None) == payload
        return httpx.Response(200, json={"id": "7"})

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, action, *args]) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True


def test_findings_filter_uses_standalone_task_id_and_pagination(api_bridge, monkeypatch, capsys):
    bridge, flags = api_bridge

    def handler(request):
        assert dict(request.url.params) == {"task_id": "7", "page": "2", "limit": "10"}
        return httpx.Response(200, json={"items": [{"finding_id": "9"}], "total": 11})

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "findings-api", "--task-id", "7", "--page", "2",
                        "--limit", "10"]) == 0
    assert json.loads(capsys.readouterr().out)["data"]["items"][0]["finding_id"] == "9"


@pytest.mark.parametrize("dotenv", [False, True])
def test_auth_diagnostic_reports_setup_without_logging_in(
    api_bridge, monkeypatch, tmp_path, capsys, dotenv,
):
    bridge, flags = api_bridge
    if dotenv:
        (tmp_path / ".env").write_text("ARTEX_API_TOKEN=fixture-token\n")
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if request.url.path == "/api/health":
            return httpx.Response(200, json={"ok": True, "service": "artex"})
        assert request.url.path == "/api/auth/status"
        return httpx.Response(200, json={
            "initialized": False, "setup_token_required": True,
            "token": "upstream-private-token", "password": "upstream-private-password",
            "headers": {"Authorization": "Bearer fixture-token"},
        })

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "auth-status"]) == 0
    captured = capsys.readouterr()
    result = json.loads(captured.out)
    assert result["data"] == {
        "managed_local": True, "reachable": True, "ready": False, "initialized": False,
        "setup_token_required": True, "error": None, "credentials_available": True,
        "credential_source": "compose", "authenticated": None, "llm_configured": None,
        "configuration_error": None,
    }
    assert all(secret not in captured.out + captured.err for secret in (
        "fixture-token", "fixture-password", "upstream-private-token", "upstream-private-password",
    ))
    assert seen == ["/api/health", "/api/auth/status"]


@pytest.mark.parametrize("command", ["auth-status", "status"])
@pytest.mark.parametrize("source,clear_process_url", [
    ("process", False), ("process", True), ("service", False), ("dotenv", False),
    ("service", True), ("dotenv", True),
])
@pytest.mark.parametrize("url", ["http://127.0.0.1:8787", "https://fixture.invalid/artex"])
def test_readiness_marks_every_url_override_unmanaged(
    api_bridge, monkeypatch, tmp_path, capsys, command, source, clear_process_url, url,
):
    bridge, flags = api_bridge
    if source == "process":
        monkeypatch.setenv("ARTEX_URL", url)
    if clear_process_url:
        monkeypatch.setenv("ARTEX_URL", "")
    if source == "dotenv":
        (tmp_path / ".env").write_text(f"ARTEX_URL={url}\n")
    real_run = bridge._run_compose_process

    def run(argv, **kwargs):
        if "ps" in argv:
            return subprocess.CompletedProcess(argv, 0, "[]", "")
        proc = real_run(argv, **kwargs)
        model = json.loads(proc.stdout)
        if ((source == "service" and "-f" not in argv)
                or (source == "dotenv" and "-f" in argv and not clear_process_url)):
            model["services"]["artex"]["environment"]["ARTEX_URL"] = url
        return subprocess.CompletedProcess(argv, 0, json.dumps(model), "")

    monkeypatch.setattr(bridge, "_run_compose_process", run)

    def unavailable(request):
        expected_url = "http://127.0.0.1:9876" if clear_process_url else url
        assert str(request.url) == expected_url + "/api/health"
        raise httpx.ConnectError("fixture-token fixture-password")

    _transport(monkeypatch, unavailable)
    assert bridge.main([*flags, command]) == 0
    captured = capsys.readouterr()
    result = json.loads(captured.out)
    readiness = result["data" if command == "auth-status" else "api"]
    assert readiness["managed_local"] is False
    assert readiness["reachable"] is False
    assert "fixture-token" not in captured.out + captured.err
    assert "fixture-password" not in captured.out + captured.err


@pytest.mark.parametrize("failure", [
    "compose-command", "compose-config", "dotenv-config", "missing-service", "missing-port",
])
def test_readiness_never_claims_unresolved_configuration_is_managed(
    api_bridge, monkeypatch, tmp_path, capsys, failure,
):
    bridge, flags = api_bridge
    real_run = bridge._run_compose_process
    if failure == "dotenv-config":
        (tmp_path / ".env").write_text("ARTEX_API_TOKEN=dotenv-fixture-token\n")

    def run(argv, **kwargs):
        if failure == "compose-config" or (failure == "dotenv-config" and "-f" in argv):
            return subprocess.CompletedProcess(argv, 1, "", "dotenv-fixture-token")
        proc = real_run(argv, **kwargs)
        model = json.loads(proc.stdout)
        if failure == "missing-service":
            model["services"].pop("artex")
        elif failure == "missing-port":
            model["services"]["artex"].pop("ports")
        return subprocess.CompletedProcess(argv, 0, json.dumps(model), "")

    def unavailable_compose(*args, **kwargs):
        raise bridge.BridgeError("selected Compose executable is unavailable")

    monkeypatch.setattr(bridge, "_run_compose_process", run)
    if failure == "compose-command":
        monkeypatch.setattr(bridge, "compose_command", unavailable_compose)
    _transport(monkeypatch, lambda request: httpx.Response(503))
    assert bridge.main([*flags, "auth-status"]) == 0
    captured = capsys.readouterr()
    data = json.loads(captured.out)["data"]
    assert data["managed_local"] is False
    if failure in ("compose-command", "compose-config", "dotenv-config"):
        assert data["configuration_error"] == "Compose configuration could not be fully resolved"
    assert "dotenv-fixture-token" not in captured.out + captured.err


@pytest.mark.parametrize("command", ["auth-status", "task-list"])
def test_api_url_override_still_requires_local_compose_checkout(
    api_bridge, monkeypatch, tmp_path, capsys, command,
):
    bridge, _ = api_bridge
    monkeypatch.setenv("ARTEX_URL", "https://fixture.invalid/artex")
    monkeypatch.setattr(bridge, "compose_command", lambda *args, **kwargs: pytest.fail(
        "Compose called without a local checkout",
    ))
    _transport(monkeypatch, lambda request: pytest.fail("HTTP request made"))
    assert bridge.main(["--compose-dir", str(tmp_path / "missing"), command]) == 1
    assert "no docker-compose.yml" in json.loads(capsys.readouterr().out)["error"]


@pytest.mark.parametrize("published_port", ["8787", "9876"])
def test_unreachable_status_remains_successful(api_bridge, monkeypatch, capsys, published_port):
    bridge, flags = api_bridge
    real_run = bridge._run_compose_process

    def run(argv, **kwargs):
        if "ps" in argv:
            return subprocess.CompletedProcess(argv, 0, "[]", "")
        proc = real_run(argv, **kwargs)
        model = json.loads(proc.stdout)
        model["services"]["artex"]["ports"][0]["published"] = published_port
        return subprocess.CompletedProcess(argv, 0, json.dumps(model), "")

    monkeypatch.setattr(bridge, "_run_compose_process", run)
    def unavailable(request):
        raise httpx.ConnectError("private-value")

    _transport(monkeypatch, unavailable)
    assert bridge.main([*flags, "status"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["status"] == "stopped"
    assert result["url"] == f"http://127.0.0.1:{published_port}"
    assert result["api"]["ready"] is False
    assert result["api"]["managed_local"] is True


@pytest.mark.parametrize("args", [
    ["task-get", "--task-id", "../settings"],
    ["task-create", "--description", "", "--goal", "g"],
    ["task-control", "--task-id", "1", "--action", "delete"],
    ["findings-api", "--limit", "201"],
])
def test_invalid_inputs_fail_before_http(api_bridge, monkeypatch, capsys, args):
    bridge, flags = api_bridge
    _transport(monkeypatch, lambda request: pytest.fail("HTTP request made"))
    assert bridge.main([*flags, *args]) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_timed_out_creation_is_never_retried_or_echoed(api_bridge, monkeypatch, capsys):
    bridge, flags = api_bridge
    count = 0

    def handler(request):
        nonlocal count
        count += 1
        raise httpx.ReadTimeout("request with private credentials")

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-create", "--description", "target", "--goal", "goal"]) == 1
    output = capsys.readouterr().out
    assert "outcome is unknown" in json.loads(output)["error"]
    assert "private credentials" not in output
    assert count == 1


def test_dotenv_probe_uses_native_interpolation_without_writing_secrets(
    api_bridge, monkeypatch, tmp_path, capsys,
):
    bridge, flags = api_bridge
    (tmp_path / ".env").write_text("ARTEX_API_TOKEN='dotenv-fixture-token'\n")
    probes = []

    def run(argv, **kwargs):
        assert kwargs["env"]["DOCKER_CONFIG"] == str(tmp_path / "selected config")
        if "-f" in argv:
            probe = Path(argv[argv.index("-f") + 1])
            probes.append(probe)
            assert "dotenv-fixture-token" not in probe.read_text()
            assert "${ARTEX_API_TOKEN:-}" in probe.read_text()
            env = {"ARTEX_API_TOKEN": "dotenv-fixture-token",
                   "ARTEX_URL": "http://localhost:8899"}
        else:
            env = {}
        return subprocess.CompletedProcess(
            argv, 0, json.dumps({"services": {"artex": {"environment": env}}}), "",
        )

    monkeypatch.setattr(bridge, "_run_compose_process", run)

    def handler(request):
        assert request.url == "http://localhost:8899/api/tasks"
        assert request.headers["Authorization"] == "Bearer dotenv-fixture-token"
        return httpx.Response(200, json={"tasks": []})

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "--docker-config", str(tmp_path / "selected config"),
                        "task-list"]) == 0
    assert "dotenv-fixture-token" not in capsys.readouterr().out
    assert probes and all(not probe.exists() for probe in probes)


def test_environment_only_api_works_when_compose_configuration_is_unavailable(
    api_bridge, monkeypatch, capsys,
):
    bridge, flags = api_bridge
    monkeypatch.setenv("ARTEX_API_TOKEN", "private-env-token")
    monkeypatch.setenv("ARTEX_URL", "http://localhost:9999/prefix")
    monkeypatch.setattr(bridge, "_run_compose_process", lambda *args, **kwargs: (
        subprocess.CompletedProcess(args, 1, "", "configuration includes private-env-token")
    ))

    def handler(request):
        assert request.url == "http://localhost:9999/prefix/api/tasks"
        assert request.headers["Authorization"] == "Bearer private-env-token"
        return httpx.Response(200, json={"tasks": []})

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-list"]) == 0
    assert "private-env-token" not in capsys.readouterr().out


def test_auth_diagnostic_checks_login_and_llm_without_exposing_llm_config(
    api_bridge, monkeypatch, capsys,
):
    bridge, flags = api_bridge
    monkeypatch.setenv("ARTEX_ADMIN_PASSWORD", "operator-password")
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if request.url.path == "/api/health":
            return httpx.Response(200, json={"ok": True, "service": "artex"})
        if request.url.path == "/api/auth/status":
            return httpx.Response(200, json={"initialized": True, "setup_token_required": False})
        if request.url.path == "/api/auth/login":
            assert json.loads(request.content)["password"] == "operator-password"
            return httpx.Response(200, json={"token": "login-fixture-token"})
        assert request.url.path == "/api/llm"
        return httpx.Response(200, json={"configured": True, "api_key": "unexpected-secret"})

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "auth-status"]) == 0
    output = capsys.readouterr().out
    data = json.loads(output)["data"]
    assert data["authenticated"] is True and data["llm_configured"] is True
    assert data["credential_source"] == "environment"
    assert seen == ["/api/health", "/api/auth/status", "/api/auth/login", "/api/llm"]
    assert all(secret not in output for secret in (
        "operator-password", "login-fixture-token", "unexpected-secret",
    ))


@pytest.mark.parametrize("code", [302, 403, 500])
def test_http_errors_never_follow_redirects_retry_or_echo_body(
    api_bridge, monkeypatch, capsys, code,
):
    bridge, flags = api_bridge
    seen = []

    def handler(request):
        seen.append(str(request.url))
        return httpx.Response(code, headers={"Location": "http://elsewhere.invalid"},
                              json={"error": "fixture-password fixture-token"})

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-list"]) == 1
    captured = capsys.readouterr()
    assert f"HTTP {code}" in json.loads(captured.out)["error"]
    assert "fixture-password" not in captured.out + captured.err
    assert "fixture-token" not in captured.out + captured.err
    assert len(seen) == 1


def test_response_size_is_bounded(api_bridge, monkeypatch, capsys):
    bridge, flags = api_bridge
    monkeypatch.setattr(bridge, "MAX_API_RESPONSE_BYTES", 100)
    _transport(monkeypatch, lambda request: httpx.Response(200, json={"large": "x" * 101}))
    assert bridge.main([*flags, "task-list"]) == 1
    assert "size limit" in json.loads(capsys.readouterr().out)["error"]


@pytest.mark.parametrize("url", ["http://admin:private-password@localhost:8787",
                                 "http://localhost:8787?token=private-token"])
def test_url_cannot_carry_or_echo_credentials(api_bridge, monkeypatch, capsys, url):
    bridge, flags = api_bridge
    monkeypatch.setenv("ARTEX_URL", url)
    _transport(monkeypatch, lambda request: pytest.fail("HTTP request made"))
    assert bridge.main([*flags, "task-list"]) == 1
    output = capsys.readouterr().out
    assert "private-password" not in output and "private-token" not in output
    assert json.loads(output)["ok"] is False


@pytest.fixture
def watch_clock(api_bridge, monkeypatch):
    bridge, _ = api_bridge
    clock = {"now": 0.0, "sleeps": []}

    def sleep(seconds):
        clock["sleeps"].append(seconds)
        clock["now"] += seconds

    monkeypatch.setattr(bridge.time, "monotonic", lambda: clock["now"])
    monkeypatch.setattr(bridge.time, "sleep", sleep)
    return clock


def _watch_transport(monkeypatch, tasks, *, findings=None, nodes=None):
    requests = []
    task_reads = 0

    def handler(request):
        nonlocal task_reads
        requests.append(request)
        assert request.method == "GET"
        assert request.headers["Authorization"] == "Bearer fixture-token"
        if request.url.path == "/api/tasks/7":
            data = tasks[min(task_reads, len(tasks) - 1)]
            task_reads += 1
        elif request.url.path == "/api/exploration/findings":
            assert dict(request.url.params) == {"task_id": "7", "page": "1", "limit": "50"}
            data = findings if findings is not None else {
                "items": [], "total": 0, "page": 1, "page_size": 50,
            }
        else:
            assert request.url.path == "/api/exploration/nodes"
            assert dict(request.url.params) == {
                "task": "7", "page": "1", "size": "50", "kind": "fact,intent",
            }
            data = nodes if nodes is not None else {
                "items": [], "total": 0, "page": 1, "size": 50,
            }
        return data if isinstance(data, httpx.Response) else httpx.Response(200, json=data)

    _transport(monkeypatch, handler)
    return requests


@pytest.mark.parametrize("configured_url,expected_url", [
    (None, "http://127.0.0.1:9876///"),
    ("http://127.0.0.1:9876///", "http://127.0.0.1:9876/"),
    ("http://[::1]:9876///", "http://[::1]:9876/"),
])
def test_watch_accepts_equal_normalized_expected_api_url(
    api_bridge, monkeypatch, capsys, configured_url, expected_url,
):
    bridge, flags = api_bridge
    if configured_url is not None:
        monkeypatch.setenv("ARTEX_URL", configured_url)
    requests = _watch_transport(monkeypatch, [{"id": "7", "status": "done"}])
    assert bridge.main([*flags, "task-watch", "--task-id", "7",
                        "--expected-api-url", expected_url]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["ok"] is True and result["data"]["task_id"] == 7
    assert result["url"] == expected_url.rstrip("/")
    assert len(requests) == 3
    assert all(str(request.url).startswith(result["url"] + "/api/") for request in requests)


@pytest.mark.parametrize("expected_url", [
    "http://127.0.0.1:8787", "https://127.0.0.1:9876",
    "http://localhost:9876", "http://127.0.0.1:9876/prefix",
])
def test_watch_rejects_expected_api_url_mismatch_before_http_or_login(
    api_bridge, monkeypatch, capsys, expected_url,
):
    bridge, flags = api_bridge
    monkeypatch.setenv("ARTEX_ADMIN_PASSWORD", "fixture-password")
    clients = _transport(monkeypatch, lambda request: pytest.fail("HTTP/login request made"))
    assert bridge.main([*flags, "task-watch", "--task-id", "7",
                        "--expected-api-url", expected_url]) == 1
    assert json.loads(capsys.readouterr().out) == {
        "ok": False, "action": "task-watch", "data": {"task_id": 7},
        "error": "ARTEX API URL does not match --expected-api-url; task was not read",
    }
    assert clients == []


@pytest.mark.parametrize("expected_url", [
    "", "not-a-url", "ftp://fixture.invalid", "http:///artex", "http://fixture.invalid:",
    "http://guard-private@fixture.invalid", "http://fixture.invalid?token=guard-private",
    "http://fixture.invalid#guard-private", "http://fixture.invalid/\n",
    "http://[invalid", "http://fixture.invalid:70000", "http://fixture.invalid:invalid",
])
def test_watch_rejects_invalid_expected_api_url_before_http_or_login(
    api_bridge, monkeypatch, capsys, expected_url,
):
    bridge, flags = api_bridge
    monkeypatch.setenv("ARTEX_ADMIN_PASSWORD", "fixture-password")
    clients = _transport(monkeypatch, lambda request: pytest.fail("HTTP/login request made"))
    assert bridge.main([*flags, "task-watch", "--task-id", "7",
                        "--expected-api-url", expected_url]) == 1
    output = capsys.readouterr().out
    result = json.loads(output)
    assert result["ok"] is False and result["action"] == "task-watch"
    assert result["data"] == {"task_id": 7}
    assert result["error"].startswith((
        "--expected-api-url must be", "bridge operation failed: ValueError",
    ))
    assert "guard-private" not in output
    assert clients == []


def test_watch_running_to_done_uses_only_fixed_task_and_scoped_read_routes(
    api_bridge, monkeypatch, capsys, watch_clock,
):
    bridge, flags = api_bridge
    requests = _watch_transport(monkeypatch, [
        {"id": "7", "status": "running"}, {"id": "7", "status": "done"},
    ])
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["ok"] is True and result["action"] == "task-watch"
    assert result["url"] == "http://127.0.0.1:9876"
    assert result["data"] == {
        "task_id": 7, "task_url": "http://127.0.0.1:9876/function/tasks/detail?id=7",
        "task": {"id": "7", "status": "done"}, "terminal": True, "status": "done",
        "findings": {"items": [], "total": 0, "page": 1, "page_size": 50, "truncated": False},
        "results": {"items": [], "total": 0, "page": 1, "size": 50, "truncated": False},
        "next": "Task 7 ended with status done; review results at "
                "http://127.0.0.1:9876/function/tasks/detail?id=7.",
    }
    assert [request.url.path for request in requests] == [
        "/api/tasks/7", "/api/tasks/7", "/api/exploration/findings", "/api/exploration/nodes",
    ]
    assert watch_clock["sleeps"] == [2]


@pytest.mark.parametrize("status", ["failed", "timeout"])
def test_watch_terminal_failure_is_an_accurate_successful_read(
    api_bridge, monkeypatch, capsys, watch_clock, status,
):
    bridge, flags = api_bridge
    _watch_transport(monkeypatch, [{"id": "7", "status": status}])
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["ok"] is True
    assert result["data"]["status"] == status
    assert result["data"]["terminal"] is True
    assert f"status {status}" in result["data"]["next"]
    assert watch_clock["sleeps"] == []


@pytest.mark.parametrize("state,followup", [
    ({"status": "paused"}, "is paused"),
    ({"status": "running", "paused": True}, "is paused"),
    ({"status": "running", "llm_failover_state": "chain_exhausted"}, "LLM failover chain"),
    ({"status": "paused", "llm_failover_state": "chain_exhausted"}, "LLM failover chain"),
])
def test_watch_stops_on_paused_or_exhausted_without_claiming_terminal(
    api_bridge, monkeypatch, capsys, watch_clock, state, followup,
):
    bridge, flags = api_bridge
    requests = _watch_transport(monkeypatch, [{"id": "7", **state}])
    assert bridge.main([*flags, "task-watch", "--task-id", "7", "--wait-seconds", "60"]) == 0
    data = json.loads(capsys.readouterr().out)["data"]
    assert data["task"]["status"] == data["status"] == state["status"]
    assert data["terminal"] is False and followup in data["next"]
    assert watch_clock["sleeps"] == []
    assert len(requests) == 3


def test_watch_reports_fact_and_intent_results_without_security_findings(
    api_bridge, monkeypatch, capsys,
):
    bridge, flags = api_bridge
    nodes = {"items": [
        {"id": "12", "type": "fact", "state": "confirmed", "origin": "worker",
         "ts": "2026-10-23T00:00:00Z", "payload": json.dumps({
             "summary": "No login page found", "detail": "raw details", "evidence": "raw HTTP",
         })},
        {"id": "11", "type": "intent", "state": "done", "payload": json.dumps({
            "summary": "Inspect the landing page",
        })},
    ], "total": 2, "page": 1, "size": 50,
        "refs": {"private": {"payload": "unrelated task prompt"}}, "edges": [], "assets": {}}
    _watch_transport(monkeypatch, [{"id": "7", "status": "done"}], nodes=nodes)
    assert bridge.main([*flags, "task-watch", "--task-id", "7", "--wait-seconds", "0"]) == 0
    output = capsys.readouterr().out
    data = json.loads(output)["data"]
    assert data["findings"]["items"] == [] and data["terminal"] is True
    assert [item["summary"] for item in data["results"]["items"]] == [
        "No login page found", "Inspect the landing page",
    ]
    assert all(text not in output for text in (
        "payload", "raw details", "raw HTTP", "unrelated task prompt",
    ))


@pytest.mark.parametrize("page,item", [
    ("findings", {"id": "8", "task_id": "8", "summary": "foreign task"}),
    ("nodes", {"id": "8", "type": "fact", "source_task_id": "8"}),
    ("nodes", {"id": "8", "type": "intent", "inherited": True}),
    ("nodes", {"id": "8", "type": "hint", "payload": "foreign task"}),
])
def test_watch_never_mixes_foreign_or_inherited_results(
    api_bridge, monkeypatch, capsys, page, item,
):
    bridge, flags = api_bridge
    payload = {"items": [item], "total": 1, "page": 1,
               "size" if page == "nodes" else "page_size": 50}
    _watch_transport(monkeypatch, [{"id": "7", "status": "done"}], **{page: payload})
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 1
    output = capsys.readouterr().out
    error = json.loads(output)
    assert error["ok"] is False and error["action"] == "task-watch"
    assert error["data"]["task_id"] == 7
    assert "outside the requested task" in error["error"]
    assert "foreign task" not in output


def test_watch_caps_pages_and_summary_text_and_marks_truncation(
    api_bridge, monkeypatch, capsys,
):
    bridge, flags = api_bridge
    long_summary = "x" * bridge.WATCH_SUMMARY_CHARS + "fixture-token"
    findings = {"items": [{"id": str(i), "task_id": "7", "summary": long_summary,
                           "evidence": "raw headers"} for i in range(51)],
                "total": 90, "page": 1, "page_size": 50}
    nodes = {"items": [{"id": str(i), "type": "fact",
                        "payload": json.dumps({"summary": long_summary})} for i in range(51)],
             "total": 90, "page": 1, "size": 50}
    _watch_transport(monkeypatch, [{"id": "7", "status": "done"}],
                     findings=findings, nodes=nodes)
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 0
    output = capsys.readouterr().out
    data = json.loads(output)["data"]
    for key in ("findings", "results"):
        assert len(data[key]["items"]) == 50
        assert data[key]["total"] == 90 and data[key]["truncated"] is True
        assert all(len(item["summary"]) == bridge.WATCH_SUMMARY_CHARS
                   and item["summary_truncated"] is True for item in data[key]["items"])
    assert "fixture-token" not in output and "raw headers" not in output


@pytest.mark.parametrize("wait", ["-1", "61", "1.5", "NaN", ""])
def test_watch_rejects_invalid_wait_before_config_or_http(
    api_bridge, monkeypatch, capsys, wait,
):
    bridge, flags = api_bridge
    monkeypatch.setattr(bridge, "_run_compose_process", lambda *args, **kwargs: pytest.fail(
        "Compose configuration read for invalid wait",
    ))
    _transport(monkeypatch, lambda request: pytest.fail("HTTP request made"))
    assert bridge.main([*flags, "task-watch", "--task-id", "7", "--wait-seconds", wait]) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False


@pytest.mark.parametrize("task_id", ["../settings", "0", "-1", str(2**53), str(2**63)])
def test_watch_requires_a_safe_numeric_task_id(api_bridge, monkeypatch, capsys, task_id):
    bridge, flags = api_bridge
    _transport(monkeypatch, lambda request: pytest.fail("HTTP request made"))
    assert bridge.main([*flags, "task-watch", "--task-id", task_id]) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_watch_redacts_task_and_result_secrets_without_raw_payloads(
    api_bridge, monkeypatch, capsys,
):
    bridge, flags = api_bridge
    _watch_transport(monkeypatch, [{
        "id": "7", "status": "done", "description": "fixture-token fixture-password",
        "prompt": "private prompt", "headers": {"Authorization": "private header"},
        "reasoning": "private reasoning", "llm_failover_reason": "private failover",
        "nested": {"chain_of_thought": "private thought", "api_key": "private key"},
    }], findings={"items": [{
        "id": "9", "task_id": "7", "summary": "Observed fixture-password",
        "headers": {"x": "private header"}, "evidence": "private HTTP evidence",
    }], "total": 1, "page": 1, "page_size": 50}, nodes={"items": [{
        "id": "12", "type": "fact", "state": "confirmed", "payload": json.dumps({
            "summary": "Observed fixture-token", "prompt": "private prompt",
            "reasoning": "private reasoning", "headers": {"x": "private header"},
            "nested": {"output": {"prompt": "private nested prompt",
                                  "reasoning": "private nested reasoning",
                                  "headers": {"Authorization": "private nested header"}}},
        }),
    }], "total": 1, "page": 1, "size": 50})
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 0
    output = capsys.readouterr().out
    data = json.loads(output)["data"]
    assert data["task"]["description"] == "[REDACTED] [REDACTED]"
    assert data["findings"]["items"][0]["summary"] == "Observed [REDACTED]"
    assert data["results"]["items"][0]["summary"] == "Observed [REDACTED]"
    assert "fixture-" not in output and "private " not in output


def test_watch_ignores_non_secret_token_flag_env_vars_and_short_values(
    api_bridge, monkeypatch, capsys,
):
    bridge, flags = api_bridge
    monkeypatch.setenv("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1")
    monkeypatch.setenv("VERCEL_TOKEN_STORAGE", "127.0.0.1")
    monkeypatch.setenv("FAKE_TOKEN", "1")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "aws-secret-value")
    monkeypatch.setenv("GH_TOKEN_PROD", "gh-prod-token-value")
    _watch_transport(monkeypatch, [{
        "id": "7", "status": "done",
        "description": "fixture-token aws-secret-value gh-prod-token-value",
    }])
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 0
    data = json.loads(capsys.readouterr().out)["data"]
    assert data["task_url"] == "http://127.0.0.1:9876/function/tasks/detail?id=7"
    assert data["task"]["description"] == "[REDACTED] [REDACTED] [REDACTED]"


@pytest.mark.parametrize("wait,expected_reads,expected_sleeps", [
    ("0", 1, []), ("1", 1, [1]), ("5", 3, [2, 2, 1]),
    (None, 5, [2] * 5), ("60", 30, [2] * 30),
])
def test_watch_polling_and_sleep_stay_within_the_wait_deadline(
    api_bridge, monkeypatch, capsys, watch_clock, wait, expected_reads, expected_sleeps,
):
    bridge, flags = api_bridge
    requests = _watch_transport(monkeypatch, [{"id": "7", "status": "running"}])
    wait_args = [] if wait is None else ["--wait-seconds", wait]
    assert bridge.main([*flags, "task-watch", "--task-id", "7", *wait_args]) == 0
    data = json.loads(capsys.readouterr().out)["data"]
    assert data["terminal"] is False and data["status"] == "running"
    assert "task-watch --task-id 7" in data["next"]
    assert sum(request.url.path == "/api/tasks/7" for request in requests) == expected_reads
    assert watch_clock["sleeps"] == expected_sleeps
    assert watch_clock["now"] == (10 if wait is None else int(wait))


@pytest.mark.parametrize("stage", ["poll", "findings", "nodes"])
def test_watch_transport_failure_retains_the_task_id(
    api_bridge, monkeypatch, capsys, watch_clock, stage,
):
    bridge, flags = api_bridge
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if request.url.path == "/api/tasks/7":
            if stage == "poll" and len(seen) == 2:
                raise httpx.ReadTimeout("fixture-token private error")
            return httpx.Response(200, json={
                "id": "7", "status": "running" if stage == "poll" else "done",
            })
        if request.url.path == "/api/exploration/findings" and stage == "nodes":
            return httpx.Response(200, json={
                "items": [], "total": 0, "page": 1, "page_size": 50,
            })
        raise httpx.ConnectError("fixture-password private error")

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 1
    output = capsys.readouterr().out
    result = json.loads(output)
    assert result["ok"] is False and result["action"] == "task-watch"
    assert result["data"]["task_id"] == 7
    assert "fixture-" not in output and "private error" not in output


def test_watch_oversized_response_fails_with_the_task_id(api_bridge, monkeypatch, capsys):
    bridge, flags = api_bridge
    monkeypatch.setattr(bridge, "MAX_API_RESPONSE_BYTES", 100)
    _watch_transport(monkeypatch, [{"id": "7", "status": "done", "name": "x" * 101}])
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["data"]["task_id"] == 7 and "size limit" in result["error"]


def test_watch_auth_refresh_cannot_outlive_its_transport_budget(
    api_bridge, monkeypatch, capsys, watch_clock,
):
    bridge, flags = api_bridge
    seen = []

    def handler(request):
        seen.append(request.url.path)
        assert request.url.path == "/api/tasks/7"
        assert request.extensions["timeout"]["read"] == 1
        watch_clock["now"] += 1
        return httpx.Response(401, json={"error": "fixture-token"})

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-watch", "--task-id", "7", "--wait-seconds", "1"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["data"]["task_id"] == 7
    assert "timed out; operation outcome is unknown" in result["error"]
    assert seen == ["/api/tasks/7"] and watch_clock["now"] == 1


def test_watch_result_reads_share_one_transport_budget(
    api_bridge, monkeypatch, capsys, watch_clock,
):
    bridge, flags = api_bridge
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if request.url.path == "/api/tasks/7":
            return httpx.Response(200, json={"id": "7", "status": "done"})
        assert request.url.path == "/api/exploration/findings"
        assert request.extensions["timeout"]["read"] == bridge.API_TIMEOUT_SECONDS
        watch_clock["now"] += bridge.API_TIMEOUT_SECONDS
        return httpx.Response(200, json={
            "items": [], "total": 0, "page": 1, "page_size": 50,
        })

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-watch", "--task-id", "7"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["data"]["task_id"] == 7
    assert "timed out; operation outcome is unknown" in result["error"]
    assert seen == ["/api/tasks/7", "/api/exploration/findings"]


@pytest.mark.parametrize("guard_args", [
    [], ["--expected-api-url", "http://localhost:9876/prefix///"],
])
def test_watch_keeps_the_largest_safe_task_id_and_base_path(
    api_bridge, monkeypatch, capsys, guard_args,
):
    bridge, flags = api_bridge
    task_id = 2**53 - 1
    monkeypatch.setenv("ARTEX_URL", "http://localhost:9876/prefix/")

    def handler(request):
        assert request.method == "GET"
        if request.url.path == f"/prefix/api/tasks/{task_id}":
            return httpx.Response(200, json={"id": str(task_id), "status": "done"})
        assert request.url.path in (
            "/prefix/api/exploration/findings", "/prefix/api/exploration/nodes",
        )
        nodes = request.url.path.endswith("nodes")
        assert request.url.params["task" if nodes else "task_id"] == str(task_id)
        return httpx.Response(200, json={
            "items": [], "total": 0, "page": 1, "size" if nodes else "page_size": 50,
        })

    _transport(monkeypatch, handler)
    assert bridge.main([*flags, "task-watch", "--task-id", str(task_id), *guard_args]) == 0
    data = json.loads(capsys.readouterr().out)["data"]
    assert data["task_id"] == task_id
    assert data["task_url"] == f"http://localhost:9876/prefix/function/tasks/detail?id={task_id}"


def test_watch_checks_each_arriving_chunk_before_buffering(
    api_bridge, monkeypatch, capsys, watch_clock,
):
    bridge, flags = api_bridge
    closed = []

    class DripStream(httpx.SyncByteStream):
        def __iter__(self):
            for byte in b'{"id":"7","status":"running"}':
                watch_clock["now"] += 0.5
                yield bytes([byte])

        def close(self):
            closed.append(True)

    _transport(monkeypatch, lambda request: httpx.Response(200, stream=DripStream()))
    assert bridge.main([*flags, "task-watch", "--task-id", "7", "--wait-seconds", "1"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["data"]["task_id"] == 7
    assert "timed out" in result["error"]
    assert watch_clock["now"] == 1
    assert closed == [True]


@pytest.mark.parametrize("phase", ["headers", "body"])
def test_api_deadline_interrupts_real_local_drip_reads(api_bridge, phase):
    bridge, _ = api_bridge
    stopped = threading.Event()
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener.settimeout(1)

        def serve():
            with suppress(OSError):
                connection, _ = listener.accept()
                with connection:
                    connection.settimeout(1)
                    connection.recv(4096)
                    body = b'{"id":"7","status":"running"}'
                    headers = (b"HTTP/1.1 200 OK\r\nContent-Length: "
                               + str(len(body)).encode() + b"\r\nX-Drip: " + b"x" * 40
                               + b"\r\nConnection: close\r\n\r\n")
                    if phase == "body":
                        connection.sendall(headers)
                    for byte in headers + body if phase == "headers" else body:
                        connection.sendall(bytes([byte]))
                        if stopped.wait(0.02):
                            return

        worker = threading.Thread(target=serve, daemon=True)
        worker.start()
        started = time.perf_counter()
        try:
            with pytest.raises(bridge.ApiError, match="timed out; operation outcome is unknown"):
                bridge.request_api_json(
                    f"http://127.0.0.1:{listener.getsockname()[1]}", "/fixture", timeout=0.15,
                )
        finally:
            stopped.set()
            worker.join(timeout=2)
        elapsed = time.perf_counter() - started
        assert not worker.is_alive()
        assert elapsed < 0.45


@pytest.mark.parametrize("response", [
    httpx.Response(200, json={"ok": True}),
    httpx.Response(500, json={"error": "private server error"}),
    httpx.Response(200, content=b"invalid JSON"),
])
def test_api_deadline_cancels_timer_and_restores_handler_on_every_exit(
    api_bridge, monkeypatch, response,
):
    bridge, _ = api_bridge
    previous_handler = signal.getsignal(signal.SIGALRM)
    _transport(monkeypatch, lambda request: response)
    try:
        with suppress(bridge.ApiError):
            bridge.request_api_json("http://fixture.invalid", "/fixture", timeout=1)
        assert signal.getitimer(signal.ITIMER_REAL) == (0, 0)
        assert signal.getsignal(signal.SIGALRM) == previous_handler
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous_handler)


def test_api_does_not_replace_an_existing_deadline_timer(api_bridge, monkeypatch):
    bridge, _ = api_bridge
    _transport(monkeypatch, lambda request: pytest.fail("HTTP request made"))
    previous_handler = signal.getsignal(signal.SIGALRM)
    signal.setitimer(signal.ITIMER_REAL, 60)
    try:
        with pytest.raises(bridge.ApiError, match="deadline timer is already in use"):
            bridge.request_api_json("http://fixture.invalid", "/fixture")
        remaining, interval = signal.getitimer(signal.ITIMER_REAL)
        assert 59 < remaining <= 60 and interval == 0
        assert signal.getsignal(signal.SIGALRM) == previous_handler
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
