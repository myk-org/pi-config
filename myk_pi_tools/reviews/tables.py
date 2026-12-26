"""Markdown tables of the review flow, so the model does not write them row by row."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from myk_pi_tools.reviews.status import deduplicate_comments, extract_summary
from myk_pi_tools.reviews.title_extraction import extract_finding_title

SOURCES = ("human", "qodo", "coderabbit")
_PRIORITY_ORDER = {"HIGH": 0, "MEDIUM": 1, "LOW": 2}


def _cell(value: object, limit: int = 160) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip().replace("|", "\\|")
    return text if len(text) <= limit else text[:limit].rstrip("\\ ") + "…"


def _table(headers: list[str], rows: list[list[str]]) -> str:
    lines = [headers, ["---"] * len(headers), *rows]
    return "\n".join(f"| {' | '.join(line)} |" for line in lines)


def _title(comment: dict[str, Any]) -> str:
    body = comment.get("body") or ""
    return _cell(comment.get("title") or extract_finding_title(body) or extract_summary(body, 120))


def _place(item: dict[str, Any]) -> tuple[str, str]:
    """File and line. A finding of the Qodo CLI has them only in its first reference, `path[10-20]`."""
    refs = item.get("evidence_refs") or [""]
    path, _, lines = str(refs[0]).partition("[")
    return _cell(item.get("path") or path), _cell(item.get("line") or lines.rstrip("]"))


def numbered_items(reviews: dict[str, Any]) -> list[tuple[int, str, dict[str, Any]]]:
    """Every fetched item with its number and source. The order depends on nothing that answering changes."""
    items = [
        (source, item)
        for source in SOURCES
        for item in sorted(reviews.get(source) or [], key=lambda c: _PRIORITY_ORDER.get(c.get("priority") or "", 3))
    ]
    return [(number, source, item) for number, (source, item) in enumerate(items, 1)]


def items_tables(reviews: dict[str, Any]) -> str:
    """Every fetched item, one table per source, with one number sequence for the user's choices."""
    parts: list[str] = []
    numbered = numbered_items(reviews)
    for source in SOURCES:
        items = [(number, item) for number, item_source, item in numbered if item_source == source]
        if not items:
            continue
        rows = []
        for number, item in items:
            status = "Pending"
            if item.get("is_auto_skipped"):
                reason = item.get("skip_reason") or item.get("reply")
                label = item.get("original_status") or item.get("attribution_status") or item.get("status") or "skipped"
                status = f"Auto-skipped ({label})" + (f": {reason}" if reason else "")
            rows.append([
                str(number),
                _cell(item.get("priority")),
                *_place(item),
                _title(item),
                _cell(status),
            ])
        skipped = sum(bool(c.get("is_auto_skipped")) for _, c in items)
        parts += [
            f"## Review Items: {source} ({len(items)} total, {skipped} auto-skipped)",
            _table(["#", "Priority", "File", "Line", "Summary", "Status"], rows),
        ]
    return "\n\n".join(parts) or "No review items."


def outcome_tables(comments: list[dict[str, Any]]) -> str:
    """What the review of a pull request ended with, from the rows that the review database has for it."""
    findings = deduplicate_comments([c for c in comments if c.get("type") != "qodo_reply"])
    tradeoffs = [c for c in findings if c.get("status") == "skipped"]
    remaining = [c for c in findings if c.get("status") not in ("addressed", "skipped")]
    parts: list[str] = []
    for heading, rows, last_column, empty in (
        ("Tradeoffs", tradeoffs, "Resolution", "All findings fixed with code changes."),
        ("Remaining Findings", remaining, "Why remaining", "All findings resolved."),
    ):
        body = _table(
            ["#", "Type", "File", "Finding", last_column],
            [
                [
                    str(number),
                    _cell(c.get("type") or c.get("source")),
                    _cell(c.get("path")),
                    _title(c),
                    _cell(c.get("reply") or c.get("skip_reason") or "no reply stored", 300),
                ]
                for number, c in enumerate(rows, 1)
            ],
        )
        parts += [f"## {heading} ({len(rows)})", body if rows else empty]
    return "\n\n".join(parts)


def print_items(json_path: Path) -> None:
    print(items_tables(json.loads(json_path.read_text(encoding="utf-8"))))


def print_outcome(pr_number: int) -> None:
    from myk_pi_tools.reviews.status import ReviewDB, get_project_root

    comments = ReviewDB(project_root=get_project_root()).get_pr_comments(pr_number)
    print(outcome_tables(comments) if comments else f"No review of PR {pr_number} is stored in this repository.")
