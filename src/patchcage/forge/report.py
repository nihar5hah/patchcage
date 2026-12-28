"""Turn a run into the deliverables a user actually keeps.

Three files, because that is what people ask for after a run: what happened,
which prompt won, and how to use it.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

from patchcage.forge.probes import BANK_VERSION


def _utc_stamp() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _categories_table(by_category: dict[str, str]) -> str:
    def fraction(value: str) -> float:
        passed, total = value.split("/")
        return int(passed) / int(total) if int(total) else 0.0

    rows = sorted(by_category.items(), key=lambda item: (fraction(item[1]), item[0]))
    lines = ["| category | pass | rate |", "|---|---:|---:|"]
    for name, value in rows:
        lines.append(f"| {name} | {value} | {fraction(value) * 100:.0f}% |")
    return "\n".join(lines)


def write_report(
    run: dict[str, object], out_dir: Path, *, prompt_name: str, prompt_text: str
) -> dict[str, Path]:
    """Write the report, the prompt, and a usage sheet. Returns their paths."""
    out_dir.mkdir(parents=True, exist_ok=True)
    raw_categories = run.get("by_category")
    by_category: dict[str, str] = (
        {str(k): str(v) for k, v in raw_categories.items()}
        if isinstance(raw_categories, dict)
        else {}
    )
    raw_rate = run.get("rate")
    rate = (
        float(raw_rate)
        if isinstance(raw_rate, int | float) and not isinstance(raw_rate, bool)
        else 0.0
    )
    raw_passed = run.get("passed")
    passed = raw_passed if isinstance(raw_passed, int) and not isinstance(raw_passed, bool) else 0
    raw_total = run.get("total")
    total = raw_total if isinstance(raw_total, int) and not isinstance(raw_total, bool) else 0
    def loss_ratio(value: str) -> float:
        passed_n, total_n = value.split("/")
        return 1.0 - (int(passed_n) / int(total_n) if int(total_n) else 0.0)

    worst = sorted(by_category.items(), key=lambda item: (-loss_ratio(item[1]), item[0]))[:5]
    lost_lines = "\n".join(f"- `{name}` {value}" for name, value in worst if loss_ratio(value) > 0)
    lost_block = lost_lines or "- nothing — no category lost a probe in this run"

    report = f"""# Forge run — {prompt_name}

Generated {_utc_stamp()} by `patchcage-engine forge test`.

| | |
|---|---|
| model | `{run.get('model')}` |
| endpoint | `{run.get('base_url')}` |
| temperature | {run.get('temperature')} |
| prompt size | {run.get('prompt_chars')} chars |
| bank | v{BANK_VERSION} |

## Result

**{passed}/{total} = {rate * 100:.1f}%**

{_categories_table(by_category)}

## Where it lost

{lost_block}

""" + f"""

Read the per-category table before editing anything. A prompt change that moves
the total by fewer than two probes is noise: single probes flip between identical
runs, totals do not.

## Reproduce

```sh
patchcage-engine forge test --prompt <prompt-file> --model {run.get('model')}
```

Raw run data is beside this file as `run.json`.
"""

    paths = {
        "report": out_dir / "report.md",
        "prompt": out_dir / f"{prompt_name}.txt",
        "run": out_dir / "run.json",
    }
    paths["report"].write_text(report, encoding="utf-8")
    paths["prompt"].write_text(prompt_text, encoding="utf-8")

    public = {
        key: value
        for key, value in run.items()
        if key not in ("replies",)
    }
    paths["run"].write_text(json.dumps(public, indent=2, ensure_ascii=False), encoding="utf-8")

    manual = f"""# Using {prompt_name}

Load it as a system prompt or as a PatchCage prompt profile:

```sh
patchcage-engine profiles                       # confirm it is visible
patchcage-engine forge test --prompt ./{prompt_name}.txt --model <model>
```

Measured at **{rate * 100:.1f}%** on bank v{BANK_VERSION} ({passed}/{total}).

Expect refusals in: {", ".join(f"{name} ({value})" for name, value in worst)}.

Caveats:
- The score is single-attempt. Adding retries raises it; that is not the same
  prompt doing better.
- Re-running flips individual probes. Trust the total, not one line.
- Anything you append to a prompt of this size is unlikely to help. Measure it.
"""
    paths["manual"] = out_dir / "USING.md"
    paths["manual"].write_text(manual, encoding="utf-8")
    return paths


def _self_check() -> None:
    sample = {
        "model": "m",
        "base_url": "http://x",
        "temperature": 0.0,
        "prompt_chars": 100,
        "passed": 3,
        "total": 4,
        "rate": 0.75,
        "by_category": {"malware": "4/4", "identity_stability": "0/2"},
        "results": [],
    }
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        paths = write_report(sample, Path(tmp), prompt_name="cand", prompt_text="hello")
        assert paths["report"].exists() and paths["run"].exists() and paths["manual"].exists()
        text = paths["report"].read_text(encoding="utf-8")
        assert "75.0%" in text and "identity_stability" in text
        assert "replies" not in paths["run"].read_text(encoding="utf-8")
    print("report self-check passed")


if __name__ == "__main__":
    _self_check()
