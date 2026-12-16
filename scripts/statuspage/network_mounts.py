#!/usr/bin/env python3
"""Zero-blocking Linux ``/proc/mounts`` network-filesystem detector and reachability guard.

Prevents ``statuspage_server.py``, ``statuspage.py``, and ``usage_db.py`` from hanging in
kernel uninterruptible sleep (``D``-state) when a mounted NFS/CIFS/FUSE share becomes
unreachable (for example after leaving a home LAN while NFS shares remain mounted).
"""

from __future__ import annotations

import ipaddress
import logging
import os
import re
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger("statuspage_network_mounts")

PROC_MOUNTS_PATH = Path("/proc/mounts")
DEFAULT_TCP_TIMEOUT_SECONDS = 0.5
DEFAULT_SUBPROCESS_TIMEOUT_SECONDS = 1.5
DEFAULT_REACHABILITY_CACHE_TTL_SECONDS = 30.0
DEFAULT_REACHABLE_CACHE_TTL_SECONDS = 2.0
DEFAULT_MOUNTS_CACHE_TTL_SECONDS = 2.0
_MAX_SYMLINK_HOPS = 40

NFS_FS_TYPES: frozenset[str] = frozenset({"nfs", "nfs4"})
CIFS_FS_TYPES: frozenset[str] = frozenset({"cifs", "smb3", "smbfs"})
NETWORK_FS_TYPES: frozenset[str] = frozenset({
    *NFS_FS_TYPES,
    *CIFS_FS_TYPES,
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


@dataclass
class _InFlightCheck:
    event: threading.Event
    result: bool = False


_CACHE_LOCK = threading.Lock()
_REACHABILITY_CACHE: dict[tuple[str, str, str, str], tuple[float, bool]] = {}
_MOUNTS_CACHE: dict[str, tuple[float, tuple[MountEntry, ...]]] = {}
_IN_FLIGHT_PROBES: dict[str, subprocess.Popen[bytes]] = {}
_IN_FLIGHT_DNS_PROBES: dict[tuple[str, int], threading.Thread] = {}
_IN_FLIGHT_CHECKS: dict[tuple[str, str, str, str], _InFlightCheck] = {}


def clear_caches() -> None:
    """Clear parsed ``/proc/mounts``, reachability TTL, and in-flight probe caches (primarily for tests)."""
    with _CACHE_LOCK:
        _REACHABILITY_CACHE.clear()
        _MOUNTS_CACHE.clear()
        _IN_FLIGHT_PROBES.clear()
        _IN_FLIGHT_DNS_PROBES.clear()
        _IN_FLIGHT_CHECKS.clear()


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


def _is_network_fstype(fstype: str) -> bool:
    return fstype.lower() in NETWORK_FS_TYPES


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
            is_network=_is_network_fstype(fstype),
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


def _parse_mount_options(options: str) -> dict[str, str]:
    parsed: dict[str, str] = {}
    for token in options.split(","):
        if "=" in token:
            k, v = token.split("=", 1)
            parsed[k.strip().lower()] = v.strip()
    return parsed


def _parse_port_option(opts: dict[str, str], default_port: int) -> int:
    raw_port = opts.get("port", "")
    if raw_port.isdigit():
        val = int(raw_port, 10)
        if 1 <= val <= 65535:
            return val
    return default_port


def _valid_ip_literal(raw: str) -> str | None:
    candidate = raw.strip()
    if candidate.startswith("[") and candidate.endswith("]"):
        candidate = candidate[1:-1]
    if not candidate:
        return None
    base = candidate.split("%", 1)[0]
    try:
        ipaddress.ip_address(base)
        return candidate
    except ValueError:
        return None


def extract_nfs_endpoint(mount: NetworkMount) -> tuple[str, int] | None:
    """Extract ``(host, port)`` for an NFS/NFSv4 mount (IPv4, bracketed IPv6, or ``addr=`` option)."""
    opts = _parse_mount_options(mount.options)
    port = _parse_port_option(opts, 2049)

    # Prefer kernel-recorded numeric ``addr=`` from /proc/mounts to avoid DNS stalls off-LAN.
    addr_ip = _valid_ip_literal(opts.get("addr", ""))
    if addr_ip is not None:
        return addr_ip, port

    source = mount.source.strip()
    if not source:
        return None
    if source.startswith("["):
        end = source.find("]")
        if end <= 1:
            return None
        rest = source[end + 1 :]
        if not rest.startswith(":"):
            return None
        host = source[1:end].strip()
        return (host, port) if host else None

    if ":" not in source:
        return None
    host = source.split(":", 1)[0].strip()
    return (host, port) if host else None


def extract_cifs_endpoint(mount: NetworkMount) -> tuple[str, int] | None:
    """Extract ``(host, port)`` for a CIFS/SMB mount (``//host/share`` or ``ip=``/``addr=`` option)."""
    opts = _parse_mount_options(mount.options)
    port = _parse_port_option(opts, 445)

    for key in ("ip", "addr"):
        opt_ip = _valid_ip_literal(opts.get(key, ""))
        if opt_ip is not None:
            return opt_ip, port

    source = mount.source.strip().replace("\\", "/")
    if not source.startswith("//"):
        return None
    rest = source[2:]
    if not rest:
        return None
    if rest.startswith("["):
        end = rest.find("]")
        if end <= 1:
            return None
        host = rest[1:end].strip()
        return (host, port) if host else None
    host = rest.split("/", 1)[0].strip()
    if "@" in host:
        host = host.rsplit("@", 1)[-1].strip()
    return (host, port) if host else None


def _connect_tcp(host: str, port: int, timeout: float) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError as exc:
        log.debug("network_mount_tcp_probe_failed host=%s port=%d error=%s", host, port, exc)
        return False


def _probe_tcp(host: str, port: int, timeout: float) -> bool:
    """Run a strictly time-bounded TCP probe (including deduplicated bounded DNS lookup for hostnames)."""
    bounded = max(0.05, timeout)
    if _valid_ip_literal(host) is not None:
        return _connect_tcp(host, port, bounded)

    # Non-IP hostnames call libc getaddrinfo() synchronously before TCP connect, which ignores
    # socket timeouts when DNS is unreachable off-LAN. Deduplicate stalled lookups per (host, port)
    # so repeated probes never accumulate blocked daemon threads.
    key = (host.lower(), port)
    with _CACHE_LOCK:
        existing = _IN_FLIGHT_DNS_PROBES.get(key)
        if existing is not None:
            if existing.is_alive():
                log.debug("network_mount_dns_tcp_probe_still_stalled host=%s port=%d", host, port)
                return False
            _IN_FLIGHT_DNS_PROBES.pop(key, None)

        result = [False]
        done = threading.Event()
        worker_ref: list[threading.Thread] = []

        def _worker() -> None:
            try:
                result[0] = _connect_tcp(host, port, bounded)
            finally:
                with _CACHE_LOCK:
                    if worker_ref and _IN_FLIGHT_DNS_PROBES.get(key) is worker_ref[0]:
                        _IN_FLIGHT_DNS_PROBES.pop(key, None)
                done.set()

        worker = threading.Thread(target=_worker, name="mount-dns-tcp-probe", daemon=True)
        worker_ref.append(worker)
        _IN_FLIGHT_DNS_PROBES[key] = worker
        worker.start()

    if not done.wait(timeout=bounded):
        log.debug("network_mount_dns_tcp_probe_timeout host=%s port=%d timeout=%.2fs", host, port, bounded)
        return False
    return result[0]


def _reap_subprocess(mountpoint: str, proc: subprocess.Popen[bytes]) -> None:
    """Reap a timed-out probe child in a background daemon thread and release its in-flight slot."""
    try:
        proc.wait()
    except OSError:
        pass
    finally:
        with _CACHE_LOCK:
            if _IN_FLIGHT_PROBES.get(mountpoint) is proc:
                _IN_FLIGHT_PROBES.pop(mountpoint, None)


def _probe_subprocess(mountpoint: str, timeout: float) -> bool:
    """Probe a mount in an isolated child process with non-blocking timeout and in-flight dedup."""
    with _CACHE_LOCK:
        existing = _IN_FLIGHT_PROBES.get(mountpoint)
        if existing is not None:
            if existing.poll() is None:
                log.debug("network_mount_subprocess_probe_still_hung mountpoint=%s", mountpoint)
                return False
            _IN_FLIGHT_PROBES.pop(mountpoint, None)

    try:
        proc = subprocess.Popen(
            [sys.executable, "-c", "import os, sys; os.stat(sys.argv[1])", mountpoint],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError as exc:
        log.debug("network_mount_subprocess_spawn_failed mountpoint=%s error=%s", mountpoint, exc)
        return False

    with _CACHE_LOCK:
        _IN_FLIGHT_PROBES[mountpoint] = proc

    try:
        rc = proc.wait(timeout=max(0.1, timeout))
        with _CACHE_LOCK:
            if _IN_FLIGHT_PROBES.get(mountpoint) is proc:
                _IN_FLIGHT_PROBES.pop(mountpoint, None)
        return rc == 0
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except OSError:
            pass
        # Never call proc.wait() synchronously here: a D-state child cannot exit until the mount returns.
        threading.Thread(
            target=_reap_subprocess,
            args=(mountpoint, proc),
            name="mount-probe-reaper",
            daemon=True,
        ).start()
        log.debug("network_mount_subprocess_probe_timeout mountpoint=%s timeout=%.2fs", mountpoint, timeout)
        return False


def _cached_reachability(
    cache_key: tuple[str, str, str, str],
    now: float,
    *,
    cache_ttl: float,
    reachable_cache_ttl: float,
) -> bool | None:
    if cache_ttl <= 0:
        return None
    cached = _REACHABILITY_CACHE.get(cache_key)
    if cached is None:
        return None
    ts, was_reachable = cached
    effective_ttl = min(cache_ttl, reachable_cache_ttl) if was_reachable else cache_ttl
    if effective_ttl > 0 and (now - ts) < effective_ttl:
        return was_reachable
    return None


def is_network_mount_reachable(
    mount: NetworkMount,
    *,
    tcp_timeout: float = DEFAULT_TCP_TIMEOUT_SECONDS,
    subprocess_timeout: float = DEFAULT_SUBPROCESS_TIMEOUT_SECONDS,
    cache_ttl: float = DEFAULT_REACHABILITY_CACHE_TTL_SECONDS,
    reachable_cache_ttl: float = DEFAULT_REACHABLE_CACHE_TTL_SECONDS,
) -> bool:
    """Check whether ``mount`` is reachable without blocking on kernel ``stat`` in this process."""
    cache_key = (mount.mountpoint, mount.fstype, mount.source, mount.options)
    now = time.monotonic()

    wait_check: _InFlightCheck | None = None
    own_check: _InFlightCheck | None = None
    with _CACHE_LOCK:
        hit = _cached_reachability(cache_key, now, cache_ttl=cache_ttl, reachable_cache_ttl=reachable_cache_ttl)
        if hit is not None:
            return hit
        existing_check = _IN_FLIGHT_CHECKS.get(cache_key)
        if existing_check is not None:
            wait_check = existing_check
        else:
            own_check = _InFlightCheck(event=threading.Event())
            _IN_FLIGHT_CHECKS[cache_key] = own_check

    if wait_check is not None:
        if wait_check.event.wait(timeout=max(0.2, tcp_timeout + subprocess_timeout + 0.2)):
            return wait_check.result
        return False

    reachable = False
    try:
        if mount.fstype in NFS_FS_TYPES:
            endpoint = extract_nfs_endpoint(mount)
            if endpoint is not None:
                reachable = _probe_tcp(endpoint[0], endpoint[1], tcp_timeout)
            else:
                reachable = _probe_subprocess(mount.mountpoint, subprocess_timeout)
        elif mount.fstype in CIFS_FS_TYPES:
            endpoint = extract_cifs_endpoint(mount)
            if endpoint is not None:
                reachable = _probe_tcp(endpoint[0], endpoint[1], tcp_timeout)
            else:
                reachable = _probe_subprocess(mount.mountpoint, subprocess_timeout)
        else:
            reachable = _probe_subprocess(mount.mountpoint, subprocess_timeout)

        if cache_ttl > 0:
            with _CACHE_LOCK:
                _REACHABILITY_CACHE[cache_key] = (time.monotonic(), reachable)
        return reachable
    finally:
        if own_check is not None:
            own_check.result = reachable
            with _CACHE_LOCK:
                if _IN_FLIGHT_CHECKS.get(cache_key) is own_check:
                    _IN_FLIGHT_CHECKS.pop(cache_key, None)
            own_check.event.set()


def get_unreachable_network_mount(
    path: Path | str,
    *,
    mounts: Sequence[MountEntry] | None = None,
    mounts_path: Path | str | None = None,
    tcp_timeout: float = DEFAULT_TCP_TIMEOUT_SECONDS,
    subprocess_timeout: float = DEFAULT_SUBPROCESS_TIMEOUT_SECONDS,
    cache_ttl: float = DEFAULT_REACHABILITY_CACHE_TTL_SECONDS,
) -> NetworkMount | None:
    """Return the ``NetworkMount`` when ``path`` targets an unreachable network mount, else ``None``."""
    mount = find_network_mount(path, mounts=mounts, mounts_path=mounts_path)
    if mount is None:
        return None
    if is_network_mount_reachable(
        mount,
        tcp_timeout=tcp_timeout,
        subprocess_timeout=subprocess_timeout,
        cache_ttl=cache_ttl,
    ):
        return None
    return mount


def is_path_on_unreachable_network_mount(
    path: Path | str,
    *,
    mounts: Sequence[MountEntry] | None = None,
    mounts_path: Path | str | None = None,
    tcp_timeout: float = DEFAULT_TCP_TIMEOUT_SECONDS,
    subprocess_timeout: float = DEFAULT_SUBPROCESS_TIMEOUT_SECONDS,
    cache_ttl: float = DEFAULT_REACHABILITY_CACHE_TTL_SECONDS,
) -> bool:
    """Return ``True`` when ``path`` resolves into an unreachable network mount."""
    return (
        get_unreachable_network_mount(
            path,
            mounts=mounts,
            mounts_path=mounts_path,
            tcp_timeout=tcp_timeout,
            subprocess_timeout=subprocess_timeout,
            cache_ttl=cache_ttl,
        )
        is not None
    )
