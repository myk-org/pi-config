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


def test_cli_store_session_command_dispatches(project_root: Path) -> None:
    """The reviews store-session CLI wrapper dispatches to the store (Qodo 9e0b43e9)."""
    from click.testing import CliRunner

    from myk_pi_tools.reviews.commands import reviews

    json_path = _write_session(
        project_root,
        _session_json([_finding("uuid-1", "CLI finding", "Desc", "sha-aaa", "2026-02-01T10:00:00+00:00")]),
    )
    result = CliRunner().invoke(reviews, ["store-session", str(json_path)])
    assert result.exit_code == 0, result.output

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        assert conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0] == 1
    finally:
        conn.close()


@pytest.mark.parametrize(
    ("payload", "pr_url"),
    [
        # invalid pr_url / missing pr_url field exit 1 before anything is stored
        ("session", "not-a-github-url"),
        (json.dumps({"findings": []}), None),
        # valid JSON of the wrong shape (Qodo d41e21ed)
        ("[]", None),
        (json.dumps({"pr_url": "https://github.com/o/r/pull/9", "findings": None}), None),
        (json.dumps({"pr_url": "https://github.com/o/r/pull/9", "findings": ["scalar"]}), None),
    ],
)
def test_invalid_session_json_exits_with_code_1(project_root: Path, payload: str, pr_url: str | None) -> None:
    json_path = project_root / "session.json"
    if pr_url is not None:
        json_path.write_text(
            json.dumps(_session_json([], pr_url=pr_url)) if payload == "session" else payload, encoding="utf-8"
        )
    else:
        json_path.write_text(payload, encoding="utf-8")

    with pytest.raises(SystemExit) as exc_info:
        store_session.store_session(json_path)
    assert exc_info.value.code == 1


def test_invalid_pr_url_stores_nothing(project_root: Path) -> None:
    """A malformed pr_url exits 1 before anything is stored."""
    json_path = _write_session(project_root, _session_json([], pr_url="not-a-github-url"))

    with pytest.raises(SystemExit) as exc_info:
        store_session.run(str(json_path))
    assert exc_info.value.code == 1
    assert not _db_path(project_root).exists(), "nothing stored on invalid pr_url"


def test_empty_findings_list_stores_nothing(project_root: Path) -> None:
    """An empty findings list stores no rows, exits 0, keeps the JSON."""
    json_path = _write_session(project_root, _session_json([]))

    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        assert conn.execute("SELECT COUNT(*) FROM reviews").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0] == 0
    finally:
        conn.close()
    assert json_path.exists()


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


def test_status_report_renders_session_findings(
    project_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """reviews status must render stored session findings into the HTML report."""
    findings = [
        _finding("uuid-1", "Rendered finding title", "Desc one", "sha-aaa", "2026-02-01T10:00:00+00:00"),
    ]
    json_path = _write_session(project_root, _session_json(findings))
    store_session.run(str(json_path))

    output_dir = tmp_path / "report"
    output_dir.mkdir()
    import myk_pi_tools.reviews.status as status_mod
    from myk_pi_tools.reviews.status import run as status_run

    monkeypatch.setattr(status_mod, "get_project_root", lambda: project_root)
    monkeypatch.setattr(status_mod, "run_gh", lambda *_a, **_kw: (1, "", "mocked"))
    status_run(pr_number=939, output_dir=str(output_dir))

    html_path = output_dir / "review-status-939.html"
    assert html_path.exists(), "HTML report generated for a session-reviewed PR"
    html = html_path.read_text(encoding="utf-8")
    assert "Rendered finding title" in html, "session finding appears in the report"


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


def test_refresh_updates_priority_when_status_unchanged(project_root: Path) -> None:
    """A later poll that changes only action_level refreshes priority (Qodo 42c7b5c1).

    The refresh guard is (status != ? OR priority != ?) — a status-only guard
    left action_level-only changes stale in the DB.
    """
    first = _session_json([
        _finding(
            "uuid-prio",
            "Priority drift",
            "Desc",
            "sha-prio",
            "2026-02-01T10:00:00+00:00",
            action_level="informational",
            attribution_status="pending",
        )
    ])
    json_path = _write_session(project_root, first)
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        row = conn.execute("SELECT status, priority FROM comments WHERE node_id = 'uuid-prio'").fetchone()
        assert row == ("pending", "LOW")
    finally:
        conn.close()

    # Same status, escalated action_level — priority must follow.
    second = _session_json([
        _finding(
            "uuid-prio",
            "Priority drift",
            "Desc",
            "sha-prio",
            "2026-02-01T10:00:00+00:00",
            action_level="action_required",
            attribution_status="pending",
        )
    ])
    json_path.write_text(json.dumps(second), encoding="utf-8")
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        rows = conn.execute("SELECT status, priority FROM comments WHERE node_id = 'uuid-prio'").fetchall()
        assert rows == [("pending", "HIGH")], "priority refreshed even when status is unchanged"
    finally:
        conn.close()


def test_stores_path_and_line_from_inline_comment(project_root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Path/line are recovered from the inline GitHub comment (Qodo aab6f6a7).

    Session findings carry no file location; the inline comment does. Without
    the lookup every session row stores path=None and never resurfaces in
    write-time review-learning injection (which filters on path IS NOT NULL).
    """
    monkeypatch.setattr(store_session, "_inline_location", lambda _owner, _repo, _iid: ("src/api.py", 42))
    findings = [
        _finding("uuid-inline", "Inline finding", "Desc", "sha-inl", "2026-02-01T10:00:00+00:00"),
    ]
    json_path = _write_session(project_root, _session_json(findings))
    store_session.run(str(json_path))

    conn = sqlite3.connect(str(_db_path(project_root)))
    try:
        row = conn.execute("SELECT path, line FROM comments WHERE node_id = 'uuid-inline'").fetchone()
        assert row == ("src/api.py", 42), "inline comment location stored on the row"
    finally:
        conn.close()


def test_inline_location_degrades_safely(monkeypatch: pytest.MonkeyPatch) -> None:
    """Non-string ids, a missing gh binary, and gh errors degrade to (None, None)
    without shelling out or aborting storage (Qodo 8f3f78c2)."""
    assert store_session._inline_location("myk-org", "pi-config", 4282020651) == (None, None)
    assert store_session._inline_location("myk-org", "pi-config", None) == (None, None)

    import subprocess as sp

    def raise_file_not_found(*_args: object, **_kwargs: object) -> None:
        raise FileNotFoundError("gh: command not found")

    monkeypatch.setattr(sp, "run", raise_file_not_found)
    assert store_session._inline_location("myk-org", "pi-config", "gh1:PRRT_x:12345") == (None, None)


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


def test_inline_lookups_finish_before_the_database_opens(project_root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """gh api lookups run BEFORE the SQLite connection opens (Qodo c47d2f7c).

    The write transaction must never hold the DB lock across network calls —
    a concurrent reviews store/address could hit "database is locked".
    """
    import subprocess as sp

    events: list[str] = []

    def fake_run(cmd: list[str], *_args: object, **_kwargs: object) -> object:
        events.append("gh")
        import types

        if "--paginate" in cmd:
            return types.SimpleNamespace(
                stdout=json.dumps([
                    {"id": 1111111, "path": "src/x.py", "line": 7},
                    {"id": 2222222, "path": "src/x.py", "line": 7},
                ]),
                returncode=0,
            )
        return types.SimpleNamespace(stdout='["src/x.py", 7]', returncode=0)

    real_connect = sqlite3.connect

    def tracked_connect(database: object, *args: object, **kwargs: object) -> object:
        events.append("db_ro" if kwargs.get("uri") and "mode=ro" in str(database) else "db_rw")
        import typing

        return real_connect(
            str(database),
            *typing.cast("tuple[Any, ...]", args),
            **typing.cast("dict[str, Any]", kwargs),
        )

    monkeypatch.setattr(sp, "run", fake_run)
    monkeypatch.setattr(sqlite3, "connect", tracked_connect)
    base = _finding("uuid-lock-1", "Lock probe one", "Desc", "sha-lk", "2026-02-01T10:00:00+00:00")
    second = _finding("uuid-lock-2", "Lock probe two", "Desc", "sha-lk", "2026-02-01T11:00:00+00:00")
    # Real Qodo inline ids are strings (gh1:PRRT_...:<rest-id>) — the lookup
    # only shells out for string ids.
    base["inline_comment_id"] = "gh1:PRRT_kw:1111111"
    second["inline_comment_id"] = "gh1:PRRT_kw:2222222"
    findings = [base, second]
    json_path = _write_session(project_root, _session_json(findings))
    store_session.run(str(json_path))

    assert events.count("gh") == 1, "single batch --paginate call pre-warms both findings"
    # On a fresh DB (file does not exist yet), no read connection is needed:
    # events == ["gh", "db_rw"]. Every gh lookup precedes the write transaction.
    write_db = events.index("db_rw")
    assert all(i < write_db for i, e in enumerate(events) if e == "gh"), (
        "every gh lookup precedes the write transaction's connection"
    )

    # On an already-existing DB, a lock-free RO read pass runs first, then gh
    # for any new finding, then the RW write transaction.
    events.clear()
    third = _finding("uuid-lock-3", "Lock probe three", "Desc", "sha-lk", "2026-02-01T12:00:00+00:00")
    third["inline_comment_id"] = "gh1:PRRT_kw:3333333"
    json_path2 = _write_session(project_root, _session_json([base, second, third]))
    store_session.run(str(json_path2))

    assert events == ["db_ro", "gh", "db_rw"], (
        "existing DB runs lock-free RO read pass, then gh lookup, then RW write transaction"
    )
