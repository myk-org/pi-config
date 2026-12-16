"""Focused single-behavior unit tests for /proc/mounts network-FS detection and Status Page NFS bypass (#1817)."""

from __future__ import annotations

import http.client
import importlib.util
import json
import logging
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
STATUSPAGE_DIR = REPO_ROOT / "scripts" / "statuspage"


def _load_mod(name: str, filename: str) -> Any:
    existing = sys.modules.get(name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(name, STATUSPAGE_DIR / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


network_mounts = _load_mod("_statuspage_network_mounts", "network_mounts.py")
statuspage_server = _load_mod("test_nm_statuspage_server", "statuspage_server.py")
statuspage_mod = _load_mod("test_nm_statuspage_mod", "statuspage.py")
usage_db = _load_mod("test_nm_usage_db", "usage_db.py")


@pytest.fixture(autouse=True)
def _clear_mount_caches() -> None:
    network_mounts.clear_caches()


def _init_git_repo(repo_dir: Path) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main", str(repo_dir)], check=True)


def _start_tcp_listener() -> tuple[socket.socket, int]:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(5)
    port = int(srv.getsockname()[1])
    return srv, port


def _install_nfs_traps(monkeypatch: pytest.MonkeyPatch, prefix: str = "/mnt/nfs/mediaserver") -> None:
    real_stat = os.stat
    real_resolve = Path.resolve
    real_open = os.open
    monkeypatch.setattr(
        os,
        "stat",
        lambda p, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"os.stat touched unreachable NFS path: {p}"))
            if str(p).startswith(prefix)
            else real_stat(p, *a, **k)
        ),
    )
    monkeypatch.setattr(
        Path,
        "resolve",
        lambda self, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"Path.resolve touched unreachable NFS path: {self}"))
            if str(self).startswith(prefix)
            else real_resolve(self, *a, **k)
        ),
    )
    monkeypatch.setattr(
        os,
        "open",
        lambda p, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"os.open touched unreachable NFS path: {p}"))
            if str(p).startswith(prefix)
            else real_open(p, *a, **k)
        ),
    )


def _mock_unreachable_nfs_mounts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    mounts_file = tmp_path / "proc_mounts"
    mounts_file.write_text(
        "/dev/sda1 / ext4 rw 0 0\n192.0.2.1:/ /mnt/nfs/mediaserver nfs4 rw 0 0\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(network_mounts, "PROC_MOUNTS_PATH", mounts_file)
    monkeypatch.setattr(network_mounts, "_probe_tcp", lambda _h, _p, _t: False)
    return mounts_file


def _start_hub_with_unreachable_nfs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[Any, threading.Event, threading.Thread, Path, Path]:
    local_repo = tmp_path / "local-repo"
    _init_git_repo(local_repo)
    nfs_repo = "/mnt/nfs/mediaserver/media-repo"
    reg_path = tmp_path / "repos.json"
    reg_path.write_text(
        json.dumps({
            "repos": [
                {"label": "local-repo", "repo_path": str(local_repo), "out_dir": str(tmp_path / "out-local")},
                {"label": "media-repo", "repo_path": nfs_repo, "out_dir": f"{nfs_repo}/.pi/tmp/statuspage"},
            ]
        }),
        encoding="utf-8",
    )
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    stop_event = threading.Event()
    server = statuspage_server.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        statuspage_server.StatusPageHandler,
        targets=[],
        multi_repo=True,
        stop_event=stop_event,
        hub_mode=True,
        registry_path=reg_path,
        auto_refresh=statuspage_server.AutoRefreshManager(fixed_interval_minutes=0),
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, stop_event, thread, local_repo, reg_path


# ── /proc/mounts parsing & endpoint extraction ───────────────────────────


def test_parse_proc_mounts_stacked_autofs_resolves_to_nfs4() -> None:
    """Stacked autofs + active nfs4 at the same mountpoint resolves to the active nfs4 entry."""
    proc_text = "\n".join([
        "/dev/nvme0n1p2 / ext4 rw,relatime 0 0",
        "systemd-1 /mnt/nfs/mediaserver autofs rw,fd=50 0 0",
        "192.168.10.44:/ /mnt/nfs/mediaserver nfs4 rw,vers=4.2,addr=192.168.10.44 0 0",
    ])
    entries = network_mounts.parse_proc_mounts(proc_text)
    media = next(e for e in entries if e.mountpoint == "/mnt/nfs/mediaserver")
    assert media.fstype == "nfs4"
    assert media.is_network is True
    assert network_mounts.extract_nfs_endpoint(media.to_network_mount()) == ("192.168.10.44", 2049)


def test_parse_proc_mounts_bracketed_ipv6_nfs4_endpoint() -> None:
    """Bracketed IPv6 NFSv4 sources extract the bare IPv6 host and default port 2049."""
    entries = network_mounts.parse_proc_mounts("[fd00::1]:/export/code /mnt/ipv6 nfs4 rw 0 0\n")
    ipv6 = next(e for e in entries if e.mountpoint == "/mnt/ipv6")
    assert network_mounts.extract_nfs_endpoint(ipv6.to_network_mount()) == ("fd00::1", 2049)


def test_parse_proc_mounts_decodes_octal_escapes_in_single_pass() -> None:
    """Single-pass octal decoding turns \\040 into space, \\134040 into literal \\040, and \\011 into tab."""
    proc_text = "//192.168.10.50/share /mnt/my\\040nas\\134040\\011tab cifs rw,port=1445 0 0\n"
    entries = network_mounts.parse_proc_mounts(proc_text)
    cifs = next(e for e in entries if e.fstype == "cifs")
    assert cifs.mountpoint == "/mnt/my nas\\040\ttab"
    assert network_mounts.extract_cifs_endpoint(cifs.to_network_mount()) == ("192.168.10.50", 1445)


def test_parse_proc_mounts_longest_prefix_respects_path_boundaries() -> None:
    """Longest-prefix matching wins over '/' while refusing partial sibling prefixes like mediaserver2."""
    entries = network_mounts.parse_proc_mounts(
        "/dev/sda1 / ext4 rw 0 0\n192.168.10.44:/ /mnt/nfs/mediaserver nfs4 rw 0 0\n"
    )
    assert entries[-1].mountpoint == "/"
    assert network_mounts.find_network_mount("/mnt/nfs/mediaserver/repo", mounts=entries) is not None
    assert network_mounts.find_network_mount("/mnt/nfs/mediaserver", mounts=entries) is not None
    assert network_mounts.find_network_mount("/mnt/nfs/mediaserver2/repo", mounts=entries) is None
    assert network_mounts.find_network_mount("/home/user/local-repo", mounts=entries) is None


def test_parse_proc_mounts_preserves_unicode_whitespace() -> None:
    """/proc/mounts parsing splits strictly on ASCII space/tab and '\\n', preserving Unicode spaces."""
    mp = "/mnt/nfs/media\u00a0server\u3000dir"
    proc_text = f"/dev/sda1 / ext4 rw 0 0\n192.168.10.44:/ {mp} nfs4 rw 0 0\n"
    entries = network_mounts.parse_proc_mounts(proc_text)
    found = network_mounts.find_network_mount(f"{mp}/repo", mounts=entries)
    assert found is not None
    assert found.mountpoint == mp


def test_extract_nfs_prefers_addr_option_to_avoid_dns_stall() -> None:
    """Prefers kernel-recorded numeric addr= over a LAN hostname when present."""
    mount = network_mounts.NetworkMount(
        mountpoint="/mnt/nfs/nas",
        fstype="nfs4",
        source="nas.home.lan:/volume1",
        options="rw,vers=4.2,port=2050,addr=192.168.10.44",
    )
    assert network_mounts.extract_nfs_endpoint(mount) == ("192.168.10.44", 2050)


# ── Symlink-to-mount detection without touching NFS ──────────────────────


def test_symlink_into_unreachable_nfs_caught_before_touching_mount(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Direct, chained, and relative local symlinks into an NFS mount are caught before touching NFS."""
    nfs_root = "/mnt/nfs/mediaserver"
    mounts = network_mounts.parse_proc_mounts(f"/dev/sda1 / ext4 rw 0 0\n192.168.10.44:/ {nfs_root} nfs4 rw 0 0\n")

    direct_link = tmp_path / "direct-nfs"
    direct_link.symlink_to(f"{nfs_root}/repo")

    chain_link = tmp_path / "chain-nfs"
    chain_link.symlink_to(direct_link)

    rel_dir = tmp_path / "nested"
    rel_dir.mkdir()
    rel_link = rel_dir / "rel-nfs"
    rel_link.symlink_to(os.path.relpath(f"{nfs_root}/repo", rel_dir))

    real_readlink = os.readlink

    def guarded_readlink(path: Any, *args: Any, **kwargs: Any) -> str:
        s = os.fspath(path)
        if s == nfs_root or s.startswith(f"{nfs_root}/"):
            raise AssertionError(f"os.readlink must never touch network mount: {s}")
        return real_readlink(path, *args, **kwargs)

    monkeypatch.setattr(os, "readlink", guarded_readlink)

    for candidate in (direct_link, direct_link / "sub", chain_link, rel_link, Path(f"{nfs_root}/direct")):
        found = network_mounts.find_network_mount(candidate, mounts=mounts)
        assert found is not None, f"expected network mount for {candidate}"
        assert found.mountpoint == nfs_root


def test_symlink_loop_terminates_cleanly(tmp_path: Path) -> None:
    """A local symlink cycle stops after MAX_SYMLINK_HOPS without hanging."""
    mounts = network_mounts.parse_proc_mounts(
        "/dev/sda1 / ext4 rw 0 0\n192.168.10.44:/ /mnt/nfs/mediaserver nfs4 rw 0 0\n"
    )
    a = tmp_path / "a"
    b = tmp_path / "b"
    a.symlink_to(b)
    b.symlink_to(a)
    assert network_mounts.find_network_mount(a, mounts=mounts) is None


# ── Reachability probes, deduplication & TTL cache ───────────────────────


def test_nfs_tcp_probe_succeeds_without_stat_on_share(monkeypatch: pytest.MonkeyPatch) -> None:
    """Reachable NFS mount passes via TCP probe only without invoking subprocess stat on the share."""
    srv, port = _start_tcp_listener()
    monkeypatch.setattr(
        network_mounts,
        "_probe_subprocess",
        lambda mp, _t: (_ for _ in ()).throw(AssertionError(f"must not stat NFS share: {mp}")),
    )
    try:
        mount = network_mounts.NetworkMount(
            mountpoint="/mnt/nfs/live",
            fstype="nfs4",
            source="127.0.0.1:/",
            options=f"rw,port={port}",
        )
        assert network_mounts.is_network_mount_reachable(mount, tcp_timeout=0.5, cache_ttl=0.0) is True
    finally:
        srv.close()


def test_nfs_tcp_probe_fails_for_closed_port() -> None:
    """Closed NFS TCP port is reported unreachable fast."""
    srv, port = _start_tcp_listener()
    srv.close()
    mount = network_mounts.NetworkMount(
        mountpoint="/mnt/nfs/closed",
        fstype="nfs4",
        source="127.0.0.1:/",
        options=f"rw,port={port}",
    )
    assert network_mounts.is_network_mount_reachable(mount, tcp_timeout=0.2, cache_ttl=0.0) is False


def test_reachability_result_reuses_ttl_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    """Repeated reachability checks within TTL reuse the cached probe outcome."""
    srv, port = _start_tcp_listener()
    try:
        mount = network_mounts.NetworkMount(
            mountpoint="/mnt/nfs/cached",
            fstype="nfs4",
            source="127.0.0.1:/",
            options=f"rw,port={port}",
        )
        calls: list[tuple[str, int]] = []
        real_probe = network_mounts._probe_tcp

        def counting_probe(host: str, p: int, timeout: float) -> bool:
            calls.append((host, p))
            return real_probe(host, p, timeout)

        monkeypatch.setattr(network_mounts, "_probe_tcp", counting_probe)
        assert network_mounts.is_network_mount_reachable(mount, tcp_timeout=0.5, cache_ttl=30.0) is True
        assert network_mounts.is_network_mount_reachable(mount, tcp_timeout=0.5, cache_ttl=30.0) is True
        assert len(calls) == 1
    finally:
        srv.close()


def test_concurrent_reachability_waiter_receives_live_result_when_cache_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Concurrent callers with cache_ttl=0 share the owner's True result instead of returning False."""
    entered = threading.Event()
    release = threading.Event()

    def slow_probe(_host: str, _port: int, _timeout: float) -> bool:
        entered.set()
        release.wait(timeout=2.0)
        return True

    monkeypatch.setattr(network_mounts, "_probe_tcp", slow_probe)
    mount = network_mounts.NetworkMount(mountpoint="/mnt/nfs/shared", fstype="nfs4", source="127.0.0.1:/")

    results: list[bool] = []
    t1 = threading.Thread(
        target=lambda: results.append(network_mounts.is_network_mount_reachable(mount, cache_ttl=0.0)),
    )
    t1.start()
    assert entered.wait(timeout=2.0)

    t2 = threading.Thread(
        target=lambda: results.append(network_mounts.is_network_mount_reachable(mount, cache_ttl=0.0)),
    )
    t2.start()
    time.sleep(0.05)
    release.set()
    t1.join(timeout=2.0)
    t2.join(timeout=2.0)
    assert results == [True, True]


def test_is_path_on_unreachable_network_mount_public_helper(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Public bool helper exercises real /proc/mounts matching for local, reachable, and unreachable mounts."""
    srv, port = _start_tcp_listener()
    live_dir = tmp_path / "live-nfs"
    live_dir.mkdir()
    try:
        mounts_file = tmp_path / "proc_mounts"
        mounts_file.write_text(
            "\n".join([
                "/dev/sda1 / ext4 rw 0 0",
                f"127.0.0.1:/ {live_dir} nfs4 rw,port={port} 0 0",
                "192.0.2.1:/ /mnt/nfs/dead nfs4 rw 0 0",
            ])
            + "\n",
            encoding="utf-8",
        )
        monkeypatch.setattr(network_mounts, "PROC_MOUNTS_PATH", mounts_file)
        real_connect = network_mounts._connect_tcp
        monkeypatch.setattr(
            network_mounts,
            "_connect_tcp",
            lambda h, p, t: False if h == "192.0.2.1" else real_connect(h, p, t),
        )

        assert network_mounts.is_path_on_unreachable_network_mount("/mnt/nfs/dead/repo") is True
        assert network_mounts.is_path_on_unreachable_network_mount(live_dir / "repo") is False
        assert network_mounts.is_path_on_unreachable_network_mount(tmp_path / "local-file") is False
    finally:
        srv.close()


def test_hostname_dns_stall_is_bounded_and_deduplicated(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stalled hostname DNS lookup returns False within timeout and reuses the in-flight worker."""
    release = threading.Event()
    calls = 0

    def slow_create_connection(*_args: Any, **_kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        release.wait(timeout=3.0)
        raise OSError("slow dns")

    monkeypatch.setattr(network_mounts.socket, "create_connection", slow_create_connection)
    try:
        t0 = time.monotonic()
        assert network_mounts._probe_tcp("nas.home.lan", 2049, 0.15) is False
        assert (time.monotonic() - t0) < 0.6
        assert calls == 1

        # Second call while first DNS worker is still stalled must not spawn a second thread.
        assert network_mounts._probe_tcp("nas.home.lan", 2049, 0.15) is False
        assert calls == 1
    finally:
        release.set()


def test_cifs_probe_succeeds_for_listening_port(monkeypatch: pytest.MonkeyPatch) -> None:
    """Reachable CIFS mount succeeds via TCP probe without invoking subprocess stat."""
    srv, port = _start_tcp_listener()
    monkeypatch.setattr(
        network_mounts,
        "_probe_subprocess",
        lambda mp, _t: (_ for _ in ()).throw(AssertionError(f"must not stat CIFS share: {mp}")),
    )
    try:
        cifs_mount = network_mounts.NetworkMount(
            mountpoint="/mnt/smb/live",
            fstype="cifs",
            source="//127.0.0.1/share",
            options=f"rw,port={port}",
        )
        assert network_mounts.is_network_mount_reachable(cifs_mount, tcp_timeout=0.5, cache_ttl=0.0) is True
    finally:
        srv.close()


def test_cifs_probe_fails_for_closed_port() -> None:
    """Closed CIFS TCP port returns False."""
    srv, port = _start_tcp_listener()
    srv.close()
    cifs_mount = network_mounts.NetworkMount(
        mountpoint="/mnt/smb/closed",
        fstype="cifs",
        source="//127.0.0.1/share",
        options=f"rw,port={port}",
    )
    assert network_mounts.is_network_mount_reachable(cifs_mount, tcp_timeout=0.2, cache_ttl=0.0) is False


def test_fuse_subprocess_probe_succeeds_for_accessible_dir(tmp_path: Path) -> None:
    """Reachable FUSE mount succeeds when the isolated subprocess stat exits 0."""
    fuse_mount = network_mounts.NetworkMount(
        mountpoint=str(tmp_path),
        fstype="fuse.sshfs",
        source="user@host:/data",
    )
    assert network_mounts.is_network_mount_reachable(fuse_mount, subprocess_timeout=1.5, cache_ttl=0.0) is True


def test_fuse_subprocess_probe_timeout_deduplicates_hung_child(monkeypatch: pytest.MonkeyPatch) -> None:
    """Timed-out FUSE probe kills child, returns False immediately, and avoids spawning duplicates."""
    mount = network_mounts.NetworkMount(
        mountpoint="/mnt/sshfs/slow",
        fstype="fuse.sshfs",
        source="user@remote:/data",
    )

    spawned = 0
    killed: list[bool] = []
    release_reap = threading.Event()

    class FakeHangingPopen:
        def __init__(self, *_args: Any, **kwargs: Any) -> None:
            nonlocal spawned
            spawned += 1
            assert kwargs.get("start_new_session") is True

        def poll(self) -> int | None:
            return None if not release_reap.is_set() else -9

        def wait(self, timeout: float | None = None) -> int:
            if timeout is not None:
                raise subprocess.TimeoutExpired(cmd="fake", timeout=timeout)
            release_reap.wait(timeout=2.0)
            return -9

        def kill(self) -> None:
            killed.append(True)

    monkeypatch.setattr(network_mounts.subprocess, "Popen", FakeHangingPopen)

    try:
        t0 = time.monotonic()
        assert network_mounts.is_network_mount_reachable(mount, subprocess_timeout=0.2, cache_ttl=0.0) is False
        assert killed == [True]
        assert (time.monotonic() - t0) < 1.0
        assert spawned == 1

        assert network_mounts.is_network_mount_reachable(mount, subprocess_timeout=0.2, cache_ttl=0.0) is False
        assert spawned == 1
    finally:
        release_reap.set()


# ── statuspage_server.py integration ─────────────────────────────────────


def test_load_hub_targets_preserves_unreachable_nfs_without_stat(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """_load_hub_targets skips stat/resolve/mkdir on unreachable NFS and preserves the registry entry."""
    local_repo = tmp_path / "local-repo"
    _init_git_repo(local_repo)
    nfs_repo = "/mnt/nfs/mediaserver/media-repo"
    reg_path = tmp_path / "repos.json"
    reg_path.write_text(
        json.dumps({
            "repos": [
                {"label": "local-repo", "repo_path": str(local_repo), "out_dir": str(tmp_path / "out-local")},
                {"label": "media-repo", "repo_path": nfs_repo, "out_dir": f"{nfs_repo}/.pi/tmp/statuspage"},
            ]
        }),
        encoding="utf-8",
    )
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)

    with caplog.at_level(logging.WARNING, logger="statuspage_server"):
        targets, _used, _seen = statuspage_server._load_hub_targets(reg_path)

    assert [t.slug for t in targets] == ["local-repo", "media-repo"]
    assert any("network_mount_unavailable" in rec.getMessage() for rec in caplog.records)
    persisted = json.loads(reg_path.read_text(encoding="utf-8"))
    assert [r["repo_path"] for r in persisted["repos"]] == [str(local_repo), nfs_repo]


def test_reachable_nfs_mount_is_loaded_normally(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """When a mounted NFS server is reachable, _load_hub_targets loads and validates it normally."""
    srv, port = _start_tcp_listener()
    try:
        nfs_dir = tmp_path / "nfs-share"
        repo = nfs_dir / "project-a"
        _init_git_repo(repo)

        mounts_file = tmp_path / "proc_mounts"
        mounts_file.write_text(
            f"/dev/sda1 / ext4 rw 0 0\n127.0.0.1:/ {nfs_dir.resolve()} nfs4 rw,port={port} 0 0\n",
            encoding="utf-8",
        )
        monkeypatch.setattr(network_mounts, "PROC_MOUNTS_PATH", mounts_file)

        reg_path = tmp_path / "repos.json"
        reg_path.write_text(
            json.dumps({"repos": [{"label": "project-a", "repo_path": str(repo)}]}),
            encoding="utf-8",
        )

        targets, _used, _seen = statuspage_server._load_hub_targets(reg_path)
        assert [t.slug for t in targets] == ["project-a"]
        assert statuspage_server._classify_repo_root(repo.resolve()) == "valid"
    finally:
        srv.close()


def test_http_repos_json_preserves_unreachable_nfs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """GET /repos.json returns 200 and preserves unreachable NFS entries without pruning."""
    server, stop_event, thread, _local_repo, _reg_path = _start_hub_with_unreachable_nfs(tmp_path, monkeypatch)
    try:
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        conn.request("GET", "/repos.json")
        resp = conn.getresponse()
        body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 200
        assert [r["slug"] for r in body["repos"]] == ["local-repo", "media-repo"]
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_http_post_repos_rejects_unreachable_nfs_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """POST /api/repos rejects a path on an unreachable NFS mount with 400 without touching NFS."""
    server, stop_event, thread, _local_repo, _reg_path = _start_hub_with_unreachable_nfs(tmp_path, monkeypatch)
    try:
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        payload = json.dumps({"repo_path": "/mnt/nfs/mediaserver/another-repo"}).encode("utf-8")
        conn.request("POST", "/api/repos", body=payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        err_body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 400
        assert "network mount unavailable" in err_body["error"]
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_http_post_repos_rejects_symlink_into_unreachable_nfs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """POST /api/repos rejects a local symlink pointing into an unreachable NFS mount before resolve()."""
    server, stop_event, thread, _local_repo, _reg_path = _start_hub_with_unreachable_nfs(tmp_path, monkeypatch)
    try:
        nfs_symlink = tmp_path / "symlink-to-nfs"
        nfs_symlink.symlink_to("/mnt/nfs/mediaserver/symlink-target")
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        sym_payload = json.dumps({"repo_path": str(nfs_symlink)}).encode("utf-8")
        conn.request("POST", "/api/repos", body=sym_payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        sym_err = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 400
        assert "network mount unavailable" in sym_err["error"]
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_http_refresh_returns_503_for_unreachable_nfs_target(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """POST /r/<slug>/refresh fails fast with HTTP 503 when target sits on an unreachable NFS mount."""
    server, stop_event, thread, _local_repo, _reg_path = _start_hub_with_unreachable_nfs(tmp_path, monkeypatch)
    try:
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        conn.request("POST", "/r/media-repo/refresh", body=b"{}", headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        ref_body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 503
        assert ref_body["ok"] is False
        assert "network mount unavailable" in ref_body["detail"]
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_http_status_json_returns_503_for_unreachable_nfs_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """GET /r/<slug>/status.json fails fast with HTTP 503 for an unreachable NFS output directory."""
    server, stop_event, thread, _local_repo, _reg_path = _start_hub_with_unreachable_nfs(tmp_path, monkeypatch)
    try:
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        conn.request("GET", "/r/media-repo/status.json")
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 503
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_watch_targets_skips_unreachable_nfs_without_hanging(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """watch_targets polls local targets while skipping unreachable NFS targets without stat()."""
    local_repo = tmp_path / "local-repo"
    _init_git_repo(local_repo)
    local_out = tmp_path / "out-local"
    local_out.mkdir()
    local_target = statuspage_server.RepoTarget(
        slug="local-repo", label="local-repo", repo_path=local_repo.resolve(), out_dir=local_out.resolve()
    )
    nfs_target = statuspage_server.RepoTarget(
        slug="nfs-repo",
        label="nfs-repo",
        repo_path=Path("/mnt/nfs/mediaserver/repo"),
        out_dir=Path("/mnt/nfs/mediaserver/repo/.pi/tmp/statuspage"),
    )
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)

    stop_watch = threading.Event()
    wt_thread = threading.Thread(
        target=statuspage_server.watch_targets,
        args=([local_target, nfs_target],),
        kwargs={"watch_interval": 0.05, "debounce": 0.05, "stop_event": stop_watch, "single_repo": False},
        daemon=True,
    )
    wt_thread.start()
    time.sleep(0.18)
    stop_watch.set()
    wt_thread.join(timeout=2)
    assert not wt_thread.is_alive()


def test_auto_refresh_skips_unreachable_nfs_and_refreshes_local(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """AutoRefreshManager.run_cycle skips unreachable NFS targets and still refreshes local targets."""
    local_repo = tmp_path / "local-repo"
    _init_git_repo(local_repo)
    local_out = tmp_path / "out-local"
    local_out.mkdir()
    local_target = statuspage_server.RepoTarget(
        slug="local-repo", label="local-repo", repo_path=local_repo.resolve(), out_dir=local_out.resolve()
    )
    nfs_target = statuspage_server.RepoTarget(
        slug="nfs-repo",
        label="nfs-repo",
        repo_path=Path("/mnt/nfs/mediaserver/repo"),
        out_dir=Path("/mnt/nfs/mediaserver/repo/.pi/tmp/statuspage"),
    )
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)

    regenerated: list[str] = []

    def fake_regenerate(target: Any, **_kw: Any) -> tuple[int, str, str]:
        regenerated.append(target.slug)
        return 0, "ok", "2026-01-01T00:00:00+00:00"

    monkeypatch.setattr(statuspage_server, "regenerate_target", fake_regenerate)

    stop_srv = threading.Event()
    server = statuspage_server.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        statuspage_server.StatusPageHandler,
        targets=[local_target, nfs_target],
        multi_repo=True,
        stop_event=stop_srv,
        hub_mode=True,
        usage_db_path=tmp_path / "usage.db",
        usage_sessions_dir=tmp_path / "sessions",
        auto_refresh=statuspage_server.AutoRefreshManager(fixed_interval_minutes=10),
    )
    try:
        server.auto_refresh.run_cycle(server)
        assert regenerated == ["local-repo"]
        assert server.auto_refresh.snapshot()["last_error"] == ""
    finally:
        stop_srv.set()
        server.server_close()


def test_local_checkout_with_unreachable_git_symlink_is_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A local checkout whose .git is a symlink to an unreachable NFS share is classified unavailable."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    repo = tmp_path / "git-sym-repo"
    repo.mkdir()
    (repo / ".git").symlink_to("/mnt/nfs/mediaserver/ext.git")

    assert statuspage_server._classify_repo_root(repo) == "network_unavailable"
    target = statuspage_server.RepoTarget(slug="git-sym", label="git-sym", repo_path=repo, out_dir=tmp_path / "out")
    assert statuspage_server._target_unavailable_mount(target) is not None


def test_local_checkout_with_unreachable_gitfile_is_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A local checkout whose .git gitfile points to an unreachable NFS share is classified unavailable."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    repo = tmp_path / "gitfile-repo"
    repo.mkdir()
    (repo / ".git").write_text("gitdir: /mnt/nfs/mediaserver/worktree.git\n", encoding="utf-8")

    assert statuspage_server._classify_repo_root(repo) == "network_unavailable"
    target = statuspage_server.RepoTarget(slug="gitfile", label="gitfile", repo_path=repo, out_dir=tmp_path / "out")
    assert statuspage_server._target_unavailable_mount(target) is not None


def test_local_checkout_with_unreachable_pi_symlink_does_not_hang_hub_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A local repo whose .pi dir points to dead NFS loads in _load_hub_targets without touching NFS."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    repo = tmp_path / "pi-sym-repo"
    _init_git_repo(repo)
    (repo / ".pi").symlink_to("/mnt/nfs/mediaserver/dot-pi")
    reg_path = tmp_path / "repos.json"
    reg_path.write_text(json.dumps({"repos": [{"label": "pi-sym-repo", "repo_path": str(repo)}]}), encoding="utf-8")

    targets, _used, _seen = statuspage_server._load_hub_targets(reg_path)
    assert [t.slug for t in targets] == ["pi-sym-repo"]


def test_hub_build_targets_skips_unreachable_cli_repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """In hub mode, an unreachable CLI --repo-dir is skipped without aborting healthy registry repos."""
    local_repo = tmp_path / "local-repo"
    _init_git_repo(local_repo)
    reg_path = tmp_path / "repos.json"
    reg_path.write_text(
        json.dumps({
            "repos": [
                {"label": "local-repo", "repo_path": str(local_repo), "out_dir": str(tmp_path / "out-local")},
                {"label": "nfs-repo", "repo_path": "/mnt/nfs/mediaserver/saved-repo"},
            ]
        }),
        encoding="utf-8",
    )
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)

    parser = statuspage_server.build_parser()
    args = parser.parse_args(["--hub", "--registry", str(reg_path), "--repo-dir", "/mnt/nfs/mediaserver/cli-repo"])
    targets, multi = statuspage_server.build_targets(args)
    assert multi is True
    assert [t.slug for t in targets] == ["local-repo", "nfs-repo"]


def test_hub_server_binds_promptly_with_unreachable_nfs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Hub server binds and serves GET /api/health in <1s when repos.json contains an unreachable NFS repo."""
    t0 = time.monotonic()
    server, stop_event, thread, _local_repo, _reg_path = _start_hub_with_unreachable_nfs(tmp_path, monkeypatch)
    try:
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=2)
        conn.request("GET", "/api/health")
        resp = conn.getresponse()
        health = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 200
        assert health["status"] == "ok"
        assert health["repos"] == 2
        assert (time.monotonic() - t0) < 1.0
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


# ── usage_db.py and statuspage.py guards ─────────────────────────────────


def test_usage_db_default_coms_dirs_skips_unreachable_nfs_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """usage_db.default_coms_dirs skips unreachable NFS project roots without calling os.open()."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    dirs = usage_db.default_coms_dirs(extra_project_roots=["/mnt/nfs/mediaserver/my-repo"])
    assert all(not str(d).startswith("/mnt/nfs/mediaserver") for d in dirs)


def test_usage_db_coms_slug_walk_skips_unreachable_nfs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """usage_db._resolve_existing_path_from_coms_slug does not stat unreachable NFS mountpoints."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    assert usage_db._resolve_existing_path_from_coms_slug("mnt__nfs__mediaserver__my-repo") is None


def test_usage_db_path_is_inside_sandbox_skips_unreachable_nfs_resolve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """usage_db._path_is_inside_sandbox avoids Path.resolve() on unreachable NFS paths."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    assert usage_db._path_is_inside_sandbox("/mnt/nfs/mediaserver/my-repo", tmp_path / "sb") is False


def test_usage_db_skips_unreachable_explicit_peers_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """usage_db._load_coms_peer_records skips unreachable NFS peers directories without stat()."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    assert usage_db._load_coms_peer_records(Path("/mnt/nfs/mediaserver/coms/peers")) == []


def test_usage_db_skips_unreachable_projects_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """usage_db._load_supervised_registry_entries skips unreachable NFS projects directories without stat()."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    assert usage_db._load_supervised_registry_entries(Path("/mnt/nfs/mediaserver/coms"), set()) == []


def test_statuspage_safe_resolve_path_avoids_resolve_on_unreachable_nfs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """statuspage._safe_resolve_path returns a lexical Path without calling resolve() on unreachable NFS."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    assert statuspage_mod._safe_resolve_path("/mnt/nfs/mediaserver/repo") == Path("/mnt/nfs/mediaserver/repo")


def test_statuspage_match_peers_to_prs_skips_stat_on_unreachable_nfs_cwd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """statuspage.match_peers_to_prs skips exists()/resolve() for peers whose cwd is on unreachable NFS."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    peers = [{"name": "nfs-peer", "cwd": "/mnt/nfs/mediaserver/repo", "branch": "", "purpose": ""}]
    statuspage_mod.match_peers_to_prs(peers, [], "/tmp", worktrees_data={"isGitRepo": True, "worktrees": []})
    assert peers[0]["branch"] == ""


def test_statuspage_cli_aborts_on_unreachable_repo_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """statuspage.main exits 1 cleanly when --repo-path is on an unreachable NFS mount."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    rc = statuspage_mod.main(["--repo-path", "/mnt/nfs/mediaserver/repo"])
    assert rc == 1
    assert "network mount unavailable" in capsys.readouterr().err


def test_statuspage_cli_aborts_on_unreachable_default_output_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """statuspage.main exits 1 cleanly when default <repo>/.pi points to an unreachable NFS mount."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    repo = tmp_path / "pi-sym-repo"
    _init_git_repo(repo)
    (repo / ".pi").symlink_to("/mnt/nfs/mediaserver/dot-pi")
    rc = statuspage_mod.main(["--repo-path", str(repo)])
    assert rc == 1
    assert "network mount unavailable" in capsys.readouterr().err


def test_statuspage_cli_aborts_on_unreachable_config_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """statuspage.main exits 1 cleanly when --config points to an unreachable NFS mount."""
    _mock_unreachable_nfs_mounts(tmp_path, monkeypatch)
    _install_nfs_traps(monkeypatch)
    repo = tmp_path / "clean-repo"
    _init_git_repo(repo)
    rc = statuspage_mod.main(["--repo-path", str(repo), "--config", "/mnt/nfs/mediaserver/work-status.json"])
    assert rc == 1
    assert "network mount unavailable" in capsys.readouterr().err
