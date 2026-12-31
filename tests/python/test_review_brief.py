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
    monkeypatch.setattr(rb, "get_pr_info", lambda: ("example-org", "example-repo", "7"))
    monkeypatch.setenv("PI_REVIEW_BASE_BRANCH", "main")
    # Pi sets it for its agents, and one of them can run these tests.
    monkeypatch.delenv("PI_HAS_PR", raising=False)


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
    changes = rb.find_changes(Path("/p"), rb.PullRequest(), committed=True)
    assert changes.args == ["b" * 12, "HEAD"]
    assert changes.new_files == []


def test_unknown_base_is_an_error_and_not_another_base(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rb, "_git", _fake_git(BRANCH))
    with pytest.raises(rb.BriefError, match="Unknown base"):
        rb.find_changes(Path("/p"), rb.PullRequest(), base="relaese")


def test_what_does_not_fit_is_named_and_the_output_stays_below_the_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    diff = "diff --git a/a b/a\n+first\ndiff --git a/big b/big\n" + "+x\n" * 5000 + "diff --git a/c b/c\n+last\n"
    monkeypatch.setattr(rb, "_git", _fake_git({**BRANCH, "diff --name-only": "a\0big\0c\0", "diff --no-color": diff}))
    monkeypatch.setattr(rb, "rule_files", lambda _r, _c: [("AGENTS.md", "y" * 60_000), ("CONTEXT.md", "Terms.")])
    text = rb.build(Path("/p"))
    assert len(text.encode()) < rb.MAX_BYTES
    assert "Project rules: AGENTS.md\n\nToo long for here. Read the file." in text
    assert "Terms." in text
    assert "+first" in text
    assert "+last" in text
    assert "+x" not in text
    assert '- "big"' in text


def test_no_common_commit_is_an_error_and_not_a_diff_of_everything(monkeypatch: pytest.MonkeyPatch) -> None:
    answers = {key: value for key, value in BRANCH.items() if key != "merge-base"}
    monkeypatch.setattr(rb, "_git", _fake_git(answers))
    with pytest.raises(rb.BriefError, match="no common commit"):
        rb.find_changes(Path("/p"), rb.PullRequest())


def test_long_comments_do_not_push_the_changes_out_of_the_output(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rb, "_git", _fake_git(BRANCH))
    monkeypatch.setattr(Path, "read_text", lambda _self, **_options: "long comment\n" * 9000)
    text = rb.build(Path("/p"), context=Path("/p/context.md"))
    assert len(text.encode()) < rb.MAX_BYTES
    assert "Too long for here. Read /p/context.md" in text
    assert "+changed line" in text


def test_contents_of_a_tracked_secret_file_are_left_out(monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[tuple[str, ...]] = []
    answer = _fake_git({**BRANCH, "diff --name-only": "src/a.py\0deploy/.env\0"})

    def git(root: Path | None, *args: str) -> tuple[int, str, str]:
        asked.append(args)
        return answer(root, *args)

    monkeypatch.setattr(rb, "_git", git)
    text = rb.build(Path("/p"))
    diff = next(args for args in asked if args[:2] == ("diff", "--no-color"))
    assert ":(top,exclude,literal)deploy/.env" in diff
    assert '"deploy/.env"' in text


def _gh(asked: list[list[str]]) -> Callable[..., tuple[int, str, str]]:
    def gh(args: list[str], **_options: int) -> tuple[int, str, str]:
        asked.append(args)
        if args[0] == "issue":
            return 0, json.dumps({"title": "I", "body": "Done: x"}), ""
        pr = {
            "number": 7,
            "title": "T",
            "body": "Fixes #12, see #99",
            "baseRefName": "release",
            "closingIssuesReferences": [
                {"number": 5, "repository": {"name": "example-repo", "owner": {"login": "example-org"}}},
                {"number": 6, "repository": {"name": "other", "owner": {"login": "example-org"}}},
            ],
        }
        return 0, json.dumps(pr), ""

    return gh


def test_spec_reads_the_issues_the_pr_closes_where_the_pr_is(monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[list[str]] = []
    monkeypatch.setattr(rb, "run_gh", _gh(asked))
    text = "\n".join(rb.spec_parts(Path("/p"), rb.PullRequest()))
    # 99 is only mentioned; 6 is an issue of another repository.
    assert [call[2] for call in asked if call[0] == "issue"] == ["5", "12"]
    # A fork may have an issue with the same number.
    assert all(call[3:5] == ["-R", "example-org/example-repo"] for call in asked)
    assert "> Done: x" in text


def test_base_of_the_pr_is_used_when_nobody_names_one(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PI_REVIEW_BASE_BRANCH")
    monkeypatch.setattr(rb, "run_gh", _gh([]))
    release = "rev-parse --verify --quiet --end-of-options origin/release^{commit}"
    monkeypatch.setattr(rb, "_git", _fake_git({**BRANCH, release: "c" * 40}))
    assert "origin/release" in rb.find_changes(Path("/p"), rb.PullRequest()).scope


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
