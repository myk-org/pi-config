"""Tests for stale-sticky cleanup branch in _run_qodo_poll."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

from myk_pi_tools.reviews.poll import _run_qodo_poll

# ---------------------------------------------------------------------------
# Shared fixtures / helpers
# ---------------------------------------------------------------------------

_OWNER = "test-org"
_REPO = "test-repo"
_PR = "42"
_REVIEW_URL = "https://example.com/review"

_PATCH_PREFIX = "myk_pi_tools.reviews.poll"


def _base_fetch_result(*, approved: bool = False) -> dict[str, object]:
    """Return a minimal fetch_run result dict."""
    return {
        "approved": approved,
        "metadata": {"pr_number": _PR},
        "qodo": [],
    }


def _write_reviews_json(output_dir: Path, findings: list[dict[str, object]]) -> None:
    """Write a pr-{number}-reviews.json file with the given Qodo findings."""
    path = output_dir / f"pr-{_PR}-reviews.json"
    data = {"metadata": {"pr_number": _PR}, "qodo": findings}
    path.write_text(json.dumps(data))


def _stale_findings() -> list[dict[str, object]]:
    """Sticky findings that are already replied → stale (need ask-qodo cleanup)."""
    return [
        {"id": "1", "already_replied": True, "body": "old finding", "type": "qodo_bug"},
        {"id": "2", "already_replied": True, "body": "another old finding", "type": "qodo_finding"},
    ]


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


class TestStaleCleanupOnlyRunsOnce:
    """_cleanup_requested flag prevents requesting cleanup twice."""

    def test_stale_cleanup_only_runs_once(self, tmp_path: Path) -> None:
        _write_reviews_json(tmp_path, _stale_findings())

        # First cycle: cleanup requested but reply is empty → loop continues
        # Second cycle: has actionable comments → breaks out
        fetch_results = [
            _base_fetch_result(approved=False),  # cycle 1
            _base_fetch_result(approved=False),  # cycle 2
        ]

        actionable_returns = [False, True]  # cycle 1: no actionable, cycle 2: actionable → break

        with (
            patch(f"{_PATCH_PREFIX}.fetch_run", side_effect=fetch_results),
            patch(f"{_PATCH_PREFIX}._has_actionable_qodo_comments", side_effect=actionable_returns),
            patch(f"{_PATCH_PREFIX}._is_qodo_reviewing", return_value=False),
            patch(f"{_PATCH_PREFIX}._request_qodo_sticky_cleanup", return_value="") as mock_cleanup,
            patch(f"{_PATCH_PREFIX}.post_issue_comment", return_value=(True, "", "")) as mock_post,
            patch(f"{_PATCH_PREFIX}._print_poll_summary"),
            patch(f"{_PATCH_PREFIX}.run_gh_api", return_value=[]),
            patch(f"{_PATCH_PREFIX}.is_qodo_approved", return_value=None),
            patch(f"{_PATCH_PREFIX}.time.sleep"),
            patch("builtins.print"),
        ):
            rc = _run_qodo_poll(_REVIEW_URL, _OWNER, _REPO, _PR, str(tmp_path))

        assert rc == 0
        # Cleanup was requested exactly once (cycle 1), NOT again in cycle 2
        mock_cleanup.assert_called_once()
        mock_post.assert_called_once_with(_OWNER, _REPO, _PR, "/agentic_review", timeout=30)
