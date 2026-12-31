"""Unit tests for check-run-based CodeRabbit rate-limit detection (issue #1015)."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

from myk_pi_tools.coderabbit import rate_limit, utils
from myk_pi_tools.coderabbit.rate_limit import (
    run_check,
)
from myk_pi_tools.coderabbit.utils import (
    CODERABBIT_APP_SLUG,
    CODERABBIT_BOT_LOGIN,
    CODERABBIT_CHECK_NAME,
    SUMMARY_MARKER,
    find_coderabbit_check_run,
    find_rate_limit_reply_comment,
)

_SHA = "abc1234"


def _make_check_run(
    *,
    run_id: int = 1001,
    name: str = CODERABBIT_CHECK_NAME,
    app_slug: str = CODERABBIT_APP_SLUG,
    status: str = "completed",
    conclusion: str | None = "neutral",
    title: str = "Review rate limited",
    summary: str = "Rate limit exceeded for this repository.",
    text: str = "",
    started_at: str = "2026-04-01T10:00:00Z",
    completed_at: str | None = "2026-04-01T10:01:00Z",
    head_sha: str | None = _SHA,
) -> dict[str, Any]:
    run: dict[str, Any] = {
        "id": run_id,
        "name": name,
        "app": {"slug": app_slug},
        "status": status,
        "conclusion": conclusion,
        "started_at": started_at,
        "completed_at": completed_at,
        "output": {
            "title": title,
            "summary": summary,
            "text": text,
        },
    }
    if head_sha is not None:
        run["head_sha"] = head_sha
    return run


def _make_comment(
    *,
    comment_id: int = 5001,
    login: str = CODERABBIT_BOT_LOGIN,
    body: str = "Rate limit exceeded. Your next included review will be available in 44 minutes.",
    created_at: str = "2026-04-01T10:00:31Z",
    updated_at: str | None = None,
) -> dict[str, Any]:
    return {
        "id": comment_id,
        "user": {"login": login},
        "body": body,
        "created_at": created_at,
        "updated_at": updated_at or created_at,
    }


def _freeze_rate_limit_now(now: datetime) -> MagicMock:
    mock_dt = MagicMock()
    mock_dt.now.return_value = now
    mock_dt.fromisoformat = datetime.fromisoformat
    return mock_dt


class TestFindCoderabbitCheckRun:
    """Tests for utils.find_coderabbit_check_run."""

    def test_ignores_impostor_check_runs(self) -> None:
        """Only the CodeRabbit app slug AND check name match; anything else is ignored."""
        impostor = _make_check_run(run_id=10, name=CODERABBIT_CHECK_NAME, app_slug="other-app")
        other = _make_check_run(run_id=11, name="CodeRabbit Finishing Touches", app_slug=CODERABBIT_APP_SLUG)
        for run in (impostor, other):
            with patch.object(
                utils,
                "run_gh_api_result",
                side_effect=[({"head": {"sha": _SHA}}, ""), ({"check_runs": [run]}, "")],
            ):
                found, err = find_coderabbit_check_run("owner/repo", 1)

            assert found is None
            assert err == ""

    def test_newer_success_supersedes_older_neutral_rate_limited_run(self) -> None:
        older_neutral = _make_check_run(
            run_id=100,
            conclusion="neutral",
            title="Review rate limited",
            started_at="2026-04-01T10:00:00Z",
            completed_at="2026-04-01T10:01:00Z",
        )
        newer_success = _make_check_run(
            run_id=101,
            conclusion="success",
            title="Review completed",
            summary="Looks good",
            started_at="2026-04-01T11:00:00Z",
            completed_at="2026-04-01T11:02:00Z",
        )
        with patch.object(
            utils,
            "run_gh_api_result",
            side_effect=[({"head": {"sha": _SHA}}, ""), ({"check_runs": [older_neutral, newer_success]}, "")],
        ):
            found, err = find_coderabbit_check_run("owner/repo", 1)

        assert err == ""
        assert found is not None
        assert found["id"] == 101
        assert found["conclusion"] == "success"

    def test_newer_in_progress_run_supersedes_older_completed_neutral_run(self) -> None:
        older_neutral = _make_check_run(
            run_id=300,
            status="completed",
            conclusion="neutral",
            started_at="2026-04-01T10:00:00Z",
            completed_at="2026-04-01T10:01:00Z",
        )
        newer_in_progress = _make_check_run(
            run_id=301,
            status="in_progress",
            conclusion=None,
            title="Review in progress",
            summary="",
            started_at="2026-04-01T10:30:00Z",
            completed_at=None,
        )
        with patch.object(
            utils,
            "run_gh_api_result",
            side_effect=[({"head": {"sha": _SHA}}, ""), ({"check_runs": [older_neutral, newer_in_progress]}, "")],
        ):
            found, err = find_coderabbit_check_run("owner/repo", 1)

        assert err == ""
        assert found is not None
        assert found["id"] == 301
        assert found["status"] == "in_progress"
        assert found["conclusion"] is None

    def test_flattens_paginated_check_runs_pages(self) -> None:
        page1 = {"check_runs": [_make_check_run(run_id=1, name="CI", app_slug="github-actions")]}
        page2 = {"check_runs": [_make_check_run(run_id=2, completed_at="2026-04-01T10:01:00Z")]}
        page3 = {"check_runs": [_make_check_run(run_id=3, completed_at="2026-04-01T10:05:00Z")]}
        with patch.object(
            utils,
            "run_gh_api_result",
            side_effect=[({"head": {"sha": _SHA}}, ""), ([page1, page2, page3], "")],
        ):
            found, err = find_coderabbit_check_run("owner/repo", 1)

        assert err == ""
        assert found is not None
        assert found["id"] == 3


class TestFindRateLimitReplyComment:
    """Tests for utils.find_rate_limit_reply_comment."""

    def test_rejects_replies_outside_the_300s_window(self) -> None:
        """Replies older than 300s before or later than 300s after completed_at are rejected."""
        stale = _make_comment(comment_id=10, created_at="2026-04-01T09:55:59Z")
        just_past = _make_comment(comment_id=12, created_at="2026-04-01T10:06:01Z")
        much_later = _make_comment(comment_id=13, created_at="2026-04-01T12:01:00Z")
        found, err = find_rate_limit_reply_comment(
            "owner/repo",
            6743,
            completed_at="2026-04-01T10:01:00Z",
            comments=[stale, just_past, much_later],
        )

        assert found is None
        assert err == ""

    def test_ignores_summary_and_unrelated_comments(self) -> None:
        """Summary comments (even mentioning rate limit), human comments, and
        non-rate-limit bot replies are all ignored."""
        summary = _make_comment(
            comment_id=20,
            body=f"{SUMMARY_MARKER}\nNote: previous rate limit cleared.",
            created_at="2026-04-01T10:00:50Z",
        )
        human = _make_comment(comment_id=30, login="octocat", body="Rate limit hit? Wait 10 minutes.")
        normal_reply = _make_comment(comment_id=31, login=CODERABBIT_BOT_LOGIN, body="Review triggered.")
        found, err = find_rate_limit_reply_comment(
            "owner/repo",
            1,
            completed_at="2026-04-01T10:01:00Z",
            comments=[summary, human, normal_reply],
        )

        assert found is None
        assert err == ""


class TestDetectRateLimitAndRunCheck:
    """Tests for rate_limit.detect_rate_limit and rate_limit.run_check."""

    def test_neutral_rate_limited_with_fresh_reply_comment(self, capsys: pytest.CaptureFixture[str]) -> None:
        now = datetime(2026, 4, 1, 10, 1, 0, tzinfo=UTC)
        check_run = _make_check_run(
            run_id=9001,
            conclusion="neutral",
            title="Review rate limited",
            summary="No duration in summary.",
            completed_at="2026-04-01T10:01:00Z",
        )
        summary_no_rate_limit = _make_comment(
            comment_id=1,
            body=f"{SUMMARY_MARKER}\nClean walkthrough.",
            created_at="2026-04-01T09:50:00Z",
        )
        fresh_reply = _make_comment(
            comment_id=2,
            body="Rate limit exceeded. Your next included review will be available in 44 minutes.",
            created_at="2026-04-01T10:00:31Z",
        )
        with (
            patch.object(rate_limit, "_find_coderabbit_check_run", return_value=(check_run, "")),
            patch.object(utils, "run_gh_api_result", return_value=([summary_no_rate_limit, fresh_reply], "")),
            patch.object(rate_limit, "datetime", _freeze_rate_limit_now(now)),
        ):
            rc = run_check("owner/repo", 6743)

        assert rc == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload == {
            "rate_limited": True,
            "wait_seconds": 2611,  # 2640 - 29s elapsed since reply created_at
            "check_run_id": 9001,
            "head_sha": _SHA,
            "conclusion": "neutral",
            "title": "Review rate limited",
            "updated_at": "2026-04-01T10:01:00Z",
        }
        assert "fallback" not in payload

    def test_run_check_uses_wait_reference_at_over_updated_at(self, capsys: pytest.CaptureFixture[str]) -> None:
        now = datetime(2026, 4, 1, 10, 11, 0, tzinfo=UTC)
        check_run = _make_check_run(
            run_id=9015,
            conclusion="neutral",
            title="Review rate limited",
            summary="No duration in summary.",
            completed_at="2026-04-01T10:01:00Z",  # 600s elapsed
        )
        reply = _make_comment(
            comment_id=22,
            body="Rate limit exceeded. Your next included review will be available in 44 minutes.",
            created_at="2026-04-01T09:59:00Z",  # 120s earlier -> 720s elapsed -> 2640 - 720 = 1920
        )
        with (
            patch.object(rate_limit, "_find_coderabbit_check_run", return_value=(check_run, "")),
            patch.object(utils, "run_gh_api_result", return_value=([reply], "")),
            patch.object(rate_limit, "datetime", _freeze_rate_limit_now(now)),
        ):
            rc = run_check("owner/repo", 1)

        assert rc == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["wait_seconds"] == 1920
        assert payload["updated_at"] == "2026-04-01T10:01:00Z"
        assert "fallback" not in payload

    def test_neutral_rate_limited_degrades_to_completed_at_fallback(
        self,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Without a usable reply (missing, stale, or API error), the wait falls
        back to the 1-hour window minus elapsed time since completed_at."""
        now = datetime(2026, 4, 1, 10, 41, 0, tzinfo=UTC)
        completed_at = (now - timedelta(minutes=40)).isoformat()
        check_run = _make_check_run(run_id=9002, conclusion="neutral", completed_at=completed_at)
        with (
            patch.object(rate_limit, "_find_coderabbit_check_run", return_value=(check_run, "")),
            patch.object(rate_limit, "_find_rate_limit_reply_comment", return_value=(None, "")),
            patch.object(rate_limit, "datetime", _freeze_rate_limit_now(now)),
        ):
            rc = run_check("owner/repo", 1)

        assert rc == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["rate_limited"] is True
        assert payload["fallback"] is True
        assert payload["wait_seconds"] == 1200  # 3600 - 40*60
        assert payload["check_run_id"] == 9002

        # A stale reply (outside the lookback window) also degrades to the fallback.
        now = datetime(2026, 4, 1, 10, 11, 0, tzinfo=UTC)
        check_run = _make_check_run(run_id=9003, conclusion="neutral", completed_at="2026-04-01T10:01:00Z")
        stale_reply = _make_comment(
            comment_id=3,
            body="Rate limit exceeded. Please wait **5 minutes and 0 seconds**.",
            created_at="2026-04-01T09:50:00Z",
        )
        with (
            patch.object(rate_limit, "_find_coderabbit_check_run", return_value=(check_run, "")),
            patch.object(utils, "run_gh_api_result", return_value=([stale_reply], "")),
            patch.object(rate_limit, "datetime", _freeze_rate_limit_now(now)),
        ):
            rc = run_check("owner/repo", 1)

        assert rc == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["rate_limited"] is True
        assert payload["fallback"] is True
        assert payload["wait_seconds"] == 3000  # 3600 - 10*60

        # A reply-comment API error also degrades to the fallback.
        check_run = _make_check_run(run_id=9004, conclusion="neutral", completed_at="2026-04-01T10:01:00Z")
        with (
            patch.object(rate_limit, "_find_coderabbit_check_run", return_value=(check_run, "")),
            patch.object(rate_limit, "_find_rate_limit_reply_comment", return_value=(None, "GitHub API error: 503")),
            patch.object(rate_limit, "datetime", _freeze_rate_limit_now(now)),
        ):
            rc = run_check("owner/repo", 1)

        assert rc == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["rate_limited"] is True
        assert payload["fallback"] is True
        assert payload["wait_seconds"] == 3000

    def test_missing_check_run_and_api_failure_outputs(self, capsys: pytest.CaptureFixture[str]) -> None:
        with patch.object(rate_limit, "_find_coderabbit_check_run", return_value=(None, "")):
            rc = run_check("owner/repo", 1)

        assert rc == 0
        assert json.loads(capsys.readouterr().out) == {"rate_limited": False}

        with patch.object(rate_limit, "_find_coderabbit_check_run", return_value=(None, "GitHub API error: 500")):
            rc = run_check("owner/repo", 1)

        captured = capsys.readouterr()
        assert rc == 1
        assert captured.out == ""
        assert "GitHub API error: 500" in captured.err
