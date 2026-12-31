"""Focused tests for statuspage_server.py & statuspage.py LAN URL resolution (#1816)."""

from __future__ import annotations

import importlib.util
import json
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


def test_statuspage_server_bind_default_precedence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("PI_WS_BIND", raising=False)
    assert sp_srv.build_parser().parse_args([]).bind == "127.0.0.1"

    global_dir = tmp_path / ".pi"
    global_dir.mkdir()
    settings_path = global_dir / "pi-config-settings.json"
    settings_path.write_text(json.dumps({"pi_ws_bind": "not-an-ip"}), encoding="utf-8")
    assert sp_srv.build_parser().parse_args([]).bind == "127.0.0.1"

    settings_path.write_text(json.dumps({"pi_ws_bind": "100.64.1.2"}), encoding="utf-8")
    assert sp_srv.build_parser().parse_args([]).bind == "100.64.1.2"

    # PI_WS_BIND strictly overrides global pi_ws_bind.
    monkeypatch.setenv("PI_WS_BIND", "0.0.0.0")
    assert sp_srv.build_parser().parse_args([]).bind == "0.0.0.0"
    assert sp_srv.build_parser().parse_args(["--bind", "::1"]).bind == "::1"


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


def test_pi_ws_api_base_ignores_project_pi_ws_bind(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate_pi_ws_env(monkeypatch, tmp_path)
    repo_dir = tmp_path / "repo"
    (repo_dir / ".pi").mkdir(parents=True)
    (repo_dir / ".pi" / "pi-config-settings.json").write_text(
        json.dumps({"pi_ws_port": 19555, "pi_ws_bind": "198.51.100.9"}), encoding="utf-8"
    )
    assert sp._pi_ws_target(repo_dir)[0] == "http://127.0.0.1:19555"
