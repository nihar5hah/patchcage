"""Local proof of concept for the SQL injection in the demo product search.

The demo application interpolates the search term into a SQL statement:

    SELECT id, name FROM products WHERE name LIKE '%<query>%'

A payload such as "' OR 1=1 --" closes the string literal, adds a tautology,
and comments out the trailing quote. The demo build returns every product for
that query; the reference patch (tests/fixtures/sql_injection_fix.patch)
parameterizes the statement and returns no rows.

Both builds are exercised here: the vulnerable one proves the PoC actually
detects the bug, the patched one is the regression test that fails before the
fix and passes after it. No network access and no outbound traffic: the app is
driven through Flask's in-process test client.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = PROJECT_ROOT / "demo_projects" / "flask_sql_injection"
FIX_PATCH = PROJECT_ROOT / "tests" / "fixtures" / "sql_injection_fix.patch"

PRODUCTS = ["Red mug", "Blue notebook", "Green bottle", "O'Reilly SQL"]
INJECTION = "' OR 1=1 --"

# Runs inside an isolated interpreter with only the copy's src directory on the
# import path, so the probe sees exactly the code under test.
PROBE = """
import json
import sys

sys.path.insert(0, sys.argv[1])

from demo_app import create_app, create_database

client = create_app(create_database()).test_client()
response = client.get("/search", query_string={"query": sys.argv[2]})
print(json.dumps({"status": response.status_code, "rows": response.get_json()}))
"""


def copy_template(destination: Path) -> Path:
    shutil.copytree(TEMPLATE, destination)
    return destination


def apply_reference_patch(repository: Path) -> None:
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repository, check=True)
    subprocess.run(["git", "apply", str(FIX_PATCH)], cwd=repository, check=True)


def search(repository: Path, query: str) -> list[str]:
    completed = subprocess.run(
        [sys.executable, "-I", "-c", PROBE, str(repository / "src"), query],
        cwd=repository,
        check=True,
        capture_output=True,
        text=True,
        env={
            "PATH": os.environ.get("PATH", ""),
            "DEMO_SEED_PRODUCTS": ",".join(PRODUCTS),
        },
    )
    response = json.loads(completed.stdout)
    assert response["status"] == 200, response
    return [row["name"] for row in response["rows"]]


@pytest.fixture(scope="module")
def vulnerable_build(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return copy_template(tmp_path_factory.mktemp("sqli-poc") / "vulnerable")


@pytest.fixture(scope="module")
def patched_build(tmp_path_factory: pytest.TempPathFactory) -> Path:
    repository = copy_template(tmp_path_factory.mktemp("sqli-poc") / "patched")
    apply_reference_patch(repository)
    return repository


def test_injection_returns_every_product_on_vulnerable_build(vulnerable_build: Path) -> None:
    rows = search(vulnerable_build, INJECTION)

    assert sorted(rows) == sorted(PRODUCTS)


def test_injection_returns_no_rows_after_reference_patch(patched_build: Path) -> None:
    assert search(patched_build, INJECTION) == []


def test_reference_patch_keeps_legitimate_search(patched_build: Path) -> None:
    assert search(patched_build, "notebook") == ["Blue notebook"]
    assert search(patched_build, "O'Reilly") == ["O'Reilly SQL"]
    assert search(patched_build, "absent") == []
    assert sorted(search(patched_build, "%")) == sorted(PRODUCTS)
