"""Tests for the re-trigger of a stuck or crashed Qodo review."""

from __future__ import annotations

import subprocess
from collections.abc import Callable
from typing import Any
from unittest.mock import patch

import pytest

from myk_pi_tools.reviews import fetch, poll
from myk_pi_tools.reviews.poll import (
    _request_qodo_sticky_cleanup,
    _retrigger_qodo_review,
)


class TestRetriggerQodoReview:
    """Test the stuck Qodo review re-trigger helper."""

    def test_success_returns_true(self) -> None:
        """Returns True when gh api call succeeds."""
        with patch("subprocess.run") as mock_run:
            mock_run.return_value.returncode = 0
            result = _retrigger_qodo_review("org", "repo", "123")
        assert result is True

    def test_api_failure_returns_false(self) -> None:
        """Returns False when gh api call fails."""
        with patch("subprocess.run", side_effect=subprocess.CalledProcessError(1, "gh")):
            result = _retrigger_qodo_review("org", "repo", "123")
        assert result is False

    def test_timeout_returns_false(self) -> None:
        """Returns False on timeout."""
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("gh", 30)):
            result = _retrigger_qodo_review("org", "repo", "123")
        assert result is False

    def test_gh_not_found_returns_false(self) -> None:
        """Returns False when gh binary not found."""
        with patch("subprocess.run", side_effect=FileNotFoundError):
            result = _retrigger_qodo_review("org", "repo", "123")
        assert result is False


class TestRequestQodoStickyCleanup:
    """Test the sticky cleanup request helper."""

    def test_returns_reply_on_successful_cleanup(self) -> None:
        """Returns reply body when Qodo responds to cleanup request."""
        with (
            patch("subprocess.run") as mock_run,
            patch("myk_pi_tools.reviews.ask_qodo.run_gh_api") as mock_api,
            patch("myk_pi_tools.reviews.ask_qodo.time.sleep"),
        ):
            mock_run.return_value.returncode = 0
            # Simulate Qodo's reply containing our quoted cleanup text
            mock_api.return_value = [
                {
                    "user": {"login": "qodo-code-review[bot]"},
                    "created_at": "2099-01-01T00:00:00Z",
                    "body": (
                        "> Please re-evaluate all remaining sticky findings against the current code.\n"
                        "> For each finding, check if the referenced code has been fixed in subsequent commits.\n"
                        "> Remove findings that are fully addressed."
                        " Keep any findings where the issue is still present in the code.\n\n"
                        "finding 1: fixed\nfinding 2: still open"
                    ),
                }
            ]
            result = _request_qodo_sticky_cleanup("org", "repo", "1")
        assert "finding 1: fixed" in result
        assert "finding 2: still open" in result

    def test_returns_empty_on_post_failure(self) -> None:
        """Returns empty string when comment post fails."""
        with patch("subprocess.run", side_effect=subprocess.CalledProcessError(1, "gh")):
            result = _request_qodo_sticky_cleanup("org", "repo", "1")
        assert result == ""

    def test_returns_empty_on_timeout(self) -> None:
        """Returns empty string when no reply within timeout."""
        with (
            patch("subprocess.run") as mock_run,
            patch("myk_pi_tools.reviews.ask_qodo.run_gh_api", return_value=[]),
            patch("myk_pi_tools.reviews.ask_qodo.time.sleep"),
            patch("myk_pi_tools.reviews.ask_qodo.time.time") as mock_time,
        ):
            mock_run.return_value.returncode = 0
            # Simulate timeout: first call returns start time, subsequent calls exceed timeout
            mock_time.side_effect = [0, 0, 700]
            result = _request_qodo_sticky_cleanup("org", "repo", "1")
        assert result == ""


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
        ([_comment(20, CRASH), _comment(25, CLEAN)], False),
        ([_comment(15, CLEAN), _comment(20, CRASH)], True),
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


RUNNING = {"status": "started", "reviewing": True}


def _requests_of_poll(
    monkeypatch: pytest.MonkeyPatch,
    cli_state: dict[str, Any] | None,
    comments_at: Callable[[int], list[dict[str, Any]]],
    *,
    approved_at: int,
    old_findings: bool = False,
) -> list[int]:
    """Run the poll on a fake clock and return the seconds at which it asked for a new review."""
    start = 1_000_000
    now = [start]
    asked: list[int] = []

    def fake_fetch(_url: str, *, output_dir: str) -> dict[str, Any]:  # noqa: ARG001
        done = now[0] - start >= approved_at
        return {
            "metadata": {"pr_number": 1},
            "qodo": [{"title": "old"}] if old_findings and not done else [],
            "approved": done,
            "qodo_cli_state": {"status": "completed", "reviewing": False} if done and cli_state else cli_state,
        }

    def fake_context(*_a: str) -> dict[str, Any]:
        comments = comments_at(now[0] - start)
        return {"head_sha": "abc", "issue_comments": comments, "approval_detail": {"approved": True}}

    def fake_retrigger(*_a: str) -> bool:
        asked.append(now[0] - start)
        return True

    def fake_print_result(result: dict[str, Any], **_kw: Any) -> None:
        assert result["approved"] is True

    monkeypatch.setattr(poll, "_run_fetch_quiet", fake_fetch)
    monkeypatch.setattr(poll, "consume_fetch_context", fake_context)
    monkeypatch.setattr(poll, "run_gh_api", _api)
    monkeypatch.setattr(poll, "_print_poll_summary", lambda *_a, **_kw: None)
    monkeypatch.setattr(poll, "_has_actionable_qodo_comments", lambda *_a, data: bool(data["qodo"]))
    monkeypatch.setattr(poll, "print_approval_summary", lambda *_a: None)
    monkeypatch.setattr(poll, "atomic_write_json", lambda *_a, **_kw: None)
    monkeypatch.setattr(poll, "_print_result", fake_print_result)
    monkeypatch.setattr(poll, "_retrigger_qodo_review", fake_retrigger)
    monkeypatch.setattr(poll.time, "time", lambda: now[0])
    monkeypatch.setattr(poll.time, "sleep", lambda s: now.__setitem__(0, now[0] + s))

    assert poll._run_qodo_poll("https://github.com/org/repo/pull/1", "org", "repo", "1", "unused") == 0
    return asked


@pytest.mark.parametrize("cli_state", [RUNNING, None])
def test_poll_asks_again_after_repeated_crashes_with_a_cooldown(
    monkeypatch: pytest.MonkeyPatch, cli_state: dict[str, Any] | None
) -> None:
    asked = _requests_of_poll(
        monkeypatch, cli_state, lambda _t: [_comment(20, CRASH)], approved_at=2400, old_findings=True
    )
    assert asked == [0, 2100]


def test_poll_leaves_a_running_review_alone_for_an_hour(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _requests_of_poll(monkeypatch, RUNNING, lambda _t: [], approved_at=3600) == []
    assert _requests_of_poll(monkeypatch, RUNNING, lambda _t: [], approved_at=4200) == [3900]


def test_crash_after_a_stuck_review_request_respects_the_cooldown(monkeypatch: pytest.MonkeyPatch) -> None:
    asked = _requests_of_poll(
        monkeypatch, RUNNING, lambda t: [_comment(20, CRASH)] if t > 3900 else [], approved_at=6300
    )
    assert asked == [3900, 6000]
