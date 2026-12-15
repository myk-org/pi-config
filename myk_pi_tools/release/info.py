"""Fetch release validation info and commits since last tag.

This module replicates the logic from get-release-info.sh.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, NoReturn

from myk_pi_tools.logger import create_logger
from myk_pi_tools.release._common import check_dependencies, run_subprocess

log = create_logger(__name__)
_VALID_REPO_RE = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
_HOOK_REL_PATHS: dict[str, str] = {
    "pre_release": ".pi/prompts/pre-release.md",
    "post_release": ".pi/prompts/post-release.md",
}
_HOOK_ALIASES: dict[Literal["pre", "post"], str] = {
    "pre": "pre_release",
    "post": "post_release",
}
_REPO_ROOT_ERROR = "could not resolve git repository root"
_MAX_HOOK_BYTES = 32 * 1024
_MAX_HOOK_JSON_BYTES = 40 * 1024


def _serialize_hook_payload(payload: dict[str, str | int | None]) -> str:
    """Serialize a release hook payload to compact UTF-8 JSON."""
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=False)


def _get_opened_fd_final_path(file_fd: int) -> Path | None:
    """Return the kernel-verified canonical path for an already-opened file descriptor."""
    if sys.platform == "win32":
        import ctypes
        import msvcrt

        try:
            handle = msvcrt.get_osfhandle(file_fd)
            get_final_path = ctypes.windll.kernel32.GetFinalPathNameByHandleW
            if hasattr(get_final_path, "argtypes"):
                get_final_path.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32]
                get_final_path.restype = ctypes.c_uint32
            size = int(get_final_path(handle, None, 0, 0))
            if size <= 0:
                return None
            buf = ctypes.create_unicode_buffer(size)
            written = int(get_final_path(handle, buf, size, 0))
            if written <= 0 or written >= size:
                return None
            path_str = buf.value
            if path_str.startswith("\\\\?\\UNC\\"):
                path_str = "\\\\" + path_str[8:]
            elif path_str.startswith("\\\\?\\"):
                path_str = path_str[4:]
            if not path_str:
                return None
            return Path(path_str).resolve(strict=True)
        except (OSError, RuntimeError, ValueError, TypeError, AttributeError, ctypes.ArgumentError):
            return None

    proc_fd = Path(f"/proc/self/fd/{file_fd}")
    try:
        if os.path.lexists(proc_fd):
            return proc_fd.resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    return None


class _HookReadRejected(Exception):
    """Raised when a validated hook cannot be safely opened and read."""


@dataclass
class Metadata:
    """Repository metadata."""

    owner: str
    repo: str
    current_branch: str
    default_branch: str

    def to_dict(self) -> dict[str, str]:
        """Convert to dictionary."""
        return {
            "owner": self.owner,
            "repo": self.repo,
            "current_branch": self.current_branch,
            "default_branch": self.default_branch,
        }


@dataclass
class Validations:
    """Release prerequisite validations."""

    on_target_branch: bool
    default_branch: str
    current_branch: str
    working_tree_clean: bool
    dirty_files: str
    fetch_successful: bool
    synced_with_remote: bool
    unpushed_commits: int
    behind_remote: int
    all_passed: bool

    def to_dict(self) -> dict[str, str | bool | int]:
        """Convert to dictionary."""
        return {
            "on_target_branch": self.on_target_branch,
            "default_branch": self.default_branch,
            "current_branch": self.current_branch,
            "working_tree_clean": self.working_tree_clean,
            "dirty_files": self.dirty_files,
            "fetch_successful": self.fetch_successful,
            "synced_with_remote": self.synced_with_remote,
            "unpushed_commits": self.unpushed_commits,
            "behind_remote": self.behind_remote,
            "all_passed": self.all_passed,
        }


@dataclass
class Commit:
    """A single commit."""

    hash: str
    short_hash: str
    subject: str
    body: str
    author: str
    date: str

    def to_dict(self) -> dict[str, str]:
        """Convert to dictionary."""
        return {
            "hash": self.hash,
            "short_hash": self.short_hash,
            "subject": self.subject,
            "body": self.body,
            "author": self.author,
            "date": self.date,
        }


@dataclass
class ReleaseHook:
    """Detection result for an optional repo-local release prompt hook."""

    path: str
    status: Literal["present", "absent", "rejected"]
    resolved_path: str | None = None
    reason: str | None = None
    size_bytes: int | None = None
    sha256: str | None = None

    def to_dict(self) -> dict[str, str | int | None]:
        """Convert to dictionary."""
        return {
            "path": self.path,
            "status": self.status,
            "resolved_path": self.resolved_path,
            "reason": self.reason,
            "size_bytes": self.size_bytes,
            "sha256": self.sha256,
        }


@dataclass
class ReleaseHooks:
    """Detected optional repo-local release prompt hooks."""

    pre_release: ReleaseHook
    post_release: ReleaseHook

    def to_dict(self) -> dict[str, dict[str, str | int | None]]:
        """Convert to dictionary."""
        return {
            "pre_release": self.pre_release.to_dict(),
            "post_release": self.post_release.to_dict(),
        }


def _empty_release_hooks() -> ReleaseHooks:
    """Return default absent entries for both release prompt hooks."""
    return ReleaseHooks(
        pre_release=ReleaseHook(path=_HOOK_REL_PATHS["pre_release"], status="absent"),
        post_release=ReleaseHook(path=_HOOK_REL_PATHS["post_release"], status="absent"),
    )


@dataclass
class ReleaseInfo:
    """Complete release information."""

    metadata: Metadata
    validations: Validations
    last_tag: str | None
    all_tags: list[str]
    commits: list[Commit]
    commit_count: int
    is_first_release: bool | None
    target_branch: str | None
    tag_match: str | None
    hooks: ReleaseHooks = field(default_factory=_empty_release_hooks)

    def to_dict(self) -> dict[str, object]:
        """Convert to dictionary for JSON output."""
        return {
            "metadata": self.metadata.to_dict(),
            "validations": self.validations.to_dict(),
            "last_tag": self.last_tag,
            "all_tags": self.all_tags,
            "commits": [c.to_dict() for c in self.commits],
            "commit_count": self.commit_count,
            "is_first_release": self.is_first_release,
            "target_branch": self.target_branch,
            "tag_match": self.tag_match,
            "hooks": self.hooks.to_dict(),
        }


def _run_command(cmd: list[str], capture_stderr: bool = False, timeout: int = 60) -> tuple[int, str]:
    """Run a command and return exit code and output."""
    code, stdout, stderr, err_kind = run_subprocess(cmd, timeout=timeout)
    if err_kind is not None:
        return 1, ""
    output = stderr if (capture_stderr and code != 0) else stdout
    return code, output


def _check_dependencies() -> list[str]:
    """Check for required dependencies."""
    return check_dependencies(("gh", "git"))


def _detect_repo(repo: str | None) -> str | None:
    """Detect repository from git context or use provided value."""
    if repo:
        return repo

    code, output = _run_command(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])
    if code == 0 and output:
        return output
    return None


def _get_current_branch() -> str:
    """Get the current git branch."""
    code, output = _run_command(["git", "rev-parse", "--abbrev-ref", "HEAD"])
    return output if code == 0 else ""


def _get_repo_root() -> Path | None:
    """Return the canonical git repository root, or None if unavailable."""
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError) as exc:
        log.warning("Could not determine git repository root: %s", exc)
        return None
    raw_output = result.stdout.removesuffix("\n").removesuffix("\r")
    if result.returncode != 0 or not raw_output:
        log.warning("Could not determine git repository root (code=%d)", result.returncode)
        return None
    try:
        return Path(raw_output).resolve(strict=True)
    except OSError as exc:
        log.warning("Could not resolve git repository root %r: %s", raw_output, exc)
        return None


def _detect_single_hook(canonical_root: Path, rel_path: str) -> ReleaseHook:
    """Inspect a single repo-local release hook path relative to canonical_root."""

    def _reject(reason: str) -> ReleaseHook:
        log.warning("Rejected release hook %s: %s", rel_path, reason)
        return ReleaseHook(path=rel_path, status="rejected", reason=reason)

    ancestor = canonical_root
    for part in Path(rel_path).parts[:-1]:
        ancestor = ancestor / part
        try:
            os.lstat(ancestor)
        except (FileNotFoundError, NotADirectoryError):
            return ReleaseHook(path=rel_path, status="absent")
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                return _reject("symlink loop")
            return _reject(f"cannot inspect hook path: {exc.strerror or exc}")

        try:
            resolved_ancestor = ancestor.resolve(strict=True)
        except FileNotFoundError:
            escapes = False
            try:
                escapes = not ancestor.resolve(strict=False).is_relative_to(canonical_root)
            except (OSError, RuntimeError):
                escapes = False
            return _reject("symlink escapes repository root" if escapes else "dangling symlink")
        except (OSError, RuntimeError) as exc:
            if isinstance(exc, RuntimeError) or getattr(exc, "errno", None) == errno.ELOOP:
                return _reject("symlink loop")
            return _reject(f"cannot resolve hook path: {exc}")

        if not resolved_ancestor.is_relative_to(canonical_root):
            return _reject("symlink escapes repository root")

        try:
            ancestor_st = os.stat(resolved_ancestor)
        except OSError as exc:
            return _reject(f"cannot inspect hook path: {exc.strerror or exc}")

        if not stat.S_ISDIR(ancestor_st.st_mode):
            return _reject("hook parent is not a directory")

    candidate = canonical_root / rel_path
    try:
        os.lstat(candidate)
    except (FileNotFoundError, NotADirectoryError):
        return ReleaseHook(path=rel_path, status="absent")
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return _reject("symlink loop")
        return _reject(f"cannot inspect hook path: {exc.strerror or exc}")

    try:
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError:
        escapes = False
        try:
            escapes = not candidate.resolve(strict=False).is_relative_to(canonical_root)
        except (OSError, RuntimeError):
            escapes = False
        return _reject("symlink escapes repository root" if escapes else "dangling symlink")
    except (OSError, RuntimeError) as exc:
        if isinstance(exc, RuntimeError) or getattr(exc, "errno", None) == errno.ELOOP:
            return _reject("symlink loop")
        return _reject(f"cannot resolve hook path: {exc}")

    if not resolved.is_relative_to(canonical_root):
        return _reject("symlink escapes repository root")

    try:
        st = os.stat(resolved)
    except OSError as exc:
        return _reject(f"cannot inspect hook path: {exc.strerror or exc}")

    if not stat.S_ISREG(st.st_mode):
        reason = "not a regular file (directory)" if stat.S_ISDIR(st.st_mode) else "not a regular file"
        return _reject(reason)

    resolved_rel = resolved.relative_to(canonical_root).as_posix()
    try:
        content, size_bytes, digest = _open_canonical_regular_file(canonical_root, resolved_rel)
    except _HookReadRejected as exc:
        return _reject(str(exc))

    hook = ReleaseHook(
        path=rel_path,
        status="present",
        resolved_path=resolved_rel,
        size_bytes=size_bytes,
        sha256=digest,
    )
    if len(_serialize_hook_payload({**hook.to_dict(), "content": content}).encode("utf-8")) > _MAX_HOOK_JSON_BYTES:
        return _reject(f"serialized hook payload exceeds {_MAX_HOOK_JSON_BYTES} byte limit")

    log.debug(
        "Detected release hook %s -> %s (%d bytes, sha256=%s)",
        rel_path,
        resolved_rel,
        size_bytes,
        digest,
    )
    return hook


def _detect_release_hooks(repo_root: Path | None) -> ReleaseHooks:
    """Detect optional repo-local pre/post release prompt hooks."""
    if repo_root is None:
        log.warning("Cannot detect release hooks: %s", _REPO_ROOT_ERROR)
        return ReleaseHooks(
            pre_release=ReleaseHook(path=_HOOK_REL_PATHS["pre_release"], status="rejected", reason=_REPO_ROOT_ERROR),
            post_release=ReleaseHook(path=_HOOK_REL_PATHS["post_release"], status="rejected", reason=_REPO_ROOT_ERROR),
        )
    try:
        canonical_root = repo_root.resolve(strict=True)
    except OSError as exc:
        log.warning("Could not resolve repository root %r for hook detection: %s", repo_root, exc)
        return ReleaseHooks(
            pre_release=ReleaseHook(path=_HOOK_REL_PATHS["pre_release"], status="rejected", reason=_REPO_ROOT_ERROR),
            post_release=ReleaseHook(path=_HOOK_REL_PATHS["post_release"], status="rejected", reason=_REPO_ROOT_ERROR),
        )
    return ReleaseHooks(
        pre_release=_detect_single_hook(canonical_root, _HOOK_REL_PATHS["pre_release"]),
        post_release=_detect_single_hook(canonical_root, _HOOK_REL_PATHS["post_release"]),
    )


def _open_canonical_regular_file(canonical_root: Path, rel_resolved: str) -> tuple[str, int, str]:
    """Open and read a canonical repo-relative regular file without following symlinks."""
    parts = Path(rel_resolved).parts
    if not parts:
        raise _HookReadRejected("not a regular file")
    for part in parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part:
            raise _HookReadRejected("invalid hook path")

    symlink_errnos = (errno.ELOOP, getattr(errno, "EMLINK", -1))

    def _raise_open_error(exc: OSError) -> NoReturn:
        if exc.errno in symlink_errnos:
            raise _HookReadRejected("symlink changed during hook read") from exc
        if exc.errno == errno.ENOTDIR:
            raise _HookReadRejected("hook parent path changed during read") from exc
        raise _HookReadRejected(f"cannot read hook file: {exc.strerror or exc}") from exc

    supports_dir_fd = (
        os.open in getattr(os, "supports_dir_fd", set()) and hasattr(os, "O_DIRECTORY") and hasattr(os, "O_NOFOLLOW")
    )

    file_fd = -1
    try:
        if supports_dir_fd:
            if not canonical_root.anchor:
                raise _HookReadRejected("invalid repository root")
            current_fd = -1
            try:
                current_fd = os.open(canonical_root.anchor, os.O_RDONLY | os.O_DIRECTORY)
                for part in (*canonical_root.parts[1:], *parts[:-1]):
                    next_fd = os.open(
                        part,
                        os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                        dir_fd=current_fd,
                    )
                    old_fd = current_fd
                    current_fd = next_fd
                    os.close(old_fd)
                file_fd = os.open(
                    parts[-1],
                    os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0),
                    dir_fd=current_fd,
                )
            except OSError as exc:
                _raise_open_error(exc)
            finally:
                if current_fd >= 0:
                    os.close(current_fd)
        else:
            try:
                cur_path = canonical_root
                for part in parts:
                    cur_path = cur_path / part
                    if cur_path.is_symlink():
                        raise _HookReadRejected("symlink changed during hook read")
                target_real = cur_path.resolve(strict=True)
                if not target_real.is_relative_to(canonical_root):
                    raise _HookReadRejected("symlink escapes repository root")
                file_fd = os.open(str(target_real), os.O_RDONLY | getattr(os, "O_BINARY", 0))
            except RuntimeError as exc:
                raise _HookReadRejected("symlink changed during hook read") from exc
            except OSError as exc:
                _raise_open_error(exc)

            opened_path = _get_opened_fd_final_path(file_fd)
            if opened_path is None:
                raise _HookReadRejected("cannot verify opened hook handle containment")
            if not opened_path.is_relative_to(canonical_root):
                raise _HookReadRejected("symlink escapes repository root")

        try:
            st = os.fstat(file_fd)
        except OSError as exc:
            raise _HookReadRejected(f"cannot read hook file: {exc.strerror or exc}") from exc

        if not stat.S_ISREG(st.st_mode):
            reason = "not a regular file (directory)" if stat.S_ISDIR(st.st_mode) else "not a regular file"
            raise _HookReadRejected(reason)

        if st.st_size > _MAX_HOOK_BYTES:
            raise _HookReadRejected(f"hook file exceeds {_MAX_HOOK_BYTES} byte limit")

        try:
            handle = os.fdopen(file_fd, "rb")
        except OSError as exc:
            raise _HookReadRejected(f"cannot read hook file: {exc.strerror or exc}") from exc
        file_fd = -1  # Ownership transferred to handle

        try:
            with handle:
                raw = handle.read(_MAX_HOOK_BYTES + 1)
        except OSError as exc:
            raise _HookReadRejected(f"cannot read hook file: {exc.strerror or exc}") from exc

        if len(raw) > _MAX_HOOK_BYTES:
            raise _HookReadRejected(f"hook file exceeds {_MAX_HOOK_BYTES} byte limit")

        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise _HookReadRejected("hook file is not valid UTF-8") from exc

        digest = hashlib.sha256(raw).hexdigest()
        return content, len(raw), digest
    finally:
        if file_fd >= 0:
            os.close(file_fd)


def read_release_hook(
    hook_name: Literal["pre", "post"],
    repo_root: Path | None = None,
    *,
    metadata_only: bool = False,
    expected_sha256: str | None = None,
) -> dict[str, str | int | None]:
    """Re-validate and safely read a repo-local release hook file."""
    rel_path = _HOOK_REL_PATHS[_HOOK_ALIASES[hook_name]]
    effective_root = _get_repo_root() if repo_root is None else repo_root
    if effective_root is None:
        log.warning("Rejected release hook %s: %s", rel_path, _REPO_ROOT_ERROR)
        return {
            **ReleaseHook(path=rel_path, status="rejected", reason=_REPO_ROOT_ERROR).to_dict(),
            "content": None,
        }

    try:
        canonical_root = effective_root.resolve(strict=True)
    except OSError as exc:
        log.warning("Could not resolve repository root %r for hook %s: %s", effective_root, rel_path, exc)
        return {
            **ReleaseHook(path=rel_path, status="rejected", reason=_REPO_ROOT_ERROR).to_dict(),
            "content": None,
        }

    hook = _detect_single_hook(canonical_root, rel_path)
    if hook.status != "present" or hook.resolved_path is None:
        return {**hook.to_dict(), "content": None}

    if metadata_only:
        return {**hook.to_dict(), "content": None}

    try:
        content, size_bytes, digest = _open_canonical_regular_file(canonical_root, hook.resolved_path)
    except _HookReadRejected as exc:
        log.warning("Rejected release hook %s during read: %s", rel_path, exc)
        return {
            **ReleaseHook(path=rel_path, status="rejected", reason=str(exc)).to_dict(),
            "content": None,
        }

    if expected_sha256 is not None and digest.lower() != expected_sha256.strip().lower():
        log.warning(
            "Rejected release hook %s: sha256 mismatch (expected=%s actual=%s)",
            rel_path,
            expected_sha256.strip().lower(),
            digest,
        )
        return {
            **ReleaseHook(
                path=rel_path,
                status="rejected",
                reason="hook content changed since approval",
            ).to_dict(),
            "content": None,
        }

    payload: dict[str, str | int | None] = {
        **ReleaseHook(
            path=rel_path,
            status="present",
            resolved_path=hook.resolved_path,
            size_bytes=size_bytes,
            sha256=digest,
        ).to_dict(),
        "content": content,
    }
    if len(_serialize_hook_payload(payload).encode("utf-8")) > _MAX_HOOK_JSON_BYTES:
        reason = f"serialized hook payload exceeds {_MAX_HOOK_JSON_BYTES} byte limit"
        log.warning("Rejected release hook %s during read: %s", rel_path, reason)
        return {
            **ReleaseHook(path=rel_path, status="rejected", reason=reason).to_dict(),
            "content": None,
        }

    return payload


def run_read_hook(
    hook_name: Literal["pre", "post"],
    *,
    metadata_only: bool = False,
    expected_sha256: str | None = None,
) -> None:
    """Entry point for CLI read-hook command."""
    payload = read_release_hook(
        hook_name,
        metadata_only=metadata_only,
        expected_sha256=expected_sha256,
    )
    print(_serialize_hook_payload(payload))


def _get_default_branch(repo: str | None = None) -> str:
    """Get the default branch from GitHub."""
    cmd = ["gh", "repo", "view"]
    if repo and _VALID_REPO_RE.match(repo):
        cmd.append(repo)
    cmd.extend(["--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"])
    code, output = _run_command(cmd)
    return output if code == 0 and output else "main"


def _get_repo_and_default_branch(repo: str | None) -> tuple[str | None, str]:
    """Fetch ``(owner/repo, default_branch)`` in one ``gh repo view`` call when ``repo`` is omitted."""
    if repo:
        return repo, _get_default_branch(repo)

    code, output = _run_command(["gh", "repo", "view", "--json", "nameWithOwner,defaultBranchRef"])
    if code != 0 or not output:
        log.debug("gh repo view failed (code=%d) while detecting repo and default branch", code)
        return None, "main"
    try:
        data = json.loads(output)
    except json.JSONDecodeError as exc:
        log.warning("Invalid JSON from gh repo view: %s", exc)
        return None, "main"
    if not isinstance(data, dict):
        log.warning("Unexpected payload type from gh repo view: %s", type(data).__name__)
        return None, "main"
    name_with_owner = data.get("nameWithOwner")
    detected_repo = name_with_owner if isinstance(name_with_owner, str) and name_with_owner else None
    default_ref = data.get("defaultBranchRef")
    branch = default_ref.get("name") if isinstance(default_ref, dict) else None
    default_branch = branch if isinstance(branch, str) and branch else "main"
    log.debug("Detected repo=%s default_branch=%s", detected_repo, default_branch)
    return detected_repo, default_branch


def _get_last_tag(tag_match: str | None = None) -> str | None:
    """Get the most recent tag, optionally filtered by a glob pattern."""
    cmd = ["git", "describe", "--tags", "--abbrev=0"]
    if tag_match:
        cmd.extend(["--match", tag_match])
    code, output = _run_command(cmd)
    return output if code == 0 and output else None


def _get_all_tags(limit: int = 10, tag_match: str | None = None) -> list[str]:
    """Get recent tags sorted by version (last N), optionally filtered."""
    cmd = ["git", "tag", "--sort=-v:refname"]
    if tag_match:
        cmd.extend(["-l", "--", tag_match])
    code, output = _run_command(cmd)
    if code != 0 or not output:
        return []
    tags = output.split("\n")
    return [t for t in tags[:limit] if t]


_VERSION_BRANCH_RE = re.compile(r"^v(\d+\.\d+)$")

# Valid characters for tag match glob patterns (letters, digits, dots, asterisks, hyphens, underscores)
_VALID_TAG_MATCH_RE = re.compile(r"^[A-Za-z0-9._*][A-Za-z0-9._*-]*$")

# Valid characters for branch names (no leading dash, no revision syntax)
_VALID_BRANCH_RE = re.compile(r"^(?!.*\.\.)[A-Za-z0-9._/][A-Za-z0-9._/-]*$")

_ERR_INVALID_TARGET = "Invalid target branch: {!r}. Must not start with '-' or contain revision syntax."
_ERR_INVALID_TAG_MATCH = "Invalid tag-match pattern: {!r}. Only alphanumeric, '.', '*', '-', '_' allowed."

# Commit subjects that should be excluded from release changelogs
_CHANGELOG_NOISE_PATTERNS = [
    re.compile(r"^Merge pull request"),
    re.compile(r"^Merge branch"),
    re.compile(r"^address.*review", re.IGNORECASE),
    re.compile(r"^address.*coderabbit", re.IGNORECASE),
    re.compile(r"^chore:.*checkpoint", re.IGNORECASE),
    re.compile(r"^chore:.*bump version", re.IGNORECASE),
    re.compile(r"regenerate docs", re.IGNORECASE),
    re.compile(r"pre-commit autoupdate", re.IGNORECASE),
]


def _is_changelog_noise(commit: Commit) -> bool:
    """Check if a commit should be excluded from release changelogs."""
    for pattern in _CHANGELOG_NOISE_PATTERNS:
        if pattern.search(commit.subject):
            return True
    return False


def _detect_version_branch(current_branch: str) -> tuple[str | None, str | None]:
    """Auto-detect version branch and infer tag match pattern.

    If the current branch matches vMAJOR.MINOR (e.g., v2.10), returns
    the branch as the target and a glob pattern to scope tag discovery.

    Returns:
        Tuple of (target_branch, tag_match) or (None, None) if not a version branch.
    """
    match = _VERSION_BRANCH_RE.match(current_branch)
    if match:
        version_prefix = match.group(1)
        return current_branch, f"v{version_prefix}.*"
    return None, None


def _perform_validations(default_branch: str, current_branch: str, target_branch: str | None = None) -> Validations:
    """Perform release prerequisite validations."""
    # 1. Default Branch Check
    effective_target = target_branch or default_branch
    on_target_branch = current_branch == effective_target

    # 2. Clean Working Tree Check
    working_tree_clean = True
    dirty_files = ""

    diff_code, _ = _run_command(["git", "diff", "--quiet"])
    cached_code, _ = _run_command(["git", "diff", "--cached", "--quiet"])

    if diff_code != 0 or cached_code != 0:
        working_tree_clean = False
        _, status_output = _run_command(["git", "status", "--porcelain"])
        if status_output:
            dirty_files = "\n".join(status_output.split("\n")[:10])

    # 3. Remote Sync Check
    fetch_code, _ = _run_command(["git", "fetch", "origin", effective_target, "--quiet"])
    fetch_successful = fetch_code == 0

    if not fetch_successful:
        synced_with_remote = False
        unpushed_commits = 0
        behind_remote = 0
    else:
        # Compute behind (left) and unpushed (right) counts in a single walk
        rev_code, counts_output = _run_command([
            "git",
            "rev-list",
            "--left-right",
            "--count",
            f"origin/{effective_target}...{effective_target}",
        ])
        behind_remote = 0
        unpushed_commits = 0
        if rev_code == 0 and counts_output:
            count_parts = counts_output.split()
            if len(count_parts) == 2 and count_parts[0].isdigit() and count_parts[1].isdigit():
                behind_remote = int(count_parts[0])
                unpushed_commits = int(count_parts[1])

        synced_with_remote = unpushed_commits == 0 and behind_remote == 0

    # Calculate all_passed
    all_passed = fetch_successful and on_target_branch and working_tree_clean and synced_with_remote

    return Validations(
        on_target_branch=on_target_branch,
        default_branch=default_branch,
        current_branch=current_branch,
        working_tree_clean=working_tree_clean,
        dirty_files=dirty_files,
        fetch_successful=fetch_successful,
        synced_with_remote=synced_with_remote,
        unpushed_commits=unpushed_commits,
        behind_remote=behind_remote,
        all_passed=all_passed,
    )


def _get_commits(last_tag: str | None, limit: int = 100) -> tuple[list[Commit], bool]:
    """Get commits since last tag.

    Returns:
        Tuple of (commits list, is_first_release flag)
    """
    if last_tag:
        commit_range = f"{last_tag}..HEAD"
        is_first_release = False
    else:
        commit_range = "HEAD"
        is_first_release = True

    # Use %x00 as record separator, %x1F as field separator
    # Include body in the format string
    format_str = "%H%x1F%h%x1F%s%x1F%an%x1F%ai%x1F%b%x00"
    code, output = _run_command(["git", "log", f"--format={format_str}", "-n", str(limit), commit_range])

    if code != 0 or not output:
        return [], is_first_release

    commits = _parse_git_log(output)
    filtered = [c for c in commits if not _is_changelog_noise(c)]
    return filtered, is_first_release


def _parse_git_log(output: str) -> list[Commit]:
    """Parse NUL-separated git log records from `_get_commits` format.

    Git ``format:`` inserts a newline *between* commits, so records after the
    first start with ``\\n`` (``...\\x00\\n<hash>``). Strip each record and
    field so hashes are never prefixed with that separator.
    """
    commits: list[Commit] = []
    for record in output.split("\x00"):
        record = record.strip()
        if not record:
            continue

        parts = record.split("\x1f")
        if len(parts) < 6:
            continue

        hash_full, short_hash, subject, author, date = (p.strip() for p in parts[:5])
        body = parts[5] if len(parts) > 5 else ""
        body = " ".join(body.split())

        commits.append(
            Commit(
                hash=hash_full,
                short_hash=short_hash,
                subject=subject,
                body=body,
                author=author,
                date=date,
            )
        )
    return commits


def get_release_info(repo: str | None = None, target: str | None = None, tag_match: str | None = None) -> ReleaseInfo:
    """Fetch release information for a GitHub repository.

    Args:
        repo: Repository in owner/repo format. If None, detects from git context.
        target: Target branch for release (overrides default branch check).
        tag_match: Glob pattern to filter tags (e.g., 'v2.10.*').

    Returns:
        ReleaseInfo object with all release data.

    Raises:
        RuntimeError: If dependencies are missing or repository cannot be determined.
    """
    # Check dependencies
    missing = _check_dependencies()
    if missing:
        raise RuntimeError(f"Missing dependencies: {', '.join(missing)}")

    print("Detecting repository...", file=sys.stderr)

    # Detect repository and default branch in one gh call when --repo is omitted
    full_repo, default_branch = _get_repo_and_default_branch(repo)
    if not full_repo:
        raise RuntimeError("Could not determine repository. Use --repo owner/repo or run from a git repository.")

    # Parse owner and repo
    parts = full_repo.split("/")
    if len(parts) != 2:
        raise RuntimeError(f"Invalid repository format: {full_repo}")
    owner, repo_name = parts
    print(f"Repository: {owner}/{repo_name}", file=sys.stderr)

    # Get branch info
    current_branch = _get_current_branch()

    # Auto-detect version branch if no explicit target
    effective_target = target
    if target and not _VALID_BRANCH_RE.match(target):
        raise RuntimeError(_ERR_INVALID_TARGET.format(target))
    effective_tag_match = tag_match
    if not effective_target:
        auto_target, auto_tag_match = _detect_version_branch(current_branch)
        if auto_target:
            effective_target = auto_target
            if not effective_tag_match:
                effective_tag_match = auto_tag_match

    # Fall back to default branch if no target was determined
    if not effective_target:
        effective_target = default_branch

    # Validate tag_match pattern
    if effective_tag_match and not _VALID_TAG_MATCH_RE.match(effective_tag_match):
        raise RuntimeError(_ERR_INVALID_TAG_MATCH.format(effective_tag_match))

    # Perform validations
    print("Validating release prerequisites...", file=sys.stderr)
    validations = _perform_validations(default_branch, current_branch, effective_target)
    print(f"Validations: {'passed' if validations.all_passed else 'FAILED'}", file=sys.stderr)

    metadata = Metadata(
        owner=owner,
        repo=repo_name,
        current_branch=current_branch,
        default_branch=default_branch,
    )
    hooks = _detect_release_hooks(_get_repo_root())

    # Early return if validations failed - skip expensive commit collection
    if not validations.all_passed:
        return ReleaseInfo(
            metadata=metadata,
            validations=validations,
            last_tag=None,
            all_tags=[],
            commits=[],
            commit_count=0,
            is_first_release=None,
            target_branch=effective_target,
            tag_match=effective_tag_match,
            hooks=hooks,
        )

    # Validations passed - proceed with expensive operations
    last_tag = _get_last_tag(effective_tag_match)
    print(f"Fetching commits since {last_tag or 'beginning'}...", file=sys.stderr)
    all_tags = _get_all_tags(tag_match=effective_tag_match)
    commits, is_first_release = _get_commits(last_tag)
    print(f"Found {len(commits)} commit(s)", file=sys.stderr)

    return ReleaseInfo(
        metadata=metadata,
        validations=validations,
        last_tag=last_tag,
        all_tags=all_tags,
        commits=commits,
        commit_count=len(commits),
        is_first_release=is_first_release,
        target_branch=effective_target,
        tag_match=effective_tag_match,
        hooks=hooks,
    )


def run(repo: str | None = None, target: str | None = None, tag_match: str | None = None) -> None:
    """Entry point for CLI command.

    Args:
        repo: Repository in owner/repo format. If None, detects from git context.
        target: Target branch for release (overrides default branch check).
        tag_match: Glob pattern to filter tags (e.g., 'v2.10.*').
    """
    try:
        info = get_release_info(repo, target=target, tag_match=tag_match)
        print(json.dumps(info.to_dict(), separators=(",", ":")))
    except RuntimeError as e:
        print(json.dumps({"error": str(e)}, separators=(",", ":")))
        sys.exit(1)
