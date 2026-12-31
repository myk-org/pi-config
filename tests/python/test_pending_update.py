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


# ---------------------------------------------------------------------------
# run() integration tests — backfill is called & error message updated
# ---------------------------------------------------------------------------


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
