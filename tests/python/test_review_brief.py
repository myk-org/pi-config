"""`pr review-brief`: what a reviewer would miss when the brief is wrong. Git and GitHub are replaced."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path

import pytest

from myk_pi_tools.pr import review_brief as rb

Git = Callable[..., tuple[int, str, str]]
_RULE_FILES = rb.rule_files  # the real one; the fixture replaces it


def _fake_git(answers: dict[str, str]) -> Git:
    """Answer a git call by the longest known beginning of its arguments; everything else fails."""

    def git(_root: Path | None, *args: str) -> tuple[int, str, str]:
        line = " ".join(args)
        for start in sorted(answers, key=len, reverse=True):
            if line.startswith(start):
                return 0, answers[start], ""
        return 1, "", "unknown"

    return git


BRANCH = {
    "rev-parse --verify --quiet --end-of-options origin/main^{commit}": "a" * 40,
    "merge-base": "b" * 40,
    "diff --name-only": "src/a.py\0",
    "diff --stat": " src/a.py | 2 +-",
    "diff --no-color": "+changed line",
    "ls-files --others": ".pi/tmp/job/output.log\0.trail/cache/a.md\0.pi/agents/own.md\0src/new.py\0",
}


@pytest.fixture(autouse=True)
def _no_store(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rb.pr_review_store, "has_history", lambda: False)
    monkeypatch.setattr(rb, "find_git_root", lambda _root: Path("/nowhere"))
    monkeypatch.setattr(rb, "rule_files", lambda _root, _changed: [("AGENTS.md", "Be exact.")])
    monkeypatch.setattr(rb, "new_file_text", lambda _root, path: f"text of {path}")
    monkeypatch.setenv("PI_REVIEW_BASE_BRANCH", "main")


def test_diff_starts_where_the_branch_left_and_names_untracked_files(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rb, "_git", _fake_git(BRANCH))
    text = rb.build(Path("/p"))
    # Against the tip of the base, work merged there meanwhile would look like removed by this branch.
    assert f"`git diff {'b' * 12}`" in text
    assert '- "src/new.py"' in text
    assert "text of src/new.py" in text
    # Files Pi writes while it works are nobody's change; an agent of the project is.
    assert ".pi/tmp" not in text
    assert ".trail" not in text
    assert ".pi/agents/own.md" in text
    assert "+changed line" in text
    assert "Be exact." in text


def test_committed_only_leaves_the_working_tree_out(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rb, "_git", _fake_git(BRANCH))
    changes = rb.find_changes(Path("/p"), committed=True)
    assert changes.args == ["b" * 12, "HEAD"]
    assert changes.new_files == []


def test_unknown_base_is_an_error_and_not_another_base(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rb, "_git", _fake_git(BRANCH))
    with pytest.raises(rb.BriefError, match="Unknown base"):
        rb.find_changes(Path("/p"), base="relaese")


def test_what_does_not_fit_is_named_and_the_output_stays_below_the_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rb, "_git", _fake_git({**BRANCH, "diff --no-color": "+x\n" * 5000}))
    monkeypatch.setattr(rb, "rule_files", lambda _r, _c: [("AGENTS.md", "y" * 60_000), ("CONTEXT.md", "Terms.")])
    text = rb.build(Path("/p"))
    assert len(text.encode()) < rb.MAX_BYTES
    assert "Project rules: AGENTS.md\n\nToo long for here; read it." in text
    assert "Terms." in text
    assert "Too long for here (5000 lines)" in text


def test_spec_reads_the_issues_the_pr_closes(monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[list[str]] = []

    def gh(args: list[str], **_options: int) -> tuple[int, str, str]:
        asked.append(args[:3])
        if args[0] == "pr":
            pr = {
                "number": 7,
                "title": "T",
                "body": "Fixes #12, see #99",
                "url": "https://github.com/example-org/example-repo/pull/7",
                "closingIssuesReferences": [
                    {"number": 5, "repository": {"name": "example-repo", "owner": {"login": "example-org"}}},
                    {"number": 6, "repository": {"name": "other", "owner": {"login": "example-org"}}},
                ],
            }
            return 0, json.dumps(pr), ""
        return 0, json.dumps({"title": "I", "body": "Done: x"}), ""

    monkeypatch.setattr(rb, "run_gh", gh)
    text = rb.spec_section(Path("/p"), True)
    # 99 is only mentioned; 6 is an issue of another repository.
    assert [call[2] for call in asked if call[0] == "issue"] == ["5", "12"]
    assert "> Done: x" in text


@pytest.mark.parametrize(
    ("branch", "issue"),
    [("fix/issue-12-login", 12), ("issue-12", 12), ("feat/12-login", 12), ("release-2-fixes", None), ("main", None)],
)
def test_issue_comes_from_the_branch_name(branch: str, issue: int | None) -> None:
    match = rb._BRANCH_ISSUE.search(branch)
    assert (int(match.group(1) or match.group(2)) if match else None) == issue


def test_rules_of_the_folders_above_the_changes(monkeypatch: pytest.MonkeyPatch) -> None:
    files = {"AGENTS.md": "root", "src/api/AGENTS.md": "api", "other/AGENTS.md": "other", "CLAUDE.md": "@AGENTS.md"}
    monkeypatch.setattr(rb, "_read_inside", lambda root, p: (root / p, files[p]) if p in files else None)
    found = _RULE_FILES(Path("/p"), ["src/api/a.py"])
    # Another folder's rules do not apply, and CLAUDE.md counts only without any AGENTS.md.
    assert [path for path, _text in found] == ["AGENTS.md", "src/api/AGENTS.md"]
