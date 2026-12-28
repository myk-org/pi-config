"""Tests for a crashed Qodo review in `reviews poll` (#2352)."""

from __future__ import annotations

from typing import Any

import pytest

from myk_pi_tools.reviews import fetch, poll

CRASH = (
    '\n<h3>Code Review by Qodo</h3>\n\n<img src="https://example.com/line.svg" height="10%" alt="Grey Divider">\n\n'
    "<h3>Sorry, something went wrong</h3>\nWe weren't able to complete the code review on our side.\n"
)
CLEAN = "<h3>Code Review by Qodo</h3>\n<code>Bugs (0)</code>"
QODO = "qodo-code-review[bot]"


def _comment(minute: int, body: str, login: str = QODO) -> dict[str, Any]:
    at = f"2026-01-01T10:{minute:02}:00Z"
    return {"user": {"login": login}, "body": body, "created_at": at, "updated_at": at}


def _api(endpoint: str, **_kw: Any) -> dict[str, Any]:
    if "/pulls/" in endpoint:
        return {"head": {"sha": "abc"}}
    return {"commit": {"committer": {"date": "2026-01-01T10:10:00Z"}}}


@pytest.mark.parametrize(
    ("comments", "crashed"),
    [
        ([_comment(20, CRASH)], True),
        ([_comment(15, "/qodo-review", "dev"), _comment(20, CRASH)], True),
        ([_comment(20, CRASH), _comment(25, "/agentic_review", "dev")], False),
        ([_comment(5, CRASH)], False),
        ([_comment(20, CRASH, "dev")], False),
        ([_comment(20, "> Sorry, something went wrong")], False),
        ([_comment(20, CLEAN + "<h3>Sorry, something went wrong</h3>")], False),
        ([], False),
        (None, False),
    ],
)
def test_crash_is_found_only_when_it_still_needs_a_new_review(
    monkeypatch: pytest.MonkeyPatch, comments: list[dict[str, Any]] | None, crashed: bool
) -> None:
    monkeypatch.setattr(poll, "run_gh_api", _api)
    assert poll._qodo_review_crashed("org", "repo", "abc", comments) is crashed


def test_crash_comment_does_not_hide_the_review_after_it(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fetch, "run_gh_api", _api)
    approval = fetch.is_qodo_approved("org", "repo", "1", comments=[_comment(20, CRASH), _comment(30, CLEAN)])
    assert approval is not None and approval["approved"] is True


@pytest.mark.parametrize("cli_state", [{"status": "started", "reviewing": True}, None])
def test_poll_asks_for_a_new_review_with_a_cooldown(
    monkeypatch: pytest.MonkeyPatch, cli_state: dict[str, Any] | None
) -> None:
    now = [1_000_000.0]
    asked: list[float] = []

    def fake_fetch(_url: str, *, output_dir: str) -> dict[str, Any]:  # noqa: ARG001
        done = now[0] >= 1_002_400
        return {
            "metadata": {"pr_number": 1},
            "qodo": [],
            "approved": done,
            "qodo_cli_state": {"status": "completed", "reviewing": False} if done and cli_state else cli_state,
        }

    def fake_retrigger(*_a: str) -> bool:
        asked.append(now[0])
        return True

    # Every new review crashes again.
    context = {"head_sha": "abc", "issue_comments": [_comment(20, CRASH)], "approval_detail": {"approved": True}}
    monkeypatch.setattr(poll, "_run_fetch_quiet", fake_fetch)
    monkeypatch.setattr(poll, "consume_fetch_context", lambda *_a: context)
    monkeypatch.setattr(poll, "run_gh_api", _api)
    monkeypatch.setattr(poll, "_print_poll_summary", lambda *_a, **_kw: None)
    monkeypatch.setattr(poll, "_has_actionable_qodo_comments", lambda *_a, **_kw: False)
    monkeypatch.setattr(poll, "print_approval_summary", lambda *_a: None)
    monkeypatch.setattr(poll, "atomic_write_json", lambda *_a, **_kw: None)
    monkeypatch.setattr(poll, "_print_result", lambda *_a, **_kw: None)
    monkeypatch.setattr(poll, "_retrigger_qodo_review", fake_retrigger)
    monkeypatch.setattr(poll.time, "time", lambda: now[0])
    monkeypatch.setattr(poll.time, "sleep", lambda s: now.__setitem__(0, now[0] + s))

    assert poll._run_qodo_poll("https://github.com/org/repo/pull/1", "org", "repo", "1", "unused") == 0
    assert asked == [1_000_000.0, 1_002_100.0]
