"""May the review loop end without CodeRabbit?

With both reviewers on, the loop may leave a rate-limited CodeRabbit out once
Qodo approved the current commit. This command checks everything that must hold
for it, freshly, and says what to do next. Read-only on GitHub.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from myk_pi_tools.coderabbit.rate_limit import RateLimitStatus, detect_rate_limit
from myk_pi_tools.github import get_pr_info, run_gh, run_gh_graphql
from myk_pi_tools.logger import create_logger
from myk_pi_tools.reviews.constants import CODERABBIT_USERS, QODO_USERS
from myk_pi_tools.reviews.poll import _run_fetch_quiet

log = create_logger(__name__)

_THREADS_QUERY = """
    query($owner: String!, $repo: String!, $pr: Int!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
            pullRequest(number: $pr) {
                reviewThreads(first: 100, after: $cursor) {
                    pageInfo { hasNextPage endCursor }
                    nodes { isResolved comments(first: 1) { nodes { author { login } } } }
                }
            }
        }
    }
"""


@dataclass(frozen=True)
class WaiverFacts:
    """What GitHub and Qodo say right now. None: could not be read."""

    head_sha: str | None
    merge_state: str | None
    reviews: dict[str, Any] | None
    unresolved_threads: int | None
    rate_limit: RateLimitStatus | None


def decide(facts: WaiverFacts) -> dict[str, Any]:
    """Check the facts. ``next`` says what the review loop does with the result."""
    reviews = facts.reviews or {}
    qodo = reviews.get("qodo_cli_state") or {}
    limit = facts.rate_limit
    open_coderabbit = [c for c in reviews.get("coderabbit", []) if not c.get("is_auto_skipped")]

    qodo_approved = bool(facts.head_sha and qodo.get("approved") is True and qodo.get("commit_sha") == facts.head_sha)
    checks = {
        "qodo_approved_this_commit": qodo_approved,
        "no_coderabbit_findings": facts.reviews is not None and not open_coderabbit,
        "no_unresolved_bot_threads": facts.unresolved_threads == 0,
        "coderabbit_rate_limited_on_this_commit": bool(
            limit and limit.rate_limited and facts.head_sha and limit.head_sha == facts.head_sha
        ),
        # An unknown state is not a pass: GitHub may still be computing it.
        "not_blocked": facts.merge_state not in (None, "UNKNOWN", "BLOCKED"),
    }
    waive = all(checks.values())
    if waive:
        next_step = "exit"
    elif open_coderabbit:
        next_step = "fix-coderabbit-findings"
    elif facts.reviews is not None and not qodo_approved:
        next_step = "poll-qodo"
    else:
        next_step = "wait-for-coderabbit"
    return {
        "waive": waive,
        "next": next_step,
        "failed": [name for name, ok in checks.items() if not ok],
        "head_sha": facts.head_sha,
        "merge_state": facts.merge_state,
        "unresolved_threads": facts.unresolved_threads,
        "json_path": reviews.get("metadata", {}).get("json_path"),
    }


def _opened_by_bot(thread: dict[str, Any]) -> bool:
    comments = thread["comments"]["nodes"]
    author = comments[0].get("author") if comments else None
    return author is not None and author["login"] in (*QODO_USERS, *CODERABBIT_USERS)


def _unresolved_threads(owner: str, repo: str, pr_number: int) -> int | None:
    """Open threads of the review bots, or None when a page could not be read.

    Threads of people stay open for them in the review loop, so they do not count.
    """
    count = 0
    cursor: str | None = None
    while True:
        result = run_gh_graphql(_THREADS_QUERY, {"owner": owner, "repo": repo, "pr": pr_number, "cursor": cursor})
        if not result or result.get("errors"):
            return None
        try:
            threads = result["data"]["repository"]["pullRequest"]["reviewThreads"]
            count += sum(not node["isResolved"] and _opened_by_bot(node) for node in threads["nodes"])
            if not threads["pageInfo"]["hasNextPage"]:
                return count
            cursor = threads["pageInfo"]["endCursor"]
        except (KeyError, TypeError):
            return None


def _head_and_merge_state(owner: str, repo: str, pr_number: int) -> tuple[str | None, str | None]:
    """The current commit and merge state. GitHub computes the state on demand, so an unknown one is read again."""
    head = state = None
    for attempt in range(3):
        if attempt:
            time.sleep(3)
        args = ["pr", "view", str(pr_number), "--repo", f"{owner}/{repo}", "--json", "headRefOid,mergeStateStatus"]
        code, stdout, stderr = run_gh(args)
        if code != 0:
            log.warning("could not read the pull request: %s", stderr.strip())
            return None, None
        data = json.loads(stdout)
        head, state = data.get("headRefOid"), data.get("mergeStateStatus")
        if state != "UNKNOWN":
            break
    return head, state


def run(review_url: str = "", *, output_dir: str) -> int:
    """Read everything now, print the decision as JSON, and return 0 also when CodeRabbit may not be left out."""
    owner, repo, number = get_pr_info(review_url)
    pr_number = int(number)
    # A folder of its own: a poll that still runs writes the same file name.
    reviews = _run_fetch_quiet(review_url, output_dir=str(Path(output_dir) / "waiver"))
    rate_limit, _error = detect_rate_limit(f"{owner}/{repo}", pr_number)
    unresolved_threads = _unresolved_threads(owner, repo, pr_number)
    # The head comes last: the answers above name their commit, so a push meanwhile fails the checks.
    head_sha, merge_state = _head_and_merge_state(owner, repo, pr_number)
    facts = WaiverFacts(
        head_sha=head_sha,
        merge_state=merge_state,
        reviews=reviews if isinstance(reviews, dict) else None,
        unresolved_threads=unresolved_threads,
        rate_limit=rate_limit,
    )
    print(json.dumps(decide(facts), separators=(",", ":")))
    return 0
