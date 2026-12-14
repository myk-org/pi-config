"""Tests for Status Page zero-LLM auto-refresh & zero-restart settings hot-reload."""

from __future__ import annotations

import importlib.util
import json
import logging
import os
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
    raw = json.dumps(payload) + "\n"
    path.write_text(raw, encoding="utf-8")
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


def test_auto_refresh_periodic_tick_syncs_usage_db_and_regenerates_targets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Periodic tick runs usage_db.sync_usage_db and regenerate_target for every registered repo."""
    t1 = _make_target(tmp_path, "repo-a")
    t2 = _make_target(tmp_path, "repo-b")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 1})

    usage_calls: list[dict[str, Any]] = []
    regen_calls: list[str] = []

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**kwargs: Any) -> dict[str, Any]:
            usage_calls.append(kwargs)
            return {"files_indexed": 1, "files_updated": 1, "files_pruned": 0, "sync_ms": 1.0}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)

    def fake_regen(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        regen_calls.append(target.slug)
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=0.05)
    server, stop_event, srv_thread, port = _start_server(tmp_path, [t1, t2], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        assert _wait_until(lambda: len(usage_calls) >= 1 and set(regen_calls) >= {"repo-a", "repo-b"})
        conn = HTTPConnection("127.0.0.1", port, timeout=2.0)
        conn.request("GET", "/api/health")
        health = json.loads(conn.getresponse().read().decode("utf-8"))
        conn.request("GET", "/repos.json")
        repos_body = json.loads(conn.getresponse().read().decode("utf-8"))
        conn.close()

        for payload in (health["auto_refresh"], repos_body["auto_refresh"]):
            assert payload["enabled"] is True
            assert payload["interval_minutes"] == 1
            assert payload["last_run_at"] != ""
            assert payload["next_run_at"] != ""
            assert payload["last_error"] == ""
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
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


def test_auto_refresh_stat_poll_zero_reads_when_unchanged(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """poll_settings() stats files and performs zero reads when stat signature is unchanged."""
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})
    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)

    read_calls = 0
    real_reader = sp_srv._read_refresh_interval_from_settings

    def spy_reader(candidates: Any) -> Any:
        nonlocal read_calls
        read_calls += 1
        return real_reader(candidates)

    monkeypatch.setattr(sp_srv, "_read_refresh_interval_from_settings", spy_reader)

    assert ar.poll_settings() is False
    assert ar.poll_settings() is False
    assert read_calls == 0

    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 5})
    assert ar.poll_settings() is True
    assert read_calls == 1
    assert ar.snapshot()["interval_minutes"] == 5


def test_auto_refresh_hot_reload_disable_10_to_0(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Zero-restart hot-reload disables immediately on 10 -> 0."""
    t1 = _make_target(tmp_path, "repo-a")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})

    regen_count = 0
    monkeypatch.setattr(
        sp_srv,
        "regenerate_target",
        lambda _t, **_: (0, "ok", "2026-12-14T12:00:00+00:00"),
    )

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=0.1)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t1], auto_refresh=ar)
    loop_thread = threading.Thread(target=sp_srv.auto_refresh_loop, args=(server,), daemon=True)
    loop_thread.start()
    try:
        _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 0})
        assert _wait_until(lambda: ar.snapshot()["enabled"] is False and ar.snapshot()["interval_minutes"] == 0)
        assert ar.snapshot()["next_run_at"] == ""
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
        assert regen_count == 0  # still waiting under 10 units (1.0s)
        _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 1})
        assert _wait_until(lambda: regen_count >= 1, timeout=1.0)
    finally:
        stop_event.set()
        loop_thread.join(timeout=2.0)
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_single_flight_no_overlap_with_manual_refresh(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Auto-refresh skips a target locked by manual refresh without stalling sibling repos."""
    t_busy = _make_target(tmp_path, "busy-repo")
    t_free = _make_target(tmp_path, "free-repo")
    settings_dir = tmp_path / "home_pi"
    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 10})

    class FakeUsageMod:
        @staticmethod
        def sync_usage_db(**_kwargs: Any) -> dict[str, Any]:
            return {}

    monkeypatch.setattr(sp_srv, "_load_usage_db_mod", lambda: FakeUsageMod)

    regenerated: list[str] = []

    def fake_regen(target: Any, **_kwargs: Any) -> tuple[int, str, str]:
        with target.lock:
            regenerated.append(target.slug)
            return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t_busy, t_free], auto_refresh=ar)
    try:
        # Hold busy-repo's lock as if manual POST /refresh is active
        assert t_busy.lock.acquire(blocking=False)
        try:
            ar.run_cycle(server)
        finally:
            t_busy.lock.release()

        assert regenerated == ["free-repo"]
        assert ar.snapshot()["last_error"] == ""
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


def test_auto_refresh_per_repo_error_isolation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A failing repo logs a warning and does not stall sibling repos."""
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
            return 1, "gh auth failed", "2026-12-14T12:00:00+00:00"
        return 0, "ok", "2026-12-14T12:00:00+00:00"

    monkeypatch.setattr(sp_srv, "regenerate_target", fake_regen)

    ar = sp_srv.AutoRefreshManager(settings_dir=settings_dir, poll_seconds=0.02, unit_seconds=60.0)
    server, stop_event, srv_thread, _port = _start_server(tmp_path, [t_bad, t_good], auto_refresh=ar)
    try:
        with caplog.at_level(logging.WARNING, logger="statuspage_server"):
            ar.run_cycle(server)
        assert seen == ["bad-repo", "good-repo"]
        snap = ar.snapshot()
        assert "bad-repo" in snap["last_error"]
        assert "gh auth failed" in snap["last_error"]
        assert any("auto_refresh_repo_failed" in rec.message for rec in caplog.records)
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        srv_thread.join(timeout=2.0)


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


def test_auto_refresh_sse_streams_initial_and_hot_reload_events(tmp_path: Path) -> None:
    """GET /events emits initial auto_refresh event and pushes updates on hot-reload."""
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
        triggered = False
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and len(events) < 2:
            line = resp.readline().decode("utf-8", errors="replace").strip()
            if line.startswith("data:") and len(events) == 0:
                events.append(json.loads(line[5:].strip()))
                if not triggered:
                    triggered = True
                    _write_settings(settings_dir, {"statuspage_refresh_interval_minutes": 0})
            elif line.startswith("data:") and len(events) == 1:
                parsed = json.loads(line[5:].strip())
                if "interval_minutes" in parsed:
                    events.append(parsed)
        conn.close()

        assert len(events) == 2
        assert events[0]["interval_minutes"] == 10
        assert events[0]["enabled"] is True
        assert events[1]["interval_minutes"] == 0
        assert events[1]["enabled"] is False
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
