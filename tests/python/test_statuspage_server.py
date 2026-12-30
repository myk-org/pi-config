"""Focused tests for statuspage_server.py & statuspage.py LAN URL resolution (#1816)."""

from __future__ import annotations

import contextlib
import http.client
import importlib.util
import json
import os
import re
import subprocess
import sys
import threading
from collections.abc import Generator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
STATUSPAGE_DIR = REPO_ROOT / "scripts" / "statuspage"


def _load_module(name: str, path: Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


sp = _load_module("statuspage_lan_test_sp", STATUSPAGE_DIR / "statuspage.py")
sp_srv = _load_module("statuspage_lan_test_srv", STATUSPAGE_DIR / "statuspage_server.py")


def test_resolve_lan_ipv4_prefers_non_link_local_over_169_254() -> None:
    ip = sp_srv.resolve_lan_ipv4(["127.0.0.1", "169.254.10.5", "192.168.1.42"])
    assert ip == "192.168.1.42"


def test_resolve_lan_ipv4_falls_back_to_link_local_when_only_169_254_present() -> None:
    ip = sp_srv.resolve_lan_ipv4(["127.0.0.1", "169.254.10.5"])
    assert ip == "169.254.10.5"


def test_resolve_lan_ipv4_returns_none_when_only_loopback_present() -> None:
    assert sp_srv.resolve_lan_ipv4(["127.0.0.1", "0.0.0.0"]) is None


def test_format_local_url_host_keeps_wildcard_on_loopback_for_probes() -> None:
    assert sp_srv._format_local_url_host("0.0.0.0") == "127.0.0.1"
    assert sp_srv._format_local_url_host("::") == "[::1]"


def test_resolve_reachable_url_uses_loopback_for_loopback_bind() -> None:
    assert sp_srv.resolve_reachable_url("127.0.0.1", 47145, lan_ipv4="192.168.1.42") == "http://127.0.0.1:47145"


def test_resolve_reachable_url_uses_lan_ip_for_wildcard_bind() -> None:
    assert (
        sp_srv.resolve_reachable_url("0.0.0.0", 47145, path="/?repo=demo", lan_ipv4="192.168.1.42")
        == "http://192.168.1.42:47145/?repo=demo"
    )


def test_resolve_reachable_url_uses_concrete_ip_bind_verbatim() -> None:
    assert sp_srv.resolve_reachable_url("192.168.99.7", 47145, lan_ipv4="192.168.1.42") == "http://192.168.99.7:47145"


def test_resolve_reachable_url_falls_back_to_loopback_when_no_lan_exists() -> None:
    assert sp_srv.resolve_reachable_url("0.0.0.0", 47145, lan_ipv4=None) == "http://127.0.0.1:47145"


def test_resolve_reachable_url_falls_back_to_ipv6_loopback_for_ipv6_wildcard_without_lan() -> None:
    assert sp_srv.resolve_reachable_url("::", 47145, lan_ipv4=None) == "http://[::1]:47145"


def test_write_lockfile_records_lan_url_for_wildcard_bind(tmp_path: Path) -> None:
    lock_path = tmp_path / "statuspage-server.lock"
    sp_srv.write_lockfile(lock_path, 47145, hub=True, bind="0.0.0.0", lan_ipv4="10.20.30.25")
    data = json.loads(lock_path.read_text(encoding="utf-8"))
    assert data["bind"] == "0.0.0.0"
    assert data["url"] == "http://10.20.30.25:47145"


def test_write_lockfile_falls_back_to_loopback_when_no_lan_exists(tmp_path: Path) -> None:
    lock_path = tmp_path / "statuspage-server.lock"
    sp_srv.write_lockfile(lock_path, 47145, hub=True, bind="0.0.0.0", lan_ipv4=None)
    data = json.loads(lock_path.read_text(encoding="utf-8"))
    assert data["url"] == "http://127.0.0.1:47145"


def test_collect_daemons_uses_lan_url_from_pidash_api(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    monkeypatch.setattr(
        sp,
        "_fetch_pidash_json",
        lambda _path: {
            "lanHost": "10.20.30.25",
            "pidash": {
                "running": True,
                "healthy": True,
                "port": 19190,
                "bind": "0.0.0.0",
                "url": "http://10.20.30.25:19190",
            },
            "pidiff": {
                "running": True,
                "healthy": True,
                "port": 19290,
                "bind": "0.0.0.0",
                "url": "http://10.20.30.25:19290",
            },
        },
    )
    daemons = sp.collect_daemons(str(repo_dir))
    assert daemons is not None
    assert daemons["pidash"]["url"] == "http://10.20.30.25:19190"
    assert daemons["pidiff"]["url"] == "http://10.20.30.25:19290"


def test_collect_daemons_pidiff_lockfile_resolves_wildcard_with_lan_host(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_pi_ws_env(monkeypatch, tmp_path)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    pidiff_srv = _FakePidiffServer(bind="0.0.0.0").start()
    try:
        pidiff_srv.write_lockfile(tmp_path / ".pi" / "pidiff-server.lock")
        monkeypatch.setattr(
            sp,
            "_fetch_pidash_json",
            lambda _path: {
                "lanHost": "10.20.30.25",
                "pidash": {"running": True, "healthy": True, "port": 19190, "bind": "0.0.0.0"},
                "pidiff": {"running": False, "healthy": False, "port": None, "bind": "0.0.0.0"},
            },
        )
        daemons = sp.collect_daemons(str(repo_dir))
    finally:
        pidiff_srv.stop()
    assert daemons is not None
    assert daemons["pidiff"]["running"] is True
    assert daemons["pidiff"]["port"] == pidiff_srv.port
    assert daemons["pidiff"]["url"] == f"http://10.20.30.25:{pidiff_srv.port}"


def _eval_rewrite_url(raw_url: str, port: int, bind: str, browser_host: str) -> str:
    html = (STATUSPAGE_DIR / "statuspage.html").read_text(encoding="utf-8")
    start = html.index("function normalizeHostForCheck(")
    end = html.index("function ", html.index("function rewriteLoopbackDaemonUrl(") + 1)
    helper_js = html[start:end]
    harness = (
        f"global.window = {{ location: {{ hostname: {json.dumps(browser_host)} }} }};\n"
        f"{helper_js}\n"
        f"process.stdout.write(rewriteLoopbackDaemonUrl({json.dumps(raw_url)}, {port}, {json.dumps(bind)}));\n"
    )
    proc = subprocess.run(["node", "-e", harness], text=True, capture_output=True, check=True, timeout=10)
    return proc.stdout


def test_statuspage_html_preserves_lan_url_for_wildcard_bind_on_localhost_browser() -> None:
    out = _eval_rewrite_url("http://10.20.30.25:19190", 19190, "0.0.0.0", "localhost")
    assert out == "http://10.20.30.25:19190"


def test_statuspage_html_honors_remote_browser_host_for_wildcard_bind() -> None:
    out = _eval_rewrite_url("http://10.20.30.25:19190", 19190, "0.0.0.0", "100.64.2.3")
    assert out == "http://100.64.2.3:19190"


def test_candidate_probe_hosts_includes_loopback_when_bind_is_concrete_ip(tmp_path: Path) -> None:
    hosts = sp_srv._candidate_probe_hosts_for_remote(47145, "10.20.30.25", lockfile_path=tmp_path / "missing.lock")
    assert hosts == ["10.20.30.25", "127.0.0.1"]


def test_candidate_probe_hosts_prefers_lockfile_bind_for_matching_port(tmp_path: Path) -> None:
    lock_path = tmp_path / "statuspage-server.lock"
    lock_path.write_text(json.dumps({"port": 47145, "bind": "127.0.0.1"}), encoding="utf-8")
    hosts = sp_srv._candidate_probe_hosts_for_remote(47145, "10.20.30.25", lockfile_path=lock_path)
    assert hosts == ["127.0.0.1", "10.20.30.25"]


def test_try_register_remote_bypasses_http_proxy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    seen_handlers: list[Any] = []

    class _FakeResp:
        def __init__(self, body: dict[str, Any]) -> None:
            self._raw = json.dumps(body).encode("utf-8")

        def read(self) -> bytes:
            return self._raw

        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *_exc: object) -> None:
            return None

    class _FakeOpener:
        def open(self, target: Any, timeout: float = 0.0) -> _FakeResp:
            assert timeout > 0
            url = target if isinstance(target, str) else target.full_url
            if url.endswith("/repos.json"):
                return _FakeResp({"hub": True})
            return _FakeResp({
                "created": True,
                "repo": {"slug": "demo"},
                "url": "http://10.20.30.25:47145/?repo=demo",
            })

    def _fake_build_opener(*handlers: Any) -> _FakeOpener:
        seen_handlers.extend(handlers)
        return _FakeOpener()

    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:9")
    monkeypatch.setattr(sp_srv, "build_opener", _fake_build_opener)

    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    handled, lines = sp_srv._try_register_remote(47145, [str(repo_dir)], bind="10.20.30.25")
    assert handled is True
    assert any("http://10.20.30.25:47145/?repo=demo" in line for line in lines)
    assert len(seen_handlers) == 1
    assert isinstance(seen_handlers[0], sp_srv.ProxyHandler)
    assert seen_handlers[0].proxies == {}


# --- pi-ws-server discovery & live-hub contracts (#1894) -------------------------------

_PI_WS_ENV_VARS = (
    "PI_WS_URL",
    "PI_WS_PORT",
    "PI_WS_BIND",
    "PI_WS_TOKEN",
    "PI_WS_LOCKFILE",
    "PI_WS_REMOTE_URL",
    "PI_WS_REMOTE_TOKEN",
)


def _isolate_pi_ws_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    """Point every pi-ws-server discovery input at an isolated temp home; returns the lockfile path."""
    for var in _PI_WS_ENV_VARS:
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    lock_path = tmp_path / "pi-ws-server.lock"
    monkeypatch.setenv("PI_WS_LOCKFILE", str(lock_path))
    return lock_path


class _FakePiWsServer:
    """Real ThreadingHTTPServer standing in for pi-ws-server /api/health|sessions|peers|agents.

    Enforces `Authorization: Bearer <token>` on every endpoint when a token is configured.
    """

    def __init__(
        self,
        *,
        token: str,
        sessions: list[dict[str, Any]],
        peers_by_project: dict[str, list[dict[str, Any]]],
        coms_peers_by_project: dict[str, list[dict[str, Any]]] | None = None,
        agents: list[dict[str, Any]] | None = None,
        subagent_sessions: list[dict[str, Any]] | None = None,
    ) -> None:
        self._token = token
        self._sessions = sessions
        self._peers_by_project = peers_by_project
        self._coms_peers_by_project = coms_peers_by_project
        self._agents = agents or []
        self._subagent_sessions = subagent_sessions or []
        self.requested_paths: list[str] = []
        self._stopped = False
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def _respond(self, status: int, body: Any) -> None:
                raw = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                if outer._token and self.headers.get("Authorization") != f"Bearer {outer._token}":
                    self._respond(401, {"error": "Bearer token required"})
                    return
                parsed = urlparse(self.path)
                outer.requested_paths.append(parsed.path)
                if parsed.path == "/api/health":
                    body: Any = outer.health
                elif parsed.path == "/api/sessions":
                    body = {"sessions": outer._sessions}
                elif parsed.path == "/api/coms/peers":
                    if outer._coms_peers_by_project is None:
                        slug = (parse_qs(parsed.query).get("project") or [""])[0]
                        body = {"peers": outer._peers_by_project.get(slug, [])}
                    else:
                        slug = (parse_qs(parsed.query).get("project") or [""])[0]
                        body = {"peers": outer._coms_peers_by_project.get(slug, [])}
                elif parsed.path == "/api/peers":
                    slug = (parse_qs(parsed.query).get("project") or [""])[0]
                    body = {"peers": outer._peers_by_project.get(slug, [])}
                elif parsed.path == "/api/agents":
                    body = {"agents": outer._agents, "subagentSessions": outer._subagent_sessions}
                else:
                    self._respond(404, {"error": "Not found"})
                    return
                self._respond(200, body)

            def log_message(self, _format: str, *_args: object) -> None:
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        self.health = {
            "status": "ok",
            "service": "pi-ws-server",
            "protocolVersion": 3,
            "port": self.port,
            "bind": "127.0.0.1",
            "sessions": len(sessions),
            "peers": sum(len(peers) for peers in peers_by_project.values()),
            "clients": 1,
            "domains": ["session"],
            "uptime": 1.0,
        }
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def start(self) -> _FakePiWsServer:
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        self.httpd.shutdown()
        self.httpd.server_close()

    def write_lockfile(self, lock_path: Path) -> None:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock_path.write_text(json.dumps({"pid": os.getpid(), "port": self.port, "bind": "0.0.0.0"}), encoding="utf-8")


class _FakePidiffServer:
    """Minimal loopback HTTP server mimicking pidiff-server /api/health."""

    def __init__(self, *, bind: str = "127.0.0.1", status: str = "ok") -> None:
        self._bind = bind
        self._status = status
        self._stopped = False
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if urlparse(self.path).path != "/api/health":
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps({"status": outer._status, "port": outer.port, "bind": outer._bind}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, _format: str, *_args: object) -> None:
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def start(self) -> _FakePidiffServer:
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        self.httpd.shutdown()
        self.httpd.server_close()

    def write_lockfile(self, lock_path: Path) -> None:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock_path.write_text(json.dumps({"pid": os.getpid(), "port": self.port, "bind": self._bind}), encoding="utf-8")


@pytest.mark.parametrize(
    "mode",
    ["lockfile", "env_port_bind", "project_settings", "global_settings", "env_url", "symlink_lockfile"],
)
def test_pi_ws_api_base_discovery(mode: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server = _FakePiWsServer(token="disc-tok", sessions=[], peers_by_project={}).start()
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    try:
        repo_arg: str | None = None
        if mode == "lockfile":
            server.write_lockfile(lock_path)
            expected = f"http://127.0.0.1:{server.port}"
        elif mode == "env_port_bind":
            monkeypatch.setenv("PI_WS_PORT", str(server.port))
            monkeypatch.setenv("PI_WS_BIND", "0.0.0.0")
            expected = f"http://127.0.0.1:{server.port}"
        elif mode == "project_settings":
            repo_dir = tmp_path / "repo"
            (repo_dir / ".pi").mkdir(parents=True)
            (repo_dir / ".pi" / "pi-config-settings.json").write_text(
                json.dumps({"pi_ws_port": server.port, "pi_ws_bind": "0.0.0.0"}), encoding="utf-8"
            )
            repo_arg = str(repo_dir)
            expected = f"http://127.0.0.1:{server.port}"
        elif mode == "global_settings":
            settings_dir = tmp_path / ".pi"
            settings_dir.mkdir()
            (settings_dir / "pi-config-settings.json").write_text(
                json.dumps({"pi_ws_port": server.port, "pi_ws_bind": "::"}), encoding="utf-8"
            )
            expected = f"http://[::1]:{server.port}"
        elif mode == "env_url":
            server.write_lockfile(lock_path)  # explicit PI_WS_URL must win over a live lockfile
            monkeypatch.setenv("PI_WS_URL", "http://127.0.0.1:19999")
            expected = "http://127.0.0.1:19999"
        else:  # symlink_lockfile
            real_lock = tmp_path / "real.lock"
            real_lock.write_text(json.dumps({"port": server.port, "bind": "0.0.0.0"}), encoding="utf-8")
            os.symlink(real_lock, lock_path)
            monkeypatch.setenv("PI_WS_PORT", "19443")
            expected = "http://127.0.0.1:19443"

        assert sp._pi_ws_target(repo_arg)[0] == expected
    finally:
        server.stop()


def test_collect_daemons_reads_live_pi_ws_health(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_WS_TOKEN", "test-token")
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: None)  # PiDash completely disabled
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    sessions = [{"sessionId": "s1", "active": True, "cwd": str(repo_dir.resolve())}]
    server = _FakePiWsServer(token="test-token", sessions=sessions, peers_by_project={}).start()
    try:
        server.write_lockfile(lock_path)
        daemons = sp.collect_daemons(str(repo_dir))
    finally:
        server.stop()

    assert daemons is not None
    ws = daemons["piWs"]
    assert ws["running"] is True
    assert ws["healthy"] is True
    assert ws["port"] == server.port
    assert ws["sessions"] == 1
    assert ws["peers"] == 0
    assert ws["clients"] == 1
    assert ws["domains"] == ["session"]
    assert ws["protocolVersion"] == 3


def test_collect_daemons_probes_pidiff_lockfile_health_without_pidash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: None)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    pidiff_srv = _FakePidiffServer(bind="127.0.0.1").start()
    try:
        pidiff_srv.write_lockfile(tmp_path / ".pi" / "pidiff-server.lock")
        daemons = sp.collect_daemons(str(repo_dir))
    finally:
        pidiff_srv.stop()

    assert daemons is not None
    pidiff = daemons["pidiff"]
    assert pidiff["running"] is True
    assert pidiff["healthy"] is True
    assert pidiff["port"] == pidiff_srv.port
    assert pidiff["bind"] == "127.0.0.1"


def test_collect_daemons_ignores_sessions_diffport_without_pidiff_lockfile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_WS_TOKEN", "test-token")
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: None)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    sessions = [{"sessionId": "s1", "active": True, "cwd": str(repo_dir.resolve()), "diffPort": 19290}]
    server = _FakePiWsServer(token="test-token", sessions=sessions, peers_by_project={}).start()
    try:
        server.write_lockfile(lock_path)
        daemons = sp.collect_daemons(str(repo_dir))
    finally:
        server.stop()

    assert daemons is not None
    assert "pidiff" not in daemons


@pytest.mark.parametrize("breakage", ["stopped", "wrong_token"])
def test_collect_daemons_falls_back_to_pidash_when_pi_ws_unavailable(
    breakage: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    pidash_payload = {
        "piWs": {"running": True, "healthy": True, "port": 19192, "bind": "127.0.0.1"},
    }
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: pidash_payload)
    server = _FakePiWsServer(token="test-token", sessions=[], peers_by_project={}).start()
    try:
        server.write_lockfile(lock_path)
        monkeypatch.setenv("PI_WS_TOKEN", "wrong-token" if breakage == "wrong_token" else "test-token")
        if breakage == "stopped":
            server.stop()
        daemons = sp.collect_daemons(str(repo_dir))
    finally:
        server.stop()

    assert daemons is not None
    ws = daemons["piWs"]
    assert ws["running"] is True
    assert ws["healthy"] is True
    assert ws["port"] == 19192


def test_collect_coms_peers_reads_supervised_peers_from_live_pi_ws(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_WS_TOKEN", "coms-token")
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: None)  # PiDash completely disabled
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    slugs = sp.coms_cwd_slugs(str(repo_dir))
    live_peers = [
        {
            "alive": True,
            "supervised": True,
            "cname": "native-worker",
            "project": slugs[0],
            "sessionId": "s-native",
            "status": "working",
            "branch": "feat/ws",
            "cwd": str(repo_dir),
            "model": "model-x",
            "purpose": "discord ws",
            "contextUsedPct": 42,
            "queueDepth": 1,
            "workload": {"tasks": 2, "agents": 1, "crons": 0},
            "lastSeenAt": "2026-04-18T10:00:00.000Z",
        },
        {
            "alive": True,
            "supervised": True,
            "cname": "pod-worker",
            "project": slugs[0],
            "backend": "podman",
            "machine": "pi-peer-abc123",
            "sessionId": "s-pod",
            "status": "idle",
            "branch": "main",
            "cwd": str(repo_dir),
            "workload": {},
        },
        {"alive": True, "supervised": False, "cname": "tui-peer", "project": slugs[0], "sessionId": "s-tui"},
        {"alive": False, "supervised": True, "cname": "gone-peer", "project": slugs[0], "sessionId": "s-gone"},
    ]
    peers_by_project = {slug: live_peers for slug in slugs}
    server = _FakePiWsServer(token="coms-token", sessions=[], peers_by_project=peers_by_project).start()
    try:
        server.write_lockfile(lock_path)
        peers = sp.collect_coms_peers(repo_dir)
    finally:
        server.stop()

    # Non-supervised TUIs and dead peers are filtered; working peers sort first.
    assert [p["name"] for p in peers] == ["native-worker", "pod-worker"]
    native = peers[0]
    assert native["busy"] is True  # status="working" -> busy
    assert native["session_id"] == "s-native"
    assert native["branch"] == "feat/ws"
    assert native["context_used_pct"] == 42
    assert native["workload"] == {"tasks": 2, "agents": 1, "crons": 0}
    assert "container" not in native
    pod = peers[1]
    assert pod["busy"] is False
    assert pod["container"] == "pi-peer-abc123"  # podman backend + pi-peer-* machine -> container


def test_collect_coms_peers_returns_empty_when_pi_ws_stopped(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()

    def forbid_pidash(_path: str) -> Any:
        raise AssertionError("PiDash fallback must not be called for live COMS peers")

    monkeypatch.setattr(sp, "_fetch_pidash_json", forbid_pidash)
    server = _FakePiWsServer(token="coms-token", sessions=[], peers_by_project={}).start()
    try:
        server.write_lockfile(lock_path)
        server.stop()
        peers = sp.collect_coms_peers(repo_dir)
    finally:
        server.stop()

    assert peers == []


def test_collect_coms_peers_prefers_api_coms_peers_telemetry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_WS_TOKEN", "coms-token")
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: None)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    slugs = sp.coms_cwd_slugs(str(repo_dir))
    rich_peers = [
        {
            "alive": True,
            "supervised": True,
            "cname": "rich-worker",
            "project": slugs[0],
            "sessionId": "s-rich",
            "status": "working",
            "contextUsedPct": 67,
            "queueDepth": 3,
            "container": "pi-peer-rich-123",
            "workload": {"tasks": 4, "agents": 2, "crons": 1},
        }
    ]
    server = _FakePiWsServer(
        token="coms-token",
        sessions=[],
        peers_by_project={slug: [] for slug in slugs},
        coms_peers_by_project={slug: rich_peers for slug in slugs},
    ).start()
    try:
        server.write_lockfile(lock_path)
        peers = sp.collect_coms_peers(repo_dir)
    finally:
        server.stop()

    assert [p["name"] for p in peers] == ["rich-worker"]
    assert peers[0]["context_used_pct"] == 67
    assert peers[0]["queue_depth"] == 3
    assert peers[0]["container"] == "pi-peer-rich-123"
    assert peers[0]["workload"] == {"tasks": 4, "agents": 2, "crons": 1}
    assert "/api/coms/peers" in server.requested_paths
    assert "/api/peers" not in server.requested_paths


def test_collect_coms_peers_does_not_fallback_to_api_peers_on_404(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_WS_TOKEN", "coms-token")
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: None)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    slugs = sp.coms_cwd_slugs(str(repo_dir))
    requested: list[str] = []

    def fake_fetch(path: str, **_kw: Any) -> Any:
        requested.append(path)
        return None

    monkeypatch.setattr(sp, "_fetch_pi_ws_json", fake_fetch)
    peers = sp._collect_coms_peers_from_pi_ws(slugs, repo_path=repo_dir)
    assert peers is None
    assert all(p.startswith("/api/coms/peers?") for p in requested)
    assert not any(p.startswith("/api/peers") for p in requested)
    assert not lock_path.exists()


def test_collect_coms_peers_warns_when_pi_ws_unreachable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: None)
    server = _FakePiWsServer(token="coms-token", sessions=[], peers_by_project={}).start()
    try:
        server.write_lockfile(lock_path)
        server.stop()
        with caplog.at_level("WARNING", logger="statuspage"):
            peers = sp.collect_coms_peers(repo_dir)
    finally:
        server.stop()

    assert peers == []
    assert any("/pi-ws start" in rec.getMessage() for rec in caplog.records)


def test_fetch_sessions_reads_only_from_live_pi_ws(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_WS_TOKEN", "live-token")
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    slug = sp.coms_cwd_slugs(repo_dir.resolve())[0]

    def forbid_pidash(path: str, *_a: Any, **_kw: Any) -> Any:
        raise AssertionError(f"PiDash must not be called when stopped ({path})")

    monkeypatch.setattr(sp, "_fetch_pidash_json", forbid_pidash)
    server = _FakePiWsServer(
        token="live-token",
        sessions=[{"sessionId": "s-1", "cwd": str(repo_dir.resolve()), "project": slug, "cname": "worker-1"}],
        peers_by_project={},
    ).start()
    try:
        server.write_lockfile(lock_path)
        sessions = sp._fetch_sessions_json(repo_path=repo_dir)
    finally:
        server.stop()

    assert sessions is not None and len(sessions) == 1
    assert sessions[0]["sessionId"] == "s-1"
    assert sessions[0]["active"] is True
    assert sessions[0]["comsProject"] == slug
    assert sessions[0]["comsName"] == "worker-1"


def test_collect_running_agents_reads_only_from_live_pi_ws(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_WS_TOKEN", "live-token")
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()

    def forbid_pidash(path: str, *_a: Any, **_kw: Any) -> Any:
        raise AssertionError(f"PiDash must not be called when stopped ({path})")

    monkeypatch.setattr(sp, "_fetch_pidash_json", forbid_pidash)
    server = _FakePiWsServer(
        token="live-token",
        sessions=[],
        peers_by_project={},
        agents=[
            {
                "id": "ag-1",
                "name": "python-expert",
                "agent": "python-expert",
                "mode": "async",
                "status": "running",
                "elapsedMs": 1200,
                "currentTool": "bash",
                "cwd": str(repo_dir.resolve()),
                "sessionId": "s-1",
            },
            {
                "id": "ag-other",
                "name": "other",
                "status": "running",
                "cwd": str(tmp_path / "other-repo"),
            },
        ],
    ).start()
    try:
        server.write_lockfile(lock_path)
        agents = sp.collect_running_agents(repo_dir, worktrees_data=None)
    finally:
        server.stop()

    assert [a["id"] for a in agents] == ["ag-1"]
    assert agents[0]["current_tool"] == "bash"


def test_fetch_sessions_never_falls_back_to_pidash_when_pi_ws_stopped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()

    def forbid_pidash(path: str, *_a: Any, **_kw: Any) -> Any:
        raise AssertionError(f"PiDash fallback must not be called for {path}")

    monkeypatch.setattr(sp, "_fetch_pidash_json", forbid_pidash)
    server = _FakePiWsServer(token="live-token", sessions=[], peers_by_project={}).start()
    try:
        server.write_lockfile(lock_path)
        server.stop()
        assert sp._fetch_sessions_json(repo_path=repo_dir) is None
    finally:
        server.stop()


def test_collect_running_agents_never_falls_back_to_pidash_when_pi_ws_stopped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()

    def forbid_pidash(path: str, *_a: Any, **_kw: Any) -> Any:
        raise AssertionError(f"PiDash fallback must not be called for {path}")

    monkeypatch.setattr(sp, "_fetch_pidash_json", forbid_pidash)
    server = _FakePiWsServer(token="live-token", sessions=[], peers_by_project={}).start()
    try:
        server.write_lockfile(lock_path)
        server.stop()
        assert sp.collect_running_agents(repo_dir, worktrees_data=None) == []
    finally:
        server.stop()


def test_statuspage_server_bind_default_precedence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("PI_STATUSPAGE_BIND", raising=False)
    monkeypatch.delenv("PI_WS_BIND", raising=False)
    assert sp_srv.build_parser().parse_args([]).bind == "127.0.0.1"

    global_dir = tmp_path / ".pi"
    global_dir.mkdir()
    settings_path = global_dir / "pi-config-settings.json"
    settings_path.write_text(json.dumps({"pi_ws_bind": "not-an-ip", "statuspage_bind": "100.64.1.9"}), encoding="utf-8")
    assert sp_srv.build_parser().parse_args([]).bind == "127.0.0.1"

    settings_path.write_text(json.dumps({"statuspage_bind": "100.64.1.9"}), encoding="utf-8")
    assert sp_srv.build_parser().parse_args([]).bind == "100.64.1.9"

    monkeypatch.setenv("PI_STATUSPAGE_BIND", "100.64.1.10")
    assert sp_srv.build_parser().parse_args([]).bind == "100.64.1.10"

    # Global pi_ws_bind strictly overrides PI_STATUSPAGE_BIND and retired statuspage_bind.
    settings_path.write_text(
        json.dumps({"pi_ws_bind": "100.64.1.2", "statuspage_bind": "100.64.1.9"}), encoding="utf-8"
    )
    assert sp_srv.build_parser().parse_args([]).bind == "100.64.1.2"

    # PI_WS_BIND strictly overrides global pi_ws_bind and PI_STATUSPAGE_BIND.
    monkeypatch.setenv("PI_WS_BIND", "0.0.0.0")
    assert sp_srv.build_parser().parse_args([]).bind == "0.0.0.0"
    assert sp_srv.build_parser().parse_args(["--bind", "::1"]).bind == "::1"


@pytest.mark.parametrize(
    ("raw_url", "expected"),
    [
        ("ws://127.0.0.1:19192/ws/client", "http://127.0.0.1:19192"),
        ("wss://hub.example:8443/ws/peer/", "https://hub.example:8443"),
        ("wss://hub.example:8443/sub/ws/client", "https://hub.example:8443/sub"),
        ("ws://[::1]:19555/ws/peer", "http://[::1]:19555"),
        ("http://127.0.0.1:19999/ws/client", "http://127.0.0.1:19999"),
    ],
)
def test_pi_ws_api_base_normalizes_ws_urls(
    raw_url: str, expected: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_WS_URL", raw_url)
    assert sp._pi_ws_target()[0] == expected


@pytest.mark.parametrize(
    ("env", "settings", "expected"),
    [
        ({}, {"url": "ws://192.0.2.10:19192/ws/peer", "token": "a"}, ("http://192.0.2.10:19192", "a")),
        (
            {"PI_WS_REMOTE_URL": "wss://hub.example.com/ws/peer"},
            {"url": "ws://192.0.2.10:1"},
            ("https://hub.example.com", ""),
        ),
        (
            {"PI_WS_REMOTE_TOKEN": "b", "PI_WS_TOKEN": "c"},
            {"url": "ws://192.0.2.10:1", "token": "a"},
            ("http://192.0.2.10:1", "b"),
        ),
        ({"PI_WS_TOKEN": "c"}, {"url": "ws://192.0.2.10:1"}, ("http://192.0.2.10:1", "c")),
        # The token of the remote hub goes to no other server.
        ({"PI_WS_URL": "http://192.0.2.20:2"}, {"url": "ws://192.0.2.10:1", "token": "a"}, ("http://192.0.2.20:2", "")),
        ({}, {"url": "", "token": "a"}, ("http://127.0.0.1:19192", "")),
        # Like Pi: an address that is not usable never leads to a local hub.
        ({}, {"url": "ws://[broken", "token": "a"}, ("", "a")),
        ({}, {"url": "http://192.0.2.10:1", "token": "a"}, ("", "a")),
        ({"PI_WS_REMOTE_URL": "nonsense"}, {"url": "ws://192.0.2.10:1", "token": "a"}, ("", "a")),
    ],
)
def test_pi_ws_target_uses_the_remote_hub_of_the_settings(
    env: dict[str, str], settings: dict[str, str], expected: tuple[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    for var in _PI_WS_ENV_VARS:
        monkeypatch.delenv(var, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    stored = {f"pi_ws_remote_{key}": value for key, value in settings.items()}
    monkeypatch.setattr(sp, "_unavailable_network_mount", lambda _path: None)
    # The old file next to it names another hub, and must not count.
    old = {"pi_ws_remote_url": "ws://192.0.2.99:1", "pi_ws_remote_token": "old"}
    monkeypatch.setattr(Path, "is_file", lambda _path: True)
    monkeypatch.setattr(sp, "_read_json_object", lambda path: stored if path.name.endswith(".json") else old)
    monkeypatch.setattr(sp, "_read_pi_ws_lockfile", lambda: (None, None))
    assert sp._pi_ws_target() == expected


def test_a_remote_hub_answers_for_its_own_machine(monkeypatch: pytest.MonkeyPatch) -> None:
    """PiDash is asked where the hub runs, and never about a folder of this machine."""
    monkeypatch.delenv("PI_WS_URL", raising=False)
    asked: list[str] = []

    def pidash(path: str) -> dict[str, Any]:
        asked.append(f"{sp._pidash_api_base()}{path}")
        return {"pidiff": {"running": False}}

    def no_local_lock() -> tuple[None, None]:
        raise AssertionError("the lock file of this machine says nothing about the remote hub")

    monkeypatch.setattr(sp, "_remote_hub", lambda: ("http://192.0.2.10:19192", ""))
    monkeypatch.setattr(sp, "_probe_pi_ws_health", lambda *_a: {"port": 19192, "bind": "0.0.0.0", "pidashPort": 18000})
    monkeypatch.setattr(sp, "_fetch_pidash_json", pidash)
    monkeypatch.setattr(sp, "_read_pidiff_lockfile", no_local_lock)
    sp.collect_daemons("/virtual/project")
    assert sp._fetch_pidash_worktrees("/virtual/project") is None
    assert asked == ["http://192.0.2.10:18000/api/daemons"]


def test_daemon_link_names_the_machine_of_the_remote_hub(monkeypatch: pytest.MonkeyPatch) -> None:
    health = {"port": 19192, "bind": "0.0.0.0", "pidiffPort": 19290}
    monkeypatch.delenv("PI_WS_URL", raising=False)
    monkeypatch.setattr(sp, "_remote_hub", lambda: ("http://192.0.2.10:19192", ""))
    monkeypatch.setattr(sp, "_probe_pi_ws_health", lambda *_a: health)
    monkeypatch.setattr(sp, "_probe_pidiff_health", lambda _port, _bind: {})
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda _path: None)  # PiDash is off, PiDiff is not
    monkeypatch.setattr(sp, "_read_pidiff_lockfile", lambda: (None, None))
    daemons = sp.collect_daemons("")
    assert daemons is not None
    # The page puts its own machine into a link whose bind is a wildcard.
    assert {name: (d["bind"], d["url"]) for name, d in daemons.items()} == {
        "piWs": ("192.0.2.10", "http://192.0.2.10:19192"),
        "pidiff": ("192.0.2.10", "http://192.0.2.10:19290"),
    }

    monkeypatch.setenv("PI_WS_URL", "http://127.0.0.1:19192")
    daemons = sp.collect_daemons("")
    assert daemons is not None
    assert "192.0.2.10" not in daemons["piWs"]["url"]


def test_pi_ws_api_base_ignores_project_pi_ws_bind(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate_pi_ws_env(monkeypatch, tmp_path)
    repo_dir = tmp_path / "repo"
    (repo_dir / ".pi").mkdir(parents=True)
    (repo_dir / ".pi" / "pi-config-settings.json").write_text(
        json.dumps({"pi_ws_port": 19555, "pi_ws_bind": "198.51.100.9"}), encoding="utf-8"
    )
    assert sp._pi_ws_target(repo_dir)[0] == "http://127.0.0.1:19555"


def test_pidash_api_base_resolves_unified_bind(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate_pi_ws_env(monkeypatch, tmp_path)
    monkeypatch.delenv("PI_PIDASH_PORT", raising=False)
    global_dir = tmp_path / ".pi"
    global_dir.mkdir(exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pi_ws_bind": "::"}), encoding="utf-8")
    assert sp._pidash_api_base() == f"http://[::1]:{sp.DEFAULT_PIDASH_PORT}"

    monkeypatch.setenv("PI_WS_BIND", "100.64.1.5")
    assert sp._pidash_api_base() == f"http://100.64.1.5:{sp.DEFAULT_PIDASH_PORT}"

    (global_dir / "pidash.lock").write_text(json.dumps({"port": 19191, "bind": "0.0.0.0"}), encoding="utf-8")
    assert sp._pidash_api_base() == "http://127.0.0.1:19191"


# --- /repos.json remote interactive session enrichment (#2074) ------------------------


def _make_git_repo_target(root: Path, slug: str) -> Any:
    repo_dir = root / slug
    (repo_dir / ".git").mkdir(parents=True)
    (repo_dir / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    out_dir = root / f"out-{slug}"
    out_dir.mkdir(parents=True)
    return sp_srv.RepoTarget(slug=slug, label=slug, repo_path=repo_dir, out_dir=out_dir)


@contextlib.contextmanager
def _running_hub_statuspage_server(targets: list[Any]) -> Generator[int]:
    stop_event = threading.Event()
    server = sp_srv.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        sp_srv.StatusPageHandler,
        targets=targets,
        multi_repo=True,
        stop_event=stop_event,
        hub_mode=True,
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_port
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _get_json(port: int, path: str) -> tuple[int, dict[str, Any]]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("GET", path, headers={"Host": f"127.0.0.1:{port}"})
        resp = conn.getresponse()
        body = json.loads(resp.read().decode("utf-8"))
        return resp.status, body
    finally:
        conn.close()


def test_repos_json_returns_empty_remote_sessions_when_pi_ws_unreachable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = _isolate_pi_ws_env(monkeypatch, tmp_path)
    target = _make_git_repo_target(tmp_path, "demo-repo")

    ws_server = _FakePiWsServer(token="live-token", sessions=[], peers_by_project={}).start()
    try:
        ws_server.write_lockfile(lock_path)
        ws_server.stop()
        with _running_hub_statuspage_server([target]) as port:
            status, payload = _get_json(port, "/repos.json")
    finally:
        ws_server.stop()

    assert status == 200
    assert payload["repos"][0]["remote_sessions"] == {"count": 0, "machines": []}


@pytest.mark.parametrize(
    ("raw_remote_sessions", "expected"),
    [
        pytest.param(
            {"count": 2, "machines": [" zeta ", "alpha", "", "alpha"]},
            {"count": 2, "machines": ["alpha", "zeta"]},
            id="sorts-and-deduplicates-machines",
        ),
        pytest.param(
            {"count": -3, "machines": "invalid"},
            {"count": 0, "machines": []},
            id="clamps-invalid-values",
        ),
        pytest.param(
            None,
            {"count": 0, "machines": []},
            id="defaults-when-missing",
        ),
    ],
)
def test_repo_summary_entry_normalizes_status_json_remote_sessions(
    tmp_path: Path, raw_remote_sessions: Any, expected: dict[str, Any]
) -> None:
    target = _make_git_repo_target(tmp_path, "summary-repo")
    status_payload: dict[str, Any] = {"repo": "acme/summary-repo", "summary": {"open": 1}}
    if raw_remote_sessions is not None:
        status_payload["remote_sessions"] = raw_remote_sessions
    (target.out_dir / "status.json").write_text(json.dumps(status_payload), encoding="utf-8")

    entry = sp_srv._repo_summary_entry(target)
    assert entry["remote_sessions"] == expected


def test_single_repo_fallback_html_includes_default_remote_sessions(tmp_path: Path) -> None:
    target = _make_git_repo_target(tmp_path, "single-repo")
    html = sp_srv._fallback_html(target).decode("utf-8")
    match = re.search(r"const INITIAL = (\{.*?\});", html)
    assert match is not None
    initial_data = json.loads(match.group(1))
    assert initial_data["remote_sessions"] == {"count": 0, "machines": []}
