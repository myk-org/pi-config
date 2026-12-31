"""Tests for qodo_parser dynamic type/category detection."""

from __future__ import annotations

import pytest

from myk_pi_tools.reviews.qodo_parser import parse_qodo_sticky_comment


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        (["🐞 Bug", "≡ Correctness"], [("Bug", "Correctness")]),
        (["🐞 Bug", "≡ Correctness", "HIGH"], [("Bug", "Correctness")]),
        (["📎 Requirement gap", "🌟 Quality"], [("Requirement gap", "Quality")]),
        (["🔥 New category", "⚡ Performance"], [("New category", "Performance")]),
        (["Custom type", "Custom category"], [("Custom type", "Custom category")]),
        (["🐞 Bug"], [("Bug", "")]),
        (["✓ Resolved", "🐞 Bug", "≡ Correctness"], []),
        (["✗ Dismissed", "📜 Skill insight", "▣ Testability"], []),
    ],
)
def test_type_and_category_of_open_findings(tags: list[str], expected: list[tuple[str, str]]) -> None:
    codes = " ".join(f"<code>{tag}</code>" for tag in tags)
    html = f"<h3>Code Review by Qodo</h3>\n<details><summary>  1.  <b>Title</b> {codes}</summary>\ndesc\n</details>"
    assert [(f["finding_type"], f["category"]) for f in parse_qodo_sticky_comment(html)] == expected
