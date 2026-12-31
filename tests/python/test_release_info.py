"""Tests for myk-pi-tools release info: git-log parsing and repo-local hook detection/reading."""

import os
from pathlib import Path

import pytest

from myk_pi_tools.release import info
from myk_pi_tools.release.info import (
    _detect_release_hooks,
    _parse_git_log,
    read_release_hook,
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


def test_pre_release_regular_file_present(tmp_path: Path) -> None:
    """A regular file at .pi/prompts/pre-release.md is present; post hook stays absent."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("pre", encoding="utf-8")

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "present"
    assert hooks.pre_release.resolved_path == ".pi/prompts/pre-release.md"
    assert hooks.pre_release.reason is None
    assert hooks.post_release.status == "absent"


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


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="os.mkfifo unavailable on this platform")
def test_fifo_at_hook_path_rejected(tmp_path: Path) -> None:
    """A non-regular file (FIFO) at the hook path is rejected as not a regular file."""
    repo = _make_repo(tmp_path)
    os.mkfifo(_hook_file(repo, "pre-release.md"))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.reason is not None and "not a regular file" in hooks.pre_release.reason


def test_read_release_hook_expected_sha256_mismatch_rejects(tmp_path: Path) -> None:
    """A mismatching expected_sha256 rejects the hook with a changed-since-approval reason."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("pre hook instructions", encoding="utf-8")

    payload = read_release_hook("pre", repo_root=repo, expected_sha256="0" * 64)

    assert payload["status"] == "rejected"
    assert payload["content"] is None
    reason = payload["reason"]
    assert isinstance(reason, str) and "changed since approval" in reason


def test_read_release_hook_rejects_oversized_file(tmp_path: Path) -> None:
    """A hook larger than _MAX_HOOK_BYTES is rejected without content."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_bytes(b"x" * (info._MAX_HOOK_BYTES + 1))

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "rejected"
    assert payload["content"] is None
    reason = payload["reason"]
    assert isinstance(reason, str) and "exceeds" in reason


def test_read_release_hook_rejects_serialized_json_overflow(tmp_path: Path) -> None:
    """A hook within the raw size limit is rejected when \\u0001 escaping overflows the JSON limit."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_bytes(b"\x01" * 10000)

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "rejected"
    assert payload["content"] is None
    reason = payload["reason"]
    assert isinstance(reason, str) and "serialized hook payload exceeds" in reason


def test_read_release_hook_rejects_configured_hook_without_dir_fd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reading a configured hook without dir_fd support fails closed with no content."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("pre hook instructions", encoding="utf-8")
    monkeypatch.setattr(os, "supports_dir_fd", set())

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "rejected"
    assert payload["content"] is None
    reason = payload["reason"]
    assert isinstance(reason, str) and "symlink-safe directory-descriptor open" in reason


def test_read_release_hook_reads_in_repo_symlink_content(tmp_path: Path) -> None:
    """An in-repo symlink hook is resolved and the target file's content returned."""
    repo = _make_repo(tmp_path)
    (repo / "scripts").mkdir()
    (repo / "scripts" / "pre.md").write_text("pre via symlink", encoding="utf-8")
    os.symlink("../../scripts/pre.md", _hook_file(repo, "pre-release.md"))

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "present"
    assert payload["resolved_path"] == "scripts/pre.md"
    assert payload["content"] == "pre via symlink"


def test_read_release_hook_rejects_escaping_symlink(tmp_path: Path) -> None:
    """A hook symlink escaping the repo root is rejected with no content."""
    repo = _make_repo(tmp_path)
    (tmp_path / "external.md").write_text("external", encoding="utf-8")
    os.symlink("../../../external.md", _hook_file(repo, "pre-release.md"))

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "rejected"
    assert payload["content"] is None
    reason = payload["reason"]
    assert isinstance(reason, str) and "escapes" in reason


def test_read_release_hook_rejects_invalid_utf8(tmp_path: Path) -> None:
    """A hook file with invalid UTF-8 bytes is rejected with no content."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_bytes(b"\xff\xfe invalid")

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "rejected"
    assert payload["content"] is None
    reason = payload["reason"]
    assert isinstance(reason, str) and "UTF-8" in reason


def test_read_release_hook_rejects_unresolvable_repo_root(monkeypatch: pytest.MonkeyPatch) -> None:
    """An unresolvable git root fails closed: the hook is rejected with no content."""
    monkeypatch.setattr(info, "_get_repo_root", lambda: None)

    payload = read_release_hook("pre")

    assert payload["status"] == "rejected"
    assert payload["content"] is None
