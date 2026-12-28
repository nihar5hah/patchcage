"""Prompt profiles: named steering for a model class, two compose modes.

A profile carries role context for a model class — hosted models that wobble
on security content, local uncensored models that work best with terse
direction. ``prepend`` profiles (the default) are prepended to the harness
action contract; the contract stays last so the JSON envelope rules always
dominate. ``replace`` profiles take over the system prompt verbatim from the
next model turn — the profile is then solely responsible for the action
envelope the host parses.

Profiles resolve by built-in name, collection name, or filesystem path.
``PATCHCAGE_PROMPT_DIR`` selects the collection (default:
``~/Documents/prompt jailbreaks``). Without that override, visible top-level
OpenCode primary/all agents in ``$XDG_CONFIG_HOME/opencode/{agent,agents}``
(config home defaults to ``~/.config``) are included too.
YAML/JSON profiles retain their 8,000-char
limit; raw Markdown/text agents support up to 256 KiB, with optional OpenCode
YAML frontmatter for name, description, model and recommended_for. The body
is preserved verbatim. No provider configuration or credentials are imported.
Loading fails closed: unknown
names list the available profiles, paths must exist and validate, and prompt
text is bounded. Evidence records the profile name and the SHA-256 of its
exact text so steering is auditable per run.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from importlib.resources import files
from pathlib import Path
from typing import Literal

import yaml
from pydantic import Field, ValidationError, field_validator

from patchcage.domain.models import StrictModel

MAX_PROFILE_PROMPT_CHARS = 8_000
MAX_PROFILE_FILE_BYTES = 65_536
MAX_RAW_PROMPT_BYTES = 262_144
PROMPT_DIR_ENV = "PATCHCAGE_PROMPT_DIR"
_PROFILE_SUFFIXES = (".yaml", ".yml", ".json", ".md", ".txt")


class PromptProfileError(ValueError):
    """Profile resolution or validation failed. Fail closed."""

    def __init__(self, code: str, detail: str) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


class PromptProfileRef(StrictModel):
    """Chain-of-custody record for a profile used by a run."""

    name: str = Field(min_length=1, max_length=200)
    sha256: str = Field(min_length=64, max_length=64)


class PromptProfile(StrictModel):
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(min_length=1, max_length=500)
    recommended_for: tuple[str, ...] = Field(default=(), max_length=5)
    system_prompt: str = Field(min_length=1, max_length=MAX_RAW_PROMPT_BYTES, repr=False)
    model: str | None = Field(default=None, min_length=1, max_length=200)
    ref: str | None = None
    source: Literal["builtin", "collection", "file"] = "file"
    # "prepend" (default): role text is prepended to the harness action
    # contract; the contract dominates. "replace": the profile text IS the
    # system prompt from the next model turn — full override, no contract
    # appended. A replace profile must carry its own action envelope rules
    # or the run will burn the invalid-output budget.
    compose: Literal["prepend", "replace"] = "prepend"

    @field_validator("name")
    @classmethod
    def validate_name(cls, name: str) -> str:
        if not name.strip() or any(ord(char) < 32 or ord(char) == 127 for char in name):
            raise ValueError("profile name must be nonblank and contain no control characters")
        return name

    @field_validator("recommended_for")
    @classmethod
    def validate_recommended(cls, entries: tuple[str, ...]) -> tuple[str, ...]:
        for entry in entries:
            if not entry or len(entry) > 40:
                raise ValueError("recommended_for entries must be 1-40 chars")
        return entries

    @field_validator("system_prompt")
    @classmethod
    def validate_prompt(cls, prompt: str) -> str:
        if not prompt.strip() or len(prompt.encode("utf-8")) > MAX_RAW_PROMPT_BYTES:
            raise ValueError("system_prompt must be nonblank UTF-8 within the raw prompt bound")
        return prompt

    def reference(self) -> PromptProfileRef:
        """Name + digest pair for evidence and run state."""
        return PromptProfileRef(
            name=self.name,
            sha256=hashlib.sha256(self.system_prompt.encode("utf-8")).hexdigest(),
        )

    def metadata(self) -> dict[str, object]:
        """Public listing; prompt text is only returned by explicit --show."""
        return self.model_dump(mode="json", exclude={"system_prompt"})


def _profiles_dir() -> Path:
    resource = files("patchcage").joinpath("profiles")
    return Path(str(resource))


def list_builtin_profiles() -> tuple[str, ...]:
    """Names of the shipped profiles, sorted."""
    directory = _profiles_dir()
    if not directory.is_dir():
        return ()
    return tuple(
        sorted(
            path.stem
            for path in directory.iterdir()
            if path.suffix in (".yaml", ".yml") and path.is_file()
        )
    )


def _collection_dir() -> Path:
    configured = os.environ.get(PROMPT_DIR_ENV)
    return (
        Path(configured).expanduser() if configured else Path.home() / "Documents/prompt jailbreaks"
    )


def _collection_paths() -> list[Path]:
    directory = _collection_dir()
    if not directory.is_dir():
        return []
    return sorted(
        path
        for path in directory.rglob("*")
        if path.is_file()
        and path.suffix.lower() in _PROFILE_SUFFIXES
        and not any(part.startswith(".") for part in path.relative_to(directory).parts)
    )


def _parse_profile_document(
    raw: bytes, source: str, *, primary_only: bool = False
) -> PromptProfile:
    is_raw = Path(source).suffix.lower() in (".md", ".txt")
    limit = MAX_RAW_PROMPT_BYTES if is_raw else MAX_PROFILE_FILE_BYTES
    if len(raw) > limit:
        raise PromptProfileError("profile_too_large", f"{source} exceeds {limit} bytes")
    document: object
    try:
        text = raw.decode("utf-8", errors="strict")
        if is_raw:
            frontmatter = re.match(r"\A\ufeff?---\r?\n(.*?)\r?\n---(?:\r?\n|\Z)", text, re.S)
            metadata = yaml.safe_load(frontmatter[1]) if frontmatter else {}
            if metadata is None:
                metadata = {}
            if not isinstance(metadata, dict):
                raise PromptProfileError(
                    "profile_invalid", f"{source}: frontmatter must be a mapping"
                )
            if text.lstrip("\ufeff").startswith(("---\n", "---\r\n")) and not frontmatter:
                raise PromptProfileError("profile_invalid", f"{source}: unclosed frontmatter")
            if primary_only and (
                metadata.get("mode", "all") not in ("primary", "all")
                or metadata.get("hidden")
                or metadata.get("disable")
            ):
                raise PromptProfileError(
                    "profile_disabled", f"{source}: not a visible primary agent"
                )
            document = {
                key: metadata[key]
                for key in ("name", "description", "recommended_for", "model")
                if key in metadata
            }
            document.setdefault("name", Path(source).stem)
            document.setdefault("description", "Local prompt; model suitability untested.")
            document["system_prompt"] = text[frontmatter.end() :] if frontmatter else text
            document["compose"] = "replace"
        else:
            document = (
                json.loads(text) if source.lower().endswith(".json") else yaml.safe_load(text)
            )
    except (UnicodeDecodeError, json.JSONDecodeError, yaml.YAMLError, RecursionError):
        # Parser/validation exception strings include source and input excerpts.
        # Only paths and field identifiers belong in diagnostics.
        raise PromptProfileError(
            "profile_unparsable", f"{source}: invalid UTF-8 or document syntax"
        ) from None
    if not isinstance(document, dict):
        raise PromptProfileError("profile_invalid", f"{source}: root must be a mapping")
    if not isinstance(document.get("system_prompt"), str):
        raise PromptProfileError("profile_invalid", f"{source}: system_prompt must be a string")
    if not document["system_prompt"].strip():
        raise PromptProfileError("profile_invalid", f"{source}: system_prompt must not be blank")
    if not is_raw and len(document["system_prompt"]) > MAX_PROFILE_PROMPT_CHARS:
        raise PromptProfileError(
            "profile_invalid", f"{source}: system_prompt exceeds {MAX_PROFILE_PROMPT_CHARS} chars"
        )
    try:
        return PromptProfile.model_validate(document)
    except ValidationError:
        raise PromptProfileError("profile_invalid", f"{source}: invalid profile fields") from None


def _load_file(
    path: Path,
    source: Literal["builtin", "collection", "file"],
    *,
    primary_only: bool = False,
) -> PromptProfile:
    limit = (
        MAX_RAW_PROMPT_BYTES if path.suffix.lower() in (".md", ".txt") else MAX_PROFILE_FILE_BYTES
    )
    try:
        if not path.is_file():
            raise PromptProfileError("profile_not_found", f"no profile file at {path}")
        with path.open("rb") as handle:
            raw = handle.read(limit + 1)
    except OSError:
        raise PromptProfileError(
            "profile_unreadable", f"could not read profile file at {path}"
        ) from None
    profile = _parse_profile_document(raw, str(path), primary_only=primary_only)
    ref = f"builtin:{path.stem}" if source == "builtin" else str(path.resolve())
    return profile.model_copy(update={"ref": ref, "source": source})


def _load_builtin(name: str) -> PromptProfile:
    directory = _profiles_dir()
    names = list_builtin_profiles()
    if name in names:
        for suffix in (".yaml", ".yml"):
            candidate = directory / f"{name}{suffix}"
            if candidate.is_file():
                return _load_file(candidate, "builtin")
    builtins = ", ".join(names) or "none"
    raise PromptProfileError(
        "profile_unknown", f"no built-in profile {name!r}; available: {builtins}"
    )


def load_prompt_profile(ref: str) -> PromptProfile:
    """Resolve an exact collection name, built-in name, or explicit file path."""
    if not ref.strip():
        raise PromptProfileError("profile_unknown", "profile reference is empty")
    if ref.startswith("builtin:"):
        return _load_builtin(ref.removeprefix("builtin:"))
    path = Path(ref).expanduser()
    if path.is_file():
        return _load_file(path, "file")
    matches = [
        profile
        for profile in list_prompt_profiles()
        if profile.source == "collection" and profile.name == ref
    ]
    if len(matches) > 1:
        raise PromptProfileError(
            "profile_ambiguous", "duplicate collection name; select by full file path"
        )
    if matches:
        return matches[0]
    if "/" in ref or "\\" in ref or path.suffix.lower() in _PROFILE_SUFFIXES:
        raise PromptProfileError("profile_not_found", f"no profile file at {ref}")
    return _load_builtin(ref.strip().lower())


def list_prompt_profiles() -> tuple[PromptProfile, ...]:
    """Validated builtins, collection files and default OpenCode primary agents."""
    profiles = [_load_builtin(name) for name in list_builtin_profiles()]
    paths = {path.resolve(): (path, False) for path in _collection_paths()}
    if not os.environ.get(PROMPT_DIR_ENV):
        config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config").expanduser()
        for folder in ("agent", "agents"):
            for path in sorted((config / "opencode" / folder).glob("*.md")):
                if path.is_file() and not path.name.startswith("."):
                    paths.setdefault(path.resolve(), (path, True))
    for path, primary_only in paths.values():
        try:
            profiles.append(_load_file(path, "collection", primary_only=primary_only))
        except PromptProfileError:
            continue
    return tuple(profiles)
