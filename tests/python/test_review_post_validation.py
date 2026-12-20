"""Tests for Qodo sticky finding post validation."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from unittest.mock import Mock

import pytest

from myk_pi_tools import github
from myk_pi_tools.reviews import post
from myk_pi_tools.reviews.post import is_linked_issue_spec_resolution, is_requirement_backed_skip


@pytest.mark.parametrize(
    "reply",
    [
        "Updated the issue spec in internal #782; this finding is resolved by that specification.",
        "The issue specification was updated: https://github.com/will/example/issues/782.",
    ],
)
def test_linked_issue_spec_resolution_accepts_explicit_completed_issue_reference(reply: str) -> None:
    """Completed affirmative updates with an allowed issue reference are accepted."""
    assert is_linked_issue_spec_resolution(reply)


@pytest.mark.parametrize(
    "reply",
    [
        "Updated the issue spec; this finding is resolved by that specification.",
        "By design; see #782.",
        "Updated the issue spec in internal issue 782.",
        "Updated the issue spec: https://github.com/myk-org/pi-config/pull/782.",
        "The issue spec was not updated; see internal #782.",
        "The issue spec will be updated in internal #782.",
        "The issue spec should be updated in internal #782.",
    ],
)
def test_linked_issue_spec_resolution_rejects_incomplete_or_unaffirmative_updates(reply: str) -> None:
    """Only affirmative, completed updates tied to an allowed issue are accepted."""
    assert not is_linked_issue_spec_resolution(reply)


@pytest.mark.parametrize(
    "reply",
    [
        "Skipped: this suggestion contradicts #1896 by restricting LAN access.",
        "Declined: implementing this conflicts with PR #1898.",
        "Skipped: conflicts with https://github.com/myk-org/pi-config/issues/1896.",
        "Skipped: would alter the intended behavior specified in https://github.com/myk-org/pi-config/pull/1898.",
        "Skipped: applying this suggestion would alter intended functionality against the explicit user requirement.",
        "Declined: contradicts the explicit maintainer requirement to honor configured LAN bind addresses.",
    ],
)
def test_requirement_backed_skip_accepts_concrete_requirement_conflict(reply: str) -> None:
    """Refusals citing a concrete requirement and stating a conflict are accepted."""
    assert is_requirement_backed_skip(reply)


@pytest.mark.parametrize(
    "reply",
    [
        "",
        "By design.",
        "Not applicable.",
        "Out of scope.",
        "Won't fix.",
        "By design; see #1896.",
        "Not applicable for PR #1898.",
        "Out of scope for https://github.com/myk-org/pi-config/issues/1896.",
        "Would alter intended behavior.",
        "This does not contradict #1896; skipping anyway.",
        "There is no conflict with #1896.",
        "The issue spec was not updated; see internal #782.",
    ],
)
def test_requirement_backed_skip_rejects_bare_or_negated_refusals(reply: str) -> None:
    """Bare skips, unlinked claims, and negated conflicts are rejected."""
    assert not is_requirement_backed_skip(reply)


def _write_sticky_review(tmp_path: Path, *, status: str, reply: str) -> Path:
    """Create one Qodo sticky finding for validation-path tests."""
    review_file = tmp_path / "reviews.json"
    review_file.write_text(
        json.dumps({
            "metadata": {"owner": "myk-org", "repo": "pi-config", "pr_number": "784"},
            "human": [],
            "qodo": [
                {
                    "thread_id": "thread-id",
                    "type": "qodo_finding",
                    "path": "myk_pi_tools/reviews/post.py",
                    "line": 615,
                    "status": status,
                    "reply": reply,
                }
            ],
            "coderabbit": [],
        }),
        encoding="utf-8",
    )
    return review_file


@pytest.mark.parametrize(
    ("response", "expected"),
    [
        (
            "HTTP/2.0 200 OK\r\nContent-Type: application/json\r\nX-GitHub-Request-Id: request-123\r\n\r\n",
            ("application/json", 0, "request-123", ""),
        ),
        (
            'HTTP/2.0 200 OK\nContent-Type: application/json\n\n{"data":',
            ("application/json", len(b'{"data":'), "unavailable", '{"data":'),
        ),
        (
            "HTTP/2.0 200 OK\nContent-Type: text/html\nX-Request-ID: request-456\n\n"
            '<html>upstream failure token="token secret" body="reply secret"</html>',
            ("text/html", 70, "request-456", "<html>upstream failure token=[REDACTED] body=[REDACTED]</html>"),
        ),
    ],
)
def test_run_graphql_returns_safe_diagnostics_for_unparseable_success_response(
    monkeypatch: pytest.MonkeyPatch, response: str, expected: tuple[str, int, str, str]
) -> None:
    """Successful but malformed API responses remain actionable and safe to retry."""
    run = Mock(return_value=subprocess.CompletedProcess(["gh"], 0, stdout=response, stderr=""))
    monkeypatch.setattr(github.subprocess, "run", run)

    success, error = post.run_graphql("query { viewer { login } }", {"body": "reply secret", "token": "token secret"})

    content_type, response_bytes, request_id, body_preview = expected
    assert not success
    assert isinstance(error, str)
    assert "Retryable GraphQL response parse failure" in error
    assert "endpoint=graphql method=POST status=200" in error
    assert f"content_type={content_type}" in error
    assert f"response_bytes={response_bytes}" in error
    assert f"request_id={request_id}" in error
    assert f"body_preview={body_preview!r}" in error
    assert "parser_stack=" in error
    assert "reply secret" not in error
    assert "token secret" not in error
    assert run.call_args.args[0] == ["gh", "api", "graphql", "--include", "--input", "-"]


def test_run_graphql_logs_failed_subprocess_at_error_with_safe_metadata(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Nonzero GraphQL subprocess results emit an error-level operational event."""
    monkeypatch.setattr(
        github.subprocess,
        "run",
        Mock(return_value=subprocess.CompletedProcess(["gh"], 1, stdout=b"response", stderr=b"failure")),
    )

    with caplog.at_level("DEBUG", logger="myk_pi_tools.github"):
        assert post.run_graphql("query", {}) == (False, "response\nfailure")

    record = next(record for record in caplog.records if record.message == "GraphQL request failed")
    assert record.levelname == "ERROR"
    assert {field: record.__dict__[field] for field in ("returncode", "response_bytes", "stderr_bytes")} == {
        "returncode": 1,
        "response_bytes": 8,
        "stderr_bytes": 7,
    }


def test_run_graphql_redacts_secret_crossing_preview_boundary(monkeypatch: pytest.MonkeyPatch) -> None:
    """Secrets are redacted before a bounded response preview is taken."""
    secret = "reply-secret-crossing-preview-boundary"  # pragma: allowlist secret
    response = f"HTTP/2.0 200 OK\nContent-Type: text/html\n\n{'x' * 990}{secret}"
    monkeypatch.setattr(
        github.subprocess,
        "run",
        Mock(return_value=subprocess.CompletedProcess(["gh"], 0, stdout=response, stderr="")),
    )

    success, error = post.run_graphql("query", {"body": secret})

    assert not success
    assert secret not in error
    assert secret[:10] not in error
    assert "[REDACTED]" in error


@pytest.mark.parametrize("field", ["access_token", "client_secret", "api_key"])
def test_run_graphql_redacts_common_response_secret_fields(monkeypatch: pytest.MonkeyPatch, field: str) -> None:
    """Response secret fields are redacted even when they were not request variables."""
    secret = "response-only-secret"  # pragma: allowlist secret
    response = f'HTTP/2.0 200 OK\nContent-Type: text/html\n\n<{field} value="{secret}">'
    monkeypatch.setattr(
        github.subprocess,
        "run",
        Mock(return_value=subprocess.CompletedProcess(["gh"], 0, stdout=response, stderr="")),
    )

    success, error = post.run_graphql("query", {})

    assert not success
    assert secret not in error
    assert "[REDACTED]" in error


def test_run_graphql_reports_raw_response_byte_length(monkeypatch: pytest.MonkeyPatch) -> None:
    """Diagnostics report the received bytes rather than decoded replacement characters."""
    response = b"HTTP/2.0 200 OK\r\nContent-Type: text/html\r\n\r\n\xff"
    monkeypatch.setattr(
        github.subprocess,
        "run",
        Mock(return_value=subprocess.CompletedProcess(["gh"], 0, stdout=response, stderr=b"")),
    )

    success, error = post.run_graphql("query", {})

    assert not success
    assert "response_bytes=1" in error


@pytest.mark.parametrize("line_ending", ["\n", "\r\n"])
def test_run_graphql_parses_valid_included_response(monkeypatch: pytest.MonkeyPatch, line_ending: str) -> None:
    """Headers from --include do not prevent valid GraphQL JSON from parsing."""
    response = (
        f"HTTP/2.0 200 OK{line_ending}Content-Type: application/json{line_ending}"
        f'{line_ending}{{"data": {{"ok": true}}}}'
    )
    monkeypatch.setattr(
        github.subprocess,
        "run",
        Mock(return_value=subprocess.CompletedProcess(["gh"], 0, stdout=response, stderr="")),
    )

    assert post.run_graphql("query", {}) == (True, {"data": {"ok": True}})


def test_split_http_response_selects_final_response_and_keeps_diagnosable_bodies() -> None:
    """Redirect headers use the final response; headerless and HTTP-like bodies stay bodies."""
    headers, body, status = github.split_http_response(
        "HTTP/1.1 302 Found\nLocation: https://api.github.com/graphql\n\n"
        "HTTP/2.0 200 OK\nContent-Type: application/json\n\n{}"
    )
    assert (headers, body, status) == ({"content-type": "application/json"}, "{}", "200")

    assert github.split_http_response("not json") == ({}, "not json", "unknown")

    http_like_body = "invalid\nHTTP/1.1 200 OK\nContent-Type: forged\n\nbody"
    headers, body, status = github.split_http_response(f"HTTP/2.0 200 OK\nContent-Type: text/plain\n\n{http_like_body}")
    assert (headers, body, status) == ({"content-type": "text/plain"}, http_like_body, "200")


def test_qodo_thread_reply_uses_operation_model_in_graphql(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """GraphQL Qodo replies replace stale session footers with the child model."""
    monkeypatch.setenv("PI_COMMENT_SIGNATURE", "Assisted-by: PI (session-model)")
    monkeypatch.setenv("PI_MODEL", "child/model")
    monkeypatch.setenv("PI_PRIMARY_MODEL", "parent/model")
    graphql = Mock(return_value=(True, {"data": {}}))
    monkeypatch.setattr(post, "run_graphql", graphql)
    body = "Fixed the Qodo finding.\r\n\r\n---\r\n*Assisted-by: PI (session-model)*"

    with caplog.at_level("DEBUG", logger="myk_pi_tools.reviews.post"):
        assert post.post_thread_reply("qodo-thread", body)

    query, variables = graphql.call_args.args
    assert "addPullRequestReviewThreadReply" in query
    assert variables == {
        "threadId": "qodo-thread",
        "body": body.replace("(session-model)", "(child/model)"),
    }
    assert any(record.message == "Prepared signed review thread reply" for record in caplog.records)


def test_run_allows_valid_linked_issue_spec_skip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A valid linked completed spec update passes validation and is posted."""
    review_file = _write_sticky_review(
        tmp_path,
        status="skipped",
        reply="Updated the issue spec in internal #782; this finding is resolved.",
    )
    post_body_comments = Mock(return_value=(1, [{"cat": "qodo", "idx": 0, "field": "posted_at", "ts": "now"}]))
    monkeypatch.setattr(post, "check_dependencies", lambda: None)
    monkeypatch.setattr(post, "post_body_comment_replies", post_body_comments)

    with pytest.raises(SystemExit, match="0"):
        post.run(str(review_file))

    post_body_comments.assert_called_once()


@pytest.mark.parametrize(
    "reply",
    [
        "Skipped: this suggestion contradicts #1896 by restricting LAN bind addresses.",
        "Skipped: conflicts with https://github.com/myk-org/pi-config/issues/1896.",
        "Skipped: would alter intended behavior against the explicit user requirement.",
    ],
)
def test_run_allows_valid_requirement_backed_sticky_skip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reply: str
) -> None:
    """A requirement-backed refusal passes Qodo sticky validation and is posted."""
    review_file = _write_sticky_review(tmp_path, status="skipped", reply=reply)
    post_body_comments = Mock(return_value=(1, [{"cat": "qodo", "idx": 0, "field": "posted_at", "ts": "now"}]))
    monkeypatch.setattr(post, "check_dependencies", lambda: None)
    monkeypatch.setattr(post, "post_body_comment_replies", post_body_comments)

    with pytest.raises(SystemExit, match="0"):
        post.run(str(review_file))

    post_body_comments.assert_called_once()


@pytest.mark.parametrize(
    ("status", "reply"),
    [
        ("skipped", "The issue spec was not updated; see internal #782."),
        ("skipped", "By design."),
        ("skipped", "Not applicable."),
        ("skipped", "Out of scope."),
        ("not_addressed", "Updated the issue spec in internal #782; this finding is resolved."),
    ],
)
def test_run_blocks_invalid_or_non_addressed_sticky_status(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: str, reply: str
) -> None:
    """Only a valid linked spec update or requirement-backed skip bypasses addressed sticky status."""
    review_file = _write_sticky_review(tmp_path, status=status, reply=reply)
    post_body_comments = Mock()
    monkeypatch.setattr(post, "check_dependencies", lambda: None)
    monkeypatch.setattr(post, "post_body_comment_replies", post_body_comments)

    with pytest.raises(SystemExit, match="1"):
        post.run(str(review_file))

    post_body_comments.assert_not_called()


def test_validate_reply_auto_skipped_exemptions() -> None:
    """Auto-skipped entries were never actionable: no reply is expected (#1035 reply loop).

    The exemption must not weaken real replies: a genuinely addressed or
    non-auto-skipped entry still needs one.
    """
    assert post.validate_reply("", "src/a.py", "skipped", auto_skipped=True) is None
    assert post.validate_reply("", "src/a.py", "pending") is None
    err = post.validate_reply("", "src/a.py", "skipped", auto_skipped=False)
    assert err is not None and "Empty reply" in err
    err = post.validate_reply("", "src/a.py", "addressed")
    assert err is not None and "Empty reply" in err


def _write_threaded_review(
    tmp_path: Path, *, status: str, auto_skipped: object, skip_reason: str = "", category: str = "human"
) -> Path:
    """Create one threaded (resolvable) non-sticky entry for post.run tests."""
    review_file = tmp_path / "threaded.json"
    review_file.write_text(
        json.dumps({
            "metadata": {"owner": "myk-org", "repo": "pi-config", "pr_number": "1037"},
            category: [
                {
                    "thread_id": "thread-id",
                    "type": "review_comment",
                    "path": "myk_pi_tools/reviews/post.py",
                    "line": 615,
                    "status": status,
                    "reply": "",
                    "skip_reason": skip_reason,
                    "is_auto_skipped": auto_skipped,
                }
            ],
        }),
        encoding="utf-8",
    )
    return review_file


def test_is_auto_skipped_requires_json_true() -> None:
    """Only a real JSON true buys the exemption (bool("false") is True)."""
    assert post._is_auto_skipped({"is_auto_skipped": "false"}) is False
    assert post._is_auto_skipped({"is_auto_skipped": True}) is True


@pytest.mark.parametrize("auto_skipped", ["false", 1])
def test_run_still_requires_a_reply_when_the_flag_is_not_json_true(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, auto_skipped: object
) -> None:
    """A thread without a real auto-skip flag still needs its reply."""
    review_file = _write_threaded_review(tmp_path, status="skipped", auto_skipped=auto_skipped)
    monkeypatch.setattr(post, "check_dependencies", lambda: None)

    with pytest.raises(SystemExit, match="1"):
        post.run(str(review_file))


def test_run_posts_no_generic_reply_for_a_threaded_auto_skipped_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Auto-skipped threads are never actionable: no fallback reply, no resolve."""
    review_file = _write_threaded_review(tmp_path, status="skipped", auto_skipped=True)
    post_thread_reply = Mock()
    resolve_thread = Mock()
    monkeypatch.setattr(post, "check_dependencies", lambda: None)
    monkeypatch.setattr(post, "post_thread_reply", post_thread_reply)
    monkeypatch.setattr(post, "resolve_thread", resolve_thread)

    with pytest.raises(SystemExit, match="0"):
        post.run(str(review_file))

    post_thread_reply.assert_not_called()
    resolve_thread.assert_not_called()


def test_run_still_posts_the_reason_for_a_dismissed_auto_skipped_thread(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A dismissed-thread match carries a real reason: it is posted and resolved."""
    review_file = _write_threaded_review(
        tmp_path,
        status="skipped",
        auto_skipped=True,
        skip_reason="duplicate of the guard in #1010",
        category="coderabbit",
    )
    post_thread_reply = Mock(return_value=True)
    resolve_thread = Mock(return_value=True)
    monkeypatch.setattr(post, "check_dependencies", lambda: None)
    monkeypatch.setattr(post, "post_thread_reply", post_thread_reply)
    monkeypatch.setattr(post, "resolve_thread", resolve_thread)

    with pytest.raises(SystemExit, match="0"):
        post.run(str(review_file))

    post_thread_reply.assert_called_once()
    assert "duplicate of the guard in #1010" in post_thread_reply.call_args.args[1]
    resolve_thread.assert_called_once()
