#!/usr/bin/env python3
"""Incremental delta SQLite indexer and query engine for Pi session usage.

Scans ``<PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions/*/*.jsonl`` and
Podman peer sandbox sessions under ``<PI_COMS_SANDBOX_DIR or ~/.pi/sandboxes>/*/agent-dir/sessions/*/*.jsonl``
using ``(inode, mtime_ns, size, byte_offset, prefix_hash)`` tracking so unchanged
files incur zero file I/O, growing files only parse newly appended complete
lines, and in-place rewrites trigger a clean full re-index.

Standard library only (``sqlite3``, WAL mode, owner-only ``0o700``/``0o600``
permissions, cross-process ``fcntl.flock`` lock). Safe under concurrent
readers and writers.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import logging
import math
import os
import re
import sqlite3
import stat
import sys
import threading
import time
from bisect import bisect_right
from collections.abc import Generator
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

log = logging.getLogger("statuspage_usage_db")

NETWORK_MOUNTS_SCRIPT = Path(__file__).with_name("network_mounts.py")
_NETWORK_MOUNTS_MOD: Any | None = None


def _load_network_mounts_mod() -> Any:
    """Load and cache the sibling ``network_mounts.py`` module."""
    global _NETWORK_MOUNTS_MOD
    if _NETWORK_MOUNTS_MOD is None:
        existing = sys.modules.get("network_mounts") or sys.modules.get("_statuspage_network_mounts")
        if existing is not None and callable(getattr(existing, "get_unreachable_network_mount", None)):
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


def _unavailable_network_mount(
    path: Path | str,
    *,
    mount_cache: dict[str, Any | None] | None = None,
) -> Any | None:
    if mount_cache is not None:
        key = str(path)
        if key in mount_cache:
            return mount_cache[key]
        mount = _load_network_mounts_mod().get_unreachable_network_mount(path)
        mount_cache[key] = mount
        return mount
    return _load_network_mounts_mod().get_unreachable_network_mount(path)


def _safe_resolve_or_lexical(
    path: Path | str,
    *,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> Path:
    key = str(path)
    if resolve_cache is not None and key in resolve_cache:
        return resolve_cache[key]
    if _unavailable_network_mount(path, mount_cache=mount_cache) is not None:
        resolved = Path(_load_network_mounts_mod().safe_lexical_path(path))
    else:
        resolved = Path(path).expanduser().resolve()
    if resolve_cache is not None:
        resolve_cache[key] = resolved
    return resolved


def _has_network_mount_under(
    root_dir: Path,
    *,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> bool:
    """Return True if any mounted network filesystem lives strictly inside ``root_dir``."""
    mounts = _load_network_mounts_mod().load_mounts()
    if not mounts:
        return False
    roots = {os.path.normpath(str(root_dir))}
    try:
        roots.add(
            os.path.normpath(
                str(_safe_resolve_or_lexical(root_dir, resolve_cache=resolve_cache, mount_cache=mount_cache))
            )
        )
    except OSError:
        pass
    prefixes = tuple("/" if r == "/" else r + "/" for r in roots)
    return any(entry.is_network and entry.mountpoint.startswith(prefixes) for entry in mounts)


VALID_PERIODS = frozenset({"all", "today", "7d", "30d"})
DEFAULT_SYNC_DEBOUNCE_SECONDS = 0.5
_BUSY_TIMEOUT_MS = 5000
_HEAD_SAMPLE_BYTES = 512
_TAIL_SAMPLE_BYTES = 256
_SANDBOX_META_MAX_BYTES = 64 * 1024
_MAX_LINE_BYTES = 8 * 1024 * 1024
_DRAIN_CHUNK_BYTES = 64 * 1024
_MAX_SANDBOX_SYNC_BYTES = 16 * 1024 * 1024
_MAX_SQLITE_INT = (1 << 63) - 1
_MAX_BUCKET_INT = 10**12
_MAX_SAFE_INT = 10**12
_MAX_SAFE_COST_USD = 1e12

_WORKTREE_PATH_RE = re.compile(r"^(?P<parent>.+?)[/\\]\.worktrees[/\\][^/\\]+(?:[/\\].*)?$")
_ENCODED_WORKTREE_RE = re.compile(r"^(?P<parent>.+?)-+\.worktrees-+.+$")
_ISO_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

_SYNC_LOCKS_GUARD = threading.Lock()
_SYNC_LOCKS: dict[str, threading.Lock] = {}
_LAST_SYNC_STATS: dict[tuple[str, str, str], tuple[float, dict[str, Any]]] = {}


def default_db_path() -> Path:
    """Resolve the default usage SQLite DB path (honoring ``PI_STATUSPAGE_USAGE_DB``)."""
    override = os.environ.get("PI_STATUSPAGE_USAGE_DB", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".pi" / "statuspage" / "usage.db"


def default_sessions_dir() -> Path:
    """Resolve the default Pi sessions root (honoring ``PI_CODING_AGENT_DIR``)."""
    agent_dir = os.environ.get("PI_CODING_AGENT_DIR", "").strip()
    if agent_dir:
        return Path(agent_dir).expanduser() / "sessions"
    return Path.home() / ".pi" / "agent" / "sessions"


def default_sandboxes_dir() -> Path:
    """Resolve the default Podman peer sandboxes root.

    Honors ``PI_COMS_SANDBOX_DIR`` (matching ``resolveSandboxBaseDir`` in
    ``scripts/podman-peer-image.mjs``), defaulting to ``~/.pi/sandboxes``.
    """
    override = os.environ.get("PI_COMS_SANDBOX_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".pi" / "sandboxes"


def default_coms_peers_dir() -> Path:
    """Resolve the primary COMS peer supervision records dir (honoring ``PI_COMS_DIR`` and global settings)."""
    coms_dirs = default_coms_dirs()
    return (coms_dirs[0] if coms_dirs else Path.home() / ".pi" / "coms") / "peers"


def _strip_jsonc_comments(text: str) -> str:
    """Strip ``//`` and ``/* ... */`` comments outside JSON strings (stdlib-only JSONC helper)."""
    out: list[str] = []
    i = 0
    n = len(text)
    in_str = False
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _read_coms_dir_from_settings_file(settings_path: Path) -> Path | None:
    """Safely extract a configured ``coms_dir`` string from a ``pi-config-settings.json(c)`` file."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(str(settings_path), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > _SANDBOX_META_MAX_BYTES:
            return None
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            fd = -1
            raw = fh.read(_SANDBOX_META_MAX_BYTES + 1)
        if len(raw.encode("utf-8")) > _SANDBOX_META_MAX_BYTES:
            return None
        parsed = json.loads(_strip_jsonc_comments(raw))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, RecursionError, ValueError):
        return None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
    if not isinstance(parsed, dict):
        return None
    val = parsed.get("coms_dir")
    if isinstance(val, str) and val.strip():
        return Path(val.strip()).expanduser()
    return None


def default_coms_dirs(
    extra_project_roots: list[str] | None = None,
    *,
    mount_cache: dict[str, Any | None] | None = None,
) -> list[Path]:
    """Resolve all candidate host COMS root directories (env, global/project ``coms_dir`` settings, default)."""
    candidates: list[Path] = []
    env_coms = os.environ.get("PI_COMS_DIR", "").strip()
    if env_coms:
        candidates.append(Path(env_coms).expanduser())

    home_pi = Path.home() / ".pi"
    for name in ("pi-config-settings.json", "pi-config-settings.jsonc"):
        cfg_dir = _read_coms_dir_from_settings_file(home_pi / name)
        if cfg_dir is not None:
            candidates.append(cfg_dir)

    seen_roots: set[str] = set()
    for root in extra_project_roots or ():
        if not root or not root.startswith("/"):
            continue
        norm_root = os.path.normpath(root)
        if norm_root in seen_roots:
            continue
        seen_roots.add(norm_root)
        mount = _unavailable_network_mount(norm_root, mount_cache=mount_cache)
        if mount is not None:
            log.warning(
                "network_mount_unavailable action=skip_project_settings path=%s mountpoint=%s fstype=%s source=%s",
                norm_root,
                mount.mountpoint,
                mount.fstype,
                mount.source,
            )
            continue
        proj_pi = Path(norm_root) / ".pi"
        for name in ("pi-config-settings.json", "pi-config-settings.jsonc"):
            cfg_dir = _read_coms_dir_from_settings_file(proj_pi / name)
            if cfg_dir is not None:
                candidates.append(cfg_dir)

    candidates.append(home_pi / "coms")

    deduped: list[Path] = []
    seen: set[str] = set()
    for p in candidates:
        mount = _unavailable_network_mount(p, mount_cache=mount_cache)
        if mount is not None:
            log.warning(
                "network_mount_unavailable action=skip_coms_dir path=%s mountpoint=%s fstype=%s source=%s",
                p,
                mount.mountpoint,
                mount.fstype,
                mount.source,
            )
            continue
        try:
            key = str(p.resolve())
        except OSError:
            key = str(p)
        if key not in seen:
            seen.add(key)
            deduped.append(p)
    return deduped


def _get_sync_lock(db_key: str) -> threading.Lock:
    with _SYNC_LOCKS_GUARD:
        lock = _SYNC_LOCKS.get(db_key)
        if lock is None:
            lock = threading.Lock()
            _SYNC_LOCKS[db_key] = lock
        return lock


@contextmanager
def _interprocess_sync_lock(db_path: Path) -> Generator[None]:
    """Serialize sync writers across processes without holding a SQLite write lock during I/O."""
    _ensure_secure_permissions(db_path)
    lock_path = Path(f"{db_path}.sync.lock")
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            os.chmod(lock_path, 0o600)
        except OSError as exc:
            log.debug("chmod_sync_lock_failed path=%s error=%s", lock_path, exc)
        if fcntl is not None:
            fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def _ensure_secure_permissions(db_path: Path) -> None:
    """Enforce owner-only directory (0o700) and DB file (0o600) permissions."""
    db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(db_path.parent, 0o700)
    except OSError as exc:
        log.debug("chmod_parent_failed path=%s error=%s", db_path.parent, exc)


def _chmod_db_files(db_path: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        candidate = Path(f"{db_path}{suffix}")
        if candidate.exists():
            try:
                os.chmod(candidate, 0o600)
            except OSError as exc:
                log.debug("chmod_db_failed path=%s error=%s", candidate, exc)


def _connect(db_path: Path, *, readonly: bool = False) -> sqlite3.Connection:
    if not readonly:
        _ensure_secure_permissions(db_path)
    if readonly:
        uri = f"file:{db_path.as_posix()}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=_BUSY_TIMEOUT_MS / 1000.0, isolation_level=None)
    else:
        conn = sqlite3.connect(str(db_path), timeout=_BUSY_TIMEOUT_MS / 1000.0, isolation_level=None)
    conn.execute(f"PRAGMA busy_timeout = {_BUSY_TIMEOUT_MS}")
    conn.execute("PRAGMA foreign_keys = ON")
    if not readonly:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        _init_schema(conn)
        _chmod_db_files(db_path)
    return conn


def _init_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS indexed_files (
            path TEXT PRIMARY KEY,
            inode INTEGER NOT NULL,
            mtime_ns INTEGER NOT NULL,
            size INTEGER NOT NULL,
            byte_offset INTEGER NOT NULL DEFAULT 0,
            prefix_hash TEXT NOT NULL DEFAULT '',
            project_key TEXT NOT NULL,
            project_name TEXT NOT NULL,
            session_id TEXT NOT NULL DEFAULT '',
            session_cwd TEXT NOT NULL DEFAULT '',
            session_name TEXT NOT NULL DEFAULT '',
            first_ts TEXT NOT NULL DEFAULT '',
            last_ts TEXT NOT NULL DEFAULT '',
            source_kind TEXT NOT NULL DEFAULT 'host',
            is_peer INTEGER NOT NULL DEFAULT 0,
            parent_session_id TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS usage_buckets (
            file_path TEXT NOT NULL,
            day TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'assistant',
            turns INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            cost_usd REAL NOT NULL DEFAULT 0.0,
            PRIMARY KEY (file_path, day, provider, model, kind),
            FOREIGN KEY (file_path) REFERENCES indexed_files(path) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_usage_buckets_day ON usage_buckets(day);
        CREATE INDEX IF NOT EXISTS idx_indexed_files_project_key ON indexed_files(project_key);
        """
    )
    cols = {row[1] for row in conn.execute("PRAGMA table_info(indexed_files)").fetchall()}
    if "prefix_hash" not in cols:
        conn.execute("ALTER TABLE indexed_files ADD COLUMN prefix_hash TEXT NOT NULL DEFAULT ''")
    if "source_kind" not in cols:
        conn.execute("ALTER TABLE indexed_files ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'host'")
    if "is_peer" not in cols:
        conn.execute("ALTER TABLE indexed_files ADD COLUMN is_peer INTEGER NOT NULL DEFAULT 0")
    if "parent_session_id" not in cols:
        conn.execute("ALTER TABLE indexed_files ADD COLUMN parent_session_id TEXT NOT NULL DEFAULT ''")

    bucket_cols = {row[1] for row in conn.execute("PRAGMA table_info(usage_buckets)").fetchall()}
    if "kind" not in bucket_cols:
        # Upgrade legacy PK (file_path, day, provider, model) to include kind and
        # clear indexed_files so the next sync re-scans files with exact kind attribution.
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute("DROP TABLE usage_buckets")
            conn.execute("DELETE FROM indexed_files")
            conn.execute(
                """
                CREATE TABLE usage_buckets (
                    file_path TEXT NOT NULL,
                    day TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    kind TEXT NOT NULL DEFAULT 'assistant',
                    turns INTEGER NOT NULL DEFAULT 0,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
                    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                    total_tokens INTEGER NOT NULL DEFAULT 0,
                    cost_usd REAL NOT NULL DEFAULT 0.0,
                    PRIMARY KEY (file_path, day, provider, model, kind),
                    FOREIGN KEY (file_path) REFERENCES indexed_files(path) ON DELETE CASCADE
                )
                """
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_usage_buckets_day ON usage_buckets(day)")
            conn.execute("COMMIT")
            log.info("migrated_usage_buckets_add_kind_column")
        except Exception:
            conn.execute("ROLLBACK")
            raise


def _compute_prefix_hash_fh(fh: Any, byte_offset: int) -> str:
    """Hash head + tail boundary bytes up to ``byte_offset`` on an already-open file handle."""
    if byte_offset <= 0:
        return ""
    h = hashlib.sha256()
    fh.seek(0)
    head_len = min(byte_offset, _HEAD_SAMPLE_BYTES)
    h.update(fh.read(head_len))
    if byte_offset > _HEAD_SAMPLE_BYTES:
        tail_start = max(_HEAD_SAMPLE_BYTES, byte_offset - _TAIL_SAMPLE_BYTES)
        fh.seek(tail_start)
        h.update(b"\x00")
        h.update(fh.read(byte_offset - tail_start))
    return h.hexdigest()


def _compute_prefix_hash(file_path: str, byte_offset: int) -> str:
    """Hash head + tail boundary bytes up to ``byte_offset`` to detect in-place rewrites."""
    if byte_offset <= 0:
        return ""
    with open(file_path, "rb") as fh:
        return _compute_prefix_hash_fh(fh, byte_offset)


def normalize_project(cwd: str, fallback_dir_name: str = "") -> tuple[str, str]:
    """Derive ``(project_key, project_name)``, collapsing ``.worktrees/<name>`` to parent repo."""
    raw = (cwd or "").strip()
    if raw:
        cleaned = raw.rstrip("/\\") or raw
        match = _WORKTREE_PATH_RE.match(cleaned)
        if match:
            cleaned = match.group("parent").rstrip("/\\") or match.group("parent")
        name = Path(cleaned).name or cleaned
        return cleaned, name

    folder = (fallback_dir_name or "").strip().strip("-")
    if folder:
        m = _ENCODED_WORKTREE_RE.match(folder)
        if m:
            folder = m.group("parent").rstrip("-") or folder
        parts = [p for p in folder.split("-") if p]
        name = parts[-1] if parts else folder
        return f"dir:{folder}", name

    return "unknown", "unknown"


def _safe_int(value: Any) -> int:
    if isinstance(value, bool) or value is None:
        return 0
    if isinstance(value, float) and not math.isfinite(value):
        return 0
    try:
        parsed = int(value)
    except (TypeError, ValueError, OverflowError):
        return 0
    if parsed <= 0 or parsed > _MAX_SAFE_INT:
        return 0
    return parsed


def _clamp_sqlite_int(value: int) -> int:
    if value <= 0:
        return 0
    return min(value, _MAX_BUCKET_INT)


def _safe_float(value: Any) -> float:
    if isinstance(value, bool) or value is None:
        return 0.0
    try:
        parsed = float(value)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    if not math.isfinite(parsed) or parsed < 0.0 or parsed > _MAX_SAFE_COST_USD:
        return 0.0
    return parsed


def _extract_cost_usd(usage: dict[str, Any]) -> float:
    """Read exact recorded cost from Pi's ``usage.cost`` without fabricating prices."""
    cost_obj = usage.get("cost")
    if isinstance(cost_obj, dict):
        if "total" in cost_obj and cost_obj["total"] is not None:
            return _safe_float(cost_obj["total"])
        return _safe_float(
            _safe_float(cost_obj.get("input"))
            + _safe_float(cost_obj.get("output"))
            + _safe_float(cost_obj.get("cacheRead"))
            + _safe_float(cost_obj.get("cacheWrite"))
        )
    if isinstance(cost_obj, (int, float)) and not isinstance(cost_obj, bool):
        return _safe_float(cost_obj)
    return 0.0


def _normalize_timestamp(raw: Any) -> str:
    if isinstance(raw, str):
        s = raw.strip()
        if s:
            return s
    elif isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
        try:
            secs = raw / 1000.0 if raw > 1e11 else float(raw)
            if not math.isfinite(secs):
                return ""
            return datetime.fromtimestamp(secs, tz=UTC).isoformat(timespec="seconds")
        except (OSError, OverflowError, ValueError):
            return ""
    return ""


def _local_today() -> date:
    return datetime.now().astimezone().date()


def _day_from_ts(ts: str, fallback_mtime_s: float) -> str:
    """Convert a Pi entry timestamp to the host's local ``YYYY-MM-DD`` calendar day."""
    if ts:
        if _ISO_DAY_RE.match(ts):
            return ts
        try:
            parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            if parsed.tzinfo is not None:
                return parsed.astimezone().strftime("%Y-%m-%d")
            return parsed.strftime("%Y-%m-%d")
        except ValueError:
            pass
    try:
        return datetime.fromtimestamp(fallback_mtime_s).astimezone().strftime("%Y-%m-%d")
    except (OSError, OverflowError, ValueError):
        return _local_today().isoformat()


def _extract_usage_from_entry(
    obj: dict[str, Any],
) -> tuple[str, str, str, dict[str, Any], str] | None:
    """Extract ``(provider, model, kind, usage_dict, timestamp)`` from a Pi session entry."""
    entry_type = obj.get("type")
    if entry_type == "message":
        msg = obj.get("message")
        if not isinstance(msg, dict):
            return None
        if msg.get("role") != "assistant":
            return None
        usage = msg.get("usage")
        if not isinstance(usage, dict):
            return None
        provider = str(msg.get("provider") or "unknown").strip() or "unknown"
        model = str(msg.get("model") or "unknown").strip() or "unknown"
        ts = _normalize_timestamp(obj.get("timestamp") or msg.get("timestamp"))
        return provider, model, "assistant", usage, ts

    if entry_type == "usage":
        usage = obj.get("usage")
        if not isinstance(usage, dict):
            return None
        provider = str(obj.get("provider") or "unknown").strip() or "unknown"
        model = str(obj.get("model") or "unknown").strip() or "unknown"
        kind = str(obj.get("kind") or "usage").strip() or "usage"
        ts = _normalize_timestamp(obj.get("timestamp"))
        return provider, model, kind, usage, ts

    return None


def _discover_session_files(
    sessions_dir: Path,
    *,
    skip_mount_check: bool = False,
    mount_cache: dict[str, Any | None] | None = None,
) -> tuple[list[tuple[str, str, os.stat_result]], list[str], bool]:
    """Scan ``sessions_dir`` via ``os.scandir``.

    Returns ``(discovered_files, failed_subdirs, root_scan_failed)`` so transient
    I/O errors never cause previously indexed rows to be pruned.
    """
    if not skip_mount_check:
        mount = _unavailable_network_mount(sessions_dir, mount_cache=mount_cache)
        if mount is not None:
            log.warning(
                "network_mount_unavailable action=skip_sessions_scan path=%s mountpoint=%s fstype=%s source=%s",
                sessions_dir,
                mount.mountpoint,
                mount.fstype,
                mount.source,
            )
            return [], [], True
    if not sessions_dir.exists():
        return [], [], False
    if not sessions_dir.is_dir():
        log.warning("sessions_path_not_directory path=%s", sessions_dir)
        return [], [], True

    discovered: list[tuple[str, str, os.stat_result]] = []
    failed_subdirs: list[str] = []
    try:
        with os.scandir(sessions_dir) as root_it:
            for entry in root_it:
                try:
                    if entry.is_dir(follow_symlinks=False):
                        parent_name = entry.name
                        try:
                            with os.scandir(entry.path) as sub_it:
                                for fentry in sub_it:
                                    if not fentry.name.endswith(".jsonl"):
                                        continue
                                    try:
                                        if not fentry.is_file(follow_symlinks=False):
                                            continue
                                        st = fentry.stat(follow_symlinks=False)
                                    except OSError as exc:
                                        log.warning("stat_session_file_failed path=%s error=%s", fentry.path, exc)
                                        failed_subdirs.append(fentry.path)
                                        continue
                                    discovered.append((fentry.path, parent_name, st))
                        except OSError as exc:
                            log.warning("scandir_subdir_failed path=%s error=%s", entry.path, exc)
                            failed_subdirs.append(entry.path)
                    elif entry.name.endswith(".jsonl") and entry.is_file(follow_symlinks=False):
                        st = entry.stat(follow_symlinks=False)
                        discovered.append((entry.path, "", st))
                except OSError as exc:
                    log.warning("scandir_entry_failed path=%s error=%s", entry.path, exc)
                    failed_subdirs.append(entry.path)
    except OSError as exc:
        log.warning("scandir_sessions_failed path=%s error=%s", sessions_dir, exc)
        return [], failed_subdirs, True
    return discovered, failed_subdirs, False


def _is_under_dir(file_path: str, root_dir: str) -> bool:
    if not file_path or not root_dir:
        return False
    norm_file = os.path.normpath(file_path)
    norm_root = os.path.normpath(root_dir)
    if norm_root == os.sep:
        return norm_file.startswith(os.sep)
    return norm_file == norm_root or norm_file.startswith(norm_root + os.sep)


def _is_under_failed_path(file_path: str, failed_paths: list[str]) -> bool:
    return any(_is_under_dir(file_path, failed) for failed in failed_paths)


def _normalized_path_forms(
    path: Path | str,
    *,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> tuple[str, ...]:
    """Return normalized lexical and resolved path forms for containment comparisons."""
    raw = str(path).strip()
    if not raw:
        return ()
    norm_raw = os.path.normpath(raw)
    try:
        norm_res = os.path.normpath(
            str(_safe_resolve_or_lexical(raw, resolve_cache=resolve_cache, mount_cache=mount_cache))
        )
    except OSError:
        return (norm_raw,)
    return (norm_raw,) if norm_res == norm_raw else (norm_raw, norm_res)


def _path_is_inside_sandbox(
    candidate: str,
    sandbox_dir: Path,
    sandboxes_dir: Path | None = None,
    *,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> bool:
    raw = (candidate or "").strip()
    if not raw:
        return False
    roots: set[str] = set(_normalized_path_forms(sandbox_dir, resolve_cache=resolve_cache, mount_cache=mount_cache))
    if sandboxes_dir is not None:
        roots.update(_normalized_path_forms(sandboxes_dir, resolve_cache=resolve_cache, mount_cache=mount_cache))
    candidates = _normalized_path_forms(raw, resolve_cache=resolve_cache, mount_cache=mount_cache)
    return any(_is_under_dir(c, r) for c in candidates for r in roots)


def _read_json_dict_safe(path: Path) -> dict[str, Any] | None:
    """Read a regular JSON object file without following symlinks or blocking on FIFOs."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(str(path), flags)
    except FileNotFoundError:
        return None
    except OSError as exc:
        log.debug("sandbox_meta_open_failed path=%s error=%s", path, exc)
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > _SANDBOX_META_MAX_BYTES:
            log.debug("sandbox_meta_invalid_stat path=%s mode=%o size=%d", path, st.st_mode, st.st_size)
            return None
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            fd = -1
            raw_text = fh.read(_SANDBOX_META_MAX_BYTES + 1)
        if len(raw_text.encode("utf-8")) > _SANDBOX_META_MAX_BYTES:
            log.debug("sandbox_meta_oversized path=%s", path)
            return None
        parsed = json.loads(raw_text)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        log.debug("sandbox_meta_read_failed path=%s error=%s", path, exc)
        return None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
    return parsed if isinstance(parsed, dict) else None


def _open_confined_regular_file(
    root_dir: Path,
    rel_parts: tuple[str, ...],
) -> tuple[int, os.stat_result] | None:
    """Open ``root_dir / rel_parts`` safely without following symlinks or blocking on FIFOs.

    Uses POSIX ``dir_fd`` + ``O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`` where supported,
    falling back to path-containment + symlink checks + ``S_ISREG`` verification on
    platforms without ``dir_fd`` support (e.g. Windows).
    """
    if not rel_parts:
        return None
    for part in rel_parts:
        if not part or part in (".", "..") or os.sep in part or "/" in part or "\\" in part:
            return None

    supports_dir_fd = (
        os.open in getattr(os, "supports_dir_fd", set()) and hasattr(os, "O_DIRECTORY") and hasattr(os, "O_NOFOLLOW")
    )
    if supports_dir_fd:
        dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        file_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
        try:
            cur_fd = os.open(str(root_dir), os.O_RDONLY | os.O_DIRECTORY)
        except OSError as exc:
            log.warning("read_session_file_failed path=%s error=%s", root_dir, exc)
            return None
        try:
            for part in rel_parts[:-1]:
                next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
                os.close(cur_fd)
                cur_fd = next_fd
            file_fd = os.open(rel_parts[-1], file_flags, dir_fd=cur_fd)
        except OSError as exc:
            log.warning("read_session_file_failed path=%s error=%s", root_dir.joinpath(*rel_parts), exc)
            return None
        finally:
            os.close(cur_fd)
    else:
        try:
            root_real = root_dir.resolve()
            cur_path = root_dir
            for part in rel_parts:
                cur_path = cur_path / part
                if cur_path.is_symlink():
                    log.warning("symlink_session_file_skipped path=%s", cur_path)
                    return None
            target_real = cur_path.resolve()
            if not _is_under_dir(str(target_real), str(root_real)):
                log.warning("escaped_session_file_skipped path=%s", cur_path)
                return None
            file_fd = os.open(str(target_real), os.O_RDONLY | getattr(os, "O_BINARY", 0))
        except OSError as exc:
            log.warning("read_session_file_failed path=%s error=%s", root_dir.joinpath(*rel_parts), exc)
            return None

    try:
        st = os.fstat(file_fd)
        if not stat.S_ISREG(st.st_mode):
            log.warning(
                "non_regular_session_file_skipped path=%s mode=%o",
                root_dir.joinpath(*rel_parts),
                st.st_mode,
            )
            os.close(file_fd)
            return None
        return file_fd, st
    except OSError as exc:
        log.warning("read_session_file_failed path=%s error=%s", root_dir.joinpath(*rel_parts), exc)
        os.close(file_fd)
        return None


def _format_peer_label(cname: str) -> str:
    cleaned = (cname or "").strip()
    return f"peer:{cleaned}" if cleaned else ""


def _is_verified_project_key(project_key: str) -> bool:
    pk = (project_key or "").strip()
    if not pk or pk == "unknown" or pk.startswith(("sandbox:", "coms:", "dir:")):
        return False
    return True


def _load_coms_peer_records(
    peers_dir: Path | None,
    *,
    mount_cache: dict[str, Any | None] | None = None,
) -> list[dict[str, Any]]:
    """Load supervision JSON records from ``<coms_dir>/peers/*.json`` safely."""
    if peers_dir is None:
        return []
    mount = _unavailable_network_mount(peers_dir, mount_cache=mount_cache)
    if mount is not None:
        log.warning(
            "network_mount_unavailable action=skip_coms_peers path=%s mountpoint=%s fstype=%s source=%s",
            peers_dir,
            mount.mountpoint,
            mount.fstype,
            mount.source,
        )
        return []
    if not peers_dir.is_dir():
        return []
    records: list[dict[str, Any]] = []
    try:
        with os.scandir(peers_dir) as it:
            for entry in it:
                if not entry.name.endswith(".json"):
                    continue
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                parsed = _read_json_dict_safe(Path(entry.path))
                if parsed is not None:
                    if not (parsed.get("cname") or parsed.get("name")) and "@" in entry.name:
                        inferred = entry.name.split("@", 1)[0].strip()
                        if inferred:
                            parsed = {**parsed, "cname": inferred}
                    records.append(parsed)
    except OSError as exc:
        log.debug("scandir_coms_peers_failed path=%s error=%s", peers_dir, exc)
    return records


def _extract_parent_session_id(rec: dict[str, Any] | None) -> str:
    """Extract the owning parent Pi session UUID from peer/sandbox metadata.

    Deliberately ignores ``parentSessionId`` (PiDash ``${pid}:${cwd}`` identifier),
    reading only Pi session UUID keys (``parentPiSessionId``, ``createdBySession``,
    ``parent_session_id``, ``parent_pi_session_id``, ``created_by_session``).
    """
    if not isinstance(rec, dict):
        return ""
    for key in (
        "parentPiSessionId",
        "createdBySession",
        "parent_session_id",
        "parent_pi_session_id",
        "created_by_session",
    ):
        val = rec.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _is_supervision_record_live(rec: dict[str, Any]) -> bool:
    """Return True only for active (non-stopped, non-exited, non-failed) supervision records."""
    return not (rec.get("stoppedAt") or rec.get("exitedAt") or rec.get("failedAt"))


def _parse_iso_utc(raw: str) -> datetime | None:
    """Parse an ISO-8601 timestamp (including numeric offsets or ``Z``) into a UTC datetime."""
    s = (raw or "").strip()
    if not s:
        return None
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            return dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    except (ValueError, OverflowError):
        return None


def _is_ts_before(first_ts: str, boundary_ts: str) -> bool:
    """Return True when ``first_ts`` represents an earlier instant than ``boundary_ts``."""
    if not first_ts or not boundary_ts:
        return False
    first_dt = _parse_iso_utc(first_ts)
    boundary_dt = _parse_iso_utc(boundary_ts)
    if first_dt is not None and boundary_dt is not None:
        return first_dt < boundary_dt
    return first_ts < boundary_ts


def _build_peer_attribution_index(
    peers_dirs: list[Path],
    *,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> dict[str, Any]:
    """Build a unified attribution index from ``~/.pi/coms/peers/*.json`` supervision records only."""
    all_records: list[dict[str, Any]] = []
    by_session_id: dict[str, str] = {}
    by_session_path: dict[str, str] = {}
    parent_by_session_id: dict[str, str] = {}
    parent_by_session_path: dict[str, str] = {}

    for peers_dir in peers_dirs:
        all_records.extend(_load_coms_peer_records(peers_dir, mount_cache=mount_cache))

    def _register_sid(sid: str, cname: str, parent_sid: str) -> None:
        if not sid:
            return
        if cname:
            by_session_id.setdefault(sid, cname)
        if parent_sid and parent_sid != sid:
            parent_by_session_id.setdefault(sid, parent_sid)

    def _register_session_hints(cname: str, rec: dict[str, Any], parent_sid: str = "") -> None:
        if not cname:
            return
        for key in ("piSessionId", "sessionId", "pi_session_id", "session_id"):
            val = rec.get(key)
            if isinstance(val, str) and val.strip():
                _register_sid(val.strip(), cname, parent_sid)
        for path_key in ("session", "sessionPath", "session_path", "sessionFile", "session_file"):
            raw_sess = rec.get(path_key)
            if not isinstance(raw_sess, str) or not raw_sess.strip():
                continue
            s = raw_sess.strip()
            if s.endswith(".jsonl") or os.sep in s or "/" in s:
                try:
                    resolved_s = str(_safe_resolve_or_lexical(s, resolve_cache=resolve_cache, mount_cache=mount_cache))
                except OSError:
                    resolved_s = os.path.normpath(s)
                by_session_path.setdefault(resolved_s, cname)
                if parent_sid:
                    parent_by_session_path.setdefault(resolved_s, parent_sid)
                stem = Path(s).stem
                if stem:
                    _register_sid(stem, cname, parent_sid)
                    if "_" in stem:
                        suffix = stem.rsplit("_", 1)[1].strip()
                        if suffix:
                            _register_sid(suffix, cname, parent_sid)
            else:
                _register_sid(s, cname, parent_sid)
        session_parents = rec.get("sessionParents")
        if isinstance(session_parents, dict):
            for raw_sid, raw_parent in session_parents.items():
                if not isinstance(raw_sid, str) or not isinstance(raw_parent, str):
                    continue
                sid = raw_sid.strip()
                psid = raw_parent.strip()
                if sid:
                    _register_sid(sid, cname, psid or parent_sid)

    sorted_records = sorted(
        all_records,
        key=lambda r: (
            1 if _is_supervision_record_live(r) else 0,
            str(r.get("startedAt") or ""),
        ),
        reverse=True,
    )
    for rec in sorted_records:
        cname = str(rec.get("cname") or rec.get("name") or "").strip()
        parent_sid = _extract_parent_session_id(rec)
        _register_session_hints(cname, rec, parent_sid)

    return {
        "records": all_records,
        "sorted_records": sorted_records,
        "by_session_id": by_session_id,
        "by_session_path": by_session_path,
        "parent_by_session_id": parent_by_session_id,
        "parent_by_session_path": parent_by_session_path,
    }


def _match_coms_peer_record(
    sandbox_dir: Path,
    peers_records: list[dict[str, Any]],
    *,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> dict[str, Any] | None:
    """Match a ``~/.pi/coms/peers/*.json`` record to ``sandbox_dir`` by container name or workspace path."""
    sandbox_name = sandbox_dir.name
    matches: list[dict[str, Any]] = []
    for rec in peers_records:
        container = str(rec.get("container") or "").strip()
        rec_cwd = str(rec.get("cwd") or "").strip()
        if container == sandbox_name or (
            rec_cwd
            and _path_is_inside_sandbox(rec_cwd, sandbox_dir, resolve_cache=resolve_cache, mount_cache=mount_cache)
        ):
            matches.append(rec)
    if not matches:
        return None
    matches.sort(
        key=lambda r: (
            0 if (r.get("stoppedAt") or r.get("exitedAt") or r.get("failedAt")) else 1,
            str(r.get("startedAt") or ""),
        ),
        reverse=True,
    )
    return matches[0]


def _match_coms_peer_from_index(
    sandbox_dir: Path,
    peer_index: dict[str, Any],
    *,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> dict[str, Any] | None:
    """Match the highest-priority peer record for ``sandbox_dir`` using cached normalized paths."""
    sorted_records = peer_index.get("sorted_records")
    if sorted_records is None:
        return _match_coms_peer_record(
            sandbox_dir, peer_index["records"], resolve_cache=resolve_cache, mount_cache=mount_cache
        )

    match_entries = peer_index.get("_match_entries")
    if match_entries is None:
        match_entries = []
        for rec in sorted_records:
            container = str(rec.get("container") or "").strip()
            rec_cwd = str(rec.get("cwd") or "").strip()
            cwd_forms = (
                _normalized_path_forms(rec_cwd, resolve_cache=resolve_cache, mount_cache=mount_cache) if rec_cwd else ()
            )
            match_entries.append((rec, container, cwd_forms))
        peer_index["_match_entries"] = match_entries

    sandbox_name = sandbox_dir.name
    sb_forms = _normalized_path_forms(sandbox_dir, resolve_cache=resolve_cache, mount_cache=mount_cache)
    sb_prefixes = tuple((r, os.sep if r == os.sep else r + os.sep) for r in sb_forms)
    for rec, container, cwd_forms in match_entries:
        if container == sandbox_name:
            return rec
        if cwd_forms:
            for c in cwd_forms:
                for r, r_sep in sb_prefixes:
                    if (r == os.sep and c.startswith(os.sep)) or c == r or c.startswith(r_sep):
                        return rec
    return None


_COMS_SLUG_MAX_LEN = 8192
_COMS_SLUG_MAX_SEGMENT_BYTES = 255
_COMS_SLUG_MAX_PROBES = 1024


def _resolve_existing_path_from_coms_slug(
    base_slug: str,
    *,
    mount_cache: dict[str, Any | None] | None = None,
) -> str | None:
    """Resolve a COMS ``__``-separated slug against actual host directories without splitting literal ``__`` names."""
    if not base_slug:
        return None
    slug_len = len(base_slug)
    if slug_len > _COMS_SLUG_MAX_LEN:
        log.debug("coms_slug_too_long slug_len=%d max_len=%d", slug_len, _COMS_SLUG_MAX_LEN)
        return None
    sep_positions = [i for i in range(1, slug_len - 2) if base_slug[i : i + 2] == "__"]
    probes = 0
    limit_logged = False

    def _walk(cur: Path, pos: int) -> Path | None:
        nonlocal probes, limit_logged
        if pos == slug_len:
            return cur
        candidates: list[tuple[int, int]] = []
        if slug_len - pos <= _COMS_SLUG_MAX_SEGMENT_BYTES:
            candidates.append((slug_len, slug_len))
        max_end = min(slug_len, pos + _COMS_SLUG_MAX_SEGMENT_BYTES)
        idx = bisect_right(sep_positions, max_end) - 1
        while idx >= 0 and sep_positions[idx] > pos:
            end = sep_positions[idx]
            candidates.append((end, end + 2))
            idx -= 1
        for end, next_pos in candidates:
            if probes >= _COMS_SLUG_MAX_PROBES:
                if not limit_logged:
                    limit_logged = True
                    log.debug(
                        "coms_slug_probe_limit_exceeded slug_len=%d max_probes=%d",
                        slug_len,
                        _COMS_SLUG_MAX_PROBES,
                    )
                return None
            seg = base_slug[pos:end]
            if (
                not seg
                or seg in (".", "..")
                or os.sep in seg
                or "/" in seg
                or "\x00" in seg
                or len(seg.encode("utf-8")) > _COMS_SLUG_MAX_SEGMENT_BYTES
            ):
                continue
            probes += 1
            nxt = cur / seg
            try:
                mount = _unavailable_network_mount(nxt, mount_cache=mount_cache)
                is_dir = mount is None and nxt.is_dir()
            except OSError:
                continue
            if mount is not None:
                log.warning(
                    "network_mount_unavailable action=skip_coms_slug_probe path=%s mountpoint=%s fstype=%s source=%s",
                    nxt,
                    mount.mountpoint,
                    mount.fstype,
                    mount.source,
                )
                continue
            if not is_dir:
                continue
            found = _walk(nxt, next_pos)
            if found is not None:
                return found
            if probes >= _COMS_SLUG_MAX_PROBES:
                return None
        return None

    matched = _walk(Path(os.sep), 0)
    return str(matched) if matched is not None else None


def _project_from_coms_slug(
    project: str,
    known_slug_to_project: dict[str, tuple[str, str]] | None = None,
    *,
    mount_cache: dict[str, Any | None] | None = None,
) -> tuple[str, str]:
    """Resolve a COMS project slug to a verified host project or a clearly-marked ``coms:`` fallback."""
    raw = (project or "").strip()
    if not raw:
        return "unknown", "unknown"
    base_slug = raw.split("__.worktrees__", 1)[0]
    if known_slug_to_project:
        matched = known_slug_to_project.get(raw) or known_slug_to_project.get(base_slug)
        if matched is not None:
            return matched
    if raw.startswith(("/", "\\")):
        return normalize_project(raw)
    if "__" in raw:
        existing_host_path = _resolve_existing_path_from_coms_slug(base_slug, mount_cache=mount_cache)
        if existing_host_path is not None:
            resolved = normalize_project(existing_host_path)
            if known_slug_to_project is not None:
                known_slug_to_project[base_slug] = resolved
            return resolved
        fallback = (f"coms:{base_slug}", base_slug)
        if known_slug_to_project is not None:
            known_slug_to_project[base_slug] = fallback
        return fallback
    return normalize_project(raw)


def _resolve_sandbox_attribution(
    sandbox_dir: Path,
    peer_index_loader: Any,
    *,
    sandboxes_dir: Path | None = None,
    known_slug_to_project: dict[str, tuple[str, str]] | None = None,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> dict[str, Any]:
    """Resolve host ``(project_key, project_name, session_cwd, cname, parent_session_id)`` for a Podman sandbox."""
    meta = _read_json_dict_safe(sandbox_dir / "sandbox-meta.json")
    source_meta = _read_json_dict_safe(sandbox_dir / "source.json")

    def _pick_str(*sources: dict[str, Any] | None, key: str) -> str:
        for src in sources:
            if not isinstance(src, dict):
                continue
            val = src.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return ""

    cname = _pick_str(meta, source_meta, key="cname")
    project = _pick_str(meta, source_meta, key="project")
    parent_session_id = _extract_parent_session_id(meta) or _extract_parent_session_id(source_meta)
    parent_updated_at = _pick_str(meta, key="parentUpdatedAt")
    session_parents: dict[str, str] = {}
    if isinstance(meta, dict) and isinstance(meta.get("sessionParents"), dict):
        for k, v in meta["sessionParents"].items():
            if isinstance(k, str) and k.strip() and isinstance(v, str):
                session_parents[k.strip()] = v.strip()
    source_cwd = ""
    for src in (meta, source_meta):
        candidate = _pick_str(src, key="sourceCwd")
        if candidate and not _path_is_inside_sandbox(
            candidate, sandbox_dir, sandboxes_dir, resolve_cache=resolve_cache, mount_cache=mount_cache
        ):
            source_cwd = candidate
            break

    if not source_cwd or not cname or not parent_session_id:
        peer_index = peer_index_loader()
        matched_peer = _match_coms_peer_from_index(
            sandbox_dir, peer_index, resolve_cache=resolve_cache, mount_cache=mount_cache
        )
        if matched_peer is not None:
            if not cname:
                cname = _pick_str(matched_peer, key="cname")
            if not project:
                project = _pick_str(matched_peer, key="project")
            if not parent_session_id:
                parent_session_id = _extract_parent_session_id(matched_peer)
            if not source_cwd:
                for key in ("sourceCwd", "cwd"):
                    candidate = _pick_str(matched_peer, key=key)
                    if candidate and not _path_is_inside_sandbox(
                        candidate, sandbox_dir, sandboxes_dir, resolve_cache=resolve_cache, mount_cache=mount_cache
                    ):
                        source_cwd = candidate
                        break

    if source_cwd:
        project_key, project_name = normalize_project(source_cwd)
        resolved_cwd = source_cwd
    elif project:
        project_key, project_name = _project_from_coms_slug(project, known_slug_to_project, mount_cache=mount_cache)
        resolved_cwd = project_key if project_key.startswith("/") else ""
    else:
        project_key = f"sandbox:{sandbox_dir.name}"
        project_name = sandbox_dir.name
        resolved_cwd = ""

    return {
        "project_key": project_key,
        "project_name": project_name,
        "session_cwd": resolved_cwd,
        "cname": cname,
        "default_session_name": _format_peer_label(cname),
        "parent_session_id": parent_session_id,
        "parent_updated_at": parent_updated_at,
        "session_parents": session_parents,
    }


def _is_unchanged_fully_attributed_sandbox_row(
    prev: tuple[Any, ...] | None,
    st: os.stat_result,
) -> bool:
    """Return True when an existing sandbox DB row matches ``st`` and needs no re-attribution."""
    if prev is None:
        return False
    if prev[1] != st.st_ino or prev[2] != st.st_mtime_ns or prev[3] != st.st_size:
        return False
    if str(prev[13] or "host") != "sandbox":
        return False
    if not bool(int(prev[14] or 0)):
        return False
    prev_pk = str(prev[6] or "")
    prev_sid = str(prev[8] or "").strip()
    prev_name = str(prev[10] or "").strip()
    prev_parent_raw = str(prev[15] or "")
    prev_parent = prev_parent_raw.strip()
    return (
        _is_verified_project_key(prev_pk)
        and bool(prev_name)
        and bool(prev_parent)
        and prev_parent_raw == prev_parent
        and prev_parent != prev_sid
    )


def _discover_sandbox_session_files(
    sandboxes_dir: Path,
    peer_index_loader: Any,
    *,
    known_slug_to_project: dict[str, tuple[str, str]] | None = None,
    existing: dict[str, tuple[Any, ...]] | None = None,
    resolve_cache: dict[str, Path] | None = None,
    mount_cache: dict[str, Any | None] | None = None,
) -> list[tuple[str, str, os.stat_result, dict[str, Any] | None, tuple[str, ...]]]:
    """Scan ``<sandboxes_dir>/*/agent-dir/sessions/*/*.jsonl`` with lazy host attribution."""
    mount = _unavailable_network_mount(sandboxes_dir, mount_cache=mount_cache)
    if mount is not None:
        log.warning(
            "network_mount_unavailable action=skip_sandboxes_scan path=%s mountpoint=%s fstype=%s source=%s",
            sandboxes_dir,
            mount.mountpoint,
            mount.fstype,
            mount.source,
        )
        return []
    if not sandboxes_dir.exists() or not sandboxes_dir.is_dir():
        return []

    skip_sub_mount_check = not _has_network_mount_under(
        sandboxes_dir, resolve_cache=resolve_cache, mount_cache=mount_cache
    )

    discovered: list[tuple[str, str, os.stat_result, dict[str, Any] | None, tuple[str, ...]]] = []
    try:
        with os.scandir(sandboxes_dir) as root_it:
            for entry in root_it:
                try:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError as exc:
                    log.debug("scandir_sandbox_entry_failed path=%s error=%s", entry.path, exc)
                    continue
                sandbox_dir = Path(entry.path)
                agent_dir = sandbox_dir / "agent-dir"
                sessions_sub = agent_dir / "sessions"
                try:
                    if agent_dir.is_symlink() or sessions_sub.is_symlink() or not sessions_sub.is_dir():
                        continue
                except OSError:
                    continue
                sub_files, _sub_failed, sub_root_failed = _discover_session_files(
                    sessions_sub,
                    skip_mount_check=skip_sub_mount_check,
                    mount_cache=mount_cache,
                )
                if sub_root_failed or not sub_files:
                    continue
                needs_attr = existing is None or any(
                    not _is_unchanged_fully_attributed_sandbox_row(existing.get(fp), st)
                    for fp, _parent_name, st in sub_files
                )
                attr = (
                    _resolve_sandbox_attribution(
                        sandbox_dir,
                        peer_index_loader,
                        sandboxes_dir=sandboxes_dir,
                        known_slug_to_project=known_slug_to_project,
                        resolve_cache=resolve_cache,
                        mount_cache=mount_cache,
                    )
                    if needs_attr
                    else None
                )
                for file_path, parent_name, st in sub_files:
                    leaf = os.path.basename(file_path)
                    rel_parts = (
                        (entry.name, "agent-dir", "sessions", parent_name, leaf)
                        if parent_name
                        else (entry.name, "agent-dir", "sessions", leaf)
                    )
                    discovered.append((file_path, parent_name, st, attr, rel_parts))
    except OSError as exc:
        log.warning("scandir_sandboxes_failed path=%s error=%s", sandboxes_dir, exc)
    return discovered


def _apply_peer_attribution(
    meta: dict[str, str],
    *,
    file_path: str,
    prev_project_key: str = "",
    prev_project_name: str = "",
    prev_session_cwd: str = "",
    prev_is_peer: bool = False,
    prev_parent_session_id: str = "",
    sandbox_attr: dict[str, Any] | None = None,
    peer_index: dict[str, Any] | None = None,
) -> tuple[dict[str, str], bool]:
    """Unified peer attribution for BOTH Podman sandbox peers and native (``--sandbox off``) peers.

    - Preserves previously verified ``(project_key, project_name)`` and ``parent_session_id`` on
      existing sandbox/peer sessions so reusing a peer name never moves historical spend.
    - Resolves transcript-specific parent hints (``peer_index`` and ``sandbox-meta.json``
      ``sessionParents``) before falling back to sandbox-wide ``parentPiSessionId``.
    - Resolves unnamed peer sessions to ``peer:<cname>`` through one shared path.
    - Returns ``(updated_meta, is_peer)`` so supervised peer turns record ``kind = "peer"``.
    """
    out = dict(meta)
    resolved_cname = ""
    is_peer = bool(prev_is_peer or sandbox_attr is not None)
    sid = (out.get("session_id") or "").strip()
    resolved_parent = (prev_parent_session_id or out.get("parent_session_id") or "").strip()

    if sandbox_attr is not None:
        resolved_cname = str(sandbox_attr.get("cname") or "")
        new_pk = str(sandbox_attr["project_key"])
        new_pn = str(sandbox_attr["project_name"])
        new_cwd = str(sandbox_attr["session_cwd"])
        if _is_verified_project_key(prev_project_key):
            out["project_key"] = prev_project_key
            out["project_name"] = prev_project_name or out["project_name"]
            if prev_session_cwd:
                out["session_cwd"] = prev_session_cwd
        elif not prev_project_key or _is_verified_project_key(new_pk):
            out["project_key"] = new_pk
            out["project_name"] = new_pn
            if new_cwd:
                out["session_cwd"] = new_cwd
        else:
            out["project_key"] = prev_project_key or new_pk
            out["project_name"] = prev_project_name or new_pn

    # 1. Immutable per-transcript pin in sandbox-meta.json (`sessionParents`) wins FIRST
    #    over live revive/supervision hints so reviving a peer from another session never
    #    moves historical spend. Keyed strictly by `sid` (never filename stem when a valid
    #    header ID differs) so a replaced file at the same path cannot inherit an old pin.
    sandbox_pinned = False
    if not resolved_parent and sandbox_attr is not None:
        session_parents = sandbox_attr.get("session_parents")
        if isinstance(session_parents, dict) and sid and sid in session_parents:
            resolved_parent = str(session_parents[sid] or "").strip()
            sandbox_pinned = True

    # 2. Transcript-specific hints from peer_index (session_id / exact file_path) win over
    #    sandbox-wide current owner unless the transcript was explicitly pinned above.
    if peer_index is not None:
        if not resolved_cname:
            by_sid: dict[str, str] = peer_index["by_session_id"]
            by_path: dict[str, str] = peer_index["by_session_path"]
            resolved_cname = (
                by_sid.get(sid, "") or by_path.get(file_path, "") or by_path.get(os.path.normpath(file_path), "")
            )
        if not resolved_parent and not sandbox_pinned:
            parent_by_sid: dict[str, str] = peer_index.get("parent_by_session_id", {})
            parent_by_path: dict[str, str] = peer_index.get("parent_by_session_path", {})
            resolved_parent = (
                parent_by_sid.get(sid, "")
                or parent_by_path.get(file_path, "")
                or parent_by_path.get(os.path.normpath(file_path), "")
            )

    # 3. Sandbox-wide current owner fallback (only if unpinned and not older than ownership change).
    if not resolved_parent and not sandbox_pinned and sandbox_attr is not None:
        parent_updated_at = str(sandbox_attr.get("parent_updated_at") or "").strip()
        first_ts = (out.get("first_ts") or "").strip()
        if not _is_ts_before(first_ts, parent_updated_at):
            resolved_parent = str(sandbox_attr.get("parent_session_id") or "").strip()

    if resolved_parent and resolved_parent == sid:
        resolved_parent = ""
    if resolved_cname:
        is_peer = True
    if not out.get("session_name") and resolved_cname:
        out["session_name"] = _format_peer_label(resolved_cname)
    out["parent_session_id"] = resolved_parent if is_peer else ""

    return out, is_peer


def _rekey_peer_deltas(
    deltas: dict[tuple[str, str, str, str], list[Any]],
) -> dict[tuple[str, str, str, str], list[Any]]:
    """Re-key primary ``assistant`` turn deltas to ``peer`` while keeping explicit usage kinds intact."""
    if not deltas:
        return deltas
    rekeyed: dict[tuple[str, str, str, str], list[Any]] = {}
    for (day, provider, model, kind), vals in deltas.items():
        target_kind = "peer" if kind == "assistant" else kind
        key = (day, provider, model, target_kind)
        existing_bucket = rekeyed.get(key)
        if existing_bucket is None:
            rekeyed[key] = list(vals)
        else:
            for idx in range(7):
                existing_bucket[idx] = _clamp_sqlite_int(existing_bucket[idx] + vals[idx])
            next_cost = existing_bucket[7] + vals[7]
            existing_bucket[7] = (
                next_cost if math.isfinite(next_cost) and next_cost <= _MAX_SAFE_COST_USD else existing_bucket[7]
            )
    return rekeyed


def _read_bounded_line(
    fh: Any,
    max_line_bytes: int,
    max_drain_bytes: int | None = None,
) -> tuple[bytes, int, bool, bool]:
    """Read one ``\\n``-terminated line without unbounded memory buffering or unbounded draining.

    Returns ``(line_bytes, consumed_bytes, oversized, budget_hit)``.
    - Normal incomplete trailing lines (``<= max_line_bytes``, no ``\\n``) return ``(b"", 0, False, False)``.
    - A line cut off by ``max_drain_bytes`` before ``\\n`` returns ``(b"", 0, False, True)`` so the caller
      keeps ``stored_size = new_offset`` and resumes reading on the next sync pass.
    - Lines exceeding ``max_line_bytes`` (with or without ``\\n``) drain up to ``max_drain_bytes``
      in bounded chunks and return ``(b"", consumed, True, budget_hit)`` so ``new_offset`` advances past
      the oversized bytes and the caller never holds the sync lock beyond its byte budget.
    """
    read_cap = max_line_bytes + 1
    if max_drain_bytes is not None and max_drain_bytes > 0:
        read_cap = min(read_cap, max_drain_bytes)
    chunk = fh.readline(read_cap)
    if not chunk:
        return b"", 0, False, False
    if chunk.endswith(b"\n"):
        if len(chunk) <= max_line_bytes:
            return chunk, len(chunk), False, False
        return b"", len(chunk), True, False
    if len(chunk) <= max_line_bytes:
        if max_drain_bytes is not None and len(chunk) >= max_drain_bytes:
            # Stopped by remaining sync budget before hitting '\n' on a line <= max_line_bytes;
            # flag budget_hit=True so the next sync pass resumes from this offset even if the file is idle.
            return b"", 0, False, True
        return b"", 0, False, False
    consumed = len(chunk)
    drain_limit = max_drain_bytes if max_drain_bytes is not None else _MAX_SANDBOX_SYNC_BYTES
    while consumed < drain_limit:
        step = min(_DRAIN_CHUNK_BYTES, drain_limit - consumed)
        more = fh.readline(step)
        if not more:
            return b"", consumed, True, False
        consumed += len(more)
        if more.endswith(b"\n"):
            return b"", consumed, True, False
    return b"", consumed, True, True


def _parse_file_delta(
    file_path: str,
    parent_dir_name: str,
    st: os.stat_result,
    start_offset: int,
    meta: dict[str, str],
    *,
    fh: Any | None = None,
    max_bytes: int | None = None,
    budget_hit_out: list[bool] | None = None,
) -> tuple[int, dict[tuple[str, str, str, str], list[Any]], dict[str, str]]:
    """Read complete ``\\n``-terminated lines from ``start_offset`` and return delta buckets.

    Returns ``(new_offset, deltas, updated_meta)``.
    Each delta value is ``[turns, input, output, cache_read, cache_write, reasoning, total, cost_usd]``.
    """
    deltas: dict[tuple[str, str, str, str], list[Any]] = {}
    updated_meta = dict(meta)
    new_offset = start_offset
    mtime_s = st.st_mtime_ns / 1_000_000_000.0

    def _consume(stream: Any) -> None:
        nonlocal new_offset
        line_num = 0
        bytes_consumed = 0
        if start_offset > 0:
            stream.seek(start_offset - 1)
            prev_byte = stream.read(1)
            if prev_byte != b"\n":
                # Resumed mid-line inside a previously skipped oversized record; drain until '\n'
                # (within sync byte budget) so a trailing fragment is never parsed as a standalone record.
                drain_limit = max_bytes if max_bytes is not None else _MAX_SANDBOX_SYNC_BYTES
                hit_newline = False
                while bytes_consumed < drain_limit:
                    step = min(_DRAIN_CHUNK_BYTES, drain_limit - bytes_consumed)
                    more = stream.readline(step)
                    if not more:
                        break
                    new_offset += len(more)
                    bytes_consumed += len(more)
                    if more.endswith(b"\n"):
                        hit_newline = True
                        break
                if not hit_newline and bytes_consumed >= drain_limit:
                    if budget_hit_out is not None:
                        budget_hit_out.append(True)
                    return
        else:
            stream.seek(0)
        while True:
            remaining_budget: int | None = None
            if max_bytes is not None:
                remaining_budget = max_bytes - bytes_consumed
                if remaining_budget <= 0:
                    if budget_hit_out is not None:
                        budget_hit_out.append(True)
                    log.warning(
                        "session_sync_byte_budget_reached path=%s offset=%d budget=%d",
                        file_path,
                        new_offset,
                        max_bytes,
                    )
                    break
            raw_line, consumed_len, oversized, budget_hit = _read_bounded_line(
                stream, _MAX_LINE_BYTES, remaining_budget
            )
            if budget_hit and budget_hit_out is not None:
                budget_hit_out.append(True)
            if consumed_len == 0:
                if budget_hit:
                    log.warning(
                        "session_sync_byte_budget_reached path=%s offset=%d budget=%d",
                        file_path,
                        new_offset,
                        max_bytes or 0,
                    )
                break
            new_offset += consumed_len
            bytes_consumed += consumed_len
            line_num += 1
            if oversized:
                log.warning(
                    "oversized_jsonl_line_skipped path=%s line=%d bytes=%d",
                    file_path,
                    line_num,
                    consumed_len,
                )
                if budget_hit:
                    break
                continue

            # Fast byte-level pre-filter before json.loads to skip bulky tool outputs cheaply.
            is_header_candidate = start_offset == 0 and line_num == 1 and b'"session"' in raw_line
            if (
                not is_header_candidate
                and b'"usage"' not in raw_line
                and b'"session_info"' not in raw_line
                and b'"type":"session"' not in raw_line
                and b'"type": "session"' not in raw_line
            ):
                continue

            try:
                obj = json.loads(raw_line.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError, RecursionError, ValueError):
                continue
            if not isinstance(obj, dict):
                continue

            entry_type = obj.get("type")
            if entry_type == "session":
                sid = str(obj.get("id") or "").strip()
                cwd = str(obj.get("cwd") or "").strip()
                ts = _normalize_timestamp(obj.get("timestamp"))
                if sid:
                    updated_meta["session_id"] = sid
                if cwd:
                    updated_meta["session_cwd"] = cwd
                    pk, pn = normalize_project(cwd, parent_dir_name)
                    updated_meta["project_key"] = pk
                    updated_meta["project_name"] = pn
                if ts:
                    if not updated_meta["first_ts"] or ts < updated_meta["first_ts"]:
                        updated_meta["first_ts"] = ts
                    if not updated_meta["last_ts"] or ts > updated_meta["last_ts"]:
                        updated_meta["last_ts"] = ts
                continue

            if entry_type == "session_info":
                raw_name = obj.get("name")
                if isinstance(raw_name, str):
                    updated_meta["session_name"] = raw_name.strip()
                ts = _normalize_timestamp(obj.get("timestamp"))
                if ts:
                    if not updated_meta["first_ts"] or ts < updated_meta["first_ts"]:
                        updated_meta["first_ts"] = ts
                    if not updated_meta["last_ts"] or ts > updated_meta["last_ts"]:
                        updated_meta["last_ts"] = ts
                continue

            extracted = _extract_usage_from_entry(obj)
            if extracted is None:
                continue
            provider, model, kind, usage, ts = extracted
            input_tok = _safe_int(usage.get("input"))
            output_tok = _safe_int(usage.get("output"))
            cache_read_tok = _safe_int(usage.get("cacheRead"))
            cache_write_tok = _safe_int(usage.get("cacheWrite"))
            reasoning_tok = _safe_int(usage.get("reasoning"))
            raw_total = _safe_int(usage.get("totalTokens"))
            total_tok = _clamp_sqlite_int(
                raw_total if raw_total > 0 else (input_tok + output_tok + cache_read_tok + cache_write_tok)
            )
            cost_usd = _extract_cost_usd(usage)
            day = _day_from_ts(ts, mtime_s)

            if ts:
                if not updated_meta["first_ts"] or ts < updated_meta["first_ts"]:
                    updated_meta["first_ts"] = ts
                if not updated_meta["last_ts"] or ts > updated_meta["last_ts"]:
                    updated_meta["last_ts"] = ts

            key = (day, provider, model, kind)
            bucket = deltas.get(key)
            if bucket is None:
                deltas[key] = [
                    1,
                    input_tok,
                    output_tok,
                    cache_read_tok,
                    cache_write_tok,
                    reasoning_tok,
                    total_tok,
                    cost_usd,
                ]
            else:
                bucket[0] = _clamp_sqlite_int(bucket[0] + 1)
                bucket[1] = _clamp_sqlite_int(bucket[1] + input_tok)
                bucket[2] = _clamp_sqlite_int(bucket[2] + output_tok)
                bucket[3] = _clamp_sqlite_int(bucket[3] + cache_read_tok)
                bucket[4] = _clamp_sqlite_int(bucket[4] + cache_write_tok)
                bucket[5] = _clamp_sqlite_int(bucket[5] + reasoning_tok)
                bucket[6] = _clamp_sqlite_int(bucket[6] + total_tok)
                next_cost = bucket[7] + cost_usd
                bucket[7] = next_cost if math.isfinite(next_cost) and next_cost <= _MAX_SAFE_COST_USD else bucket[7]

    if fh is not None:
        _consume(fh)
    else:
        with open(file_path, "rb") as local_fh:
            _consume(local_fh)

    if not updated_meta["project_key"]:
        pk, pn = normalize_project(updated_meta["session_cwd"], parent_dir_name)
        updated_meta["project_key"] = pk
        updated_meta["project_name"] = pn
    if not updated_meta["session_id"]:
        updated_meta["session_id"] = Path(file_path).stem

    return new_offset, deltas, updated_meta


def sync_usage_db(
    *,
    db_path: Path | str | None = None,
    sessions_dir: Path | str | None = None,
    sandboxes_dir: Path | str | None = None,
    coms_peers_dir: Path | str | None = None,
    force: bool = False,
    debounce_seconds: float = DEFAULT_SYNC_DEBOUNCE_SECONDS,
) -> dict[str, Any]:
    """Incrementally synchronize session JSONL usage into SQLite.

    When ``sessions_dir`` is omitted (default host scan), Podman sandbox peer
    sessions under ``default_sandboxes_dir()`` are also scanned unless
    ``sandboxes_dir`` overrides the root. When ``sessions_dir`` is passed
    explicitly without ``sandboxes_dir``, sandbox scanning is skipped so
    isolated callers and tests remain hermetic.

    Returns ``{"files_indexed": int, "files_updated": int, "files_pruned": int, "sync_ms": float}``.
    """
    resolve_cache: dict[str, Path] = {}
    mount_cache: dict[str, Any | None] = {}
    resolved_db = Path(db_path).expanduser().resolve() if db_path is not None else default_db_path().resolve()
    resolved_sessions = _safe_resolve_or_lexical(
        sessions_dir if sessions_dir is not None else default_sessions_dir(),
        resolve_cache=resolve_cache,
        mount_cache=mount_cache,
    )
    if sandboxes_dir is not None:
        resolved_sandboxes: Path | None = _safe_resolve_or_lexical(
            sandboxes_dir, resolve_cache=resolve_cache, mount_cache=mount_cache
        )
    elif sessions_dir is None:
        resolved_sandboxes = _safe_resolve_or_lexical(
            default_sandboxes_dir(), resolve_cache=resolve_cache, mount_cache=mount_cache
        )
    else:
        resolved_sandboxes = None

    explicit_peers_dir: Path | None = (
        _safe_resolve_or_lexical(coms_peers_dir, resolve_cache=resolve_cache, mount_cache=mount_cache)
        if coms_peers_dir is not None
        else None
    )
    should_load_default_coms = explicit_peers_dir is None and (sessions_dir is None or resolved_sandboxes is not None)

    thread_lock = _get_sync_lock(str(resolved_db))
    cache_key = (str(resolved_db), str(resolved_sessions), str(resolved_sandboxes or ""))

    with thread_lock:
        if not force and debounce_seconds > 0:
            cached = _LAST_SYNC_STATS.get(cache_key)
            if cached is not None and (time.monotonic() - cached[0]) < debounce_seconds and resolved_db.is_file():
                return dict(cached[1])

        started = time.perf_counter()
        with _interprocess_sync_lock(resolved_db):
            conn = _connect(resolved_db, readonly=False)
            try:
                existing: dict[str, tuple[Any, ...]] = {}
                for row in conn.execute(
                    """
                    SELECT path, inode, mtime_ns, size, byte_offset, prefix_hash,
                           project_key, project_name, session_id, session_cwd,
                           session_name, first_ts, last_ts, source_kind, is_peer,
                           parent_session_id
                    FROM indexed_files
                    """
                ):
                    existing[row[0]] = row

                known_slug_to_project: dict[str, tuple[str, str]] = {}
                known_project_roots: list[str] = []
                seen_project_roots: set[str] = set()
                for row in existing.values():
                    pk = str(row[6] or "")
                    pn = str(row[7] or "")
                    if pk.startswith("/") and pn and pn != "workspace":
                        if pk not in seen_project_roots:
                            seen_project_roots.add(pk)
                            known_project_roots.append(pk)
                        slug = pk.lstrip("/").replace("/", "__")
                        if slug:
                            known_slug_to_project[slug] = (pk, pn)

                peer_index_cache: dict[str, Any] | None = None

                def _get_peer_index() -> dict[str, Any]:
                    nonlocal peer_index_cache
                    if peer_index_cache is None:
                        if explicit_peers_dir is not None:
                            peers_dirs = [explicit_peers_dir]
                        elif should_load_default_coms:
                            peers_dirs = [
                                d / "peers" for d in default_coms_dirs(known_project_roots, mount_cache=mount_cache)
                            ]
                        else:
                            peers_dirs = []
                        peer_index_cache = _build_peer_attribution_index(
                            peers_dirs, resolve_cache=resolve_cache, mount_cache=mount_cache
                        )
                    return peer_index_cache

                discovered_host, failed_subdirs, root_scan_failed = _discover_session_files(
                    resolved_sessions, mount_cache=mount_cache
                )
                discovered_sandbox = (
                    _discover_sandbox_session_files(
                        resolved_sandboxes,
                        _get_peer_index,
                        known_slug_to_project=known_slug_to_project,
                        existing=existing,
                        resolve_cache=resolve_cache,
                        mount_cache=mount_cache,
                    )
                    if resolved_sandboxes is not None
                    else []
                )
                discovered_map: dict[
                    str,
                    tuple[str, os.stat_result, dict[str, Any] | None, str, Path, tuple[str, ...]],
                ] = {}
                for p, parent_name, st in discovered_host:
                    leaf = os.path.basename(p)
                    rel_parts: tuple[str, ...] = (parent_name, leaf) if parent_name else (leaf,)
                    discovered_map[p] = (parent_name, st, None, "host", resolved_sessions, rel_parts)
                if resolved_sandboxes is not None:
                    for p, parent_name, st, attr, rel_parts in discovered_sandbox:
                        discovered_map[p] = (parent_name, st, attr, "sandbox", resolved_sandboxes, rel_parts)

                discovered_paths = set(discovered_map.keys())
                if root_scan_failed:
                    deleted_paths: list[str] = []
                else:
                    # Prune vanished host rows (including across PI_CODING_AGENT_DIR switches),
                    # while preserving historical Podman sandbox rows (source_kind == 'sandbox').
                    deleted_paths = [
                        p
                        for p, row in existing.items()
                        if p not in discovered_paths
                        and not _is_under_failed_path(p, failed_subdirs)
                        and str(row[13] or "host") != "sandbox"
                    ]

                pending_updates: list[
                    tuple[
                        bool,
                        int,
                        str,
                        int,
                        int,
                        int,
                        int,
                        str,
                        dict[str, str],
                        dict[tuple[str, str, str, str], list[Any]],
                        str,
                        bool,
                        bool,
                    ]
                ] = []

                has_peer_index_sources = explicit_peers_dir is not None or should_load_default_coms
                peer_idx: dict[str, Any] | None = None

                for file_path, (
                    parent_dir_name,
                    st,
                    sandbox_attr,
                    source_kind,
                    open_root,
                    rel_parts,
                ) in discovered_map.items():
                    prev = existing.get(file_path)
                    prev_pk = str(prev[6] or "") if prev is not None else ""
                    prev_pn = str(prev[7] or "") if prev is not None else ""
                    prev_cwd = str(prev[9] or "") if prev is not None else ""
                    prev_is_peer = bool(int(prev[14] or 0)) if prev is not None else False
                    prev_parent_sid = str(prev[15] or "") if prev is not None else ""

                    if (
                        prev is not None
                        and prev[1] == st.st_ino
                        and prev[2] == st.st_mtime_ns
                        and prev[3] == st.st_size
                    ):
                        # Unchanged fully-attributed sandbox rows skipped attribution in discovery.
                        if source_kind == "sandbox" and sandbox_attr is None:
                            continue
                        prev_source_kind = str(prev[13] or "host")
                        prev_sid = str(prev[8] or "")
                        if source_kind == "host" and prev_source_kind == "host":
                            sid_clean = prev_sid.strip()
                            parent_clean = prev_parent_sid.strip()
                            parent_is_clean = prev_parent_sid == parent_clean and (
                                not parent_clean or (prev_is_peer and parent_clean != sid_clean)
                            )
                            if not has_peer_index_sources and parent_is_clean:
                                continue
                            if has_peer_index_sources and parent_is_clean:
                                peer_idx = _get_peer_index()
                                norm_fp = os.path.normpath(file_path)
                                by_sid = peer_idx["by_session_id"]
                                by_path = peer_idx["by_session_path"]
                                has_cname_hint = bool(
                                    by_sid.get(sid_clean) or by_path.get(file_path) or by_path.get(norm_fp)
                                )
                                has_parent_hint = not parent_clean and bool(
                                    peer_idx.get("parent_by_session_id", {}).get(sid_clean)
                                    or peer_idx.get("parent_by_session_path", {}).get(file_path)
                                    or peer_idx.get("parent_by_session_path", {}).get(norm_fp)
                                )
                                if not has_cname_hint and not has_parent_hint:
                                    continue
                        prev_meta = {
                            "project_key": prev_pk,
                            "project_name": prev_pn,
                            "session_id": prev_sid,
                            "session_cwd": prev_cwd,
                            "session_name": str(prev[10] or ""),
                            "first_ts": str(prev[11] or ""),
                            "last_ts": str(prev[12] or ""),
                            "parent_session_id": prev_parent_sid,
                        }
                        peer_idx = _get_peer_index() if has_peer_index_sources else None
                        refreshed_meta, effective_is_peer = _apply_peer_attribution(
                            prev_meta,
                            file_path=file_path,
                            prev_project_key=prev_pk,
                            prev_project_name=prev_pn,
                            prev_session_cwd=prev_cwd,
                            prev_is_peer=prev_is_peer,
                            prev_parent_session_id=prev_parent_sid,
                            sandbox_attr=sandbox_attr,
                            peer_index=peer_idx,
                        )
                        if (
                            refreshed_meta == prev_meta
                            and prev_source_kind == source_kind
                            and prev_is_peer == effective_is_peer
                        ):
                            # Unchanged file: 0 bytes read, 0 DB writes.
                            continue
                        promote_to_peer = not prev_is_peer and effective_is_peer
                        pending_updates.append((
                            False,
                            int(prev[4]),
                            file_path,
                            st.st_ino,
                            st.st_mtime_ns,
                            st.st_size,
                            int(prev[4]),
                            str(prev[5] or ""),
                            refreshed_meta,
                            {},
                            source_kind,
                            effective_is_peer,
                            promote_to_peer,
                        ))
                        continue

                    opened = _open_confined_regular_file(open_root, rel_parts)
                    if opened is None:
                        continue
                    file_fd, live_st = opened
                    try:
                        with os.fdopen(file_fd, "rb") as fh:
                            file_fd = -1
                            can_append = (
                                prev is not None and prev[1] == live_st.st_ino and live_st.st_size >= int(prev[4])
                            )
                            if can_append and prev is not None:
                                prev_offset = int(prev[4])
                                prev_hash = str(prev[5] or "")
                                if prev_offset > 0:
                                    current_prefix_hash = _compute_prefix_hash_fh(fh, prev_offset)
                                    if not prev_hash or current_prefix_hash != prev_hash:
                                        # Same-inode in-place rewrite detected: re-index from offset 0.
                                        can_append = False

                            if can_append and prev is not None:
                                is_full_reindex = False
                                start_offset = int(prev[4])
                                base_meta = {
                                    "project_key": prev_pk,
                                    "project_name": prev_pn,
                                    "session_id": str(prev[8] or ""),
                                    "session_cwd": prev_cwd,
                                    "session_name": str(prev[10] or ""),
                                    "first_ts": str(prev[11] or ""),
                                    "last_ts": str(prev[12] or ""),
                                }
                            else:
                                is_full_reindex = True
                                start_offset = 0
                                pk, pn = normalize_project("", parent_dir_name)
                                base_meta = {
                                    "project_key": pk,
                                    "project_name": pn,
                                    "session_id": Path(file_path).stem,
                                    "session_cwd": "",
                                    "session_name": "",
                                    "first_ts": "",
                                    "last_ts": "",
                                }

                            if not is_full_reindex and live_st.st_size == start_offset:
                                # Only mtime changed, prefix verified unchanged, no new bytes.
                                peer_idx = _get_peer_index() if has_peer_index_sources else None
                                mtime_meta, effective_is_peer = _apply_peer_attribution(
                                    base_meta,
                                    file_path=file_path,
                                    prev_project_key=prev_pk,
                                    prev_project_name=prev_pn,
                                    prev_session_cwd=prev_cwd,
                                    prev_is_peer=prev_is_peer,
                                    prev_parent_session_id=prev_parent_sid,
                                    sandbox_attr=sandbox_attr,
                                    peer_index=peer_idx,
                                )
                                pending_updates.append((
                                    False,
                                    start_offset,
                                    file_path,
                                    live_st.st_ino,
                                    live_st.st_mtime_ns,
                                    live_st.st_size,
                                    start_offset,
                                    str(prev[5] or "") if prev is not None else "",
                                    mtime_meta,
                                    {},
                                    source_kind,
                                    effective_is_peer,
                                    not prev_is_peer and effective_is_peer,
                                ))
                                continue

                            sync_byte_budget = _MAX_SANDBOX_SYNC_BYTES if source_kind == "sandbox" else None
                            budget_hit_flag: list[bool] = []
                            new_offset, deltas, updated_meta = _parse_file_delta(
                                file_path,
                                parent_dir_name,
                                live_st,
                                start_offset,
                                base_meta,
                                fh=fh,
                                max_bytes=sync_byte_budget,
                                budget_hit_out=budget_hit_flag,
                            )
                            new_prefix_hash = _compute_prefix_hash_fh(fh, new_offset)
                    except (OSError, RecursionError, ValueError, OverflowError, MemoryError) as exc:
                        log.warning("read_session_file_failed path=%s error=%s", file_path, exc)
                        continue
                    finally:
                        if file_fd >= 0:
                            try:
                                os.close(file_fd)
                            except OSError:
                                pass

                    peer_idx = _get_peer_index() if has_peer_index_sources else None
                    prev_sid = str(prev[8] or "") if prev is not None else ""
                    same_session = not is_full_reindex or (
                        bool(prev_sid) and prev_sid == (updated_meta.get("session_id") or "")
                    )
                    updated_meta, effective_is_peer = _apply_peer_attribution(
                        updated_meta,
                        file_path=file_path,
                        prev_project_key=prev_pk if not is_full_reindex else "",
                        prev_project_name=prev_pn if not is_full_reindex else "",
                        prev_session_cwd=prev_cwd if not is_full_reindex else "",
                        prev_is_peer=prev_is_peer if same_session else False,
                        prev_parent_session_id=prev_parent_sid if same_session else "",
                        sandbox_attr=sandbox_attr,
                        peer_index=peer_idx,
                    )
                    if effective_is_peer:
                        deltas = _rekey_peer_deltas(deltas)
                    promote_to_peer = not is_full_reindex and not prev_is_peer and effective_is_peer

                    # Store new_offset when stopped early by the sandbox byte budget (including when the
                    # budget cut off mid-record) so the next sync resumes incrementally even on idle files;
                    # otherwise store live_st.st_size so idle files with a crashed partial trailing line
                    # incur 0 I/O on subsequent passes.
                    hit_budget = bool(budget_hit_flag) and new_offset < live_st.st_size
                    stored_size = new_offset if hit_budget else live_st.st_size
                    pending_updates.append((
                        is_full_reindex,
                        start_offset,
                        file_path,
                        live_st.st_ino,
                        live_st.st_mtime_ns,
                        stored_size,
                        new_offset,
                        new_prefix_hash,
                        updated_meta,
                        deltas,
                        source_kind,
                        effective_is_peer,
                        promote_to_peer,
                    ))

                files_actually_updated = 0
                if pending_updates or deleted_paths:
                    conn.execute("BEGIN IMMEDIATE")
                    try:
                        if deleted_paths:
                            conn.executemany(
                                "DELETE FROM indexed_files WHERE path = ?",
                                [(p,) for p in deleted_paths],
                            )

                        for (
                            is_full_reindex,
                            expected_start_offset,
                            file_path,
                            inode,
                            mtime_ns,
                            stored_size,
                            byte_offset,
                            prefix_hash,
                            meta,
                            deltas,
                            source_kind,
                            is_peer_flag,
                            promote_to_peer,
                        ) in pending_updates:
                            conn.execute("SAVEPOINT sp_file")
                            try:
                                if not is_full_reindex:
                                    # Re-verify live DB offset inside BEGIN IMMEDIATE as defense-in-depth
                                    # against any external writer racing our incremental delta.
                                    live_row = conn.execute(
                                        "SELECT inode, byte_offset FROM indexed_files WHERE path = ?",
                                        (file_path,),
                                    ).fetchone()
                                    if (
                                        live_row is None
                                        or int(live_row[0]) != inode
                                        or int(live_row[1]) != expected_start_offset
                                    ):
                                        log.warning("stale_delta_skipped path=%s", file_path)
                                        conn.execute("RELEASE SAVEPOINT sp_file")
                                        continue
                                else:
                                    conn.execute("DELETE FROM usage_buckets WHERE file_path = ?", (file_path,))

                                conn.execute(
                                    """
                                    INSERT INTO indexed_files (
                                        path, inode, mtime_ns, size, byte_offset, prefix_hash,
                                        project_key, project_name, session_id, session_cwd,
                                        session_name, first_ts, last_ts, source_kind, is_peer,
                                        parent_session_id
                                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                    ON CONFLICT(path) DO UPDATE SET
                                        inode = excluded.inode,
                                        mtime_ns = excluded.mtime_ns,
                                        size = excluded.size,
                                        byte_offset = excluded.byte_offset,
                                        prefix_hash = excluded.prefix_hash,
                                        project_key = excluded.project_key,
                                        project_name = excluded.project_name,
                                        session_id = excluded.session_id,
                                        session_cwd = excluded.session_cwd,
                                        session_name = excluded.session_name,
                                        first_ts = excluded.first_ts,
                                        last_ts = excluded.last_ts,
                                        source_kind = excluded.source_kind,
                                        is_peer = excluded.is_peer,
                                        parent_session_id = excluded.parent_session_id
                                    """,
                                    (
                                        file_path,
                                        inode,
                                        mtime_ns,
                                        stored_size,
                                        byte_offset,
                                        prefix_hash,
                                        meta["project_key"],
                                        meta["project_name"],
                                        meta["session_id"],
                                        meta["session_cwd"],
                                        meta["session_name"],
                                        meta["first_ts"],
                                        meta["last_ts"],
                                        source_kind,
                                        1 if is_peer_flag else 0,
                                        str(meta.get("parent_session_id") or ""),
                                    ),
                                )

                                if promote_to_peer:
                                    conn.execute(
                                        f"""
                                        INSERT INTO usage_buckets (
                                            file_path, day, provider, model, kind, turns,
                                            input_tokens, output_tokens, cache_read_tokens,
                                            cache_write_tokens, reasoning_tokens, total_tokens, cost_usd
                                        )
                                        SELECT
                                            file_path, day, provider, model, 'peer', turns,
                                            input_tokens, output_tokens, cache_read_tokens,
                                            cache_write_tokens, reasoning_tokens, total_tokens, cost_usd
                                        FROM usage_buckets
                                        WHERE file_path = ? AND kind = 'assistant'
                                        ON CONFLICT(file_path, day, provider, model, kind) DO UPDATE SET
                                            turns = MIN({_MAX_BUCKET_INT}, turns + excluded.turns),
                                            input_tokens = MIN(
                                                {_MAX_BUCKET_INT}, input_tokens + excluded.input_tokens
                                            ),
                                            output_tokens = MIN(
                                                {_MAX_BUCKET_INT}, output_tokens + excluded.output_tokens
                                            ),
                                            cache_read_tokens = MIN(
                                                {_MAX_BUCKET_INT}, cache_read_tokens + excluded.cache_read_tokens
                                            ),
                                            cache_write_tokens = MIN(
                                                {_MAX_BUCKET_INT}, cache_write_tokens + excluded.cache_write_tokens
                                            ),
                                            reasoning_tokens = MIN(
                                                {_MAX_BUCKET_INT}, reasoning_tokens + excluded.reasoning_tokens
                                            ),
                                            total_tokens = MIN(
                                                {_MAX_BUCKET_INT}, total_tokens + excluded.total_tokens
                                            ),
                                            cost_usd = MIN({_MAX_SAFE_COST_USD}, cost_usd + excluded.cost_usd)
                                        """,
                                        (file_path,),
                                    )
                                    conn.execute(
                                        "DELETE FROM usage_buckets WHERE file_path = ? AND kind = 'assistant'",
                                        (file_path,),
                                    )

                                if deltas:
                                    conn.executemany(
                                        f"""
                                        INSERT INTO usage_buckets (
                                            file_path, day, provider, model, kind, turns,
                                            input_tokens, output_tokens, cache_read_tokens,
                                            cache_write_tokens, reasoning_tokens, total_tokens, cost_usd
                                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                        ON CONFLICT(file_path, day, provider, model, kind) DO UPDATE SET
                                            turns = MIN({_MAX_BUCKET_INT}, turns + excluded.turns),
                                            input_tokens = MIN(
                                                {_MAX_BUCKET_INT}, input_tokens + excluded.input_tokens
                                            ),
                                            output_tokens = MIN(
                                                {_MAX_BUCKET_INT}, output_tokens + excluded.output_tokens
                                            ),
                                            cache_read_tokens = MIN(
                                                {_MAX_BUCKET_INT}, cache_read_tokens + excluded.cache_read_tokens
                                            ),
                                            cache_write_tokens = MIN(
                                                {_MAX_BUCKET_INT}, cache_write_tokens + excluded.cache_write_tokens
                                            ),
                                            reasoning_tokens = MIN(
                                                {_MAX_BUCKET_INT}, reasoning_tokens + excluded.reasoning_tokens
                                            ),
                                            total_tokens = MIN(
                                                {_MAX_BUCKET_INT}, total_tokens + excluded.total_tokens
                                            ),
                                            cost_usd = MIN({_MAX_SAFE_COST_USD}, cost_usd + excluded.cost_usd)
                                        """,
                                        [
                                            (
                                                file_path,
                                                day,
                                                provider,
                                                model,
                                                kind,
                                                vals[0],
                                                vals[1],
                                                vals[2],
                                                vals[3],
                                                vals[4],
                                                vals[5],
                                                vals[6],
                                                vals[7],
                                            )
                                            for (day, provider, model, kind), vals in deltas.items()
                                        ],
                                    )
                                conn.execute("RELEASE SAVEPOINT sp_file")
                                files_actually_updated += 1
                            except (sqlite3.Error, OverflowError, ValueError) as exc:
                                conn.execute("ROLLBACK TO SAVEPOINT sp_file")
                                conn.execute("RELEASE SAVEPOINT sp_file")
                                log.warning("write_session_usage_failed path=%s error=%s", file_path, exc)
                        conn.execute("COMMIT")
                    except Exception:
                        conn.execute("ROLLBACK")
                        raise
                    _chmod_db_files(resolved_db)

                files_indexed_row = conn.execute("SELECT COUNT(*) FROM indexed_files").fetchone()
                files_indexed = int(files_indexed_row[0]) if files_indexed_row else 0
            finally:
                conn.close()

        sync_ms = round((time.perf_counter() - started) * 1000.0, 2)
        stats = {
            "files_indexed": files_indexed,
            "files_updated": files_actually_updated,
            "files_pruned": len(deleted_paths),
            "sync_ms": sync_ms,
        }
        _LAST_SYNC_STATS[cache_key] = (time.monotonic(), dict(stats))
        log.debug(
            "usage_sync_complete files_indexed=%d files_updated=%d files_pruned=%d sandbox_files=%d sync_ms=%.2f",
            files_indexed,
            files_actually_updated,
            len(deleted_paths),
            len(discovered_sandbox),
            sync_ms,
        )
        return stats


def _cache_hit_pct(input_tokens: int, cache_read_tokens: int, cache_write_tokens: int) -> float:
    denom = input_tokens + cache_read_tokens + cache_write_tokens
    if denom <= 0:
        return 0.0
    return round((100.0 * cache_read_tokens) / denom, 1)


def _share_pct(cost_usd: float, total_cost_usd: float, tokens: int, total_tokens: int) -> float:
    if total_cost_usd > 0:
        return round((100.0 * cost_usd) / total_cost_usd, 1)
    if total_tokens > 0:
        return round((100.0 * tokens) / total_tokens, 1)
    return 0.0


def _validate_iso_day(raw: str | None, param_name: str) -> str | None:
    """Validate an optional ``YYYY-MM-DD`` calendar date string (fail-closed)."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError(f"invalid {param_name} date: {raw!r}; expected YYYY-MM-DD")
    cleaned = raw.strip()
    if not cleaned:
        return None
    if not _ISO_DAY_RE.match(cleaned):
        raise ValueError(f"invalid {param_name} date: {raw!r}; expected YYYY-MM-DD")
    try:
        date.fromisoformat(cleaned)
    except ValueError as exc:
        raise ValueError(f"invalid {param_name} date: {raw!r}; expected a valid calendar date YYYY-MM-DD") from exc
    return cleaned


def _validate_date_range(
    from_day: str | None,
    to_day: str | None,
) -> tuple[str | None, str | None]:
    """Validate optional ``from_day`` and ``to_day`` bounds and enforce ``from <= to``."""
    norm_from = _validate_iso_day(from_day, "from")
    norm_to = _validate_iso_day(to_day, "to")
    if norm_from is not None and norm_to is not None and norm_from > norm_to:
        raise ValueError(f"invalid date range: from ({norm_from}) must be <= to ({norm_to})")
    return norm_from, norm_to


def _period_cutoff_day(period: str, *, today: date | None = None) -> str | None:
    if period not in VALID_PERIODS:
        raise ValueError(f"invalid period: {period!r}; expected one of all, today, 7d, 30d")
    if period == "all":
        return None
    ref_day = today if today is not None else _local_today()
    if period == "today":
        return ref_day.isoformat()
    if period == "7d":
        return (ref_day - timedelta(days=6)).isoformat()
    return (ref_day - timedelta(days=29)).isoformat()


def _finalize_models(
    model_map: dict[tuple[str, str], dict[str, Any]],
    total_cost_usd: float,
    total_tokens: int,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for (provider, model), acc in model_map.items():
        cost_usd = round(float(acc["cost_usd"]), 6)
        inp = int(acc["input_tokens"])
        out = int(acc["output_tokens"])
        cr = int(acc["cache_read_tokens"])
        cw = int(acc["cache_write_tokens"])
        reas = int(acc["reasoning_tokens"])
        tot = int(acc["total_tokens"])
        rows.append({
            "provider": provider,
            "model": model,
            "turns": int(acc["turns"]),
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "reasoning_tokens": reas,
            "total_tokens": tot,
            "cache_hit_pct": _cache_hit_pct(inp, cr, cw),
            "cost_usd": cost_usd,
            "share_pct": _share_pct(cost_usd, total_cost_usd, tot, total_tokens),
        })
    rows.sort(key=lambda r: (-r["cost_usd"], -r["total_tokens"], r["provider"], r["model"]))
    return rows


def _add_model_acc(
    model_map: dict[tuple[str, str], dict[str, Any]],
    provider: str,
    model: str,
    turns: int,
    inp: int,
    out: int,
    cr: int,
    cw: int,
    reas: int,
    tot: int,
    cost: float,
) -> None:
    key = (provider, model)
    acc = model_map.get(key)
    if acc is None:
        model_map[key] = {
            "turns": turns,
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "reasoning_tokens": reas,
            "total_tokens": tot,
            "cost_usd": cost,
        }
    else:
        acc["turns"] += turns
        acc["input_tokens"] += inp
        acc["output_tokens"] += out
        acc["cache_read_tokens"] += cr
        acc["cache_write_tokens"] += cw
        acc["reasoning_tokens"] += reas
        acc["total_tokens"] += tot
        acc["cost_usd"] += cost


def _add_kind_acc(
    kind_map: dict[str, dict[str, Any]],
    kind: str,
    turns: int,
    inp: int,
    out: int,
    cr: int,
    cw: int,
    reas: int,
    tot: int,
    cost: float,
) -> None:
    acc = kind_map.get(kind)
    if acc is None:
        kind_map[kind] = {
            "turns": turns,
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "reasoning_tokens": reas,
            "total_tokens": tot,
            "cost_usd": cost,
        }
    else:
        acc["turns"] += turns
        acc["input_tokens"] += inp
        acc["output_tokens"] += out
        acc["cache_read_tokens"] += cr
        acc["cache_write_tokens"] += cw
        acc["reasoning_tokens"] += reas
        acc["total_tokens"] += tot
        acc["cost_usd"] += cost


def _finalize_kinds(
    kind_map: dict[str, dict[str, Any]],
    total_cost_usd: float,
    total_tokens: int,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for kind, acc in kind_map.items():
        inp = int(acc["input_tokens"])
        out = int(acc["output_tokens"])
        cr = int(acc["cache_read_tokens"])
        cw = int(acc["cache_write_tokens"])
        reas = int(acc["reasoning_tokens"])
        tot = int(acc["total_tokens"])
        cost_usd = round(float(acc["cost_usd"]), 6)
        rows.append({
            "kind": kind,
            "turns": int(acc["turns"]),
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "reasoning_tokens": reas,
            "total_tokens": tot,
            "cache_hit_pct": _cache_hit_pct(inp, cr, cw),
            "cost_usd": cost_usd,
            "share_pct": _share_pct(cost_usd, total_cost_usd, tot, total_tokens),
        })
    rows.sort(key=lambda r: (-r["cost_usd"], -r["total_tokens"], r["kind"]))
    return rows


def _session_key_for_file(session_id: str, file_path: str) -> str:
    return f"{session_id}#{hashlib.sha256(file_path.encode('utf-8')).hexdigest()[:8]}"


def _query_active_days(
    conn: sqlite3.Connection,
    *,
    project_key: str | None = None,
    session_selector: str | None = None,
) -> list[str]:
    """Return sorted ``YYYY-MM-DD`` active days without full-table joins.

    - Unscoped: loose index scan over covering ``idx_usage_buckets_day`` (``O(D * log N)``).
    - Scoped to project/session: index lookup on ``idx_indexed_files_project_key`` followed
      by PK-prefix lookup ``usage_buckets(file_path, day)``.
    """
    norm_project = (project_key or "").strip()
    norm_session = (session_selector or "").strip() if norm_project else ""

    if not norm_project:
        # Loose index scan: 1 B-tree seek per distinct day on covering idx_usage_buckets_day.
        rows = conn.execute(
            """
            WITH RECURSIVE active_days_cte(d) AS (
                SELECT MIN(day) FROM usage_buckets WHERE day > ''
                UNION ALL
                SELECT (SELECT MIN(day) FROM usage_buckets WHERE day > active_days_cte.d)
                FROM active_days_cte
                WHERE d IS NOT NULL
            )
            SELECT d FROM active_days_cte WHERE d IS NOT NULL
            """
        ).fetchall()
        return [str(r[0]) for r in rows if r and isinstance(r[0], str) and _ISO_DAY_RE.match(r[0])]

    file_rows = conn.execute(
        "SELECT path, session_id FROM indexed_files WHERE project_key = ?",
        (norm_project,),
    ).fetchall()
    if norm_session:
        if "#" in norm_session:
            file_paths = [
                str(fp) for fp, sid in file_rows if _session_key_for_file(str(sid or ""), str(fp)) == norm_session
            ]
        else:
            file_paths = [str(fp) for fp, sid in file_rows if str(sid or "") == norm_session]
    else:
        file_paths = [str(fp) for fp, _sid in file_rows]

    if not file_paths:
        return []

    day_set: set[str] = set()
    chunk_size = 500
    for start in range(0, len(file_paths), chunk_size):
        chunk = file_paths[start : start + chunk_size]
        placeholders = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"SELECT DISTINCT day FROM usage_buckets WHERE file_path IN ({placeholders}) AND day > ''",
            tuple(chunk),
        ).fetchall()
        for r in rows:
            if r and isinstance(r[0], str) and _ISO_DAY_RE.match(r[0]):
                day_set.add(r[0])
    return sorted(day_set)


def query_usage(
    *,
    period: str = "all",
    from_day: str | None = None,
    to_day: str | None = None,
    active_days_project: str | None = None,
    active_days_session: str | None = None,
    db_path: Path | str | None = None,
    db_stats: dict[str, Any] | None = None,
    today: date | None = None,
) -> dict[str, Any]:
    """Query aggregated usage totals, models, projects, and sessions from SQLite."""
    normalized_period = (period or "all").strip().lower()
    cutoff_day = _period_cutoff_day(normalized_period, today=today)
    norm_from, norm_to = _validate_date_range(from_day, to_day)
    has_custom_range = norm_from is not None or norm_to is not None
    effective_period = "custom" if has_custom_range else normalized_period
    date_range_out: dict[str, str | None] = {"from": norm_from, "to": norm_to}
    resolved_db = Path(db_path).expanduser().resolve() if db_path is not None else default_db_path().resolve()

    stats_out = {
        "files_indexed": int((db_stats or {}).get("files_indexed", 0)),
        "files_updated": int((db_stats or {}).get("files_updated", 0)),
        "sync_ms": float((db_stats or {}).get("sync_ms", 0.0)),
    }

    if not resolved_db.is_file():
        return {
            "period": effective_period,
            "date_range": date_range_out,
            "active_days": [],
            "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
            "db_stats": stats_out,
            "totals": {
                "cost_usd": 0.0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_read_tokens": 0,
                "cache_write_tokens": 0,
                "reasoning_tokens": 0,
                "total_tokens": 0,
                "cache_hit_pct": 0.0,
                "turns": 0,
                "sessions": 0,
                "projects": 0,
            },
            "models": [],
            "kinds": [],
            "projects": [],
        }

    conn = _connect(resolved_db, readonly=True)
    try:
        if db_stats is None:
            row = conn.execute("SELECT COUNT(*) FROM indexed_files").fetchone()
            stats_out["files_indexed"] = int(row[0]) if row else 0

        bucket_cols = {r[1] for r in conn.execute("PRAGMA table_info(usage_buckets)").fetchall()}
        has_kind_col = "kind" in bucket_cols
        kind_select = "b.kind" if has_kind_col else "'assistant'"
        group_by = "f.path, b.provider, b.model, b.kind" if has_kind_col else "f.path, b.provider, b.model"

        file_cols = {r[1] for r in conn.execute("PRAGMA table_info(indexed_files)").fetchall()}
        is_peer_select = "f.is_peer" if "is_peer" in file_cols else "0"
        parent_sid_select = "f.parent_session_id" if "parent_session_id" in file_cols else "''"

        active_days = _query_active_days(
            conn,
            project_key=active_days_project,
            session_selector=active_days_session,
        )

        where_clauses: list[str] = []
        params: list[Any] = []
        if has_custom_range:
            if norm_from is not None:
                where_clauses.append("b.day >= ?")
                params.append(norm_from)
            if norm_to is not None:
                where_clauses.append("b.day <= ?")
                params.append(norm_to)
        elif cutoff_day is not None:
            where_clauses.append("b.day >= ?")
            params.append(cutoff_day)

        where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""
        rows = conn.execute(
            f"""
            SELECT
                f.path, f.project_key, f.project_name,
                f.session_id, f.session_cwd, f.session_name,
                f.first_ts, f.last_ts, {is_peer_select}, {parent_sid_select},
                b.provider, b.model, {kind_select},
                TOTAL(b.turns), TOTAL(b.input_tokens), TOTAL(b.output_tokens),
                TOTAL(b.cache_read_tokens), TOTAL(b.cache_write_tokens),
                TOTAL(b.reasoning_tokens), TOTAL(b.total_tokens), TOTAL(b.cost_usd)
            FROM usage_buckets b
            JOIN indexed_files f ON f.path = b.file_path
            {where_sql}
            GROUP BY {group_by}
            """,
            tuple(params),
        ).fetchall()
        log.debug(
            "usage_query_complete period=%s from=%s to=%s rows=%d active_days=%d",
            effective_period,
            norm_from,
            norm_to,
            len(rows),
            len(active_days),
        )
    finally:
        conn.close()

    total_turns = 0
    total_inp = 0
    total_out = 0
    total_cr = 0
    total_cw = 0
    total_reas = 0
    total_tok = 0
    total_cost = 0.0
    global_models: dict[tuple[str, str], dict[str, Any]] = {}
    global_kinds: dict[str, dict[str, Any]] = {}
    projects_acc: dict[str, dict[str, Any]] = {}

    for row in rows:
        (
            file_path,
            project_key,
            project_name,
            session_id,
            session_cwd,
            session_name,
            first_ts,
            last_ts,
            is_peer_raw,
            parent_session_id,
            provider,
            model,
            kind,
            turns,
            inp,
            out,
            cr,
            cw,
            reas,
            tot,
            cost,
        ) = row
        kind_s = str(kind or "assistant").strip() or "assistant"
        turns_i = int(turns or 0)
        inp_i = int(inp or 0)
        out_i = int(out or 0)
        cr_i = int(cr or 0)
        cw_i = int(cw or 0)
        reas_i = int(reas or 0)
        tot_i = int(tot or 0)
        cost_f = _safe_float(cost)

        total_turns += turns_i
        total_inp += inp_i
        total_out += out_i
        total_cr += cr_i
        total_cw += cw_i
        total_reas += reas_i
        total_tok += tot_i
        total_cost += cost_f

        _add_model_acc(global_models, provider, model, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)
        _add_kind_acc(global_kinds, kind_s, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)

        proj = projects_acc.get(project_key)
        if proj is None:
            proj = {
                "project_key": project_key,
                "project_name": project_name,
                "turns": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_read_tokens": 0,
                "cache_write_tokens": 0,
                "reasoning_tokens": 0,
                "total_tokens": 0,
                "cost_usd": 0.0,
                "last_ts": "",
                "models": {},
                "kinds": {},
                "sessions": {},
            }
            projects_acc[project_key] = proj

        proj["turns"] += turns_i
        proj["input_tokens"] += inp_i
        proj["output_tokens"] += out_i
        proj["cache_read_tokens"] += cr_i
        proj["cache_write_tokens"] += cw_i
        proj["reasoning_tokens"] += reas_i
        proj["total_tokens"] += tot_i
        proj["cost_usd"] += cost_f
        if last_ts and (not proj["last_ts"] or last_ts > proj["last_ts"]):
            proj["last_ts"] = last_ts
        _add_model_acc(proj["models"], provider, model, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)
        _add_kind_acc(proj["kinds"], kind_s, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)

        sess = proj["sessions"].get(file_path)
        if sess is None:
            sess = {
                "session_id": session_id,
                "session_name": session_name,
                "session_cwd": session_cwd,
                "first_ts": first_ts,
                "last_ts": last_ts,
                "is_peer": bool(int(is_peer_raw or 0)),
                "parent_session_id": str(parent_session_id or ""),
                "turns": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_read_tokens": 0,
                "cache_write_tokens": 0,
                "reasoning_tokens": 0,
                "total_tokens": 0,
                "cost_usd": 0.0,
                "models": {},
                "kinds": {},
            }
            proj["sessions"][file_path] = sess

        sess["turns"] += turns_i
        sess["input_tokens"] += inp_i
        sess["output_tokens"] += out_i
        sess["cache_read_tokens"] += cr_i
        sess["cache_write_tokens"] += cw_i
        sess["reasoning_tokens"] += reas_i
        sess["total_tokens"] += tot_i
        sess["cost_usd"] += cost_f
        _add_model_acc(sess["models"], provider, model, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)
        _add_kind_acc(sess["kinds"], kind_s, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)

    total_cost_rounded = round(total_cost, 6)
    projects_out: list[dict[str, Any]] = []
    total_sessions_count = 0

    for proj in projects_acc.values():
        sessions_list: list[dict[str, Any]] = []
        for fpath, sess in proj["sessions"].items():
            sid = str(sess["session_id"])
            # Period-invariant per-file key so switching periods never maps one copy to another.
            s_key = _session_key_for_file(sid, fpath)
            s_cost = round(float(sess["cost_usd"]), 6)
            s_models = _finalize_models(sess["models"], s_cost, int(sess["total_tokens"]))
            s_kinds = _finalize_kinds(sess["kinds"], s_cost, int(sess["total_tokens"]))
            sessions_list.append({
                "session_key": s_key,
                "session_id": sid,
                "session_name": sess["session_name"],
                "session_cwd": sess["session_cwd"],
                "first_ts": sess["first_ts"],
                "last_ts": sess["last_ts"],
                "is_peer": bool(sess["is_peer"]),
                "parent_session_id": str(sess["parent_session_id"] or ""),
                "turns": int(sess["turns"]),
                "cost_usd": s_cost,
                "total_tokens": int(sess["total_tokens"]),
                "input_tokens": int(sess["input_tokens"]),
                "output_tokens": int(sess["output_tokens"]),
                "cache_read_tokens": int(sess["cache_read_tokens"]),
                "cache_write_tokens": int(sess["cache_write_tokens"]),
                "reasoning_tokens": int(sess["reasoning_tokens"]),
                "cache_hit_pct": _cache_hit_pct(
                    int(sess["input_tokens"]), int(sess["cache_read_tokens"]), int(sess["cache_write_tokens"])
                ),
                "models": s_models,
                "kinds": s_kinds,
            })
        sessions_list.sort(key=lambda s: (s["cost_usd"], s["total_tokens"], s["last_ts"]), reverse=True)
        total_sessions_count += len(sessions_list)

        p_cost = round(float(proj["cost_usd"]), 6)
        p_models = _finalize_models(proj["models"], p_cost, int(proj["total_tokens"]))
        p_kinds = _finalize_kinds(proj["kinds"], p_cost, int(proj["total_tokens"]))
        projects_out.append({
            "project_key": proj["project_key"],
            "project_name": proj["project_name"],
            "cost_usd": p_cost,
            "total_tokens": int(proj["total_tokens"]),
            "input_tokens": int(proj["input_tokens"]),
            "output_tokens": int(proj["output_tokens"]),
            "cache_read_tokens": int(proj["cache_read_tokens"]),
            "cache_write_tokens": int(proj["cache_write_tokens"]),
            "reasoning_tokens": int(proj["reasoning_tokens"]),
            "cache_hit_pct": _cache_hit_pct(
                int(proj["input_tokens"]), int(proj["cache_read_tokens"]), int(proj["cache_write_tokens"])
            ),
            "turns": int(proj["turns"]),
            "sessions_count": len(sessions_list),
            "last_ts": proj["last_ts"],
            "models": p_models,
            "kinds": p_kinds,
            "sessions": sessions_list,
        })

    projects_out.sort(key=lambda p: (-p["cost_usd"], -p["total_tokens"], p["project_name"]))

    return {
        "period": effective_period,
        "date_range": date_range_out,
        "active_days": active_days,
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "db_stats": stats_out,
        "totals": {
            "cost_usd": total_cost_rounded,
            "input_tokens": total_inp,
            "output_tokens": total_out,
            "cache_read_tokens": total_cr,
            "cache_write_tokens": total_cw,
            "reasoning_tokens": total_reas,
            "total_tokens": total_tok,
            "cache_hit_pct": _cache_hit_pct(total_inp, total_cr, total_cw),
            "turns": total_turns,
            "sessions": total_sessions_count,
            "projects": len(projects_out),
        },
        "models": _finalize_models(global_models, total_cost_rounded, total_tok),
        "kinds": _finalize_kinds(global_kinds, total_cost_rounded, total_tok),
        "projects": projects_out,
    }


def sync_and_query_usage(
    *,
    period: str = "all",
    from_day: str | None = None,
    to_day: str | None = None,
    active_days_project: str | None = None,
    active_days_session: str | None = None,
    db_path: Path | str | None = None,
    sessions_dir: Path | str | None = None,
    sandboxes_dir: Path | str | None = None,
    coms_peers_dir: Path | str | None = None,
    force: bool = False,
    debounce_seconds: float = DEFAULT_SYNC_DEBOUNCE_SECONDS,
    today: date | None = None,
) -> dict[str, Any]:
    """Validate period/date bounds, run incremental delta sync, and return aggregated usage JSON."""
    normalized_period = (period or "all").strip().lower()
    if normalized_period not in VALID_PERIODS:
        raise ValueError(f"invalid period: {period!r}; expected one of all, today, 7d, 30d")
    norm_from, norm_to = _validate_date_range(from_day, to_day)
    stats = sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=coms_peers_dir,
        force=force,
        debounce_seconds=debounce_seconds,
    )
    return query_usage(
        period=normalized_period,
        from_day=norm_from,
        to_day=norm_to,
        active_days_project=active_days_project,
        active_days_session=active_days_session,
        db_path=db_path,
        db_stats=stats,
        today=today,
    )
