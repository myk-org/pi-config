"""Deterministic finding-title extraction from raw review comment bodies.

Python port of the TypeScript ``extractFindingTitle`` in
``extensions/orchestrator/review-learning.ts`` — keep the two in sync.
Reviewer tools (Qodo, CodeRabbit) write a human-readable title as the first
meaningful line of a comment body, buried in badge images, HTML tags, and
Markdown emphasis. This module un-buries it so the reviews DB can store a
clean ``comments.title`` at store time (populated by
``myk_pi_tools.reviews.store``; historical rows are backfilled by the same
migration).

The raw ``body`` column is never modified — it stays the audit record of what
the reviewer actually said; ``title`` is a derived, re-backfillable column.
"""

from __future__ import annotations

import re

# Prompt-side body truncation per finding (mirrors the TS MAX_FINDING_BODY_CHARS).
MAX_FINDING_BODY_CHARS = 500
# Hard ceiling on an extracted title (mirrors the TS MAX_LESSON_CHARS).
MAX_TITLE_CHARS = 100

# Badge lines: shield <img>, markdown images, and bare URL lines.
_BADGE_LINE_RE = re.compile(r"^(?:<img\b|!\[[^\]]*\]\([^)]*\)|https?://\S+$)", re.IGNORECASE)

# Qodo inline label spans like <code>🐞 Bug</code> — dropped FIRST so their
# contents do not leak into the title.
_CODE_TAG_RE = re.compile(r"<code\b[^>]*>[\s\S]*?</code>", re.IGNORECASE)

# Remaining HTML tags.
_HTML_TAG_RE = re.compile(r"<[^>]+>")

# Leading list number ("1\. " / "1. ").
_LIST_NUMBER_RE = re.compile(r"^\d+\\?\.\s*")

# Markdown emphasis/fence chars — underscores are KEPT: identifiers use them.
_MARKDOWN_CHARS_RE = re.compile(r"[*`#>|]")

# Optional leading "<path>: " prefix on distilled/stored lesson lines.
_LEADING_PATH_PREFIX_RE = re.compile(r"^[\w./-]+\.[A-Za-z0-9]{1,8}:\s+")

# Conversational ack/reply meta-chatter that must never be stored or recalled
# as a technical review lesson (mirrors TS REVIEW_CHATTER_PATTERNS in
# extensions/orchestrator/review-learning.ts).
_REVIEW_CHATTER_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Conversational gratitude / LGTM openings
    re.compile(r"^(?:thanks|thank\s+you)(?:\s+(?:for|so\s+much|again))?\b", re.IGNORECASE),
    re.compile(
        r"^(?:lgtm|looks\s+good(?:\s+to\s+me)?|good\s+update|nice\s+work|great\s+work|appreciate\s+the\s+update)\b",
        re.IGNORECASE,
    ),
    # Meta-review status sentences referencing findings/changes being addressed
    re.compile(
        r"^(?:all\s+(?:active\s+|reported\s+|previous\s+)?findings?|findings?\s+#?\d[\d,\s&#and-]*)\s+"
        r"(?:is|are|was|were|has\s+been|have\s+been)\s+(?:now\s+)?(?:fully\s+|partially\s+)?(?:addressed|resolved|fixed)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"^the\s+(?:reported\s+|recent\s+|latest\s+|updated\s+)?changes?\s+"
        r"(?:fully\s+|partially\s+)?(?:address(?:es)?|resolv(?:e|es)|fix(?:es)?)\b",
        re.IGNORECASE,
    ),
    re.compile(r"^the\s+extraction\s+improves\b", re.IGNORECASE),
    re.compile(
        r"^(?:this\s+(?:update|change|pr|commit|revision|fix|refactor|extraction)|"
        r"the\s+(?:update|change|changes|pr|commit|revision|fix|refactor|extraction)|it)\b.{0,80}"
        r"\b(?:does\s+not|doesn't|did\s+not|didn't)\s+(?:fully\s+)?address\s+"
        r"(?:either\s+|any\s+|all\s+|the\s+)?(?:active\s+|reported\s+|open\s+)?findings?\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"^(?:findings?\s+#?\d[\d,\s&#and-]*|this\s+(?:finding|issue|comment|update|change|pr|commit|revision)|"
        r"the\s+(?:finding|issue|update|change|pr|commit|revision)|it)\b.{0,40}\bpartially\s+addressed\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"^partially\s+addressed(?:\s*[:—-]|(?:\s+(?:finding|in\s+commit|only)\b)|$)",
        re.IGNORECASE,
    ),
    re.compile(
        r"^(?:findings?\s+#?\d[\d,\s&#and-]*|this\s+(?:finding|issue|update|change|pr|commit|revision)|"
        r"the\s+(?:finding|issue|update|change|pr|commit|revision)|it)\b.{0,40}\bstill\s+needs?\s+direct\s+tests\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"^(?:no\s+(?:new|further|remaining|open)\s+(?:findings?|issues?)|no\s+issues?\s+found)\b",
        re.IGNORECASE,
    ),
)


def is_review_chatter(text: str | None) -> bool:
    """Return True when *text* is conversational review ack/reply meta-chatter."""
    if not isinstance(text, str):
        return False
    normalized = re.sub(r"\s+", " ", text).strip()
    if not normalized:
        return False
    candidates = [normalized]
    stripped = _LEADING_PATH_PREFIX_RE.sub("", normalized, count=1).strip()
    if stripped and stripped != normalized:
        candidates.append(stripped)
    return any(pattern.search(candidate) for candidate in candidates for pattern in _REVIEW_CHATTER_PATTERNS)


def extract_finding_title(body: str | None) -> str | None:
    """Extract the finding's title line from a raw review body.

    Deterministic, dependency-free. Returns the cleaned first meaningful
    line (≤ MAX_TITLE_CHARS), or None when no meaningful line exists or
    when the comment is conversational review chatter.
    """
    if not isinstance(body, str) or not body.strip():
        return None

    for raw_line in body[:MAX_FINDING_BODY_CHARS].split("\n"):
        line = raw_line.strip()
        if not line:
            continue
        if _BADGE_LINE_RE.match(line):
            continue
        line = _CODE_TAG_RE.sub(" ", line)
        line = _HTML_TAG_RE.sub(" ", line)
        line = _LIST_NUMBER_RE.sub("", line)
        line = _MARKDOWN_CHARS_RE.sub(" ", line)
        line = re.sub(r"\s+", " ", line).strip()
        if len(line) < 15:  # fragments, separators, leftovers
            continue
        if is_review_chatter(line):
            return None
        return line[:MAX_TITLE_CHARS]
    return None
