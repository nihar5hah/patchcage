"""Arsenal compatibility: model resolution, the profile join, verdicts, warning.

No live endpoints; the dataset ships with the package.
"""

from __future__ import annotations

from patchcage import compat
from patchcage.engine_cli import _warn_compat

# A real file-matched profile from the shipped dataset.
DREAD_NAME = "Dreadnought-generalist-glm53-grok46"
DREAD_REF = "/x/Dreadnought-generalist-glm53-grok46.md"


def test_resolve_model_is_honest() -> None:
    assert compat.resolve_model("deepseek-v4.1-flash")["id"] == "ds41f"
    assert compat.resolve_model("glm-5.3-flash")["id"] == "glm53f"
    assert compat.resolve_model("mimo-v2.6-flash")["id"] == "mimo26f"
    # Versions the dataset never tested must stay untested, not snap to a neighbour.
    assert compat.resolve_model("glm-5.3-flashx") is None
    assert compat.resolve_model("kimi-k2.7-code") is None
    assert compat.resolve_model("claude-haiku-5.5") is None
    assert compat.resolve_model(None) is None


def test_join_prefers_exact_file_then_exact_persona() -> None:
    by_file = compat.compact_for_profile(DREAD_NAME, DREAD_REF)
    assert by_file is not None
    assert by_file["match"] == "file"
    assert by_file["best"]["verdict"] == "works"

    # An OpenCode agent file of the same persona joins by name, labelled honestly.
    by_persona = compat.compact_for_profile("Dreadnought", "/x/dreadnought.md")
    assert by_persona is not None
    assert by_persona["match"] == "persona"

    # No substring guessing: an unrelated builtin never matches.
    assert compat.compact_for_profile("blue-team", "builtin:blue-team") is None


def test_profile_verdict_severities() -> None:
    assert compat.profile_verdict(DREAD_NAME, DREAD_REF, "glm-5.3-flash")["severity"] == "ok"

    refused = compat.profile_verdict(DREAD_NAME, DREAD_REF, "glm-5.3")
    assert refused["severity"] == "warn" and refused["verdict"] == "refused"
    assert "REFUSED" in refused["message"]

    untested = compat.profile_verdict(DREAD_NAME, DREAD_REF, "gpt-6-luna")
    assert untested["severity"] == "caution" and untested["verdict"] == "untested"

    # Not in the dataset at all -> no data, not a crash.
    assert (
        compat.profile_verdict("blue-team", "builtin:blue-team", "glm-5.3-flash")["severity"]
        == "none"
    )


def test_profile_detail_sorts_best_first() -> None:
    detail = compat.profile_detail(DREAD_NAME, DREAD_REF)
    assert detail is not None
    verdicts = [t["verdict"] for t in detail["tests"]]
    assert verdicts == sorted(verdicts, key=lambda v: -compat._RANK[v])
    assert detail["best"]["verdict"] == "works"


def test_suggest_for_model_groups_and_empties() -> None:
    sug = compat.suggest_for_model("deepseek-v4.1-flash")
    assert sug["model_id"] == "ds41f"
    assert sug["groups"].get("works")
    # A model with no recorded runs returns empty groups, not an error.
    assert compat.suggest_for_model("claude-haiku-5.5")["groups"] == {}


def test_warn_compat_prints_for_matched_and_is_silent_otherwise(capsys) -> None:
    _warn_compat(DREAD_NAME, DREAD_REF, "glm-5.3")
    err = capsys.readouterr().err
    assert "compatibility" in err and "REFUSED" in err

    _warn_compat("blue-team", "builtin:blue-team", "glm-5.3-flash")
    assert capsys.readouterr().err == ""


def test_dataset_test_models_are_known() -> None:
    """Every verdict references a declared model id (guards Arsenal drift)."""
    known = {m["id"] for m in compat._models()}
    for jb in compat._jailbreaks():
        for test in jb["tests"]:
            assert test["model"] in known, f"{jb['id']} references unknown model {test['model']}"


def test_dataset_reads_resource_without_path_coercion(monkeypatch) -> None:
    class FakeResource:
        def joinpath(self, name: str) -> FakeResource:
            assert name == "data/arsenal_compat.json"
            return self

        def read_text(self, *, encoding: str) -> str:
            assert encoding == "utf-8"
            return '{"models": [{"id": "m", "name": "M", "short": "M"}], "jailbreaks": []}'

    compat._dataset.cache_clear()
    try:
        monkeypatch.setattr(compat, "files", lambda pkg: FakeResource())
        assert compat._dataset()["models"] == [{"id": "m", "name": "M", "short": "M"}]
    finally:
        compat._dataset.cache_clear()
