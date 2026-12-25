"""Tables of the review flow."""

from __future__ import annotations

from typing import Any

from myk_pi_tools.reviews.tables import items_tables, outcome_tables


def row(status: str, title: str = "Bug", reply: str = "", **extra: Any) -> dict[str, Any]:
    return {
        "source": "qodo",
        "type": "qodo_bug",
        "path": "a.py",
        "body": title,
        "status": status,
        "reply": reply,
        **extra,
    }


def test_items_are_numbered_over_all_sources_and_show_auto_skipped_ones() -> None:
    text = items_tables({
        "human": [{"priority": "LOW", "path": "a.py", "line": 3, "title": "a | b"}],
        "qodo": [
            {"priority": "LOW", "title": "small", "is_auto_skipped": True, "skip_reason": "style", "status": "skipped"},
            {"priority": "HIGH", "title": "big", "path": "", "evidence_refs": ["src/b.py[7-9]", "c.py[1]"]},
        ],
        "coderabbit": [],
    })
    assert [line for line in text.splitlines() if line.startswith(("## ", "| 1", "| 2", "| 3"))] == [
        "## Review Items: human (1 total, 0 auto-skipped)",
        "| 1 | LOW | a.py | 3 | a \\| b | Pending |",
        "## Review Items: qodo (2 total, 1 auto-skipped)",
        "| 2 | HIGH | src/b.py | 7-9 | big | Pending |",
        "| 3 | LOW |  |  | small | Auto-skipped (skipped): style |",
    ]


def test_outcome_keeps_how_a_finding_was_handled_when_it_came_up_again() -> None:
    text = outcome_tables([
        row("addressed", "Fixed one", "Fixed in abc"),
        row("skipped", "Fixed one", "Auto-skipped (addressed): Fixed in abc"),
        row("skipped", "By design", "Wanted by #5"),
        row("skipped", "By design"),
        row("skipped", "Only a repeat is stored", "Auto-skipped (addressed): Fixed before"),
        row("skipped", "Fixed, seen by the CLI", "Qodo CLI: finding closed (implemented)"),
        row("skipped", "Resolved on GitHub"),
        row("pending", "Open, then closed"),
        row("skipped", "Open, then closed"),
        row("not_addressed", "Still open", "Needs a decision"),
        row("skipped", "Still open", "Already replied, Qodo did not push back"),
        row("pending", "Nobody answered"),
        row("skipped", "Chatter", "context", type="qodo_reply"),
    ])
    assert text == "\n".join([
        "## Tradeoffs (1)",
        "",
        "| # | Type | File | Finding | Resolution |",
        "| --- | --- | --- | --- | --- |",
        "| 1 | qodo_bug | a.py | By design | Wanted by #5 |",
        "",
        "## Remaining Findings (2)",
        "",
        "| # | Type | File | Finding | Why remaining |",
        "| --- | --- | --- | --- | --- |",
        "| 1 | qodo_bug | a.py | Still open | Needs a decision |",
        "| 2 | qodo_bug | a.py | Nobody answered | no reply stored |",
    ])
