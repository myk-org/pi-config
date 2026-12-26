"""Release ship: the decisions and the order of the steps (git and gh are faked)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from myk_pi_tools.release import ship
from myk_pi_tools.release.create import ReleaseResult
from myk_pi_tools.release.ship import Release, ShipError, commit_message, next_step, parse_releases

OK = [{"name": "tests", "bucket": "pass"}]
PENDING = [{"name": "tests", "bucket": "pending"}]
FAILED = [{"name": "tests", "bucket": "fail"}]


@pytest.mark.parametrize(
    ("state", "status", "checks", "required", "expected"),
    [
        ("MERGED", "UNKNOWN", [], True, "done"),
        ("CLOSED", "CLEAN", OK, True, "fail: it was closed"),
        ("OPEN", "BLOCKED", PENDING, True, "wait"),
        ("OPEN", "UNSTABLE", OK, True, "merge"),
        ("OPEN", "UNSTABLE", PENDING, False, "wait"),
        ("OPEN", "UNSTABLE", FAILED, False, "fail: checks failed: tests"),
        ("OPEN", "BLOCKED", FAILED, True, "fail: checks failed: tests"),
        (
            "OPEN",
            "BLOCKED",
            [*FAILED, {"name": "tox", "bucket": "pending"}],
            True,
            "unsettled: checks failed: tests (not finished: tox)",
        ),
        ("OPEN", "BLOCKED", FAILED, False, "blocked"),
        ("OPEN", "BLOCKED", OK, True, "blocked"),
        ("OPEN", "BEHIND", OK, True, "update"),
        ("OPEN", "DIRTY", OK, True, "fail: it has conflicts"),
        ("OPEN", "UNKNOWN", OK, True, "wait"),
    ],
)
def test_next_step(state: str, status: str, checks: list[dict[str, str]], required: bool, expected: str) -> None:
    assert next_step({"state": state, "mergeStateStatus": status}, checks, required=required) == expected


def test_releases_are_one_per_repository_or_one_per_package(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Path, "is_file", lambda _self: True)
    assert [(r.name, r.version, r.title) for r in parse_releases(("a@1.2.0=a.md", "b@2.0.0=b.md"))] == [
        ("a", "1.2.0", "a 1.2.0"),
        ("b", "2.0.0", "b 2.0.0"),
    ]
    assert [(r.name, r.version, r.title) for r in parse_releases(("v1.2.0=n.md",))] == [(None, "1.2.0", "v1.2.0")]
    for wrong in [
        ("v1.2.0=n.md", "a@1.0.0=n.md"),
        ("a@1.0.0=n.md", "a@1.1.0=n.md"),
        ("v1.2.0",),
        ("--x=n.md",),
        ("a@1.0.0-rc.1=n.md",),
    ]:
        with pytest.raises(ShipError):
            parse_releases(wrong)


def test_the_trailer_is_added_only_when_one_is_configured() -> None:
    assert commit_message("chore: x", False, "m") == "chore: x"
    assert commit_message("chore: x", "Assisted-by", "m") == "chore: x\n\nAssisted-by: PI (m)"


@pytest.fixture
def world(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """A repository on ``main`` whose commands are recorded instead of run."""
    state: dict[str, Any] = {"calls": [], "fail": None, "views": [], "existing": set(), "clock": 0.0}
    state["title"] = "chore: bump version to 1.2.0"
    state["worktrees"] = "worktree /repo\nbranch refs/heads/main"

    def command(cmd: list[str], **_kwargs: object) -> tuple[int, str, str]:
        line = " ".join(cmd)
        state["calls"].append(line)
        if state["fail"] and state["fail"] in line:
            return 1, "", "boom"
        if "title,baseRefName" in line:
            return 0, json.dumps({"title": state["title"], "baseRefName": "main"}), ""
        if "pr view" in line:
            return 0, json.dumps(state["views"].pop(0)), ""
        if "pr checks" in line:
            return 0, json.dumps(OK), ""
        if "pr create" in line:
            return 0, "https://github.com/example-org/example-repo/pull/7", ""
        if "release view" in line:
            return (0, '{"url": "old"}', "") if cmd[3] in state["existing"] else (1, "", "release not found")
        return 0, "", ""

    def git(_root: Path, args: list[str], **_kwargs: object) -> str:
        code, out, err = command(["git", *args])
        if code:
            raise RuntimeError(err)
        if args == ["diff", "--name-only", "-z"]:
            return "pyproject.toml\0CHANGELOG.md\0"
        return {"branch": "main", "rev-parse": "sha0", "worktree": state["worktrees"]}.get(args[0], out)

    def create(_slug: str, tag: str, _notes: str, *, target: str, **_kwargs: object) -> ReleaseResult:
        state["calls"].append(f"create {tag} at {target}")
        return ReleaseResult(status="success", url=f"new-{tag}")

    def sleep(seconds: float) -> None:
        state["clock"] += seconds

    monkeypatch.setattr(ship, "run_command", command)
    monkeypatch.setattr(ship, "run_git", git)
    monkeypatch.setattr(ship, "create_release", create)
    monkeypatch.setattr(ship, "find_release_map", lambda _root: None)
    monkeypatch.setattr(ship, "_repo_slug", lambda _root: "example-org/example-repo")
    monkeypatch.setattr(ship, "bump_files", lambda *_args: ["pyproject.toml"])
    monkeypatch.setattr(ship.time, "sleep", sleep)
    monkeypatch.setattr(ship.time, "monotonic", lambda: state["clock"])
    monkeypatch.setattr("myk_pi_tools.settings.commands.get_setting", lambda *_args: False)
    return state


def _ship(result: dict[str, object], **kwargs: Any) -> None:
    ship.ship(Path("/repo"), [Release("v1.2.0", Path("n.md"), "1.2.0", None)], result, target="main", **kwargs)


def _position(calls: list[str], text: str) -> int:
    return next(i for i, line in enumerate(calls) if text in line)


def test_releases_the_merge_commit_after_the_merge(world: dict[str, Any]) -> None:
    world["views"] = [
        {"state": "OPEN", "mergeStateStatus": "UNKNOWN"},
        {"state": "OPEN", "mergeStateStatus": "CLEAN"},
        {"state": "MERGED", "mergeStateStatus": "UNKNOWN", "mergeCommit": {"oid": "sha1"}},
    ]
    result: dict[str, object] = {}
    _ship(result, include=("CHANGELOG.md",))
    calls = world["calls"]
    order = [
        "add -- pyproject.toml CHANGELOG.md",
        "commit --signoff",
        "push",
        "pr create",
        "pr merge 7",
        "pull",
        "create",
    ]
    positions = [_position(calls, text) for text in order[:-1]] + [calls.index("create v1.2.0 at sha1")]
    assert positions == sorted(positions)
    assert result["releases"] == [{"tag": "v1.2.0", "url": "new-v1.2.0"}]
    assert not any("--admin" in line for line in calls)


def test_a_failed_commit_leaves_the_checkout_as_it_was(world: dict[str, Any]) -> None:
    world["fail"] = "commit --signoff"
    with pytest.raises(ShipError, match="the commit failed"):
        _ship({}, include=("CHANGELOG.md",))
    calls = world["calls"]
    # The changelog text is the work of the caller, so only the version files are restored.
    assert "git checkout --quiet -- pyproject.toml" in calls
    assert calls[-2] == "git switch --quiet main"
    assert calls[-1].startswith("git branch --quiet -D chore/bump-version-1.2.0-")


def test_a_failed_push_keeps_the_commit_and_names_its_branch(world: dict[str, Any]) -> None:
    world["fail"] = "git push"
    with pytest.raises(ShipError, match=r"committed on chore/bump-version-1\.2\.0-\d+"):
        _ship({})
    assert not any(" -D " in line or "pr create" in line for line in world["calls"])


def test_a_pull_request_blocked_by_rules_stops_without_a_release(world: dict[str, Any]) -> None:
    world["views"] = [{"state": "OPEN", "mergeStateStatus": "BLOCKED"}] * 100
    result: dict[str, object] = {}
    with pytest.raises(ShipError, match="may need an approval"):
        _ship(result)
    assert result["pr"] == 7
    assert not any("pr merge" in line or line.startswith("create") for line in world["calls"])


def test_resuming_skips_the_bump_and_keeps_an_existing_release(world: dict[str, Any]) -> None:
    world["views"] = [{"state": "MERGED", "mergeStateStatus": "UNKNOWN", "mergeCommit": {"oid": "sha1"}}]
    world["existing"] = {"v1.2.0"}
    result: dict[str, object] = {}
    _ship(result, pr=7)
    assert result["releases"] == [{"tag": "v1.2.0", "url": "old"}]
    assert not any("commit" in line or line.startswith("create") for line in world["calls"])


def test_a_failed_bump_leaves_the_checkout_as_it_was(world: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    def fail(*_args: object) -> list[str]:
        raise ShipError("bump failed")

    monkeypatch.setattr(ship, "bump_files", fail)
    with pytest.raises(ShipError, match="bump failed"):
        _ship({}, include=("CHANGELOG.md",))
    assert world["calls"][-1] == "git checkout --quiet -- pyproject.toml"


def test_refuses_to_release_from_another_pull_request(world: dict[str, Any]) -> None:
    world["title"] = "feat: something else"
    with pytest.raises(ShipError, match="is not the bump of this release"):
        _ship({}, pr=7)
    assert not any("pr merge" in line or line.startswith("create") for line in world["calls"])


def test_never_pulls_into_another_branch(world: dict[str, Any]) -> None:
    world["worktrees"] = "worktree /repo\nbranch refs/heads/feature"
    world["views"] = [{"state": "MERGED", "mergeStateStatus": "UNKNOWN", "mergeCommit": {"oid": "sha1"}}]
    _ship({}, pr=7)
    assert "git fetch --quiet origin main:main" in world["calls"]
    assert not any("git pull" in line for line in world["calls"])


def test_an_unreadable_release_is_not_created_again(world: dict[str, Any]) -> None:
    world["views"] = [{"state": "MERGED", "mergeStateStatus": "UNKNOWN", "mergeCommit": {"oid": "sha1"}}]
    world["fail"] = "release view"
    with pytest.raises(ShipError, match="cannot tell whether release v1.2.0 exists"):
        _ship({}, pr=7)
