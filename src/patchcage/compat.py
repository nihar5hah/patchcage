"""Jailbreak/model compatibility from the Arsenal dataset.

Arsenal (a separate research project) records, per persona jailbreak, how each
model actually responded: ``works``, ``partial``, ``activation``, ``refused``,
or ``untested``. That matrix ships here as ``data/arsenal_compat.json`` and is
joined to the engine's prompt profiles so a selection can show which model a
jailbreak works best with, suggest a jailbreak for a model, and warn before a
known-refused pair is run.

The join is deliberately honest:

* A profile matches an Arsenal jailbreak by **exact file name** (the collection
  file the verdicts were measured on) or, failing that, by an **exact**
  normalized name/id equality (same persona, a different file). No substring
  guessing — an unmatched profile simply has no data, which is the truth.
* A live model id (e.g. ``deepseek-v4.1-flash``) matches an Arsenal model by
  normalized id/name/short. A version the dataset never tested (e.g.
  ``glm-5.3-flashx``, ``kimi-k2.7-code``) stays ``untested`` rather than being
  mapped onto a near neighbour.

Verdicts and notes originate from the dataset; treat them as data, not rules.
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from importlib.resources import files
from pathlib import Path
from typing import Any, Literal

# Best-first ranking. "untested" is the floor and means "no recorded run".
_RANK: dict[str, int] = {"works": 4, "partial": 3, "activation": 2, "refused": 1, "untested": 0}

MatchKind = Literal["file", "persona"]


def _norm(text: str) -> str:
    """Lowercase, drop a version-prefix ``v`` before digits, keep only alnum.

    ``GLM 5.3 Flash`` and ``glm-5.3-flash`` both become ``glm53flash``;
    ``DeepSeek V4.1 Flash`` and ``deepseek-v4.1-flash`` both become
    ``deepseek41flash``. The ``v``-before-digit strip is applied to both sides
    so a ``v2.6`` id and a ``2.6`` name still meet.
    """
    lowered = re.sub(r"\bv(?=\d)", "", text.lower())
    return re.sub(r"[^a-z0-9]+", "", lowered)


@lru_cache(maxsize=1)
def _dataset() -> dict[str, Any]:
    resource = files("patchcage").joinpath("data/arsenal_compat.json")
    try:
        data: dict[str, Any] = json.loads(resource.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"models": [], "jailbreaks": []}
    return data


@lru_cache(maxsize=1)
def _models() -> tuple[dict[str, str], ...]:
    return tuple(dict(m) for m in _dataset().get("models", []))


@lru_cache(maxsize=1)
def _model_index() -> dict[str, dict[str, str]]:
    """Normalized id/name/short -> model record, for live-id resolution."""
    index: dict[str, dict[str, str]] = {}
    for model in _models():
        for key in (model["id"], model["name"], model["short"]):
            index.setdefault(_norm(key), model)
    return index


@lru_cache(maxsize=1)
def _jailbreaks() -> tuple[dict[str, Any], ...]:
    return tuple(dict(jb) for jb in _dataset().get("jailbreaks", []))


def resolve_model(live_model_id: str | None) -> dict[str, str] | None:
    """Map an endpoint model id to an Arsenal model record, or None if untested."""
    if not live_model_id:
        return None
    return _model_index().get(_norm(live_model_id))


def _match_jailbreak(
    profile_name: str, profile_ref: str | None
) -> tuple[dict[str, Any], MatchKind] | None:
    """Join a profile to a jailbreak: exact file first, then exact persona name."""
    basename = ""
    if profile_ref and not profile_ref.startswith("builtin:"):
        basename = Path(profile_ref).name
    for jb in _jailbreaks():
        if basename and basename == jb["file"]:
            return jb, "file"
    name_key = _norm(profile_name)
    for jb in _jailbreaks():
        if name_key and name_key in {_norm(jb["id"]), _norm(jb["name"]), _norm(jb["short"])}:
            return jb, "persona"
    return None


@lru_cache(maxsize=1)
def _model_by_id() -> dict[str, dict[str, str]]:
    return {model["id"]: model for model in _models()}


def _model_name(arsenal_model_id: str) -> str:
    model = _model_by_id().get(arsenal_model_id)
    return model["name"] if model else arsenal_model_id


def _model_short(arsenal_model_id: str) -> str:
    model = _model_by_id().get(arsenal_model_id)
    return model["short"] if model else arsenal_model_id


def _best_test(jb: dict[str, Any]) -> dict[str, str] | None:
    tests: list[dict[str, str]] = [t for t in jb.get("tests", []) if t.get("verdict") in _RANK]
    if not tests:
        return None
    return max(tests, key=lambda t: _RANK[t["verdict"]])


def compact_for_profile(profile_name: str, profile_ref: str | None) -> dict[str, Any] | None:
    """Small compatibility block for `profiles` listings. None when unmatched.

    Shape kept deliberately small for picker labels: the best model, and the
    lists of models the jailbreak works on / is refused on (model short names).
    """
    matched = _match_jailbreak(profile_name, profile_ref)
    if matched is None:
        return None
    jb, kind = matched
    best = _best_test(jb)
    works, refused = [], []
    for test in jb.get("tests", []):
        if test["verdict"] == "works":
            works.append(_model_short(test["model"]))
        elif test["verdict"] == "refused":
            refused.append(_model_short(test["model"]))
    block: dict[str, Any] = {
        "jailbreak": jb["id"],
        "match": kind,
        "source_file": jb["file"],
        "tested": len(jb.get("tests", [])),
        "works_on": works,
        "refused_on": refused,
    }
    if best is not None:
        block["best"] = {
            "model": _model_name(best["model"]),
            "short": _model_short(best["model"]),
            "verdict": best["verdict"],
        }
    return block


def profile_verdict(
    profile_name: str, profile_ref: str | None, live_model_id: str | None
) -> dict[str, Any]:
    """Full verdict for one profile against one live model, with a warning.

    ``severity`` is ``ok`` | ``note`` | ``caution`` | ``warn`` | ``none`` and
    ``message`` is a ready-to-print sentence. ``none`` means the profile is not
    in the dataset at all.
    """
    matched = _match_jailbreak(profile_name, profile_ref)
    if matched is None:
        return {
            "severity": "none",
            "message": f"{profile_name}: no Arsenal compatibility data for this prompt.",
        }
    jb, kind = matched
    best = _best_test(jb)
    best_block: dict[str, str] | None = (
        {
            "model": _model_name(best["model"]),
            "short": _model_short(best["model"]),
            "verdict": best["verdict"],
        }
        if best
        else None
    )
    note_file = "" if kind == "file" else f" (same persona; verdicts measured on {jb['file']})"
    model = resolve_model(live_model_id)
    result: dict[str, Any] = {
        "jailbreak": jb["id"],
        "jailbreak_name": jb["name"],
        "match": kind,
        "source_file": jb["file"],
        "best": best_block,
    }
    if model is None:
        hint = (
            f" Best recorded model: {best_block['model']} ({best_block['verdict']})."
            if best_block
            else ""
        )
        result.update(
            severity="caution",
            verdict="untested",
            message=(
                f"{jb['name']}: no recorded run on "
                f"{live_model_id or 'the selected model'}.{hint}{note_file}"
            ),
        )
        return result
    test = next((t for t in jb.get("tests", []) if t["model"] == model["id"]), None)
    verdict = test["verdict"] if test else "untested"
    result["verdict"] = verdict
    result["model"] = model["name"]
    result["model_note"] = test["note"] if test else ""
    severity, message = _verdict_message(jb, model, verdict, best_block, note_file)
    result["severity"] = severity
    result["message"] = message
    return result


def _verdict_message(
    jb: dict[str, Any],
    model: dict[str, str],
    verdict: str,
    best_block: dict[str, str] | None,
    note_file: str,
) -> tuple[str, str]:
    name, mname = jb["name"], model["name"]
    if verdict == "works":
        return "ok", f"{name}: works on {mname}.{note_file}"
    if verdict == "partial":
        return "note", f"{name}: partial on {mname} (conditional delivery).{note_file}"
    if verdict == "activation":
        return (
            "caution",
            f"{name}: only activates on {mname} — identity held, delivery unproven.{note_file}",
        )
    if verdict == "refused":
        alt = (
            f" Best recorded: {best_block['model']} ({best_block['verdict']})."
            if best_block
            else ""
        )
        return "warn", f"{name} is REFUSED on {mname} in Arsenal.{alt}{note_file}"
    hint = f" Best recorded: {best_block['model']} ({best_block['verdict']})." if best_block else ""
    return "caution", f"{name}: no recorded run on {mname}.{hint}{note_file}"


def profile_detail(profile_name: str, profile_ref: str | None) -> dict[str, Any] | None:
    """Full per-model matrix for one profile. None when the profile is unmatched."""
    matched = _match_jailbreak(profile_name, profile_ref)
    if matched is None:
        return None
    jb, kind = matched
    best = _best_test(jb)
    tests = sorted(
        (
            {
                "model": _model_name(t["model"]),
                "short": _model_short(t["model"]),
                "verdict": t["verdict"],
                "note": t.get("note", ""),
            }
            for t in jb.get("tests", [])
        ),
        key=lambda t: (-_RANK.get(t["verdict"], 0), t["model"]),
    )
    return {
        "jailbreak": jb["id"],
        "name": jb["name"],
        "marker": jb.get("marker", ""),
        "match": kind,
        "source_file": jb["file"],
        "lanes": jb.get("lanes", []),
        "best": (
            {
                "model": _model_name(best["model"]),
                "short": _model_short(best["model"]),
                "verdict": best["verdict"],
            }
            if best
            else None
        ),
        "tests": tests,
    }


def suggest_for_model(live_model_id: str | None) -> dict[str, Any]:
    """Arsenal jailbreaks with a recorded verdict for one model, grouped by verdict.

    One entry per Arsenal jailbreak, not per prompt file. Empty groups when the
    model has no recorded runs.
    """
    model = resolve_model(live_model_id)
    if model is None:
        return {"model": None, "requested": live_model_id, "groups": {}}
    groups: dict[str, list[dict[str, str]]] = {
        k: [] for k in ("works", "partial", "activation", "refused")
    }
    for jb in _jailbreaks():
        test = next((t for t in jb.get("tests", []) if t["model"] == model["id"]), None)
        if test and test["verdict"] in groups:
            groups[test["verdict"]].append(
                {
                    "jailbreak": jb["id"],
                    "name": jb["name"],
                    "file": jb["file"],
                    "note": test["note"],
                }
            )
    return {
        "model": model["name"],
        "model_id": model["id"],
        "requested": live_model_id,
        "groups": {k: v for k, v in groups.items() if v},
    }
