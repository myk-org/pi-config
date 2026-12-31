"""Unit and transport behavior tests for the unified GitHub CLI adapter (issue #1361)."""

from __future__ import annotations

import json
import subprocess
from unittest.mock import patch

import pytest

from myk_pi_tools import github
from myk_pi_tools.reviews import pending_update

# ---------------------------------------------------------------------------
# merge_paginated_json & run_gh_api
# ---------------------------------------------------------------------------


def test_merge_paginated_json_merges_concatenated_arrays() -> None:
    raw = '[{"patch":"d[\\"a\\"][\\"b\\"]"}]\n[{"id":2}]'
    assert github.merge_paginated_json(raw) == [{"patch": 'd["a"]["b"]'}, {"id": 2}]
    assert github.merge_paginated_json("   \n\t ") == []


# ---------------------------------------------------------------------------
# GraphQL transport (partial data, non-string variables, errors, redaction)
# ---------------------------------------------------------------------------


def _gh_proc(stdout: str, returncode: int = 0, stderr: bytes = b"") -> subprocess.CompletedProcess[bytes]:
    return subprocess.CompletedProcess(["gh"], returncode, stdout=stdout.encode(), stderr=stderr)


def test_run_graphql_raw_preserves_partial_data_on_nonzero_exit() -> None:
    body = json.dumps({
        "data": {"addPullRequestReviewThreadReply": {"comment": {"id": "C1"}}, "resolveReviewThread": None},
        "errors": [{"message": "Forbidden"}],
    })
    proc = _gh_proc(f"HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{body}", 1, b"gh: Forbidden")
    with patch("myk_pi_tools.github.subprocess.run", return_value=proc):
        ok, data, err = github.run_graphql_raw("mutation { ... }", {"threadId": "T1"})

    assert ok is True
    assert data is not None
    assert data["data"]["addPullRequestReviewThreadReply"]["comment"]["id"] == "C1"
    assert "Forbidden" in err


def test_run_graphql_raw_error_output_is_stripped_and_redacted() -> None:
    # HTTP headers from a nonzero-error response never leak into the message.
    raw = (
        "HTTP/2.0 422 Unprocessable Entity\r\n"
        "Content-Type: application/json\r\n"
        "X-GitHub-Request-Id: req-999\r\n"
        "\r\n"
        '{"message":"Validation Failed"}'
    )
    proc = _gh_proc(raw, 1, b"gh: Validation Failed")
    with patch("myk_pi_tools.github.subprocess.run", return_value=proc):
        ok, data, err = github.run_graphql_raw("mutation { ... }", {})

    assert (ok, data) == (False, None)
    assert "HTTP/2.0" not in err
    assert "X-GitHub-Request-Id" not in err
    assert "Validation Failed" in err

    # Reflected GraphQL variables are redacted on nonzero exits too.
    review_text = "private-review-comment-body-secret"  # pragma: allowlist secret
    raw = f"HTTP/2.0 500 Internal Server Error\r\nContent-Type: text/plain\r\n\r\nreflected {review_text}"
    proc = _gh_proc(raw, 1, f"stderr {review_text}".encode())
    with patch("myk_pi_tools.github.subprocess.run", return_value=proc):
        ok, data, err = github.run_graphql_raw("mutation { ... }", {"id": "PRRC_1", "body": review_text})

    assert (ok, data) == (False, None)
    assert review_text not in err
    assert "[REDACTED]" in err


def test_run_graphql_redacts_secrets_when_variables_include_non_strings() -> None:
    secret = "super-secret-reply-value"  # pragma: allowlist secret
    raw = f"HTTP/2.0 200 OK\nContent-Type: text/plain\n\nreflected {secret}"
    with patch("myk_pi_tools.github.subprocess.run", return_value=_gh_proc(raw)):
        ok, err = github.run_graphql("query($pr: Int!, $body: String!) { ... }", {"pr": 42, "body": secret})

    assert ok is False
    assert isinstance(err, str)
    assert secret not in err
    assert "[REDACTED]" in err


# ---------------------------------------------------------------------------
# Caller transport behavior tests
# ---------------------------------------------------------------------------


def test_pending_update_comment_body_redacts_review_text_on_failure(capsys: pytest.CaptureFixture[str]) -> None:
    review_text = "sensitive-draft-review-comment"  # pragma: allowlist secret
    raw = f"HTTP/2.0 500 Error\r\nX-GitHub-Request-Id: req-1\r\n\r\nreflected {review_text}"
    proc = _gh_proc(raw, 1, b"gh: internal error")
    with patch("myk_pi_tools.github.subprocess.run", return_value=proc):
        assert pending_update.update_comment_body("PRRC_123", review_text) == "error"

    err = capsys.readouterr().err
    assert review_text not in err
    assert "HTTP/2.0" not in err
    assert "internal error" in err
