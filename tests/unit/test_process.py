from __future__ import annotations

import sys
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest

from patchcage.domain import CheckStatus
from patchcage.sandbox import process as process_module
from patchcage.sandbox.process import run_local_command


def test_fractional_timeout_reaches_existing_process_driver_without_rounding_up(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = iter([0.0, 0.0, 0.12, 0.12])
    monkeypatch.setattr(process_module, "time", SimpleNamespace(monotonic=lambda: next(clock)))
    process = Mock(returncode=0)
    monkeypatch.setattr(process_module.subprocess, "Popen", Mock(return_value=process))
    killpg = Mock()
    monkeypatch.setattr(process_module.os, "killpg", killpg)
    selector = Mock()
    selector.get_map.side_effect = [{1: None}, {}]
    selector.select.return_value = []
    manager = MagicMock()
    manager.__enter__.return_value = selector
    monkeypatch.setattr(process_module.selectors, "DefaultSelector", lambda: manager)

    result = run_local_command(["fixture-no-process"], name="unit", timeout_seconds=0.125)

    assert result.status is CheckStatus.PASSED
    assert selector.select.call_args.kwargs["timeout"] == pytest.approx(0.125)
    assert process.wait.call_args_list[0].kwargs["timeout"] == pytest.approx(0.005)
    killpg.assert_called_once()


def test_output_flood_is_stopped_without_buffering_it_all() -> None:
    result = run_local_command(
        [sys.executable, "-c", "import os\nwhile True: os.write(1, b'x' * 8192)"],
        name="unit",
        timeout_seconds=5,
    )
    assert result.status is CheckStatus.ERROR
    assert "output bytes" in result.summary
    assert result.duration_ms < 5000


def test_descendant_holding_stdout_does_not_escape_deadline() -> None:
    result = run_local_command(
        [
            sys.executable,
            "-c",
            "import subprocess,sys; "
            "subprocess.Popen([sys.executable,'-c','import time; time.sleep(20)'])",
        ],
        name="unit",
        timeout_seconds=1,
    )
    assert result.status is CheckStatus.ERROR
    assert result.duration_ms < 3000


def test_normal_output_preserves_exit_and_summary() -> None:
    result = run_local_command(
        [sys.executable, "-c", "print('passed'); raise SystemExit(1)"],
        name="unit",
        timeout_seconds=5,
    )
    assert result.status is CheckStatus.FAILED
    assert result.exit_code == 1
    assert result.summary == "passed"
