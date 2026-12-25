"""Release notes draft: grouping, version and compare link (no git, no network)."""

from __future__ import annotations

from typing import Any

import pytest

from myk_pi_tools.release import notes
from myk_pi_tools.release.notes import LogCommit, build_entries, bump_level, next_versions, parse_log


def commit(subject: str, body: str = "", pr: int | None = None, sha: str = "") -> LogCommit:
    return LogCommit(sha=sha or subject, subject=subject, body=body, pr=pr)


def test_one_entry_per_pull_request_with_the_section_of_its_most_important_commit() -> None:
    entries = build_entries([
        commit("fix: address the findings of the review of the export (#7)"),
        commit(
            "feat(export): add CSV export (#7)", "Adds a button.\n\nCloses: #5\nSigned-off-by: Dev <dev@example.com>"
        ),
        commit("docs: explain export (#7)"),
        commit("fix: keep order (#3) (#8)"),
        commit("chore: tidy", sha="0123456789ab"),
        commit("chore: bump version to 1.2.0 (#9)"),
    ])
    assert [(e.section, e.reference, e.text, e.body) for e in entries] == [
        (notes.FEATURES, "#7", "Add CSV export", "Adds a button."),
        (notes.FIXES, "#8", "Keep order", ""),
        (notes.MAINTENANCE, "01234567", "Tidy", ""),
    ]
    assert bump_level(entries) == "minor"


@pytest.mark.parametrize(
    "breaking",
    [commit("fix!: drop the old flag (#2)"), commit("fix: x (#2)", "Text.\n\nBREAKING CHANGE: the old flag is gone")],
)
def test_a_breaking_commit_makes_a_major_release(breaking: LogCommit) -> None:
    entries = build_entries([commit("feat: y (#2)"), breaking])
    assert [e.section for e in entries] == [notes.BREAKING]
    assert bump_level(entries) == "major"


def test_merge_commits_give_their_pull_request_to_the_commits_they_brought(monkeypatch: pytest.MonkeyPatch) -> None:
    def record(sha: str, parents: str, subject: str, files: str = "") -> str:
        return f"\x00{sha}\x1f{parents}\x1f{subject}\x1f\x1f\n\n{files}\n"

    log = (
        record("m1", "base b2", "Merge pull request #12 from dev/branch")
        + record("b2", "b1", "fix: second", "a.py\nb.py")
        + record("b1", "base", "feat: first", "a.py")
    )
    monkeypatch.setattr(notes, "run_git", lambda _root, args: "b2\nb1" if args[0] == "rev-list" else log)
    commits = notes.read_commits(None, "base")  # type: ignore[arg-type]
    assert [(c.sha, c.pr, c.files) for c in commits] == [
        ("m1", None, []),
        ("b2", 12, ["a.py", "b.py"]),
        ("b1", 12, ["a.py"]),
    ]
    assert [(e.reference, e.text) for e in build_entries(commits)] == [("#12", "First")]


def test_next_versions() -> None:
    assert next_versions("1.2.3") == {"major": "2.0.0", "minor": "1.3.0", "patch": "1.2.4"}
    assert next_versions("2.0.0-rc.1") == {"major": "2.0.0", "minor": "2.0.0", "patch": "2.0.0"}
    assert next_versions("2024a") == {}


@pytest.mark.parametrize(
    ("last_tag", "explicit", "tag", "compare"),
    [
        ("v1.2.3", None, "v1.3.0", "https://github.com/example-org/example-repo/compare/v1.2.3...v1.3.0"),
        ("v1.2.3", "5.0.0", "v5.0.0", "https://github.com/example-org/example-repo/compare/v1.2.3...v5.0.0"),
        (None, None, None, None),
    ],
)
def test_lockstep_notes(
    monkeypatch: pytest.MonkeyPatch, last_tag: str | None, explicit: str | None, tag: str | None, compare: str | None
) -> None:
    monkeypatch.setattr(notes, "_last_release_tag", lambda _root, _match: last_tag)
    monkeypatch.setattr(notes, "read_commits", lambda _root, _base: [commit("feat: x (#1)")])
    result: Any = notes.lockstep_notes(None, None, explicit, "example-org/example-repo")  # type: ignore[arg-type]
    package = result["packages"][0]
    assert (package["tag"], package["compare_url"]) == (tag, compare)
    assert ("compare" in package["draft"]) == bool(compare)


@pytest.mark.parametrize(
    ("tags", "base"),
    [
        ({"tool@1.0.0", "v1.0.0"}, "tool@1.0.0"),
        ({"v1.0.0"}, "v1.0.0"),
        ({"other@1.0.0"}, "abc123"),
        ({"late@1.0.0", "v1.0.0", "late"}, "abc123"),
    ],
)
def test_package_notes_use_only_their_own_commits_and_a_ref_that_exists(
    monkeypatch: pytest.MonkeyPatch, tags: set[str], base: str
) -> None:
    from myk_pi_tools.release.plan import PackagePlan, ReleasePlanner
    from myk_pi_tools.release.release_map import PackageEntry, ReleaseMap

    package = PackageEntry(name="tool", registry="pypi", version_files=("pyproject.toml",), paths=("tool/",))
    release_map = ReleaseMap(mode="scoped", packages=(package,), global_excludes=("tool/tests/",))
    planner = ReleasePlanner(None, release_map)  # type: ignore[arg-type]
    commits = [commit("fix: mine (#1)", sha="aaaa1"), commit("feat: other (#2)"), commit("feat: only a test (#3)")]
    for item, file in zip(commits, ["tool/a.py", "app/b.ts", "tool/tests/t.py"], strict=True):
        item.files = [file]
    monkeypatch.setattr(notes, "read_commits", lambda _root, _base: commits)
    # In the last case the repository tag was set after the first fix of the package.
    monkeypatch.setattr(notes, "run_git", lambda _root, _args: commits[0].sha if "late" in tags else "")
    plan = PackagePlan(name="tool", registry="pypi", affected=True, published_version="1.0.0", anchor="abc123")
    result: Any = notes._package_notes(planner, plan, tags, None, "example-org/example-repo")
    assert result["draft"].startswith(f"### {notes.FIXES}\n\n- **Mine** (#1)\n\n**Full Changelog**")
    assert result["compare_url"] == f"https://github.com/example-org/example-repo/compare/{base}...tool@1.0.1"


def test_a_reverted_change_is_not_released() -> None:
    feature = commit("feat: x (#1)", sha="aaaaaaaa1")
    revert = commit('Revert "feat: x (#1)" (#2)', "This reverts commit aaaaaaaa1.", sha="bbbbbbbb2")
    fix = commit("fix: y (#3)")
    entries = build_entries([revert, fix, feature])
    assert [e.reference for e in entries] == ["#3"]
    assert bump_level(entries) == "patch"
    by_number = commit('Revert "feat: x" (#2)', "Reverts example-org/example-repo#1")
    assert build_entries([by_number, feature]) == []
    # Reverting the revert brings the feature back.
    again = commit("feat: x again (#4)", "This reverts commit bbbbbbbb2.")
    assert [e.reference for e in build_entries([again, revert, feature])] == ["#1"]


def test_details_keep_the_explanation_of_every_commit() -> None:
    lead, other = commit("feat: x (#1)", "Lead text."), commit("fix: y (#1)", "Why it matters.")
    assert build_entries([other, lead])[0].body == "Lead text.\n\nWhy it matters."


def test_nothing_is_proposed_without_changes_since_the_last_tag(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(notes, "_last_release_tag", lambda _root, _match: "v1.2.3")
    monkeypatch.setattr(notes, "read_commits", lambda _root, _base: [])
    assert notes.lockstep_notes(None, None, None, "example-org/example-repo")["packages"] == []  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("remote", "slug"),
    [
        ("git@github.com:example-org/example-repo.git", "example-org/example-repo"),
        ("https://github.com/example-org/example-repo", "example-org/example-repo"),
        ("https://git.example.com/a/b.git", None),
    ],
)
def test_the_compare_link_does_not_disappear_when_gh_fails(
    monkeypatch: pytest.MonkeyPatch, remote: str, slug: str | None
) -> None:
    monkeypatch.setattr(notes, "_get_repo_and_default_branch", lambda _repo: (None, "main"))
    monkeypatch.setattr(notes, "run_git", lambda _root, _args: remote)
    if slug is None:
        with pytest.raises(RuntimeError, match="GitHub repository"):
            notes._repo_slug(None)  # type: ignore[arg-type]
    else:
        assert notes._repo_slug(None) == slug  # type: ignore[arg-type]


def test_parse_log_keeps_a_body_with_several_lines() -> None:
    parsed = parse_log("\x00a\x1fp\x1fs\x1fone\n\ntwo\n\x1f\n\nf.py\n")
    assert [(c.body, c.files) for c in parsed] == [("one\n\ntwo", ["f.py"])]
