"""`reviews show`: nothing of a finding may get lost, and each is listed once."""

from __future__ import annotations

from myk_pi_tools.reviews.show import render_open


def test_open_findings_are_complete_and_listed_once() -> None:
    body = (
        "<!-- marker --><details><summary>Prompt</summary>Returns `x` &amp; List<int>, see <b>c.py</b>\n\n"
        "```suggestion\n<b>keep &amp; this</b>\n```\n</details>"
    )
    thread = {"thread_id": "T1", "path": "a.py", "line": 3, "body": "Bug one", "type": "qodo_bug", "priority": "HIGH"}
    text = render_open({
        "human": [
            {"path": "b.py", "line": 1, "end_line": 4, "body": body, "replies": [{"author": "dev", "body": "why?"}]}
        ],
        "qodo": [
            {
                **thread,
                "thread_id": None,
                "end_line": 9,
                "qodo_response": "still present",
                "evidence_refs": ["a.py[3-9]"],
            },
            thread,
            {"path": "c.py", "body": "Closed", "is_auto_skipped": True},
        ],
        "coderabbit": [],
    })
    assert text.startswith("2 open finding(s) of 4 item(s).")
    assert "## 1 — b.py:1-4" in text
    assert "Returns `x` & List<int>, see c.py\n\n```suggestion\n<b>keep &amp; this</b>\n```" in text
    assert "Reply of dev:\nwhy?" in text
    assert "## 2 — a.py:3" in text and "Also listed as 3" in text
    assert text.count("Bug one") == 1 and "still present" in text and "a.py[3-9]" in text
    assert "marker" not in text and "Closed" not in text
