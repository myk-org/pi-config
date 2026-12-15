"""Tests for myk-pi-tools release info: git-log parsing and repo-local hook detection/reading."""

import hashlib
import io
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest
from click.testing import CliRunner

from myk_pi_tools.release import info
from myk_pi_tools.release.commands import release as release_group
from myk_pi_tools.release.info import (
    Validations,
    _detect_release_hooks,
    _parse_git_log,
    get_release_info,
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


def test_detect_release_hooks_populates_size_bytes(tmp_path: Path) -> None:
    """A present hook reports the exact UTF-8 byte length of its content."""
    repo = _make_repo(tmp_path)
    raw = "pré hook".encode()  # 'é' is 2 bytes: byte length differs from char count
    _hook_file(repo, "pre-release.md").write_bytes(raw)

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.size_bytes == len(raw)


def test_detect_release_hooks_populates_sha256(tmp_path: Path) -> None:
    """A present hook reports the exact SHA-256 hex digest of its raw bytes."""
    repo = _make_repo(tmp_path)
    raw = b"pre hook"
    _hook_file(repo, "pre-release.md").write_bytes(raw)

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.sha256 == hashlib.sha256(raw).hexdigest()


def test_detect_release_hooks_rejects_oversized_file(tmp_path: Path) -> None:
    """A hook larger than _MAX_HOOK_BYTES is rejected with an exceeds reason."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_bytes(b"x" * (info._MAX_HOOK_BYTES + 1))

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    assert hooks.pre_release.reason is not None and "exceeds" in hooks.pre_release.reason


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


def test_dangling_prompts_parent_symlink_rejected_without_leaf_file(tmp_path: Path) -> None:
    """A dangling .pi/prompts symlink with no leaf file anywhere is rejected."""
    repo = _make_repo(tmp_path, with_prompts=False)
    (repo / ".pi").mkdir()
    os.symlink("missing-dir", repo / ".pi" / "prompts")

    hooks = _detect_release_hooks(repo)

    for hook in (hooks.pre_release, hooks.post_release):
        assert hook.status == "rejected"
        assert hook.reason == "dangling symlink"


def test_escaping_prompts_parent_symlink_rejected_without_leaf_file(tmp_path: Path) -> None:
    """A .pi/prompts symlink to an empty external dir with no leaf file is rejected as an escape."""
    repo = _make_repo(tmp_path, with_prompts=False)
    (repo / ".pi").mkdir()
    external = tmp_path / "external-prompts"
    external.mkdir()
    os.symlink(external, repo / ".pi" / "prompts")

    hooks = _detect_release_hooks(repo)

    for hook in (hooks.pre_release, hooks.post_release):
        assert hook.status == "rejected"
        assert hook.reason is not None and "escapes" in hook.reason


def test_regular_file_prompts_parent_rejected(tmp_path: Path) -> None:
    """A regular file at .pi/prompts is rejected with a not-a-directory reason."""
    repo = _make_repo(tmp_path, with_prompts=False)
    (repo / ".pi").mkdir()
    (repo / ".pi" / "prompts").write_text("not a directory", encoding="utf-8")

    hooks = _detect_release_hooks(repo)

    for hook in (hooks.pre_release, hooks.post_release):
        assert hook.status == "rejected"
        assert hook.reason is not None and "not a directory" in hook.reason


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


def test_detect_release_hooks_none_rejects_both_hooks() -> None:
    """A None repo root fails closed: both hooks rejected with the git-root reason."""
    hooks = _detect_release_hooks(None)

    for hook in (hooks.pre_release, hooks.post_release):
        assert hook.status == "rejected"
        assert hook.reason is not None and "git repository root" in hook.reason


def test_detect_release_hooks_missing_root_rejects_both_hooks(tmp_path: Path) -> None:
    """A non-existent repo root path fails closed: both hooks rejected."""
    hooks = _detect_release_hooks(tmp_path / "missing")

    for hook in (hooks.pre_release, hooks.post_release):
        assert hook.status == "rejected"
        assert hook.reason is not None and "git repository root" in hook.reason


@pytest.mark.skipif(
    not (hasattr(os, "O_PATH") or hasattr(os, "O_SEARCH")) or (hasattr(os, "geteuid") and os.geteuid() == 0),
    reason="requires O_PATH/O_SEARCH and non-root user",
)
def test_detect_release_hooks_allows_search_only_ancestor_directory(tmp_path: Path) -> None:
    """Hook detection still works when an ancestor is only traversable (0o111)."""
    parent = tmp_path / "search_only"
    repo = parent / "repo"
    (repo / ".pi" / "prompts").mkdir(parents=True)
    _hook_file(repo, "pre-release.md").write_text("pre check\n", encoding="utf-8")

    parent.chmod(0o111)
    try:
        hooks = _detect_release_hooks(repo)
    finally:
        parent.chmod(0o700)

    assert hooks.pre_release.status == "present"


def test_get_repo_root_preserves_trailing_space_in_directory_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A git root path ending in a space keeps the space (only newline/CR are stripped)."""
    spaced_dir = tmp_path / "repo "
    spaced_dir.mkdir()

    monkeypatch.setattr(
        info.subprocess, "run", lambda *_args, **_kwargs: SimpleNamespace(stdout=f"{spaced_dir}\n", returncode=0)
    )

    assert info._get_repo_root() == spaced_dir.resolve(strict=True)


def test_read_release_hook_returns_regular_file_content(tmp_path: Path) -> None:
    """A regular pre-release hook file is read and its content returned."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("pre hook instructions", encoding="utf-8")

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "present"
    assert payload["content"] == "pre hook instructions"


@pytest.mark.skipif(
    not (hasattr(os, "O_PATH") or hasattr(os, "O_SEARCH")) or (hasattr(os, "geteuid") and os.geteuid() == 0),
    reason="requires O_PATH/O_SEARCH and non-root user",
)
def test_read_release_hook_allows_search_only_ancestor_directory(tmp_path: Path) -> None:
    """Hook reading still works when an ancestor is only traversable (0o111)."""
    parent = tmp_path / "search_only"
    repo = parent / "repo"
    (repo / ".pi" / "prompts").mkdir(parents=True)
    _hook_file(repo, "pre-release.md").write_text("pre check\n", encoding="utf-8")

    parent.chmod(0o111)
    try:
        payload = read_release_hook("pre", repo_root=repo)
    finally:
        parent.chmod(0o700)

    assert payload["status"] == "present"
    assert payload["content"] == "pre check\n"


def test_read_release_hook_metadata_only_omits_content(tmp_path: Path) -> None:
    """metadata_only=True returns presence metadata without the hook content."""
    repo = _make_repo(tmp_path)
    content = "pre hook instructions"
    _hook_file(repo, "pre-release.md").write_text(content, encoding="utf-8")

    payload = read_release_hook("pre", repo_root=repo, metadata_only=True)

    assert payload["status"] == "present"
    assert payload["sha256"] == hashlib.sha256(content.encode("utf-8")).hexdigest()
    assert payload["size_bytes"] == len(content.encode("utf-8"))
    assert payload["content"] is None


def test_read_release_hook_expected_sha256_match_returns_content(tmp_path: Path) -> None:
    """A matching expected_sha256 returns the hook content."""
    repo = _make_repo(tmp_path)
    content = "pre hook instructions"
    _hook_file(repo, "pre-release.md").write_text(content, encoding="utf-8")
    actual_sha = hashlib.sha256(content.encode("utf-8")).hexdigest()

    payload = read_release_hook("pre", repo_root=repo, expected_sha256=actual_sha)

    assert payload["status"] == "present"
    assert payload["content"] == content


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


def test_read_release_hook_multilingual_payload_stays_within_json_limit(tmp_path: Path) -> None:
    """A ~20 KiB multilingual UTF-8 hook serializes unescaped instead of blowing past the JSON limit."""
    repo = _make_repo(tmp_path)
    unit = "🚀发布前检查"  # 19 raw UTF-8 bytes, but 42 bytes under ensure_ascii=True escaping
    content = unit * 1080  # 20520 raw bytes; ~45 KiB would exceed the limit if \u-escaped
    _hook_file(repo, "pre-release.md").write_text(content, encoding="utf-8")

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "present"
    assert payload["content"] == content
    assert len(json.dumps(payload, ensure_ascii=True).encode("utf-8")) > info._MAX_HOOK_JSON_BYTES
    serialized = info._serialize_hook_payload(payload)
    assert "🚀" in serialized
    assert len(serialized.encode("utf-8")) <= info._MAX_HOOK_JSON_BYTES


def test_read_release_hook_rejects_serialized_json_overflow(tmp_path: Path) -> None:
    """A hook within the raw size limit is rejected when \\u0001 escaping overflows the JSON limit."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_bytes(b"\x01" * 10000)

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "rejected"
    assert payload["content"] is None
    reason = payload["reason"]
    assert isinstance(reason, str) and "serialized hook payload exceeds" in reason


def test_detect_release_hooks_rejects_configured_hook_without_dir_fd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A configured hook is rejected when the platform lacks dir_fd support."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("pre hook instructions", encoding="utf-8")
    monkeypatch.setattr(os, "supports_dir_fd", set())

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "rejected"
    reason = hooks.pre_release.reason
    assert isinstance(reason, str) and "symlink-safe directory-descriptor open" in reason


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


def test_detect_release_hooks_keeps_absent_hook_nonblocking_without_dir_fd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Absent hooks stay non-blocking even without dir_fd support."""
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(os, "supports_dir_fd", set())

    hooks = _detect_release_hooks(repo)

    assert hooks.pre_release.status == "absent"
    assert hooks.post_release.status == "absent"


def test_run_read_hook_writes_utf8_bytes_on_cp1252_stdout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """run_read_hook writes UTF-8 JSON bytes even when stdout uses a non-UTF-8 codepage."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("🚀 release check\n", encoding="utf-8")
    monkeypatch.setattr(info, "_get_repo_root", lambda: repo)
    buffer = io.BytesIO()
    monkeypatch.setattr(sys, "stdout", io.TextIOWrapper(buffer, encoding="cp1252"))

    info.run_read_hook("pre")

    payload = json.loads(buffer.getvalue().decode("utf-8"))
    assert payload["content"] == "🚀 release check\n"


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


def test_read_release_hook_returns_absent_when_missing(tmp_path: Path) -> None:
    """A missing hook file yields absent status with no content."""
    repo = _make_repo(tmp_path)

    payload = read_release_hook("pre", repo_root=repo)

    assert payload["status"] == "absent"
    assert payload["content"] is None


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


def test_read_release_hook_cli_outputs_json(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`myk-pi-tools release read-hook pre` prints the hook payload as JSON."""
    repo = _make_repo(tmp_path)
    _hook_file(repo, "pre-release.md").write_text("pre hook instructions", encoding="utf-8")
    monkeypatch.setattr(info, "_get_repo_root", lambda: repo)

    result = CliRunner().invoke(release_group, ["read-hook", "pre"])

    assert result.exit_code == 0
    payload = json.loads(result.output)
    assert payload["status"] == "present"
    assert payload["content"] == "pre hook instructions"


def test_read_release_hook_cli_metadata_only_flag(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`read-hook pre --metadata-only` prints metadata JSON without content."""
    repo = _make_repo(tmp_path)
    content = "pre hook instructions"
    _hook_file(repo, "pre-release.md").write_text(content, encoding="utf-8")
    monkeypatch.setattr(info, "_get_repo_root", lambda: repo)

    result = CliRunner().invoke(release_group, ["read-hook", "pre", "--metadata-only"])

    assert result.exit_code == 0
    payload = json.loads(result.output)
    assert payload["status"] == "present"
    assert payload["content"] is None
    assert payload["sha256"] == hashlib.sha256(content.encode("utf-8")).hexdigest()


def test_read_release_hook_cli_expected_sha256_flag(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`read-hook pre --expected-sha256 <sha>` returns the content pinned to that digest."""
    repo = _make_repo(tmp_path)
    content = "pre hook instructions"
    _hook_file(repo, "pre-release.md").write_text(content, encoding="utf-8")
    monkeypatch.setattr(info, "_get_repo_root", lambda: repo)
    actual_sha = hashlib.sha256(content.encode("utf-8")).hexdigest()

    result = CliRunner().invoke(release_group, ["read-hook", "pre", "--expected-sha256", actual_sha])

    assert result.exit_code == 0
    payload = json.loads(result.output)
    assert payload["status"] == "present"
    assert payload["content"] == content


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
