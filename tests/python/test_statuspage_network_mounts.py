"""Focused unit tests for /proc/mounts network-FS detection and Status Page NFS bypass (#1817)."""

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


# ── /proc/mounts parsing & endpoint extraction ───────────────────────────


def test_parse_proc_mounts_ipv4_ipv6_cifs_escapes_and_precedence() -> None:
    """Parses NFSv4 IPv4/IPv6, CIFS, octal escapes, stacked mounts, and longest-prefix precedence."""
    proc_text = "\n".join([
        "/dev/nvme0n1p2 / ext4 rw,relatime 0 0",
        "systemd-1 /mnt/nfs/mediaserver autofs rw,fd=50 0 0",
        "192.168.10.44:/ /mnt/nfs/mediaserver nfs4 rw,vers=4.2,addr=192.168.10.44 0 0",
        "[fd00::1]:/export/code /mnt/ipv6 nfs4 rw 0 0",
        "//192.168.10.50/share /mnt/my\\040nas\\134040\\011tab cifs rw,port=1445 0 0",
        "user@host:/remote /mnt/sshfs fuse.sshfs rw 0 0",
    ])
    entries = network_mounts.parse_proc_mounts(proc_text)

    # Longest-prefix ordering: deeper mountpoints precede "/".
    mountpoints = [e.mountpoint for e in entries]
    assert mountpoints[-1] == "/"

    # Stacked autofs + nfs4 at the exact same mountpoint resolves to active nfs4.
    media = next(e for e in entries if e.mountpoint == "/mnt/nfs/mediaserver")
    assert media.fstype == "nfs4"
    assert media.is_network is True
    assert network_mounts.extract_nfs_endpoint(media.to_network_mount()) == ("192.168.10.44", 2049)

    # Bracketed IPv6 NFSv4.
    ipv6 = next(e for e in entries if e.mountpoint == "/mnt/ipv6")
    assert network_mounts.extract_nfs_endpoint(ipv6.to_network_mount()) == ("fd00::1", 2049)

    # Single-pass octal decoding: \040 -> space, \134040 -> literal "\040", \011 -> tab.
    cifs = next(e for e in entries if e.fstype == "cifs")
    assert cifs.mountpoint == "/mnt/my nas\\040\ttab"
    assert network_mounts.extract_cifs_endpoint(cifs.to_network_mount()) == ("192.168.10.50", 1445)

    # Prefix boundary safety: /mnt/nfs/mediaserver2 must resolve to "/" (local), not mediaserver.
    assert network_mounts.find_network_mount("/mnt/nfs/mediaserver/repo", mounts=entries) is not None
    assert network_mounts.find_network_mount("/mnt/nfs/mediaserver", mounts=entries) is not None
    assert network_mounts.find_network_mount("/mnt/nfs/mediaserver2/repo", mounts=entries) is None
    assert network_mounts.find_network_mount("/home/user/local-repo", mounts=entries) is None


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
    """Local direct, chained, and relative symlinks into an NFS mount are caught before touching NFS."""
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


# ── Reachability probes & TTL cache ──────────────────────────────────────


def test_tcp_reachability_probe_and_ttl_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    """TCP reachability returns True for listening port, False for closed port, and caches per TTL."""
    srv, port = _start_tcp_listener()
    try:
        mount = network_mounts.NetworkMount(
            mountpoint="/mnt/nfs/live",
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

    network_mounts.clear_caches()
    # Port is now closed -> probe returns False quickly.
    assert network_mounts.is_network_mount_reachable(mount, tcp_timeout=0.2, cache_ttl=30.0) is False


def test_fuse_subprocess_probe_timeout_returns_without_blocking(monkeypatch: pytest.MonkeyPatch) -> None:
    """Timed-out FUSE subprocess probe kills child and returns False immediately without blocking on wait()."""
    mount = network_mounts.NetworkMount(
        mountpoint="/mnt/sshfs/slow",
        fstype="fuse.sshfs",
        source="user@remote:/data",
    )

    killed: list[bool] = []
    reaped: list[bool] = []

    class FakeHangingPopen:
        def __init__(self, *_args: Any, **kwargs: Any) -> None:
            assert kwargs.get("start_new_session") is True

        def wait(self, timeout: float | None = None) -> int:
            if timeout is not None:
                raise subprocess.TimeoutExpired(cmd="fake", timeout=timeout)
            reaped.append(True)
            return -9

        def kill(self) -> None:
            killed.append(True)

    monkeypatch.setattr(network_mounts.subprocess, "Popen", FakeHangingPopen)

    t0 = time.monotonic()
    reachable = network_mounts.is_network_mount_reachable(mount, subprocess_timeout=0.2, cache_ttl=0.0)
    elapsed = time.monotonic() - t0
    assert reachable is False
    assert killed == [True]
    assert elapsed < 1.0


# ── statuspage_server.py integration ─────────────────────────────────────


def test_load_hub_targets_bypasses_unreachable_nfs_without_stat_or_pruning(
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

    fake_mount = network_mounts.NetworkMount("/mnt/nfs/mediaserver", "nfs4", "192.168.10.44:/")

    def fake_unavail(path: Path | str, **_kwargs: Any) -> Any | None:
        s = os.fspath(path)
        return fake_mount if s.startswith("/mnt/nfs/mediaserver") else None

    monkeypatch.setattr(network_mounts, "get_unreachable_network_mount", fake_unavail)

    real_stat = os.stat
    real_resolve = Path.resolve

    def trap_stat(path: Any, *args: Any, **kwargs: Any) -> Any:
        if str(path).startswith("/mnt/nfs/mediaserver"):
            raise AssertionError(f"os.stat touched unreachable NFS path: {path}")
        return real_stat(path, *args, **kwargs)

    def trap_resolve(self: Path, *args: Any, **kwargs: Any) -> Path:
        if str(self).startswith("/mnt/nfs/mediaserver"):
            raise AssertionError(f"Path.resolve touched unreachable NFS path: {self}")
        return real_resolve(self, *args, **kwargs)

    monkeypatch.setattr(os, "stat", trap_stat)
    monkeypatch.setattr(Path, "resolve", trap_resolve)

    with caplog.at_level(logging.WARNING, logger="statuspage_server"):
        targets, _used, _seen = statuspage_server._load_hub_targets(reg_path)

    assert [t.slug for t in targets] == ["local-repo", "media-repo"]
    assert any("network_mount_unavailable" in rec.getMessage() for rec in caplog.records)

    # Registry entry is preserved untouched.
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


def test_http_server_preserves_unreachable_nfs_rejects_post_and_serves_503(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hub GET /repos.json preserves unreachable NFS, POST /api/repos rejects cleanly, /refresh returns 503."""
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

    fake_mount = network_mounts.NetworkMount("/mnt/nfs/mediaserver", "nfs4", "192.168.10.44:/")
    monkeypatch.setattr(
        network_mounts,
        "get_unreachable_network_mount",
        lambda path, **_kw: fake_mount if str(path).startswith("/mnt/nfs/mediaserver") else None,
    )

    real_stat = os.stat
    monkeypatch.setattr(
        os,
        "stat",
        lambda p, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"stat on NFS: {p}"))
            if str(p).startswith("/mnt/nfs/mediaserver")
            else real_stat(p, *a, **k)
        ),
    )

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
    port = server.server_port
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # GET /repos.json must return 200 with both repos and NOT prune NFS entry.
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/repos.json")
        resp = conn.getresponse()
        body = json.loads(resp.read().decode("utf-8"))
        assert resp.status == 200
        assert [r["slug"] for r in body["repos"]] == ["local-repo", "media-repo"]

        # POST /api/repos for an unreachable NFS path must return 400 cleanly without hanging.
        payload = json.dumps({"repo_path": "/mnt/nfs/mediaserver/another-repo"}).encode("utf-8")
        conn.request("POST", "/api/repos", body=payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        err_body = json.loads(resp.read().decode("utf-8"))
        assert resp.status == 400
        assert "network mount unavailable" in err_body["error"]

        # POST /api/repos for a local symlink pointing into an unreachable NFS mount is also rejected before resolve().
        nfs_symlink = tmp_path / "symlink-to-nfs"
        nfs_symlink.symlink_to("/mnt/nfs/mediaserver/symlink-target")
        mounts_file = tmp_path / "proc_mounts"
        mounts_file.write_text(
            "/dev/sda1 / ext4 rw 0 0\n192.0.2.1:/ /mnt/nfs/mediaserver nfs4 rw 0 0\n",
            encoding="utf-8",
        )
        monkeypatch.undo()
        network_mounts.clear_caches()
        monkeypatch.setattr(network_mounts, "PROC_MOUNTS_PATH", mounts_file)
        monkeypatch.setattr(network_mounts, "_probe_tcp", lambda _h, _p, _t: False)
        real_resolve = Path.resolve
        monkeypatch.setattr(
            Path,
            "resolve",
            lambda self, *a, **k: (
                (_ for _ in ()).throw(AssertionError(f"resolve on NFS symlink: {self}"))
                if self == nfs_symlink or str(self).startswith("/mnt/nfs/mediaserver")
                else real_resolve(self, *a, **k)
            ),
        )
        sym_payload = json.dumps({"repo_path": str(nfs_symlink)}).encode("utf-8")
        conn.request("POST", "/api/repos", body=sym_payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        sym_err = json.loads(resp.read().decode("utf-8"))
        assert resp.status == 400
        assert "network mount unavailable" in sym_err["error"]

        # POST /r/media-repo/refresh must fail fast with 503.
        conn.request("POST", "/r/media-repo/refresh", body=b"{}", headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        ref_body = json.loads(resp.read().decode("utf-8"))
        assert resp.status == 503
        assert ref_body["ok"] is False
        assert "network mount unavailable" in ref_body["detail"]

        # GET /r/media-repo/status.json must return 503 without hanging.
        conn.request("GET", "/r/media-repo/status.json")
        resp = conn.getresponse()
        resp.read()
        assert resp.status == 503
        conn.close()
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_watch_targets_and_auto_refresh_skip_unreachable_nfs_without_hanging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """watch_targets and AutoRefreshManager.run_cycle skip unreachable NFS targets while refreshing local ones."""
    local_repo = tmp_path / "local-repo"
    _init_git_repo(local_repo)
    local_out = tmp_path / "out-local"
    local_out.mkdir()

    local_target = statuspage_server.RepoTarget(
        slug="local-repo",
        label="local-repo",
        repo_path=local_repo.resolve(),
        out_dir=local_out.resolve(),
    )
    nfs_target = statuspage_server.RepoTarget(
        slug="nfs-repo",
        label="nfs-repo",
        repo_path=Path("/mnt/nfs/mediaserver/repo"),
        out_dir=Path("/mnt/nfs/mediaserver/repo/.pi/tmp/statuspage"),
    )

    fake_mount = network_mounts.NetworkMount("/mnt/nfs/mediaserver", "nfs4", "192.168.10.44:/")
    monkeypatch.setattr(
        network_mounts,
        "get_unreachable_network_mount",
        lambda path, **_kw: fake_mount if str(path).startswith("/mnt/nfs/mediaserver") else None,
    )

    real_stat = os.stat
    monkeypatch.setattr(
        os,
        "stat",
        lambda p, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"stat on NFS: {p}"))
            if str(p).startswith("/mnt/nfs/mediaserver")
            else real_stat(p, *a, **k)
        ),
    )

    # 1. watch_targets runs multiple ticks without touching NFS.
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

    # 2. AutoRefreshManager.run_cycle skips nfs_target and refreshes local_target.
    regenerated: list[str] = []

    def fake_regenerate(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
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


# ── usage_db.py and statuspage.py guards ─────────────────────────────────


def test_usage_db_skips_unreachable_nfs_in_project_settings_and_coms_slug_walk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """usage_db skips unreachable NFS paths in default_coms_dirs, COMS slug walk, and sandbox check."""
    fake_mount = network_mounts.NetworkMount("/mnt/nfs/mediaserver", "nfs4", "192.168.10.44:/")
    monkeypatch.setattr(
        network_mounts,
        "get_unreachable_network_mount",
        lambda path, **_kw: fake_mount if str(path).startswith("/mnt/nfs/mediaserver") else None,
    )

    real_open = os.open
    real_stat = os.stat
    monkeypatch.setattr(
        os,
        "open",
        lambda p, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"os.open on NFS: {p}"))
            if str(p).startswith("/mnt/nfs/mediaserver")
            else real_open(p, *a, **k)
        ),
    )
    monkeypatch.setattr(
        os,
        "stat",
        lambda p, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"os.stat on NFS: {p}"))
            if str(p).startswith("/mnt/nfs/mediaserver")
            else real_stat(p, *a, **k)
        ),
    )

    dirs = usage_db.default_coms_dirs(extra_project_roots=["/mnt/nfs/mediaserver/my-repo"])
    assert all(not str(d).startswith("/mnt/nfs/mediaserver") for d in dirs)

    assert usage_db._resolve_existing_path_from_coms_slug("mnt__nfs__mediaserver__my-repo") is None
    assert usage_db._path_is_inside_sandbox("/mnt/nfs/mediaserver/my-repo", tmp_path / "sb") is False


def test_statuspage_skips_unreachable_nfs_peer_cwd_and_cli_repo_path(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """statuspage.py guards _safe_resolve_path, match_peers_to_prs, and CLI --repo-path on unreachable NFS."""
    fake_mount = network_mounts.NetworkMount("/mnt/nfs/mediaserver", "nfs4", "192.168.10.44:/")
    monkeypatch.setattr(
        network_mounts,
        "get_unreachable_network_mount",
        lambda path, **_kw: fake_mount if str(path).startswith("/mnt/nfs/mediaserver") else None,
    )

    real_resolve = Path.resolve
    real_stat = os.stat
    monkeypatch.setattr(
        Path,
        "resolve",
        lambda self, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"resolve on NFS: {self}"))
            if str(self).startswith("/mnt/nfs/mediaserver")
            else real_resolve(self, *a, **k)
        ),
    )
    monkeypatch.setattr(
        os,
        "stat",
        lambda p, *a, **k: (
            (_ for _ in ()).throw(AssertionError(f"stat on NFS: {p}"))
            if str(p).startswith("/mnt/nfs/mediaserver")
            else real_stat(p, *a, **k)
        ),
    )

    assert statuspage_mod._safe_resolve_path("/mnt/nfs/mediaserver/repo") == Path("/mnt/nfs/mediaserver/repo")

    peers = [{"name": "nfs-peer", "cwd": "/mnt/nfs/mediaserver/repo", "branch": "", "purpose": ""}]
    statuspage_mod.match_peers_to_prs(peers, [], "/tmp", worktrees_data={"isGitRepo": True, "worktrees": []})
    assert peers[0]["branch"] == ""

    rc = statuspage_mod.main(["--repo-path", "/mnt/nfs/mediaserver/repo"])
    assert rc == 1
    assert "network mount unavailable" in capsys.readouterr().err
