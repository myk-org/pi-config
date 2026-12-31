"""Tables of the review flow."""

from __future__ import annotations

from myk_pi_tools.reviews.tables import items_tables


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
