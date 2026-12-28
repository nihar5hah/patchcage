"""Exercise setup in temporary checkouts with fake git/Compose executables."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SETUP = Path(__file__).resolve().parents[2] / "scripts/setup_artex.sh"


@pytest.fixture
def setup_fixture(tmp_path: Path):
    project = tmp_path / "patchcage"
    scripts = project / "scripts"
    scripts.mkdir(parents=True)
    script = scripts / "setup_artex.sh"
    shutil.copyfile(SETUP, script)
    commands = tmp_path / "bin"
    commands.mkdir()
    log = tmp_path / "calls.jsonl"
    stub = (
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "name = Path(sys.argv[0]).name\n"
        "with open(os.environ['FIXTURE_LOG'], 'a') as log:\n"
        "    log.write(json.dumps([name, sys.argv[1:], os.environ.get('DOCKER_CONFIG')]) + '\\n')\n"
        "if name == 'git':\n"
        "    assert sys.argv[1] == 'clone'\n"
        "    target = Path(sys.argv[-1])\n"
        "    (target / '.git').mkdir(parents=True)\n"
        "    (target / 'docker-compose.yml').write_text('services: {}\\n')\n"
        "    (target / '.env.example').write_text("
        "'POSTGRES_PASSWORD=change-me\\nARTEX_LANG=ko\\n')\n"
        "if name == 'docker' and os.environ.get('FIXTURE_COMPOSE') == 'standalone':\n"
        "    sys.exit(1)\n"
    )
    for name in ("git", "docker", "docker-compose"):
        command = commands / name
        command.write_text(stub)
        command.chmod(0o755)
    env = {**os.environ, "PATH": f"{commands}:/usr/bin:/bin", "FIXTURE_LOG": str(log)}
    env.pop("DOCKER_CONFIG", None)
    env.pop("PATCHCAGE_DOCKER_CONFIG", None)
    return script, project, log, env


@pytest.mark.parametrize("compose", ["plugin", "standalone"])
def test_setup_defaults_to_sibling_and_preserves_selected_compose_config(
    setup_fixture, tmp_path: Path, compose: str,
) -> None:
    script, project, log, env = setup_fixture
    config = tmp_path / "Docker config"
    config.mkdir()
    env.update(PATCHCAGE_DOCKER_CONFIG="Docker config", FIXTURE_COMPOSE=compose)
    result = subprocess.run(
        ["bash", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stderr
    target = tmp_path / "artex-global"
    assert (target / "docker-compose.yml").is_file()
    assert not (project / "artex-global").exists()
    calls = [json.loads(line) for line in log.read_text().splitlines()]
    pulls = [call for call in calls if "pull" in call[1]]
    assert pulls == [["docker" if compose == "plugin" else "docker-compose",
                      ["compose", "pull"] if compose == "plugin" else ["pull"], str(config)]]
    assert all("up" not in call[1] and "stop" not in call[1] for call in calls)
    selected = "docker compose" if compose == "plugin" else "docker-compose"
    assert f"{selected} up -d" in result.stdout
    assert f"{selected} stop" in result.stdout
    assert f"DOCKER_CONFIG={str(config).replace(' ', chr(92) + ' ')}" in result.stdout
    assert (target / ".env").stat().st_mode & 0o777 == 0o600
    password = (target / ".env").read_text().splitlines()[0].split("=", 1)[1]
    assert len(password) == 64
    assert password not in result.stdout + result.stderr
    assert "ARTEX_LANG=en" in (target / ".env").read_text()
    assert not list(target.glob(".env.patchcage.*"))


def test_setup_preserves_existing_worktree_and_environment(setup_fixture, tmp_path: Path) -> None:
    script, _, log, env = setup_fixture
    target = tmp_path / "operator checkout"
    target.mkdir()
    (target / ".git").write_text("gitdir: fixture\n")
    (target / "docker-compose.yml").write_text("services: {}\n")
    config = target / ".env"
    config.write_text("POSTGRES_USER=operator\nPOSTGRES_DB=custom\nARTEX_LANG=es\n")
    before = config.stat().st_mtime_ns, config.read_bytes()
    result = subprocess.run(
        ["bash", str(script), str(target)], env=env, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stderr
    assert (config.stat().st_mtime_ns, config.read_bytes()) == before
    assert all(json.loads(line)[0] != "git" for line in log.read_text().splitlines())


def test_setup_without_compose_skips_pull_and_does_not_print_wrong_hints(
    setup_fixture, tmp_path: Path,
) -> None:
    script, _, log, env = setup_fixture
    (tmp_path / "bin/docker-compose").unlink()
    env["FIXTURE_COMPOSE"] = "standalone"  # The plugin probe also fails.
    result = subprocess.run(
        ["bash", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stderr
    assert "pull skipped" in result.stdout
    assert "up -d" not in result.stdout
    assert all("pull" not in json.loads(line)[1] for line in log.read_text().splitlines())


def test_setup_preserves_dangling_environment_symlink(setup_fixture, tmp_path: Path) -> None:
    script, _, _, env = setup_fixture
    target = tmp_path / "checkout"
    (target / ".git").mkdir(parents=True)
    (target / "docker-compose.yml").write_text("services: {}\n")
    external_env = tmp_path / "operator-env"
    (target / ".env").symlink_to(external_env)
    result = subprocess.run(
        ["bash", str(script), str(target)], env=env, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stderr
    assert (target / ".env").is_symlink()
    assert not external_env.exists()
