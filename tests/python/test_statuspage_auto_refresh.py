"""Tests for Status Page zero-LLM auto-refresh & zero-restart settings hot-reload."""

from __future__ import annotations

import importlib.util
import json
import logging
import os
import sys
import threading
import time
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


sp_srv = _load_module("ar_statuspage_server", STATUSPAGE_DIR / "statuspage_server.py")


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
    )
    port = server.server_port
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, stop_event, thread, port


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
