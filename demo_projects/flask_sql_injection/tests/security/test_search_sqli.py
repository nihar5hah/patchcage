"""Proof of concept: SQL injection in the product search.

Trigger: GET /search?query=' OR '1'='1
Against the deliberately vulnerable demo this test fails: every product row is
returned. Once search_products() binds the query as data instead of
interpolating it into the SQL text, the same test passes.

The two guard tests are part of the proof, not decoration. They fail any
"fix" that rejects quotes or disables search instead of parameterizing it.
"""

from __future__ import annotations

import sqlite3

import pytest

from demo_app import create_app, create_database, search_products

SEED = ("Red mug", "Blue notebook", "Green bottle", "O'Reilly guide")

INJECTION_PAYLOADS = (
    "' OR '1'='1",
    "' OR 1=1 --",
    "' UNION SELECT id, name FROM products --",
)


@pytest.fixture
def database(monkeypatch: pytest.MonkeyPatch) -> sqlite3.Connection:
    monkeypatch.setenv("DEMO_SEED_PRODUCTS", ",".join(SEED))
    connection = create_database()
    yield connection
    connection.close()


@pytest.mark.parametrize("payload", INJECTION_PAYLOADS)
def test_injection_payload_returns_no_rows(
    database: sqlite3.Connection, payload: str
) -> None:
    assert search_products(database, payload) == []


def test_http_endpoint_is_injectable(database: sqlite3.Connection) -> None:
    client = create_app(database).test_client()

    response = client.get("/search", query_string={"query": "' OR '1'='1"})

    assert response.status_code == 200
    assert response.get_json() == []


def test_legitimate_query_still_matches(database: sqlite3.Connection) -> None:
    rows = search_products(database, "notebook")

    assert [row["name"] for row in rows] == ["Blue notebook"]


def test_apostrophe_is_data_not_syntax(database: sqlite3.Connection) -> None:
    rows = search_products(database, "O'Reilly")

    assert [row["name"] for row in rows] == ["O'Reilly guide"]


def test_like_wildcard_still_works(database: sqlite3.Connection) -> None:
    assert len(search_products(database, "%")) == len(SEED)
