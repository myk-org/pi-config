"""Focused unit tests for performance & compact-JSON issues #1174, #1180, and #1184."""

from __future__ import annotations

import sqlite3
import sys
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

from myk_pi_tools.db.query import ReviewDB
from myk_pi_tools.reviews import fetch as reviews_fetch
from myk_pi_tools.reviews.store import create_tables

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _seed_reviews_db(db_path: Path, rows: list[dict[str, Any]]) -> None:
    """Create a reviews SQLite DB and populate reviews/comments rows."""
    conn = sqlite3.connect(str(db_path))
    try:
        create_tables(conn)
        conn.execute(
            "INSERT INTO reviews (id, pr_number, owner, repo, commit_sha, created_at) "
            "VALUES (1, 10, 'org', 'repo', 'sha1', '2026-01-01T00:00:00Z')"
        )
        for idx, row in enumerate(rows, start=1):
            conn.execute(
                """
                INSERT INTO comments (
                    review_id, source, thread_id, node_id, comment_id,
                    author, path, line, body, priority, status,
                    reply, skip_reason, posted_at, resolved_at, type
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    1,
                    row.get("source", "human"),
                    row.get("thread_id", f"PRRT_{idx}"),
                    row.get("node_id", f"node_{idx}"),
                    row.get("comment_id", 100 + idx),
                    row.get("author", "reviewer"),
                    row.get("path", "src/app.py"),
                    row.get("line", idx),
                    row.get("body", "Fix issue"),
                    row.get("priority", "MEDIUM"),
                    row.get("status", "skipped"),
                    row.get("reply"),
                    row.get("skip_reason"),
                    row.get("posted_at"),
                    row.get("resolved_at"),
                    row.get("type"),
                ),
            )
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# #1180: Token similarity, ReviewDB dedup/exclude_qodo, fetch skip
# ---------------------------------------------------------------------------


class TestReviewDB1180:
    """Tests for ReviewDB clustering and dismissed-comment matching."""

    @staticmethod
    def _seed_pattern_db(db_path: Path) -> ReviewDB:
        _seed_reviews_db(
            db_path,
            [
                {
                    "path": "src/a.py",
                    "body": "Add null check before accessing user profile",
                    "status": "skipped",
                    "skip_reason": "Already validated upstream",
                },
                {
                    "path": "src/a.py",
                    "body": "Add null check before accessing user profile field",
                    "status": "not_addressed",
                    "reply": "Already validated upstream",
                },
                {
                    "path": "src/a.py",
                    "body": "Completely unrelated performance note about caching",
                    "status": "skipped",
                    "skip_reason": "Won't fix",
                },
                {
                    "path": "src/b.py",
                    "body": "Add null check before accessing user profile",
                    "status": "addressed",
                    "reply": "Fixed",
                },
            ],
        )
        return ReviewDB(db_path=db_path)

    def test_find_similar_comment_matches_dismissed_body(self, tmp_path: Path) -> None:
        db = self._seed_pattern_db(tmp_path / "reviews.db")

        match = db.find_similar_comment(
            "org", "repo", "src/a.py", "Add null check before accessing user profile", threshold=0.6
        )
        assert match is not None
        assert match["path"] == "src/a.py"
        assert match["reply"] == "Already validated upstream"
        assert match["similarity"] == pytest.approx(1.0)

    def test_find_similar_comment_skips_non_matching_paths_and_bodies(self, tmp_path: Path) -> None:
        db = self._seed_pattern_db(tmp_path / "reviews.db")
        assert (
            db.find_similar_comment("org", "repo", "src/b.py", "Add null check before accessing user profile") is None
        )
        assert db.find_similar_comment("org", "repo", "src/a.py", "Refactor database connection pool") is None


class TestFetchProcessAndCategorize1180:
    """Tests for process_and_categorize dismissed-comment query skipping & matching."""

    def test_pending_coderabbit_auto_skipped_by_dismissed_qodo_comment(self, tmp_path: Path) -> None:
        db_path = tmp_path / "reviews.db"
        _seed_reviews_db(
            db_path,
            [
                {
                    "source": "qodo",
                    "author": "qodo-code-review[bot]",
                    "path": "src/handler.py",
                    "body": "Avoid broad exception catch in request handler",
                    "status": "skipped",
                    "skip_reason": "false positive",
                }
            ],
        )

        threads = [
            {
                "author": "coderabbitai[bot]",
                "path": "src/handler.py",
                "body": "Avoid broad exception catch in request handler function",
                "status": "pending",
            }
        ]

        with patch.object(
            reviews_fetch,
            "ReviewDB",
            lambda db_path=None: ReviewDB(db_path=tmp_path / "reviews.db"),  # noqa: ARG005
        ):
            result = reviews_fetch.process_and_categorize(threads, "org", "repo", pr_number=10)

        assert len(result["coderabbit"]) == 1
        assert result["coderabbit"][0]["is_auto_skipped"] is True
        assert result["coderabbit"][0]["status"] == "skipped"
        assert result["coderabbit"][0]["skip_reason"] == "false positive"


class TestStickyThreadKeyNormalization:
    """Tests for HTML entity normalization in sticky thread keys without bs4."""

    @staticmethod
    def _sticky_pair() -> tuple[dict[str, Any], dict[str, Any]]:
        encoded = {
            "type": "qodo_bug",
            "path": "src/app.py",
            "body": "Validate input &amp; output values\nMore details",
        }
        plain = {
            "type": "qodo_bug",
            "path": "src/app.py",
            "body": "Validate input & output values\nMore details",
        }
        return encoded, plain

    def test_html_entity_sticky_keys_normalize_and_merge_without_bs4(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setitem(sys.modules, "bs4", None)
        encoded, plain = self._sticky_pair()

        key_encoded = reviews_fetch.get_thread_key(encoded)
        key_plain = reviews_fetch.get_thread_key(plain)
        assert key_encoded is not None
        assert key_encoded == key_plain

        assert len(reviews_fetch.merge_threads([encoded], [plain])) == 1
