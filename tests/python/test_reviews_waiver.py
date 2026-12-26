"""When the review loop may leave a rate-limited CodeRabbit out."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

import pytest

from myk_pi_tools.coderabbit.rate_limit import RateLimitStatus
from myk_pi_tools.reviews import waiver
from myk_pi_tools.reviews.waiver import WaiverFacts, decide

REVIEWS: dict[str, Any] = {
    "metadata": {"json_path": "/work/reviews.json"},
    "coderabbit": [{"is_auto_skipped": True}],
    "qodo_cli_state": {"approved": True, "commit_sha": "head"},
}
ALL_GOOD = WaiverFacts(
    head_sha="head",
    merge_state="CLEAN",
    reviews=REVIEWS,
    unresolved_threads=0,
    rate_limit=RateLimitStatus(rate_limited=True, head_sha="head"),
)


def test_waives_only_when_every_check_holds() -> None:
    result = decide(ALL_GOOD)
    assert (result["waive"], result["next"], result["failed"]) == (True, "exit", [])


@pytest.mark.parametrize(
    ("change", "next_step", "failed"),
    [
        ({"reviews": {**REVIEWS, "coderabbit": [{}]}}, "fix-coderabbit-findings", "no_coderabbit_findings"),
        (
            {"reviews": {**REVIEWS, "qodo_cli_state": {"approved": True, "commit_sha": "old"}}},
            "poll-qodo",
            "qodo_approved_this_commit",
        ),
        # The sticky comment approved, but it does not name a commit.
        ({"reviews": {**REVIEWS, "approved": True, "qodo_cli_state": None}}, "poll-qodo", "qodo_approved_this_commit"),
        ({"unresolved_threads": 1}, "wait-for-coderabbit", "no_unresolved_bot_threads"),
        ({"unresolved_threads": None}, "wait-for-coderabbit", "no_unresolved_bot_threads"),
        ({"merge_state": "BLOCKED"}, "wait-for-coderabbit", "not_blocked"),
        ({"merge_state": "UNKNOWN"}, "wait-for-coderabbit", "not_blocked"),
        ({"rate_limit": None}, "wait-for-coderabbit", "coderabbit_rate_limited_on_this_commit"),
        (
            {"rate_limit": RateLimitStatus(rate_limited=True, head_sha="old")},
            "wait-for-coderabbit",
            "coderabbit_rate_limited_on_this_commit",
        ),
    ],
)
def test_does_not_waive_and_says_what_to_do(change: dict[str, Any], next_step: str, failed: str) -> None:
    result = decide(replace(ALL_GOOD, **change))
    assert (result["waive"], result["next"], result["failed"]) == (False, next_step, [failed])


def test_nothing_readable_waives_nothing() -> None:
    result = decide(WaiverFacts(None, None, None, None, None))
    assert (result["waive"], result["next"], len(result["failed"])) == (False, "wait-for-coderabbit", 5)


def test_open_bot_threads_are_counted_over_all_pages_or_not_at_all(monkeypatch: pytest.MonkeyPatch) -> None:
    def page(threads: list[tuple[bool, str | None]], cursor: str | None) -> dict[str, Any]:
        nodes = [
            {"isResolved": done, "comments": {"nodes": [{"author": login and {"login": login}}]}}
            for done, login in threads
        ]
        info = {"hasNextPage": cursor is not None, "endCursor": cursor}
        return {"data": {"repository": {"pullRequest": {"reviewThreads": {"pageInfo": info, "nodes": nodes}}}}}

    pages: dict[str | None, Any] = {
        None: page([(True, "coderabbitai"), (False, "coderabbitai"), (False, "dev")], "c1"),
        "c1": page([(False, "qodo-code-review"), (False, None)], None),
    }
    monkeypatch.setattr(waiver, "run_gh_graphql", lambda _query, variables: pages[variables["cursor"]])
    assert waiver._unresolved_threads("example-org", "example-repo", 1) == 2
    pages["c1"] = None
    assert waiver._unresolved_threads("example-org", "example-repo", 1) is None


def test_a_push_during_the_checks_waives_nothing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    head = "head"

    def threads(*_args: object) -> int:
        nonlocal head
        head = "pushed-meanwhile"
        return 0

    monkeypatch.setattr(waiver, "get_pr_info", lambda _url: ("example-org", "example-repo", "1"))
    monkeypatch.setattr(waiver, "_run_fetch_quiet", lambda _url, **_options: REVIEWS)
    monkeypatch.setattr(waiver, "detect_rate_limit", lambda _repo, _pr: (ALL_GOOD.rate_limit, None))
    monkeypatch.setattr(waiver, "_unresolved_threads", threads)
    monkeypatch.setattr(waiver, "_head_and_merge_state", lambda *_args: (head, "CLEAN"))
    assert waiver.run(output_dir="/work") == 0
    assert '"waive":false,"next":"poll-qodo"' in capsys.readouterr().out
