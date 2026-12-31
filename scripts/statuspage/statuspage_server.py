#!/usr/bin/env python3
"""Localhost status-page server with POST /refresh, SSE /events, local watcher, and multi-repo mode.

Single-repo mode preserves root paths 1:1:
  GET  /               (index.html)
  GET  /index.html
  GET  /status.json
  POST /refresh
  GET  /last-refresh
  GET  /events         (SSE)
  GET  /repos.json     ({"multi": false, ...})

Multi-repo mode (pass ``--repo-dir PATH`` or ``--repo-dir NAME=PATH`` 2+ times):
  GET  / , /index.html          (unified repo-switcher view)
  GET  /repos.json              (all configured repos + summary counts)
  GET  /events                  (global SSE across all repos)
  GET  /r/<slug>/index.html
  GET  /r/<slug>/status.json
  POST /r/<slug>/refresh
  GET  /r/<slug>/last-refresh
  GET  /r/<slug>/events         (per-repo SSE)

Every HTTP response (HTML, JSON, errors, SSE) carries:
  Cache-Control: no-store, max-age=0
  Pragma: no-cache
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import importlib.util
import ipaddress
import json
import logging
import math
import mimetypes
import os
import re
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from html import escape as html_escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

log = logging.getLogger("statuspage_server")

SCRIPT = Path(__file__).with_name("statuspage.py")
USAGE_DB_SCRIPT = Path(__file__).with_name("usage_db.py")
NETWORK_MOUNTS_SCRIPT = Path(__file__).with_name("network_mounts.py")
PACKAGE_JSON = Path(__file__).resolve().parents[2] / "package.json"
_STATUSPAGE_MOD: Any | None = None
_USAGE_DB_MOD: Any | None = None
_NETWORK_MOUNTS_MOD: Any | None = None

PIDASH_ASSETS_DIR = Path(__file__).resolve().parents[2] / "extensions" / "pidash" / "pidash-ui" / "dist" / "assets"


def _read_running_version() -> str | None:
    try:
        version = json.loads(PACKAGE_JSON.read_text(encoding="utf-8")).get("version")
    except (OSError, ValueError, AttributeError):
        return None
    return version if isinstance(version, str) else None


# Read once at start: after an update the file names the new version, not the one that runs.
RUNNING_VERSION = _read_running_version()


def _load_network_mounts_mod() -> Any:
    """Load and cache the sibling ``network_mounts.py`` module."""
    global _NETWORK_MOUNTS_MOD
    if _NETWORK_MOUNTS_MOD is None:
        existing = sys.modules.get("network_mounts") or sys.modules.get("_statuspage_network_mounts")
        if existing is not None and callable(getattr(existing, "find_network_mount", None)):
            _NETWORK_MOUNTS_MOD = existing
        else:
            spec = importlib.util.spec_from_file_location("_statuspage_network_mounts", NETWORK_MOUNTS_SCRIPT)
            if spec is None or spec.loader is None:
                raise ImportError(f"Unable to load network_mounts module from {NETWORK_MOUNTS_SCRIPT}")
            mod = importlib.util.module_from_spec(spec)
            sys.modules["_statuspage_network_mounts"] = mod
            spec.loader.exec_module(mod)
            _NETWORK_MOUNTS_MOD = mod
    return _NETWORK_MOUNTS_MOD


def _unavailable_network_mount(path: Path | str) -> Any | None:
    """Return the ``NetworkMount`` for ``path`` without calling ``stat``/``resolve`` on it."""
    return _load_network_mounts_mod().find_network_mount(path)


def _safe_lexical_path(path: Path | str) -> Path:
    """Normalize ``path`` lexically without touching the filesystem."""
    return Path(_load_network_mounts_mod().safe_lexical_path(path))


def _repo_git_unavailable_mount(repo_dir: Path) -> Any | None:
    """Return the ``NetworkMount`` for ``repo_dir/.git`` (symlink or ``gitdir:`` file)."""
    dot_git = repo_dir / ".git"
    dot_git_mount = _unavailable_network_mount(dot_git)
    if dot_git_mount is not None:
        return dot_git_mount
    try:
        st = os.lstat(dot_git)
    except OSError:
        return None
    if stat.S_ISREG(st.st_mode):
        try:
            first_line = dot_git.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        if first_line.startswith("gitdir:"):
            raw = first_line.removeprefix("gitdir:").strip()
            if raw:
                candidate = Path(raw)
                joined = candidate if candidate.is_absolute() else (repo_dir / candidate)
                return _unavailable_network_mount(joined)
    return None


def _target_unavailable_mount(target: RepoTarget) -> Any | None:
    """Return the ``NetworkMount`` affecting ``target.repo_path``, its ``.git``, or ``target.out_dir``."""
    mount = _unavailable_network_mount(target.repo_path)
    if mount is not None:
        return mount
    git_mount = _repo_git_unavailable_mount(target.repo_path)
    if git_mount is not None:
        return git_mount
    return _unavailable_network_mount(target.out_dir)


def _load_usage_db_mod() -> Any:
    """Load and cache the sibling ``usage_db.py`` module."""
    global _USAGE_DB_MOD
    if _USAGE_DB_MOD is None:
        existing = sys.modules.get("usage_db") or sys.modules.get("statuspage_usage_db")
        if existing is not None and callable(getattr(existing, "query_usage", None)):
            _USAGE_DB_MOD = existing
        else:
            spec = importlib.util.spec_from_file_location("_statuspage_usage_db", USAGE_DB_SCRIPT)
            if spec is None or spec.loader is None:
                raise ImportError(f"Unable to load usage_db module from {USAGE_DB_SCRIPT}")
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            _USAGE_DB_MOD = mod
    return _USAGE_DB_MOD


def _load_statuspage_mod() -> Any:
    """Load and cache the sibling ``statuspage.py`` module."""
    global _STATUSPAGE_MOD
    if _STATUSPAGE_MOD is None:
        existing = sys.modules.get("statuspage") or sys.modules.get("builtin_statuspage")
        if existing is not None and callable(getattr(existing, "load_shared_theme_css", None)):
            _STATUSPAGE_MOD = existing
        else:
            spec = importlib.util.spec_from_file_location("_statuspage_theme_source", SCRIPT)
            if spec is None or spec.loader is None:
                raise ImportError(f"Unable to load statuspage module from {SCRIPT}")
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            _STATUSPAGE_MOD = mod
    return _STATUSPAGE_MOD


def _load_shared_theme_css() -> str:
    """Delegate shared theme CSS loading to ``statuspage.load_shared_theme_css``."""
    return str(_load_statuspage_mod().load_shared_theme_css())


def _statuspage_favicon_svg(has_ready: bool = False) -> str:
    """Delegate Status Page SVG favicon generation to ``statuspage.statuspage_favicon_svg``."""
    return str(_load_statuspage_mod().statuspage_favicon_svg(has_ready))


def _statuspage_favicon_data_uri(has_ready: bool = False) -> str:
    """Delegate Status Page favicon data URI generation to ``statuspage.statuspage_favicon_data_uri``."""
    return str(_load_statuspage_mod().statuspage_favicon_data_uri(has_ready))


_FAVICON_LINK_RE = re.compile(r'<link\b[^>]*\bid="statuspage-favicon"[^>]*>', re.IGNORECASE)


def _parse_ready_count(raw: Any) -> int:
    """Safely parse ``summary.ready_for_user`` without crashing on malformed JSON values."""
    if isinstance(raw, bool) or raw is None:
        return 0
    try:
        return int(raw)
    except (TypeError, ValueError):
        log.debug("ignoring malformed ready_for_user value: %r", raw)
        return 0


def _any_target_has_ready(targets: list[RepoTarget]) -> bool:
    """Return True when any target's latest ``status.json`` reports ``ready_for_user >= 1``."""
    for target in targets:
        summary = _repo_summary_entry(target).get("summary")
        if isinstance(summary, dict) and _parse_ready_count(summary.get("ready_for_user")) >= 1:
            return True
    return False


def _inject_hub_favicon(html_bytes: bytes, *, has_ready: bool) -> bytes:
    """Rewrite the inline favicon link in served hub HTML to reflect aggregate hub readiness."""
    try:
        html = html_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return html_bytes
    href = _statuspage_favicon_data_uri(has_ready)
    hint = ' data-hub-ready="1"' if has_ready else ""
    replacement = f'<link id="statuspage-favicon" rel="icon" type="image/svg+xml" href="{href}"{hint}>'
    updated, count = _FAVICON_LINK_RE.subn(lambda _m: replacement, html, count=1)
    return updated.encode("utf-8") if count else html_bytes


DEFAULT_REGISTRY_PATH = Path.home() / ".pi" / "statuspage" / "repos.json"
DEFAULT_LOCKFILE_PATH = Path.home() / ".pi" / "statuspage-server.lock"
DEFAULT_REFRESH_INTERVAL_MINUTES = 10
MAX_REFRESH_INTERVAL_MINUTES = 1440
AUTO_REFRESH_SETTINGS_POLL_SECONDS = 2.0
AUTO_REFRESH_SETTINGS_MAX_BYTES = 256 * 1024
_SERVABLE_FILES = frozenset({"index.html", "status.json"})
MAX_BODY_BYTES = 64 * 1024
KEEPALIVE_INTERVAL_SECONDS = 25.0
SSE_POLL_INTERVAL_SECONDS = 0.5
GENERATE_TIMEOUT_SECONDS = 900
REMOTE_SYNC_INTERVAL_SECONDS = 5.0
REMOTE_REFRESH_MIN_SECONDS = 30.0
REMOTE_DISCONNECTED_KEEP_SECONDS = 24 * 3600.0
LOCAL_IDENTITY_TTL_SECONDS = 60.0

# Exposed lock for single-repo callers/tests; each RepoTarget also carries its own lock.
_GENERATE_LOCK = threading.Lock()


@dataclass
class RemoteRepoState:
    """What the sessions of a repo on another machine last reported to ``pi-ws-server``."""

    machine: str
    origin: str
    session_ids: list[str]
    worktrees: list[dict[str, Any]]
    connected: bool = True
    disconnected_at: str = ""
    disconnected_mono: float = 0.0
    refreshed_mono: float | None = None
    needs_refresh: bool = True

    @property
    def main_path(self) -> str:
        main = next((wt for wt in self.worktrees if wt.get("isMain") is True), self.worktrees[0])
        return str(main.get("path") or "")


@dataclass
class RepoTarget:
    slug: str
    label: str
    repo_path: Path
    out_dir: Path
    config_path: Path | None = None
    skip_qodo: bool = False
    remote: RemoteRepoState | None = None
    identity: str = ""
    identity_mono: float | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)
    last_lock: threading.Lock = field(default_factory=threading.Lock)
    last_refresh: dict[str, Any] = field(default_factory=lambda: {"at": "", "ok": None, "detail": "", "digest": ""})

    def local_identity(self) -> str:
        """Identity of the local ``origin`` remote, read from Git at most once a minute."""
        now = time.monotonic()
        if self.identity_mono is None or now - self.identity_mono >= LOCAL_IDENTITY_TTL_SECONDS:
            unreadable = _target_unavailable_mount(self) is not None
            self.identity = "" if unreadable else _load_statuspage_mod().repo_identity(self.repo_path)
            self.identity_mono = now
        return self.identity

    def get_last_refresh(self) -> dict[str, Any]:
        with self.last_lock:
            return dict(self.last_refresh)

    def set_last_refresh(self, *, at: str, ok: bool, detail: str, digest: str) -> None:
        with self.last_lock:
            self.last_refresh["at"] = at
            self.last_refresh["ok"] = ok
            self.last_refresh["detail"] = detail
            self.last_refresh["digest"] = digest


def _slugify(name: str, used: set[str]) -> str:
    base = re.sub(r"[^A-Za-z0-9._-]+", "-", name.strip().lower()).strip("-") or "repo"
    candidate = base
    suffix = 2
    while candidate in used:
        candidate = f"{base}-{suffix}"
        suffix += 1
    used.add(candidate)
    return candidate


def _has_explicit_label(raw: str) -> bool:
    if "=" not in raw:
        return False
    if _unavailable_network_mount(raw) is not None:
        return False
    return not Path(raw).exists()


def _parse_repo_spec(spec: str) -> tuple[str, Path]:
    raw = spec.strip()
    if _has_explicit_label(raw):
        label, path_part = raw.split("=", 1)
        cleaned = path_part.strip()
        if _unavailable_network_mount(cleaned) is not None:
            lexical = _safe_lexical_path(cleaned)
            return label.strip() or lexical.name, lexical
        resolved = Path(cleaned).resolve()
        return label.strip() or resolved.name, resolved
    if _unavailable_network_mount(raw) is not None:
        lexical = _safe_lexical_path(raw)
        return lexical.name, lexical
    resolved = Path(raw).resolve()
    return resolved.name, resolved


def _resolve_git_dir(repo_dir: Path) -> Path | None:
    if _unavailable_network_mount(repo_dir) is not None or _repo_git_unavailable_mount(repo_dir) is not None:
        return None
    dot_git = repo_dir / ".git"
    if dot_git.is_dir():
        return dot_git if (dot_git / "HEAD").is_file() else None
    if dot_git.is_file():
        try:
            first_line = dot_git.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        if first_line.startswith("gitdir:"):
            raw = first_line.removeprefix("gitdir:").strip()
            if not raw:
                return None
            candidate = Path(raw)
            joined = candidate if candidate.is_absolute() else (repo_dir / candidate)
            if _unavailable_network_mount(joined) is not None:
                return None
            resolved = candidate if candidate.is_absolute() else joined.resolve()
            return resolved if (resolved / "HEAD").is_file() else None
    return None


def _network_mount_state(mount: Any) -> str:
    """An idle automount can turn out to be a local disk, so its repos stay registered."""
    return "transient_error" if mount.fstype == "autofs" else "network_unavailable"


def _log_unread_mount(action: str, path: Path, mount: Any, level: int = logging.WARNING) -> None:
    log.log(
        level,
        "network_mount_unavailable action=%s path=%s mountpoint=%s fstype=%s source=%s",
        action,
        path,
        mount.mountpoint,
        mount.fstype,
        mount.source,
    )


def _classify_repo_root(repo_dir: Path) -> str:
    """Classify a registered git root as ``valid``, ``stale``, ``network_unavailable``, or ``transient_error``."""
    mount = _unavailable_network_mount(repo_dir)
    if mount is not None:
        state = _network_mount_state(mount)
        # The caller keeps a repo with a transient error, and reports it once.
        level = logging.DEBUG if state == "transient_error" else logging.WARNING
        _log_unread_mount("skip_classify", repo_dir, mount, level)
        return state
    try:
        st = os.stat(repo_dir)
    except (FileNotFoundError, NotADirectoryError):
        return "stale"
    except OSError:
        return "transient_error"
    if not stat.S_ISDIR(st.st_mode):
        return "stale"

    dot_git = repo_dir / ".git"
    dot_git_mount = _unavailable_network_mount(dot_git)
    if dot_git_mount is not None:
        _log_unread_mount("skip_classify_git", dot_git, dot_git_mount)
        return "network_unavailable"
    try:
        git_st = os.stat(dot_git)
    except (FileNotFoundError, NotADirectoryError):
        return "stale"
    except OSError:
        return "transient_error"

    if stat.S_ISDIR(git_st.st_mode):
        try:
            head_st = os.stat(dot_git / "HEAD")
        except (FileNotFoundError, NotADirectoryError):
            return "stale"
        except OSError:
            return "transient_error"
        return "valid" if stat.S_ISREG(head_st.st_mode) else "stale"

    if stat.S_ISREG(git_st.st_mode):
        try:
            first_line = dot_git.read_text(encoding="utf-8").strip()
        except FileNotFoundError:
            return "stale"
        except OSError:
            return "transient_error"
        if not first_line.startswith("gitdir:"):
            return "stale"
        raw = first_line.removeprefix("gitdir:").strip()
        if not raw:
            return "stale"
        candidate = Path(raw)
        joined = candidate if candidate.is_absolute() else (repo_dir / candidate)
        gitdir_mount = _unavailable_network_mount(joined)
        if gitdir_mount is not None:
            _log_unread_mount("skip_classify_gitdir", joined, gitdir_mount)
            return "network_unavailable"
        resolved = candidate if candidate.is_absolute() else joined.resolve()
        try:
            head_st = os.stat(resolved / "HEAD")
        except (FileNotFoundError, NotADirectoryError):
            return "stale"
        except OSError:
            return "transient_error"
        return "valid" if stat.S_ISREG(head_st.st_mode) else "stale"

    return "stale"


def _find_git_root(path: Path) -> Path | None:
    """Resolve ``path`` (an existing dir inside a git repo) to its main checkout root, or ``None``."""
    if _unavailable_network_mount(path) is not None:
        return None
    try:
        resolved = path.resolve()
    except OSError:
        return None
    if not resolved.is_dir():
        return None
    for candidate in (resolved, *resolved.parents):
        git_dir = _resolve_git_dir(candidate)
        if git_dir is None:
            continue
        if (candidate / ".git").is_file() and "/.git/modules/" not in git_dir.as_posix():
            commondir_file = git_dir / "commondir"
            if commondir_file.is_file():
                try:
                    raw_common = commondir_file.read_text(encoding="utf-8").strip()
                    if raw_common:
                        common_path = (git_dir / raw_common).resolve()
                        if common_path.name == ".git" and common_path.is_dir():
                            return common_path.parent
                except OSError:
                    pass
        return candidate
    return None


def _resolve_common_git_root(repo_dir: Path) -> Path:
    """Resolve ``repo_dir`` to the parent of its common ``.git`` dir (stat-only, handles worktrees)."""
    git_dir = _resolve_git_dir(repo_dir)
    if git_dir is not None:
        commondir_file = git_dir / "commondir"
        if commondir_file.is_file():
            try:
                raw_common = commondir_file.read_text(encoding="utf-8").strip()
                if raw_common:
                    common_path = (git_dir / raw_common).resolve()
                    if common_path.name == ".git" and common_path.is_dir():
                        return common_path.parent
            except OSError:
                pass
        if git_dir.name == ".git":
            return git_dir.parent
    return _find_git_root(repo_dir) or repo_dir


def _stat_entry(key: str, path: Path) -> tuple[str, int, int] | None:
    try:
        st = path.stat()
    except OSError:
        return None
    return (key, st.st_mtime_ns, st.st_size)


def compute_local_fingerprint(
    repo_dir: Path,
    out_dir: Path,
) -> tuple[tuple[str, int, int], ...]:
    """Stat-only fingerprint of local git refs, worktrees, and status inputs."""
    if _unavailable_network_mount(repo_dir) is not None or _unavailable_network_mount(out_dir) is not None:
        return ()
    entries: list[tuple[str, int, int]] = []

    git_dir = _resolve_git_dir(repo_dir)
    if git_dir is not None:
        for fixed_name in ("HEAD", "packed-refs"):
            item = _stat_entry(f"git:{fixed_name}", git_dir / fixed_name)
            if item is not None:
                entries.append(item)

        refs_heads = git_dir / "refs" / "heads"
        if refs_heads.is_dir():
            for walk_root, _dirs, files in os.walk(refs_heads):
                root_path = Path(walk_root)
                for fname in files:
                    fpath = root_path / fname
                    try:
                        rel = fpath.relative_to(refs_heads).as_posix()
                    except ValueError:
                        rel = fname
                    item = _stat_entry(f"ref:{rel}", fpath)
                    if item is not None:
                        entries.append(item)

        worktrees_dir = git_dir / "worktrees"
        if worktrees_dir.is_dir():
            try:
                wt_children = list(worktrees_dir.iterdir())
            except OSError:
                wt_children = []
            for wt_dir in wt_children:
                if not wt_dir.is_dir():
                    continue
                item = _stat_entry(f"wt:{wt_dir.name}/HEAD", wt_dir / "HEAD")
                if item is not None:
                    entries.append(item)

    for fname in ("local-checks.json", "attention.json", "stage-checks.json", "deployed.json"):
        item = _stat_entry(f"out:{fname}", out_dir / fname)
        if item is not None:
            entries.append(item)

    main_root = _resolve_common_git_root(repo_dir)
    default_deployed = main_root / ".pi" / "tmp" / "statuspage" / "deployed.json"
    if default_deployed != out_dir / "deployed.json":
        item = _stat_entry("repo:deployed.json", default_deployed)
        if item is not None:
            entries.append(item)

    entries.sort()
    return tuple(entries)


def regenerate_target(
    target: RepoTarget,
    *,
    use_global_lock: bool = False,
    blocking: bool = True,
    stop_event: threading.Event | None = None,
) -> tuple[int, str, str]:
    """Run ``statuspage.py`` for ``target``, serialized behind its lock."""
    mount = _target_unavailable_mount(target)
    if mount is not None:
        detail = f"network mounts are not read: {mount.mountpoint} ({mount.fstype})"
        log.warning(
            "network_mount_unavailable action=skip_regenerate slug=%s path=%s mountpoint=%s fstype=%s source=%s",
            target.slug,
            target.repo_path,
            mount.mountpoint,
            mount.fstype,
            mount.source,
        )
        finished_at = datetime.now(UTC).isoformat(timespec="seconds")
        target.set_last_refresh(at=finished_at, ok=False, detail=detail, digest="")
        return 1, detail, finished_at
    lock = _GENERATE_LOCK if use_global_lock else target.lock
    if not lock.acquire(blocking=blocking):
        log.info("regenerate_target_skipped_busy slug=%s", target.slug)
        return 0, "skipped (refresh already in progress)", ""
    try:
        cmd = [
            sys.executable,
            str(SCRIPT),
            "--repo-path",
            str(target.repo_path),
            "--out",
            str(target.out_dir),
        ]
        if target.remote is not None:
            state_path = target.out_dir / "remote-state.json"
            try:
                target.out_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                state_path.write_text(
                    json.dumps({
                        "name": target.label,
                        "machine": target.remote.machine,
                        "origin": target.remote.origin,
                        "session_ids": target.remote.session_ids,
                        "worktrees": target.remote.worktrees,
                    }),
                    encoding="utf-8",
                )
            except OSError as exc:
                detail = f"cannot write {state_path}: {exc}"
                finished_at = datetime.now(UTC).isoformat(timespec="seconds")
                target.set_last_refresh(at=finished_at, ok=False, detail=detail, digest="")
                return 1, detail, finished_at
            cmd.extend(["--remote-state", str(state_path)])
        if target.config_path is not None:
            cmd.extend(["--config", str(target.config_path)])
        if target.skip_qodo:
            cmd.append("--skip-qodo")

        digest = ""
        stdout_raw = ""
        stderr_raw = ""
        try:
            if stop_event is None:
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    timeout=GENERATE_TIMEOUT_SECONDS,
                    check=False,
                )
                stdout_raw = proc.stdout or ""
                stderr_raw = proc.stderr or ""
                code = proc.returncode
            else:
                popen = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                deadline = time.monotonic() + GENERATE_TIMEOUT_SECONDS
                cancelled = False
                timed_out = False
                while True:
                    if stop_event.is_set():
                        cancelled = True
                        break
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        timed_out = True
                        break
                    try:
                        stdout_raw, stderr_raw = popen.communicate(timeout=min(0.2, remaining))
                        break
                    except subprocess.TimeoutExpired:
                        continue
                if cancelled or timed_out:
                    try:
                        popen.terminate()
                        stdout_raw, stderr_raw = popen.communicate(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        popen.kill()
                        stdout_raw, stderr_raw = popen.communicate()
                    except OSError:
                        pass
                    code = 1
                    detail = "refresh cancelled on shutdown" if cancelled else "generator timed out"
                else:
                    code = popen.returncode if popen.returncode is not None else 1
                    detail = ""

            if not (stop_event is not None and code == 1 and detail):
                stdout_text = stdout_raw.strip()
                lines = stdout_text.splitlines()
                if code == 0:
                    detail = lines[0] if lines else ""
                    digest = stdout_text
                else:
                    detail = (stderr_raw or stdout_raw).strip()[-2000:]
        except (OSError, subprocess.SubprocessError) as exc:
            code = 1
            detail = f"generator error: {exc}"

        finished_at = datetime.now(UTC).isoformat(timespec="seconds")
        target.set_last_refresh(at=finished_at, ok=(code == 0), detail=detail, digest=digest)
        return code, detail, finished_at
    finally:
        lock.release()


def _parse_bind_address(raw: str | None) -> str | None:
    """Validate and normalize an IPv4/IPv6/wildcard bind address."""
    if not isinstance(raw, str):
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        return None
    trimmed = raw.strip()
    if not trimmed or any(ch.isspace() for ch in trimmed):
        return None
    if trimmed.startswith("[") or trimmed.endswith("]"):
        if not (trimmed.startswith("[") and trimmed.endswith("]")):
            return None
        inner = trimmed[1:-1]
        if not inner or "%" in inner:
            return None
        try:
            addr = ipaddress.ip_address(inner)
        except ValueError:
            return None
        return inner if addr.version == 6 else None
    if "%" in trimmed:
        return None
    try:
        ipaddress.ip_address(trimmed)
    except ValueError:
        return None
    return trimmed


def _is_loopback_bind(addr: str) -> bool:
    try:
        ip = ipaddress.ip_address(addr)
        return ip.is_loopback
    except ValueError:
        return addr.strip().lower() == "localhost"


def _is_loopback_client(addr: str) -> bool:
    if addr in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
        return True
    cleaned = addr[7:] if addr.lower().startswith("::ffff:") else addr
    try:
        return ipaddress.ip_address(cleaned).is_loopback
    except ValueError:
        return False


def _is_loopback_host(host: str | None) -> bool:
    hostname = _extract_host_hostname(host)
    if not hostname:
        return False
    if hostname == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def _is_loopback_origin(origin: str | None) -> bool:
    if not origin:
        return True
    try:
        parsed = urlsplit(origin.strip())
    except ValueError:
        return False
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    if parsed.path or parsed.query or parsed.fragment:
        return False
    return _is_loopback_host(parsed.netloc)


def _is_wildcard_bind(addr: str) -> bool:
    return addr.strip().lower() in ("0.0.0.0", "::", "0:0:0:0:0:0:0:0")


def _extract_host_hostname(host: str | None) -> str | None:
    if not isinstance(host, str):
        return None
    trimmed = host.strip()
    if not trimmed or any(ch.isspace() or ch in "/\\@" for ch in trimmed):
        return None
    if trimmed.startswith("["):
        end = trimmed.find("]")
        if end <= 1:
            return None
        rest = trimmed[end + 1 :]
        if rest and not re.fullmatch(r":\d{1,5}", rest):
            return None
        inner = trimmed[1:end].lower()
        try:
            return inner if ipaddress.ip_address(inner).version == 6 else None
        except ValueError:
            return None
    if trimmed.count(":") > 1:
        return None
    if ":" in trimmed:
        h, p = trimmed.split(":", 1)
        if not re.fullmatch(r"\d{1,5}", p):
            return None
        return h.lower()
    return trimmed.lower()


def _is_ip_or_localhost_host(host: str | None) -> bool:
    """Anti-DNS-rebinding Host validation: accept only `localhost` or valid IPv4/IPv6 literals."""
    hostname = _extract_host_hostname(host)
    if not hostname:
        return False
    if hostname == "localhost":
        return True
    try:
        ipaddress.ip_address(hostname)
        return True
    except ValueError:
        return False


def _is_allowed_origin(origin: str | None, host: str | None) -> bool:
    if not origin:
        return True
    if _is_loopback_origin(origin):
        # A loopback Origin is only same-machine when the target Host is also loopback.
        return _is_loopback_host(host) if host is not None else False
    if not host or not _is_ip_or_localhost_host(host):
        return False
    try:
        parsed = urlsplit(origin.strip())
    except ValueError:
        return False
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    if parsed.path or parsed.query or parsed.fragment:
        return False
    if not _is_ip_or_localhost_host(parsed.netloc):
        return False
    return parsed.netloc.lower() == host.strip().lower()


_LAN_UNSET = object()
_IFF_UP = 0x1
_IFF_LOOPBACK = 0x8


class _IfAddrs(ctypes.Structure):
    pass


_IfAddrs._fields_ = [
    ("ifa_next", ctypes.POINTER(_IfAddrs)),
    ("ifa_name", ctypes.c_char_p),
    ("ifa_flags", ctypes.c_uint),
    ("ifa_addr", ctypes.c_void_p),
]


def _iter_interface_ipv4s() -> list[str]:
    """Enumerate non-loopback active interface IPv4s in OS order via POSIX `getifaddrs()`
    (matching Node's `os.networkInterfaces()`).

    Completely non-blocking (no DNS/NSS `getaddrinfo`, no directed-broadcast UDP sockets). Falls back
    on non-POSIX platforms to a unicast RFC 5737 TEST-NET-1 UDP routing lookup (zero packets sent).
    """
    discovered: list[str] = []
    try:
        libc = ctypes.CDLL(None)
        getifaddrs = libc.getifaddrs
        freeifaddrs = libc.freeifaddrs
        getifaddrs.argtypes = [ctypes.POINTER(ctypes.POINTER(_IfAddrs))]
        getifaddrs.restype = ctypes.c_int
        freeifaddrs.argtypes = [ctypes.POINTER(_IfAddrs)]
        freeifaddrs.restype = None

        head = ctypes.POINTER(_IfAddrs)()
        if getifaddrs(ctypes.byref(head)) == 0:
            try:
                cur = head
                is_bsd_sockaddr = sys.platform == "darwin" or "bsd" in sys.platform
                while cur:
                    entry = cur.contents
                    flags = int(entry.ifa_flags)
                    addr_ptr = entry.ifa_addr
                    if addr_ptr and (flags & _IFF_UP) and not (flags & _IFF_LOOPBACK):
                        raw = ctypes.string_at(addr_ptr, 8)
                        family = raw[1] if is_bsd_sockaddr else int.from_bytes(raw[0:2], sys.byteorder)
                        if family == socket.AF_INET:
                            ip_str = socket.inet_ntop(socket.AF_INET, raw[4:8])
                            if ip_str and ip_str not in discovered:
                                discovered.append(ip_str)
                    cur = entry.ifa_next
            finally:
                freeifaddrs(head)
            return discovered
    except (OSError, AttributeError, ValueError):
        pass

    # Non-POSIX fallback: unicast RFC 5737 TEST-NET-1 routing lookup (zero packets, never EACCES).
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 80))
            ip = sock.getsockname()[0]
            if isinstance(ip, str) and ip:
                discovered.append(ip)
    except OSError:
        pass
    return discovered


def resolve_lan_ipv4(candidates: Iterable[str] | None = None) -> str | None:
    """Resolve the host's first non-internal IPv4 address (matching `resolveLanIpv4()` in lan-host.ts).

    Prefers non-link-local IPv4 addresses over `169.254.x.x` link-local fallbacks.
    """
    if candidates is None:
        candidates = _iter_interface_ipv4s()

    link_local_fallback: str | None = None
    for raw in candidates:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip()
        if not cleaned:
            continue
        try:
            parsed_ip = ipaddress.ip_address(cleaned)
        except ValueError:
            continue
        if not isinstance(parsed_ip, ipaddress.IPv4Address):
            continue
        if parsed_ip.is_loopback or parsed_ip.is_unspecified:
            continue
        if parsed_ip.is_link_local:
            if link_local_fallback is None:
                link_local_fallback = str(parsed_ip)
            continue
        return str(parsed_ip)
    return link_local_fallback


def _format_local_url_host(bind: str) -> str:
    if _is_wildcard_bind(bind):
        return "[::1]" if ":" in bind else "127.0.0.1"
    if bind.strip().lower() in ("::1", "0:0:0:0:0:0:0:1"):
        return "[::1]"
    return f"[{bind}]" if ":" in bind else bind


def _format_display_url_host(bind: str, *, lan_ipv4: str | None | object = _LAN_UNSET) -> str:
    """Resolve the user-facing URL host for ``bind`` (matching `resolveReachableUrl()` in lan-host.ts).

    Internal same-host probes MUST keep using ``_format_local_url_host``; user-facing links and
    lockfile/display URLs resolve wildcard binds (`0.0.0.0` / `::`) to the host's LAN IPv4,
    falling back to `127.0.0.1` / `[::1]` only when bound to loopback or when no LAN IPv4 exists.
    """
    cleaned = _parse_bind_address(bind) or "127.0.0.1"
    if _is_wildcard_bind(cleaned):
        resolved_lan = (
            resolve_lan_ipv4() if lan_ipv4 is _LAN_UNSET else (lan_ipv4 if isinstance(lan_ipv4, str) else None)
        )
        if resolved_lan:
            return f"[{resolved_lan}]" if ":" in resolved_lan else resolved_lan
        return "[::1]" if ":" in cleaned else "127.0.0.1"
    if _is_loopback_bind(cleaned):
        return "[::1]" if ":" in cleaned else cleaned
    return f"[{cleaned}]" if ":" in cleaned else cleaned


def resolve_reachable_url(
    bind: str,
    port: int,
    *,
    path: str = "",
    lan_ipv4: str | None | object = _LAN_UNSET,
) -> str:
    """Build the user-facing reachable HTTP URL for a statuspage daemon."""
    host = _format_display_url_host(bind, lan_ipv4=lan_ipv4)
    url_path = "" if not path else (path if path.startswith("/") else f"/{path}")
    return f"http://{host}:{int(port)}{url_path}"


def write_lockfile(
    path: Path,
    port: int,
    *,
    hub: bool,
    bind: str = "127.0.0.1",
    lan_ipv4: str | None | object = _LAN_UNSET,
) -> None:
    """Atomically write ``~/.pi/statuspage-server.lock`` with owner-only permissions."""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "pid": os.getpid(),
        "port": int(port),
        "bind": bind,
        "url": resolve_reachable_url(bind, int(port), lan_ipv4=lan_ipv4),
        "hub": bool(hub),
        "startedAt": datetime.now(UTC).isoformat(timespec="seconds"),
    }
    tmp = path.with_suffix(".lock.tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)
    log.info("wrote statuspage lockfile path=%s port=%d pid=%d", path, port, os.getpid())


def remove_lockfile(path: Path) -> None:
    """Remove lockfile only if it still belongs to this process."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and raw.get("pid") not in (None, os.getpid()):
            return
    except (OSError, json.JSONDecodeError):
        pass
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _load_registry(path: Path) -> list[dict[str, str]]:
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    raw_repos = data.get("repos") if isinstance(data, dict) else data
    if not isinstance(raw_repos, list):
        return []
    entries: list[dict[str, str]] = []
    for item in raw_repos:
        if not isinstance(item, dict):
            continue
        repo_path = str(item.get("repo_path") or "").strip()
        if not repo_path:
            continue
        entries.append({
            "repo_path": repo_path,
            "label": str(item.get("label") or "").strip(),
            "out_dir": str(item.get("out_dir") or "").strip(),
        })
    return entries


def _save_registry(path: Path, targets: list[RepoTarget]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    payload = {
        "updated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "repos": [
            {
                "slug": t.slug,
                "label": t.label,
                "repo_path": str(t.repo_path),
                "out_dir": str(t.out_dir),
            }
            for t in targets
        ],
    }
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)


def _load_hub_targets(
    reg_path: Path,
    *,
    skip_qodo: bool = False,
) -> tuple[list[RepoTarget], set[str], set[Path]]:
    """Load hub targets from ``reg_path``, auto-pruning deleted, non-git, and network-mount entries atomically."""
    used_slugs: set[str] = set()
    seen_paths: set[Path] = set()
    targets: list[RepoTarget] = []
    pruned_paths: list[str] = []
    changed = False

    for saved in _load_registry(reg_path):
        raw_saved_path = saved["repo_path"]
        repo_mount = _unavailable_network_mount(raw_saved_path)
        if repo_mount is not None:
            log.warning(
                "network_mount_unavailable action=skip_registry_entry path=%s mountpoint=%s fstype=%s source=%s",
                raw_saved_path,
                repo_mount.mountpoint,
                repo_mount.fstype,
                repo_mount.source,
            )
            saved_path = _safe_lexical_path(raw_saved_path)
            state = _network_mount_state(repo_mount)
        else:
            saved_path = Path(raw_saved_path).resolve()
            state = _classify_repo_root(saved_path)
        if state in ("stale", "network_unavailable"):
            pruned_paths.append(str(saved_path))
            changed = True
            continue
        if state == "transient_error":
            log.warning("skipping_prune_transient_error path=%s", saved_path)
        if saved_path in seen_paths:
            changed = True
            continue
        seen_paths.add(saved_path)
        label = saved.get("label") or saved_path.name
        slug = _slugify(label, used_slugs)
        raw_out_dir = saved.get("out_dir") or ""
        out_unavailable = False
        if raw_out_dir:
            if _unavailable_network_mount(raw_out_dir) is not None:
                out_dir = _safe_lexical_path(raw_out_dir)
                out_unavailable = True
            else:
                out_dir = Path(raw_out_dir).resolve()
        else:
            default_out = saved_path / ".pi" / "tmp" / "statuspage"
            default_out_mount = _unavailable_network_mount(default_out)
            if default_out_mount is not None:
                log.warning(
                    "network_mount_unavailable action=preserve_registry_out path=%s mountpoint=%s fstype=%s source=%s",
                    default_out,
                    default_out_mount.mountpoint,
                    default_out_mount.fstype,
                    default_out_mount.source,
                )
                out_dir = _safe_lexical_path(default_out)
                out_unavailable = True
            else:
                out_dir = default_out.resolve()
        if state == "valid" and not out_unavailable:
            out_dir.mkdir(parents=True, exist_ok=True)
        targets.append(
            RepoTarget(
                slug=slug,
                label=label,
                repo_path=saved_path,
                out_dir=out_dir,
                config_path=None,
                skip_qodo=skip_qodo,
            )
        )

    if pruned_paths:
        log.info("pruned_stale_repos count=%d paths=%s", len(pruned_paths), pruned_paths)
    if changed and reg_path.is_file():
        try:
            _save_registry(reg_path, targets)
        except OSError as exc:
            log.warning("failed_to_persist_pruned_registry path=%s error=%s", reg_path, exc)
    return targets, used_slugs, seen_paths


def _utc_iso_after(delay_seconds: float) -> str:
    return datetime.fromtimestamp(time.time() + max(0.0, delay_seconds), tz=UTC).isoformat(timespec="seconds")


def _strip_jsonc_comments(raw: str) -> str:
    """Strip ``//`` and ``/* ... */`` comments while preserving JSON string literals."""
    out: list[str] = []
    i = 0
    n = len(raw)
    in_string = False
    escaped = False
    while i < n:
        ch = raw[i]
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and raw[i + 1] == "/":
            i += 2
            while i < n and raw[i] not in ("\n", "\r"):
                i += 1
            continue
        if ch == "/" and i + 1 < n and raw[i + 1] == "*":
            i += 2
            while i + 1 < n and not (raw[i] == "*" and raw[i + 1] == "/"):
                i += 1
            i = i + 2 if i + 1 < n else n
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _parse_refresh_interval_value(raw: Any) -> int | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        val = raw
    elif isinstance(raw, float) and math.isfinite(raw) and raw.is_integer():
        val = int(raw)
    else:
        return None
    if 0 <= val <= MAX_REFRESH_INTERVAL_MINUTES:
        return val
    return None


def _parse_refresh_interval_env(raw: str | None) -> int | None:
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not re.fullmatch(r"-?\d+", trimmed):
        return None
    try:
        val = int(trimmed, 10)
    except ValueError:
        return None
    return _parse_refresh_interval_value(val)


def _settings_file_candidates(settings_dir: Path) -> tuple[Path, Path]:
    return (
        settings_dir / "pi-config-settings.json",
        settings_dir / "pi-config-settings.jsonc",
    )


def _stat_settings_files(candidates: tuple[Path, ...]) -> tuple[tuple[int, int, int] | None, ...]:
    keys: list[tuple[int, int, int] | None] = []
    for path in candidates:
        try:
            st = os.stat(path)
            if stat.S_ISREG(st.st_mode):
                keys.append((st.st_mtime_ns, st.st_size, st.st_ino))
            else:
                keys.append(None)
        except OSError:
            keys.append(None)
    return tuple(keys)


def _read_refresh_interval_from_settings(candidates: tuple[Path, ...]) -> tuple[bool, int | None]:
    """Read ``statuspage_refresh_interval_minutes`` from global settings (`.json` then `.jsonc`).

    Returns ``(ok, interval)``. ``ok=False``: the file could not be read, try again. ``interval=None``: keep the
    previous interval; with ``ok=True`` the content is unusable, for example mid-write, until the file changes.
    """
    for path in candidates:
        try:
            st = os.stat(path)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        if st.st_size > AUTO_REFRESH_SETTINGS_MAX_BYTES:
            log.warning("ignoring oversized settings file path=%s size=%d", path, st.st_size)
            return True, None
        try:
            with path.open("r", encoding="utf-8") as fh:
                raw = fh.read(AUTO_REFRESH_SETTINGS_MAX_BYTES + 1)
            if len(raw.encode("utf-8")) > AUTO_REFRESH_SETTINGS_MAX_BYTES:
                log.warning("ignoring oversized settings file path=%s", path)
                return True, None
            parsed = json.loads(_strip_jsonc_comments(raw))
        except (OSError, ValueError) as exc:
            log.warning("settings_refresh_interval_parse_failed path=%s error_type=%s", path, type(exc).__name__)
            return not isinstance(exc, OSError), None
        if not isinstance(parsed, dict):
            log.warning("settings_refresh_interval_not_object path=%s", path)
            return True, None
        if "statuspage_refresh_interval_minutes" not in parsed:
            return True, DEFAULT_REFRESH_INTERVAL_MINUTES
        val = _parse_refresh_interval_value(parsed.get("statuspage_refresh_interval_minutes"))
        if val is None:
            log.warning("ignoring invalid statuspage_refresh_interval_minutes in path=%s", path)
            return True, DEFAULT_REFRESH_INTERVAL_MINUTES
        return True, val
    return True, DEFAULT_REFRESH_INTERVAL_MINUTES


class AutoRefreshManager:
    """Zero-LLM background refresh scheduler with stat-based zero-restart settings hot-reload."""

    def __init__(
        self,
        *,
        fixed_interval_minutes: int | None = None,
        settings_dir: Path | None = None,
        poll_seconds: float = AUTO_REFRESH_SETTINGS_POLL_SECONDS,
        unit_seconds: float = 60.0,
    ) -> None:
        self._lock = threading.Lock()
        self._fixed_interval = fixed_interval_minutes
        self._settings_candidates = _settings_file_candidates(
            settings_dir if settings_dir is not None else (Path.home() / ".pi")
        )
        self._poll_seconds = max(0.01, float(poll_seconds))
        self._unit_seconds = max(0.001, float(unit_seconds))
        self._last_stat: tuple[tuple[int, int, int] | None, ...] | None = None

        if fixed_interval_minutes is not None:
            interval = fixed_interval_minutes
        else:
            initial_stat = _stat_settings_files(self._settings_candidates)
            ok, val = _read_refresh_interval_from_settings(self._settings_candidates)
            if ok:
                self._last_stat = initial_stat
            interval = val if val is not None else DEFAULT_REFRESH_INTERVAL_MINUTES

        now_mono = time.monotonic()
        self._interval_minutes: int = interval
        self._running: bool = False
        self._last_run_at: str = ""
        self._last_error: str = ""
        self._instance_id: str = uuid.uuid4().hex
        self._version: int = 0
        self._anchor_mono: float = now_mono
        if interval > 0:
            delay = interval * self._unit_seconds
            self._next_due_mono: float | None = now_mono + delay
            self._next_run_at: str = _utc_iso_after(delay)
        else:
            self._next_due_mono = None
            self._next_run_at = ""

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "enabled": self._interval_minutes > 0,
                "interval_minutes": self._interval_minutes,
                "running": self._running,
                "last_run_at": self._last_run_at,
                "next_run_at": self._next_run_at,
                "last_error": self._last_error,
                "instance_id": self._instance_id,
                "version": self._version,
            }

    def is_enabled(self) -> bool:
        with self._lock:
            return self._interval_minutes > 0

    def get_version(self) -> int:
        with self._lock:
            return self._version

    def poll_settings(self) -> bool:
        """Stat global settings files (zero reads when unchanged) and hot-reload on change."""
        if self._fixed_interval is not None:
            return False
        current_stat = _stat_settings_files(self._settings_candidates)
        if current_stat == self._last_stat:
            return False
        ok, new_interval = _read_refresh_interval_from_settings(self._settings_candidates)
        if not ok:
            return False
        self._last_stat = current_stat
        if new_interval is None:
            return False
        return self.apply_interval(new_interval)

    def apply_interval(self, new_interval: int) -> bool:
        """Hot-reload interval in place without restarting the daemon."""
        now_mono = time.monotonic()
        with self._lock:
            if new_interval == self._interval_minutes:
                return False
            old_interval = self._interval_minutes
            self._interval_minutes = new_interval
            if new_interval <= 0:
                self._next_due_mono = None
                self._next_run_at = ""
            else:
                delay = new_interval * self._unit_seconds
                if old_interval <= 0:
                    # 0 -> N arms immediately from now.
                    self._anchor_mono = now_mono
                    if not self._running:
                        self._next_due_mono = now_mono + delay
                        self._next_run_at = _utc_iso_after(delay)
                else:
                    # old -> new preserves anchor so shortened intervals run immediately if overdue.
                    candidate_due = self._anchor_mono + delay
                    if not self._running:
                        self._next_due_mono = candidate_due
                        self._next_run_at = _utc_iso_after(max(0.0, candidate_due - now_mono))
            self._version += 1
        log.info("auto_refresh_interval_reloaded old=%d new=%d", old_interval, new_interval)
        return True

    def next_wait_seconds(self) -> tuple[bool, float]:
        """Return ``(is_due, wait_seconds)`` bounded by the settings stat poll interval."""
        now_mono = time.monotonic()
        with self._lock:
            if self._interval_minutes <= 0 or self._next_due_mono is None:
                return False, self._poll_seconds
            remaining = self._next_due_mono - now_mono
            if remaining <= 0:
                return True, 0.0
            return False, min(remaining, self._poll_seconds)

    def run_cycle(self, server: StatusPageHTTPServer) -> None:
        """Execute one zero-LLM refresh cycle: regenerate all registered repos.

        Usage is written exclusively by ``pi-ws-server`` into ``usage.db``;
        Status Page only reads that database and never scans local JSONL
        transcripts (zero dual path).
        """
        with self._lock:
            self._running = True
            self._next_run_at = ""
            self._version += 1
            interval_snapshot = self._interval_minutes

        errors: list[str] = []
        targets: list[RepoTarget] = []
        log.info("auto_refresh_cycle_start interval_minutes=%d", interval_snapshot)
        try:
            self.poll_settings()
            targets = server.all_targets()
            single_repo = not server.multi_repo
            for target in targets:
                if server.stop_event.is_set():
                    break
                self.poll_settings()
                if not self.is_enabled():
                    log.info("auto_refresh_cycle_aborted_disabled")
                    break
                if server.get_target(target.slug) is not target:
                    log.info("auto_refresh_skipped_removed slug=%s", target.slug)
                    continue
                mount = _target_unavailable_mount(target)
                if mount is not None:
                    log.warning(
                        "network_mount_unavailable action=skip_auto_refresh "
                        "slug=%s path=%s mountpoint=%s fstype=%s source=%s",
                        target.slug,
                        target.repo_path,
                        mount.mountpoint,
                        mount.fstype,
                        mount.source,
                    )
                    continue
                try:
                    code, detail, _finished_at = regenerate_target(
                        target,
                        use_global_lock=single_repo,
                        blocking=False,
                        stop_event=server.stop_event,
                    )
                    if code != 0 and not server.stop_event.is_set():
                        # The reason is the last line: a traceback starts with a fixed text.
                        snippet = (detail.strip() or f"exit {code}").splitlines()[-1][:200]
                        log.warning("auto_refresh_repo_failed slug=%s code=%d detail=%s", target.slug, code, snippet)
                        errors.append(f"{target.slug}: refresh failed (exit {code})")
                except Exception as exc:
                    log.warning("auto_refresh_repo_exception slug=%s error=%s", target.slug, exc)
                    errors.append(f"{target.slug}: refresh failed")
        finally:
            finished_mono = time.monotonic()
            finished_at = datetime.now(UTC).isoformat(timespec="seconds")
            err_summary = "; ".join(errors)[:500]
            with self._lock:
                self._running = False
                self._last_run_at = finished_at
                self._last_error = err_summary
                self._anchor_mono = finished_mono
                if self._interval_minutes > 0:
                    delay = self._interval_minutes * self._unit_seconds
                    self._next_due_mono = finished_mono + delay
                    self._next_run_at = _utc_iso_after(delay)
                else:
                    self._next_due_mono = None
                    self._next_run_at = ""
                self._version += 1
        log.info("auto_refresh_cycle_done targets=%d errors=%d", len(targets), len(errors))


def auto_refresh_loop(server: StatusPageHTTPServer) -> None:
    """Background daemon loop for periodic zero-LLM refresh and live settings hot-reload."""
    manager = server.auto_refresh
    stop_event = server.stop_event
    while not stop_event.is_set():
        manager.poll_settings()
        is_due, wait_s = manager.next_wait_seconds()
        if is_due:
            manager.run_cycle(server)
            continue
        if stop_event.wait(wait_s):
            return


def watch_targets(
    targets_source: list[RepoTarget] | Callable[[], list[RepoTarget]],
    *,
    watch_interval: float,
    debounce: float,
    stop_event: threading.Event,
    single_repo: bool,
) -> None:
    """Trigger debounced regeneration for each target only when its local fingerprint changes."""
    get_targets = targets_source if callable(targets_source) else (lambda: targets_source)
    initial = get_targets()
    last_fps: dict[str, tuple[tuple[str, int, int], ...]] = {}
    pending_fps: dict[str, tuple[tuple[str, int, int], ...]] = {}
    pending_since: dict[str, float | None] = {}
    first_dirty_at: dict[str, float | None] = {}
    logged_unavailable: set[str] = set()
    for t in initial:
        mount = _target_unavailable_mount(t)
        if mount is not None:
            logged_unavailable.add(t.slug)
            log.warning(
                "network_mount_unavailable action=skip_watch slug=%s path=%s mountpoint=%s fstype=%s source=%s",
                t.slug,
                t.repo_path,
                mount.mountpoint,
                mount.fstype,
                mount.source,
            )
            continue
        fp = compute_local_fingerprint(t.repo_path, t.out_dir)
        last_fps[t.slug] = fp
        pending_fps[t.slug] = fp
        pending_since[t.slug] = None
        first_dirty_at[t.slug] = None
    max_debounce_wait = max(debounce * 3.0, 10.0)

    while not stop_event.is_set():
        any_pending = any(v is not None for v in pending_since.values())
        wait_s = max(0.1, min(watch_interval, debounce)) if (any_pending and debounce > 0) else watch_interval
        if wait_s > 0 and stop_event.wait(wait_s):
            return

        targets = get_targets()
        active_slugs = {t.slug for t in targets}
        for stale in list(last_fps):
            if stale not in active_slugs:
                last_fps.pop(stale, None)
                pending_fps.pop(stale, None)
                pending_since.pop(stale, None)
                first_dirty_at.pop(stale, None)
        logged_unavailable.intersection_update(active_slugs)

        now = time.monotonic()
        for target in targets:
            slug = target.slug
            mount = _target_unavailable_mount(target)
            if mount is not None:
                if slug not in logged_unavailable:
                    logged_unavailable.add(slug)
                    log.warning(
                        "network_mount_unavailable action=skip_watch slug=%s path=%s mountpoint=%s fstype=%s source=%s",
                        slug,
                        target.repo_path,
                        mount.mountpoint,
                        mount.fstype,
                        mount.source,
                    )
                continue
            logged_unavailable.discard(slug)
            current_fp = compute_local_fingerprint(target.repo_path, target.out_dir)
            if slug not in last_fps:
                last_fps[slug] = current_fp
                pending_fps[slug] = current_fp
                pending_since[slug] = None
                first_dirty_at[slug] = None
                continue
            if current_fp != pending_fps[slug]:
                pending_fps[slug] = current_fp
                pending_since[slug] = now
                dirty_start = first_dirty_at[slug]
                if dirty_start is None:
                    dirty_start = now
                    first_dirty_at[slug] = dirty_start
                if debounce > 0 and (now - dirty_start) < max_debounce_wait:
                    continue

            ps = pending_since[slug]
            fd = first_dirty_at[slug]
            if ps is not None and (
                debounce <= 0 or (now - ps) >= debounce or (fd is not None and (now - fd) >= max_debounce_wait)
            ):
                pending_since[slug] = None
                first_dirty_at[slug] = None
                if pending_fps[slug] != last_fps[slug]:
                    regenerate_target(target, use_global_lock=single_repo)
                    refreshed_fp = compute_local_fingerprint(target.repo_path, target.out_dir)
                    last_fps[slug] = refreshed_fp
                    pending_fps[slug] = refreshed_fp


def _read_status_snapshot(
    status_path: Path,
    last_stat: tuple[int, int, int] | None,
) -> tuple[tuple[int, int, int] | None, str | None, str]:
    """Check ``status.json`` by stat first; hash and parse ``generated_at`` only when stat changes."""
    if _unavailable_network_mount(status_path) is not None:
        return last_stat, None, ""
    try:
        st = status_path.stat()
    except OSError:
        return None, None, ""
    stat_key = (st.st_ino, st.st_mtime_ns, st.st_size)
    if stat_key == last_stat:
        return stat_key, None, ""
    try:
        raw = status_path.read_bytes()
    except OSError:
        return last_stat, None, ""
    digest = hashlib.sha256(raw).hexdigest()
    generated_at = ""
    try:
        parsed = json.loads(raw.decode("utf-8"))
        if isinstance(parsed, dict):
            generated_at = str(parsed.get("generated_at") or "")
    except (UnicodeDecodeError, json.JSONDecodeError):
        pass
    return stat_key, digest, generated_at


def _fetch_live_ws_sessions(timeout: float = 0.75) -> list[dict[str, Any]] | None:
    """Fetch live pi-ws-server sessions; ``None`` when the server does not answer."""
    try:
        sessions = _load_statuspage_mod()._fetch_sessions_json(timeout=timeout)
    except Exception as exc:
        log.debug("live ws sessions fetch failed error=%s", exc)
        return None
    return [s for s in sessions if isinstance(s, dict)] if isinstance(sessions, list) else None


def _fetch_service_ports() -> dict[str, int] | None:
    """Ports of the web pages that run next to this one; ``None`` when the hub does not answer."""
    mod = _load_statuspage_mod()
    pages = (mod._probe_pi_ws_health(timeout=0.75) or {}).get("runningPages")
    if not isinstance(pages, dict):
        return None
    return {name: port for name, raw in pages.items() if (port := mod._parse_port(raw))}


def _session_repo_slug(sessions: list[dict[str, Any]], targets: list[RepoTarget], session_id: str) -> str:
    """The repo a session works in, also for a peer in its own clone; ``""`` when it is not on this page."""
    session = next((s for s in sessions if s.get("sessionId") == session_id), None)
    if session is None:
        return ""
    origin = _load_statuspage_mod().session_repo_origin(session).lower()
    folder = str(session.get("projectRoot") or session.get("cwd") or "").rstrip("/")
    machine = str(session.get("machine") or "")
    best, slug = (False, False, False), ""
    for target in targets:
        state = target.remote
        identity = state.origin if state is not None else target.local_identity()
        path = (state.main_path if state is not None else str(target.repo_path)).rstrip("/")
        same_repo = bool(origin) and identity.lower() == origin
        same_folder = bool(path) and f"{folder}/".startswith(f"{path}/")
        score = (same_repo, machine == (state.machine if state is not None else ""), same_folder)
        if (same_repo or same_folder) and score > best:
            best, slug = score, target.slug
    return slug


def _collect_remote_repo_states(
    sessions: list[dict[str, Any]], local_identities: set[str]
) -> dict[tuple[str, str], RemoteRepoState]:
    """Group live sessions of other machines by machine and repo, without the repos that are local too.

    Two clones of one repo on one machine are one entry; the newest session of each clone reports its worktrees.
    """
    mod = _load_statuspage_mod()
    clones: dict[tuple[str, str], dict[str, tuple[str, list[dict[str, Any]]]]] = {}
    session_ids: dict[tuple[str, str], list[str]] = {}
    origins: dict[tuple[str, str], str] = {}
    for session in sessions:
        if not mod.is_remote_interactive_session(session):
            continue
        origin = mod.session_repo_origin(session)
        repo = session.get("repo")
        raw_worktrees = repo.get("worktrees") if isinstance(repo, dict) else None
        worktrees = [
            wt
            for wt in (raw_worktrees if isinstance(raw_worktrees, list) else [])
            if isinstance(wt, dict) and wt.get("path")
        ]
        if not worktrees or (origin and origin.lower() in local_identities):
            continue
        machine = str(session.get("machine") or "").strip() or "remote"
        main_path = str(next((wt for wt in worktrees if wt.get("isMain") is True), worktrees[0])["path"])
        key = (machine, origin.lower() or main_path)
        seen_at = str(session.get("lastSeenAt") or "")
        known = clones.setdefault(key, {}).get(main_path)
        if known is None or seen_at > known[0]:
            clones[key][main_path] = (seen_at, worktrees)
        session_ids.setdefault(key, []).append(str(session.get("sessionId") or ""))
        origins[key] = origin
    return {
        key: RemoteRepoState(
            machine=key[0],
            origin=origins[key],
            session_ids=sorted(session_ids[key]),
            worktrees=[wt for _main, (_seen, wts) in sorted(by_main.items()) for wt in wts],
        )
        for key, by_main in clones.items()
    }


def refresh_local_repos(server: StatusPageHTTPServer) -> None:
    """Build the saved pages of the local repos again: an older version may have written them."""
    for target in server.snapshot_targets():
        if server.stop_event.is_set():
            return
        try:
            regenerate_target(target, use_global_lock=not server.multi_repo, stop_event=server.stop_event)
        except Exception:
            log.exception("local_repo_start_refresh_failed slug=%s", target.slug)


def remote_repos_loop(server: StatusPageHTTPServer) -> None:
    """Follow the repos of other machines and refresh each one after its reported state changed."""
    while not server.stop_event.is_set():
        try:
            server.sync_remote_repos(_fetch_live_ws_sessions())
            for target in server.take_remote_refresh():
                regenerate_target(target, stop_event=server.stop_event)
        except Exception:
            log.exception("remote_repos_sync_failed")
        if server.stop_event.wait(REMOTE_SYNC_INTERVAL_SECONDS):
            return


def _normalize_remote_sessions(raw: Any) -> dict[str, Any]:
    """Normalize a ``remote_sessions`` payload to ``{"count": int, "machines": list[str]}``."""
    if not isinstance(raw, dict):
        return {"count": 0, "machines": []}
    raw_count = raw.get("count")
    try:
        count = max(0, int(raw_count)) if not isinstance(raw_count, bool) and raw_count is not None else 0
    except (TypeError, ValueError):
        count = 0
    raw_machines = raw.get("machines")
    machines = (
        sorted({m.strip() for m in raw_machines if isinstance(m, str) and m.strip()})
        if isinstance(raw_machines, list)
        else []
    )
    return {"count": count, "machines": machines}


def _repo_summary_entry(
    target: RepoTarget,
    *,
    live_sessions: list[dict[str, Any]] | None = None,
    hub_reachable: bool = True,
) -> dict[str, Any]:
    name = target.label
    summary: dict[str, Any] = {}
    generated_at = ""
    raw_remote_sessions: Any = None
    status_path = target.out_dir / "status.json"
    if _unavailable_network_mount(status_path) is None and status_path.is_file():
        try:
            data = json.loads(status_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                name = str(data.get("repo") or name)
                raw_summary = data.get("summary")
                summary = raw_summary if isinstance(raw_summary, dict) else {}
                generated_at = str(data.get("generated_at") or "")
                raw_remote_sessions = data.get("remote_sessions")
        except (OSError, json.JSONDecodeError):
            pass
    if target.remote is not None:
        session_ids = target.remote.session_ids
        machines = [target.remote.machine] if session_ids else []
        remote_sessions = {"count": len(session_ids), "machines": machines}
    elif live_sessions is not None:
        matched = _load_statuspage_mod().match_remote_interactive_sessions(live_sessions, target.local_identity())
        session_ids = matched["session_ids"]
        remote_sessions = _normalize_remote_sessions(matched)
    else:
        session_ids = []
        remote_sessions = _normalize_remote_sessions(raw_remote_sessions)
    remote: dict[str, Any] | None = None
    if target.remote is not None:
        remote = {
            "machine": target.remote.machine,
            "origin": target.remote.origin,
            "state": ("connected" if hub_reachable else "unknown") if target.remote.connected else "disconnected",
            "disconnected_at": target.remote.disconnected_at,
        }
    return {
        "slug": target.slug,
        "label": target.label,
        "name": name,
        "path": target.remote.main_path if target.remote is not None else str(target.repo_path),
        **({"remote": remote} if remote is not None else {}),
        "generated_at": generated_at,
        "summary": summary,
        "remote_sessions": remote_sessions,
        "remote_session_ids": session_ids,
        "index_url": f"/r/{target.slug}/index.html",
        "status_url": f"/r/{target.slug}/status.json",
        "refresh_url": f"/r/{target.slug}/refresh",
        "events_url": f"/r/{target.slug}/events",
        "last_refresh_url": f"/r/{target.slug}/last-refresh",
    }


def _sanitize_label(raw: str) -> str:
    cleaned = "".join(ch for ch in raw if ch >= " " and ch != "\x7f").strip()
    return cleaned[:128]


def _fallback_html(target: RepoTarget | None, *, has_ready: bool | None = None, label: str = "") -> bytes:
    label = _sanitize_label(target.label if target is not None else label) or "Projects"
    safe_label = html_escape(label, quote=True)
    template = (Path(__file__).parent / "statuspage.html").read_text(encoding="utf-8")
    effective_ready = (
        bool(has_ready) if has_ready is not None else (_any_target_has_ready([target]) if target is not None else False)
    )
    empty_payload: dict[str, Any] = {
        "generated_at": "",
        "repo": label,
        "prs": [],
        "no_pr": [],
        "scratch": [],
        "merged": [],
        "coms_peers": [],
        "remote_sessions": {"count": 0, "machines": []},
        "open_issues": [],
        "stage": None,
        "attention": [],
        "summary": {"open": 0, "qodo_approved": 0, "failing_check": 0, "ready_for_user": 0},
    }
    replacements = {
        "__TITLE__": f"{safe_label} — Status Page",
        "__FAVICON__": _statuspage_favicon_data_uri(effective_ready),
        "__SHARED_THEME_CSS__": _load_shared_theme_css(),
        "__SHARED_WEB_UI_JS__": str(_load_statuspage_mod().load_shared_web_ui_js()),
        "__HEADING__": f"{safe_label} PR status <span>— CI, reviews</span>",
        "__META__": "",
        "__DATA__": json.dumps(empty_payload).replace("</", "<\\/"),
        "__PODMAN_BUILD__": "",
        "__STAGE__": "",
        "__ATTENTION__": "",
        "__CARDS__": "",
        "__NO_PR__": "",
        "__RUNNING_AGENTS__": "",
        "__COMS_PEERS__": "",
        "__OPEN_ISSUES__": "",
        "__MERGED__": "",
    }
    pattern = re.compile("|".join(re.escape(k) for k in replacements))
    html = pattern.sub(lambda m: replacements[m.group(0)], template)
    return html.encode("utf-8")


class StatusPageHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        *,
        targets: list[RepoTarget],
        multi_repo: bool,
        stop_event: threading.Event,
        hub_mode: bool = False,
        registry_path: Path | None = None,
        default_skip_qodo: bool = False,
        usage_db_path: Path | None = None,
        auto_refresh: AutoRefreshManager | None = None,
        settings_dir: Path | None = None,
    ) -> None:
        self.targets_lock = threading.RLock()
        loaded_targets = list(targets)
        if hub_mode and not loaded_targets and registry_path is not None and registry_path.is_file():
            loaded_targets, _used, _seen = _load_hub_targets(registry_path, skip_qodo=default_skip_qodo)
        self.targets = loaded_targets
        self.targets_by_slug = {t.slug: t for t in self.targets}
        self.multi_repo = multi_repo or hub_mode
        self.hub_mode = hub_mode
        self.registry_path = registry_path
        self.default_skip_qodo = default_skip_qodo
        self.usage_db_path = usage_db_path
        self.auto_refresh = auto_refresh if auto_refresh is not None else AutoRefreshManager(settings_dir=settings_dir)
        self.repos_version = 0
        # Repos of other machines, known from ``pi-ws-server`` only: (machine, identity or path) -> target.
        self.remote_targets: dict[tuple[str, str], RepoTarget] = {}
        self.remote_hub_reachable = True
        # Registered repos whose folder could not be read at the last check: reported once, not on every check.
        self.unreadable_repos: set[Path] = set()
        self.stop_event = stop_event
        self.out_dir = str(self.targets[0].out_dir) if self.targets else ""
        bind_host = server_address[0]
        self.bind_address = bind_host
        self.is_loopback_bind = _is_loopback_bind(bind_host)
        try:
            if ipaddress.ip_address(bind_host).version == 6:
                self.address_family = socket.AF_INET6
        except ValueError:
            pass
        super().__init__(server_address, handler_cls)

    def handle_error(self, request: Any, client_address: Any) -> None:
        """A browser that closed its connection early is not an error; everything else is reported."""
        if isinstance(sys.exc_info()[1], ConnectionError):
            log.debug("client_disconnected")
            return
        super().handle_error(request, client_address)

    def snapshot_targets(self) -> list[RepoTarget]:
        with self.targets_lock:
            return list(self.targets)

    def all_targets(self) -> list[RepoTarget]:
        """Local repos, then the repos of other machines."""
        with self.targets_lock:
            return [*self.targets, *self.remote_targets.values()]

    def get_target(self, slug: str) -> RepoTarget | None:
        with self.targets_lock:
            return self.targets_by_slug.get(slug) or next(
                (t for t in self.remote_targets.values() if t.slug == slug), None
            )

    def sync_remote_repos(self, sessions: list[dict[str, Any]] | None) -> None:
        """Update the repos of other machines from live hub sessions (``None``: the hub did not answer)."""
        if not self.hub_mode or self.registry_path is None:
            return
        local = {ident.lower() for t in self.snapshot_targets() if (ident := t.local_identity())}
        reported = _collect_remote_repo_states(sessions or [], local)
        now = time.monotonic()
        with self.targets_lock:
            changed = self.remote_hub_reachable != (sessions is not None)
            self.remote_hub_reachable = sessions is not None
            for key, target in list(self.remote_targets.items()):
                state = target.remote
                assert state is not None
                if state.origin.lower() in local:
                    del self.remote_targets[key]
                    changed = True
                elif sessions is None or key in reported:
                    continue
                elif state.connected:
                    state.connected = False
                    state.disconnected_at = datetime.now(UTC).isoformat(timespec="seconds")
                    state.disconnected_mono = now
                    state.session_ids = []
                    changed = True
                    log.info("remote_repo_disconnected slug=%s machine=%s", target.slug, state.machine)
                elif now - state.disconnected_mono >= REMOTE_DISCONNECTED_KEEP_SECONDS:
                    del self.remote_targets[key]
                    changed = True
            for key, new in reported.items():
                known = self.remote_targets.get(key)
                if known is None or known.remote is None:
                    self.remote_targets[key] = self._new_remote_target(key, new)
                    changed = True
                    continue
                old = known.remote
                same_git = old.worktrees == new.worktrees
                if old.connected and same_git and old.session_ids == new.session_ids:
                    continue
                new.refreshed_mono = old.refreshed_mono
                new.needs_refresh = True
                known.remote = new
                changed = True
            if changed:
                self.repos_version += 1

    def _new_remote_target(self, key: tuple[str, str], state: RemoteRepoState) -> RepoTarget:
        label = (state.origin or state.main_path.rstrip("/")).rsplit("/", 1)[-1] or "repo"
        used = {t.slug for t in (*self.targets, *self.remote_targets.values())}
        slug = _slugify(f"{label}-{state.machine}", used)
        assert self.registry_path is not None
        # Not by slug: another repo can get the same slug after a restart and must not find these files.
        digest = hashlib.sha256("\0".join(key).encode()).hexdigest()[:16]
        out_dir = self.registry_path.parent / "remote" / digest
        log.info("remote_repo_added slug=%s machine=%s origin=%s", slug, state.machine, state.origin or "-")
        return RepoTarget(
            slug=slug,
            label=label,
            repo_path=out_dir,
            out_dir=out_dir,
            skip_qodo=self.default_skip_qodo,
            remote=state,
        )

    def take_remote_refresh(self) -> list[RepoTarget]:
        """Remote repos whose reported state changed and whose last refresh is not too recent."""
        now = time.monotonic()
        due: list[RepoTarget] = []
        with self.targets_lock:
            for target in self.remote_targets.values():
                state = target.remote
                if state is None or not state.needs_refresh or not state.connected:
                    continue
                if state.refreshed_mono is not None and now - state.refreshed_mono < REMOTE_REFRESH_MIN_SECONDS:
                    continue
                state.needs_refresh = False
                state.refreshed_mono = now
                due.append(target)
        return due

    def prune_stale_targets(self) -> list[str]:
        """Remove registered repos whose directory is gone, no longer a git repository, or on a network mount."""
        with self.targets_lock:
            kept: list[RepoTarget] = []
            pruned_slugs: list[str] = []
            pruned_paths: list[str] = []
            unreadable: set[Path] = set()
            for target in self.targets:
                state = _classify_repo_root(target.repo_path)
                if state in ("stale", "network_unavailable"):
                    pruned_slugs.append(target.slug)
                    pruned_paths.append(str(target.repo_path))
                else:
                    if state == "transient_error":
                        unreadable.add(target.repo_path)
                        if target.repo_path not in self.unreadable_repos:
                            log.warning("skipping_prune_transient_error slug=%s path=%s", target.slug, target.repo_path)
                    kept.append(target)
            self.unreadable_repos = unreadable
            if not pruned_slugs:
                return []
            self.targets = kept
            self.targets_by_slug = {t.slug: t for t in kept}
            self.out_dir = str(self.targets[0].out_dir) if self.targets else ""
            self.repos_version += 1
            if self.registry_path is not None:
                try:
                    _save_registry(self.registry_path, self.targets)
                except OSError as exc:
                    log.warning("failed_to_persist_pruned_registry path=%s error=%s", self.registry_path, exc)
        log.info("pruned_stale_repos count=%d slugs=%s paths=%s", len(pruned_slugs), pruned_slugs, pruned_paths)
        return pruned_slugs

    def register_repo(
        self,
        repo_path: Path,
        *,
        label: str = "",
        out_dir: Path | None = None,
        config_path: Path | None = None,
        skip_qodo: bool | None = None,
    ) -> tuple[RepoTarget, bool]:
        mount = _unavailable_network_mount(repo_path)
        if mount is not None:
            log.warning(
                "network_mount_unavailable action=reject_register path=%s mountpoint=%s fstype=%s source=%s",
                repo_path,
                mount.mountpoint,
                mount.fstype,
                mount.source,
            )
            raise ValueError(f"network mounts are not read: {repo_path} (mount {mount.mountpoint}, {mount.fstype})")
        if out_dir is not None:
            out_mount = _unavailable_network_mount(out_dir)
            if out_mount is not None:
                log.warning(
                    "network_mount_unavailable action=reject_register_out path=%s mountpoint=%s fstype=%s source=%s",
                    out_dir,
                    out_mount.mountpoint,
                    out_mount.fstype,
                    out_mount.source,
                )
                raise ValueError(
                    f"network mounts are not read: {out_dir} (mount {out_mount.mountpoint}, {out_mount.fstype})"
                )
        resolved_input = repo_path.resolve()
        if not resolved_input.is_dir():
            raise ValueError(f"directory does not exist: {resolved_input}")
        git_mount = _repo_git_unavailable_mount(resolved_input)
        if git_mount is not None:
            log.warning(
                "network_mount_unavailable action=reject_register_git path=%s mountpoint=%s fstype=%s source=%s",
                resolved_input / ".git",
                git_mount.mountpoint,
                git_mount.fstype,
                git_mount.source,
            )
            raise ValueError(
                f"network mounts are not read: {resolved_input / '.git'} "
                f"(mount {git_mount.mountpoint}, {git_mount.fstype})"
            )
        git_root = _find_git_root(resolved_input)
        if git_root is None:
            raise ValueError(f"not a git repository: {resolved_input}")
        resolved_repo = git_root
        if out_dir is None:
            default_out = resolved_repo / ".pi" / "tmp" / "statuspage"
            default_out_mount = _unavailable_network_mount(default_out)
            if default_out_mount is not None:
                log.warning(
                    "network_mount_unavailable action=reject_register_default_out "
                    "path=%s mountpoint=%s fstype=%s source=%s",
                    default_out,
                    default_out_mount.mountpoint,
                    default_out_mount.fstype,
                    default_out_mount.source,
                )
                raise ValueError(
                    f"network mounts are not read: {default_out} "
                    f"(mount {default_out_mount.mountpoint}, {default_out_mount.fstype})"
                )
            resolved_out = default_out.resolve()
        else:
            resolved_out = out_dir.resolve()
        resolved_out.mkdir(parents=True, exist_ok=True)
        with self.targets_lock:
            for existing in self.targets:
                if existing.repo_path == resolved_repo:
                    changed = False
                    if label and label != existing.label:
                        existing.label = label
                        changed = True
                    if out_dir is not None and resolved_out != existing.out_dir:
                        existing.out_dir = resolved_out
                        changed = True
                    if changed:
                        self.repos_version += 1
                        if self.registry_path is not None:
                            _save_registry(self.registry_path, self.targets)
                    return existing, False
            used = {t.slug for t in self.all_targets()}
            effective_label = label.strip() or resolved_repo.name
            slug = _slugify(effective_label, used)
            target = RepoTarget(
                slug=slug,
                label=effective_label,
                repo_path=resolved_repo,
                out_dir=resolved_out,
                config_path=config_path,
                skip_qodo=self.default_skip_qodo if skip_qodo is None else bool(skip_qodo),
            )
            self.targets.append(target)
            self.targets_by_slug[slug] = target
            if len(self.targets) > 1 or self.hub_mode:
                self.multi_repo = True
            if not self.out_dir:
                self.out_dir = str(target.out_dir)
            self.repos_version += 1
            if self.registry_path is not None:
                _save_registry(self.registry_path, self.targets)
            return target, True

    def unregister_repo(self, slug: str) -> bool:
        with self.targets_lock:
            remote_key = next((k for k, t in self.remote_targets.items() if t.slug == slug), None)
            if remote_key is not None:
                del self.remote_targets[remote_key]
                self.repos_version += 1
                return True
            target = self.targets_by_slug.pop(slug, None)
            if target is None:
                return False
            self.targets = [t for t in self.targets if t.slug != slug]
            self.out_dir = str(self.targets[0].out_dir) if self.targets else ""
            self.repos_version += 1
            if self.registry_path is not None:
                _save_registry(self.registry_path, self.targets)
            return True


class StatusPageHandler(BaseHTTPRequestHandler):
    server: StatusPageHTTPServer

    def log_message(self, format: str, *args: Any) -> None:
        """Silence per-request access logs."""

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Pragma", "no-cache")
        super().end_headers()

    def _send_bytes(self, status: int, content_type: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", body)

    def _reject_disallowed_request(self) -> bool:
        """Honor configured pi_ws_bind across all routes with Host and Origin validation."""
        client_ip = self.client_address[0] if self.client_address else ""
        host = self.headers.get("Host")
        origin = self.headers.get("Origin")
        if getattr(self.server, "is_loopback_bind", True):
            if not _is_loopback_client(client_ip):
                log.warning("rejected non-loopback client ip=%s", client_ip)
                self._send_json(403, {"error": "loopback only"})
                return True
            if host is not None and not _is_loopback_host(host):
                log.warning("rejected non-loopback Host header host=%s", host)
                self._send_json(403, {"error": "forbidden host"})
                return True
            if origin and not _is_loopback_origin(origin):
                log.warning("rejected non-loopback Origin header origin=%s", origin)
                self._send_json(403, {"error": "forbidden origin"})
                return True
            return False
        if host is not None and not _is_ip_or_localhost_host(host):
            log.warning("rejected DNS-rebound Host header host=%s", host)
            self._send_json(403, {"error": "forbidden host"})
            return True
        if origin and (
            (_is_loopback_origin(origin) and not _is_loopback_client(client_ip)) or not _is_allowed_origin(origin, host)
        ):
            log.warning("rejected cross-origin request origin=%s host=%s client=%s", origin, host, client_ip)
            self._send_json(403, {"error": "forbidden origin"})
            return True
        return False

    def _serve_file(self, out_dir: Path, rel_path: str, *, fallback_target: RepoTarget | None = None) -> None:
        clean_rel = rel_path.lstrip("/") or "index.html"
        if clean_rel not in _SERVABLE_FILES:
            self._send_json(404, {"error": f"not found: {clean_rel}"})
            return
        mount = _unavailable_network_mount(out_dir)
        if mount is not None:
            if clean_rel == "index.html" and fallback_target is not None:
                is_multi = self.server.multi_repo or self.server.hub_mode
                scope = self.server.all_targets() if is_multi else [fallback_target]
                has_ready = _any_target_has_ready(scope)
                body = _fallback_html(fallback_target, has_ready=has_ready)
                if has_ready:
                    body = _inject_hub_favicon(body, has_ready=True)
                self._send_bytes(200, "text/html; charset=utf-8", body)
                return
            self._send_json(503, {"error": f"network mounts are not read: {mount.mountpoint} ({mount.fstype})"})
            return
        try:
            root = out_dir.resolve()
            candidate = (root / clean_rel).resolve()
            candidate.relative_to(root)
        except ValueError:
            self._send_json(403, {"error": "forbidden"})
            return

        if not candidate.is_file():
            if clean_rel == "index.html" and fallback_target is not None:
                is_multi = self.server.multi_repo or self.server.hub_mode
                scope = self.server.all_targets() if is_multi else [fallback_target]
                has_ready = _any_target_has_ready(scope)
                body = _fallback_html(fallback_target, has_ready=has_ready)
                if has_ready:
                    body = _inject_hub_favicon(body, has_ready=True)
                self._send_bytes(200, "text/html; charset=utf-8", body)
                return
            self._send_json(404, {"error": f"not found: {clean_rel}"})
            return

        ctype, _ = mimetypes.guess_type(str(candidate))
        if not ctype:
            ctype = "application/octet-stream"
        if ctype.startswith(("text/", "application/json", "application/javascript")):
            ctype = f"{ctype}; charset=utf-8"
        try:
            data = candidate.read_bytes()
        except OSError as exc:
            self._send_json(500, {"error": str(exc)})
            return
        if clean_rel == "index.html" and (self.server.multi_repo or self.server.hub_mode):
            data = _inject_hub_favicon(data, has_ready=_any_target_has_ready(self.server.all_targets()))
        self._send_bytes(200, ctype, data)

    def _handle_refresh(self, target: RepoTarget) -> None:
        mount = _target_unavailable_mount(target)
        if mount is not None:
            finished_at = datetime.now(UTC).isoformat(timespec="seconds")
            detail = f"network mounts are not read: {mount.mountpoint} ({mount.fstype})"
            log.warning(
                "network_mount_unavailable action=reject_refresh slug=%s path=%s mountpoint=%s fstype=%s source=%s",
                target.slug,
                target.repo_path,
                mount.mountpoint,
                mount.fstype,
                mount.source,
            )
            target.set_last_refresh(at=finished_at, ok=False, detail=detail, digest="")
            self._send_json(503, {"ok": False, "generated_at": finished_at, "detail": detail})
            return
        code, detail, finished_at = regenerate_target(target, use_global_lock=not self.server.multi_repo)
        if code != 0:
            self._send_json(500, {"ok": False, "generated_at": finished_at, "detail": detail})
            return
        status_path = target.out_dir / "status.json"
        try:
            payload = json.loads(status_path.read_text(encoding="utf-8"))
            if not isinstance(payload, dict):
                raise TypeError("status.json root is not an object")
        except (OSError, json.JSONDecodeError, TypeError) as exc:
            self._send_json(500, {"ok": False, "generated_at": finished_at, "detail": f"status.json unreadable: {exc}"})
            return
        payload["refresh"] = {"ok": True, "finished_at": finished_at, "detail": detail}
        self._send_json(200, payload)

    def _handle_sse(self, single_slug: str | None = None) -> None:
        stop_event = self.server.stop_event
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        def current_targets() -> list[RepoTarget]:
            if single_slug is not None:
                t = self.server.get_target(single_slug)
                return [t] if t is not None else []
            return self.server.all_targets()

        state: dict[str, tuple[tuple[int, int, int] | None, str]] = {}
        for target in current_targets():
            st, digest, _ = _read_status_snapshot(target.out_dir / "status.json", None)
            state[target.slug] = (st, digest or "")
        last_repos_version = self.server.repos_version
        last_auto_refresh_version = self.server.auto_refresh.get_version()

        last_keepalive = time.monotonic()
        try:
            self.wfile.write(b": connected\n\n")
            initial_ar = json.dumps(self.server.auto_refresh.snapshot(), ensure_ascii=False)
            self.wfile.write(f"event: auto_refresh\ndata: {initial_ar}\n\n".encode())
            self.wfile.flush()

            while not stop_event.wait(SSE_POLL_INTERVAL_SECONDS):
                sent_update = False
                if single_slug is None and self.server.repos_version != last_repos_version:
                    last_repos_version = self.server.repos_version
                    frame = f"event: repos\ndata: {json.dumps({'version': last_repos_version})}\n\n".encode()
                    self.wfile.write(frame)
                    self.wfile.flush()
                    sent_update = True
                    last_keepalive = time.monotonic()

                ar_version = self.server.auto_refresh.get_version()
                if ar_version != last_auto_refresh_version:
                    last_auto_refresh_version = ar_version
                    ar_payload = json.dumps(self.server.auto_refresh.snapshot(), ensure_ascii=False)
                    self.wfile.write(f"event: auto_refresh\ndata: {ar_payload}\n\n".encode())
                    self.wfile.flush()
                    sent_update = True
                    last_keepalive = time.monotonic()

                watched = current_targets()
                for target in watched:
                    prev_stat, prev_hash = state.get(target.slug, (None, ""))
                    stat_key, digest, generated_at = _read_status_snapshot(target.out_dir / "status.json", prev_stat)
                    if digest is not None and digest != prev_hash:
                        state[target.slug] = (stat_key, digest)
                        event_payload: dict[str, Any] = {"generated_at": generated_at}
                        if single_slug is None and (self.server.multi_repo or self.server.hub_mode or len(watched) > 1):
                            event_payload["slug"] = target.slug
                        frame = f"event: update\ndata: {json.dumps(event_payload, ensure_ascii=False)}\n\n".encode()
                        self.wfile.write(frame)
                        self.wfile.flush()
                        sent_update = True
                        last_keepalive = time.monotonic()
                    else:
                        state[target.slug] = (stat_key, prev_hash)

                if not sent_update:
                    now = time.monotonic()
                    if (now - last_keepalive) >= KEEPALIVE_INTERVAL_SECONDS:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
                        last_keepalive = now
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

    def _resolve_prefixed(self, path: str) -> tuple[RepoTarget | None, str] | None:
        """Parse ``/r/<slug>/...`` routes. Returns ``None`` if path does not start with ``/r/``."""
        if not path.startswith("/r/"):
            return None
        rest = path[3:]
        if "/" in rest:
            raw_slug, sub = rest.split("/", 1)
        else:
            raw_slug, sub = rest, ""
        slug = unquote(raw_slug)
        target = self.server.get_target(slug)
        return target, "/" + sub

    def _read_json_body(self) -> dict[str, Any] | None:
        raw_len = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json(400, {"error": "invalid Content-Length"})
            return None
        if length < 0 or length > MAX_BODY_BYTES:
            self._send_json(413, {"error": "payload too large"})
            return None
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"error": "invalid JSON body"})
            return None
        if not isinstance(parsed, dict):
            self._send_json(400, {"error": "JSON body must be an object"})
            return None
        return parsed

    def do_DELETE(self) -> None:
        if self._reject_disallowed_request():
            return
        route = urlsplit(self.path).path.rstrip("/")
        if route.startswith("/api/repos/"):
            slug = unquote(route[len("/api/repos/") :]).strip()
            if not slug or "/" in slug:
                self._send_json(400, {"error": "invalid slug"})
                return
            target = self.server.get_target(slug)
            if target is not None and target.remote is not None and target.remote.connected:
                self._send_json(409, {"error": f"a Pi session on {target.remote.machine} still works in this repo"})
                return
            removed = self.server.unregister_repo(slug)
            if not removed:
                self._send_json(404, {"error": f"unknown repo: {slug}"})
                return
            self._send_json(200, {"ok": True, "removed": slug})
            return
        self._send_json(404, {"error": "only DELETE /api/repos/<slug> is supported"})

    def do_POST(self) -> None:
        if self._reject_disallowed_request():
            return
        route = urlsplit(self.path).path.rstrip("/")
        prefixed = self._resolve_prefixed(route)
        if route == "/api/repos":
            body = self._read_json_body()
            if body is None:
                return
            raw_repo = str(body.get("repo_path") or "").strip()
            if not raw_repo:
                self._send_json(400, {"error": "repo_path is required"})
                return
            repo_path = Path(raw_repo)
            if not repo_path.is_absolute():
                self._send_json(400, {"error": "repo_path must be an absolute path"})
                return
            raw_out = str(body.get("out_dir") or "").strip()
            if raw_out:
                log.warning("rejected caller-supplied out_dir on POST /api/repos")
                self._send_json(400, {"error": "out_dir cannot be set via HTTP"})
                return
            raw_label = str(body.get("label") or "")
            if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw_label) or len(raw_label.strip()) > 128:
                self._send_json(400, {"error": "invalid label"})
                return
            label = _sanitize_label(raw_label)
            try:
                target, created = self.server.register_repo(repo_path, label=label)
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
                return
            should_refresh = body.get("refresh")
            if should_refresh is True or (
                should_refresh is not False and not (target.out_dir / "status.json").is_file()
            ):
                threading.Thread(
                    target=regenerate_target,
                    args=(target,),
                    kwargs={"use_global_lock": not self.server.multi_repo, "stop_event": self.server.stop_event},
                    daemon=True,
                ).start()
            port = self.server.server_port
            bind_addr = getattr(self.server, "bind_address", "127.0.0.1")
            self._send_json(
                201 if created else 200,
                {
                    "ok": True,
                    "created": created,
                    "repo": _repo_summary_entry(target),
                    "url": resolve_reachable_url(bind_addr, port, path=f"/?repo={target.slug}"),
                },
            )
            return

        if prefixed is not None:
            prefixed_target, sub = prefixed
            if prefixed_target is None:
                self._send_json(404, {"error": "unknown repo"})
                return
            if sub.rstrip("/") == "/refresh":
                self._handle_refresh(prefixed_target)
                return
            self._send_json(404, {"error": "only POST /r/<slug>/refresh is supported"})
            return

        targets = self.server.snapshot_targets()
        if route == "/refresh" and targets:
            self._handle_refresh(targets[0])
            return
        self._send_json(404, {"error": "only POST /refresh or POST /api/repos is supported"})

    def do_GET(self) -> None:
        if self._reject_disallowed_request():
            return
        raw_path = urlsplit(self.path).path
        route = raw_path.rstrip("/")

        if route == "/api/health":
            targets = self.server.snapshot_targets()
            self._send_json(
                200,
                {
                    "status": "ok",
                    "service": "statuspage",
                    "version": RUNNING_VERSION,
                    "port": self.server.server_port,
                    "bind": getattr(self.server, "bind_address", "127.0.0.1"),
                    "pid": os.getpid(),
                    "hub": bool(self.server.hub_mode),
                    "multi": bool(self.server.multi_repo or self.server.hub_mode),
                    "repos": len(targets),
                    "auto_refresh": self.server.auto_refresh.snapshot(),
                },
            )
            return

        if route == "/api/usage":
            qs = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
            period_vals = qs.get("period")
            period = (period_vals[0].strip().lower() if period_vals else "all") or "all"
            if period not in ("all", "today", "7d", "30d"):
                self._send_json(
                    400,
                    {"error": f"invalid period: {period!r}; expected one of all, today, 7d, 30d"},
                )
                return
            from_vals = qs.get("from")
            from_day = (from_vals[0].strip() if from_vals else "") or None
            to_vals = qs.get("to")
            to_day = (to_vals[0].strip() if to_vals else "") or None
            scope_proj_vals = qs.get("active_days_project")
            active_days_project = (scope_proj_vals[0].strip() if scope_proj_vals else "") or None
            scope_sess_vals = qs.get("active_days_session")
            active_days_session = (scope_sess_vals[0].strip() if scope_sess_vals else "") or None
            try:
                usage_mod = _load_usage_db_mod()
                payload = usage_mod.query_usage(
                    period=period,
                    from_day=from_day,
                    to_day=to_day,
                    active_days_project=active_days_project,
                    active_days_session=active_days_session,
                    db_path=getattr(self.server, "usage_db_path", None),
                )
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
                return
            except Exception as exc:
                log.exception("usage_api_failed period=%s from=%s to=%s error=%s", period, from_day, to_day, exc)
                self._send_json(500, {"error": "failed to query usage"})
                return
            self._send_json(200, payload)
            return

        if route == "/geist.woff2":
            # The font of PiDash. Without its build the page keeps the system font.
            fonts = sorted(PIDASH_ASSETS_DIR.glob("geist-latin-wght-normal-*.woff2"))
            if fonts:
                self._send_bytes(200, "font/woff2", fonts[0].read_bytes())
            else:
                self._send_json(404, {"error": "font not built"})
            return
        if route == "/repos.json":
            self.server.prune_stale_targets()
            sessions = _fetch_live_ws_sessions()
            self.server.sync_remote_repos(sessions)
            targets = self.server.all_targets()
            session_id = parse_qs(urlsplit(self.path).query).get("session", [""])[0]
            self._send_json(
                200,
                {
                    "services": _fetch_service_ports() if sessions is not None else None,
                    "session_repo": _session_repo_slug(sessions or [], targets, session_id) if session_id else "",
                    "multi": bool(self.server.multi_repo or self.server.hub_mode),
                    "hub": bool(self.server.hub_mode),
                    "repos": [
                        _repo_summary_entry(
                            t,
                            live_sessions=sessions or [],
                            hub_reachable=sessions is not None,
                        )
                        for t in targets
                    ],
                    "auto_refresh": self.server.auto_refresh.snapshot(),
                },
            )
            return

        if route in ("/favicon.ico", "/favicon.svg"):
            has_ready = _any_target_has_ready(self.server.all_targets())
            self._send_bytes(200, "image/svg+xml; charset=utf-8", _statuspage_favicon_svg(has_ready).encode("utf-8"))
            return

        prefixed = self._resolve_prefixed(raw_path)
        if prefixed is not None:
            target, sub = prefixed
            if target is None:
                self._send_json(404, {"error": "unknown repo"})
                return
            sub_clean = sub.rstrip("/")
            if sub_clean in ("/favicon.ico", "/favicon.svg"):
                is_multi = self.server.multi_repo or self.server.hub_mode
                scope = self.server.all_targets() if is_multi else [target]
                has_ready = _any_target_has_ready(scope)
                self._send_bytes(
                    200, "image/svg+xml; charset=utf-8", _statuspage_favicon_svg(has_ready).encode("utf-8")
                )
                return
            if sub_clean == "/last-refresh":
                self._send_json(200, target.get_last_refresh())
                return
            if sub_clean == "/events":
                self._handle_sse(target.slug)
                return
            self._serve_file(target.out_dir, sub_clean or "/index.html", fallback_target=target)
            return

        requested = parse_qs(urlsplit(self.path).query).get("repo") if route in ("", "/index.html") else None
        if requested and self.server.multi_repo:
            selected = self.server.get_target(requested[0])
            if selected is None:
                self._send_bytes(200, "text/html; charset=utf-8", _fallback_html(None, label=requested[0]))
            else:
                self._serve_file(selected.out_dir, "index.html", fallback_target=selected)
            return

        targets = self.server.all_targets()
        if route == "/events":
            if self.server.multi_repo or self.server.hub_mode:
                self._handle_sse(None)
            else:
                self._handle_sse(targets[0].slug if targets else None)
            return
        if not targets:
            if route in ("", "/index.html"):
                self._send_bytes(200, "text/html; charset=utf-8", _fallback_html(None))
                return
            self._send_json(404, {"error": "no repositories registered yet"})
            return

        primary = targets[0]
        if route == "/last-refresh":
            self._send_json(200, primary.get_last_refresh())
            return
        if route in ("", "/index.html"):
            self._serve_file(primary.out_dir, "index.html", fallback_target=primary)
            return
        self._serve_file(primary.out_dir, route, fallback_target=primary)


def _read_global_bind_key(key: str, settings_dir: Path | None = None) -> tuple[bool, str | None]:
    """Read a global bind setting ``key`` from ``~/.pi/pi-config-settings.json(c)``.

    Returns ``(present, parsed_value)`` so callers can distinguish an absent key from
    an explicitly configured (possibly invalid) key.
    """
    base_dir = settings_dir if settings_dir is not None else (Path.home() / ".pi")
    if _unavailable_network_mount(base_dir) is not None:
        return False, None
    for path in _settings_file_candidates(base_dir):
        try:
            st = os.stat(path)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode) or st.st_size > AUTO_REFRESH_SETTINGS_MAX_BYTES:
            continue
        try:
            with path.open("r", encoding="utf-8") as fh:
                raw = fh.read(AUTO_REFRESH_SETTINGS_MAX_BYTES + 1)
            if len(raw.encode("utf-8")) > AUTO_REFRESH_SETTINGS_MAX_BYTES:
                continue
            parsed = json.loads(_strip_jsonc_comments(raw))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError):
            continue
        if not isinstance(parsed, dict) or key not in parsed:
            continue
        val = _parse_bind_address(parsed.get(key))
        if val is not None:
            return True, val
        log.warning("ignoring invalid %s in path=%s", key, path)
        return True, None
    return False, None


def _resolve_default_bind(settings_dir: Path | None = None) -> str:
    """Resolve default bind: PI_WS_BIND > global pi_ws_bind > 127.0.0.1."""
    raw_ws = os.environ.get("PI_WS_BIND")
    if raw_ws is not None and raw_ws.strip() != "":
        return raw_ws
    return _read_global_bind_key("pi_ws_bind", settings_dir)[1] or "127.0.0.1"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=47145, help="Port to listen on (default: 47145)")
    parser.add_argument(
        "--bind",
        default=_resolve_default_bind(),
        help="Bind address (default: PI_WS_BIND, global pi_ws_bind, or 127.0.0.1)",
    )
    parser.add_argument("--out", "--out-dir", dest="out", default="", help="Output directory (single-repo mode)")
    parser.add_argument(
        "--repo-dir",
        "--repo-path",
        dest="repo_dirs",
        action="append",
        help="Git repo checkout path or NAME=PATH (repeatable for multi-repo switcher mode)",
    )
    parser.add_argument(
        "--hub",
        action="store_true",
        help="Run as shared dynamic hub with sidebar and persistent registry (~/.pi/statuspage/repos.json)",
    )
    parser.add_argument(
        "--registry",
        default="",
        help="Persistent JSON registry path for dynamic hub repos (implies --hub)",
    )
    parser.add_argument(
        "--register",
        dest="register_dirs",
        action="append",
        help="Register repo path (or NAME=PATH) into an already-running hub on --port (or start hub if not running)",
    )
    parser.add_argument("--config", default="", help="Optional work-status.json config path (single-repo mode)")
    parser.add_argument("--skip-qodo", action="store_true", help="Pass --skip-qodo when regenerating")
    parser.add_argument(
        "--watch-interval",
        type=float,
        default=5.0,
        help="Local change fingerprint interval in seconds (default: 5.0)",
    )
    parser.add_argument(
        "--debounce",
        type=float,
        default=2.0,
        help="Quiet window in seconds before regenerating after a local change (default: 2.0)",
    )
    parser.add_argument(
        "--lockfile",
        default="",
        help="Lockfile path (default: ~/.pi/statuspage-server.lock)",
    )
    parser.add_argument(
        "--refresh-interval-minutes",
        type=int,
        default=None,
        help="Override auto-refresh interval in minutes (0 disables; default: live global settings / 10)",
    )
    parser.add_argument("--no-lockfile", action="store_true", help="Do not write a server lockfile")
    parser.add_argument("--no-watch", action="store_true", help="Disable background local-change watcher")
    return parser


def _candidate_probe_hosts_for_remote(
    port: int,
    bind: str = "127.0.0.1",
    *,
    lockfile_path: Path | None = None,
) -> list[str]:
    """Return ordered deduplicated local probe hosts so an existing hub on loopback or
    a recorded lockfile bind is never missed."""
    hosts: list[str] = []
    if lockfile_path is not None:
        try:
            raw = json.loads(lockfile_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and raw.get("port") == int(port):
                lock_bind = _parse_bind_address(raw.get("bind"))
                if lock_bind:
                    hosts.append(_format_local_url_host(lock_bind))
        except (OSError, json.JSONDecodeError, ValueError):
            pass
    for candidate in (_format_local_url_host(bind), "127.0.0.1"):
        if candidate not in hosts:
            hosts.append(candidate)
    return hosts


def _try_register_remote(
    port: int,
    specs: list[str],
    bind: str = "127.0.0.1",
    *,
    lockfile_path: Path | None = None,
) -> tuple[bool, list[str]]:
    """If a hub is already running on ``port``, register ``specs`` via POST /api/repos."""
    # Direct opener bypasses HTTP_PROXY/http_proxy so local LAN/loopback probes never route via a proxy.
    opener = build_opener(ProxyHandler({}))
    base: str | None = None
    for probe_host in _candidate_probe_hosts_for_remote(port, bind, lockfile_path=lockfile_path):
        candidate_base = f"http://{probe_host}:{port}"
        try:
            with opener.open(f"{candidate_base}/repos.json", timeout=1.5) as resp:
                info = json.loads(resp.read().decode("utf-8"))
            if isinstance(info, dict) and info.get("hub"):
                base = candidate_base
                break
        except (OSError, URLError, json.JSONDecodeError, ValueError):
            continue
    if base is None:
        return False, []

    lines: list[str] = []
    for spec in specs:
        explicit_label = _has_explicit_label(spec.strip())
        label, repo_path = _parse_repo_spec(spec)
        payload: dict[str, str] = {"repo_path": str(repo_path)}
        if explicit_label:
            payload["label"] = label
        body = json.dumps(payload).encode("utf-8")
        req = Request(
            f"{base}/api/repos",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with opener.open(req, timeout=5.0) as resp:
                res = json.loads(resp.read().decode("utf-8"))
            slug = (res.get("repo") or {}).get("slug") or label
            url = res.get("url") or resolve_reachable_url(bind, port, path=f"/?repo={slug}")
            action = "registered" if res.get("created") else "already registered"
            lines.append(f"statuspage hub: {action} {slug} -> {url}")
        except (HTTPError, URLError, OSError, json.JSONDecodeError) as exc:
            lines.append(f"statuspage hub: failed to register {repo_path}: {exc}")
            return True, lines
    return True, lines


def build_targets(args: argparse.Namespace) -> tuple[list[RepoTarget], bool]:
    hub_mode = bool(
        getattr(args, "hub", False) or getattr(args, "registry", "") or getattr(args, "register_dirs", None)
    )
    raw_dirs = list(args.repo_dirs or []) + list(getattr(args, "register_dirs", None) or [])
    if not raw_dirs and not hub_mode:
        raw_dirs = ["."]
    multi_repo = len(raw_dirs) > 1 or hub_mode
    used_slugs: set[str] = set()
    seen_paths: set[Path] = set()
    targets: list[RepoTarget] = []

    if hub_mode:
        reg_path = (
            Path(args.registry).expanduser().resolve() if getattr(args, "registry", "") else DEFAULT_REGISTRY_PATH
        )
        targets, used_slugs, seen_paths = _load_hub_targets(reg_path, skip_qodo=bool(args.skip_qodo))

    for spec in raw_dirs:
        explicit_label = _has_explicit_label(spec.strip())
        label, repo_path = _parse_repo_spec(spec)
        mount = _unavailable_network_mount(repo_path) or _repo_git_unavailable_mount(repo_path)
        if mount is not None:
            if hub_mode:
                log.warning(
                    "network_mount_unavailable action=skip_cli_target path=%s mountpoint=%s fstype=%s source=%s",
                    repo_path,
                    mount.mountpoint,
                    mount.fstype,
                    mount.source,
                )
                continue
            log.warning(
                "network_mount_unavailable action=reject_cli_target path=%s mountpoint=%s fstype=%s source=%s",
                repo_path,
                mount.mountpoint,
                mount.fstype,
                mount.source,
            )
            raise ValueError(f"network mounts are not read: {repo_path} (mount {mount.mountpoint}, {mount.fstype})")
        if hub_mode:
            if not repo_path.is_dir():
                raise ValueError(f"directory does not exist: {repo_path}")
            git_root = _find_git_root(repo_path)
            if git_root is None:
                raise ValueError(f"not a git repository: {repo_path}")
            repo_path = git_root
            if not explicit_label:
                label = repo_path.name
        if repo_path in seen_paths:
            continue
        if not multi_repo and args.out:
            raw_out = Path(args.out)
            raw_out_abs = raw_out if raw_out.is_absolute() else (Path.cwd() / raw_out)
            out_mount = _unavailable_network_mount(raw_out_abs)
            if out_mount is not None:
                raise ValueError(
                    f"network mounts are not read: {raw_out_abs} (mount {out_mount.mountpoint}, {out_mount.fstype})"
                )
            out_dir = raw_out_abs.resolve()
        else:
            default_out = repo_path / ".pi" / "tmp" / "statuspage"
            default_out_mount = _unavailable_network_mount(default_out)
            if default_out_mount is not None:
                if hub_mode:
                    log.warning(
                        "network_mount_unavailable action=skip_cli_target_out "
                        "path=%s mountpoint=%s fstype=%s source=%s",
                        default_out,
                        default_out_mount.mountpoint,
                        default_out_mount.fstype,
                        default_out_mount.source,
                    )
                    continue
                raise ValueError(
                    f"network mounts are not read: {default_out} "
                    f"(mount {default_out_mount.mountpoint}, {default_out_mount.fstype})"
                )
            out_dir = default_out.resolve()
        seen_paths.add(repo_path)
        slug = _slugify(label, used_slugs)
        out_dir.mkdir(parents=True, exist_ok=True)
        if not multi_repo and args.config:
            cfg_mount = _unavailable_network_mount(args.config)
            if cfg_mount is not None:
                raise ValueError(
                    f"network mounts are not read: {args.config} (mount {cfg_mount.mountpoint}, {cfg_mount.fstype})"
                )
            cfg_path: Path | None = Path(args.config).resolve()
        else:
            cfg_path = None
        targets.append(
            RepoTarget(
                slug=slug,
                label=label,
                repo_path=repo_path,
                out_dir=out_dir,
                config_path=cfg_path,
                skip_qodo=bool(args.skip_qodo),
            )
        )
    return targets, multi_repo


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        code = exc.code
        return int(code) if isinstance(code, int) else (1 if code else 0)

    logging.basicConfig(format="%(asctime)s %(levelname)s %(message)s")

    bind_address = _parse_bind_address(args.bind)
    if bind_address is None:
        print(f"statuspage: invalid --bind address: {args.bind!r}", file=sys.stderr, flush=True)
        return 2

    if args.register_dirs:
        remote_lockfile = Path(args.lockfile).expanduser().resolve() if args.lockfile else DEFAULT_LOCKFILE_PATH
        handled, lines = _try_register_remote(
            args.port,
            list(args.register_dirs),
            bind=bind_address,
            lockfile_path=None if args.no_lockfile else remote_lockfile,
        )
        if handled:
            for line in lines:
                print(line, flush=True)
            return 0 if all("failed to register" not in line for line in lines) else 1

    hub_mode = bool(args.hub or args.registry or args.register_dirs)
    registry_path = (
        Path(args.registry).expanduser().resolve() if args.registry else (DEFAULT_REGISTRY_PATH if hub_mode else None)
    )
    try:
        targets, multi_repo = build_targets(args)
    except ValueError as exc:
        log.warning("invalid_repo_target error=%s", exc)
        print(f"statuspage: {exc}", file=sys.stderr, flush=True)
        return 1
    if registry_path is not None:
        _save_registry(registry_path, targets)
    fixed_refresh_interval: int | None = None
    if args.refresh_interval_minutes is not None:
        parsed_cli_interval = _parse_refresh_interval_value(args.refresh_interval_minutes)
        if parsed_cli_interval is None:
            print(
                f"statuspage: invalid --refresh-interval-minutes: {args.refresh_interval_minutes!r} "
                f"(must be 0..{MAX_REFRESH_INTERVAL_MINUTES})",
                file=sys.stderr,
                flush=True,
            )
            return 2
        fixed_refresh_interval = parsed_cli_interval
    else:
        raw_env_interval = os.environ.get("PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES")
        if raw_env_interval is not None and raw_env_interval.strip() != "":
            parsed_env_interval = _parse_refresh_interval_env(raw_env_interval)
            if parsed_env_interval is not None:
                fixed_refresh_interval = parsed_env_interval
            else:
                log.warning("ignoring invalid PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES env value")

    stop_event = threading.Event()
    server = StatusPageHTTPServer(
        (bind_address, args.port),
        StatusPageHandler,
        targets=targets,
        multi_repo=multi_repo,
        stop_event=stop_event,
        hub_mode=hub_mode,
        registry_path=registry_path,
        default_skip_qodo=bool(args.skip_qodo),
        auto_refresh=AutoRefreshManager(fixed_interval_minutes=fixed_refresh_interval),
    )

    def _request_shutdown(_signum: int, _frame: Any) -> None:
        stop_event.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    if threading.current_thread() is threading.main_thread():
        signal.signal(signal.SIGTERM, _request_shutdown)
        signal.signal(signal.SIGINT, _request_shutdown)

    auto_refresh_thread = threading.Thread(
        target=auto_refresh_loop,
        args=(server,),
        name="statuspage-auto-refresh",
        daemon=True,
    )
    auto_refresh_thread.start()

    watcher: threading.Thread | None = None
    if not args.no_watch:
        watch_interval = max(0.2, float(args.watch_interval))
        debounce = max(0.0, float(args.debounce))
        watcher = threading.Thread(
            target=watch_targets,
            args=(server.snapshot_targets,),
            kwargs={
                "watch_interval": watch_interval,
                "debounce": debounce,
                "stop_event": stop_event,
                "single_repo": not multi_repo,
            },
            name="statuspage-watcher",
            daemon=True,
        )
        watcher.start()

    bound_port = server.server_port
    threading.Thread(target=refresh_local_repos, args=(server,), name="statuspage-local-repos", daemon=True).start()
    if hub_mode:
        threading.Thread(target=remote_repos_loop, args=(server,), name="statuspage-remote-repos", daemon=True).start()

    lockfile_path: Path | None = None
    if not args.no_lockfile:
        lockfile_path = Path(args.lockfile).expanduser().resolve() if args.lockfile else DEFAULT_LOCKFILE_PATH
        try:
            write_lockfile(lockfile_path, bound_port, hub=hub_mode, bind=bind_address)
        except OSError as exc:
            log.warning("failed to write lockfile path=%s error=%s", lockfile_path, exc)
            lockfile_path = None
    if hub_mode:
        slugs = ", ".join(t.slug for t in targets) or "empty"
        mode_desc = f"hub ({slugs})"
    elif multi_repo:
        mode_desc = f"multi-repo ({', '.join(t.slug for t in targets)})"
    else:
        mode_desc = str(targets[0].out_dir) if targets else "empty"
    display_url = resolve_reachable_url(bind_address, bound_port, path="/index.html")
    bind_note = f" (bind {bind_address})" if _is_wildcard_bind(bind_address) else ""
    print(
        f"statuspage: {display_url}{bind_note} "
        f"[{mode_desc}] (GET /api/health, GET /api/usage, POST /refresh, "
        f"POST /api/repos, GET /events, GET /last-refresh)",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        auto_refresh_thread.join(timeout=5.0)
        if watcher is not None:
            watcher.join(timeout=2.0)
        if lockfile_path is not None:
            remove_lockfile(lockfile_path)
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
