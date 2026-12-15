"""Tests for myk-pi-tools release info: git-log parsing and repo-local release hook detection."""

import os
from pathlib import Path
from typing import cast

import pytest

from myk_pi_tools.release import info
from myk_pi_tools.release.info import (
    Validations,
    _detect_release_hooks,
    _parse_git_log,
    get_release_info,
)


def _record(
    hash_full: str,
    short_hash: str,
    subject: str,
    author: str = "Test Author",
    date: str = "2026-08-17 19:00:00 +0300",
    body: str = "body text",
) -> str:
    return f"{hash_full}\x1f{short_hash}\x1f{subject}\x1f{author}\x1f{date}\x1f{body}"


def test_parse_git_log_strips_leading_newline_on_later_commits() -> None:
    """Git format inserts a newline after each NUL, which used to taint hash."""
    first = _record("aaa111aaa111", "aaa111a", "feat: first")  # pragma: allowlist secret
    second_hash = "bbb222bbb222"  # pragma: allowlist secret
    second = _record(second_hash, "bbb222b", "fix: second")
    commits = _parse_git_log(f"{first}\x00\n{second}\x00")
    assert commits[1].hash == second_hash


def test_parse_git_log_parses_two_nul_separated_records() -> None:
    first_hash = "aaa111aaa111"  # pragma: allowlist secret
    second_hash = "bbb222bbb222"  # pragma: allowlist secret
    first = _record(first_hash, "aaa111a", "feat: first")
    second = _record(second_hash, "bbb222b", "fix: second")
    commits = _parse_git_log(f"{first}\x00{second}\x00")
    assert [c.hash for c in commits] == [first_hash, second_hash]


def test_parse_git_log_collapses_body_whitespace() -> None:
    record = _record("abc123def456", "abc123d", "fix: spaces", body="line one\nline two")  # pragma: allowlist secret
    commits = _parse_git_log(f"{record}\x00")
    assert commits[0].body == "line one line two"


def _make_repo(tmp_path: Path, *, with_prompts: bool = True) -> Path:
    """Create a repo root under ``tmp_path``, optionally with ``.pi/prompts/``."""
    repo = tmp_path / "repo"
    repo.mkdir(parents=True)
    if with_prompts:
        (repo / ".pi" / "prompts").mkdir(parents=True)
    return repo


def _hook_file(repo: Path, name: str) -> Path:
    """Return the hook path ``repo/.pi/prompts/<name>``."""
    return repo / ".pi" / "prompts" / name


def _failed_validations() -> Validations:
    return Validations(
        on_target_branch=False,
        default_branch="main",
        current_branch="feature",
        working_tree_clean=True,
        dirty_files="",
        fetch_successful=True,
        synced_with_remote=True,
        unpushed_commits=0,
        behind_remote=0,
        all_passed=False,
    )


def _passed_validations() -> Validations:
    return Validations(
        on_target_branch=True,
        default_branch="main",
        current_branch="main",
        working_tree_clean=True,
        dirty_files="",
        fetch_successful=True,
        synced_with_remote=True,
        unpushed_commits=0,
        behind_remote=0,
        all_passed=True,
    )


def _patch_release_info_sources(monkeypatch: pytest.MonkeyPatch, repo_root: Path, validations: Validations) -> None:
    """Stub every external source ``get_release_info()`` reads from."""
    monkeypatch.setattr(info, "_check_dependencies", lambda: [])
    monkeypatch.setattr(info, "_get_repo_and_default_branch", lambda _repo: ("owner/repo", "main"))
    monkeypatch.setattr(info, "_get_current_branch", lambda: "main")
    monkeypatch.setattr(info, "_perform_validations", lambda *_args, **_kwargs: validations)
    monkeypatch.setattr(info, "_get_repo_root", lambda: repo_root)
    monkeypatch.setattr(info, "_get_last_tag", lambda _tag_match=None: "v1.0.0")
    monkeypatch.setattr(info, "_get_all_tags", lambda *_args, **_kwargs: ["v1.0.0"])
    monkeypatch.setattr(info, "_get_commits", lambda _last_tag: ([], False))


def test_hooks_absent_when_prompts_dir_missing(tmp_path: Path) -> None:
    """No .pi/prompts/ directory means both hooks are absent with no reason."""
    repo = _make_repo(tmp_path, with_prompts=False)

    hooks = _detect_release_hooks(repo)

    for hook in (hooks.pre_release, hooks.post_release):
        assert hook.status == "absent"
        assert hook.resolved_path is None
        assert hook.reason is None


def test_pre_release_regular_file_present(tmp_path: Path) -> None:
    """A regular file at .pi/prompts/pre-release.md is present; post hook stays absent."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("pre", encoding="utf-8")

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "present"
    assert hooks.pre_release.resolved_path == ".pi/prompts/pre-release.md"
    assert hooks.pre_release.reason is None
    assert hooks.post_release.status == "absent"


def test_post_release_regular_file_present(tmp_path: Path) -> None:
    """A regular file at .pi/prompts/post-release.md is present; pre hook stays absent."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "post-release.md").write_text("post", encoding="utf-8")

    hooks = _detect_release_hooks(repo)

    assert hooks.post_release.status == "present"
    assert hooks.post_release.resolved_path == ".pi/prompts/post-release.md"
    assert hooks.post_release.reason is None
    assert hooks.pre_release.status == "absent"


def test_in_repo_symlink_resolves_within_repo(tmp_path: Path) -> None:
    """A symlink to ../../scripts/pre.md resolves to the in-repo target path."""
    repo = _make_repo(tmp_path)
    (repo / "scripts").mkdir()
    (repo / "scripts" / "pre.md").write_text("pre", encoding="utf-8")
    os.symlink("../../scripts/pre.md", _hook_file(repo, "pre-release.md"))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "present"
    assert hooks.pre_release.resolved_path == "scripts/pre.md"


def test_symlink_escaping_repo_root_rejected(tmp_path: Path) -> None:
    """A symlink resolving outside the repo root is rejected with an escapes reason."""
    repo = _make_repo(tmp_path)
    (tmp_path / "external.md").write_text("external", encoding="utf-8")
    os.symlink("../../../external.md", _hook_file(repo, "pre-release.md"))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.resolved_path is None
    assert hooks.pre_release.reason is not None and "escapes" in hooks.pre_release.reason


def test_sibling_prefix_directory_escape_rejected(tmp_path: Path) -> None:
    """A sibling dir sharing the repo name prefix (repo-evil) must not pass an escape check."""
    repo = _make_repo(tmp_path)
    evil = tmp_path / "repo-evil"
    evil.mkdir()
    (evil / "pre-release.md").write_text("evil", encoding="utf-8")
    os.symlink("../../../repo-evil/pre-release.md", _hook_file(repo, "pre-release.md"))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.resolved_path is None
    assert hooks.pre_release.reason is not None and "escapes" in hooks.pre_release.reason


def test_intermediate_directory_symlink_escaping_rejected(tmp_path: Path) -> None:
    """.pi/prompts itself symlinked to an external dir is rejected before the hook is read."""
    repo = _make_repo(tmp_path, with_prompts=False)
    (repo / ".pi").mkdir()
    external = tmp_path / "external-prompts"
    external.mkdir()
    (external / "pre-release.md").write_text("pre", encoding="utf-8")
    os.symlink(external, repo / ".pi" / "prompts")

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.resolved_path is None
    assert hooks.pre_release.reason is not None and "escapes" in hooks.pre_release.reason


def test_dangling_symlink_inside_repo_rejected(tmp_path: Path) -> None:
    """A symlink to a missing in-repo target is rejected as a dangling symlink."""
    repo = _make_repo(tmp_path)
    os.symlink("missing.md", _hook_file(repo, "pre-release.md"))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.reason == "dangling symlink"


def test_dangling_symlink_escaping_repo_root_rejected(tmp_path: Path) -> None:
    """A symlink to a missing target outside the repo root is rejected as an escape."""
    repo = _make_repo(tmp_path)
    os.symlink("../../../missing.md", _hook_file(repo, "pre-release.md"))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.resolved_path is None
    assert hooks.pre_release.reason is not None and "escapes" in hooks.pre_release.reason


def test_symlink_loop_rejected(tmp_path: Path) -> None:
    """A self-referencing symlink is rejected with a loop reason."""
    repo = _make_repo(tmp_path)
    os.symlink("pre-release.md", _hook_file(repo, "pre-release.md"))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.reason is not None and "loop" in hooks.pre_release.reason


def test_directory_at_hook_path_rejected(tmp_path: Path) -> None:
    """A directory at the hook path is rejected with a directory reason."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").mkdir()

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.reason is not None and "directory" in hooks.pre_release.reason


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="os.mkfifo unavailable on this platform")
def test_fifo_at_hook_path_rejected(tmp_path: Path) -> None:
    """A non-regular file (FIFO) at the hook path is rejected as not a regular file."""
    repo = _make_repo(tmp_path)
    os.mkfifo(_hook_file(repo, "pre-release.md"))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.reason is not None and "not a regular file" in hooks.pre_release.reason


def test_detect_release_hooks_none_returns_absent() -> None:
    """A None repo root yields absent entries for both hooks with the default paths."""
    hooks = _detect_release_hooks(None)

    assert hooks.pre_release.path == ".pi/prompts/pre-release.md"
    assert hooks.pre_release.status == "absent"
    assert hooks.pre_release.resolved_path is None
    assert hooks.pre_release.reason is None
    assert hooks.post_release.path == ".pi/prompts/post-release.md"
    assert hooks.post_release.status == "absent"
    assert hooks.post_release.resolved_path is None
    assert hooks.post_release.reason is None


def test_get_release_info_populates_hooks_when_validations_fail(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hooks land in to_dict() on the early-return path when validations fail."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("pre", encoding="utf-8")
    _patch_release_info_sources(monkeypatch, repo, _failed_validations())

    result = get_release_info().to_dict()

    hooks_dict = cast("dict[str, dict[str, str | None]]", result["hooks"])
    assert hooks_dict["pre_release"]["status"] == "present"
    assert hooks_dict["pre_release"]["resolved_path"] == ".pi/prompts/pre-release.md"
    assert result["last_tag"] is None
    assert result["commits"] == []


def test_get_release_info_populates_hooks_when_validations_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hooks land in to_dict() on the full path when validations pass."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "post-release.md").write_text("post", encoding="utf-8")
    _patch_release_info_sources(monkeypatch, repo, _passed_validations())

    result = get_release_info().to_dict()

    hooks_dict = cast("dict[str, dict[str, str | None]]", result["hooks"])
    assert hooks_dict["post_release"]["status"] == "present"
    assert hooks_dict["post_release"]["resolved_path"] == ".pi/prompts/post-release.md"
    assert result["last_tag"] == "v1.0.0"
    assert result["all_tags"] == ["v1.0.0"]
