"""ARTEX conversion, CLI, Compose and export contracts using local fixtures.

No Docker runs. Exported files load through the engine's real domain models.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "artex_bridge.py"


def _bridge() -> ModuleType:
    spec = importlib.util.spec_from_file_location("artex_bridge", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules.setdefault("artex_bridge", module)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def bridge() -> ModuleType:
    return _bridge()


def _row(**overrides: object) -> dict[str, str]:
    row: dict[str, str] = {
        "id": "7",
        "vulnclass": "SQL Injection",
        "name": "Login form injects credentials into SQL",
        "severity": "critical",
        "status": "confirmed",
        "summary": "Login handler interpolates user input into a SQL execute call.",
        "evidence": "curl 'http://target/login' -d \"user=' OR 1=1--\" returned all rows",
        "created_at": "2026-10-22 10:11:12+00",
    }
    for key, value in overrides.items():
        row[key] = str(value)
    return row


def test_cwe_keyword_map(bridge: ModuleType) -> None:
    assert bridge.cwes_for("SQL Injection") == ["CWE-89"]
    assert bridge.cwes_for("Reflected XSS") == ["CWE-79"]
    assert bridge.cwes_for("SSRF via webhook") == ["CWE-918"]
    assert bridge.cwes_for("Something unclassified") == []


def test_severity_normalization(bridge: ModuleType) -> None:
    assert bridge.severity_for("critical") == "critical"
    assert bridge.severity_for("High") == "high"
    assert bridge.severity_for("") == "info"
    assert bridge.severity_for("info") == "info"
    assert bridge.severity_for("weird") == "high"


def test_conversion_maps_artex_row_to_finding(bridge: ModuleType) -> None:
    finding = bridge.to_patchcage_finding(
        _row(), file_path="src/app/login.py", recipe="manual_verification"
    )
    assert finding["id"] == "artex-7"
    assert finding["source"] == "manual"
    assert finding["rule_id"] == "artex.SQL-Injection"
    assert finding["title"] == "Login form injects credentials into SQL"
    assert finding["severity"] == "critical"
    assert finding["cwe_ids"] == ["CWE-89"]
    assert finding["file_path"] == "src/app/login.py"
    assert "OR 1=1" in finding["description"]


def test_conversion_falls_back_to_vulnclass_title(bridge: ModuleType) -> None:
    finding = bridge.to_patchcage_finding(
        _row(name="", summary=""), file_path="a.py", recipe="r"
    )
    assert finding["title"] == "SQL Injection"
    assert finding["description"]


def test_rendered_yaml_loads_through_patchcage_finding_model(
    bridge: ModuleType, tmp_path: Path
) -> None:
    from patchcage.domain import load_finding

    finding = bridge.to_patchcage_finding(
        _row(), file_path="src/app/login.py", recipe="manual_verification"
    )
    path = tmp_path / "artex-7.finding.yml"
    path.write_text(bridge.render_finding_yaml(finding), encoding="utf-8")

    loaded = load_finding(path)
    assert loaded.id == "artex-7"
    assert loaded.severity == "critical"
    assert loaded.cwe_ids == ("CWE-89",)
    assert loaded.file_path == "src/app/login.py"
    assert loaded.verification_recipe == "manual_verification"


def test_truncated_description_still_loads(bridge: ModuleType, tmp_path: Path) -> None:
    from patchcage.domain import load_finding

    finding = bridge.to_patchcage_finding(
        _row(evidence="x" * 20_000), file_path="a.py", recipe="r"
    )
    assert len(finding["description"]) <= 10_000  # type: ignore[arg-type]
    path = tmp_path / "f.finding.yml"
    path.write_text(bridge.render_finding_yaml(finding), encoding="utf-8")
    load_finding(path)  # must not raise: bounded before the model's 10k cap


def test_list_command_requires_compose_dir(
    bridge: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("ARTEX_DIR", raising=False)
    monkeypatch.setattr(bridge, "DEFAULT_ARTEX_RELATIVE", Path("/nonexistent-artex"))

    class Args:
        compose_dir = "/also-nonexistent"

    with pytest.raises(bridge.BridgeError, match="no docker-compose.yml"):
        bridge.cmd_list(Args)  # type: ignore[arg-type]


def test_resolve_compose_dir_prefers_flag(bridge: ModuleType, tmp_path: Path) -> None:
    (tmp_path / "docker-compose.yml").write_text("services: {}\n")
    assert bridge.resolve_compose_dir(str(tmp_path)) == tmp_path


def test_cli_help_and_bad_subcommand(
    bridge: ModuleType, capsys: pytest.CaptureFixture[str]
) -> None:
    with pytest.raises(SystemExit) as exited:
        bridge.main(["--help"])
    assert exited.value.code == 0
    assert "help" in json.loads(capsys.readouterr().out)
    assert bridge.main(["bogus"]) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_invalid_explicit_compose_dir_never_falls_back(
    bridge: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "docker-compose.yml").write_text("services: {}\n")
    monkeypatch.setenv("ARTEX_DIR", str(tmp_path))
    with pytest.raises(bridge.BridgeError, match="no docker-compose.yml"):
        bridge.resolve_compose_dir(str(tmp_path / "missing"))
    monkeypatch.setenv("ARTEX_DIR", str(tmp_path / "missing"))
    monkeypatch.setattr(bridge, "DEFAULT_ARTEX_RELATIVE", tmp_path)
    with pytest.raises(bridge.BridgeError, match="no docker-compose.yml"):
        bridge.resolve_compose_dir(None)


def test_unicode_export_can_be_read_by_tui_json_parser(bridge: ModuleType) -> None:
    finding = bridge.to_patchcage_finding(
        _row(vulnclass="SQL 注入" * 100), 'src/用户/"query".py', "manual_verification"
    )
    assert len(finding["rule_id"]) <= 300
    assert json.loads(bridge.render_finding_yaml(finding))["file_path"] == finding["file_path"]


@pytest.mark.parametrize("file_path,recipe", [("", "r"), ("a.py", ""), ("a.py", "r" * 201)])
def test_conversion_validates_final_finding(
    bridge: ModuleType, file_path: str, recipe: str
) -> None:
    with pytest.raises(bridge.BridgeError, match="invalid finding"):
        bridge.to_patchcage_finding(_row(), file_path, recipe)


def test_psql_uses_container_database_identity_and_selected_config(
    bridge: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("ARTEX_PG_USER", raising=False)
    monkeypatch.delenv("ARTEX_PG_DB", raising=False)
    calls = []

    psql = tmp_path / "psql"
    psql.write_text(
        '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n'
        'case "$1" in -U) pg_user="$2"; shift;; -d) pg_db="$2"; shift;; esac\n'
        'shift\ndone\nprintf "user,db\\n%s,%s\\n" "$pg_user" "$pg_db"\n'
    )
    psql.chmod(0o755)
    monkeypatch.setenv("PATH", f"{tmp_path}:{bridge.os.environ['PATH']}")
    monkeypatch.setenv("PATCHCAGE_DOCKER_CONFIG", str(tmp_path / "docker-config"))
    real_run = subprocess.Popen
    def local_run(argv, **kwargs):
        if "exec" in argv:
            index = argv.index("sh")
            env = {**kwargs["env"], "POSTGRES_USER": "custom-user", "POSTGRES_DB": "custom-db"}
            with real_run(argv[index:], env=env, stdout=subprocess.PIPE, text=True) as proc:
                stdout, _ = proc.communicate()
            calls.append((argv, kwargs))
            return subprocess.CompletedProcess(argv, proc.returncode, stdout, "")
        raise AssertionError(argv)

    monkeypatch.setattr(bridge, "_run_compose_process", local_run)
    assert bridge.run_psql(["custom-compose"], tmp_path, "SELECT 1") == [
        {"user": "custom-user", "db": "custom-db"}
    ]
    assert calls[0][1]["env"]["DOCKER_CONFIG"] == str(tmp_path / "docker-config")


def _mock_compose(bridge, tmp_path, monkeypatch, stdout):
    (tmp_path / "docker-compose.yml").write_text("services: {}\n")
    monkeypatch.setattr(
        bridge, "compose_command", lambda value=None, **kwargs: ["selected-compose"],
    )
    monkeypatch.setattr(bridge, "artex_settings", lambda *args: {"url": "http://127.0.0.1:8787"})
    monkeypatch.setattr(bridge, "public_api_status", lambda *args: {"ready": False})
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        return subprocess.CompletedProcess(argv, 0, stdout, "")

    monkeypatch.setattr(bridge, "_run_compose_process", run)
    return calls


@pytest.mark.parametrize("jsonl", [False, True])
def test_status_requires_both_services_and_reports_health(
    bridge, tmp_path, monkeypatch, capsys, jsonl
):
    rows = [
        {"Service": "artex", "State": "running", "Health": ""},
        {"Service": "postgres", "State": "running", "Health": "unhealthy"},
    ]
    output = "\n".join(map(json.dumps, rows)) if jsonl else json.dumps(rows)
    calls = _mock_compose(bridge, tmp_path, monkeypatch, output)
    assert bridge.main(["--compose-dir", str(tmp_path), "status"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["running"] is False
    assert result["status"] == "degraded"
    assert result["services"]["postgres"][0]["health"] == "unhealthy"
    assert calls[0][0] == ["selected-compose", "ps", "--all", "--format", "json"]
    rows.pop()
    _mock_compose(bridge, tmp_path, monkeypatch, json.dumps(rows))
    assert bridge.main(["--compose-dir", str(tmp_path), "status"]) == 0
    assert json.loads(capsys.readouterr().out)["running"] is False


def test_status_legacy_compose_and_missing_service(bridge, tmp_path, monkeypatch, capsys):
    _mock_compose(bridge, tmp_path, monkeypatch, "")

    def run(argv, **kwargs):
        if "--format" in argv:
            return subprocess.CompletedProcess(argv, 1, "", "unknown flag: --format")
        state = "Up (healthy)" if argv[-1] == "postgres" else "Exit 1"
        return subprocess.CompletedProcess(
            argv, 0, f"Name                  Command             State\n"
            f"--------------------------------------------------\n"
            f"custom-container      /entrypoint         {state}\n", ""
        )

    monkeypatch.setattr(bridge, "_run_compose_process", run)
    assert bridge.main(["--compose-dir", str(tmp_path), "status"]) == 0
    status = json.loads(capsys.readouterr().out)
    assert status["running"] is False
    assert status["services"]["postgres"][0]["health"] == "healthy"


@pytest.mark.parametrize("command,expected", [("start", ["up", "-d"]), ("stop", ["stop"])])
def test_lifecycle_only_runs_requested_command(
    bridge, tmp_path, monkeypatch, capsys, command, expected
):
    calls = _mock_compose(bridge, tmp_path, monkeypatch, "[]")
    config = tmp_path / "docker config"
    assert bridge.main([
        "--compose-dir", str(tmp_path), "--docker-config", str(config), command
    ]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["ok"] is True
    assert result["action"] == command
    assert calls[0][0] == ["selected-compose", *expected]
    assert calls[0][1]["cwd"] == tmp_path
    assert calls[0][1]["env"]["DOCKER_CONFIG"] == str(config)


def _export_args(tmp_path, manifest):
    return ["export", "--finding-id", "7", "--repo", str(tmp_path),
            "--file-path", "src/login.py", "--manifest", str(manifest)]


def test_export_reuses_manifest_and_preserves_existing_files(
    bridge, tmp_path, monkeypatch, capsys
):
    from patchcage.domain import load_finding, load_manifest

    (tmp_path / "src").mkdir()
    (tmp_path / "src/login.py").write_text("pass\n")
    manifest = tmp_path / "operator.yml"
    manifest.write_bytes((SCRIPT.parents[1] / "manifests/flask_sql_injection.yml").read_bytes())
    _mock_compose(bridge, tmp_path, monkeypatch, "")
    monkeypatch.setattr(bridge, "run_psql", lambda *args, **kwargs: [_row()])
    argv = ["--compose-dir", str(tmp_path), *_export_args(tmp_path, manifest)]
    assert bridge.main(argv) == 0
    result = json.loads(capsys.readouterr().out)
    assert load_manifest(Path(result["manifest_path"])) == load_manifest(manifest)
    assert load_finding(Path(result["finding_yaml"])).id == "artex-7"
    assert result["sandbox_ready"] is True
    assert result["finding_sha256"] == hashlib.sha256(
        Path(result["finding_yaml"]).read_bytes()
    ).hexdigest()
    assert result["manifest_sha256"] == hashlib.sha256(
        Path(result["manifest_path"]).read_bytes()
    ).hexdigest()
    assert result["next_argv"][result["next_argv"].index("--manifest") + 1] == result[
        "manifest_path"
    ]
    assert bridge.main(argv) == 0  # identical re-export is safe
    capsys.readouterr()
    finding_path = Path(result["finding_yaml"])
    finding_path.write_text("operator-owned content\n")
    assert bridge.main(argv) == 1
    assert finding_path.read_text() == "operator-owned content\n"
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_export_conflicting_sibling_returns_exact_supplied_manifest(
    bridge, tmp_path, monkeypatch, capsys
):
    (tmp_path / "src").mkdir()
    (tmp_path / "src/login.py").write_text("pass\n")
    manifest = tmp_path / "operator.yml"
    content = (SCRIPT.parents[1] / "manifests/flask_sql_injection.yml").read_text()
    manifest.write_text(content)
    (tmp_path / "manifests").mkdir()
    sibling = tmp_path / "manifests/artex-7.yml"
    sibling.write_text(content.replace("model_turns: 12", "model_turns: 6"))
    before = sibling.read_bytes()
    _mock_compose(bridge, tmp_path, monkeypatch, "")
    monkeypatch.setattr(bridge, "run_psql", lambda *args, **kwargs: [_row()])
    assert bridge.main(["--compose-dir", str(tmp_path), *_export_args(tmp_path, manifest)]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["manifest_path"] == str(manifest)
    assert result["sandbox_ready"] is False
    assert sibling.read_bytes() == before


@pytest.mark.parametrize("file_path", ["../outside.py", "/tmp/outside.py", "missing.py"])
def test_export_rejects_invalid_paths_before_database_access(
    bridge, tmp_path, monkeypatch, capsys, file_path
):
    monkeypatch.setattr(bridge, "run_psql", lambda *args, **kwargs: pytest.fail("DB accessed"))
    manifest = SCRIPT.parents[1] / "manifests/flask_sql_injection.yml"
    argv = _export_args(tmp_path, manifest)
    argv[argv.index("--file-path") + 1] = file_path
    assert bridge.main(argv) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False
    assert not (tmp_path / "manifests").exists()


@pytest.mark.parametrize("output,expected", [
    ("[]", "stopped"),
    (json.dumps([
        {"Service": "postgres", "State": "running", "Health": "healthy"},
        {"Service": "artex", "State": "running"},
    ]), "running"),
    (json.dumps([
        {"Service": "postgres", "State": "running", "Health": "starting"},
        {"Service": "artex", "State": "running"},
    ]), "degraded"),
    (json.dumps({"Service": "artex", "State": "exited"}), "stopped"),
])
def test_status_reports_observed_readiness(bridge, tmp_path, monkeypatch, capsys, output, expected):
    _mock_compose(bridge, tmp_path, monkeypatch, output)
    assert bridge.main(["--compose-dir", str(tmp_path), "status"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["status"] == expected
    assert result["running"] == (expected == "running")


def test_legacy_status_does_not_treat_paused_as_running(bridge):
    output = f"{'Name':<25}{'Command':<25}{'State':<25}Ports\n" \
             f"{'renamed-container':<25}{'/entrypoint':<25}{'Up (Paused)':<25}5432/tcp\n"
    assert bridge.legacy_service_status(output)[0]["state"] == "paused"


def test_compose_detection_handles_missing_docker_and_preserves_config(
    bridge, tmp_path, monkeypatch
):
    monkeypatch.delenv("ARTEX_COMPOSE_COMMAND", raising=False)
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        if argv[0] == "docker":
            raise FileNotFoundError
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(bridge, "_run_compose_process", run)
    config = str(tmp_path / "selected config")
    assert bridge.compose_command(docker_config=config) == ["docker-compose"]
    assert all(call[1]["env"]["DOCKER_CONFIG"] == config for call in calls)
    calls.clear()
    assert bridge.compose_command('"/custom path/compose" --project-name chosen') == [
        "/custom path/compose", "--project-name", "chosen",
    ]
    assert calls == []


def test_failed_compose_output_is_json_and_never_echoes_credentials(
    bridge, tmp_path, monkeypatch, capsys
):
    _mock_compose(bridge, tmp_path, monkeypatch, "")

    def run(argv, **kwargs):
        return subprocess.CompletedProcess(argv, 1, "", "secret-value-from-env")

    monkeypatch.setattr(bridge, "_run_compose_process", run)
    assert bridge.main(["--compose-dir", str(tmp_path), "start"]) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["ok"] is False
    assert "secret-value" not in captured.out + captured.err


def test_invalid_manifest_is_rejected_before_reading_findings(
    bridge, tmp_path, monkeypatch, capsys
):
    (tmp_path / "src").mkdir()
    (tmp_path / "src/login.py").write_text("pass\n")
    manifest = tmp_path / "bad.yml"
    manifest.write_text("version: 1\n")
    monkeypatch.setattr(bridge, "run_psql", lambda *args, **kwargs: pytest.fail("DB accessed"))
    assert bridge.main(_export_args(tmp_path, manifest)) == 1
    assert "invalid manifest" in json.loads(capsys.readouterr().out)["error"]
    assert not (tmp_path / "manifests").exists()


def test_export_writer_never_follows_existing_symlink(bridge, tmp_path):
    operator = tmp_path / "operator.yml"
    operator.write_bytes(b"original")
    output = tmp_path / "export.yml"
    output.symlink_to(operator)
    with pytest.raises(bridge.BridgeError, match="symlink"):
        bridge.write_or_reuse(output, b"replacement")
    assert output.is_symlink()
    assert operator.read_bytes() == b"original"
