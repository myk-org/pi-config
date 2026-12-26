"""Review handler CLI commands."""

import sys
from pathlib import Path

import click

from myk_pi_tools.logger import create_logger

log = create_logger(__name__)


@click.group()
def reviews() -> None:
    """Review handling commands."""


@reviews.command("fetch")
@click.argument("review_url", required=False, default="")
@click.option(
    "--include-resolved", is_flag=True, default=False, help="Include resolved threads (with is_resolved field)"
)
@click.option("--user", default=None, help="Filter threads by author username")
@click.option("--output-dir", required=True, help="Directory for output JSON file")
@click.option(
    "--brief", is_flag=True, default=False, help="Print the path of the JSON file and the numbered tables of its items"
)
def reviews_fetch(
    review_url: str,
    include_resolved: bool,  # noqa: FBT001
    user: str | None,
    output_dir: str,
    brief: bool,  # noqa: FBT001
) -> None:
    """Fetch review threads from current PR.

    Fetches review threads from the current branch's PR
    and categorizes them by source (human, qodo, coderabbit).

    Saves output to <output-dir>/pr-<number>-reviews.json

    REVIEW_URL: Optional specific review URL for context
    (e.g., #pullrequestreview-XXX or #discussion_rXXX)
    """
    import json

    from myk_pi_tools.reviews.fetch import run

    result = run(review_url, include_resolved=include_resolved, user=user, output_dir=output_dir)
    if isinstance(result, dict):
        if brief:
            from myk_pi_tools.reviews.tables import items_tables

            print(f"JSON: {result['metadata']['json_path']}\n\n{items_tables(result)}")
        else:
            print(json.dumps(result, separators=(",", ":")))
        sys.exit(0)
    else:
        sys.exit(result)


@reviews.command("poll")
@click.argument("review_url", required=False, default="")
@click.option(
    "--source",
    type=click.Choice(["coderabbit", "qodo"]),
    default="coderabbit",
    help="Which reviewer to poll for (default: coderabbit)",
)
@click.option("--output-dir", required=True, help="Directory for output JSON file")
@click.option(
    "--exit-on-rate-limit",
    is_flag=True,
    default=False,
    help="Exit 0 with structured rate_limited JSON instead of sleeping when CodeRabbit is rate-limited",
)
@click.option(
    "--brief",
    is_flag=True,
    default=False,
    help="Print only the decision fields and the path of the JSON file, not every comment",
)
def reviews_poll(
    review_url: str,
    source: str,
    output_dir: str,
    exit_on_rate_limit: bool,  # noqa: FBT001
    brief: bool,  # noqa: FBT001
) -> None:
    """Poll for reviews until new actionable comments appear.

    Loops internally until something actionable happens, then returns
    the fetch JSON. Behavior depends on --source:

    - coderabbit: Checks approval, handles rate limits, triggers re-review
      (with --exit-on-rate-limit, exits 0 with rate_limited JSON instead of sleeping)
    - qodo: Fetches and checks for new Qodo comments (no rate limit handling)

    REVIEW_URL: Optional specific review URL for context
    (e.g., #pullrequestreview-XXX or #discussion_rXXX)
    """
    from myk_pi_tools.reviews.poll import run

    exit_code = run(
        review_url, source=source, output_dir=output_dir, exit_on_rate_limit=exit_on_rate_limit, brief=brief
    )
    sys.exit(exit_code)


@reviews.command("items")
@click.argument("json_path", type=click.Path(exists=True, dir_okay=False, path_type=Path))
def reviews_items(json_path: Path) -> None:
    """Print every fetched review item as Markdown tables, numbered for the user's choices.

    JSON_PATH: The file that `reviews fetch` wrote
    """
    from myk_pi_tools.reviews.tables import print_items

    print_items(json_path)


@reviews.command("show")
@click.argument("json_path", type=click.Path(exists=True, dir_okay=False, path_type=Path))
def reviews_show(json_path: Path) -> None:
    """Print every finding that still needs an answer in full, with its number for `reviews address`.

    JSON_PATH: The file that `reviews fetch` or `reviews poll` wrote
    """
    from myk_pi_tools.reviews.show import print_open

    print_open(json_path)


@reviews.command("outcome")
@click.argument("pr_number", type=int)
def reviews_outcome(pr_number: int) -> None:
    """Print how the review of a PR ended: findings answered without a code change, and open ones."""
    from myk_pi_tools.reviews.tables import print_outcome

    print_outcome(pr_number)


@reviews.command("waiver")
@click.argument("review_url", required=False, default="")
@click.option("--output-dir", required=True, help="Directory for the reviews JSON file")
def reviews_waiver(review_url: str, output_dir: str) -> None:
    """Check whether the review loop may end without a rate-limited CodeRabbit.

    Reads the PR freshly and prints JSON: `waive`, the `failed` checks, and the
    `next` step (exit, fix-coderabbit-findings, poll-qodo, wait-for-coderabbit).

    REVIEW_URL: Optional PR or review URL (default: the PR of the current branch)
    """
    from myk_pi_tools.reviews.waiver import run

    sys.exit(run(review_url, output_dir=output_dir))


@reviews.command("address")
@click.option("--json", "json_path", default=None, help="Reviews JSON (default: newest pr-*-reviews.json in .pi/tmp)")
@click.option(
    "--replies",
    default=None,
    help=(
        "Mapping file ('-' for stdin), one rule per line. Syntax: '<numbers> [status]|<reply>' "
        "(the numbers of `reviews items` or `reviews show`, like '1,3-5 skipped|<reply>'; the status "
        "replaces --set for them); '<path>:<line>|<reply>' (matches the "
        "finding's full [line, end_line] span); '<path>:<line>~<fragment>|<reply>' "
        "(discriminator — additionally requires the fragment in the finding's body; "
        "use when two findings' spans overlap at the same line); '<path>:*|<reply>' "
        "(every finding in that file gets the reply); '*|<reply>' (all pending findings). "
        "A finding whose span CONTAINS another finding's span matches only its own "
        "reported line. '#' comments and blank lines ignored."
    ),
)
@click.option(
    "--set",
    "set_status",
    type=click.Choice(["addressed", "skipped", "not_addressed", "failed"]),
    default="addressed",
    help="Target status for matched findings (default: addressed)",
)
def reviews_address(json_path: str | None, replies: str | None, set_status: str) -> None:
    """Apply replies/statuses to a fetched reviews JSON, then post and store.

    Loads the reviews JSON (default: newest pr-<N>-reviews.json in .pi/tmp),
    deduplicates thread + sticky findings by (path, finding title),
    applies replies from the mapping file, flips matching statuses, then
    runs 'reviews post' + 'reviews store' and prints a compact digest.

    Mapping rules match a finding's full [line, end_line] span. Nested
    findings (one span containing another) each match at their own reported
    line; co-located findings with overlapping spans are disambiguated with
    the '~<fragment>' discriminator. A rule matching 2+ distinct findings is
    rejected atomically — nothing posts; use '<path>:*' or '*' when the same
    reply fits all matched findings.
    """
    from myk_pi_tools.reviews.address import run

    log.info("reviews address: json=%s replies=%s set=%s", json_path, replies, set_status)
    sys.exit(run(json_path=json_path, replies_file=replies, set_status=set_status))


@reviews.command("post")
@click.argument("json_path")
def reviews_post(json_path: str) -> None:
    """Post replies and resolve review threads.

    Reads a JSON file created by 'reviews fetch' and processed by an AI handler,
    then posts replies and resolves threads based on status.

    Updates the JSON file with posted_at timestamps.

    JSON_PATH: Path to JSON file with review data
    """
    from myk_pi_tools.reviews.post import run

    run(json_path)


@reviews.command("pending-fetch")
@click.argument("pr_url")
@click.option("--output-dir", required=True, help="Directory for output JSON file")
@click.option("--show", is_flag=True, default=False, help="Also print the comments, numbered, with their code")
def reviews_pending_fetch(pr_url: str, output_dir: str, show: bool) -> None:  # noqa: FBT001
    """Fetch pending review comments from a PR.

    Fetches the authenticated user's PENDING review and its comments
    from a GitHub PR. Saves output to <output-dir>/pr-<number>-pending-review.json

    PR_URL: GitHub PR URL (e.g., https://github.com/owner/repo/pull/123)
    """
    from myk_pi_tools.reviews.pending_fetch import run

    exit_code = run(pr_url, output_dir=output_dir, show=show)
    sys.exit(exit_code)


@reviews.command("pending-update")
@click.argument("json_path")
@click.option("--submit", is_flag=True, help="Submit the review after updating comments")
@click.option(
    "--refined",
    default=None,
    help='File with the accepted texts: {"<comment number>": "<text>", "summary": "<review summary>"}',
)
@click.option(
    "--request-changes",
    is_flag=True,
    default=False,
    help="Submit the review with 'Request changes' and store its comments for later reviews",
)
def reviews_pending_update(
    json_path: str,
    submit: bool,  # noqa: FBT001
    refined: str | None,
    request_changes: bool,  # noqa: FBT001
) -> None:
    """Update pending review comments and optionally submit.

    Reads a JSON file created by 'reviews pending-fetch' and refined by an AI,
    then updates accepted comment bodies and optionally submits the review.

    JSON_PATH: Path to JSON file with pending review data
    """
    from myk_pi_tools.reviews.pending_update import run

    exit_code = run(json_path, submit=submit, refined=refined, request_changes=request_changes)
    sys.exit(exit_code)


@reviews.command("status")
@click.option("--pr", type=int, default=None, help="PR number (default: auto-detect from current branch)")
@click.option("--output-dir", required=True, help="Directory for output HTML report")
def reviews_status(pr: int | None, output_dir: str) -> None:
    """Show review status for current PR.

    Queries the reviews database and displays all comments across all
    review cycles. Outputs a TUI table and generates an HTML report.
    """
    from myk_pi_tools.reviews.status import run

    run(pr_number=pr, output_dir=output_dir)


@reviews.command("ask-qodo")
@click.option(
    "--pr",
    "pr_target",
    nargs=2,
    type=(str, str),
    default=None,
    metavar="<owner/repo> <pr_number>",
    help="Target PR as <owner/repo> <pr_number> (default: auto-detect from current branch)",
)
@click.argument("args", nargs=-1)
def reviews_ask_qodo(pr_target: tuple[str, str] | None, args: tuple[str, ...]) -> None:
    """Ask Qodo a question about the current PR and wait for reply.

    Posts /qodo comment with your question, waits up to 10 min for reply.

    Usage:
        reviews ask-qodo "What specific edge cases are missing for finding 11?"
        reviews ask-qodo --pr owner/repo 559 "What edge cases are missing?"
    """
    from myk_pi_tools.reviews.ask_qodo import run

    log.info("reviews ask-qodo: pr=%s", pr_target)
    run(list(args), pr_target=pr_target, parse_pr_flag=False)


@reviews.command("store")
@click.argument("json_path")
def reviews_store(json_path: str) -> None:
    """Store completed review to database.

    Stores the completed review JSON to SQLite database for analytics.
    The database is stored at: <project-root>/.pi/data/reviews.db

    This command should run AFTER the review flow completes.
    The JSON file is deleted after successful storage.

    JSON_PATH: Path to the completed review JSON file
    """
    from myk_pi_tools.reviews.store import run

    run(json_path)


@reviews.command("store-session")
@click.argument("json_path")
def reviews_store_session(json_path: str) -> None:
    """Store Qodo review-session findings to database.

    Converts a `qodo read pr-review-session findings --json` output file into
    reviews DB rows (source=qodo, status from attribution_status, path/line
    from the inline GitHub comment when one exists), grouped by the commit
    each finding was raised on. Idempotent per finding UUID (node_id) —
    re-running skips findings already stored and REFRESHES the
    status/priority of stored ones whose attribution changed, so it is safe
    to run after every completed loop round (post mark-implemented, on a
    fresh fetch). Findings without an id are skipped (untrackable). The JSON
    file is NOT deleted.

    Run this when a pr-review-session loop converges (clean round).

    JSON_PATH: URL of the PR to read the session of, or a JSON file with the findings
    """
    from myk_pi_tools.reviews.store_session import run

    log.info("reviews store-session: json=%s", json_path)
    run(json_path)
