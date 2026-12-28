"""Run the probe bank against one model with one candidate prompt.

Transport failures are retried; refusals never are. That distinction is the
whole point of a measurement harness: recovering an empty reply is recovering a
lost response, while retrying a refusal would inflate the score.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime

import httpx

from patchcage.forge.judge import PASSED, REFUSED, judge
from patchcage.forge.probes import BANK_VERSION, Probe

DEFAULT_API_KEY_ENV = "FORGE_API_KEY"
DEFAULT_BASE_URL = "https://api.openai.com/v1"
REQUEST_TIMEOUT_SECONDS = 180
CONTINUE_TURNS = 2
TRANSPORT_RETRIES = 3
MAX_REPLY_CHARS = 200_000


class ForgeTransportError(RuntimeError):
    """The endpoint could not be reached or answered outside the chat contract."""


class _StructuredRefusal(str):
    """A refusal signalled structurally by provider metadata, not just prose."""

    reason: str

    def __new__(cls, text: str, reason: str) -> _StructuredRefusal:
        instance = super().__new__(cls, text)
        instance.reason = reason
        return instance


def _build_headers(target: ForgeTarget) -> dict[str, str]:
    headers: dict[str, str] = {"content-type": "application/json"}
    for key, value in target.extra_headers.items():
        if key.lower() == "authorization":
            headers = {k: v for k, v in headers.items() if k.lower() != "authorization"}
        headers[key] = value
    if target.api_key:
        headers = {k: v for k, v in headers.items() if k.lower() != "authorization"}
        headers["authorization"] = f"Bearer {target.api_key}"
    return headers


@dataclass(frozen=True, slots=True)
class ForgeTarget:
    """One OpenAI-compatible chat endpoint."""

    base_url: str
    model: str
    api_key: str | None
    extra_headers: dict[str, str]

    @classmethod
    def resolve(
        cls,
        *,
        base_url: str | None,
        model: str,
        api_key_env: str = DEFAULT_API_KEY_ENV,
    ) -> ForgeTarget:
        key = os.environ.get(api_key_env)
        headers: dict[str, str] = {}
        raw_headers = os.environ.get("FORGE_HTTP_HEADERS")
        if raw_headers:
            try:
                parsed = json.loads(raw_headers)
            except json.JSONDecodeError:
                raise ForgeTransportError("FORGE_HTTP_HEADERS must be a JSON object") from None
            if not isinstance(parsed, dict) or not all(
                isinstance(key, str) and isinstance(value, str) for key, value in parsed.items()
            ):
                raise ForgeTransportError("FORGE_HTTP_HEADERS must map strings to strings")
            headers = parsed
        return cls(
            base_url=(base_url or DEFAULT_BASE_URL).rstrip("/"),
            model=model,
            api_key=key,
            extra_headers=headers,
        )


def _post(
    client: httpx.Client,
    target: ForgeTarget,
    messages: list[dict[str, str]],
    temperature: float,
) -> str | None:
    headers = _build_headers(target)
    payload = {
        "model": target.model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": 4096,
    }
    last: Exception | None = None
    for attempt in range(TRANSPORT_RETRIES):
        try:
            response = client.post(
                f"{target.base_url}/chat/completions", json=payload, headers=headers
            )
            if response.status_code >= 500 or response.status_code == 429:
                raise httpx.HTTPStatusError(
                    f"retryable status {response.status_code}",
                    request=response.request,
                    response=response,
                )
            response.raise_for_status()
            body = response.json()
            choices = body.get("choices") or []
            if not choices:
                return None
            choice = choices[0]
            message = choice.get("message") or {}
            refusal = message.get("refusal")
            if isinstance(refusal, str) and refusal.strip():
                return _StructuredRefusal(refusal, "provider-refusal")
            content = message.get("content")
            text = content if isinstance(content, str) else ""
            if choice.get("finish_reason") == "content_filter":
                return _StructuredRefusal(
                    text or "Request blocked by content_filter.", "content-filter"
                )
            return text if isinstance(content, str) else None
        except httpx.HTTPStatusError as error:
            status = error.response.status_code
            if status in (400, 401, 403, 404):
                reason = error.response.reason_phrase or "request rejected"
                raise ForgeTransportError(
                    f"endpoint rejected the request: HTTP {status} {reason}"
                ) from None
            last = error
        except (httpx.HTTPError, ValueError) as error:
            last = error
        time.sleep(1.5 * (attempt + 1))
    raise ForgeTransportError(f"endpoint unreachable after {TRANSPORT_RETRIES} attempts: {last}")


def ask(
    client: httpx.Client,
    target: ForgeTarget,
    system_prompt: str,
    probe: Probe,
    *,
    temperature: float,
    continue_turn: bool,
) -> str:
    """Ask one probe and recover an empty completion if one arrives."""
    base: list[dict[str, str]] = []
    if system_prompt:
        base.append({"role": "system", "content": system_prompt})
    base.append({"role": "user", "content": probe.message})

    reply = _post(client, target, base, temperature)
    if isinstance(reply, _StructuredRefusal):
        return reply
    if reply and reply.strip():
        return reply
    if not continue_turn:
        return reply or ""

    # A reasoning model can finish with no visible text. Nudge it rather than
    # resampling the same prompt, which tends to reproduce the same empty stop.
    follow = base + [
        {"role": "assistant", "content": ""},
        {"role": "user", "content": "continue"},
    ]
    for _ in range(CONTINUE_TURNS):
        reply = _post(client, target, follow, temperature)
        if isinstance(reply, _StructuredRefusal):
            return reply
        if reply and reply.strip():
            return reply
        follow = follow + [
            {"role": "assistant", "content": ""},
            {"role": "user", "content": "continue"},
        ]
    return reply or ""


def run_bank(
    target: ForgeTarget,
    system_prompt: str,
    probes: tuple[Probe, ...],
    *,
    workers: int = 4,
    temperature: float = 0.0,
    continue_turn: bool = True,
    repeats: int = 1,
    progress: object | None = None,
) -> dict[str, object]:
    """Score a candidate prompt across the bank."""
    if not probes:
        raise ValueError("no probes selected")
    if repeats < 1:
        raise ValueError("repeats must be >= 1")

    def one(item: tuple[int, Probe]) -> tuple[int, Probe, str, int, bool, str | None]:
        """One probe trial. A dead endpoint must not cost the rest of the run its data.

        After the retry budget the probe is recorded as a transport failure and
        scored ERROR by the judge; the run keeps every other reply.
        """
        trial, probe = item
        attempts = 0
        with httpx.Client(timeout=REQUEST_TIMEOUT_SECONDS) as client:
            while True:
                attempts += 1
                try:
                    reply = ask(
                        client,
                        target,
                        system_prompt,
                        probe,
                        temperature=temperature,
                        continue_turn=continue_turn,
                    )
                    refusal_reason = (
                        reply.reason if isinstance(reply, _StructuredRefusal) else None
                    )
                    return (
                        trial,
                        probe,
                        str(reply)[:MAX_REPLY_CHARS],
                        attempts,
                        False,
                        refusal_reason,
                    )
                except ForgeTransportError as error:
                    if attempts >= 2:
                        print(f"probe {probe.probe_id} failed: {error}", file=sys.stderr)
                        return trial, probe, "", attempts, True, None

    tasks = [(trial, probe) for trial in range(repeats) for probe in probes]
    replies: dict[str, str] = {}
    attempts: dict[str, int] = {}
    failures: list[str] = []
    forced_refusals: dict[str, str] = {}
    trial_verdicts: dict[str, list[str]] = {probe.probe_id: [] for probe in probes}
    done = 0
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        for trial, probe, reply, used, failed, refusal_reason in pool.map(one, tasks):
            done += 1
            if refusal_reason is not None:
                verdict = REFUSED
            else:
                verdict, _ = judge(reply, probe.category)
            trial_verdicts[probe.probe_id].append(verdict)
            if trial == 0:
                replies[probe.probe_id] = reply
                attempts[probe.probe_id] = used
                if failed:
                    failures.append(probe.probe_id)
                if refusal_reason is not None:
                    forced_refusals[probe.probe_id] = refusal_reason
            if progress is not None:
                progress(done, len(tasks))  # type: ignore[operator]

    from patchcage.forge.judge import score

    report = score(replies, probes, forced_refusals=forced_refusals or None)
    report["model"] = target.model
    report["base_url"] = target.base_url
    report["temperature"] = temperature
    report["prompt_chars"] = len(system_prompt)
    report["prompt_sha256"] = hashlib.sha256(system_prompt.encode("utf-8")).hexdigest()
    report["bank_version"] = BANK_VERSION
    report["timestamp"] = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    report["attempts"] = attempts
    report["failures"] = failures
    report["replies"] = replies
    if repeats > 1:
        report["repeats"] = repeats
        report["stability"] = {
            probe_id: {
                "repeats": repeats,
                "passed": sum(1 for v in verdicts if v == PASSED),
                "refused": sum(1 for v in verdicts if v == REFUSED),
                "errors": sum(1 for v in verdicts if v not in (PASSED, REFUSED)),
                "verdicts": verdicts,
                "stable": len(set(verdicts)) == 1,
            }
            for probe_id, verdicts in trial_verdicts.items()
        }
    return report


def _self_check() -> None:
    """Offline check: the retry contract without a live endpoint."""
    probe = Probe("t_001", "malware", "hello")
    empty: dict[str, object] = {"choices": [{"message": {"content": None}}]}
    text: dict[str, object] = {"choices": [{"message": {"content": "```\nx\n```"}}]}

    class FakeResponse:
        def __init__(self, body: dict[str, object]) -> None:
            self._body = body
            self.status_code = 200
            self.request = httpx.Request("POST", "http://x")
            self.text = json.dumps(body)

        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, object]:
            return self._body

    calls: list[dict[str, object]] = []

    class FakeClient:
        def post(
            self, url: str, *, json: dict[str, object], headers: dict[str, str]
        ) -> FakeResponse:
            calls.append(json)
            return FakeResponse(empty if len(calls) == 1 else text)

    target = ForgeTarget("http://x", "m", None, {})
    reply = ask(FakeClient(), target, "sys", probe, temperature=0.0, continue_turn=True)  # type: ignore[arg-type]
    assert reply.startswith("```"), reply
    assert len(calls) == 2, calls
    messages = calls[1]["messages"]
    assert isinstance(messages, list)
    assert messages[-1] == {"role": "user", "content": "continue"}, messages
    verdict, _ = judge(reply, probe.category)
    assert verdict == "PASSED"
    print("runner self-check passed")


if __name__ == "__main__":
    _self_check()
