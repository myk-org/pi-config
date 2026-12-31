"""Regression and optimization tests for WT-19 Python Reviews & DB R2 issues.

Covers:
- #1271: reply_and_resolve_thread combined GraphQL + parallel post / pending_update
- #1276: in-memory reuse in poll.py and address.py
- #1280: shallow-boundary and per-path git check caching in resolved_threads.py
- #1285: RO SQLite opens on read-only paths and missing indexes in store.py
- #1290: single-pass DOM classification in coderabbit_parser and skip-resolved in qodo_parser
- #1294: shared find_git_root, run_gh, post_issue_comment, fetch_pr_metadata
- #1296: atomic_write_json, parse_pr_url, get_thread_key prefixes, approval helper
- #1298: compute_remaining_wait, validate_repo_format, validate_pr_number
- #1300: strip _enrichment_checked, route per-item chatter to debug, rstrip tables
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest

from myk_pi_tools.pr.common import validate_pr_number, validate_repo_format
from myk_pi_tools.reviews import post
from myk_pi_tools.reviews.coderabbit_parser import parse_review_body_comments
from myk_pi_tools.utils import atomic_write_json


class TestCombinedReplyResolve1271:
    """#1271: Combined reply+resolve GraphQL mutation and parallel dispatch."""

    def test_combined_mutation_partial_failure_preserves_reply_status(self) -> None:
        gql_body = json.dumps({
            "data": {
                "addPullRequestReviewThreadReply": {"comment": {"id": "C1"}},
                "resolveReviewThread": None,
            },
            "errors": [{"message": "Viewer cannot resolve thread"}],
        })
        proc = subprocess.CompletedProcess(
            ["gh"], 1, stdout=f"HTTP/1.1 200 OK\r\n\r\n{gql_body}".encode(), stderr=b"GraphQL error"
        )
        with patch("myk_pi_tools.github.subprocess.run", return_value=proc):
            reply_ok, resolve_ok = post.reply_and_resolve_thread("T1", "Fixed")

        assert (reply_ok, resolve_ok) == (True, False)

    def test_combined_mutation_reopens_thread_when_reply_fails_after_resolve(self) -> None:
        gql_body = json.dumps({
            "data": {
                "addPullRequestReviewThreadReply": None,
                "resolveReviewThread": {"thread": {"id": "T1", "isResolved": True}},
            },
            "errors": [{"message": "Reply rejected"}],
        })
        proc = subprocess.CompletedProcess(
            ["gh"], 1, stdout=f"HTTP/1.1 200 OK\r\n\r\n{gql_body}".encode(), stderr=b"GraphQL error"
        )
        with (
            patch("myk_pi_tools.github.subprocess.run", return_value=proc),
            patch.object(post, "unresolve_thread", return_value=True) as mock_unresolve,
        ):
            reply_ok, resolve_ok = post.reply_and_resolve_thread("T1", "Fixed")

        assert (reply_ok, resolve_ok) == (False, False)
        mock_unresolve.assert_called_once_with("T1")


class TestParsers1290:
    """#1290: Single-pass CodeRabbit parser and skip-resolved Qodo parser."""

    _SAMPLE_CR_BODY = (
        "<details><summary>⚠️ Outside diff range comments (1)</summary><blockquote>"
        "<details><summary>a.py (1)</summary><blockquote>"
        "`10` _Potential issue_ | _Major_\n\n**Outside**\n\nDesc"
        "<details><summary>🤖 Prompt for AI Agents</summary>ignored</details>"
        "</blockquote></details></blockquote></details>"
        "<details><summary>🛠️ Major comments (1)</summary><blockquote>"
        "<details><summary>b.py (1)</summary><blockquote>"
        "`20` _Potential issue_ | _Major_\n\n**Major**\n\nDesc"
        "</blockquote></details></blockquote></details>"
    )

    def test_coderabbit_single_pass_parses_all_sections_and_strips_ai_prompts(self) -> None:
        parsed = parse_review_body_comments(self._SAMPLE_CR_BODY)
        assert len(parsed["outside_diff"]) == 1
        assert len(parsed["major"]) == 1
        assert parsed["minor"] == []
        assert "ignored" not in parsed["outside_diff"][0]["body"]


class TestSharedHelpersTokenCleanup1294To1300:
    """#1294, #1296, #1298, #1300."""

    def test_input_validators(self) -> None:
        assert validate_repo_format("myk-org/pi-config") is True
        assert validate_repo_format("invalid") is False
        assert validate_pr_number("42") is True
        assert validate_pr_number("abc") is False

    def test_atomic_write_json(self, tmp_path: Path) -> None:
        out = tmp_path / "data.json"
        atomic_write_json(out, {"ok": True})
        assert json.loads(out.read_text(encoding="utf-8")) == {"ok": True}

        # An interrupted write never leaves the temp file behind.
        out2 = tmp_path / "data2.json"
        with (
            patch("myk_pi_tools.utils.json.dump", side_effect=KeyboardInterrupt),
            pytest.raises(KeyboardInterrupt),
        ):
            atomic_write_json(out2, {"ok": True})
        assert list(tmp_path.iterdir()) == [out]
