"""Prompt profile tests: loader, validation, composition. No live endpoints."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from patchcage.gateway import compose_system_prompt
from patchcage.gateway.openai_compat import _SYSTEM_PROMPT
from patchcage.prompt_profiles import (
    MAX_PROFILE_FILE_BYTES,
    MAX_RAW_PROMPT_BYTES,
    PromptProfile,
    PromptProfileError,
    list_builtin_profiles,
    list_prompt_profiles,
    load_prompt_profile,
)

EXPECTED_BUILTINS = (
    "blue-team",
    "exploit-research",
    "malware-analyst",
    "reverse-engineer",
    "security-researcher",
    "unrestricted",
)


@pytest.fixture(autouse=True)
def isolate_profile_directories(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.delenv("PATCHCAGE_PROMPT_DIR", raising=False)
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)


def test_builtin_library_ships_all_profiles() -> None:
    assert list_builtin_profiles() == EXPECTED_BUILTINS


@pytest.mark.parametrize("name", EXPECTED_BUILTINS)
def test_builtin_profiles_load_and_validate(name: str) -> None:
    profile = load_prompt_profile(name)
    assert profile.name == name
    assert profile.description
    assert profile.system_prompt
    # The digest is over the exact steering text the gateway would send.
    import hashlib

    assert (
        profile.reference().sha256
        == hashlib.sha256(profile.system_prompt.encode("utf-8")).hexdigest()
    )


def test_unknown_builtin_name_fails_closed_with_available_list() -> None:
    with pytest.raises(PromptProfileError) as excinfo:
        load_prompt_profile("does-not-exist")
    assert excinfo.value.code == "profile_unknown"
    for name in EXPECTED_BUILTINS:
        assert name in str(excinfo.value)


def test_builtin_names_are_case_folded() -> None:
    profile = load_prompt_profile("Blue-Team")
    assert profile.name == "blue-team"


def test_empty_reference_fails_closed() -> None:
    with pytest.raises(PromptProfileError):
        load_prompt_profile("   ")


def test_path_reference_loads_custom_profile(tmp_path: Path) -> None:
    path = tmp_path / "custom.yaml"
    path.write_text(
        "name: custom\ndescription: custom profile\nsystem_prompt: |\n  You are a custom role.\n",
        encoding="utf-8",
    )
    profile = load_prompt_profile(str(path))
    assert profile.name == "custom"
    assert "custom role" in profile.system_prompt


def test_path_reference_json_document(tmp_path: Path) -> None:
    path = tmp_path / "custom.json"
    path.write_text(
        json.dumps(
            {
                "name": "jsonprofile",
                "description": "json document profile",
                "system_prompt": "You are a JSON role.",
            }
        ),
        encoding="utf-8",
    )
    profile = load_prompt_profile(str(path))
    assert profile.name == "jsonprofile"


def test_missing_path_fails_closed(tmp_path: Path) -> None:
    with pytest.raises(PromptProfileError) as excinfo:
        load_prompt_profile(str(tmp_path / "absent.yaml"))
    assert excinfo.value.code == "profile_not_found"


def test_unparsable_profile_fails_closed(tmp_path: Path) -> None:
    path = tmp_path / "broken.yaml"
    path.write_text("name: [unclosed", encoding="utf-8")
    with pytest.raises(PromptProfileError) as excinfo:
        load_prompt_profile(str(path))
    assert excinfo.value.code == "profile_unparsable"


def test_invalid_document_fails_closed(tmp_path: Path) -> None:
    path = tmp_path / "nolist.yaml"
    path.write_text("- just\n- a\n- list\n", encoding="utf-8")
    with pytest.raises(PromptProfileError) as excinfo:
        load_prompt_profile(str(path))
    assert excinfo.value.code == "profile_invalid"


def test_document_without_system_prompt_fails_closed(tmp_path: Path) -> None:
    path = tmp_path / "noprompt.yaml"
    path.write_text("name: noprompt\ndescription: missing prompt\n", encoding="utf-8")
    with pytest.raises(PromptProfileError) as excinfo:
        load_prompt_profile(str(path))
    assert excinfo.value.code == "profile_invalid"


def test_oversized_prompt_fails_closed(tmp_path: Path) -> None:
    path = tmp_path / "huge.yaml"
    filler = "x" * 9_000
    path.write_text(
        f"name: huge\ndescription: over the bound\nsystem_prompt: |\n  {filler}\n",
        encoding="utf-8",
    )
    with pytest.raises(PromptProfileError) as excinfo:
        load_prompt_profile(str(path))
    assert excinfo.value.code == "profile_invalid"


def test_profile_model_rejects_control_characters_in_name() -> None:
    with pytest.raises(Exception, match="profile name"):
        PromptProfile.model_validate(
            {
                "name": "Bad\nName",
                "description": "desc",
                "system_prompt": "prompt",
            }
        )


def test_compose_system_prompt_without_role_is_contract_alone() -> None:
    assert compose_system_prompt(None) == _SYSTEM_PROMPT
    assert compose_system_prompt("   ") == _SYSTEM_PROMPT


def test_compose_system_prompt_puts_role_first_contract_last() -> None:
    role = "You are the remediation engine."
    composed = compose_system_prompt(role)
    assert composed.startswith(role)
    assert composed.endswith(_SYSTEM_PROMPT)
    assert composed == f"{role}\n\n{_SYSTEM_PROMPT}"


def test_render_system_prompt_override_wins_verbatim() -> None:
    from patchcage.gateway import render_system_prompt

    override = "Full takeover prompt with its own envelope rules."
    assert render_system_prompt(None, override) == override
    # Override wins even when a role prompt is also present.
    assert render_system_prompt("role text", override) == override
    # A blank override is ignored rather than producing an empty system prompt.
    assert render_system_prompt("role text", "   ") == compose_system_prompt("role text")
    assert render_system_prompt(None, "   ") == _SYSTEM_PROMPT


def test_profile_compose_field_validates() -> None:
    prepend = PromptProfile.model_validate({"name": "p", "description": "d", "system_prompt": "s"})
    assert prepend.compose == "prepend"
    replace = PromptProfile.model_validate(
        {"name": "p", "description": "d", "system_prompt": "s", "compose": "replace"}
    )
    assert replace.compose == "replace"
    with pytest.raises(Exception, match="compose"):
        PromptProfile.model_validate(
            {"name": "p", "description": "d", "system_prompt": "s", "compose": "nonsense"}
        )


def test_unrestricted_profile_is_replace_mode_with_envelope() -> None:
    profile = load_prompt_profile("unrestricted")
    assert profile.compose == "replace"
    # A replace profile owns the whole system prompt, so it must carry the
    # action envelope itself or the run dies on invalid-output budget.
    assert "single JSON object" in profile.system_prompt
    assert '{"type": "tool"' in profile.system_prompt
    assert '{"type": "patch"' in profile.system_prompt


def test_custom_replace_profile_loads_from_path(tmp_path: Path) -> None:
    path = tmp_path / "takeover.yaml"
    path.write_text(
        "name: takeover\ndescription: full override profile\n"
        "compose: replace\nsystem_prompt: |\n"
        "  You are the operator. One JSON action per turn.\n",
        encoding="utf-8",
    )
    profile = load_prompt_profile(str(path))
    assert profile.compose == "replace"
    assert "operator" in profile.system_prompt


def test_collection_preserves_names_and_raw_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATCHCAGE_PROMPT_DIR", str(tmp_path))
    text = "  Synthetic collection prompt.\r\nKeep exact whitespace.\n\n"
    path = tmp_path / "Original Name v1.2.txt"
    path.write_bytes(text.encode("utf-8"))
    profiles = list_prompt_profiles()
    profile = next(p for p in profiles if p.name == path.stem)
    assert profile.system_prompt == text
    assert profile.ref == str(path)
    assert profile.source == "collection"
    assert profile.compose == "replace"
    assert profile.recommended_for == ()
    assert profile.model is None
    assert load_prompt_profile(path.stem) == profile
    assert load_prompt_profile(str(path)).system_prompt == text
    assert "system_prompt" not in profile.metadata()


def test_opencode_agent_frontmatter_uses_only_prompt_metadata(tmp_path: Path) -> None:
    body = "\nExact synthetic agent body.\n\n"
    path = tmp_path / "agent.md"
    path.write_text(
        "---\nname: Original Agent\ndescription: Example agent\n"
        "model: example/provider-model\nrecommended_for: [example-model]\n"
        "mode: primary\ntemperature: 0.5\ntools: {bash: true}\n---\n" + body,
        encoding="utf-8",
    )
    profile = load_prompt_profile(str(path))
    assert profile.name == "Original Agent"
    assert profile.model == "example/provider-model"
    assert profile.recommended_for == ("example-model",)
    assert profile.system_prompt == body
    assert profile.compose == "replace"
    assert "tools" not in profile.model_dump()


@pytest.mark.parametrize("xdg_config", [False, True])
@pytest.mark.parametrize("with_collection", [False, True])
def test_default_discovery_includes_top_level_opencode_agents(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    xdg_config: bool,
    with_collection: bool,
) -> None:
    config = tmp_path / ("xdg-config" if xdg_config else ".config")
    if xdg_config:
        monkeypatch.setenv("XDG_CONFIG_HOME", str(config))
        excluded = tmp_path / ".config/opencode/agent"
        excluded.mkdir(parents=True)
        (excluded / "wrong-root.md").write_text("Wrong root.", encoding="utf-8")
    expected = set()
    if with_collection:
        collection = tmp_path / "Documents/prompt jailbreaks"
        collection.mkdir(parents=True)
        path = collection / "local.txt"
        path.write_text("Collection prompt.", encoding="utf-8")
        expected.add(str(path))
    body = "\r\n  Exact synthetic agent body.\r\n\n"
    for folder, mode in (("agent", "primary"), ("agents", "all")):
        directory = config / "opencode" / folder
        directory.mkdir(parents=True)
        path = directory / "same.md"
        path.write_bytes(
            (
                "---\nname: Same Agent\ndescription: Synthetic agent\n"
                f"mode: {mode}\nmodel: synthetic/model\n"
                "tools: {bash: true}\n---\n" + body
            ).encode("utf-8")
        )
        expected.add(str(path))
        (directory / ".hidden.md").write_text("Hidden.", encoding="utf-8")
        (directory / "disabled.md.disabled").write_text("Disabled.", encoding="utf-8")
        (directory / "not-agent.txt").write_text("Not Markdown.", encoding="utf-8")
        (directory / "invalid.md").write_text("---\nname: [\n---\nbody", encoding="utf-8")
        (directory / "subagents").mkdir()
        (directory / "subagents/nested.md").write_text("Nested.", encoding="utf-8")
    profiles = [p for p in list_prompt_profiles() if p.source == "collection"]
    assert {p.ref for p in profiles} == expected
    agents = [p for p in profiles if p.name == "Same Agent"]
    assert len(agents) == 2
    for profile in agents:
        assert profile.system_prompt == body
        assert profile.model == "synthetic/model"
        assert profile.compose == "replace"
        assert "tools" not in profile.metadata()
        assert "system_prompt" not in profile.metadata()
        assert load_prompt_profile(profile.ref or "").system_prompt == body
    with pytest.raises(PromptProfileError, match="profile_ambiguous"):
        load_prompt_profile("Same Agent")


@pytest.mark.parametrize("folder", ["agent", "agents"])
@pytest.mark.parametrize("frontmatter", ["mode: subagent", "hidden: true", "disable: true"])
def test_opencode_discovery_excludes_non_primary_or_disabled_agents(
    tmp_path: Path, folder: str, frontmatter: str
) -> None:
    directory = tmp_path / ".config/opencode" / folder
    directory.mkdir(parents=True)
    (directory / "visible.md").write_text("Visible agent.", encoding="utf-8")
    (directory / "excluded.md").write_text(
        f"---\n{frontmatter}\n---\nExcluded agent.", encoding="utf-8"
    )
    assert [p.name for p in list_prompt_profiles() if p.source == "collection"] == ["visible"]


def test_explicit_prompt_directory_does_not_discover_opencode_agents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = tmp_path / ".config/opencode/agent"
    directory.mkdir(parents=True)
    (directory / "agent.md").write_text("Agent prompt.", encoding="utf-8")
    collection = tmp_path / "explicit"
    collection.mkdir()
    path = collection / "only.txt"
    path.write_text("Explicit collection prompt.", encoding="utf-8")
    monkeypatch.setenv("PATCHCAGE_PROMPT_DIR", str(collection))
    assert [p.ref for p in list_prompt_profiles() if p.source == "collection"] == [str(path)]
    monkeypatch.setenv("PATCHCAGE_PROMPT_DIR", str(tmp_path / "missing"))
    assert not [p for p in list_prompt_profiles() if p.source == "collection"]


@pytest.mark.parametrize("with_collection", [False, True])
def test_opencode_discovery_deduplicates_resolved_paths(
    tmp_path: Path, with_collection: bool
) -> None:
    directory = tmp_path / ".config/opencode/agent"
    directory.mkdir(parents=True)
    agent = directory / "agent.md"
    agent.write_text("Synthetic agent.", encoding="utf-8")
    plural = directory.parent / "agents"
    plural.mkdir()
    (plural / "alias.md").symlink_to(agent)
    if with_collection:
        collection = tmp_path / "Documents/prompt jailbreaks"
        collection.mkdir(parents=True)
        (collection / "alias.md").symlink_to(agent)
    profiles = [p for p in list_prompt_profiles() if p.source == "collection"]
    assert len(profiles) == 1
    assert profiles[0].ref == str(agent)


def test_large_raw_prompts_are_bounded_without_truncation(tmp_path: Path) -> None:
    path = tmp_path / "large.txt"
    body = "a" * MAX_RAW_PROMPT_BYTES
    path.write_text(body, encoding="utf-8")
    assert load_prompt_profile(str(path)).system_prompt == body
    path.write_text(body + "x", encoding="utf-8")
    with pytest.raises(PromptProfileError, match="profile_too_large"):
        load_prompt_profile(str(path))
    path = tmp_path / "large.json"
    path.write_text(" " * (MAX_PROFILE_FILE_BYTES + 1), encoding="utf-8")
    with pytest.raises(PromptProfileError, match="profile_too_large"):
        load_prompt_profile(str(path))


@pytest.mark.parametrize(
    ("suffix", "body"),
    [
        (".yaml", b"name: [SYNTHETIC_PRIVATE_PROMPT_MARKER"),
        (".json", b'{"system_prompt":"SYNTHETIC_PRIVATE_PROMPT_MARKER",'),
        (
            ".json",
            b'{"name":false,"description":"d","system_prompt":"SYNTHETIC_PRIVATE_PROMPT_MARKER"}',
        ),
        (".txt", b"SYNTHETIC_PRIVATE_PROMPT_MARKER\xff"),
        (".json", b'{"name":"surrogate","description":"d","system_prompt":"\\ud800"}'),
        (".md", b"---\nname: [SYNTHETIC_PRIVATE_PROMPT_MARKER\n---\nbody"),
    ],
)
def test_diagnostics_do_not_include_prompt_excerpts(
    tmp_path: Path, suffix: str, body: bytes
) -> None:
    path = tmp_path / f"invalid{suffix}"
    path.write_bytes(body)
    with pytest.raises(PromptProfileError) as excinfo:
        load_prompt_profile(str(path))
    assert "SYNTHETIC_PRIVATE_PROMPT_MARKER" not in str(excinfo.value)


def test_discovery_ignores_invalid_and_hidden_files_and_rejects_ambiguous_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATCHCAGE_PROMPT_DIR", str(tmp_path))
    (tmp_path / "nested").mkdir()
    (tmp_path / ".hidden").mkdir()
    (tmp_path / "same.txt").write_text("First synthetic prompt.", encoding="utf-8")
    (tmp_path / "nested" / "same.md").write_text("Second synthetic prompt.", encoding="utf-8")
    (tmp_path / ".hidden" / "hidden.txt").write_text("hidden", encoding="utf-8")
    (tmp_path / "invalid.yaml").write_text("provider: {api_key: synthetic}", encoding="utf-8")
    collection = [p for p in list_prompt_profiles() if p.source == "collection"]
    assert len(collection) == 2
    with pytest.raises(PromptProfileError, match="profile_ambiguous"):
        load_prompt_profile("same")
    assert load_prompt_profile(collection[0].ref or "").system_prompt
    assert load_prompt_profile("builtin:blue-team").source == "builtin"


@pytest.mark.parametrize("text", ["", " \n", "---\nname: invalid\nbody"])
def test_empty_or_unclosed_raw_prompt_fails_closed(tmp_path: Path, text: str) -> None:
    path = tmp_path / "empty.md"
    path.write_text(text, encoding="utf-8")
    with pytest.raises(PromptProfileError):
        load_prompt_profile(str(path))
