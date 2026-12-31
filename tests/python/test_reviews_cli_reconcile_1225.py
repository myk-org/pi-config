"""Regression tests for issue #1225.

When a human replies inside a Qodo inline review thread on GitHub and/or resolves
the conversation, `reviews fetch` must preserve the GitHub thread's `replies[]`,
`is_resolved`, and `resolved_by` on the reconciled Qodo CLI finding — both when
the CLI finding carries a `thread_id` and when `thread_id` is null (falling back
to `comment_id` or normalized title/path/line matching) — and without breaking
`reviews.db` storage/distillation.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

import pytest

from myk_pi_tools.db.query import ReviewDB
from myk_pi_tools.reviews import fetch as fetch_mod
from myk_pi_tools.reviews import store as store_mod
from myk_pi_tools.reviews.address import is_addressable
from myk_pi_tools.reviews.fetch import _reconcile_cli_threads_with_github

HEAD_SHA = "a" * 40


def _cli_finding(**over: Any) -> dict[str, Any]:
    finding: dict[str, Any] = {
        "thread_id": "PRRT_kwDO1",
        "node_id": None,
        "comment_id": None,
        "author": "qodo-code-review",
        "path": "src/app.py",
        "line": 42,
        "end_line": 44,
        "body": "**Missing null check**\n\nThis can raise.",
        "title": "Missing null check",
        "quality_label": "Correctness",
        "type": "qodo_bug",
        "source": "qodo",
        "priority": "HIGH",
        "reply": None,
        "status": "pending",
        "code_diff": "",
        "evidence": "",
        "evidence_refs": [],
        "agent_prompt": "",
        "qodo_cli": True,
        "attribution_status": "pending",
        "is_resolved": None,
        "finding_uuid": "uuid-1",
    }
    finding.update(over)
    return finding


def _gh_qodo_twin(**over: Any) -> dict[str, Any]:
    twin: dict[str, Any] = {
        "thread_id": "PRRT_kwDO1",
        "node_id": "PRRC_node_1",
        "comment_id": 1001,
        "author": "qodo-code-review[bot]",
        "path": "src/app.py",
        "line": 42,
        "end_line": 44,
        "body": (
            '<img src="https://img.shields.io/badge/High-634FD1" alt="Action required">\n\n'
            "1\\. Missing null check <code>\U0001f41e Bug</code> <code>\u2261 Correctness</code>\n\n"
            "<pre>This can raise when input is None.</pre>"
        ),
        "created_at": "2026-11-20T10:00:00Z",
        "replies": [],
        "is_resolved": False,
        "resolved_by": None,
    }
    twin.update(over)
    return twin


# ---------------------------------------------------------------------------
# 2. Reconciliation with thread_id
# ---------------------------------------------------------------------------


def test_reconcile_open_cli_finding_resolved_on_github() -> None:
    """Open CLI finding whose GitHub thread was resolved: replies/is_resolved/
    resolved_by are inherited and the finding is auto-skipped — with or without
    a `resolved_by` login."""
    reply = {"author": "dev", "body": "Its ok, I approve it", "created_at": "2026-11-20T11:00:00Z"}
    cli = [_cli_finding(thread_id="PRRT_kwDO1")]
    twin = _gh_qodo_twin(thread_id="PRRT_kwDO1", is_resolved=True, resolved_by="dev", replies=[reply])

    _reconcile_cli_threads_with_github(cli, [twin])

    t = cli[0]
    assert t["is_resolved"] is True
    assert t["resolved_by"] == "dev"
    assert t["replies"] == [reply]
    assert t["replies"][0] is not reply  # shallow-copied, no aliasing
    assert t["status"] == "skipped"
    assert t["is_auto_skipped"] is True
    assert t.get("skip_reason") is None
    assert is_addressable(t) is False

    # Without a resolved_by login the twin still yields a clean auto-skip.
    cli = [_cli_finding(thread_id="PRRT_kwDO1")]
    twin = _gh_qodo_twin(thread_id="PRRT_kwDO1", is_resolved=True, resolved_by=None, replies=[])

    _reconcile_cli_threads_with_github(cli, [twin])

    t = cli[0]
    assert t["is_resolved"] is True
    assert t["resolved_by"] is None
    assert t["replies"] == []
    assert t["status"] == "skipped"
    assert t["is_auto_skipped"] is True
    assert t.get("skip_reason") is None
    assert is_addressable(t) is False


def test_reconcile_open_cli_finding_unresolved_with_human_reply_stays_pending() -> None:
    """An unresolved thread with human feedback keeps replies and stays pending (not auto-skipped)."""
    reply = {"author": "dev", "body": "Please also guard empty list", "created_at": "2026-11-20T11:00:00Z"}
    cli = [_cli_finding(thread_id="PRRT_kwDO1")]
    twin = _gh_qodo_twin(thread_id="PRRT_kwDO1", is_resolved=False, resolved_by=None, replies=[reply])

    _reconcile_cli_threads_with_github(cli, [twin])

    t = cli[0]
    assert t["is_resolved"] is False
    assert t["resolved_by"] is None
    assert t["replies"] == [reply]
    assert t["status"] == "pending"
    assert not t.get("is_auto_skipped")
    assert not t.get("already_replied")


def test_reconcile_unmatched_explicit_thread_id_does_not_fallback_by_title() -> None:
    """A CLI finding with an explicit but unmatched thread_id must not steal another thread by title."""
    cli = [_cli_finding(thread_id="PRRT_other", title="Missing null check")]
    twin = _gh_qodo_twin(
        thread_id="PRRT_kwDO1",
        is_resolved=True,
        resolved_by="dev",
        replies=[{"author": "dev", "body": "Approved", "created_at": "2026-11-20T11:00:00Z"}],
    )

    _reconcile_cli_threads_with_github(cli, [twin])

    assert cli[0]["thread_id"] == "PRRT_other"
    assert cli[0]["is_resolved"] is None
    assert "replies" not in cli[0]
    assert cli[0]["status"] == "pending"


# ---------------------------------------------------------------------------
# 3. Fallback matching when thread_id is None
# ---------------------------------------------------------------------------


def test_reconcile_null_thread_id_matches_by_title_and_inherits_all_fields() -> None:
    """CLI finding with thread_id=None, path='', line=None matches real Qodo HTML body by title."""
    reply = {"author": "dev", "body": "Its ok, I approve it", "created_at": "2026-11-20T11:00:00Z"}
    cli = [
        _cli_finding(
            thread_id=None,
            path="",
            line=None,
            end_line=None,
            comment_id=None,
            title="Generated reference text is edited directly",
            body="**Generated reference text is edited directly**\n\nDesc.",
        )
    ]
    twin = _gh_qodo_twin(
        thread_id="PRRT_fallback_1",
        node_id="PRRC_fallback_1",
        comment_id=5555,
        path="docs/llms-full.txt",
        line=12,
        end_line=15,
        body=(
            '<img src="https://img.shields.io/badge/High-634FD1?style=flat-square" '
            'height="20px" alt="Action required">\n\n'
            "3\\. Generated reference text is edited directly "
            "<code>\U0001f4d8 Rule violation</code> <code>\u2699 Maintainability</code>\n\n"
            "<pre><b><i>docs/llms-full.txt</i></b> adds documentation content directly.</pre>"
        ),
        is_resolved=True,
        resolved_by="dev",
        replies=[reply],
    )

    _reconcile_cli_threads_with_github(cli, [twin])

    t = cli[0]
    assert t["thread_id"] == "PRRT_fallback_1"
    assert t["node_id"] == "PRRC_fallback_1"
    assert t["comment_id"] == 5555
    assert t["path"] == "docs/llms-full.txt"
    assert t["line"] == 12
    assert t["end_line"] == 15
    assert t["replies"] == [reply]
    assert t["is_resolved"] is True
    assert t["resolved_by"] == "dev"
    assert t["status"] == "skipped"
    assert t["is_auto_skipped"] is True
    assert t.get("skip_reason") is None
    assert is_addressable(t) is False


def test_reconcile_null_thread_id_disambiguates_by_path_and_line() -> None:
    """Duplicate titles on different files/lines disambiguate using path then line."""
    cli_path = [
        _cli_finding(thread_id=None, path="src/b.py", line=None, title="Missing null check"),
    ]
    twins_path = [
        _gh_qodo_twin(thread_id="PRRT_a", path="src/a.py", line=10, is_resolved=False),
        _gh_qodo_twin(thread_id="PRRT_b", path="src/b.py", line=20, is_resolved=True, resolved_by="bob"),
    ]
    _reconcile_cli_threads_with_github(cli_path, twins_path)
    assert cli_path[0]["thread_id"] == "PRRT_b"
    assert cli_path[0]["is_resolved"] is True
    assert cli_path[0]["resolved_by"] == "bob"

    cli_line = [
        _cli_finding(thread_id=None, path="src/a.py", line=99, end_line=99, title="Missing null check"),
    ]
    twins_line = [
        _gh_qodo_twin(thread_id="PRRT_l10", path="src/a.py", line=10, is_resolved=False),
        _gh_qodo_twin(thread_id="PRRT_l99", path="src/a.py", line=99, is_resolved=True, resolved_by="carol"),
    ]
    _reconcile_cli_threads_with_github(cli_line, twins_line)
    assert cli_line[0]["thread_id"] == "PRRT_l99"
    assert cli_line[0]["resolved_by"] == "carol"


def test_reconcile_null_thread_id_rejects_sole_candidate_with_conflicting_line() -> None:
    """A sole same-title, same-path GitHub thread at a different line must not be inherited."""
    reply = {"author": "dev", "body": "Approved at line 10", "created_at": "2026-11-20T12:00:00Z"}
    cli = [
        _cli_finding(
            thread_id=None,
            node_id=None,
            comment_id=None,
            path="src/a.py",
            line=99,
            end_line=101,
            title="Missing null check",
        )
    ]
    twin = _gh_qodo_twin(
        thread_id="PRRT_line10",
        node_id="PRRC_line10",
        comment_id=1010,
        path="src/a.py",
        line=10,
        is_resolved=True,
        resolved_by="dev",
        replies=[reply],
    )

    _reconcile_cli_threads_with_github(cli, [twin])

    t = cli[0]
    assert t["thread_id"] is None
    assert t["node_id"] is None
    assert t["comment_id"] is None
    assert "replies" not in t
    assert t["is_resolved"] is None
    assert "resolved_by" not in t
    assert t["status"] == "pending"
    assert not t.get("is_auto_skipped")


def test_reconcile_null_thread_id_skips_ambiguous_twins() -> None:
    """Ambiguous fallback with two identical-title twins and no path/line must not guess."""
    cli = [_cli_finding(thread_id=None, comment_id=None, path="", line=None, title="Missing null check")]
    twins = [
        _gh_qodo_twin(thread_id="PRRT_1", path="src/a.py", line=10, is_resolved=True, resolved_by="alice"),
        _gh_qodo_twin(thread_id="PRRT_2", path="src/b.py", line=20, is_resolved=False),
    ]

    _reconcile_cli_threads_with_github(cli, twins)

    assert cli[0]["thread_id"] is None
    assert cli[0]["is_resolved"] is None
    assert cli[0]["status"] == "pending"


def test_reconcile_two_pass_exact_id_claims_twin_before_fallback() -> None:
    """Pass 1 exact thread_id match claims its twin so pass 2 matches the remaining twin."""
    cli = [
        _cli_finding(thread_id=None, comment_id=None, path="", line=None, title="Missing null check"),
        _cli_finding(thread_id="PRRT_1", path="src/a.py", line=10, title="Missing null check"),
    ]
    twins = [
        _gh_qodo_twin(thread_id="PRRT_1", path="src/a.py", line=10, is_resolved=False),
        _gh_qodo_twin(
            thread_id="PRRT_2",
            path="src/b.py",
            line=20,
            is_resolved=True,
            resolved_by="dev",
            replies=[{"author": "dev", "body": "Approved", "created_at": "2026-11-20T12:00:00Z"}],
        ),
    ]

    _reconcile_cli_threads_with_github(cli, twins)

    assert cli[1]["thread_id"] == "PRRT_1"
    assert cli[1]["is_resolved"] is False
    assert cli[0]["thread_id"] == "PRRT_2"
    assert cli[0]["is_resolved"] is True
    assert cli[0]["resolved_by"] == "dev"


# 4. End-to-end fetch.run() + reviews.db compatibility
# ---------------------------------------------------------------------------


def test_dismissed_queries_exclude_legacy_github_resolved_rows_on_later_pr(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Already-persisted 'Resolved on GitHub...' rows must not suppress comments on later PRs."""
    db_path = tmp_path / ".pi" / "data" / "reviews.db"
    store_mod.ensure_database_directory(db_path)
    conn = sqlite3.connect(str(db_path))
    try:
        store_mod.create_tables(conn)
        review_id = store_mod.insert_review(conn, "org", "repo", 42, HEAD_SHA)
        # Legacy persisted rows from GitHub resolution (with and without login, and via reply)
        legacy_rows = [
            ("PRRT_legacy_by", 10, "Resolved on GitHub by dev", None),
            ("PRRT_legacy_generic", 11, "Resolved on GitHub", "Resolved on GitHub"),
            ("PRRT_legacy_reply_only", 12, None, "Resolved on GitHub by alice"),
        ]
        for thread_id, line, skip_reason, reply in legacy_rows:
            store_mod.insert_comment(
                conn,
                review_id,
                "qodo",
                {
                    "thread_id": thread_id,
                    "author": "qodo-code-review",
                    "path": "src/app.py",
                    "line": line,
                    "body": "**Missing null check**\n\nCan raise on None.",
                    "status": "skipped",
                    "skip_reason": skip_reason,
                    "reply": reply,
                    "type": "qodo_bug",
                },
            )
        # Real reusable dismissal on another file — must remain visible
        store_mod.insert_comment(
            conn,
            review_id,
            "human",
            {
                "thread_id": "PRRT_real_dismiss",
                "author": "reviewer",
                "path": "src/keep.py",
                "line": 5,
                "body": "Use dataclass here instead of dict",
                "status": "skipped",
                "skip_reason": "Intentional dict for JSON wire shape",
                "reply": "Intentional dict for JSON wire shape",
            },
        )
        conn.commit()
    finally:
        conn.close()

    db = ReviewDB(db_path=db_path)
    dismissed = db.get_dismissed_comments("org", "repo")
    assert [d["path"] for d in dismissed] == ["src/keep.py"]
    assert dismissed[0]["skip_reason"] == "Intentional dict for JSON wire shape"
    assert db.find_similar_comment("org", "repo", "src/app.py", "**Missing null check**\n\nCan raise on None.") is None
    assert db.get_duplicate_patterns(min_occurrences=2) == []

    monkeypatch.setattr(fetch_mod, "ReviewDB", lambda db_path=None: db)  # noqa: ARG005
    later = fetch_mod.process_and_categorize(
        [
            {
                "thread_id": "PRRT_later_pr",
                "node_id": "PRRC_later_pr",
                "comment_id": 9100,
                "author": "reviewer",
                "path": "src/app.py",
                "line": 20,
                "body": "**Missing null check**\n\nCan raise on None.",
                "created_at": "2026-11-23T10:00:00Z",
                "replies": [],
                "is_resolved": False,
            },
            {
                "thread_id": "PRRT_later_keep",
                "node_id": "PRRC_later_keep",
                "comment_id": 9101,
                "author": "reviewer",
                "path": "src/keep.py",
                "line": 5,
                "body": "Use dataclass here instead of dict",
                "created_at": "2026-11-23T10:00:00Z",
                "replies": [],
                "is_resolved": False,
            },
        ],
        "org",
        "repo",
        pr_number=100,
    )
    assert later["human"][0]["status"] == "pending"
    assert not later["human"][0].get("is_auto_skipped")
    assert later["human"][1]["status"] == "skipped"
    assert later["human"][1]["is_auto_skipped"] is True
    assert later["human"][1]["skip_reason"] == "Intentional dict for JSON wire shape"
