#!/usr/bin/env python3
"""ARTEX → PatchCage finding bridge.

Reads findings from a running ARTEX (artex-global) PostgreSQL database and
converts them into PatchCage Finding YAML, ready for `patchcage-engine run`.
ARTEX discovers vulnerabilities with autonomous agents; PatchCage remediates
them inside the verification cage. This script is the seam between the two.

Usage:
  python scripts/artex_bridge.py list
  python scripts/artex_bridge.py status
  python scripts/artex_bridge.py start
  python scripts/artex_bridge.py stop
  python scripts/artex_bridge.py auth-status
  python scripts/artex_bridge.py task-create \
      --description "Target: http://local-target" --goal "Assess login"
  python scripts/artex_bridge.py task-list
  python scripts/artex_bridge.py task-watch --task-id 7 --wait-seconds 10
  python scripts/artex_bridge.py export --finding-id 7 \
      --repo /path/to/target --file-path src/app/query.py --manifest checks.yml

ARTEX location resolves in order: --compose-dir flag, ARTEX_DIR environment
variable, then a sibling `artex-global` checkout next to this repo.

The database is reached through `docker compose exec postgres psql`; ARTEX
must be running. --compose-command / ARTEX_COMPOSE_COMMAND select Compose;
--docker-config / PATCHCAGE_DOCKER_CONFIG select its Docker config.

Lifecycle and list use stdlib only. Export requires the installed PatchCage engine.
REST actions use httpx. Credentials come only from private environment/Compose
configuration; tokens, passwords, headers and prompts are never returned.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager, suppress
from pathlib import Path
from urllib.parse import urlencode, urlsplit

DEFAULT_ARTEX_RELATIVE = Path(__file__).resolve().parents[1].parent / "artex-global"
FINDINGS_QUERY = (
    "SELECT id, vulnclass, name, severity, status, summary, evidence, created_at "
    "FROM findings ORDER BY id DESC LIMIT 500"
)
SINGLE_FINDING_QUERY = (
    "SELECT id, vulnclass, name, severity, status, summary, evidence "
    "FROM findings WHERE id = {finding_id}"
)
PSQL_TIMEOUT_SECONDS = 30
REQUIRED_SERVICES = ("postgres", "artex")
API_TIMEOUT_SECONDS = 10
MAX_API_RESPONSE_BYTES = 2_000_000
WATCH_PAGE_SIZE = 50
WATCH_SUMMARY_CHARS = 2_000
PRIVATE_ARTEX_KEYS = ("ARTEX_API_TOKEN", "ARTEX_ADMIN_PASSWORD", "ARTEX_URL")
SECRET_FIELD = re.compile(r"password|secret|api_key|headers|prompt|(?:^|_)token(?:$|_)", re.I)
SECRET_ENV_KEY = re.compile(r"password|secret|api_key|(?:^|_)token(?:$|_)", re.I)
NON_SECRET_ENV_SUFFIX = re.compile(
    r"_(?:STORAGE|PATH|FILE|DIR|URL|URI|HOST|PORT|MODE|ENABLED|DISABLED|FLAG|TYPE|FORMAT|"
    r"HEADER|TTL|TIMEOUT|LIMIT)$",
    re.I,
)

# vulnclass keyword → CWE. Heuristic mapping for the finding metadata; the
# PatchCage oracle, not this map, decides whether the vulnerability is real.
CWE_KEYWORDS: tuple[tuple[str, str], ...] = (
    ("sql", "CWE-89"),
    ("inject", "CWE-74"),
    ("xss", "CWE-79"),
    ("ssti", "CWE-1336"),
    ("command", "CWE-78"),
    ("rce", "CWE-78"),
    ("ssrf", "CWE-918"),
    ("lfi", "CWE-22"),
    ("path traversal", "CWE-22"),
    ("deserial", "CWE-502"),
    ("upload", "CWE-434"),
    ("auth", "CWE-287"),
    ("csrf", "CWE-352"),
    ("redirect", "CWE-601"),
    ("xxe", "CWE-611"),
)

VALID_SEVERITIES = ("critical", "high", "medium", "low", "info")


class BridgeError(Exception):
    """Raised with a user-facing message; never a stack trace."""


class ApiError(BridgeError):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise BridgeError(message)

    def print_help(self, file: object = None) -> None:
        print(json.dumps({"ok": True, "help": self.format_help()}))


def resolve_compose_dir(flag_value: str | None) -> Path:
    selected = flag_value if flag_value is not None else os.environ.get("ARTEX_DIR")
    candidate = Path(selected).expanduser() if selected is not None else DEFAULT_ARTEX_RELATIVE
    candidate = candidate.resolve()
    if not (candidate / "docker-compose.yml").is_file():
        raise BridgeError(f"no docker-compose.yml found in: {candidate}")
    return candidate


def docker_environment(docker_config: str | None = None) -> dict[str, str]:
    env = dict(os.environ)
    selected = docker_config or env.get("PATCHCAGE_DOCKER_CONFIG") or env.get("DOCKER_CONFIG")
    if selected:
        env["DOCKER_CONFIG"] = str(Path(selected).expanduser().resolve())
    return env


def _run_compose_process(
    command: list[str], *, timeout: int, env: dict[str, str], cwd: Path | None = None,
) -> subprocess.CompletedProcess[str]:
    process = None
    cancelled = None
    cleaning_up = False

    def cancel(signum, _frame):
        nonlocal cancelled
        cancelled = signum
        # A signal during Popen must not lose the newly created child's handle.
        if process is not None and not cleaning_up:
            raise SystemExit(128 + signum)

    handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        for sig in handlers:
            signal.signal(sig, cancel)
        # Keep the GUI supervisor's session; isolate only our Compose process group.
        process = subprocess.Popen(
            command, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, process_group=0,
        )
        if cancelled is not None:
            raise SystemExit(128 + cancelled)
        stdout, stderr = process.communicate(timeout=timeout)
        return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
    finally:
        cleaning_up = True
        try:
            if process is not None:
                # ponytail: one PGID only; escaped descendants need OS containment.
                # Include descendants even if the Compose leader has already exited.
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.communicate()
        finally:
            for sig, handler in handlers.items():
                signal.signal(sig, handler)
        if cancelled is not None:
            raise SystemExit(128 + cancelled)


def compose_command(
    flag_value: str | None = None, *, docker_config: str | None = None,
) -> list[str]:
    selected = flag_value if flag_value is not None else os.environ.get("ARTEX_COMPOSE_COMMAND")
    if selected is not None:
        command = shlex.split(selected)
        if not command:
            raise BridgeError("Compose command must not be empty")
        return command
    for command in (["docker", "compose"], ["docker-compose"]):
        try:
            probe = _run_compose_process(
                command + ["version"], timeout=20,
                env=docker_environment(docker_config),
            )
        except FileNotFoundError:
            continue
        if probe.returncode == 0:
            return command
    raise BridgeError("neither docker compose nor docker-compose is available")


def run_compose(
    compose: list[str], compose_dir: Path, arguments: list[str], *,
    timeout: int = PSQL_TIMEOUT_SECONDS, docker_config: str | None = None,
) -> subprocess.CompletedProcess[str]:
    try:
        return _run_compose_process(
            compose + arguments, cwd=compose_dir, env=docker_environment(docker_config),
            timeout=timeout,
        )
    except FileNotFoundError as error:
        raise BridgeError("selected Compose executable is unavailable") from error
    except subprocess.TimeoutExpired as error:
        raise BridgeError(f"Compose command timed out after {timeout}s") from error


def require_compose_success(proc: subprocess.CompletedProcess[str]) -> None:
    if proc.returncode:
        # Compose errors can interpolate secrets from .env. Never echo its output.
        raise BridgeError(
            f"Compose command failed (exit {proc.returncode}); "
            "check the selected Compose directory, Docker config, and service state"
        )


def run_psql(
    compose: list[str], compose_dir: Path, sql: str, *, docker_config: str | None = None,
) -> list[dict[str, str]]:
    """Read one CSV query using the running container's actual database identity."""
    arguments = [
        "exec",
        "-T",
        "postgres",
        "sh",
        "-c",
        'exec psql --csv -X -v ON_ERROR_STOP=1 '
        '-U "${1:-${POSTGRES_USER:-artex}}" -d "${2:-${POSTGRES_DB:-artex}}" -c "$3"',
        "sh",
        os.environ.get("ARTEX_PG_USER", ""),
        os.environ.get("ARTEX_PG_DB", ""),
        sql,
    ]
    proc = run_compose(compose, compose_dir, arguments, docker_config=docker_config)
    require_compose_success(proc)
    return list(csv.DictReader(io.StringIO(proc.stdout)))


def compose_context(args: argparse.Namespace, compose: list[str], compose_dir: Path) -> dict:
    config = docker_environment(args.docker_config).get("DOCKER_CONFIG")
    return {
        "ok": True,
        "action": args.command,
        "compose_dir": str(compose_dir),
        "compose_command": compose,
        "docker_config": str(Path(config).expanduser().resolve()) if config else None,
    }


def read_compose_model(
    compose: list[str], compose_dir: Path, options: list[str], docker_config: str | None = None,
) -> dict:
    proc = run_compose(
        compose, compose_dir, [*options, "config", "--format", "json"], timeout=5,
        docker_config=docker_config,
    )
    if proc.returncode == 0:
        model = json.loads(proc.stdout)
    else:
        proc = run_compose(
            compose, compose_dir, [*options, "config"], timeout=5, docker_config=docker_config,
        )
        require_compose_success(proc)
        import yaml

        try:
            model = yaml.safe_load(proc.stdout)
        except yaml.YAMLError as error:
            raise BridgeError("Compose configuration is unavailable") from error
    if (not isinstance(model, dict) or not isinstance(model.get("services"), dict)
            or not isinstance(model["services"].get("artex"), dict)):
        raise BridgeError("Compose configuration is unavailable")
    return model


def compose_api_url(service: dict) -> str | None:
    for port in service.get("ports", []):
        if isinstance(port, str):
            parts = port.rsplit(":", 2)
            if len(parts) < 2:
                continue
            port = {"target": parts[-1].split("/")[0], "published": parts[-2],
                    "host_ip": parts[0] if len(parts) == 3 else "127.0.0.1"}
        if not isinstance(port, dict) or str(port.get("target")) != "8787":
            continue
        published = str(port.get("published", ""))
        if not published.isdigit():
            continue
        host = str(port.get("host_ip") or "127.0.0.1").strip("[]")
        host = {"0.0.0.0": "127.0.0.1", "::": "::1"}.get(host, host)
        return f"http://{'[' + host + ']' if ':' in host else host}:{published}"
    return None


def normalize_api_url(url: str, name: str = "ARTEX_URL") -> str:
    if not isinstance(url, str) or any(ord(char) < 32 for char in url):
        raise BridgeError(f"{name} must be a valid HTTP(S) base URL")
    parsed = urlsplit(url)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname
            or (not parsed.port and parsed.netloc.endswith(":")) or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment):
        raise BridgeError(f"{name} must be an HTTP(S) base URL without credentials or query")
    return url.rstrip("/")


def artex_settings(args: argparse.Namespace, compose_dir: Path, compose=None) -> dict:
    """Resolve private values using Compose's own dotenv/interpolation semantics."""
    service: dict = {}
    values: dict = {}
    configuration_error = None
    # An empty process value can hide a .env URL during Compose interpolation.
    url_overridden = "ARTEX_URL" in os.environ
    try:
        compose = compose or compose_command(args.compose_command, docker_config=args.docker_config)
    except (BridgeError, OSError):
        configuration_error = "Compose configuration could not be fully resolved"
    if compose:
        try:
            # Config is read-only; no daemon, container startup or provider request.
            model = read_compose_model(compose, compose_dir, [], args.docker_config)
            service = model["services"].get("artex", {})
            values.update(service.get("environment") or {})
            url_overridden = url_overridden or bool(values.get("ARTEX_URL"))
        except (BridgeError, ValueError, OSError, ImportError):
            configuration_error = "Compose configuration could not be fully resolved"
    if compose and (compose_dir / ".env").is_file():
        try:
            # Probe only variable references, never secret values, on disk. This
            # also reads bridge-only .env keys absent from upstream's services.
            with tempfile.TemporaryDirectory(prefix="pc-artex-config-") as temp_dir:
                probe = Path(temp_dir) / "compose.json"
                probe.write_text(json.dumps({"services": {"artex": {
                    "image": "scratch", "environment": {
                        name: "${" + name + ":-}" for name in PRIVATE_ARTEX_KEYS
                    },
                }}}))
                model = read_compose_model(
                    compose, compose_dir,
                    ["--project-directory", str(compose_dir), "-f", str(probe)],
                    args.docker_config,
                )
                values.update({key: value for key, value in
                               (model["services"]["artex"].get("environment") or {}).items()
                               if value})
                url_overridden = url_overridden or bool(values.get("ARTEX_URL"))
        except (BridgeError, ValueError, OSError, ImportError):
            configuration_error = "Compose configuration could not be fully resolved"
    values.update({name: os.environ[name] for name in PRIVATE_ARTEX_KEYS if name in os.environ})
    compose_url = compose_api_url(service)
    url = normalize_api_url(values.get("ARTEX_URL") or compose_url or "http://127.0.0.1:8787")
    token = values.get("ARTEX_API_TOKEN") or ""
    password = values.get("ARTEX_ADMIN_PASSWORD") or ""
    if not isinstance(token, str) or not isinstance(password, str):
        raise BridgeError("ARTEX private credentials must be strings")
    if os.environ.get("ARTEX_ADMIN_PASSWORD") and not os.environ.get("ARTEX_API_TOKEN"):
        token = ""  # An explicit private password overrides a token from Compose.
    source = "environment" if any(os.environ.get(key) for key in PRIVATE_ARTEX_KEYS[:2]) else (
        "compose" if token or password else "none"
    )
    # Exclude non-secret config suffixes (e.g. *_TOKEN_STORAGE=1) when scanning
    # os.environ so config flags do not redact digits or words from URLs or IDs.
    secrets = [
        str(value)
        for mapping in (os.environ, values)
        for key, value in mapping.items()
        if value and (
            (mapping is values and SECRET_FIELD.search(key))
            or (SECRET_ENV_KEY.search(key) and not NON_SECRET_ENV_SUFFIX.search(key))
        )
    ]
    return {"url": url, "token": token, "password": password,
            "managed_local": (bool(compose_url) and not url_overridden
                              and configuration_error is None),
            "source": source, "secrets": secrets, "configuration_error": configuration_error}


@contextmanager
def api_deadline(deadline: float):
    # ponytail: Unix CLI main thread owns this timer; threaded use needs async I/O.
    if signal.getitimer(signal.ITIMER_REAL)[0]:
        raise ApiError("ARTEX API deadline timer is already in use")
    previous_handler = signal.getsignal(signal.SIGALRM)

    def expired(_signum=None, _frame=None):
        raise ApiError("ARTEX API timed out; operation outcome is unknown")

    signal.signal(signal.SIGALRM, expired)
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            expired()
        # HTTPX timeouts bound inactivity per operation, not the whole response.
        # Interrupt blocked connect/write/header/body reads at the absolute deadline.
        signal.setitimer(signal.ITIMER_REAL, remaining)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous_handler)


def request_api_json(url: str, path: str, *, token: str = "", method: str = "GET",
                     payload: dict | None = None, timeout: float = API_TIMEOUT_SECONDS,
                     deadline: float | None = None):
    import httpx

    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        deadline = min(deadline, time.monotonic() + timeout) if deadline is not None else (
            time.monotonic() + timeout
        )
        with (
            api_deadline(deadline),
            httpx.Client(timeout=timeout, trust_env=False, follow_redirects=False) as client,
            client.stream(method, url + path, headers=headers, json=payload) as response,
        ):
            if time.monotonic() >= deadline:
                raise ApiError("ARTEX API timed out; operation outcome is unknown")
            if not 200 <= response.status_code < 300:
                raise ApiError(
                    f"ARTEX API returned HTTP {response.status_code}", response.status_code,
                )
            body = bytearray()
            for chunk in response.iter_bytes():
                if time.monotonic() >= deadline:
                    raise ApiError("ARTEX API timed out; operation outcome is unknown")
                if len(body) + len(chunk) > MAX_API_RESPONSE_BYTES:
                    raise ApiError("ARTEX API response exceeds the bridge size limit")
                body.extend(chunk)
        data = json.loads(body)
        if not isinstance(data, (dict, list)):
            raise ValueError
        return data
    except httpx.TimeoutException as error:
        raise ApiError("ARTEX API timed out; operation outcome is unknown") from error
    except (httpx.HTTPError, httpx.InvalidURL) as error:
        raise ApiError("ARTEX API is unreachable") from error
    except ValueError as error:
        raise ApiError("ARTEX API returned invalid JSON") from error


def authenticated_api(settings: dict, path: str, *, method="GET", payload=None,
                      deadline: float | None = None):
    def request(path, **kwargs):
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ApiError("ARTEX API request budget exhausted")
            kwargs["timeout"] = min(API_TIMEOUT_SECONDS, remaining)
            kwargs["deadline"] = deadline
        return request_api_json(settings["url"], path, **kwargs)

    def login() -> str:
        result = request("/api/auth/login", method="POST", payload={
            "username": "ARTEX", "password": settings["password"],
        })
        token = result.get("token") if isinstance(result, dict) else None
        if not isinstance(token, str) or not token:
            raise ApiError("ARTEX login did not return a usable token")
        settings["secrets"].append(token)
        settings["token"] = token
        return token

    token = settings["token"]
    if not token:
        if not settings["password"]:
            raise BridgeError(
                "ARTEX credentials unavailable; configure ARTEX_API_TOKEN "
                "or ARTEX_ADMIN_PASSWORD privately"
            )
        token = login()
    try:
        return request(path, token=token, method=method, payload=payload)
    except ApiError as error:
        # Upstream checks auth before dispatch. Only a rejected token is safe
        # to retry; never retry task creation after a timeout or server failure.
        if error.status != 401 or not settings["password"]:
            raise
        return request(path, token=login(), method=method, payload=payload)


def safe_api_data(value, secrets: list[str], *, hide_reasoning=False):
    if isinstance(value, dict):
        return {key: safe_api_data(item, secrets, hide_reasoning=hide_reasoning)
                for key, item in value.items()
                if ((not SECRET_FIELD.search(key) and key != "llm_failover_reason")
                    or (key == "setup_token_required" and isinstance(item, bool)))
                and not (hide_reasoning and re.search(r"reasoning|chain_of_thought", key, re.I))}
    if isinstance(value, list):
        return [safe_api_data(item, secrets, hide_reasoning=hide_reasoning) for item in value]
    if isinstance(value, str):
        for secret in secrets:
            if len(secret) >= 4 and secret.lower() not in {"true", "false"}:
                value = value.replace(secret, "[REDACTED]")
    return value


def task_watch_page(settings: dict, task_id: int, *, nodes: bool, deadline: float) -> dict:
    # Findings use task_id; task= includes inherited findings. Nodes use task=.
    query = {"task" if nodes else "task_id": task_id, "page": 1,
             "size" if nodes else "limit": WATCH_PAGE_SIZE}
    if nodes:
        query["kind"] = "fact,intent"
    path = "/api/exploration/" + ("nodes" if nodes else "findings")
    data = authenticated_api(settings, path + "?" + urlencode(query), deadline=deadline)
    size_key = "size" if nodes else "page_size"
    if (not isinstance(data, dict) or not isinstance(data.get("items"), list)
            or type(data.get("total")) is not int or data["total"] < 0
            or data.get("page") != 1 or data.get(size_key) != WATCH_PAGE_SIZE):
        raise ApiError("ARTEX returned an invalid task result page")
    items = []
    for item in data["items"][:WATCH_PAGE_SIZE]:
        if not isinstance(item, dict):
            raise ApiError("ARTEX returned an invalid task result item")
        if nodes:
            if (item.get("type") not in ("fact", "intent") or item.get("inherited")
                    or str(item.get("source_task_id", task_id)) != str(task_id)):
                raise ApiError("ARTEX returned results outside the requested task")
            public = {key: item[key] for key in ("id", "type", "state", "origin", "ts")
                      if key in item}
            try:
                payload = json.loads(item.get("payload") or "{}")
            except (ValueError, TypeError):
                payload = {}
            summary = payload.get("summary") if isinstance(payload, dict) else None
        else:
            if str(item.get("task_id")) != str(task_id):
                raise ApiError("ARTEX returned findings outside the requested task")
            public = {key: item[key] for key in (
                "id", "finding_id", "vulnclass", "name", "severity", "status",
                "intent_id", "param_id", "task_id", "ts",
            ) if key in item}
            summary = item.get("summary")
        if isinstance(summary, str):
            summary = safe_api_data(summary, settings["secrets"])
            public.update(summary=summary[:WATCH_SUMMARY_CHARS],
                          summary_truncated=len(summary) > WATCH_SUMMARY_CHARS)
        items.append(public)
    return {"items": items, "total": data["total"], "page": 1,
            size_key: WATCH_PAGE_SIZE,
            "truncated": data["total"] > len(items) or len(data["items"]) > len(items)}


def watch_task(settings: dict, task_id: int, wait_seconds: int) -> dict:
    deadline = time.monotonic() + wait_seconds
    # A zero-wait snapshot still gets one bounded authenticated read.
    request_deadline = deadline if wait_seconds else time.monotonic() + API_TIMEOUT_SECONDS
    while True:
        task = authenticated_api(settings, f"/api/tasks/{task_id}", deadline=request_deadline)
        if (not isinstance(task, dict) or str(task.get("id")) != str(task_id)
                or not isinstance(task.get("status"), str) or not task["status"]):
            raise ApiError("ARTEX returned invalid task status")
        status = task["status"]
        terminal = status in ("done", "failed", "timeout")  # upstream db.IsTerminal
        paused = status == "paused" or task.get("paused") is True
        exhausted = task.get("llm_failover_state") == "chain_exhausted"
        remaining = deadline - time.monotonic()
        if terminal or paused or exhausted or remaining <= 0:
            break
        time.sleep(min(2, remaining))
        if time.monotonic() >= deadline:
            break
    task_url = f"{settings['url']}/function/tasks/detail?id={task_id}"
    if terminal:
        followup = f"Task {task_id} ended with status {status}; review results at {task_url}."
    elif exhausted:
        followup = (f"Task {task_id} exhausted its LLM failover chain; "
                    f"review provider configuration and task state at {task_url}.")
    elif paused:
        followup = f"Task {task_id} is paused; review it at {task_url} before explicitly resuming."
    else:
        followup = (f"Task {task_id} is still {status}; run task-watch --task-id {task_id} "
                    f"again or review {task_url}.")
    # Both result reads, including any login/refresh, share one transport budget.
    result_deadline = time.monotonic() + API_TIMEOUT_SECONDS
    findings = task_watch_page(settings, task_id, nodes=False, deadline=result_deadline)
    results = task_watch_page(settings, task_id, nodes=True, deadline=result_deadline)
    return {"task_id": task_id, "task_url": task_url, "task": task, "terminal": terminal,
            "status": status, "findings": findings, "results": results, "next": followup}


def public_api_status(settings: dict) -> dict:
    result = {"managed_local": settings["managed_local"],
              "reachable": False, "ready": False, "initialized": None,
              "setup_token_required": None, "error": None}
    try:
        health = request_api_json(settings["url"], "/api/health", timeout=2)
        if (not isinstance(health, dict) or health.get("service") != "artex"
                or health.get("ok") is not True):
            raise ApiError("configured URL did not return ARTEX health")
        result["reachable"] = True
        auth = request_api_json(settings["url"], "/api/auth/status", timeout=2)
        if not isinstance(auth, dict) or not isinstance(auth.get("initialized"), bool):
            raise ApiError("ARTEX returned invalid auth status")
        result.update(initialized=auth["initialized"],
                      setup_token_required=auth.get("setup_token_required") is True,
                      ready=auth["initialized"])
    except (BridgeError, ImportError) as error:
        result["error"] = (
            str(error) if isinstance(error, BridgeError) else "HTTP client unavailable"
        )
    return result


def cmd_browser_session(args: argparse.Namespace) -> int:
    if os.environ.get("DSH_SUBPROCESS_CONTROL") != "pipe":
        raise BridgeError("ARTEX browser session requires the native control pipe")
    # Open only the native control descriptor, before any HTTP or authentication.
    with os.fdopen(7, "wb") as control:
        os.write(7, b"")  # fdopen alone also accepts read-only descriptors.
        settings = artex_settings(args, resolve_compose_dir(args.compose_dir))
        expected_url = normalize_api_url(args.expected_api_url, "--expected-api-url")
        if expected_url != settings["url"]:
            raise BridgeError("ARTEX API URL does not match --expected-api-url")
        authenticated_api(
            settings, "/api/tasks?page=1&limit=1",
            deadline=time.monotonic() + API_TIMEOUT_SECONDS,
        )
        token = settings["token"]
        if (not isinstance(token, str) or not 1 <= len(token) <= 3800
                or re.fullmatch(r"[A-Za-z0-9._~-]+", token) is None):
            raise BridgeError("ARTEX browser session token is invalid")
        control.write(token.encode("ascii"))
    print(json.dumps({"ok": True, "action": "browser-session", "url": settings["url"],
                      "authenticated": True}))
    return 0


def cmd_api(args: argparse.Namespace) -> int:
    settings = artex_settings(args, resolve_compose_dir(args.compose_dir))
    method, payload = "GET", None
    if args.command == "task-watch":
        if args.expected_api_url is not None:
            expected_url = normalize_api_url(args.expected_api_url, "--expected-api-url")
            if expected_url != settings["url"]:
                raise BridgeError(
                    "ARTEX API URL does not match --expected-api-url; task was not read"
                )
        data = watch_task(settings, args.task_id, args.wait_seconds)
    elif args.command == "auth-status":
        data = {**public_api_status(settings), "credentials_available": bool(
            settings["token"] or settings["password"]), "credential_source": settings["source"],
            "authenticated": None, "llm_configured": None,
            "configuration_error": settings["configuration_error"]}
        if data["ready"] and data["credentials_available"]:
            try:
                llm = authenticated_api(settings, "/api/llm")
                if not isinstance(llm, dict):
                    raise ApiError("ARTEX returned invalid LLM configuration status")
                data.update(authenticated=True, llm_configured=llm.get("configured") is True)
            except BridgeError as error:
                data.update(authenticated=False, error=str(error))
    else:
        path = "/api/tasks"
        if args.command == "task-create":
            if not args.description.strip() or not args.goal.strip():
                raise BridgeError("task description and goal must not be empty")
            if max(len(args.description), len(args.goal)) > 10_000 or len(args.name) > 200:
                raise BridgeError(
                    "task text exceeds bridge limits (description/goal 10000, name 200)"
                )
            if (args.timeout_seconds < 0
                    or len(set(args.llm_profile_id)) != len(args.llm_profile_id)):
                raise BridgeError("timeout must be nonnegative and LLM profile IDs must be unique")
            method = "POST"
            payload = {"description": args.description, "goal": args.goal,
                       "name": args.name, "timeout_seconds": args.timeout_seconds}
            if args.llm_profile_id:
                payload["llm_profile_ids"] = args.llm_profile_id
        elif args.command in ("task-get", "task-control"):
            path += f"/{args.task_id}"
            if args.command == "task-control":
                path += "/control"
                method, payload = "POST", {"action": args.action}
        elif args.command == "findings-api":
            path = "/api/exploration/findings"
            if not 1 <= args.limit <= 200:
                raise BridgeError("findings limit must be between 1 and 200")
            if args.finding_id:
                path += f"/{args.finding_id}"
            else:
                query = {"page": args.page, "limit": args.limit}
                if args.task_id:
                    query["task_id"] = args.task_id
                path += "?" + urlencode(query)
        data = authenticated_api(settings, path, method=method, payload=payload)
    print(json.dumps({"ok": True, "action": args.command, "url": settings["url"],
                      "data": safe_api_data(data, settings["secrets"],
                                            hide_reasoning=args.command == "task-watch")}))
    return 0


def parse_compose_ps(output: str) -> list[dict]:
    """Compose v2 has emitted both JSON arrays and one JSON object per line."""
    if not output.strip():
        return []
    try:
        try:
            rows = json.loads(output)
        except json.JSONDecodeError:
            rows = [json.loads(line) for line in output.splitlines() if line.strip()]
        if isinstance(rows, dict):
            rows = [rows]
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError
        return rows
    except ValueError as error:
        raise BridgeError("unrecognized Compose ps JSON output") from error


def legacy_service_status(output: str) -> list[dict[str, str]]:
    lines = output.splitlines()
    if not lines:
        return []
    columns = list(re.finditer(r"\S+", lines[0]))
    state_column = next(
        (i for i, col in enumerate(columns) if col.group().lower() in ("state", "status")),
        None,
    )
    if state_column is None:
        raise BridgeError("unrecognized legacy Compose ps output")
    start = columns[state_column].start()
    end = columns[state_column + 1].start() if state_column + 1 < len(columns) else None
    records = []
    for line in lines[1:]:
        if not line.strip() or set(line.strip()) <= {"-", " "}:
            continue
        status = line[start:end].strip().lower()
        state = status.split()[0] if status else "unknown"
        state = {"up": "running", "exit": "exited"}.get(state, state)
        if "paused" in status:
            state = "paused"
        health = ""
        if "unhealthy" in status:
            health = "unhealthy"
        elif "healthy" in status:
            health = "healthy"
        elif "health: starting" in status:
            health = "starting"
        records.append({"name": line.split()[0], "state": state, "health": health})
    return records


def cmd_status(args: argparse.Namespace) -> int:
    compose_dir = resolve_compose_dir(args.compose_dir)
    compose = compose_command(args.compose_command, docker_config=args.docker_config)
    proc = run_compose(
        compose, compose_dir, ["ps", "--all", "--format", "json"],
        docker_config=args.docker_config,
    )
    services: dict[str, list[dict[str, str]]] = {name: [] for name in REQUIRED_SERVICES}
    if proc.returncode == 0:
        for row in parse_compose_ps(proc.stdout):
            service = row.get("Service")
            if isinstance(service, str) and service in services:
                services[service].append({
                    "name": str(row.get("Name", "")),
                    "state": str(row.get("State", "unknown")).lower(),
                    "health": str(row.get("Health") or "").lower(),
                })
    else:
        # Compose v1 has no JSON format. Query each service to avoid guessing
        # service names from operator-defined container names or project names.
        for service in REQUIRED_SERVICES:
            legacy = run_compose(
                compose, compose_dir, ["ps", "--all", service],
                docker_config=args.docker_config,
            )
            require_compose_success(legacy)
            services[service] = legacy_service_status(legacy.stdout)
    running = all(
        records and all(
            row["state"] == "running" and row["health"] in ("", "healthy", "none")
            for row in records
        )
        for records in services.values()
    )
    stopped = all(
        row["state"] in ("exited", "created", "dead", "stopped")
        for records in services.values() for row in records
    )
    settings = artex_settings(args, compose_dir, compose)
    print(json.dumps({
        **compose_context(args, compose, compose_dir),
        "required_services": REQUIRED_SERVICES,
        "services": services,
        "running": bool(running),
        "status": "running" if running else "stopped" if stopped else "degraded",
        "url": settings["url"],
        "api": public_api_status(settings),
    }))
    return 0


def cmd_lifecycle(args: argparse.Namespace) -> int:
    compose_dir = resolve_compose_dir(args.compose_dir)
    compose = compose_command(args.compose_command, docker_config=args.docker_config)
    arguments = ["up", "-d"] if args.command == "start" else ["stop"]
    proc = run_compose(
        compose, compose_dir, arguments,
        timeout=180 if args.command == "start" else 60, docker_config=args.docker_config,
    )
    require_compose_success(proc)
    print(json.dumps(compose_context(args, compose, compose_dir)))
    return 0


def cwes_for(vulnclass: str) -> list[str]:
    """First keyword match wins: the tuple is ordered most-specific first, so
    `SQL Injection` maps to CWE-89 rather than the generic CWE-74 that the
    `inject` substring would also hit."""
    lowered = vulnclass.lower()
    for keyword, cwe in CWE_KEYWORDS:
        if keyword in lowered:
            return [cwe]
    return []


def severity_for(raw: str) -> str:
    lowered = raw.strip().lower()
    if lowered in VALID_SEVERITIES:
        return lowered
    return "high" if lowered not in ("", "info", "informational") else "info"


def to_patchcage_finding(
    row: dict[str, str], file_path: str, recipe: str
) -> dict[str, object]:
    """One ARTEX findings row → a PatchCage Finding YAML document."""
    vulnclass = row.get("vulnclass", "") or "unclassified"
    name = row.get("name", "") or vulnclass
    summary = row.get("summary", "") or ""
    evidence = row.get("evidence", "") or ""
    description = summary
    if evidence:
        description = f"{summary}\n\nEvidence from ARTEX:\n{evidence}" if summary else evidence
    finding = {
        "id": f"artex-{row['id']}",
        "source": "manual",
        "rule_id": f"artex.{vulnclass}".replace(" ", "-")[:300],
        "title": name[:500],
        "description": description[:10_000] or "ARTEX finding without a summary.",
        "severity": severity_for(row.get("severity", "")),
        "cwe_ids": cwes_for(vulnclass),
        "file_path": file_path,
        "verification_recipe": recipe,
    }
    try:
        from patchcage.domain import Finding
    except ImportError as error:
        raise BridgeError("export requires the installed PatchCage engine") from error
    try:
        Finding.model_validate(finding)
    except ValueError as error:
        raise BridgeError("invalid finding; check required fields and field lengths") from error
    return finding


def render_finding_yaml(finding: dict[str, object]) -> str:
    """JSON is valid YAML and the TUI decodes its path escapes correctly."""
    return json.dumps(finding, ensure_ascii=False, indent=2) + "\n"


def cmd_list(args: argparse.Namespace) -> int:
    compose_dir = resolve_compose_dir(args.compose_dir)
    rows = run_psql(
        compose_command(args.compose_command, docker_config=args.docker_config),
        compose_dir, FINDINGS_QUERY,
        docker_config=args.docker_config,
    )
    findings = [
        {
            "id": int(row["id"]),
            "vulnclass": row.get("vulnclass", ""),
            "name": row.get("name", ""),
            "severity": row.get("severity", ""),
            "status": row.get("status", ""),
            "summary": row.get("summary", ""),
            "created_at": row.get("created_at", ""),
        }
        for row in rows
    ]
    print(json.dumps(findings, indent=2))
    return 0


def validate_manifest(content: bytes):
    try:
        import yaml

        from patchcage.domain import ProjectManifest
    except ImportError as error:
        raise BridgeError("export requires the installed PatchCage engine") from error
    try:
        return ProjectManifest.model_validate(yaml.safe_load(content))
    except (ValueError, yaml.YAMLError) as error:
        raise BridgeError(
            "invalid manifest; supply existing project verification checks"
        ) from error


def write_or_reuse(path: Path, content: bytes) -> None:
    """Publish a complete file without replacing any operator-owned path."""
    if path.is_symlink():
        raise BridgeError(f"refusing to replace existing symlink: {path}")
    if path.exists():
        if path.read_bytes() != content:
            raise BridgeError(f"refusing to replace existing file: {path}")
        return
    with tempfile.TemporaryDirectory(prefix=".artex-export-", dir=path.parent) as temp_dir:
        staged = Path(temp_dir) / "export"
        staged.write_bytes(content)
        try:
            os.link(staged, path)
        except FileExistsError:
            if path.is_symlink() or path.read_bytes() != content:
                raise BridgeError(f"refusing to replace existing file: {path}") from None


def cmd_export(args: argparse.Namespace) -> int:
    repo = args.repo.expanduser().resolve(strict=True)
    file_path = Path(args.file_path)
    target = (repo / file_path).resolve()
    if file_path.is_absolute() or not target.is_relative_to(repo) or not target.is_file():
        raise BridgeError("file-path must identify an existing file inside the target repository")
    if args.finding_id <= 0:
        raise BridgeError("finding-id must be a positive integer")
    manifest_path = args.manifest.expanduser().resolve(strict=True)
    manifest_bytes = manifest_path.read_bytes()
    manifest = validate_manifest(manifest_bytes)
    compose_dir = resolve_compose_dir(args.compose_dir)
    sql = SINGLE_FINDING_QUERY.format(finding_id=args.finding_id)
    rows = run_psql(
        compose_command(args.compose_command, docker_config=args.docker_config),
        compose_dir, sql, docker_config=args.docker_config,
    )
    if not rows:
        raise BridgeError(f"no ARTEX finding with id {args.finding_id}")
    finding = to_patchcage_finding(rows[0], target.relative_to(repo).as_posix(), args.recipe)
    finding_bytes = render_finding_yaml(finding).encode("utf-8")
    manifests_dir = repo / "manifests"
    if not manifests_dir.resolve().is_relative_to(repo):
        raise BridgeError("manifests directory must stay inside the target repository")
    manifests_dir.mkdir(parents=True, exist_ok=True)
    out_path = manifests_dir / f"artex-{args.finding_id}.finding.yml"
    write_or_reuse(out_path, finding_bytes)
    sibling = manifests_dir / f"artex-{args.finding_id}.yml"
    sandbox_ready = False
    if not sibling.exists() and not sibling.is_symlink():
        # Copy only the explicitly selected checks. Never invent an oracle.
        try:
            write_or_reuse(sibling, manifest_bytes)
        except BridgeError:
            # A concurrent export may have published a different sibling.
            if not sibling.exists():
                raise
    if sibling.is_file() and not sibling.is_symlink():
        sibling_bytes = sibling.read_bytes()
        try:
            sandbox_ready = validate_manifest(sibling_bytes) == manifest
        except BridgeError:
            sandbox_ready = False  # Use the exact supplied manifest path instead.
        if sandbox_ready:
            manifest_path, manifest_bytes = sibling, sibling_bytes
    next_argv = [
        "patchcage-engine", "run", "--repo", str(repo), "--manifest", str(manifest_path),
        "--finding", str(out_path), "--model-endpoint", "<url>", "--model-id", "<id>",
    ]
    print(
        json.dumps(
            {
                "ok": True,
                "action": "export",
                "finding_yaml": str(out_path),
                "manifest_path": str(manifest_path),
                "finding_id": finding["id"],
                "severity": finding["severity"],
                "cwe_ids": finding["cwe_ids"],
                "sandbox_ready": sandbox_ready,
                "finding_sha256": hashlib.sha256(finding_bytes).hexdigest(),
                "manifest_sha256": hashlib.sha256(manifest_bytes).hexdigest(),
                "next_argv": next_argv,
                "next": shlex.join(next_argv),
            },
            indent=2,
        )
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = JsonArgumentParser(
        prog="artex_bridge",
        description="Convert ARTEX findings into PatchCage Finding YAML.",
    )
    parser.add_argument(
        "--compose-dir",
        help="ARTEX checkout with docker-compose.yml "
        "(default: ARTEX_DIR env, then ../artex-global)",
    )
    parser.add_argument(
        "--compose-command", help="Compose executable and arguments (or ARTEX_COMPOSE_COMMAND)",
    )
    parser.add_argument(
        "--docker-config", help="Docker config directory (or PATCHCAGE_DOCKER_CONFIG)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="list ARTEX findings as JSON").set_defaults(
        _handler=cmd_list
    )
    sub.add_parser("status", help="report required service states as JSON").set_defaults(
        _handler=cmd_status,
    )
    for command in ("start", "stop"):
        sub.add_parser(command, help=f"{command} ARTEX on demand").set_defaults(
            _handler=cmd_lifecycle,
        )

    def positive_id(value: str) -> int:
        parsed = int(value)
        if not 0 < parsed < 2**63:
            raise argparse.ArgumentTypeError("ID must be a positive 64-bit integer")
        return parsed

    for command in ("task-list", "auth-status"):
        sub.add_parser(command, help=f"ARTEX REST {command}").set_defaults(_handler=cmd_api)
    browser = sub.add_parser("browser-session", help="authenticate a private browser session")
    browser.add_argument("--expected-api-url", required=True)
    browser.set_defaults(_handler=cmd_browser_session)
    for command in ("task-get", "task-control"):
        task = sub.add_parser(command, help=f"ARTEX REST {command}")
        task.add_argument("--task-id", required=True, type=positive_id)
        if command == "task-control":
            task.add_argument("--action", required=True, choices=("pause", "resume"))
        task.set_defaults(_handler=cmd_api)

    def watch_id(value: str) -> int:
        parsed = positive_id(value)
        if parsed >= 2**53:
            raise argparse.ArgumentTypeError("task-watch ID must be a safe JSON integer")
        return parsed

    def wait_seconds(value: str) -> int:
        parsed = int(value)
        if not 0 <= parsed <= 60:
            raise argparse.ArgumentTypeError("wait-seconds must be an integer between 0 and 60")
        return parsed

    watch = sub.add_parser("task-watch", help="read task status and bounded task-scoped results")
    watch.add_argument("--task-id", required=True, type=watch_id)
    watch.add_argument("--wait-seconds", type=wait_seconds, default=10)
    watch.add_argument(
        "--expected-api-url", help="reject a changed API base URL before HTTP requests",
    )
    watch.set_defaults(_handler=cmd_api)
    create = sub.add_parser("task-create", help="create and start an explicit ARTEX task")
    create.add_argument(
        "--description", required=True, help="task description including the target",
    )
    create.add_argument("--goal", required=True, help="task objective")
    create.add_argument("--name", default="")
    create.add_argument(
        "--timeout-seconds", type=int, default=0, help="0 means no upstream timeout",
    )
    create.add_argument("--llm-profile-id", type=positive_id, action="append", default=[])
    create.set_defaults(_handler=cmd_api)
    findings = sub.add_parser("findings-api", help="read findings through authenticated REST")
    selection = findings.add_mutually_exclusive_group()
    selection.add_argument("--finding-id", type=positive_id)
    selection.add_argument("--task-id", type=positive_id)
    findings.add_argument("--page", type=positive_id, default=1)
    findings.add_argument("--limit", type=int, default=50)
    findings.set_defaults(_handler=cmd_api)

    export = sub.add_parser("export", help="emit one finding as PatchCage YAML")
    export.add_argument("--finding-id", type=int, required=True)
    export.add_argument("--repo", type=Path, required=True, help="target git repository")
    export.add_argument(
        "--manifest", type=Path, required=True, help="existing project verification manifest",
    )
    export.add_argument(
        "--file-path",
        required=True,
        help="vulnerable file path inside the repo (ARTEX is network-scope; "
        "the operator maps the finding to source)",
    )
    export.add_argument(
        "--recipe",
        default="manual_verification",
        help="verification recipe string recorded in the finding (default: manual_verification)",
    )
    export.set_defaults(_handler=cmd_export)

    error_context = {}
    private_session = "browser-session" in (sys.argv[1:] if argv is None else argv)
    try:
        args = parser.parse_args(argv)
        if args.command == "task-watch":
            error_context = {"action": args.command, "data": {"task_id": args.task_id}}
        return int(args._handler(args))
    except BridgeError as error:
        print(json.dumps({"ok": False, **error_context, "error": (
            "ARTEX browser session failed" if private_session else str(error)
        )}))
        return 1
    except (
        OSError, ValueError, KeyError, ImportError, csv.Error, subprocess.TimeoutExpired,
    ) as error:
        # Avoid leaking query output, credentials, or validation input values.
        print(json.dumps({
            "ok": False, **error_context,
            "error": f"bridge operation failed: {type(error).__name__}",
        }))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
