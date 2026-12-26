"""Tests for myk_pi_tools.reviews.pending_update — backfill_node_ids and run()."""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

from myk_pi_tools.reviews.pending_fetch import _commented_line
from myk_pi_tools.reviews.pending_update import backfill_node_ids, run

# ---------------------------------------------------------------------------
# backfill_node_ids tests
# ---------------------------------------------------------------------------


class TestBackfillNodeIds:
    """Tests for the backfill_node_ids function."""

    def _make_comment(
        self,
        *,
        comment_id: int = 100,
        node_id: str | None = "PRRC_abc",
        status: str = "accepted",
        refined_body: str | None = "refined",
        path: str = "src/main.py",
    ) -> dict[str, Any]:
        c: dict[str, Any] = {
            "id": comment_id,
            "path": path,
            "status": status,
            "body": "original",
        }
        if node_id is not None:
            c["node_id"] = node_id
        if refined_body is not None:
            c["refined_body"] = refined_body
        return c

    def test_no_backfill_needed_all_have_node_id(self) -> None:
        """No API call when all accepted comments already have node_id."""
        comments = [self._make_comment(node_id="PRRC_abc")]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api") as mock_run_gh_api:
            backfill_node_ids("owner", "repo", 1, 2, comments)
            mock_run_gh_api.assert_not_called()

    def test_no_backfill_needed_non_accepted_missing_node_id(self) -> None:
        """No API call when the only comment missing node_id is not accepted."""
        comments = [self._make_comment(node_id=None, status="rejected")]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api") as mock_run_gh_api:
            backfill_node_ids("owner", "repo", 1, 2, comments)
            mock_run_gh_api.assert_not_called()

    def test_no_backfill_needed_missing_refined_body(self) -> None:
        """No API call when accepted comment missing node_id has no refined_body."""
        comments = [self._make_comment(node_id=None, refined_body=None)]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api") as mock_run_gh_api:
            backfill_node_ids("owner", "repo", 1, 2, comments)
            mock_run_gh_api.assert_not_called()

    def test_no_backfill_empty_comments(self) -> None:
        """No API call on empty comments list."""
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api") as mock_run_gh_api:
            backfill_node_ids("owner", "repo", 1, 2, [])
            mock_run_gh_api.assert_not_called()

    def test_backfill_success(self) -> None:
        """API call fills in missing node_id from response."""
        comments = [
            self._make_comment(comment_id=100, node_id=None),
            self._make_comment(comment_id=200, node_id="PRRC_existing"),
        ]
        api_response = [
            {"id": 100, "node_id": "PRRC_backfilled_100"},
            {"id": 200, "node_id": "PRRC_existing"},
            {"id": 300, "node_id": "PRRC_other"},
        ]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api", return_value=api_response):
            backfill_node_ids("owner", "repo", 1, 2, comments)

        assert comments[0]["node_id"] == "PRRC_backfilled_100"
        assert comments[1]["node_id"] == "PRRC_existing"

    def test_backfill_multiple_missing(self) -> None:
        """Backfills multiple comments in one pass."""
        comments = [
            self._make_comment(comment_id=10, node_id=None, path="a.py"),
            self._make_comment(comment_id=20, node_id=None, path="b.py"),
        ]
        api_response = [
            {"id": 10, "node_id": "PRRC_10"},
            {"id": 20, "node_id": "PRRC_20"},
        ]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api", return_value=api_response):
            backfill_node_ids("owner", "repo", 1, 2, comments)

        assert comments[0]["node_id"] == "PRRC_10"
        assert comments[1]["node_id"] == "PRRC_20"

    def test_backfill_id_not_found_in_api(self) -> None:
        """Comment id not found in API response — node_id stays missing."""
        comments = [self._make_comment(comment_id=999, node_id=None)]
        api_response = [{"id": 1, "node_id": "PRRC_1"}]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api", return_value=api_response):
            backfill_node_ids("owner", "repo", 1, 2, comments)

        assert "node_id" not in comments[0]

    def test_backfill_api_returns_none(self) -> None:
        """run_gh_api returning None (any failure) is handled gracefully — comments unchanged."""
        comments = [self._make_comment(comment_id=100, node_id=None)]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api", return_value=None):
            backfill_node_ids("owner", "repo", 1, 2, comments)

        assert "node_id" not in comments[0]

    def test_backfill_api_returns_non_list(self) -> None:
        """Non-list API response (e.g. error dict) triggers isinstance guard — comments unchanged."""
        comments = [self._make_comment(comment_id=100, node_id=None)]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api", return_value={"error": "something"}):
            backfill_node_ids("owner", "repo", 1, 2, comments)

        assert "node_id" not in comments[0]

    def test_backfill_correct_endpoint(self) -> None:
        """Verifies the correct REST API endpoint is called."""
        comments = [self._make_comment(comment_id=100, node_id=None)]
        with patch("myk_pi_tools.reviews.pending_update.run_gh_api", return_value=[]) as mock_run_gh_api:
            backfill_node_ids("myorg", "myrepo", 42, 99, comments)

        mock_run_gh_api.assert_called_once_with("/repos/myorg/myrepo/pulls/42/reviews/99/comments", paginate=True)


# ---------------------------------------------------------------------------
# run() integration tests — backfill is called & error message updated
# ---------------------------------------------------------------------------


class TestRunBackfillIntegration:
    """Tests that run() calls backfill and shows the updated error message."""

    def _write_json(self, tmp_path: Path, data: dict[str, Any]) -> str:
        path = tmp_path / "review.json"
        path.write_text(json.dumps(data), encoding="utf-8")
        return str(path)

    def _make_data(self, comments: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "metadata": {
                "owner": "o",
                "repo": "r",
                "pr_number": 1,
                "review_id": 2,
            },
            "comments": comments,
        }

    @patch("myk_pi_tools.reviews.pending_update.check_dependencies")
    @patch("myk_pi_tools.reviews.pending_update.backfill_node_ids")
    @patch("myk_pi_tools.reviews.pending_update.update_comment_body", return_value="success")
    def test_run_calls_backfill_before_update(
        self, mock_update: Any, mock_backfill: Any, _mock_deps: Any, tmp_path: Path
    ) -> None:
        """run() calls backfill_node_ids before update_comment_body."""
        data = self._make_data([
            {
                "id": 1,
                "node_id": "PRRC_1",
                "path": "a.py",
                "body": "old",
                "refined_body": "new",
                "status": "accepted",
            }
        ])
        json_path = self._write_json(tmp_path, data)

        call_order: list[str] = []
        mock_backfill.side_effect = lambda *_a, **_kw: call_order.append("backfill")

        def _track_update(*_a: object, **_kw: object) -> str:
            call_order.append("update")
            return "success"

        mock_update.side_effect = _track_update

        run(json_path)

        mock_backfill.assert_called_once_with("o", "r", 1, 2, data["comments"])
        assert "backfill" in call_order and "update" in call_order
        assert call_order.index("backfill") < call_order.index("update")

    @patch("myk_pi_tools.reviews.pending_update.check_dependencies")
    @patch("myk_pi_tools.reviews.pending_update.backfill_node_ids")
    def test_run_error_message_missing_node_id(
        self, _mock_backfill: Any, _mock_deps: Any, tmp_path: Path, capsys: Any
    ) -> None:
        """Error message includes re-run hint when node_id missing after backfill."""
        data = self._make_data([
            {
                "id": 1,
                "path": "a.py",
                "body": "old",
                "refined_body": "new",
                "status": "accepted",
                # no node_id
            }
        ])
        json_path = self._write_json(tmp_path, data)

        exit_code = run(json_path)
        assert exit_code == 1

        captured = capsys.readouterr()
        assert "Re-run 'reviews pending-fetch' to refresh." in captured.err


class TestRefinedFile:
    """`--refined` and `--request-changes`: the model writes only the texts."""

    def _run(
        self, refined: dict[str, str], *, comments: int = 2, commit: str | None = "abc"
    ) -> tuple[int, Any, Any, Any]:
        data = {
            "metadata": {"owner": "o", "repo": "r", "pr_number": 5, "review_id": 7},
            "comments": [
                {"id": n, "node_id": f"N{n}", "path": "a.py", "line": n, "body": f"old {n}", "status": "pending"}
                for n in range(1, comments + 1)
            ],
        }
        files = {"review.json": data, "refined.json": refined}
        answers = {
            "/repos/o/r/pulls/5/reviews/7": {"commit_id": commit},
            "/repos/o/r/pulls/5": {"user": {"login": "dev"}},
        }
        module = "myk_pi_tools.reviews.pending_update"
        with (
            patch(f"{module}.check_dependencies"),
            patch(f"{module}.open", lambda path, **_: io.StringIO(json.dumps(files[Path(path).name])), create=True),
            patch.object(Path, "is_file", return_value=True),
            patch(f"{module}.run_gh_api", side_effect=answers.get),
            patch(f"{module}.backfill_node_ids"),
            patch(f"{module}.update_comment_body", return_value="success") as update,
            patch(f"{module}.submit_review", return_value=True) as submit,
            patch("myk_pi_tools.pr.pr_review_store.store_pr_review") as store,
        ):
            code = run("/work/review.json", refined="/work/refined.json", request_changes=True)
        return code, update, submit, store

    def test_accepted_texts_are_updated_submitted_and_stored(self) -> None:
        code, update, submit, store = self._run({"2": "new 2", "summary": "Fix `a`"})
        assert code == 0
        update.assert_called_once_with("N2", "new 2")
        submit.assert_called_once_with("o", "r", 5, 7, "REQUEST_CHANGES", "Fix `a`")
        assert [row["body"] for row in store.call_args.args[3]] == ["old 1", "new 2"]
        assert store.call_args.kwargs == {"head_sha": "abc", "author": "dev"}

    def test_a_wrong_number_submits_nothing(self) -> None:
        code, update, submit, _store = self._run({"1": "new", "3": "?"})
        assert code == 1
        update.assert_not_called()
        submit.assert_not_called()

    def test_a_review_without_comments_is_submitted_but_not_stored_with_a_guessed_commit(self) -> None:
        code, _update, submit, store = self._run({"summary": "Wrong approach"}, comments=0, commit=None)
        assert code == 0
        submit.assert_called_once_with("o", "r", 5, 7, "REQUEST_CHANGES", "Wrong approach")
        store.assert_not_called()


def test_the_line_of_a_pending_comment_comes_from_its_hunk() -> None:
    hunk = "@@ -10,4 +20,5 @@ def f():\n a\n-b\n+c\n+d"
    assert _commented_line(hunk) == 22
    assert _commented_line("@@ -10,4 +20,5 @@\n a\n+c\n-b\n\\ No newline at end of file") == 11
    assert _commented_line("@@ -0,0 +1 @@\n+a") == 1
    assert _commented_line("") is None
