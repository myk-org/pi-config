"""Focused tests for statuspage_server.py & statuspage.py LAN URL resolution (#1816)."""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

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
    sp_srv.write_lockfile(lock_path, 47145, hub=True, bind="0.0.0.0", lan_ipv4="192.168.10.25")
    data = json.loads(lock_path.read_text(encoding="utf-8"))
    assert data["bind"] == "0.0.0.0"
    assert data["url"] == "http://192.168.10.25:47145"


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
            "lanHost": "192.168.10.25",
            "pidash": {
                "running": True,
                "healthy": True,
                "port": 19190,
                "bind": "0.0.0.0",
                "url": "http://192.168.10.25:19190",
            },
            "pidiff": {
                "running": True,
                "healthy": True,
                "port": 19290,
                "bind": "0.0.0.0",
                "url": "http://192.168.10.25:19290",
            },
        },
    )
    daemons = sp.collect_daemons(str(repo_dir))
    assert daemons is not None
    assert daemons["pidash"]["url"] == "http://192.168.10.25:19190"
    assert daemons["pidiff"]["url"] == "http://192.168.10.25:19290"


def test_collect_daemons_fallback_diffport_resolves_wildcard_with_lan_host(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    monkeypatch.setattr(
        sp,
        "_fetch_pidash_json",
        lambda _path: {
            "lanHost": "192.168.10.25",
            "pidash": {"running": True, "healthy": True, "port": 19190, "bind": "0.0.0.0"},
            "pidiff": {"running": False, "healthy": False, "port": None, "bind": "0.0.0.0"},
        },
    )
    sessions = [{"active": True, "cwd": str(repo_dir.resolve()), "diffPort": 19290}]
    daemons = sp.collect_daemons(str(repo_dir), sessions_data=sessions)
    assert daemons is not None
    assert daemons["pidiff"]["url"] == "http://192.168.10.25:19290"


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
    out = _eval_rewrite_url("http://192.168.10.25:19190", 19190, "0.0.0.0", "localhost")
    assert out == "http://192.168.10.25:19190"


def test_statuspage_html_honors_remote_browser_host_for_wildcard_bind() -> None:
    out = _eval_rewrite_url("http://192.168.10.25:19190", 19190, "0.0.0.0", "100.64.2.3")
    assert out == "http://100.64.2.3:19190"


def test_candidate_probe_hosts_includes_loopback_when_bind_is_concrete_ip(tmp_path: Path) -> None:
    hosts = sp_srv._candidate_probe_hosts_for_remote(47145, "192.168.10.25", lockfile_path=tmp_path / "missing.lock")
    assert hosts == ["192.168.10.25", "127.0.0.1"]


def test_candidate_probe_hosts_prefers_lockfile_bind_for_matching_port(tmp_path: Path) -> None:
    lock_path = tmp_path / "statuspage-server.lock"
    lock_path.write_text(json.dumps({"port": 47145, "bind": "127.0.0.1"}), encoding="utf-8")
    hosts = sp_srv._candidate_probe_hosts_for_remote(47145, "192.168.10.25", lockfile_path=lock_path)
    assert hosts == ["127.0.0.1", "192.168.10.25"]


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
                "url": "http://192.168.10.25:47145/?repo=demo",
            })

    def _fake_build_opener(*handlers: Any) -> _FakeOpener:
        seen_handlers.extend(handlers)
        return _FakeOpener()

    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:9")
    monkeypatch.setattr(sp_srv, "build_opener", _fake_build_opener)

    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    handled, lines = sp_srv._try_register_remote(47145, [str(repo_dir)], bind="192.168.10.25")
    assert handled is True
    assert any("http://192.168.10.25:47145/?repo=demo" in line for line in lines)
    assert len(seen_handlers) == 1
    assert isinstance(seen_handlers[0], sp_srv.ProxyHandler)
    assert seen_handlers[0].proxies == {}
