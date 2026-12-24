"""Tests for Status Page zero-LLM auto-refresh & zero-restart settings hot-reload."""

from __future__ import annotations

import importlib.util
import json
import logging
import os
import re
import sys
import threading
import time
from http.client import HTTPConnection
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


sp = _load_module("ar_statuspage", STATUSPAGE_DIR / "statuspage.py")
sp_srv = _load_module("ar_statuspage_server", STATUSPAGE_DIR / "statuspage_server.py")
sp_verify = _load_module("ar_verify_statuspage", STATUSPAGE_DIR / "verify_statuspage.py")


def _make_git_repo(base: Path, name: str) -> Path:
    repo = base / name
    (repo / ".git").mkdir(parents=True, exist_ok=True)
    (repo / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    return repo


def _make_target(base: Path, name: str) -> Any:
    repo = _make_git_repo(base, name)
    out = repo / ".pi" / "tmp" / "statuspage"
    out.mkdir(parents=True, exist_ok=True)
    return sp_srv.RepoTarget(slug=name, label=name, repo_path=repo, out_dir=out)


def _write_settings(settings_dir: Path, payload: dict[str, Any], filename: str = "pi-config-settings.json") -> Path:
    settings_dir.mkdir(parents=True, exist_ok=True)
    path = settings_dir / filename
    path.write_text(json.dumps(payload) + "\n", encoding="utf-8")
    # Bump mtime_ns deterministically so rapid writes within the same filesystem tick still change stat.
    st = path.stat()
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
    return path


def _wait_until(predicate: Any, timeout: float = 3.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return bool(predicate())


def _start_server(
    tmp_path: Path,
    targets: list[Any],
    *,
    auto_refresh: Any,
    multi_repo: bool = True,
) -> tuple[Any, threading.Event, threading.Thread, int]:
    stop_event = threading.Event()
    server = sp_srv.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        sp_srv.StatusPageHandler,
        targets=targets,
        multi_repo=multi_repo,
        stop_event=stop_event,
        hub_mode=multi_repo,
        auto_refresh=auto_refresh,
        usage_db_path=tmp_path / "usage.db",
        usage_sessions_dir=tmp_path / "sessions",
    )
    port = server.server_port
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, stop_event, thread, port


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (0, 0),
        (0.0, 0),
        (0e0, 0),
        (10, 10),
        (10.0, 10),
        (1440, 1440),
        (-1, None),
        (1441, None),
        (1.5, None),
        (float("inf"), None),
        (float("nan"), None),
        (True, None),
        (False, None),
        ("10", None),
        (None, None),
    ],
)
def test_parse_refresh_interval_value(raw: Any, expected: int | None) -> None:
    """Validates integer and whole-number JSON float refresh intervals."""
    assert sp_srv._parse_refresh_interval_value(raw) == expected


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("0", 0),
        (" 15 ", 15),
        ("1440", 1440),
        ("-1", None),
        ("1441", None),
        ("1.5", None),
        ("abc", None),
        ("", None),
        (None, None),
    ],
)
def test_parse_refresh_interval_env(raw: str | None, expected: int | None) -> None:
    """Validates PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES environment parsing."""
    assert sp_srv._parse_refresh_interval_env(raw) == expected


@pytest.mark.parametrize("bad_value", ["-1", "1441"])
def test_main_rejects_out_of_range_cli_refresh_interval(bad_value: str) -> None:
    """CLI --refresh-interval-minutes rejects values outside 0..1440 with exit code 2."""
    rc = sp_srv.main(["--refresh-interval-minutes", bad_value, "--no-watch", "--no-lockfile"])
    assert rc == 2


def test_main_cli_refresh_interval_sets_fixed_override(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """CLI --refresh-interval-minutes constructs a fixed-interval AutoRefreshManager."""
    repo = _make_git_repo(tmp_path, "cli-repo")
    captured: list[Any] = []

    class FakeServer:
        server_port = 47199

        def __init__(self, _addr: Any, _handler: Any, **kwargs: Any) -> None:
            captured.append(kwargs["auto_refresh"])
            self.auto_refresh = kwargs["auto_refresh"]
            self.stop_event = kwargs["stop_event"]

        def snapshot_targets(self) -> list[Any]:
            return []

        def serve_forever(self) -> None:
            self.stop_event.set()

        def server_close(self) -> None:
            pass

    monkeypatch.setattr(sp_srv, "StatusPageHTTPServer", FakeServer)
    monkeypatch.delenv("PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES", raising=False)
    rc = sp_srv.main(["--repo-dir", str(repo), "--refresh-interval-minutes", "7", "--no-watch", "--no-lockfile"])
    assert rc == 0
    assert len(captured) == 1
    assert captured[0]._fixed_interval == 7
    assert captured[0].snapshot()["interval_minutes"] == 7


def test_main_env_refresh_interval_sets_fixed_override(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES env var configures a fixed interval in main()."""
    repo = _make_git_repo(tmp_path, "env-repo")
    captured: list[Any] = []

    class FakeServer:
        server_port = 47198

        def __init__(self, _addr: Any, _handler: Any, **kwargs: Any) -> None:
            captured.append(kwargs["auto_refresh"])
            self.auto_refresh = kwargs["auto_refresh"]
            self.stop_event = kwargs["stop_event"]

        def snapshot_targets(self) -> list[Any]:
            return []

        def serve_forever(self) -> None:
            self.stop_event.set()

        def server_close(self) -> None:
            pass

    monkeypatch.setattr(sp_srv, "StatusPageHTTPServer", FakeServer)
    monkeypatch.setenv("PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES", "4")
    rc = sp_srv.main(["--repo-dir", str(repo), "--no-watch", "--no-lockfile"])
    assert rc == 0
    assert len(captured) == 1
    assert captured[0]._fixed_interval == 4
    assert captured[0].snapshot()["interval_minutes"] == 4


def test_auto_refresh_json_float_zero_disables_refresh(tmp_path: Path) -> None:
    """A global settings file written with JSON 0.0 disables auto-refresh instead of falling back to 10."""
    settings_dir = tmp_path / "home_pi"
    settings_dir.mkdir(parents=True, exist_ok=True)
    (settings_dir / "pi-config-settings.json").write_text(
        '{"statuspage_refresh_interval_minutes": 0.0}\n',
        encoding="utf-8",
    )
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02)
    assert ar.snapshot()["enabled"] is False
    assert ar.snapshot()["interval_minutes"] == 0


def test_auto_refresh_periodic_tick_does_not_scan_usage_db(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Periodic refresh never invokes the removed local JSONL usage scanner."""
    t1 = _make_target(tmp_path, "repo-a")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 1})

    usage_calls: list[dict[str, Any]] = []

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**kwargs: Any) -> dict[str, Any]:
            usage_calls.append(kwargs)
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)
    regen_calls: list[str] = []

    def fake_regen(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        regen_calls.append(target.slug)
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=0.05)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        assert _wait_until(lambda: len(regen_calls) >= 1)
        assert usage_calls == []
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_periodic_tick_regenerates_all_targets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Periodic tick regenerates every registered repository target."""
    t1 = _make_target(tmp_path, "repo-a")
    t2 = _make_target(tmp_path, "repo-b")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 1})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)
    regen_calls: list[str] = []

    def fake_regen(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        regen_calls.append(target.slug)
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=0.05)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1, t2], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        assert _wait_until(lambda: set(regen_calls) >= {"repo-a", "repo-b"})
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_health_endpoint_reports_metadata(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """GET /api/health returns structured auto_refresh metadata after a cycle."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 5})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, port = _start_server(tmp_path, [], auto_refresh=ar)
    try:
        ar.run_cycle(server)
        conn = HTTPConnection("127.0.0.1", port, timeout=2.0)
        conn.request("GET", "/api/health")
        health = json.loads(conn.getresponse().read().decode("utf-8"))
        conn.close()
        meta = health["auto_refresh"]
        assert meta["enabled"] is True
        assert meta["interval_minutes"] == 5
        assert meta["running"] is False
        assert meta["last_run_at"] != ""
        assert meta["next_run_at"] != ""
        assert meta["last_error"] == ""
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_repos_endpoint_reports_metadata(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """GET /repos.json returns structured auto_refresh metadata."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 8})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, port = _start_server(tmp_path, [], auto_refresh=ar)
    try:
        conn = HTTPConnection("127.0.0.1", port, timeout=2.0)
        conn.request("GET", "/repos.json")
        repos_body = json.loads(conn.getresponse().read().decode("utf-8"))
        conn.close()
        meta = repos_body["auto_refresh"]
        assert meta["enabled"] is True
        assert meta["interval_minutes"] == 8
        assert isinstance(meta["instance_id"], str) and len(meta["instance_id"]) > 0
        assert isinstance(meta["version"], int)
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_zero_disables_ticks(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Setting interval to 0 disables automatic ticks while keeping metadata accurate."""
    t1 = _make_target(tmp_path, "repo-a")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 0})

    calls: list[str] = []

    def fake_regen(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        calls.append(target.slug)
        return 0, "ok", ""

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=0.02)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        time.sleep(0.12)
        snap = ar.snapshot()
        assert snap["enabled"] is False
        assert snap["interval_minutes"] == 0
        assert snap["next_run_at"] == ""
        assert snap["last_run_at"] == ""
        assert calls == []
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_poll_settings_detects_change(tmp_path: Path) -> None:
    """poll_settings() returns False when settings file is unchanged and reloads when modified."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)

    assert ar.poll_settings() is False
    assert ar.snapshot()["interval_minutes"] == 10

    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 5})
    assert ar.poll_settings() is True
    assert ar.snapshot()["interval_minutes"] == 5
    assert ar.poll_settings() is False


def test_auto_refresh_poll_settings_retries_after_transient_read_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A transient open/read error does not cache _last_stat, so the next poll succeeds without another edit."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)

    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 3})

    real_open = Path.open
    fail_once = {"remaining": 1}

    def flaky_open(self: Path, *args: Any, **kwargs: Any) -> Any:
        if self.name == "pi-config-settings.json" and fail_once["remaining"] > 0:
            fail_once["remaining"] -= 1
            raise OSError("transient read error")
        return real_open(self, *args, **kwargs)

    monkeypatch.setattr(Path, "open", flaky_open)

    assert ar.poll_settings() is False
    assert ar.snapshot()["interval_minutes"] == 10

    # Without modifying the file again, the next poll retries and loads 3.
    assert ar.poll_settings() is True
    assert ar.snapshot()["interval_minutes"] == 3


def test_auto_refresh_hot_reload_disable_cancels_scheduled_tick(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Hot-reloading to 0 cancels a pending scheduled tick past its original due time."""
    t1 = _make_target(tmp_path, "repo-a")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 2})

    regen_count = 0

    def fake_regen(_target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        nonlocal regen_count
        regen_count += 1
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    # Original due time is 2 * 0.06s = 0.12s; disable immediately and wait 0.22s past it.
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.015, unit_seconds=0.06)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 0})
        assert _wait_until(lambda: ar.snapshot()["enabled"] is False and ar.snapshot()["interval_minutes"] == 0)
        assert ar.snapshot()["next_run_at"] == ""
        time.sleep(0.22)
        assert regen_count == 0
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_hot_reload_arm_0_to_1(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Zero-restart hot-reload arms immediately on 0 -> 1 and runs a tick."""
    t1 = _make_target(tmp_path, "repo-a")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 0})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)
    regen_count = 0

    def fake_regen(_target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        nonlocal regen_count
        regen_count += 1
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=0.05)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 1})
        assert _wait_until(lambda: ar.snapshot()["enabled"] is True and ar.snapshot()["interval_minutes"] == 1)
        assert _wait_until(lambda: regen_count >= 1)
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_hot_reload_shortened_overdue_runs_immediately(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Zero-restart hot-reload 10 -> 1 triggers immediately when elapsed time already exceeds 1 unit."""
    t1 = _make_target(tmp_path, "repo-a")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)
    regen_count = 0

    def fake_regen(_target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        nonlocal regen_count
        regen_count += 1
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=0.1)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        time.sleep(0.15)
        assert regen_count == 0
        _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 1})
        assert _wait_until(lambda: regen_count >= 1, timeout=1.0)
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_disable_mid_cycle_aborts_remaining_targets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Setting interval to 0 while target A refreshes prevents starting target B."""
    t1 = _make_target(tmp_path, "repo-a")
    t2 = _make_target(tmp_path, "repo-b")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)
    seen: list[str] = []

    def fake_regen(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        seen.append(target.slug)
        if target.slug == "repo-a":
            _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 0})
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1, t2], auto_refresh=ar)
    try:
        ar.run_cycle(server)
        assert seen == ["repo-a"]
        assert ar.snapshot()["enabled"] is False
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_skips_target_removed_mid_cycle(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Unregistering repo-b while repo-a refreshes prevents repo-b from regenerating."""
    t1 = _make_target(tmp_path, "repo-a")
    t2 = _make_target(tmp_path, "repo-b")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)
    seen: list[str] = []

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1, t2], auto_refresh=ar)

    def fake_regen(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        seen.append(target.slug)
        if target.slug == "repo-a":
            server.unregister_repo("repo-b")
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)
    try:
        ar.run_cycle(server)
        assert seen == ["repo-a"]
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_single_flight_skips_busy_target_without_stalling_siblings(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Non-blocking lock acquisition inside regenerate_target skips a locked repo and refreshes siblings."""
    t_busy = _make_target(tmp_path, "busy-repo")
    t_free = _make_target(tmp_path, "free-repo")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)

    invoked_paths: list[str] = []

    class FakePopen:
        returncode = 0

        def __init__(self, cmd: list[str], **_kwargs: Any) -> None:
            idx = cmd.index("--repo-path")
            invoked_paths.append(Path(cmd[idx + 1]).name)

        def communicate(self, timeout: float | None = None) -> tuple[str, str]:
            _ = timeout
            return "ok\n", ""

    monkeypatch.setattr(sp_srv.subprocess, "Popen", FakePopen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t_busy, t_free], auto_refresh=ar)
    try:
        assert t_busy.lock.acquire(blocking=False)
        try:
            ar.run_cycle(server)
        finally:
            t_busy.lock.release()

        assert invoked_paths == ["free-repo"]
        assert ar.snapshot()["last_error"] == ""
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_per_repo_error_isolation_sanitizes_public_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A failing repo logs details locally, exposes only a sanitized summary, and does not stall siblings."""
    t_bad = _make_target(tmp_path, "bad-repo")
    t_good = _make_target(tmp_path, "good-repo")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)

    seen: list[str] = []

    def fake_regen(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        seen.append(target.slug)
        if target.slug == "bad-repo":
            return 1, "fatal: /home/secret/path/private-token failed", "2026-12-14T12:00:00+00:00"
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t_bad, t_good], auto_refresh=ar)
    try:
        with caplog.at_level(logging.WARNING, logger="statuspage_server"):
            ar.run_cycle(server)
        assert seen == ["bad-repo", "good-repo"]
        snap = ar.snapshot()
        assert snap["last_error"] == "bad-repo: refresh failed (exit 1)"
        assert "/home/secret/path" not in snap["last_error"]
        assert any("auto_refresh_repo_failed" in rec.message for rec in caplog.records)
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_shutdown_terminates_inflight_subprocess(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Setting stop_event cancels an in-flight generator subprocess so shutdown does not leave work running."""
    t1 = _make_target(tmp_path, "slow-repo")
    stop_event = threading.Event()
    terminated = threading.Event()

    class HangingPopen:
        returncode = -15

        def __init__(self, _cmd: list[str], **_kwargs: Any) -> None:
            pass

        def communicate(self, timeout: float | None = None) -> tuple[str, str]:
            if not terminated.is_set():
                raise sp_srv.subprocess.TimeoutExpired(cmd="fake", timeout=timeout or 0.1)
            return "", ""

        def terminate(self) -> None:
            terminated.set()

        def kill(self) -> None:
            terminated.set()

    monkeypatch.setattr(sp_srv.subprocess, "Popen", HangingPopen)

    result: list[tuple[int, str, str]] = []
    worker = threading.Thread(
        target=lambda: result.append(sp_srv.regenerate_target(t1, stop_event=stop_event)),
        daemon=True,
    )
    worker.start()
    time.sleep(0.05)
    stop_event.set()
    worker.join(timeout=2.0)
    assert not worker.is_alive()
    assert terminated.is_set()
    assert result and result[0][0] == 1
    assert "cancelled" in result[0][1]


def test_auto_refresh_instant_shutdown_via_stop_event(tmp_path: Path) -> None:
    """stop_event.set() exits auto_refresh_loop promptly even with a long interval."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 60})
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=2.0, unit_seconds=60.0)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        time.sleep(0.05)
        t0 = time.monotonic()
        stop_event.set()
        loop_thread.join(timeout=1.0)
        elapsed = time.monotonic() - t0
        assert not loop_thread.is_alive()
        assert elapsed < 0.5
    finally:
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_fixed_override_ignores_file_changes(tmp_path: Path) -> None:
    """Explicit CLI/env override stays fixed and ignores settings file changes."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 15})
    ar = sp_srv.AutoRefreshManager(fixed_interval_minutes=3, settings_dir=settings_dir, poll_seconds=0.02)
    assert ar.snapshot()["interval_minutes"] == 3
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 0})
    assert ar.poll_settings() is False
    assert ar.snapshot()["interval_minutes"] == 3


def test_auto_refresh_reads_jsonc_with_comments(tmp_path: Path) -> None:
    """Supports .jsonc fallback with line comments."""
    settings_dir = tmp_path / "home_pi"
    settings_dir.mkdir(parents=True, exist_ok=True)
    (settings_dir / "pi-config-settings.jsonc").write_text(
        '// comment\n{"statuspage_refresh_interval_minutes": 7}\n',
        encoding="utf-8",
    )
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02)
    assert ar.snapshot()["interval_minutes"] == 7


def test_auto_refresh_corrupt_settings_preserves_previous_interval(tmp_path: Path) -> None:
    """Malformed JSON mid-write preserves the previous valid interval and recovers on next valid write."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 7})
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02)
    assert ar.snapshot()["interval_minutes"] == 7

    (settings_dir / "pi-config-settings.json").write_text("{broken json", encoding="utf-8")
    assert ar.poll_settings() is False
    assert ar.snapshot()["interval_minutes"] == 7

    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 4})
    assert ar.poll_settings() is True
    assert ar.snapshot()["interval_minutes"] == 4


def test_auto_refresh_sse_emits_initial_snapshot_on_connect(tmp_path: Path) -> None:
    """GET /events emits the initial auto_refresh snapshot immediately on connect."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, port = _start_server(tmp_path, [], auto_refresh=ar)
    try:
        conn = HTTPConnection("127.0.0.1", port, timeout=3.0)
        conn.request("GET", "/events")
        resp = conn.getresponse()
        assert resp.status == 200

        initial: dict[str, Any] | None = None
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and initial is None:
            line = resp.readline().decode("utf-8", errors="replace").strip()
            if line.startswith("data:"):
                initial = json.loads(line[5:].strip())
        conn.close()

        assert initial is not None
        assert initial["interval_minutes"] == 10
        assert initial["enabled"] is True
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_sse_pushes_update_after_hot_reload(tmp_path: Path) -> None:
    """GET /events pushes an updated auto_refresh event when the interval hot-reloads."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, port = _start_server(tmp_path, [], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        conn = HTTPConnection("127.0.0.1", port, timeout=3.0)
        conn.request("GET", "/events")
        resp = conn.getresponse()
        assert resp.status == 200

        events: list[dict[str, Any]] = []
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and len(events) < 2:
            line = resp.readline().decode("utf-8", errors="replace").strip()
            if line.startswith("data:"):
                parsed = json.loads(line[5:].strip())
                if "interval_minutes" in parsed:
                    events.append(parsed)
                    if len(events) == 1:
                        _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 0})
        conn.close()

        assert len(events) == 2
        assert events[1]["interval_minutes"] == 0
        assert events[1]["enabled"] is False
        assert events[1]["version"] > events[0]["version"]
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_verify_statuspage_passes_with_auto_refresh_chip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Rendered statuspage HTML containing the auto-refresh indicator satisfies verify_statuspage.py."""
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    payload = {
        "generated_at": "2026-12-14T12:00:00Z",
        "repo": "acme/demo",
        "gates": {"ai_reviewer": "off", "e2e_gate": "off", "stage_branch": "off", "strict_behind_blocks": False},
        "prs": [],
        "no_pr": [],
        "scratch": [],
        "merged": [
            {"number": 1, "title": "merged", "url": "https://example.com/1", "merged_at": "2026-12-14T11:00:00Z"}
        ],
        "coms_peers": [],
        "running_agents": [],
        "open_issues": [],
        "stage": None,
        "attention": [],
        "summary": {"open": 0, "qodo_approved": 0, "failing_check": 0, "ready_for_user": 0},
    }
    (out_dir / "status.json").write_text(json.dumps(payload), encoding="utf-8")
    template = (STATUSPAGE_DIR / "statuspage.html").read_text(encoding="utf-8")
    safe_data = json.dumps(payload).replace("</", "<\\/")
    script = template.split("<script>", 1)[1].rsplit("</script>", 1)[0].replace("__DATA__", safe_data, 1)
    cards = sp.static_cards(script)
    rendered = (
        template
        .replace("__TITLE__", f"{payload['repo']} — PR status")
        .replace("__FAVICON__", cards["favicon"] or sp.statuspage_favicon_data_uri(False))
        .replace("__SHARED_THEME_CSS__", sp.load_shared_theme_css())
        .replace("__HEADING__", cards["page_title"] or f"{payload['repo']} PR status")
        .replace("__META__", cards["meta"])
        .replace("__DATA__", safe_data)
        .replace("__PODMAN_BUILD__", cards["podman_build"])
        .replace("__STAGE__", cards["stage"])
        .replace("__ATTENTION__", cards["attention"])
        .replace("__CARDS__", cards["prs"])
        .replace("__NO_PR__", cards["no_pr"])
        .replace("__RUNNING_AGENTS__", cards["running_agents"])
        .replace("__COMS_PEERS__", cards["coms_peers"])
        .replace("__OPEN_ISSUES__", cards["open_issues"])
        .replace("__MERGED__", cards["merged"])
    )
    (out_dir / "index.html").write_text(rendered, encoding="utf-8")
    monkeypatch.setattr(sp_verify, "_authored_open_prs", lambda _repo, _path: set())
    assert 'id="auto-refresh-status"' in rendered
    assert sp_verify.main(["--out", str(out_dir), "--repo", str(payload["repo"])]) == 0


def test_statuspage_meta_actions_places_auto_refresh_chip_last() -> None:
    """#status-meta-actions ends with the auto-refresh chip; runtime chips start hidden."""
    html = (STATUSPAGE_DIR / "statuspage.html").read_text(encoding="utf-8")

    actions_at = html.index('id="status-meta-actions"') + len('id="status-meta-actions"')
    actions = html[actions_at : html.index("</div>", actions_at)]
    assert re.findall(r'id="([^"]+)"', actions) == ["refresh", "pidash-link", "auto-refresh-status"]

    for el_id in ("pidash-link", "auto-refresh-status"):
        tag_at = html.index(f'id="{el_id}"')
        tag = html[html.rindex("<", 0, tag_at) : html.index(">", tag_at)]
        assert "display:none" in tag, f"#{el_id} must start hidden, got: {tag}"


def test_statuspage_meta_actions_normalizes_shared_chip_css() -> None:
    """Header action chips share one normalized CSS rule and keep state classes."""
    html = (STATUSPAGE_DIR / "statuspage.html").read_text(encoding="utf-8")

    shared = re.search(r"#refresh, #pidash-link, \.auto-refresh-chip \{([^}]*)\}", html)
    assert shared is not None
    body = re.sub(r"\s+", " ", shared.group(1)).strip()
    for decl in (
        "display: inline-flex;",
        "align-items: center;",
        "padding: 5px 10px;",
        "border-radius: 6px;",
        "font: 600 12px/1.25 var(--mono);",
    ):
        assert decl in body, f"shared chip rule missing {decl!r}: {body}"

    for cls in ("active", "running", "error"):
        assert re.search(rf"\.auto-refresh-chip\.{cls}\s*\{{", html), f"missing .auto-refresh-chip.{cls}"
