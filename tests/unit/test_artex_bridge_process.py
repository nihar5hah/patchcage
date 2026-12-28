"""Bridge teardown with harmless local processes; no Docker or ARTEX runs."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import textwrap
import time
from contextlib import suppress
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/artex_bridge.py"
pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX process groups")


@pytest.fixture
def compose_tree(tmp_path):
    executable = tmp_path / "docker"
    executable.write_text(f"#!{sys.executable}\n" + textwrap.dedent('''\
        import json, os, signal, subprocess, sys, time
        from pathlib import Path

        root = Path(os.environ["FIXTURE_DIR"])
        name = "grandchild" if sys.argv[1:] == ["grandchild"] else "child"
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        if name == "child":
            options = {} if os.environ["FIXTURE_EXIT"] == "pipes" else {
                "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL,
            }
            subprocess.Popen([sys.executable, __file__, "grandchild"], **options)
            while not (root / "grandchild.json").exists():
                time.sleep(0.01)
        info = {"pid": os.getpid(), "group": os.getpgrp(), "session": os.getsid(0)}
        pending = root / (name + ".pending")
        pending.write_text(json.dumps(info))
        pending.replace(root / (name + ".json"))
        if name == "child" and os.environ["FIXTURE_EXIT"] != "no":
            print("fixture stdout")
            print("fixture stderr", file=sys.stderr)
            sys.exit(0)
        time.sleep(30)
        (root / (name + ".completed")).touch()
    '''))
    executable.chmod(0o755)
    (tmp_path / "docker-compose.yml").write_text("services: {}\n")
    yield tmp_path
    # Also clean up after an assertion fails against the unfixed bridge.
    for path in tmp_path.glob("*.json"):
        with suppress(ProcessLookupError):
            os.kill(json.loads(path.read_text())["pid"], signal.SIGKILL)


def _running(pid):
    status = subprocess.run(
        ["/bin/ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True, check=False,
    ).stdout.strip()
    return bool(status) and not status.startswith("Z")


@pytest.mark.parametrize("action,reason,parent_exit", [
    (action, reason, "no")
    for action in ("start", "stop", "detect")
    for reason in ("SIGTERM", "SIGINT", "timeout")
] + [
    ("start", "group-SIGTERM", "no"),
    ("start", "spawn-SIGTERM", "no"),
    ("start", "timeout", "pipes"),
    ("start", "success", "closed"),
])
def test_compose_tree_cleanup(compose_tree, action, reason, parent_exit):
    driver = textwrap.dedent('''\
        import importlib.util, os, signal, subprocess, sys, time
        from pathlib import Path

        spec = importlib.util.spec_from_file_location("bridge", sys.argv[1])
        bridge = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(bridge)
        action, reason = sys.argv[2:]
        if reason == "timeout":
            original = bridge._run_compose_process
            def bounded(*args, **kwargs):
                kwargs["timeout"] = 1
                return original(*args, **kwargs)
            bridge._run_compose_process = bounded
        if reason == "spawn-SIGTERM":
            original_popen = subprocess.Popen
            def interrupted_spawn(*args, **kwargs):
                process = original_popen(*args, **kwargs)
                while not Path("child.json").exists():
                    time.sleep(0.01)
                os.kill(os.getpid(), signal.SIGTERM)
                return process
            subprocess.Popen = interrupted_spawn
        handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
        try:
            if action == "detect":
                args = ["status"]
            else:
                args = ["--compose-command", "docker", action]
            raise SystemExit(bridge.main(args))
        finally:
            assert all(signal.getsignal(sig) == handler for sig, handler in handlers.items())
    ''')
    env = {
        "PATH": str(compose_tree), "ARTEX_DIR": str(compose_tree),
        "FIXTURE_DIR": str(compose_tree), "FIXTURE_EXIT": parent_exit,
    }
    with subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"]) as unrelated:
        process = subprocess.Popen(
            [sys.executable, "-c", driver, str(SCRIPT), action, reason],
            cwd=compose_tree, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True,
        )
        try:
            ready = compose_tree / "child.json"
            deadline = time.monotonic() + 5
            while not ready.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            assert ready.exists(), process.communicate(timeout=1)
            members = [json.loads((compose_tree / f"{name}.json").read_text())
                       for name in ("child", "grandchild")]
            if reason in ("SIGTERM", "SIGINT"):
                process.send_signal(getattr(signal, reason))
            elif reason == "group-SIGTERM":
                os.killpg(process.pid, signal.SIGTERM)
            stdout, stderr = process.communicate(timeout=5)
            deadline = time.monotonic() + 2
            while (
                any(_running(member["pid"]) for member in members) and time.monotonic() < deadline
            ):
                time.sleep(0.01)
            assert not any(_running(member["pid"]) for member in members)
            if "SIG" in reason:
                expected = signal.SIGINT if reason == "SIGINT" else signal.SIGTERM
                assert process.returncode == 128 + expected, (stdout, stderr)
            else:
                assert process.returncode == (1 if reason == "timeout" else 0), (stdout, stderr)
                result = json.loads(stdout)
                assert result["ok"] is (reason == "success")
                if reason == "timeout":
                    assert "timed out" in result["error"] or "TimeoutExpired" in result["error"]
            assert unrelated.poll() is None
            assert not list(compose_tree.glob("*.completed"))
            assert all(member["session"] == process.pid for member in members)
            assert all(member["group"] == members[0]["pid"] for member in members)
        finally:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.communicate(timeout=5)
            unrelated.kill()
