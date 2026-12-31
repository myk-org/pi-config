"""Tests for ask_qodo — post question to Qodo and wait for reply."""

from __future__ import annotations

from unittest.mock import patch

from click.testing import CliRunner

from myk_pi_tools.reviews.ask_qodo import ask_qodo
from myk_pi_tools.reviews.commands import reviews


class TestAskQodo:
    """Test the ask_qodo() function."""

    def test_success_returns_reply_body(self) -> None:
        """Posts comment, receives matching Qodo reply → returns reply body."""
        question = "What does this function do?"
        with (
            patch("subprocess.run") as mock_run,
            patch("myk_pi_tools.reviews.ask_qodo.run_gh_api") as mock_api,
            patch("myk_pi_tools.reviews.ask_qodo.time.sleep"),
        ):
            mock_run.return_value.returncode = 0
            mock_api.return_value = [
                {
                    "user": {"login": "qodo-code-review[bot]"},
                    "created_at": "2099-01-01T00:00:00Z",
                    "body": (
                        "> What does this function do?\n\nThis function processes input data and returns a result."
                    ),
                }
            ]
            result = ask_qodo("org", "repo", "42", question)

        assert "This function processes input data" in result
        assert "What does this function do?" in result

    def test_partial_match_skipped(self) -> None:
        """Reply missing some match lines is not accepted → timeout."""
        question = "Line one\nLine two"
        with (
            patch("subprocess.run") as mock_run,
            patch("myk_pi_tools.reviews.ask_qodo.run_gh_api") as mock_api,
            patch("myk_pi_tools.reviews.ask_qodo.time.sleep"),
            patch("myk_pi_tools.reviews.ask_qodo.time.time") as mock_time,
        ):
            mock_run.return_value.returncode = 0
            # Reply only contains Line one, not Line two
            mock_api.return_value = [
                {
                    "user": {"login": "qodo-code-review[bot]"},
                    "created_at": "2099-01-01T00:00:00Z",
                    "body": "> Line one\n\nSome answer without line two.",
                }
            ]
            mock_time.side_effect = [0, 0, 700]
            result = ask_qodo("org", "repo", "42", question)

        assert result == ""

    def test_ignores_non_qodo_comments(self) -> None:
        """Comments from other users are ignored."""
        with (
            patch("subprocess.run") as mock_run,
            patch("myk_pi_tools.reviews.ask_qodo.run_gh_api") as mock_api,
            patch("myk_pi_tools.reviews.ask_qodo.time.sleep"),
            patch("myk_pi_tools.reviews.ask_qodo.time.time") as mock_time,
        ):
            mock_run.return_value.returncode = 0
            mock_api.return_value = [
                {
                    "user": {"login": "some-other-bot"},
                    "created_at": "2099-01-01T00:00:00Z",
                    "body": "Hello?",
                }
            ]
            mock_time.side_effect = [0, 0, 700]
            result = ask_qodo("org", "repo", "42", "Hello?")

        assert result == ""

    def test_ignores_old_qodo_comments(self) -> None:
        """Qodo comments created before the post time are ignored."""
        with (
            patch("subprocess.run") as mock_run,
            patch("myk_pi_tools.reviews.ask_qodo.run_gh_api") as mock_api,
            patch("myk_pi_tools.reviews.ask_qodo.time.sleep"),
            patch("myk_pi_tools.reviews.ask_qodo.time.time") as mock_time,
        ):
            mock_run.return_value.returncode = 0
            # Comment created far in the past
            mock_api.return_value = [
                {
                    "user": {"login": "qodo-code-review[bot]"},
                    "created_at": "2000-01-01T00:00:00Z",
                    "body": "Hello?",
                }
            ]
            mock_time.side_effect = [0, 0, 700]
            result = ask_qodo("org", "repo", "42", "Hello?")

        assert result == ""


class TestAskQodoCli:
    """Test the 'reviews ask-qodo' Click CLI: --pr option parsing and validation."""

    def test_cli_literal_pr_token_after_double_dash_not_reparsed(self) -> None:
        """Tokens after -- stay question words, never reparsed as the --pr option."""
        with (
            patch("myk_pi_tools.reviews.ask_qodo.get_pr_info", return_value=("o", "r", "5")) as mock_info,
            patch("myk_pi_tools.reviews.ask_qodo.ask_qodo", return_value="reply") as mock_ask,
        ):
            result = CliRunner().invoke(reviews, ["ask-qodo", "--", "--pr", "token", "in", "question"])

        assert result.exit_code == 0
        mock_info.assert_called_once_with("")
        mock_ask.assert_called_once_with("o", "r", "5", "--pr token in question")
