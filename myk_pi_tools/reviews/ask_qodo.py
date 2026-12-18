"""Ask Qodo a question and wait for reply.

Posts a comment using /qodo command with the question,
then waits up to 10 minutes for Qodo's reply.

Usage:
    myk-pi-tools reviews ask-qodo <question>
    myk-pi-tools reviews ask-qodo --pr <owner/repo> <pr_number> <question>
"""

from __future__ import annotations

import sys
import time
from datetime import UTC, datetime

from myk_pi_tools.github import get_pr_info, post_issue_comment, run_gh_api
from myk_pi_tools.logger import create_logger
from myk_pi_tools.reviews.constants import QODO_USERS
from myk_pi_tools.utils import print_stderr

log = create_logger(__name__)


def post_and_wait_for_qodo_reply(
    owner: str,
    repo: str,
    pr_number: str,
    message: str,
    match_lines: list[str],
    timeout: int = 600,
    poll_interval: int = 30,
    label: str = "ask-qodo",
) -> str:
    """Post a comment using /qodo command and wait for reply.

    Args:
        owner: Repository owner.
        repo: Repository name.
        pr_number: PR number.
        message: Full message body to post (should start with /qodo).
        match_lines: Lines to match in Qodo's reply (it quotes our message).
        timeout: Max wait time in seconds (default 600 = 10 min).
        poll_interval: Seconds between checks (default 30).
        label: Label for log messages.

    Returns:
        Qodo's reply body text, or empty string on timeout/failure.
    """
    post_time = datetime.now(UTC).isoformat()

    ok, _, err = post_issue_comment(owner, repo, pr_number, message, timeout=30)
    if ok:
        print_stderr(f"[{label}] Posted /qodo comment.")
    else:
        print_stderr(f"[{label}] Failed to post comment: {err}")
        return ""

    print_stderr(f"[{label}] Waiting for Qodo reply (up to {timeout // 60} min)...")
    start = time.time()
    while time.time() - start < timeout:
        time.sleep(poll_interval)
        try:
            endpoint = f"/repos/{owner}/{repo}/issues/{pr_number}/comments?per_page=100"
            comments = run_gh_api(endpoint, paginate=True)
            if not comments or not isinstance(comments, list):
                continue

            for comment in comments:
                author = comment.get("user", {}).get("login") if comment.get("user") else None
                if author not in QODO_USERS:
                    continue
                created = comment.get("created_at", "")
                if not created:
                    continue
                try:
                    created_dt = datetime.fromisoformat(created.replace("Z", "+00:00"))
                    post_dt = datetime.fromisoformat(post_time.replace("Z", "+00:00"))
                    if created_dt <= post_dt:
                        continue
                except (ValueError, TypeError):
                    continue
                body = comment.get("body", "")
                if all(line in body for line in match_lines):
                    print_stderr(f"[{label}] Received Qodo reply.")
                    return body
        except Exception as e:
            print_stderr(f"[{label}] Error checking for reply: {e}")

    print_stderr(f"[{label}] Timeout waiting for Qodo reply ({timeout // 60} min).")
    return ""


def ask_qodo(owner: str, repo: str, pr_number: str, question: str) -> str:
    """Post a question to Qodo and wait for reply."""
    message = f"/qodo {question}"
    match_lines = [line.strip() for line in question.strip().splitlines() if line.strip()]
    return post_and_wait_for_qodo_reply(
        owner,
        repo,
        pr_number,
        message,
        match_lines,
        label="ask-qodo",
    )


def _validate_pr_target(owner_repo: str, pr_number: str) -> tuple[str, str, str]:
    owner, sep, repo = owner_repo.partition("/")
    if not sep or not owner or not repo or "/" in repo:
        log.warning("Invalid --pr repository format: %r", owner_repo)
        print("Error: --pr repository must be in <owner/repo> format", file=sys.stderr)
        sys.exit(1)
    if not (pr_number.isascii() and pr_number.isdigit() and int(pr_number) > 0):
        log.warning("Invalid --pr number: %r", pr_number)
        print("Error: --pr number must be a positive integer", file=sys.stderr)
        sys.exit(1)
    return owner, repo, pr_number


def run(
    args: list[str],
    *,
    pr_target: tuple[str, str] | None = None,
    parse_pr_flag: bool = True,
) -> None:
    """Run the ask-qodo command.

    Args:
        args: Command line arguments. Last arg is the question.
              Optional: --pr owner/repo pr_number before the question.
        pr_target: Pre-parsed (owner/repo, pr_number) tuple from CLI options.
        parse_pr_flag: Whether to parse --pr and -h/--help flags from args.
    """
    if (not args and pr_target is None) or (parse_pr_flag and args and args[0] in ("-h", "--help")):
        print(__doc__ or "", file=sys.stderr)
        sys.exit(0)

    if pr_target is not None:
        owner_repo, pr_number = pr_target
        owner, repo, pr_number = _validate_pr_target(owner_repo, pr_number)
        question = " ".join(args)
    elif parse_pr_flag and "--pr" in args:
        pr_idx = args.index("--pr")
        if pr_idx + 2 >= len(args):
            log.warning("Invalid --pr usage: missing <owner/repo> <pr_number>")
            print("Error: --pr requires <owner/repo> <pr_number>", file=sys.stderr)
            sys.exit(1)
        owner, repo, pr_number = _validate_pr_target(args[pr_idx + 1], args[pr_idx + 2])
        # Question is everything except --pr and its args
        question_parts = args[:pr_idx] + args[pr_idx + 3 :]
        question = " ".join(question_parts)
    else:
        # Auto-detect PR from current branch
        owner, repo, pr_number = get_pr_info("")
        question = " ".join(args)

    if not question.strip():
        print("Error: question is required", file=sys.stderr)
        sys.exit(1)

    reply = ask_qodo(owner, repo, pr_number, question)
    print(reply)
    sys.exit(0 if reply else 1)
