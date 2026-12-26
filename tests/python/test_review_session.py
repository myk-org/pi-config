"""`pr prepare-review` and `pr publish-review`: what decides whether a comment is posted, repeated or lost."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from myk_pi_tools.pr import review_session as rs
from myk_pi_tools.pr.post_comment import ReviewResult

DIFF = """diff --git a/a.py b/a.py
--- a/a.py
+++ b/a.py
@@ -1,2 +10,3 @@ def f():
 x
++++ b/other.py
+z
diff --git a/gone.py b/gone.py
--- a/gone.py
+++ /dev/null
@@ -1 +0,0 @@
-x
diff --git a/less.py b/less.py
--- a/less.py
+++ b/less.py
@@ -3,2 +2,0 @@
-x
"""


def _thread(name: str, touched: int | None, **extra: Any) -> dict[str, Any]:
    return {"thread_id": name, "path": touched, "body": name, "created_at": "2025-01-02", "replies": [], **extra}


def test_own_threads_go_to_the_model_only_when_judgement_is_needed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rs, "check_thread", lambda _repo, thread: {"touched": thread["path"]})
    answer = {"author": "dev", "created_at": "2025-01-03", "body": "why?"}
    ours = {"author": "me", "created_at": "2025-01-05", "body": "still open"}
    threads = [
        _thread("open, file changed", 1),
        _thread("open, unknown", None),
        _thread("open, answered", 0, replies=[answer]),
        _thread("open, ignored", 0),
        _thread("open, ignored since our reminder", 0, replies=[answer, ours]),
        _thread("resolved, file changed", 2, is_resolved=True),
        _thread("resolved, answered", 0, is_resolved=True, replies=[answer]),
        _thread("resolved silently", 0, is_resolved=True),
        _thread("resolved by us", 1, is_resolved=True, resolved_by="Me"),
        _thread("raised again last time", 0, is_resolved=True),
    ]
    judge, repeat = rs.sort_own_threads(threads, Path(), "me", "2025-01-04", {"raised again last time"})
    assert [t["thread_id"] for t in judge] == [
        "open, file changed",
        "open, unknown",
        "open, answered",
        "resolved, file changed",
        "resolved, answered",
    ]
    assert [t["thread_id"] for t in repeat] == ["open, ignored", "resolved silently"]


def test_questions_are_unanswered_mentions_by_people() -> None:
    def said(author: str, body: str, when: str) -> dict[str, Any]:
        return {"user": {"login": author}, "body": body, "created_at": when, "html_url": when}

    def asked(*comments: dict[str, Any]) -> list[str]:
        return [q["url"] for q in rs.find_questions([], list(comments), "me")]

    assert asked(said("dev", "@me why?", "1")) == ["1"]
    assert asked(said("dev", "@me why?", "1"), said("Me", "because", "2")) == []
    assert asked(said("dev", "@me a?", "1"), said("amy", "@me b?", "2")) == ["1", "2"]
    assert asked(said("ci[bot]", "@me look", "1"), said("dev", "> @me why?\nsee a@me.org, @me-too", "2")) == []


def test_comments_land_on_lines_github_accepts() -> None:
    allowed = rs.commentable_lines(DIFF)
    assert allowed == {"a.py": [10, 11, 12], "less.py": []}
    body = "x\n```suggestion\ny\n```"
    exact = rs._place({"path": "a.py", "line": 11, "body": body}, allowed)
    moved = rs._place({"path": "a.py", "line": 40, "body": body}, allowed)
    assert exact and (exact.line, exact.body) == (11, body)
    assert moved and moved.line == 12
    assert "suggestion" not in moved.body, "it would replace the wrong line"
    assert "About line 40" in moved.body
    assert rs._place({"path": "b.py", "line": 1, "body": body}, allowed) is None
    assert rs._place({"path": "less.py", "line": 2, "body": body}, allowed) is None
    assert rs._place({"path": "a.py", "line": None, "body": body}, allowed) is None


def test_publish_repeats_only_what_failed(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    posted: list[str] = []
    stored: list[dict[str, Any]] = []
    removed: list[Path] = []
    fail = True

    def post_review(_repo: str, _pr: str, _sha: str, comments: list[Any]) -> ReviewResult:
        posted.append("review:" + ",".join(f"{c.path}:{c.line}" for c in comments))
        return ReviewResult("success", len(comments))

    def reply(thread: str, _body: str) -> bool:
        posted.append(f"reply:{thread}")
        return thread == "T3" or not fail

    def resolve(thread: str) -> bool:
        posted.append(f"resolve:{thread}")
        return not fail

    pr = {"owner": "o", "repo": "r", "number": 1, "url": "u", "author": "dev", "base_ref": "main", "head_sha": "s"}
    old = {"path": "a.py", "line": 10, "body": "Old", "replies": []}
    session = {
        "pr": pr,
        "review_dir": "",
        "session_file": "/nonexistent/work/session.json",
        "done": [],
        "judge": {
            "E1": {**old, "thread_id": "T1", "resolved": True},
            "E2": {**old, "thread_id": "T3", "resolved": False},
        },
        "repeat": {},
        "questions": {"Q1": {"thread_id": "T2"}},
    }
    files: dict[str, dict[str, Any]] = {"session": session}
    monkeypatch.setattr(rs, "_load", files.__getitem__)
    monkeypatch.setattr(rs, "atomic_write_json", lambda *_a: None)
    monkeypatch.setattr(rs.shutil, "rmtree", lambda path, **_kw: removed.append(path))
    monkeypatch.setattr(rs, "run_gh_api", lambda *_a, **_kw: {"head": {"sha": "s"}})
    monkeypatch.setattr(rs, "_git", lambda *_a, **_kw: DIFF)
    monkeypatch.setattr(rs, "post_review", post_review)
    monkeypatch.setattr(rs.post, "post_thread_reply", reply)
    monkeypatch.setattr(rs.post, "resolve_thread", resolve)
    monkeypatch.setattr(rs.pr_review_store, "store_pr_review", lambda *a, **_kw: stored.extend(a[3]))
    monkeypatch.setattr(rs.pr_review_store, "update_resolution", lambda *a: stored.append({"status": a[5]}))

    files["decisions"] = {"findings": [{"path": "a.py", "severity": "HIGH", "post": True}]}
    assert rs.run_publish("session", "decisions") == 1
    assert posted == [], "nothing is posted while the decisions are incomplete"
    problems = capsys.readouterr().err
    assert [text for text in ("severity", "title", "E1", "Q1") if text not in problems] == []

    finding = {"path": "a.py", "line": 11, "severity": "WARNING", "title": "t", "body": "b"}
    files["decisions"] = {
        "findings": [{**finding, "post": True}, {**finding, "post": False}],
        "verdicts": {"E1": {"verdict": "bad_fix", "note": "still wrong"}, "E2": {"verdict": "accepted"}},
        "answers": {"Q1": "because"},
    }
    assert rs.run_publish("session", "decisions") == 1
    assert (stored, removed) == ([], []), "the history must not claim what was not posted"
    first = ["reply:T3", "resolve:T3", "review:a.py:11,a.py:10", "reply:T2"]
    assert posted == first
    fail = False
    assert rs.run_publish("session", "decisions") == 0
    assert posted == [*first, "resolve:T3", "reply:T2"], "what worked is not posted twice"
    assert [row["status"] for row in stored] == [
        "resolved_bad_fix",
        "resolved_accepted",
        "posted",
        "skipped",
        "posted",
        "posted",
    ]
    assert removed == [Path("/nonexistent/work")]
