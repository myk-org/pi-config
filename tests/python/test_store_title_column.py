"""Tests for the comments.title column: migration, backfill, persistence.

The title is a derived, re-backfillable column — the raw body is never
modified (it stays the audit record of what the reviewer said).
"""

import json
import sqlite3
from pathlib import Path

import pytest

from myk_pi_tools.reviews.store import SCHEMA

# Legacy schema (pre-title) — mirrors every DB created before the migration.
LEGACY_SCHEMA = SCHEMA.replace(",\n    title TEXT DEFAULT NULL\n);", "\n);")

QODO_BODY = (
    '<img src="https://img.shields.io/badge/High-634FD1" alt="Action required">\n\n'
    "1\\. Formatted tool permissions bypass pinned-rule protection <code>\U0001f41e Bug</code>\n\n"
    "<pre>ONLY_PERMIT_RE requires the first character...</pre>"
)


def test_store_reviews_persists_titles_and_backfills_legacy_rows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from myk_pi_tools.reviews import store

    # legacy DB at the project root the store resolves
    db_path = tmp_path / ".pi" / "data" / "reviews.db"
    db_path.parent.mkdir(parents=True)
    conn = sqlite3.connect(str(db_path))
    conn.executescript(LEGACY_SCHEMA)
    # Raw SQL — the legacy table has no title column
    conn.execute(
        "INSERT INTO reviews (pr_number, owner, repo, commit_sha, created_at) "
        "VALUES (41, 'myk-org', 'demo', 'sha-old', '2026-01-01')"
    )
    conn.execute(
        "INSERT INTO comments (review_id, source, path, line, body, status) "
        "VALUES (1, 'qodo', 'src/old.py', 1, ?, 'addressed')",
        (QODO_BODY,),
    )
    conn.commit()
    conn.close()

    json_path = tmp_path / "pr-42-reviews.json"
    json_path.write_text(
        json.dumps({
            "metadata": {"owner": "myk-org", "repo": "demo", "pr_number": 42},
            "human": [],
            "qodo": [
                {
                    "path": "src/api.py",
                    "line": 7,
                    "body": "**Unhandled None on the endpoint response**",
                    "status": "addressed",
                    "title": "Unhandled None on the endpoint response",
                }
            ],
            "coderabbit": [],
        })
    )

    monkeypatch.setattr(store, "get_project_root", lambda: tmp_path)
    monkeypatch.setattr(store, "get_current_commit_sha", lambda: "sha-new")
    store.store_reviews(json_path)

    conn = sqlite3.connect(str(db_path))
    try:
        # new row carries its title
        new_row = conn.execute(
            "SELECT c.title FROM comments c JOIN reviews r ON c.review_id = r.id WHERE r.pr_number = 42"
        ).fetchone()
        assert new_row[0] == "Unhandled None on the endpoint response"
        # legacy row was backfilled by the same store run
        legacy_title = conn.execute("SELECT title FROM comments WHERE path = 'src/old.py'").fetchone()[0]
        assert legacy_title == "Formatted tool permissions bypass pinned-rule protection"
    finally:
        conn.close()


STICKY_BODY = (
    "<h3>Code Review by Qodo</h3>\n"
    "<details><summary>  1.  <b>Unhandled None on the endpoint</b> "
    "<code>🐞 Bug</code> <code>≡ Correctness</code></summary>"
    "\n<pre>src/api.py:42</pre>\n<code>src/api.py:42</code>\ndesc\n</details>"
)


def test_fetch_qodo_sticky_findings_filters_eligible_comments() -> None:
    """Only eligible sticky bot comments yield findings — nothing else."""
    from myk_pi_tools.reviews.fetch import fetch_qodo_sticky_findings

    comments = [
        {"id": 4282020651, "user": {"login": "qodo-code-review[bot]"}, "body": STICKY_BODY},
        # a non-sticky bot comment is ignored entirely
        {"id": 2, "user": {"login": "qodo-code-review[bot]"}, "body": "some reply"},
        # a human comment is ignored
        {"id": 3, "user": {"login": "someone"}, "body": "<h3>Code Review by Qodo</h3>"},
        # no user at all is ignored
        {"id": 4, "body": STICKY_BODY},
    ]
    findings = fetch_qodo_sticky_findings("myk-org", "demo", "42", comments=comments)
    assert len(findings) == 1, "only the sticky bot comment yields findings"
    assert findings[0]["comment_id"] == 4282020651


def test_failed_store_after_migration_keeps_the_backfill(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A store that fails after the title migration must not lose the backfill.

    sqlite3 ALTER TABLE autocommits, so gating the one-shot backfill on "the
    column just appeared" loses it when the store's own transaction later
    rolls back. The backfill+marker commit in their own transaction first.
    """
    from myk_pi_tools.db import storage
    from myk_pi_tools.reviews import store

    db_path = tmp_path / ".pi" / "data" / "reviews.db"
    db_path.parent.mkdir(parents=True)
    conn = sqlite3.connect(str(db_path))
    conn.executescript(LEGACY_SCHEMA)
    conn.execute(
        "INSERT INTO reviews (pr_number, owner, repo, commit_sha, created_at) "
        "VALUES (41, 'myk-org', 'demo', 'sha-old', '2026-01-01')"
    )
    conn.execute(
        "INSERT INTO comments (review_id, source, path, line, body, status) "
        "VALUES (1, 'qodo', 'src/api.py', 1, ?, 'addressed')",
        (QODO_BODY,),
    )
    conn.commit()
    conn.close()

    json_path = tmp_path / "pr-42-reviews.json"
    json_path.write_text(
        json.dumps({
            "metadata": {"owner": "myk-org", "repo": "demo", "pr_number": 42},
            "human": [],
            "qodo": [],
            "coderabbit": [],
        })
    )
    monkeypatch.setattr(store, "get_project_root", lambda: tmp_path)
    monkeypatch.setattr(store, "get_current_commit_sha", lambda: "sha-new")

    def _boom(*_args: object, **_kwargs: object) -> int:
        raise sqlite3.OperationalError("simulated store failure")

    monkeypatch.setattr(storage, "insert_review", _boom)
    with pytest.raises(SystemExit):
        store.store_reviews(json_path)

    # the backfill SURVIVED the failed store (own committed transaction)
    conn = sqlite3.connect(str(db_path))
    try:
        title = conn.execute("SELECT title FROM comments WHERE id = 1").fetchone()[0]
        marker = conn.execute("SELECT value FROM schema_meta WHERE key = 'title_backfill_rows'").fetchone()
    finally:
        conn.close()
    assert title == "Formatted tool permissions bypass pinned-rule protection", "backfill persisted"
    assert marker is not None and marker[0] == "1", "marker persisted — later stores never rescan"
