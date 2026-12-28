"""Host-owned run loop: model ↔ policy ↔ MCP ↔ verification.

The runner drives the state machine from harness/state_machine.py. The model
proposes one action per turn through the gateway; the host owns every phase
transition, re-validates every patch with inspect_patch before forwarding it,
and derives the verdict from check outcomes — never from a model claim.

The model never sees the propose_patch tool: patches arrive only as envelope
PatchActions, so the host walks the FINDING_CONFIRMED → PATCH_ENABLED →
PATCH_VALIDATING waypoints itself and no tool call can skip verification.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, Protocol
from uuid import uuid4

from pydantic import Field

from patchcage.domain import (
    CheckExpectation,
    CheckResult,
    CheckStatus,
    CommandSpec,
    CompletionAction,
    Finding,
    PatchAction,
    ProjectManifest,
    RunEvent,
    RunPhase,
    ToolAction,
)
from patchcage.domain.models import StrictModel
from patchcage.gateway.base import InvalidModelOutput, ModelGateway, ModelUnavailable
from patchcage.harness.budgets import BudgetExceeded, BudgetName, BudgetTracker
from patchcage.harness.context import (
    LAST_TOOL_RESULT_LIMIT,
    OUTCOME_LIMIT,
    TurnRecord,
    build_context,
    record_turn,
)
from patchcage.harness.loop_supervisor import LoopSupervisor
from patchcage.harness.state_machine import is_terminal, transition
from patchcage.mcp import MCPToolError
from patchcage.policy import PatchPolicyError, inspect_patch
from patchcage.prompt_profiles import PromptProfileRef
from patchcage.sandbox.docker_runtime import SandboxError
from patchcage.snapshot import SnapshotArtifact, SnapshotError, create_snapshot

CHECK_ORDER = ("compile", "scanner", "security", "unit")
MODEL_HIDDEN_TOOLS = frozenset({"propose_patch"})


class WorkspaceSession(Protocol):
    """One live sandboxed workspace (the work session or a clean replay)."""

    @property
    def baseline_sha(self) -> str: ...

    @property
    def image_id(self) -> str: ...

    async def __aenter__(self) -> WorkspaceSession: ...

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> None: ...

    async def list_tools(self) -> dict[str, dict[str, Any]]: ...

    async def call(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]: ...

    def run_host_check(self, name: str, *, timeout_seconds: float) -> CheckResult: ...


class Snapshotter(Protocol):
    def __call__(
        self,
        repository: Path,
        commit: str,
        *,
        blocked_patterns: tuple[str, ...],
    ) -> SnapshotArtifact: ...


SessionFactory = Callable[[SnapshotArtifact], WorkspaceSession]
EventSink = Callable[[RunEvent], None]


class RunRequest(StrictModel):
    repo: Path
    commit: str = Field(min_length=1, max_length=100)
    manifest: ProjectManifest
    finding: Finding
    instructions: str | None = Field(default=None, max_length=4_000)
    model_id: str = Field(default="scripted", max_length=500)
    # The resolved prompt profile (name + digest) used to steer the model.
    # Recorded in evidence so the steering text is auditable per run.
    prompt_profile: PromptProfileRef | None = None


class RunResult(StrictModel):
    run_id: str
    phase: RunPhase
    run_dir: str
    detail: str = Field(max_length=2_000)
    candidate_patch: str | None = None
    candidate_sha256: str | None = None
    check_results: tuple[CheckResult, ...] = ()


def _check_specs(manifest: ProjectManifest) -> dict[str, CommandSpec]:
    return {
        "compile": manifest.checks.compile_check,
        "scanner": manifest.checks.scanner,
        "security": manifest.checks.security,
        "unit": manifest.checks.unit,
    }


def _expectation_met(spec: CommandSpec, result: CheckResult, *, baseline: bool) -> bool:
    expectation = spec.baseline_expectation if baseline else spec.patched_expectation
    if expectation is CheckExpectation.PASSED:
        return result.status is CheckStatus.PASSED
    if expectation is CheckExpectation.FINDING_PRESENT:
        # The scanner runs with --error: exit 1 means findings, exit 0 means
        # clean, anything else is a scanner malfunction and satisfies neither.
        return result.status is CheckStatus.FAILED and result.exit_code == 1
    if expectation is CheckExpectation.FINDING_ABSENT:
        return result.status is CheckStatus.PASSED
    if expectation is CheckExpectation.VULNERABILITY_REPRODUCED:
        marker = spec.baseline_required_marker
        return (
            result.status is CheckStatus.FAILED
            and result.exit_code == 1
            and marker is not None
            and marker in result.summary
        )
    raise AssertionError(f"unhandled expectation: {expectation}")


def _summarize_tool_result(tool: str, payload: dict[str, Any]) -> str:
    rendered = json.dumps(payload, separators=(",", ":"))
    return _cap_text(f"{tool} -> {rendered}", LAST_TOOL_RESULT_LIMIT)


_TRUNCATED_SUFFIX = "…[truncated]"


def _cap_text(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    if limit <= len(_TRUNCATED_SUFFIX):
        return text[: max(limit, 0)]
    return text[: limit - len(_TRUNCATED_SUFFIX)] + _TRUNCATED_SUFFIX


def _cap_outcome(text: str) -> str:
    return _cap_text(text, OUTCOME_LIMIT)


_REJECTION_PREFIX = "previous output rejected by the host: "
_KEPT_RESULT_HEADER = "\n\nmost recent host result (still current):\n"


def _rejection_note(error: object, previous: str | None) -> str:
    """Report a rejected model output without discarding the last real result.

    A single empty or malformed reply must not erase the file the model just
    read; otherwise it re-reads, gets rejected again, and burns its budget.
    """
    note = f"{_REJECTION_PREFIX}{error}"
    if previous and previous.startswith(_REJECTION_PREFIX):
        _, sep, kept = previous.partition(_KEPT_RESULT_HEADER)
        previous = kept if sep else None
    if not previous:
        return _cap_text(note, LAST_TOOL_RESULT_LIMIT)
    room = LAST_TOOL_RESULT_LIMIT - len(note) - len(_KEPT_RESULT_HEADER)
    if room <= len(_TRUNCATED_SUFFIX):
        return _cap_text(note, LAST_TOOL_RESULT_LIMIT)
    return note + _KEPT_RESULT_HEADER + _cap_text(previous, room)


def _summarize_failures(results: list[CheckResult]) -> str:
    failed = [r for r in results if r.status is not CheckStatus.PASSED]
    lines = [f"{r.name}: {r.status.value} — {r.summary}" for r in failed]
    text = "verification failed; fix and re-patch:\n" + "\n".join(lines)
    return _cap_text(text, LAST_TOOL_RESULT_LIMIT)


class HarnessRunner:
    """Single-use driver for one remediation run or baseline check."""

    def __init__(
        self,
        *,
        gateway: ModelGateway | None = None,
        session_factory: SessionFactory,
        run_dir: Path,
        snapshotter: Snapshotter = create_snapshot,
        on_event: EventSink | None = None,
    ) -> None:
        self._gateway = gateway
        self._session_factory = session_factory
        self._run_dir = run_dir
        self._snapshotter = snapshotter
        self._on_event = on_event
        self._phase = RunPhase.CREATED
        self._sequence = 0
        self._started = False
        self._concluded = False
        self._final: RunResult | None = None
        self._provenance: dict[str, Any] = {}
        self._check_attempts: dict[str, int] = {}

    async def run(self, request: RunRequest) -> RunResult:
        if self._gateway is None:
            raise ValueError("remediation requires a model gateway; use check for baseline checks")
        return await self._execute(request, check_only=False)

    async def check(self, request: RunRequest) -> RunResult:
        return await self._execute(request, check_only=True)

    async def _execute(self, request: RunRequest, *, check_only: bool) -> RunResult:
        if self._started:
            raise RuntimeError("HarnessRunner is single-use")
        self._started = True

        run_id = uuid4().hex
        self._provenance = {
            "manifest_sha256": hashlib.sha256(
                request.manifest.model_dump_json().encode()
            ).hexdigest(),
            "finding": request.finding.model_dump(mode="json"),
        }
        if not check_only:
            self._provenance["model_id"] = request.model_id
        if not check_only and request.prompt_profile is not None:
            self._provenance["prompt_profile"] = request.prompt_profile.model_dump(
                mode="json"
            )
        limits = request.manifest.limits
        budgets = BudgetTracker(limits=limits)
        supervisor = LoopSupervisor(max_identical_failures=limits.identical_failed_actions)
        turns: list[TurnRecord] = []
        check_results: list[CheckResult] = []
        last_tool_result: str | None = None
        candidate_patch: str | None = None
        candidate_sha256: str | None = None

        try:
            if not check_only:
                assert self._gateway is not None
                health = await self._gateway.health()
                if not health.ok:
                    return self._conclude(
                        run_id,
                        RunPhase.MODEL_UNAVAILABLE,
                        f"model unavailable: {health.detail}",
                        check_results,
                    )
            self._advance(RunPhase.PREFLIGHT_VALIDATED)

            try:
                snapshot = self._snapshotter(
                    request.repo,
                    request.commit,
                    blocked_patterns=request.manifest.scope.blocked,
                )
            except SnapshotError as error:
                return self._conclude(
                    run_id,
                    RunPhase.SOURCE_REJECTED,
                    f"snapshot rejected: {error.code}: {error}",
                    check_results,
                )
            self._advance(RunPhase.SNAPSHOT_READY)
            self._provenance.update(
                {
                    "commit_sha": snapshot.commit_sha,
                    "snapshot_sha256": snapshot.snapshot_sha256,
                    "archive_sha256": snapshot.sanitized_archive_sha256,
                }
            )

            async with self._session_factory(snapshot) as session:
                self._provenance["image_id"] = session.image_id
                baseline_ok, baseline_results = self._run_ladder(
                    session, request.manifest, budgets, check_results,
                    stage="baseline", fail_fast=True,
                )
                if not baseline_ok:
                    last = baseline_results[-1]
                    if last.name in ("scanner", "security"):
                        return self._conclude(
                            run_id,
                            RunPhase.FINDING_NOT_REPRODUCIBLE,
                            f"baseline {last.name} check did not confirm the finding",
                            check_results,
                        )
                    return self._conclude(
                        run_id,
                        RunPhase.BASELINE_FAILED,
                        f"baseline {last.name} check failed: {last.summary}",
                        check_results,
                    )
                self._advance(RunPhase.BASELINE_VERIFIED)
                if check_only:
                    budgets.assert_within_wall_clock()
                    return self._conclude(
                        run_id,
                        RunPhase.CHECK_PASSED,
                        "sandbox checks passed; baseline expectations met",
                        check_results,
                    )

                assert self._gateway is not None
                definitions = await session.list_tools()
                tools = [name for name in definitions if name not in MODEL_HIDDEN_TOOLS]
                self._advance(RunPhase.INVESTIGATING)

                while True:
                    budgets.assert_within_wall_clock()
                    context = build_context(
                        finding=request.finding,
                        phase=self._phase,
                        budgets=budgets.snapshot(),
                        instructions=request.instructions,
                        last_tool_result=last_tool_result,
                        check_results=check_results,
                        candidate_patch_hash=candidate_sha256,
                        available_tools=tools,
                        tool_schemas={name: definitions[name] for name in tools},
                        recent_actions=turns,
                    )
                    try:
                        action = await self._gateway.next_action(context)
                    except ModelUnavailable as error:
                        return self._conclude(
                            run_id,
                            RunPhase.MODEL_UNAVAILABLE,
                            f"model lost mid-run: {error}",
                            check_results,
                        )
                    except InvalidModelOutput as error:
                        try:
                            budgets.consume(BudgetName.INVALID_OUTPUTS)
                        except BudgetExceeded:
                            return self._conclude(
                                run_id,
                                RunPhase.INVALID_MODEL_OUTPUT,
                                f"model repeatedly produced invalid output: {error}",
                                check_results,
                            )
                        last_tool_result = _rejection_note(error, last_tool_result)
                        continue
                    budgets.consume(BudgetName.MODEL_TURNS)
                    self._emit(
                        "model_action",
                        {"type": action.type, "summary": action.summary},
                    )

                    repository_hash = f"{session.baseline_sha}:{candidate_sha256 or 'clean'}"
                    decision = supervisor.evaluate_action(
                        action,
                        phase=self._phase,
                        repository_hash=repository_hash,
                        patch_hash=candidate_sha256,
                    )
                    signature = decision.signature
                    assert signature is not None
                    if not decision.allowed:
                        last_tool_result = f"action blocked by loop supervisor: {decision.message}"
                        turns.append(record_turn(action, f"blocked: {decision.message}"))
                        stall = supervisor.record_action_result(
                            signature, succeeded=False, made_progress=False
                        )
                        if not stall.allowed:
                            return self._conclude(
                                run_id, RunPhase.BUDGET_EXHAUSTED, stall.message, check_results
                            )
                        continue

                    if isinstance(action, ToolAction):
                        succeeded, outcome, last_tool_result = await self._run_tool_action(
                            session, action, tools, budgets
                        )
                        turns.append(record_turn(action, outcome))
                        stall = supervisor.record_action_result(
                            signature, succeeded=succeeded, made_progress=succeeded
                        )
                        if not stall.allowed:
                            return self._conclude(
                                run_id, RunPhase.BUDGET_EXHAUSTED, stall.message, check_results
                            )
                        continue

                    if isinstance(action, PatchAction):
                        budgets.consume(BudgetName.PATCH_ATTEMPTS)
                        patch_outcome = await self._run_patch_action(
                            session, action, request, budgets, supervisor
                        )
                        if patch_outcome is not None:
                            # Rejected before landing: feed back and keep going.
                            outcome, last_tool_result = patch_outcome, patch_outcome
                            turns.append(record_turn(action, outcome))
                            supervisor.record_action_result(
                                signature, succeeded=False, made_progress=False
                            )
                            continue
                        candidate_patch = (await session.call("get_current_diff", {}))["diff"]
                        candidate_sha256 = hashlib.sha256(candidate_patch.encode()).hexdigest()
                        turns.append(record_turn(action, "patch applied by the host"))
                        supervisor.record_action_result(
                            signature, succeeded=True, made_progress=True
                        )

                        if self._phase is RunPhase.REPAIRING:
                            self._advance(RunPhase.PATCH_VALIDATING)
                        else:
                            self._advance(RunPhase.FINDING_CONFIRMED)
                            self._advance(RunPhase.PATCH_ENABLED)
                            self._advance(RunPhase.PATCH_VALIDATING)
                        self._advance(RunPhase.WORKING_VERIFICATION)

                        verified, ladder_results = self._run_ladder(
                            session, request.manifest, budgets, check_results,
                            stage="working", fail_fast=False,
                        )
                        if verified:
                            replay_ok, _ = await self._clean_replay(
                                snapshot, candidate_patch, request.manifest, budgets, check_results
                            )
                            budgets.assert_within_wall_clock()
                            if not replay_ok:
                                return self._conclude(
                                    run_id,
                                    RunPhase.CLEAN_REPLAY_FAILED,
                                    "clean replay failed in a fresh container",
                                    check_results,
                                )
                            self._advance(RunPhase.CLEAN_REPLAY_VERIFIED)
                            budgets.assert_within_wall_clock()
                            return self._conclude(
                                run_id,
                                RunPhase.AWAITING_APPROVAL,
                                "patch verified; awaiting approval",
                                check_results,
                                candidate_patch=candidate_patch,
                                candidate_sha256=candidate_sha256,
                            )
                        try:
                            budgets.consume(BudgetName.REPAIR_CYCLES)
                        except BudgetExceeded:
                            return self._conclude(
                                run_id,
                                RunPhase.VERIFICATION_FAILED,
                                "verification failed and the repair budget is exhausted",
                                check_results,
                            )
                        self._advance(RunPhase.REPAIRING)
                        last_tool_result = _summarize_failures(ladder_results)
                        continue

                    assert isinstance(action, CompletionAction)
                    outcome = "rejected: the host verifies and finishes runs; propose a patch"
                    turns.append(record_turn(action, outcome))
                    last_tool_result = outcome
                    stall = supervisor.record_action_result(
                        signature, succeeded=False, made_progress=False
                    )
                    if not stall.allowed:
                        return self._conclude(
                            run_id, RunPhase.BUDGET_EXHAUSTED, stall.message, check_results
                        )

        except asyncio.CancelledError:
            if self._concluded:
                assert self._final is not None
                return self._final
            if not is_terminal(self._phase):
                self._advance(RunPhase.CANCELLED)
                try:
                    self._persist(self._result(run_id, "cancelled", check_results, None, None))
                except Exception as error:
                    print(f"persist failed during cancel: {error}", file=sys.stderr)
            raise
        except OSError:
            # Disk/write failures must never be confused with successful teardown.
            raise
        except SandboxError as error:
            if self._concluded:
                assert self._final is not None
                return self._final
            return self._conclude(
                run_id,
                RunPhase.SANDBOX_ERROR,
                f"sandbox error: {error.code}: {error}",
                check_results,
            )
        except MCPToolError as error:
            if self._concluded:
                assert self._final is not None
                return self._final
            return self._conclude(
                run_id,
                RunPhase.SANDBOX_ERROR,
                f"workspace tool error: {error.code}: {error}",
                check_results,
            )
        except BudgetExceeded as error:
            if self._concluded:
                assert self._final is not None
                return self._final
            return self._conclude(run_id, RunPhase.BUDGET_EXHAUSTED, str(error), check_results)
        except Exception as error:
            if self._concluded:
                assert self._final is not None
                return self._final
            return self._conclude(
                run_id,
                RunPhase.SANDBOX_ERROR,
                f"sandbox error: {type(error).__name__}: {error}",
                check_results,
            )

    async def _run_tool_action(
        self,
        session: WorkspaceSession,
        action: ToolAction,
        tools: list[str],
        budgets: BudgetTracker,
    ) -> tuple[bool, str, str]:
        """Returns (succeeded, compact turn outcome, full result for the next turn)."""
        if action.tool not in tools:
            budgets.consume(BudgetName.POLICY_VIOLATIONS)
            message = f"denied: unknown or host-only tool {action.tool!r}"
            return False, message, message
        budgets.consume(BudgetName.TOOL_CALLS)
        try:
            payload = await session.call(action.tool, action.arguments)
        except MCPToolError as error:
            if error.code.startswith("DENY_"):
                budgets.consume(BudgetName.POLICY_VIOLATIONS)
            message = f"{error.code}: {error}"
            return False, _cap_outcome(message), message[:LAST_TOOL_RESULT_LIMIT]
        rendered = _summarize_tool_result(action.tool, payload)
        brief = f"{action.tool} -> ok ({len(rendered)} chars)"
        return True, brief, rendered

    async def _run_patch_action(
        self,
        session: WorkspaceSession,
        action: PatchAction,
        request: RunRequest,
        budgets: BudgetTracker,
        supervisor: LoopSupervisor,
    ) -> str | None:
        """Validate and apply a candidate patch. Returns None on success, else feedback."""
        try:
            metadata = inspect_patch(
                action.diff, scope=request.manifest.scope, limits=request.manifest.limits
            )
        except PatchPolicyError as error:
            budgets.consume(BudgetName.POLICY_VIOLATIONS)
            self._emit("patch_rejected", {"code": error.code, "reason": str(error)})
            return _cap_outcome(f"patch rejected by host policy: {error.code}: {error}")
        oscillation = supervisor.evaluate_patch(metadata.sha256)
        if not oscillation.allowed:
            return _cap_outcome(f"patch blocked by loop supervisor: {oscillation.message}")
        try:
            await session.call("propose_patch", {"diff": action.diff})
        except MCPToolError as error:
            return _cap_outcome(f"patch application failed: {error.code}: {error}")
        # Track the submitted-diff hash: evaluate_patch compares against these, and
        # the git-regenerated get_current_diff text differs byte-wise from both.
        supervisor.record_patch(metadata.sha256)
        return None

    async def _clean_replay(
        self,
        snapshot: SnapshotArtifact,
        candidate_patch: str,
        manifest: ProjectManifest,
        budgets: BudgetTracker,
        check_results: list[CheckResult],
    ) -> tuple[bool, list[CheckResult]]:
        budgets.assert_within_wall_clock()
        async with self._session_factory(snapshot) as replay:
            await replay.call("propose_patch", {"diff": candidate_patch})
            return self._run_ladder(
                replay, manifest, budgets, check_results, stage="clean_replay", fail_fast=False
            )

    def _run_ladder(
        self,
        session: WorkspaceSession,
        manifest: ProjectManifest,
        budgets: BudgetTracker,
        check_results: list[CheckResult],
        *,
        stage: Literal["baseline", "working", "clean_replay"],
        fail_fast: bool,
    ) -> tuple[bool, list[CheckResult]]:
        specs = _check_specs(manifest)
        baseline = stage == "baseline"
        attempt = self._check_attempts.get(stage, 0) + 1
        self._check_attempts[stage] = attempt
        results: list[CheckResult] = []
        ok = True
        for name in CHECK_ORDER:
            budgets.assert_within_wall_clock()
            spec = specs[name]
            result = session.run_host_check(
                name,
                timeout_seconds=budgets.remaining_wall_clock_seconds,
            )
            expectation_met = _expectation_met(spec, result, baseline=baseline)
            result = result.model_copy(
                update={
                    "stage": stage,
                    "attempt": attempt,
                    "expectation": (
                        spec.baseline_expectation if baseline else spec.patched_expectation
                    ),
                    "expectation_met": expectation_met,
                }
            )
            results.append(result)
            check_results.append(result)
            self._emit("check_result", result.model_dump(mode="json"))
            budgets.assert_within_wall_clock()
            if not expectation_met:
                ok = False
                if fail_fast:
                    break
        return ok, results

    def _advance(self, target: RunPhase) -> None:
        self._phase = transition(self._phase, target)
        self._emit("phase", {"phase": target.value})

    def _emit(self, event_type: str, payload: dict[str, Any]) -> None:
        if self._on_event is None:
            return
        event = RunEvent(
            sequence=self._sequence,
            event_type=event_type,
            phase=self._phase,
            payload=payload,
        )
        self._sequence += 1
        self._on_event(event)

    def _conclude(
        self,
        run_id: str,
        phase: RunPhase,
        detail: str,
        check_results: list[CheckResult],
        *,
        candidate_patch: str | None = None,
        candidate_sha256: str | None = None,
    ) -> RunResult:
        self._advance(phase)
        result = self._result(run_id, detail, check_results, candidate_patch, candidate_sha256)
        self._final = result
        self._persist(result)
        self._concluded = True
        self._emit("run_finished", {"detail": detail})
        return result

    def _result(
        self,
        run_id: str,
        detail: str,
        check_results: list[CheckResult],
        candidate_patch: str | None,
        candidate_sha256: str | None,
    ) -> RunResult:
        return RunResult(
            run_id=run_id,
            phase=self._phase,
            run_dir=str(self._run_dir),
            detail=detail[:2_000],
            candidate_patch=candidate_patch,
            candidate_sha256=candidate_sha256,
            check_results=tuple(check_results),
        )

    def _persist(self, result: RunResult) -> None:
        self._run_dir.mkdir(parents=True, exist_ok=True)
        if result.candidate_patch is not None:
            (self._run_dir / "candidate.patch").write_text(result.candidate_patch, encoding="utf-8")
        state = {
            "run_id": result.run_id,
            "phase": result.phase.value,
            "candidate_sha256": result.candidate_sha256,
            "detail": result.detail,
        }
        evidence = {
            "run_id": result.run_id,
            "phase": result.phase.value,
            "candidate_sha256": result.candidate_sha256,
            "provenance": self._provenance,
            "checks": [check.model_dump(mode="json") for check in result.check_results],
        }
        evidence_text = json.dumps(evidence, indent=2) + "\n"
        (self._run_dir / "evidence.json").write_text(evidence_text, encoding="utf-8")
        state["evidence_sha256"] = hashlib.sha256(evidence_text.encode()).hexdigest()
        # The state is the commit marker: export cannot see success before both
        # artifacts exist. A failed replace leaves the last valid state intact.
        pending = self._run_dir / f".run_state.{uuid4().hex}.tmp"
        try:
            pending.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
            pending.replace(self._run_dir / "run_state.json")
        finally:
            pending.unlink(missing_ok=True)
