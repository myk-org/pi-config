#!/usr/bin/env python3
"""Linux ``/proc/mounts`` network-filesystem detector.

``statuspage_server.py``, ``statuspage.py``, and ``usage_db.py`` never read a path on a network
mount, not even when the mount works: data about another machine comes from ``pi-ws-server``.
The check reads the mount table and local symlinks only, because a dead mount hangs on ``stat``.
"""

from __future__ import annotations

import logging
import os
import re
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger("statuspage_network_mounts")

PROC_MOUNTS_PATH = Path("/proc/mounts")
DEFAULT_MOUNTS_CACHE_TTL_SECONDS = 2.0
_MAX_SYMLINK_HOPS = 40

# Keep in sync with ``NETWORK_FS_TYPES`` in ``extensions/shared/network-mounts.ts`` (checked by a test).
NETWORK_FS_TYPES: frozenset[str] = frozenset({
    "nfs",
    "nfs4",
    "cifs",
    "smb3",
    "smbfs",
    "fuse.sshfs",
    "fuse.rclone",
    "fuse.s3fs",
    "fuse.gcsfuse",
    "fuse.davfs",
    "fuse.glusterfs",
    "fuse.ceph",
    "fuse.smbnetfs",
    "fuse.gvfsd-fuse",
    "davfs",
    "glusterfs",
    "ceph",
    "9p",
    "autofs",
    "ncpfs",
    "afs",
    "coda",
    "lustre",
    "ocfs2",
    "gfs2",
})

_OCTAL_ESCAPE_RE = re.compile(r"\\([0-7]{3})")
_ASCII_WS_RE = re.compile(r"[ \t]+")


@dataclass(frozen=True)
class NetworkMount:
    """A mounted network filesystem entry from ``/proc/mounts``."""

    mountpoint: str
    fstype: str
    source: str
    options: str = ""


@dataclass(frozen=True)
class MountEntry:
    """Any parsed mount table entry used for longest-prefix matching."""

    mountpoint: str
    fstype: str
    source: str
    options: str
    is_network: bool

    def to_network_mount(self) -> NetworkMount:
        return NetworkMount(
            mountpoint=self.mountpoint,
            fstype=self.fstype,
            source=self.source,
            options=self.options,
        )


_CACHE_LOCK = threading.Lock()
_MOUNTS_CACHE: dict[str, tuple[float, tuple[MountEntry, ...]]] = {}


def clear_caches() -> None:
    """Clear the parsed ``/proc/mounts`` cache (primarily for tests)."""
    with _CACHE_LOCK:
        _MOUNTS_CACHE.clear()


def unescape_mount_field(raw: str) -> str:
    """Decode Linux ``/proc/mounts`` octal escapes (``\\040``, ``\\011``, ``\\012``, ``\\134``) in one pass."""
    if "\\" not in raw:
        return raw
    return _OCTAL_ESCAPE_RE.sub(lambda m: chr(int(m.group(1), 8)), raw)


def _normalize_mountpoint(raw_mountpoint: str) -> str:
    cleaned = os.path.normpath(raw_mountpoint)
    if cleaned != "/" and cleaned.endswith("/"):
        cleaned = cleaned.rstrip("/")
    return cleaned


def _is_network(fstype: str, options: str) -> bool:
    # WSL exposes the local Windows drives as 9p with ``aname=drvfs``.
    return fstype.lower() in NETWORK_FS_TYPES and "aname=drvfs" not in options


def parse_proc_mounts(text: str) -> tuple[MountEntry, ...]:
    """Parse ``/proc/mounts`` text into mount entries sorted longest-mountpoint-first.

    Duplicate mountpoints (for example systemd ``autofs`` overlaid by an active ``nfs4``
    mount at the exact same path) resolve to the last entry, matching kernel mount stacking.
    """
    by_mountpoint: dict[str, MountEntry] = {}
    # Kernel /proc/mounts escapes only ASCII space/tab/newline/backslash, so split strictly on
    # ASCII "\n" and space/tab — never Unicode whitespace like U+00A0, U+3000, or U+2028.
    for line in text.split("\n"):
        stripped = line.strip(" \t\r")
        if not stripped or stripped.startswith("#"):
            continue
        fields = _ASCII_WS_RE.split(stripped)
        if len(fields) < 3:
            continue
        source = unescape_mount_field(fields[0])
        mountpoint = _normalize_mountpoint(unescape_mount_field(fields[1]))
        fstype = unescape_mount_field(fields[2]).lower()
        options = unescape_mount_field(fields[3]) if len(fields) >= 4 else ""
        by_mountpoint[mountpoint] = MountEntry(
            mountpoint=mountpoint,
            fstype=fstype,
            source=source,
            options=options,
            is_network=_is_network(fstype, options),
        )
    entries = sorted(by_mountpoint.values(), key=lambda e: len(e.mountpoint), reverse=True)
    return tuple(entries)


def load_mounts(
    mounts_path: Path | str | None = None,
    *,
    cache_ttl: float = DEFAULT_MOUNTS_CACHE_TTL_SECONDS,
) -> tuple[MountEntry, ...]:
    """Read and parse ``/proc/mounts`` (pure kernel virtual file; never touches NFS)."""
    target = Path(mounts_path) if mounts_path is not None else PROC_MOUNTS_PATH
    cache_key = str(target)
    now = time.monotonic()
    if cache_ttl > 0:
        with _CACHE_LOCK:
            cached = _MOUNTS_CACHE.get(cache_key)
            if cached is not None and (now - cached[0]) < cache_ttl:
                return cached[1]
    try:
        raw = target.read_text(encoding="utf-8", errors="surrogateescape")
    except OSError as exc:
        log.debug("proc_mounts_unreadable path=%s error=%s", target, exc)
        return ()
    entries = parse_proc_mounts(raw)
    if cache_ttl > 0:
        with _CACHE_LOCK:
            _MOUNTS_CACHE[cache_key] = (now, entries)
    return entries


def _mount_matches_path(mountpoint: str, path_str: str) -> bool:
    if mountpoint == "/":
        return path_str.startswith("/")
    return path_str == mountpoint or path_str.startswith(mountpoint + "/")


def _match_mount(path_str: str, mounts: Sequence[MountEntry]) -> MountEntry | None:
    """Return the most-specific (longest-prefix) mount entry covering ``path_str``."""
    for entry in mounts:
        if _mount_matches_path(entry.mountpoint, path_str):
            return entry
    return None


def safe_lexical_path(path: Path | str) -> Path:
    """Normalize ``path`` lexically without calling ``stat``/``lstat``/``readlink``."""
    expanded = os.path.expanduser(str(path))
    return Path(os.path.normpath(os.path.abspath(expanded)))


def find_network_mount(
    path: Path | str,
    *,
    mounts: Sequence[MountEntry] | None = None,
    mounts_path: Path | str | None = None,
) -> NetworkMount | None:
    """Return the ``NetworkMount`` reached by ``path`` (including via local symlinks) without touching it.

    Walks path segments from ``/`` and checks the mount table *before* calling ``os.readlink``
    on each segment so a network mountpoint or descendant is never stat'd or readlink'd.
    """
    active_mounts = tuple(mounts) if mounts is not None else load_mounts(mounts_path)
    if not active_mounts or not any(entry.is_network for entry in active_mounts):
        return None

    raw = os.path.expanduser(str(path))
    if not raw:
        return None
    if not os.path.isabs(raw):
        try:
            cwd = os.getcwd()
        except OSError:
            return None
        raw = os.path.join(cwd, raw)

    # Walk segments in POSIX lookup order, inspecting local symlinks only on non-network segments.
    pending = [seg for seg in raw.split("/") if seg and seg != "."]
    cur = "/"
    hops = 0

    while pending:
        seg = pending.pop(0)
        if not seg or seg == ".":
            continue
        if seg == "..":
            if cur != "/":
                cur = cur.rsplit("/", 1)[0] or "/"
            continue

        candidate = f"/{seg}" if cur == "/" else f"{cur}/{seg}"
        matched = _match_mount(candidate, active_mounts)
        if matched is not None and matched.is_network:
            # Stop at the first network-mounted prefix even if a local mount exists beneath it:
            # Linux VFS path lookup traverses parent mount dentries (and NFS d_revalidate) and
            # can hang in D-state if the parent network mount is unreachable.
            return matched.to_network_mount()

        # ``candidate`` is guaranteed not to sit on a network mount, so readlink is safe.
        try:
            target = os.readlink(candidate)
        except OSError:
            cur = candidate
            continue

        hops += 1
        if hops > _MAX_SYMLINK_HOPS:
            log.debug("symlink_loop_detected path=%s", path)
            return None

        target_segs = [s for s in target.split("/") if s and s != "."]
        if os.path.isabs(target):
            cur = "/"
        pending = target_segs + pending

    # Handle exact root "/" or final path landing directly on a root network mount.
    matched_final = _match_mount(cur, active_mounts)
    if matched_final is not None and matched_final.is_network:
        return matched_final.to_network_mount()
    return None
