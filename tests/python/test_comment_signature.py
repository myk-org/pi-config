"""Tests for comment signature injection."""

from __future__ import annotations

from unittest.mock import patch

import pytest

from myk_pi_tools.comment_signature import append_signature


@pytest.fixture(autouse=True)
def _without_host_model(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep legacy cases independent of the caller's operation model."""
    monkeypatch.delenv("PI_MODEL", raising=False)


class TestAppendSignature:
    """Test append_signature function."""

    def test_appends_when_env_set(self) -> None:
        """Signature appended when PI_COMMENT_SIGNATURE is set."""
        with patch.dict("os.environ", {"PI_COMMENT_SIGNATURE": "Assisted-by: PI (test-model)"}):
            result = append_signature("Hello world")
        assert result == "Hello world\n\n---\n*Assisted-by: PI (test-model)*"

    def test_no_change_when_env_unset(self) -> None:
        """Body unchanged when PI_COMMENT_SIGNATURE is not set."""
        with patch.dict("os.environ", {}, clear=True):
            result = append_signature("Hello world")
        assert result == "Hello world"

    def test_body_with_existing_different_signature(self) -> None:
        """Preserve an existing valid footer even when the runtime model differs."""
        body = "Hello\n\n---\n*Assisted-by: PI (old-model)*"
        with patch.dict("os.environ", {"PI_COMMENT_SIGNATURE": "Assisted-by: PI (new-model)"}):
            result = append_signature(body)
        assert result == body
        assert result.count("*Assisted-by: PI (old-model)*") == 1

    def test_collapses_two_noncanonical_valid_signatures(self) -> None:
        """Keep the first noncanonical model, dropping the second signature."""
        body = "Summary\n*Assisted-by: PI (first-model)*\n*Assisted-by: PI (second-model)*"
        with patch.dict("os.environ", {"PI_COMMENT_SIGNATURE": "Assisted-by: PI (new-model)"}):
            result = append_signature(body)
        assert result == "Summary\n*Assisted-by: PI (first-model)*"
        assert result.count("*Assisted-by: PI (") == 1

    def test_preserves_unrelated_crlf_prose(self) -> None:
        """Appending a footer does not rewrite the user's line endings."""
        body = "First line\r\nSecond line\r\n"
        with patch.dict("os.environ", {"PI_COMMENT_SIGNATURE": "Assisted-by: PI (new-model)"}):
            result = append_signature(body)
        assert result == body + "\n\n---\n*Assisted-by: PI (new-model)*"

    def test_inline_example_does_not_prevent_runtime_signature(self) -> None:
        """Inline example prose remains intact and does not count as a footer."""
        body = "*Assisted-by: PI (old)* is an example"
        with patch.dict("os.environ", {"PI_COMMENT_SIGNATURE": "Assisted-by: PI (runtime)"}):
            result = append_signature(body)
        assert result == body + "\n\n---\n*Assisted-by: PI (runtime)*"

    def test_inline_example_is_not_removed_after_real_footer(self) -> None:
        """A prose example following a valid footer must survive normalization."""
        body = "*Assisted-by: PI (real)*\n*Assisted-by: PI (old)* is an example"
        with patch.dict("os.environ", {"PI_COMMENT_SIGNATURE": "Assisted-by: PI (runtime)"}):
            assert append_signature(body) == body

    def test_replaces_quoted_placeholder_without_separator(self) -> None:
        """Discard an unresolved noncanonical placeholder before signing."""
        body = "Summary\n*Assisted-by: PI ('\"${PI_MODEL:-unknown}\"')*"
        with patch.dict("os.environ", {"PI_COMMENT_SIGNATURE": "Assisted-by: PI (new-model)"}):
            result = append_signature(body)
        assert result == "Summary\n\n---\n*Assisted-by: PI (new-model)*"
        assert result.count("*Assisted-by: PI (") == 1

    def test_operation_model_without_cached_signature_does_not_enable_signing(self) -> None:
        """An operation model cannot turn on a disabled comment signature setting."""
        with patch.dict("os.environ", {"PI_MODEL": "child/model", "PI_PRIMARY_MODEL": "parent/model"}, clear=True):
            assert append_signature("Summary") == "Summary"

    def test_operation_model_replaces_existing_footer_without_changing_prose(self) -> None:
        """Replace stale standalone footers, but keep prose and line endings."""
        body = "First\r\nSecond\r\n\r\n---\r\n*Assisted-by: PI (session-model)*\r\nMore prose"
        with patch.dict(
            "os.environ",
            {
                "PI_COMMENT_SIGNATURE": "Assisted-by: PI (child/model)",
                "PI_MODEL": "child/model",
                "PI_PRIMARY_MODEL": "parent/model",
            },
        ):
            expected = body.replace("(session-model)", "(child/model)")
            assert append_signature(body) == expected
            assert append_signature(expected) == expected
