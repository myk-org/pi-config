"""Tests for _has_actionable_qodo_comments — pushback detection in poll loop."""

import json
from pathlib import Path
from typing import Any

import pytest

from myk_pi_tools.reviews.poll import _has_actionable_qodo_comments

NEW = {"status": "pending", "body": "New finding"}
REPLIED = {"already_replied": True, "status": "pending", "body": "Replied finding"}
SKIPPED = {"is_auto_skipped": True, "status": "skipped", "body": "Auto-skipped"}


@pytest.mark.parametrize(
    ("comments", "actionable"),
    [
        ([NEW], True),
        ([SKIPPED, REPLIED, NEW], True),
        ([SKIPPED, REPLIED], False),
        ([{**REPLIED, "qodo_response": ""}], False),
        ([{**REPLIED, "qodo_response": "Yes — finding 9 is addressed. Thanks for the fix."}], False),
        ([{**REPLIED, "qodo_response": "The issue is still present in the code."}], True),
        ([{**REPLIED, "qodo_response": "I disagree with this approach."}], True),
        ([{**REPLIED, "qodo_response": "This bug is not fixed."}], True),
    ],
)
def test_only_new_findings_and_pushback_are_actionable(
    tmp_path: Path, comments: list[dict[str, Any]], actionable: bool
) -> None:
    (tmp_path / "pr-99-reviews.json").write_text(json.dumps({"human": [], "qodo": comments, "coderabbit": []}))
    assert _has_actionable_qodo_comments("99", str(tmp_path)) is actionable


def test_missing_json_file_is_actionable(tmp_path: Path) -> None:
    assert _has_actionable_qodo_comments("99", str(tmp_path)) is True
