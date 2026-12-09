"""Tests for myk_pi_tools.coderabbit.rate_limit.run_retry."""

from __future__ import annotations

import json
from datetime import UTC
from typing import Any
from unittest.mock import patch

import pytest

from myk_pi_tools.coderabbit.rate_limit import (
    RateLimitStatus,
    _parse_anchored_wait_seconds,
    _parse_wait_seconds,
)

_MODULE = "myk_pi_tools.coderabbit.rate_limit"


def _rate_limited_status(
    *,
    check_run_id: int = 42,
    updated_at: str = "2020-01-01T00:00:00Z",
    parsed_wait_seconds: int | None = 150,
    wait_reference_at: str | None = None,
) -> RateLimitStatus:
    return RateLimitStatus(
        rate_limited=True,
        check_run_id=check_run_id,
        head_sha="abc1234",
        conclusion="neutral",
        title="Review rate limited",
        updated_at=updated_at,
        parsed_wait_seconds=parsed_wait_seconds,
        wait_reference_at=wait_reference_at,
    )


def test_not_rate_limited(capsys: pytest.CaptureFixture[str]) -> None:
    """Not rate limited -> exit 0 with not_rate_limited status."""
    with patch(
        f"{_MODULE}.detect_rate_limit",
        return_value=(RateLimitStatus(rate_limited=False, check_run_id=1, conclusion="success"), ""),
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 0
    out = capsys.readouterr().out
    assert '"not_rate_limited"' in out


def test_rate_limited_wait_elapsed(capsys: pytest.CaptureFixture[str]) -> None:
    """Rate limited but wait already elapsed -> trigger immediately."""
    with (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(_rate_limited_status(), "")),
        patch(f"{_MODULE}._post_review_trigger", return_value=99),
        patch(f"{_MODULE}._find_trigger_reply", return_value=True) as mock_find_reply,
        patch(f"{_MODULE}.time") as mock_time,
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 0
        mock_time.sleep.assert_not_called()
        mock_find_reply.assert_called_with("owner/repo", 1, 99)
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["status"] == "triggered"
    assert parsed["check_run_id"] == 42
    assert parsed["trigger_comment_id"] == 99


def test_rate_limited_wait_remaining() -> None:
    """Rate limited with remaining wait -> sleep then trigger."""
    from datetime import datetime, timedelta

    recent = (datetime.now(UTC) - timedelta(seconds=30)).isoformat()
    # wait_seconds=150 (2m30s), elapsed=30s -> remaining=120s
    with (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(_rate_limited_status(updated_at=recent), "")),
        patch(f"{_MODULE}._post_review_trigger", return_value=99),
        patch(f"{_MODULE}._find_trigger_reply", return_value=True) as mock_find_reply,
        patch(f"{_MODULE}.time") as mock_time,
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 0
        mock_time.sleep.assert_called_once()
        slept = mock_time.sleep.call_args[0][0]
        assert 115 <= slept <= 125  # ~120s remaining, allow small timing variance
        mock_find_reply.assert_called_with("owner/repo", 1, 99)


def test_trigger_failure() -> None:
    """Trigger fails -> exit 1."""
    with (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(_rate_limited_status(), "")),
        patch(f"{_MODULE}._post_review_trigger", return_value=None),
        patch(f"{_MODULE}.time"),
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 1


def test_invalid_repo() -> None:
    """Invalid repo format -> exit 1."""
    from myk_pi_tools.coderabbit.rate_limit import run_retry

    assert run_retry("bad-format", 1) == 1


def _unparseable_wait_fallback_patches() -> Any:
    """Shared patches for unparseable-wait fallback tests (45-min-old check run)."""
    from datetime import datetime, timedelta
    from unittest.mock import MagicMock

    # Freeze wall clock so remaining wait is exactly 900s (3600 - 45*60).
    now = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
    ts = (now - timedelta(minutes=45)).isoformat()
    mock_datetime = MagicMock()
    mock_datetime.now.return_value = now
    mock_datetime.fromisoformat = datetime.fromisoformat
    status = _rate_limited_status(updated_at=ts, parsed_wait_seconds=None)
    return (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(status, "")),
        patch(f"{_MODULE}._post_review_trigger", return_value=99),
        patch(f"{_MODULE}._find_trigger_reply", return_value=True),
        patch(f"{_MODULE}.time"),
        patch(f"{_MODULE}.datetime", mock_datetime),
    )


def test_unparseable_wait_fallback(capsys: pytest.CaptureFixture[str]) -> None:
    """Unparseable wait time -> warn, wait out the 900s default window, then trigger."""
    summary, trigger, find_reply, mock_time, mock_dt = _unparseable_wait_fallback_patches()
    with summary, trigger, find_reply as mock_find_reply, mock_time, mock_dt:
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 0
        mock_find_reply.assert_called_once_with("owner/repo", 1, 99)
    captured = capsys.readouterr()
    assert "Could not parse wait time" in captured.err
    assert "Rate limited — waiting" in captured.err
    result = json.loads(captured.out)
    assert result["status"] == "triggered"
    assert result["waited_seconds"] == 900


def test_unparseable_wait_expired(capsys: pytest.CaptureFixture[str]) -> None:
    """No-wait-time check run 90 min old -> wait_seconds = 0, trigger immediately."""
    from datetime import datetime, timedelta
    from unittest.mock import MagicMock

    now = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
    ts = (now - timedelta(minutes=90)).isoformat()
    mock_datetime = MagicMock()
    mock_datetime.now.return_value = now
    mock_datetime.fromisoformat = datetime.fromisoformat
    status = _rate_limited_status(updated_at=ts, parsed_wait_seconds=None)
    with (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(status, "")),
        patch(f"{_MODULE}._post_review_trigger", return_value=99),
        patch(f"{_MODULE}._find_trigger_reply", return_value=True) as mock_find_reply,
        patch(f"{_MODULE}.time"),
        patch(f"{_MODULE}.datetime", mock_datetime),
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 0
        mock_find_reply.assert_called_once_with("owner/repo", 1, 99)
    captured = capsys.readouterr()
    assert '"triggered"' in captured.out
    assert "triggering immediately" in captured.err or "expired" in captured.err


def test_run_check_unparseable_fallback(capsys: pytest.CaptureFixture[str]) -> None:
    """run_check with unparseable wait -> JSON with fallback: true, exit 0."""
    summary, _trigger, _find_reply, _mock_time, mock_dt = _unparseable_wait_fallback_patches()
    with summary, mock_dt:
        from myk_pi_tools.coderabbit.rate_limit import run_check

        assert run_check("owner/repo", 1) == 0

    out = capsys.readouterr().out
    result = json.loads(out)
    assert result["rate_limited"] is True
    assert result["fallback"] is True
    assert result["wait_seconds"] == 900
    assert result["check_run_id"] == 42


def test_bad_timestamp_falls_back(capsys: pytest.CaptureFixture[str]) -> None:
    """Bad updated_at -> warn and fall back to full wait."""
    with (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(_rate_limited_status(updated_at="not-a-date"), "")),
        patch(f"{_MODULE}._post_review_trigger", return_value=99),
        patch(f"{_MODULE}._find_trigger_reply", return_value=True) as mock_find_reply,
        patch(f"{_MODULE}.time") as mock_time,
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 0
        mock_time.sleep.assert_called_once_with(150)  # full 2m30s wait
        mock_find_reply.assert_called_with("owner/repo", 1, 99)
    captured = capsys.readouterr()
    assert "Could not parse check-run timestamp" in captured.err
    assert '"triggered"' in captured.out


def test_wait_capped_at_one_hour(capsys: pytest.CaptureFixture[str]) -> None:
    """Remaining wait > 1 hour -> sleep capped at 3600s."""
    status = _rate_limited_status(updated_at="not-a-date", parsed_wait_seconds=7200)
    with (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(status, "")),
        patch(f"{_MODULE}._post_review_trigger", return_value=99),
        patch(f"{_MODULE}._find_trigger_reply", return_value=True) as mock_find_reply,
        patch(f"{_MODULE}.time") as mock_time,
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 0
        mock_time.sleep.assert_called_once_with(3600)
        mock_find_reply.assert_called_with("owner/repo", 1, 99)
    captured = capsys.readouterr()
    # Poll progress goes to stderr (output=sys.stderr)
    assert "Posting @coderabbitai review..." in captured.err
    assert "Review triggered confirmed!" in captured.err


def test_run_check_includes_updated_at(capsys: pytest.CaptureFixture[str]) -> None:
    """run_check rate_limited JSON includes updated_at, check_run_id, and remaining wait_seconds."""
    from datetime import datetime
    from unittest.mock import MagicMock

    now = datetime(2025, 1, 1, 0, 0, 30, tzinfo=UTC)
    mock_datetime = MagicMock()
    mock_datetime.now.return_value = now
    mock_datetime.fromisoformat = datetime.fromisoformat
    status = _rate_limited_status(updated_at="2025-01-01T00:00:00Z", parsed_wait_seconds=150)
    with (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(status, "")),
        patch(f"{_MODULE}.datetime", mock_datetime),
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_check

        assert run_check("owner/repo", 1) == 0
    out = capsys.readouterr().out
    result = json.loads(out)
    assert result["rate_limited"] is True
    assert result["updated_at"] == "2025-01-01T00:00:00Z"
    assert result["wait_seconds"] == 120  # 150 - 30s elapsed
    assert result["check_run_id"] == 42


def test_run_retry_uses_wait_reference_at_over_updated_at(capsys: pytest.CaptureFixture[str]) -> None:
    """run_retry subtracts elapsed time from wait_reference_at rather than updated_at when they differ."""
    from datetime import datetime
    from unittest.mock import MagicMock

    now = datetime(2026, 4, 1, 10, 11, 0, tzinfo=UTC)
    mock_datetime = MagicMock()
    mock_datetime.now.return_value = now
    mock_datetime.fromisoformat = datetime.fromisoformat
    status = _rate_limited_status(
        updated_at="2026-04-01T10:01:00Z",  # 600s elapsed
        wait_reference_at="2026-04-01T09:59:00Z",  # 120s earlier -> 720s elapsed -> 1000 - 720 = 280s
        parsed_wait_seconds=1000,
    )
    with (
        patch(f"{_MODULE}.detect_rate_limit", return_value=(status, "")),
        patch(f"{_MODULE}._post_review_trigger", return_value=99),
        patch(f"{_MODULE}._find_trigger_reply", return_value=True) as mock_find_reply,
        patch(f"{_MODULE}.time") as mock_time,
        patch(f"{_MODULE}.datetime", mock_datetime),
    ):
        from myk_pi_tools.coderabbit.rate_limit import run_retry

        assert run_retry("owner/repo", 1) == 0
        mock_time.sleep.assert_called_once_with(280)
        mock_find_reply.assert_called_once_with("owner/repo", 1, 99)
    result = json.loads(capsys.readouterr().out)
    assert result["status"] == "triggered"
    assert result["waited_seconds"] == 280


class TestParseWaitSeconds:
    """Tests for _parse_wait_seconds with various duration formats."""

    @pytest.mark.parametrize(
        ("body", "expected"),
        [
            ("Please wait **2 minutes and 30 seconds** before trying again.", 150),
            ("Please wait for 45 minutes before trying again.", 2700),
            ("**Next review available in:** **58 minutes**", 3480),
            ("**Next review available in:** **2 hours**", 7200),
            ("**Next review available in:** **90 seconds**", 90),
            ("**Next review available in:** **1 hour and 30 minutes**", 5400),
            ("**Next review available in:** **1 hour 30 minutes**", 5400),
            ("**Next review available in:** **1 hour, 30 minutes**", 5400),
            ("**Next review available in:** **2 hours 5 minutes 10 seconds**", 7510),
            ("Your next included review will be available in 44 minutes.", 2640),
            ("Your next included review will be available in **1 hour and 15 minutes**.", 4500),
        ],
    )
    def test_valid_durations(self, body: str, expected: int) -> None:
        assert _parse_wait_seconds(body) == expected

    @pytest.mark.parametrize(
        ("body", "expected"),
        [
            # anchored phrase preferred over stray body text
            ("Some text mentioning 2 hours ago. **Next review available in:** **58 minutes**", 3480),
            # duration on line after phrase still parses
            ("**Next review available in:**\n**58 minutes**", 3480),
            # trailing text after the anchored duration is ignored
            ("**Next review available in:** **58 minutes** then 2 hours later", 3480),
            # comma / period / em dash separators after the phrase
            ("Please wait, 45 minutes before trying again.", 2700),
            ("Next review available in — 58 minutes", 3480),
        ],
    )
    def test_anchored_and_separator_variants(self, body: str, expected: int) -> None:
        assert _parse_wait_seconds(body) == expected

    @pytest.mark.parametrize(
        ("body", "expected"),
        [
            ("No wait time information here.", None),
            # context phrase present but no duration tokens -> None, not a body-wide match
            ("**Next review available in:** soon. Mentioning 2 hours elsewhere.", None),
            # no context phrase -> body-wide scan picks up (only the first) duration
            ("Rate limited. Retry after 45 minutes. The window resets every 2 hours.", 2700),
        ],
    )
    def test_unparseable_or_ignored(self, body: str, expected: int | None) -> None:
        assert _parse_wait_seconds(body) == expected

    def test_parse_anchored_wait_seconds(self) -> None:
        """_parse_anchored_wait_seconds matches anchored phrases and ignores step timing tables."""
        table = "| Prepare review scope | Skipped | 1 minute 36 seconds |"
        assert _parse_anchored_wait_seconds(table) is None
        assert _parse_anchored_wait_seconds("Next review available in 30 minutes") == 1800
