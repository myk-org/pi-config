"""Tests for reviews store-session: Qodo pr-review-session findings to DB.

The session JSON is the loop's authoritative record — it must never be
deleted by the store, and re-running must not duplicate rows.
"""

import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from myk_pi_tools.reviews import store_session


def _finding(
    finding_id: str,
    title: str,
    description: str,
    git_sha: str,
    created_at: str,
    action_level: str = "action_required",
    attribution_status: str = "implemented",
) -> dict[str, Any]:
    """A session finding with the real pr-review-session JSON shape."""
    return {
        "id": finding_id,
        "title": title,
        "description": description,
        "category": "Correctness",
        "action_level": action_level,
        "attribution_status": attribution_status,
        "review_source": "pr-agent",
        "git_sha": git_sha,
        "finding_source": "pr_agent",
        "review_run_id": "run-1",
        "comment_id": 4282020651,
        "inline_comment_id": 4282020652,
        "created_at": created_at,
    }


def _session_json(
    findings: list[dict[str, Any]], pr_url: str = "https://github.com/myk-org/pi-config/pull/939"
) -> dict[str, Any]:
    return {
        "pr_url": pr_url,
        "git_provider": "github",
        "review_session": {"id": "session-1"},
        "finding_count": len(findings),
        "findings": findings,
    }


def _write_session(tmp_path: Path, data: dict[str, Any]) -> Path:
    json_path = tmp_path / "session-findings.json"
    json_path.write_text(json.dumps(data), encoding="utf-8")
    return json_path


def _db_path(tmp_path: Path) -> Path:
    return tmp_path / ".pi" / "data" / "reviews.db"


@pytest.fixture()
def project_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(store_session, "get_project_root", lambda: tmp_path)
    return tmp_path


def test_stores_findings_grouped_by_commit_sha(project_root: Path) -> None:
    """Findings map onto comment columns with translated vocabulary; distinct
    git_shas produce one reviews row each with the earliest created_at."""
    findings = [
        _finding("uuid-1", "Finding one", "Desc one", "sha-aaa", "2026-02-01T10:00:00+00:00"),
        _finding(
            "uuid-2",
            "Finding two",
            "Desc two",
            "sha-aaa",
            "2026-02-01T09:00:00+00:00",
            action_level="informational",
            attribution_status="dismissed",
        ),
        _finding("uuid-3", "Finding three", "Desc three", "sha-bbb", "2026-02-02T12:00:00+00:00"),
    ]
    json_path = _write_session(project_root, _session_json(findings))

    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        reviews = conn.execute("SELECT commit_sha, created_at FROM reviews ORDER BY created_at").fetchall()
        assert [r[0] for r in reviews] == ["sha-aaa", "sha-bbb"], "one reviews row per distinct commit"
        # created_at = earliest finding created_at within the group
        assert reviews[0][1] == "2026-02-01T09:00:00+00:00"

        comments = conn.execute(
            """
            SELECT c.comment_id, c.node_id, c.author, c.body, c.title, c.status, c.priority,
                   c.posted_at, c.type, c.quality_label, c.path, c.line
            FROM comments c JOIN reviews r ON c.review_id = r.id
            ORDER BY c.id
            """
        ).fetchall()
        assert len(comments) == 3, "one comment row per finding"
        first = comments[0]
        assert first[0] == 4282020651, "comment_id is the GitHub comment id"
        assert first[1] == "uuid-1", "node_id is the session finding UUID"
        assert first[2] == "qodo"
        assert first[3] == "Finding one\n\nDesc one", "body is title + description"
        assert first[4] == "Finding one"
        assert first[5] == "addressed", "implemented maps to the resolved vocabulary"
        assert first[6] == "HIGH", "action_required maps to HIGH priority"
        assert first[7] == "2026-02-01T10:00:00+00:00"
        assert first[8] == "session_finding"
        assert first[9] == "Correctness", "quality_label from category"
        assert first[10] is None and first[11] is None
        dismissed = comments[1]
        assert dismissed[5] == "skipped", "dismissed maps to the resolved vocabulary"
        assert dismissed[6] == "LOW", "informational maps to LOW priority"
    finally:
        conn.close()

    assert json_path.exists(), "the session JSON is the loop's record — never deleted"


def test_rerun_is_idempotent_no_duplicate_rows(project_root: Path) -> None:
    """Running store-session twice — including a JSON repeating an id — stores each finding once."""
    duplicate = _finding("uuid-dup", "Duplicate id", "Desc", "sha-aaa", "2026-02-01T10:00:00+00:00")
    findings = [
        _finding("uuid-1", "Finding one", "Desc one", "sha-aaa", "2026-02-01T10:00:00+00:00"),
        duplicate,
        dict(duplicate),
        _finding("uuid-3", "Finding three", "Desc three", "sha-bbb", "2026-02-02T12:00:00+00:00"),
    ]
    json_path = _write_session(project_root, _session_json(findings))

    store_session.run(str(json_path))
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        review_count = conn.execute("SELECT COUNT(*) FROM reviews").fetchone()[0]
        comment_count = conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0]
        dup_count = conn.execute("SELECT COUNT(*) FROM comments WHERE node_id = 'uuid-dup'").fetchone()[0]
    finally:
        conn.close()
    assert review_count == 2, "commit groups already stored are skipped"
    assert comment_count == 3
    assert dup_count == 1, "repeated id stored exactly once"


def test_later_rounds_store_only_new_groups_and_reuse_review_rows(project_root: Path) -> None:
    """A later round on a new commit stores only the new group; a later import
    adding a finding for an imported commit reuses its session review row."""
    json_path = _write_session(
        project_root,
        _session_json([_finding("uuid-1", "Finding one", "Desc one", "sha-aaa", "2026-02-01T10:00:00+00:00")]),
    )
    store_session.run(str(json_path))

    round2 = _session_json([_finding("uuid-4", "Finding four", "Desc four", "sha-ccc", "2026-02-03T10:00:00+00:00")])
    json_path.write_text(json.dumps(round2), encoding="utf-8")
    store_session.run(str(json_path))

    later = _session_json([
        _finding("uuid-1", "Finding one", "Desc one", "sha-aaa", "2026-02-01T10:00:00+00:00"),
        _finding("uuid-2", "Finding two", "Desc two", "sha-aaa", "2026-02-01T11:00:00+00:00"),
    ])
    json_path.write_text(json.dumps(later), encoding="utf-8")
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        shas = {row[0] for row in conn.execute("SELECT commit_sha FROM reviews").fetchall()}
        assert shas == {"sha-aaa", "sha-ccc"}
        assert conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0] == 3
        aaa_reviews = conn.execute("SELECT COUNT(*) FROM reviews WHERE commit_sha = 'sha-aaa'").fetchone()[0]
    finally:
        conn.close()
    assert aaa_reviews == 1, "one row per round, not per import"


def test_session_findings_stored_alongside_ordinary_rows(project_root: Path) -> None:
    """A review row from the ordinary store path must not hide session findings."""
    db = _db_path(project_root)
    db.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db))
    try:
        from myk_pi_tools.reviews.store import create_tables

        create_tables(conn)
        conn.execute(
            "INSERT INTO reviews (owner, repo, pr_number, commit_sha, created_at) VALUES (?, ?, ?, ?, ?)",
            ("myk-org", "pi-config", 939, "sha-aaa", "2026-02-01T08:00:00+00:00"),
        )
        ordinary_review_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            """INSERT INTO comments
               (review_id, source, comment_id, author, body, status, type)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (ordinary_review_id, "qodo", 111, "qodo", "ordinary comment", "pending", "issue_comment"),
        )
        conn.commit()
    finally:
        conn.close()

    findings = [_finding("uuid-1", "Finding one", "Desc one", "sha-aaa", "2026-02-01T10:00:00+00:00")]
    json_path = _write_session(project_root, _session_json(findings))
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(db))
    try:
        assert conn.execute("SELECT COUNT(*) FROM reviews").fetchone()[0] == 2, "session row appended, not skipped"
        rows = conn.execute("SELECT type, node_id FROM comments ORDER BY id").fetchall()
        assert [r[0] for r in rows] == ["issue_comment", "session_finding"]
        assert rows[1][1] == "uuid-1"
    finally:
        conn.close()


def test_later_poll_refreshes_stored_finding_status(project_root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A finding stored as pending reflects its later attribution (Qodo 7be4f7fc),
    and the refresh makes no gh api call (Qodo db081d9b)."""
    calls = {"count": 0}

    def recorder(_owner: str, _repo: str, _iid: object) -> tuple[None, None]:
        calls["count"] += 1
        return (None, None)

    monkeypatch.setattr(store_session, "_inline_location", recorder)

    finding = _finding(
        "uuid-1",
        "Finding one",
        "Desc one",
        "sha-aaa",
        "2026-02-01T10:00:00+00:00",
        attribution_status="pending",
    )
    json_path = _write_session(project_root, _session_json([finding]))
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        assert conn.execute("SELECT status FROM comments").fetchone()[0] == "pending"
    finally:
        conn.close()

    finding["attribution_status"] = "implemented"
    json_path.write_text(json.dumps(_session_json([finding])), encoding="utf-8")
    before_refresh = calls["count"]
    store_session.run(str(json_path))  # must make zero additional inline lookups

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        assert conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0] == 1, "no duplicate row"
        assert conn.execute("SELECT status FROM comments").fetchone()[0] == "addressed"
    finally:
        conn.close()
    assert calls["count"] == before_refresh, "refresh loop queried inline locations"


def test_finding_without_id_is_skipped_not_duplicated(project_root: Path) -> None:
    """A finding without an id is untrackable — skipped, never duplicated (Qodo a16004a7)."""
    finding = _finding("uuid-1", "Finding one", "Desc one", "sha-aaa", "2026-02-01T10:00:00+00:00")
    no_id = dict(finding)
    no_id.pop("id")
    json_path = _write_session(project_root, _session_json([no_id]))
    store_session.run(str(json_path))
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        assert conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0] == 0, "untrackable finding never stored"
        assert conn.execute("SELECT COUNT(*) FROM reviews").fetchone()[0] == 0
    finally:
        conn.close()


def test_refresh_scopes_update_to_the_session_pr(project_root: Path) -> None:
    """The refresh UPDATE only touches this PR's rows (Qodo 9edaa0f3).

    Another PR's stored session finding sharing the node_id must not be
    altered by this session's re-import.
    """
    shared_id = "uuid-shared"
    this_pr = _session_json(
        [
            _finding(
                shared_id,
                "Shared id finding",
                "Desc",
                "sha-one",
                "2026-02-01T10:00:00+00:00",
                attribution_status="pending",
            )
        ],
        pr_url="https://github.com/myk-org/pi-config/pull/943",
    )
    json_path = _write_session(project_root, this_pr)
    store_session.run(str(json_path))

    other_pr = _session_json(
        [
            _finding(
                shared_id,
                "Shared id finding",
                "Desc",
                "sha-one",
                "2026-02-01T10:00:00+00:00",
                attribution_status="pending",
            )
        ],
        pr_url="https://github.com/myk-org/pi-config/pull/870",
    )
    other_path = _write_session(project_root, other_pr)
    store_session.run(str(other_path))

    # This session's re-import marks the finding implemented — only PR 943's row moves.
    resolved = _session_json(
        [
            _finding(
                shared_id,
                "Shared id finding",
                "Desc",
                "sha-one",
                "2026-02-01T10:00:00+00:00",
                attribution_status="implemented",
            )
        ],
        pr_url="https://github.com/myk-org/pi-config/pull/943",
    )
    json_path = _write_session(project_root, resolved)
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        rows = dict(
            conn.execute(
                """
                SELECT r.pr_number, c.status FROM comments c
                JOIN reviews r ON c.review_id = r.id
                WHERE c.node_id = ?
                """,
                (shared_id,),
            ).fetchall()
        )
        assert rows == {943: "addressed", 870: "pending"}, "only this PR's row refreshed"
    finally:
        conn.close()
