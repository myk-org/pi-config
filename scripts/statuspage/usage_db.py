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
import json
import logging
import os
import re
import sqlite3
import stat
import threading
import time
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

VALID_PERIODS = frozenset({"all", "today", "7d", "30d"})
DEFAULT_SYNC_DEBOUNCE_SECONDS = 0.5
_BUSY_TIMEOUT_MS = 5000
_HEAD_SAMPLE_BYTES = 512
_TAIL_SAMPLE_BYTES = 256
_SANDBOX_META_MAX_BYTES = 64 * 1024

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
    ``scripts/podman-peer-image.mjs``) and ``PI_PEER_SANDBOX_DIR``, defaulting
    to ``~/.pi/sandboxes``.
    """
    override = os.environ.get("PI_COMS_SANDBOX_DIR", "").strip() or os.environ.get("PI_PEER_SANDBOX_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".pi" / "sandboxes"


def default_coms_peers_dir() -> Path:
    """Resolve the default COMS peer supervision records dir (honoring ``PI_COMS_DIR``)."""
    coms_dir = os.environ.get("PI_COMS_DIR", "").strip()
    if coms_dir:
        return Path(coms_dir).expanduser() / "peers"
    return Path.home() / ".pi" / "coms" / "peers"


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
            last_ts TEXT NOT NULL DEFAULT ''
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


def _compute_prefix_hash(file_path: str, byte_offset: int) -> str:
    """Hash head + tail boundary bytes up to ``byte_offset`` to detect in-place rewrites."""
    if byte_offset <= 0:
        return ""
    h = hashlib.sha256()
    with open(file_path, "rb") as fh:
        head_len = min(byte_offset, _HEAD_SAMPLE_BYTES)
        h.update(fh.read(head_len))
        if byte_offset > _HEAD_SAMPLE_BYTES:
            tail_start = max(_HEAD_SAMPLE_BYTES, byte_offset - _TAIL_SAMPLE_BYTES)
            fh.seek(tail_start)
            h.update(b"\x00")
            h.update(fh.read(byte_offset - tail_start))
    return h.hexdigest()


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
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return 0
    return parsed if parsed > 0 else 0


def _safe_float(value: Any) -> float:
    if isinstance(value, bool) or value is None:
        return 0.0
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return 0.0
    if parsed != parsed or parsed < 0.0:  # NaN or negative guard
        return 0.0
    return parsed


def _extract_cost_usd(usage: dict[str, Any]) -> float:
    """Read exact recorded cost from Pi's ``usage.cost`` without fabricating prices."""
    cost_obj = usage.get("cost")
    if isinstance(cost_obj, dict):
        if "total" in cost_obj and cost_obj["total"] is not None:
            return _safe_float(cost_obj["total"])
        return (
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
        secs = raw / 1000.0 if raw > 1e11 else float(raw)
        try:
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
) -> tuple[list[tuple[str, str, os.stat_result]], list[str], bool]:
    """Scan ``sessions_dir`` via ``os.scandir``.

    Returns ``(discovered_files, failed_subdirs, root_scan_failed)`` so transient
    I/O errors never cause previously indexed rows to be pruned.
    """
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


def _path_is_inside_sandbox(
    candidate: str,
    sandbox_dir: Path,
    sandboxes_dir: Path | None = None,
) -> bool:
    raw = (candidate or "").strip()
    if not raw:
        return False
    roots: set[str] = {str(sandbox_dir)}
    if sandboxes_dir is not None:
        roots.add(str(sandboxes_dir))
    for base in (sandbox_dir, sandboxes_dir):
        if base is None:
            continue
        try:
            roots.add(str(base.resolve()))
        except OSError:
            pass
    candidates = {raw}
    try:
        candidates.add(str(Path(raw).expanduser().resolve()))
    except OSError:
        pass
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


def _load_coms_peer_records(peers_dir: Path | None) -> list[dict[str, Any]]:
    """Load supervision JSON records from ``~/.pi/coms/peers/*.json`` safely."""
    if peers_dir is None or not peers_dir.is_dir():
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
                    records.append(parsed)
    except OSError as exc:
        log.debug("scandir_coms_peers_failed path=%s error=%s", peers_dir, exc)
    return records


def _match_coms_peer_record(
    sandbox_dir: Path,
    peers_records: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """Match a ``~/.pi/coms/peers/*.json`` record to ``sandbox_dir`` by container name or workspace path."""
    sandbox_name = sandbox_dir.name
    matches: list[dict[str, Any]] = []
    for rec in peers_records:
        container = str(rec.get("container") or "").strip()
        rec_cwd = str(rec.get("cwd") or "").strip()
        if container == sandbox_name or (rec_cwd and _path_is_inside_sandbox(rec_cwd, sandbox_dir)):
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


def _project_from_coms_slug(
    project: str,
    known_slug_to_project: dict[str, tuple[str, str]] | None = None,
) -> tuple[str, str]:
    """Decode a COMS project slug (e.g. ``home__alice__git__repo``) via ``normalize_project``."""
    raw = (project or "").strip()
    if not raw:
        return "unknown", "unknown"
    if known_slug_to_project:
        # Match exact project slug or worktree-suffixed slug against known real host project keys first.
        base_slug = raw.split("__.worktrees__", 1)[0]
        matched = known_slug_to_project.get(raw) or known_slug_to_project.get(base_slug)
        if matched is not None:
            return matched
    if raw.startswith(("/", "\\")):
        return normalize_project(raw)
    if "__" in raw:
        return normalize_project("/" + raw.replace("__", "/"))
    return normalize_project(raw)


def _resolve_sandbox_attribution(
    sandbox_dir: Path,
    peers_records_loader: Any,
    *,
    sandboxes_dir: Path | None = None,
    known_slug_to_project: dict[str, tuple[str, str]] | None = None,
) -> dict[str, str]:
    """Resolve host ``(project_key, project_name, session_cwd, default_session_name)`` for a Podman sandbox."""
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
    source_cwd = ""
    for src in (meta, source_meta):
        candidate = _pick_str(src, key="sourceCwd")
        if candidate and not _path_is_inside_sandbox(candidate, sandbox_dir, sandboxes_dir):
            source_cwd = candidate
            break

    if not source_cwd or not cname:
        matched_peer = _match_coms_peer_record(sandbox_dir, peers_records_loader())
        if matched_peer is not None:
            if not cname:
                cname = _pick_str(matched_peer, key="cname")
            if not project:
                project = _pick_str(matched_peer, key="project")
            if not source_cwd:
                for key in ("sourceCwd", "cwd"):
                    candidate = _pick_str(matched_peer, key=key)
                    if candidate and not _path_is_inside_sandbox(candidate, sandbox_dir, sandboxes_dir):
                        source_cwd = candidate
                        break

    if source_cwd:
        project_key, project_name = normalize_project(source_cwd)
        resolved_cwd = source_cwd
    elif project:
        project_key, project_name = _project_from_coms_slug(project, known_slug_to_project)
        resolved_cwd = project_key if project_key.startswith("/") else ""
    else:
        project_key = f"sandbox:{sandbox_dir.name}"
        project_name = sandbox_dir.name
        resolved_cwd = ""

    return {
        "project_key": project_key,
        "project_name": project_name,
        "session_cwd": resolved_cwd,
        "default_session_name": f"peer:{cname}" if cname else "",
    }


def _discover_sandbox_session_files(
    sandboxes_dir: Path,
    coms_peers_dir: Path | None,
    *,
    known_slug_to_project: dict[str, tuple[str, str]] | None = None,
) -> list[tuple[str, str, os.stat_result, dict[str, str]]]:
    """Scan ``<sandboxes_dir>/*/agent-dir/sessions/*/*.jsonl`` with resolved host attribution."""
    if not sandboxes_dir.exists() or not sandboxes_dir.is_dir():
        return []

    peers_records_cache: list[dict[str, Any]] | None = None

    def _get_peers_records() -> list[dict[str, Any]]:
        nonlocal peers_records_cache
        if peers_records_cache is None:
            peers_records_cache = _load_coms_peer_records(coms_peers_dir)
        return peers_records_cache

    discovered: list[tuple[str, str, os.stat_result, dict[str, str]]] = []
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
                sub_files, _sub_failed, sub_root_failed = _discover_session_files(sessions_sub)
                if sub_root_failed or not sub_files:
                    continue
                attr = _resolve_sandbox_attribution(
                    sandbox_dir,
                    _get_peers_records,
                    sandboxes_dir=sandboxes_dir,
                    known_slug_to_project=known_slug_to_project,
                )
                for file_path, parent_name, st in sub_files:
                    discovered.append((file_path, parent_name, st, attr))
    except OSError as exc:
        log.warning("scandir_sandboxes_failed path=%s error=%s", sandboxes_dir, exc)
    return discovered


def _apply_sandbox_attribution(
    meta: dict[str, str],
    sandbox_attr: dict[str, str] | None,
) -> dict[str, str]:
    if sandbox_attr is None:
        return meta
    out = dict(meta)
    out["project_key"] = sandbox_attr["project_key"]
    out["project_name"] = sandbox_attr["project_name"]
    if sandbox_attr["session_cwd"]:
        out["session_cwd"] = sandbox_attr["session_cwd"]
    if not out.get("session_name") and sandbox_attr["default_session_name"]:
        out["session_name"] = sandbox_attr["default_session_name"]
    return out


def _parse_file_delta(
    file_path: str,
    parent_dir_name: str,
    st: os.stat_result,
    start_offset: int,
    meta: dict[str, str],
) -> tuple[int, dict[tuple[str, str, str, str], list[Any]], dict[str, str]]:
    """Read complete ``\\n``-terminated lines from ``start_offset`` and return delta buckets.

    Returns ``(new_offset, deltas, updated_meta)``.
    Each delta value is ``[turns, input, output, cache_read, cache_write, reasoning, total, cost_usd]``.
    """
    deltas: dict[tuple[str, str, str, str], list[Any]] = {}
    updated_meta = dict(meta)
    new_offset = start_offset
    mtime_s = st.st_mtime_ns / 1_000_000_000.0

    with open(file_path, "rb") as fh:
        if start_offset > 0:
            fh.seek(start_offset)
        line_num = 0
        while True:
            raw_line = fh.readline()
            if not raw_line:
                break
            if not raw_line.endswith(b"\n"):
                # Incomplete trailing write — leave unconsumed for the next sync pass.
                break
            new_offset += len(raw_line)
            line_num += 1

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
            except (UnicodeDecodeError, json.JSONDecodeError):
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
            total_tok = raw_total if raw_total > 0 else (input_tok + output_tok + cache_read_tok + cache_write_tok)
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
                bucket[0] += 1
                bucket[1] += input_tok
                bucket[2] += output_tok
                bucket[3] += cache_read_tok
                bucket[4] += cache_write_tok
                bucket[5] += reasoning_tok
                bucket[6] += total_tok
                bucket[7] += cost_usd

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
    resolved_db = Path(db_path).expanduser().resolve() if db_path is not None else default_db_path().resolve()
    resolved_sessions = (
        Path(sessions_dir).expanduser().resolve() if sessions_dir is not None else default_sessions_dir().resolve()
    )
    if sandboxes_dir is not None:
        resolved_sandboxes: Path | None = Path(sandboxes_dir).expanduser().resolve()
    elif sessions_dir is None:
        resolved_sandboxes = default_sandboxes_dir().resolve()
    else:
        resolved_sandboxes = None

    if coms_peers_dir is not None:
        resolved_peers_dir: Path | None = Path(coms_peers_dir).expanduser().resolve()
    elif resolved_sandboxes is not None:
        resolved_peers_dir = default_coms_peers_dir().resolve()
    else:
        resolved_peers_dir = None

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
                           session_name, first_ts, last_ts
                    FROM indexed_files
                    """
                ):
                    existing[row[0]] = row

                known_slug_to_project: dict[str, tuple[str, str]] = {}
                for row in existing.values():
                    pk = str(row[6] or "")
                    pn = str(row[7] or "")
                    if pk.startswith("/") and pn and pn != "workspace":
                        slug = pk.lstrip("/").replace("/", "__")
                        if slug:
                            known_slug_to_project[slug] = (pk, pn)

                discovered_host, failed_subdirs, root_scan_failed = _discover_session_files(resolved_sessions)
                discovered_sandbox = (
                    _discover_sandbox_session_files(
                        resolved_sandboxes,
                        resolved_peers_dir,
                        known_slug_to_project=known_slug_to_project,
                    )
                    if resolved_sandboxes is not None
                    else []
                )
                discovered_map: dict[str, tuple[str, os.stat_result, dict[str, str] | None]] = {
                    p: (parent_name, st, None) for p, parent_name, st in discovered_host
                }
                for p, parent_name, st, attr in discovered_sandbox:
                    discovered_map[p] = (parent_name, st, attr)

                discovered_paths = set(discovered_map.keys())
                resolved_sessions_str = str(resolved_sessions)
                resolved_sandboxes_str = str(resolved_sandboxes) if resolved_sandboxes is not None else ""
                if root_scan_failed:
                    deleted_paths: list[str] = []
                else:
                    # Only prune vanished host session files under resolved_sessions.
                    # Never prune vanished Podman sandbox paths so historical peer usage/cost is retained.
                    deleted_paths = [
                        p
                        for p in existing
                        if p not in discovered_paths
                        and not _is_under_failed_path(p, failed_subdirs)
                        and _is_under_dir(p, resolved_sessions_str)
                        and not (resolved_sandboxes_str and _is_under_dir(p, resolved_sandboxes_str))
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
                    ]
                ] = []

                for file_path, (parent_dir_name, st, sandbox_attr) in discovered_map.items():
                    prev = existing.get(file_path)
                    if (
                        prev is not None
                        and prev[1] == st.st_ino
                        and prev[2] == st.st_mtime_ns
                        and prev[3] == st.st_size
                    ):
                        if sandbox_attr is None:
                            # Unchanged file (including idle files with a partial trailing line): 0 bytes read.
                            continue
                        prev_meta = {
                            "project_key": str(prev[6] or ""),
                            "project_name": str(prev[7] or ""),
                            "session_id": str(prev[8] or ""),
                            "session_cwd": str(prev[9] or ""),
                            "session_name": str(prev[10] or ""),
                            "first_ts": str(prev[11] or ""),
                            "last_ts": str(prev[12] or ""),
                        }
                        refreshed_meta = _apply_sandbox_attribution(prev_meta, sandbox_attr)
                        if refreshed_meta == prev_meta:
                            continue
                        # Sandbox attribution upgraded (e.g. sandbox-meta.json backfilled): update metadata only.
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
                        ))
                        continue

                    can_append = prev is not None and prev[1] == st.st_ino and st.st_size >= int(prev[4])
                    if can_append and prev is not None:
                        prev_offset = int(prev[4])
                        prev_hash = str(prev[5] or "")
                        if prev_offset > 0:
                            try:
                                current_prefix_hash = _compute_prefix_hash(file_path, prev_offset)
                            except OSError as exc:
                                log.warning("read_session_file_failed path=%s error=%s", file_path, exc)
                                continue
                            if not prev_hash or current_prefix_hash != prev_hash:
                                # Same-inode in-place rewrite detected: re-index from offset 0.
                                can_append = False

                    if can_append and prev is not None:
                        is_full_reindex = False
                        start_offset = int(prev[4])
                        base_meta = {
                            "project_key": str(prev[6] or ""),
                            "project_name": str(prev[7] or ""),
                            "session_id": str(prev[8] or ""),
                            "session_cwd": str(prev[9] or ""),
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

                    if not is_full_reindex and st.st_size == start_offset:
                        # Only mtime changed, prefix verified unchanged, no new bytes.
                        pending_updates.append((
                            False,
                            start_offset,
                            file_path,
                            st.st_ino,
                            st.st_mtime_ns,
                            st.st_size,
                            start_offset,
                            str(prev[5] or "") if prev is not None else "",
                            _apply_sandbox_attribution(base_meta, sandbox_attr),
                            {},
                        ))
                        continue

                    try:
                        new_offset, deltas, updated_meta = _parse_file_delta(
                            file_path, parent_dir_name, st, start_offset, base_meta
                        )
                        new_prefix_hash = _compute_prefix_hash(file_path, new_offset)
                    except OSError as exc:
                        log.warning("read_session_file_failed path=%s error=%s", file_path, exc)
                        continue

                    updated_meta = _apply_sandbox_attribution(updated_meta, sandbox_attr)

                    # Always store real st.st_size so idle files with a crashed partial trailing line
                    # match (inode, mtime_ns, size) on subsequent passes with 0 I/O, while byte_offset
                    # stays at new_offset so the line is picked up once more bytes are appended.
                    pending_updates.append((
                        is_full_reindex,
                        start_offset,
                        file_path,
                        st.st_ino,
                        st.st_mtime_ns,
                        st.st_size,
                        new_offset,
                        new_prefix_hash,
                        updated_meta,
                        deltas,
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
                        ) in pending_updates:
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
                                    continue
                            else:
                                conn.execute("DELETE FROM usage_buckets WHERE file_path = ?", (file_path,))

                            conn.execute(
                                """
                                INSERT INTO indexed_files (
                                    path, inode, mtime_ns, size, byte_offset, prefix_hash,
                                    project_key, project_name, session_id, session_cwd,
                                    session_name, first_ts, last_ts
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                                    last_ts = excluded.last_ts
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
                                ),
                            )

                            if deltas:
                                conn.executemany(
                                    """
                                    INSERT INTO usage_buckets (
                                        file_path, day, provider, model, kind, turns,
                                        input_tokens, output_tokens, cache_read_tokens,
                                        cache_write_tokens, reasoning_tokens, total_tokens, cost_usd
                                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                    ON CONFLICT(file_path, day, provider, model, kind) DO UPDATE SET
                                        turns = turns + excluded.turns,
                                        input_tokens = input_tokens + excluded.input_tokens,
                                        output_tokens = output_tokens + excluded.output_tokens,
                                        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
                                        cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
                                        reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
                                        total_tokens = total_tokens + excluded.total_tokens,
                                        cost_usd = cost_usd + excluded.cost_usd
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
                            files_actually_updated += 1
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
                f.first_ts, f.last_ts,
                b.provider, b.model, {kind_select},
                SUM(b.turns), SUM(b.input_tokens), SUM(b.output_tokens),
                SUM(b.cache_read_tokens), SUM(b.cache_write_tokens),
                SUM(b.reasoning_tokens), SUM(b.total_tokens), SUM(b.cost_usd)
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
        cost_f = float(cost or 0.0)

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
