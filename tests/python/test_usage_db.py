from __future__ import annotations

import contextlib
import importlib.util
import json
import logging
import multiprocessing
import os
import shutil
import sqlite3
import stat
import sys
import threading
from collections.abc import Generator
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

SCRIPTS_DIR = Path(__file__).resolve().parents[2] / "scripts" / "statuspage"


def _load_module(name: str, filename: str) -> Any:
    path = SCRIPTS_DIR / filename
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


usage_db = _load_module("statuspage_usage_db_test_mod", "usage_db.py")
statuspage_server = _load_module("statuspage_server_usage_test_mod", "statuspage_server.py")
statuspage = _load_module("statuspage_core_usage_test_mod", "statuspage.py")
verify_statuspage = _load_module("verify_statuspage_usage_test_mod", "verify_statuspage.py")


def _session_header(session_id: str, cwd: str, ts: str) -> str:
    return json.dumps({"type": "session", "version": 3, "id": session_id, "timestamp": ts, "cwd": cwd}) + "\n"


def _session_info(name: str, ts: str) -> str:
    return json.dumps({"type": "session_info", "id": "info1", "parentId": None, "timestamp": ts, "name": name}) + "\n"


def _assistant_turn(
    *,
    ts: str,
    provider: str,
    model: str,
    inp: int,
    out: int,
    cache_read: int = 0,
    cache_write: int = 0,
    reasoning: int = 0,
    cost_total: float = 0.0,
) -> str:
    total = inp + out + cache_read + cache_write
    usage: dict[str, Any] = {
        "input": inp,
        "output": out,
        "cacheRead": cache_read,
        "cacheWrite": cache_write,
        "totalTokens": total,
        "cost": {
            "input": 0.0,
            "output": 0.0,
            "cacheRead": 0.0,
            "cacheWrite": 0.0,
            "total": cost_total,
        },
    }
    if reasoning:
        usage["reasoning"] = reasoning
    return (
        json.dumps({
            "type": "message",
            "id": f"m-{ts}",
            "parentId": None,
            "timestamp": ts,
            "message": {
                "role": "assistant",
                "provider": provider,
                "model": model,
                "content": [{"type": "text", "text": "ok"}],
                "usage": usage,
            },
        })
        + "\n"
    )


def _tool_noise_line(ts: str) -> str:
    return (
        json.dumps({
            "type": "message",
            "id": f"tool-{ts}",
            "parentId": None,
            "timestamp": ts,
            "message": {
                "role": "toolResult",
                "toolName": "bash",
                "content": [{"type": "text", "text": "x" * 2000}],
            },
        })
        + "\n"
    )


def _render_minimal_statuspage(out_dir: Path) -> str:
    payload = {
        "generated_at": "2026-05-20T12:00:00Z",
        "repo": "demo/repo",
        "prs": [],
        "no_pr": [],
        "scratch": [],
        "merged": [{"number": 1, "title": "merged", "mergedAt": "2026-05-20T10:00:00Z"}],
        "coms_peers": [],
        "open_issues": [],
        "stage": None,
        "attention": [],
        "summary": {"open": 0, "qodo_approved": 0, "failing_check": 0, "ready_for_user": 0},
    }
    (out_dir / "status.json").write_text(json.dumps(payload), encoding="utf-8")
    template = (SCRIPTS_DIR / "statuspage.html").read_text(encoding="utf-8")
    safe_data = json.dumps(payload).replace("</", "<\\/")
    script = template.split("<script>", 1)[1].rsplit("</script>", 1)[0].replace("__DATA__", safe_data, 1)
    cards = statuspage.static_cards(script)
    rendered = (
        template
        .replace("__TITLE__", "demo/repo — PR status")
        .replace("__FAVICON__", cards["favicon"] or statuspage.statuspage_favicon_data_uri(False))
        .replace("__SHARED_THEME_CSS__", statuspage.load_shared_theme_css())
        .replace("__HEADING__", cards["page_title"] or "demo/repo PR status")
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
    return rendered


def _sync_worker_entry(db_path_str: str, sessions_dir_str: str) -> None:
    mod = _load_module("usage_db_mp_child", "usage_db.py")
    mod.sync_usage_db(db_path=db_path_str, sessions_dir=sessions_dir_str, force=True, debounce_seconds=0.0)


def test_initial_scan_aggregates_multi_model_usage(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    proj_a = sessions_dir / "--workspace-alpha--"
    proj_a.mkdir(parents=True)
    db_path = tmp_path / "db" / "usage.db"

    (proj_a / "s1.jsonl").write_text(
        _session_header("sess-a1", "/workspace/alpha", "2026-05-01T10:00:00Z")
        + _tool_noise_line("2026-05-01T10:00:05Z")
        + _assistant_turn(
            ts="2026-05-01T10:01:00Z",
            provider="anthropic",
            model="claude-sonnet-4-5",
            inp=1000,
            out=400,
            cache_read=4000,
            cache_write=500,
            reasoning=100,
            cost_total=0.25,
        )
        + _assistant_turn(
            ts="2026-05-01T10:02:00Z",
            provider="google",
            model="gemini-2.5-pro",
            inp=500,
            out=200,
            cache_read=500,
            cost_total=0.05,
        )
        + _session_info("Alpha Main Session", "2026-05-01T10:03:00Z"),
        encoding="utf-8",
    )

    payload = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=sessions_dir, force=True)
    totals = payload["totals"]
    assert totals["cost_usd"] == pytest.approx(0.30)
    assert totals["turns"] == 2
    assert totals["input_tokens"] == 1500
    assert totals["output_tokens"] == 600
    assert totals["cache_read_tokens"] == 4500
    assert totals["cache_write_tokens"] == 500
    assert totals["reasoning_tokens"] == 100
    assert totals["total_tokens"] == 7100
    assert len(payload["models"]) == 2
    assert payload["projects"][0]["sessions"][0]["session_name"] == "Alpha Main Session"
    assert len(payload["projects"][0]["sessions"][0]["models"]) == 2


def test_zero_cost_provider_reports_exact_tokens_without_fabricating_cost(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-beta--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sessions_dir / "s1.jsonl").write_text(
        _session_header("sess-b1", "/workspace/beta", "2026-05-02T12:00:00Z")
        + _assistant_turn(
            ts="2026-05-02T12:01:00Z", provider="ollama", model="qwen3-coder", inp=3000, out=1500, cost_total=0.0
        ),
        encoding="utf-8",
    )

    payload = usage_db.sync_and_query_usage(
        period="all", db_path=db_path, sessions_dir=tmp_path / "sessions", force=True
    )
    assert payload["totals"]["cost_usd"] == 0.0
    assert payload["totals"]["total_tokens"] == 4500
    assert payload["models"][0]["share_pct"] == pytest.approx(100.0)


def test_db_created_with_owner_only_permissions(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir()
    db_path = tmp_path / "secure" / "usage.db"

    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert stat.S_IMODE(db_path.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(db_path.stat().st_mode) == 0o600


def test_appended_lines_read_only_delta_bytes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-gamma--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    sess_file = sessions_dir / "s.jsonl"

    initial = _session_header("s1", "/workspace/gamma", "2026-05-10T09:00:00Z") + _assistant_turn(
        ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.10
    )
    sess_file.write_text(initial, encoding="utf-8")
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)

    parse_offsets: list[int] = []
    orig_parse = usage_db._parse_file_delta

    def _spy(*args: Any, **kwargs: Any) -> Any:
        parse_offsets.append(int(args[3]))
        return orig_parse(*args, **kwargs)

    monkeypatch.setattr(usage_db, "_parse_file_delta", _spy)
    with open(sess_file, "ab") as fh:
        fh.write(
            _assistant_turn(
                ts="2026-05-10T09:02:00Z", provider="openai", model="gpt-5", inp=200, out=80, cost_total=0.20
            ).encode("utf-8")
        )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    assert parse_offsets == [len(initial.encode("utf-8"))]
    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["turns"] == 2
    assert res["totals"]["cost_usd"] == pytest.approx(0.30)


def test_idle_file_with_partial_line_skips_rereads_until_completed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-partial--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    sess_file = sessions_dir / "s.jsonl"

    turn1 = _assistant_turn(
        ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.10
    )
    turn2 = _assistant_turn(
        ts="2026-05-10T09:02:00Z", provider="openai", model="gpt-5", inp=200, out=80, cost_total=0.20
    )
    header = _session_header("s1", "/workspace/partial", "2026-05-10T09:00:00Z")
    half_a, half_b = turn2[:40], turn2[40:]
    sess_file.write_bytes((header + turn1 + half_a).encode("utf-8"))

    usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    assert usage_db.query_usage(period="all", db_path=db_path)["totals"]["turns"] == 1

    # While idle with unchanged partial trailing line, 0 bytes should be read.
    parse_offsets: list[int] = []
    orig_parse = usage_db._parse_file_delta

    def _spy(*args: Any, **kwargs: Any) -> Any:
        parse_offsets.append(int(args[3]))
        return orig_parse(*args, **kwargs)

    monkeypatch.setattr(usage_db, "_parse_file_delta", _spy)
    idle_stats = usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    assert idle_stats["files_updated"] == 0
    assert parse_offsets == []

    # Once the trailing line completes, byte_offset picks it up without double-counting turn1.
    with open(sess_file, "ab") as fh:
        fh.write(half_b.encode("utf-8"))
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    assert parse_offsets == [len((header + turn1).encode("utf-8"))]
    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["turns"] == 2
    assert res["totals"]["cost_usd"] == pytest.approx(0.30)


def test_rewritten_or_replaced_session_file_reindexes_from_offset_zero(tmp_path: Path) -> None:
    # Three rewrite shapes that must all reindex from byte offset 0: a file
    # shrunk in place, a same-inode in-place rewrite, and an os.replace swap.
    sessions_dir = tmp_path / "sessions"
    db_path = tmp_path / "usage.db"

    shrink_dir = sessions_dir / "--workspace-shrink--"
    shrink_dir.mkdir(parents=True)
    shrink_file = shrink_dir / "s.jsonl"
    shrink_file.write_text(
        _session_header("s1", "/workspace/shrink", "2026-05-10T09:00:00Z")
        + _assistant_turn(ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.10)
        + _assistant_turn(
            ts="2026-05-10T09:02:00Z", provider="openai", model="gpt-5", inp=200, out=80, cost_total=0.20
        ),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    shrink_file.write_text(
        _session_header("s1", "/workspace/shrink", "2026-05-10T09:00:00Z")
        + _assistant_turn(ts="2026-05-10T09:05:00Z", provider="openai", model="gpt-5", inp=50, out=25, cost_total=0.05),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)

    rewrite_dir = sessions_dir / "--workspace-rewrite--"
    rewrite_dir.mkdir()
    rewrite_file = rewrite_dir / "s.jsonl"
    rewrite_file.write_text(
        _session_header("s-old", "/workspace/rewrite", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.99
        ),
        encoding="utf-8",
    )
    orig_ino = rewrite_file.stat().st_ino
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    # Truncate and rewrite in-place on the SAME inode with a larger payload.
    with open(rewrite_file, "w", encoding="utf-8") as fh:
        fh.write(
            _session_header("s-new-longer-id", "/workspace/rewrite", "2026-05-10T10:00:00Z")
            + _assistant_turn(
                ts="2026-05-10T10:01:00Z", provider="anthropic", model="claude", inp=300, out=150, cost_total=0.42
            )
        )
    assert rewrite_file.stat().st_ino == orig_ino
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)

    replace_dir = sessions_dir / "--workspace-replace--"
    replace_dir.mkdir()
    replace_file = replace_dir / "s.jsonl"
    replace_file.write_text(
        _session_header("s1", "/workspace/replace", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.10
        ),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    replacement = tmp_path / "replacement.jsonl"
    replacement.write_text(
        _session_header("s2", "/workspace/replace", "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="openai", model="gpt-5", inp=400, out=100, cost_total=0.40
        )
        + _assistant_turn(
            ts="2026-05-10T10:02:00Z", provider="openai", model="gpt-5", inp=400, out=100, cost_total=0.40
        ),
        encoding="utf-8",
    )
    os.replace(replacement, replace_file)
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)

    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["turns"] == 4  # 1 shrunk + 1 rewritten + 2 replaced
    assert res["totals"]["cost_usd"] == pytest.approx(0.05 + 0.42 + 0.80)
    assert {m["model"] for m in res["models"]} == {"gpt-5", "claude"}


def test_deleted_file_prunes_indexed_rows(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-del--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    sess_file = sessions_dir / "s.jsonl"

    sess_file.write_text(
        _session_header("s1", "/workspace/del", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.10
        ),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)

    sess_file.unlink()
    stats = usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    assert stats["files_indexed"] == 0
    assert stats["files_pruned"] == 1
    conn = sqlite3.connect(str(db_path))
    try:
        assert conn.execute("SELECT COUNT(*) FROM usage_buckets").fetchone()[0] == 0
    finally:
        conn.close()


def test_concurrent_sync_writers_do_not_double_count(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-race--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    sess_file = sessions_dir / "s.jsonl"

    sess_file.write_text(
        _session_header("s1", "/workspace/race", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.10
        ),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)

    # Append 20 turns, then launch two OS processes racing to sync the same DB simultaneously.
    with open(sess_file, "ab") as fh:
        for idx in range(20):
            fh.write(
                _assistant_turn(
                    ts=f"2026-05-10T09:{idx + 2:02d}:00Z",
                    provider="openai",
                    model="gpt-5",
                    inp=100,
                    out=50,
                    cost_total=0.05,
                ).encode("utf-8")
            )

    ctx = multiprocessing.get_context("spawn")
    p1 = ctx.Process(target=_sync_worker_entry, args=(str(db_path), str(tmp_path / "sessions")))
    p2 = ctx.Process(target=_sync_worker_entry, args=(str(db_path), str(tmp_path / "sessions")))
    p1.start()
    p2.start()
    p1.join(timeout=30)
    p2.join(timeout=30)
    assert p1.exitcode == 0
    assert p2.exitcode == 0

    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["turns"] == 21
    assert res["totals"]["cost_usd"] == pytest.approx(1.10)


def test_failed_directory_scan_preserves_existing_usage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sessions_dir = tmp_path / "sessions"
    proj_dir = sessions_dir / "--workspace-keep--"
    proj_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    (proj_dir / "s.jsonl").write_text(
        _session_header("s1", "/workspace/keep", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.50
        ),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)

    # Simulate transient OSError when scanning sessions_dir
    def _boom(_path: Any) -> Any:
        raise PermissionError("transient directory error")

    monkeypatch.setattr(os, "scandir", _boom)
    stats = usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert stats["files_pruned"] == 0
    assert stats["files_indexed"] == 1
    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["cost_usd"] == pytest.approx(0.50)


def test_unreadable_session_file_logs_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-warn--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    (sessions_dir / "s.jsonl").write_text(
        _session_header("s1", "/workspace/warn", "2026-05-10T09:00:00Z"),
        encoding="utf-8",
    )

    def _fail_parse(*_args: Any, **_kwargs: Any) -> Any:
        raise PermissionError("cannot read session file")

    monkeypatch.setattr(usage_db, "_parse_file_delta", _fail_parse)
    with caplog.at_level(logging.WARNING, logger="statuspage_usage_db"):
        usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)

    assert any("read_session_file_failed" in rec.getMessage() for rec in caplog.records)


def test_day_bucketing_uses_local_timezone() -> None:
    # Build an explicit timestamp with a non-UTC offset and verify _day_from_ts
    # converts to the host's local calendar day rather than slicing raw UTC prefix.
    utc_dt = datetime(2026, 5, 10, 23, 30, 0, tzinfo=UTC)
    expected_local_day = utc_dt.astimezone().strftime("%Y-%m-%d")
    assert usage_db._day_from_ts("2026-05-10T23:30:00Z", 0.0) == expected_local_day


def test_period_filtering_returns_expected_ranges(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-periods--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    local_tz = datetime.now().astimezone().tzinfo
    assert local_tz is not None
    ts_today = datetime(2026, 5, 30, 12, 0, 0, tzinfo=local_tz).isoformat()
    ts_5d = datetime(2026, 5, 25, 12, 0, 0, tzinfo=local_tz).isoformat()
    ts_20d = datetime(2026, 5, 10, 12, 0, 0, tzinfo=local_tz).isoformat()
    ts_old = datetime(2026, 4, 1, 12, 0, 0, tzinfo=local_tz).isoformat()

    (sessions_dir / "s.jsonl").write_text(
        _session_header("sess-p", "/workspace/periods", ts_old)
        + _assistant_turn(ts=ts_today, provider="anthropic", model="m1", inp=100, out=50, cost_total=1.0)
        + _assistant_turn(ts=ts_5d, provider="anthropic", model="m1", inp=100, out=50, cost_total=2.0)
        + _assistant_turn(ts=ts_20d, provider="anthropic", model="m1", inp=100, out=50, cost_total=4.0)
        + _assistant_turn(ts=ts_old, provider="anthropic", model="m1", inp=100, out=50, cost_total=8.0),
        encoding="utf-8",
    )

    usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    ref = date(2026, 5, 30)

    assert usage_db.query_usage(period="today", db_path=db_path, today=ref)["totals"]["cost_usd"] == pytest.approx(1.0)
    assert usage_db.query_usage(period="7d", db_path=db_path, today=ref)["totals"]["cost_usd"] == pytest.approx(3.0)
    assert usage_db.query_usage(period="30d", db_path=db_path, today=ref)["totals"]["cost_usd"] == pytest.approx(7.0)
    assert usage_db.query_usage(period="all", db_path=db_path, today=ref)["totals"]["cost_usd"] == pytest.approx(15.0)
    with pytest.raises(ValueError, match="invalid period"):
        usage_db.query_usage(period="99d", db_path=db_path)


def test_usage_entry_type_is_indexed(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-u--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    usage_entry = (
        json.dumps({
            "type": "usage",
            "id": "u1",
            "parentId": None,
            "timestamp": "2026-05-15T12:00:00Z",
            "kind": "cache_warm",
            "provider": "anthropic",
            "model": "claude-sonnet-4-5",
            "usage": {
                "input": 200,
                "output": 0,
                "cacheRead": 0,
                "cacheWrite": 1000,
                "totalTokens": 1200,
                "cost": {"total": 0.04},
            },
        })
        + "\n"
    )
    (sessions_dir / "u.jsonl").write_text(
        _session_header("sess-u", "/workspace/u", "2026-05-15T11:59:00Z") + usage_entry,
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    assert data["totals"]["turns"] == 1
    assert data["totals"]["total_tokens"] == 1200
    assert data["totals"]["cost_usd"] == pytest.approx(0.04)


def test_malformed_jsonl_line_is_skipped_safely(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-mal--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    (sessions_dir / "m.jsonl").write_text(
        _session_header("sess-m", "/workspace/mal", "2026-05-15T11:59:00Z")
        + '{"type":"message","broken json\n'
        + _assistant_turn(
            ts="2026-05-15T12:00:00Z", provider="anthropic", model="m1", inp=100, out=50, cost_total=0.02
        ),
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    assert data["totals"]["turns"] == 1
    assert data["totals"]["cost_usd"] == pytest.approx(0.02)


def test_statuspage_server_serves_and_filters_usage_api(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    proj_dir = sessions_dir / "--workspace-cal--"
    proj_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    local_tz = datetime.now().astimezone().tzinfo
    assert local_tz is not None
    turns = [
        (datetime(2026, 5, 10, 12, 0, 0, tzinfo=local_tz), 1.0),
        (datetime(2026, 5, 12, 12, 0, 0, tzinfo=local_tz), 2.0),
        (datetime(2026, 5, 15, 12, 0, 0, tzinfo=local_tz), 4.0),
        (datetime(2026, 5, 20, 12, 0, 0, tzinfo=local_tz), 8.0),
    ]
    (proj_dir / "cal.jsonl").write_text(
        _session_header("sess-cal", "/workspace/cal", turns[0][0].isoformat())
        + "".join(
            _assistant_turn(ts=ts.isoformat(), provider="anthropic", model="m1", inp=100, out=50, cost_total=cost)
            for ts, cost in turns
        ),
        encoding="utf-8",
    )

    stop_event = threading.Event()
    server = statuspage_server.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        statuspage_server.StatusPageHandler,
        targets=[],
        multi_repo=True,
        hub_mode=True,
        stop_event=stop_event,
        usage_db_path=db_path,
        usage_sessions_dir=sessions_dir,
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base = f"http://127.0.0.1:{server.server_port}/api/usage"
        # The first query triggers the on-demand sync from sessions_dir.
        with urlopen(f"{base}?period=all", timeout=5) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
        assert data["period"] == "all"
        assert data["totals"]["cost_usd"] == pytest.approx(15.0)
        assert data["projects"][0]["project_name"] == "cal"
        assert data["projects"][0]["sessions"][0]["models"][0]["model"] == "m1"

        with urlopen(f"{base}?from=2026-05-12&to=2026-05-15", timeout=5) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
        assert data["period"] == "custom"
        assert data["date_range"] == {"from": "2026-05-12", "to": "2026-05-15"}
        assert data["active_days"] == ["2026-05-10", "2026-05-12", "2026-05-15", "2026-05-20"]
        assert data["totals"]["cost_usd"] == pytest.approx(6.0)
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_statuspage_server_usage_rejects_bad_queries(tmp_path: Path) -> None:
    stop_event = threading.Event()
    server = statuspage_server.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        statuspage_server.StatusPageHandler,
        targets=[],
        multi_repo=True,
        hub_mode=True,
        stop_event=stop_event,
        usage_db_path=tmp_path / "usage.db",
        usage_sessions_dir=tmp_path / "sessions",
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base = f"http://127.0.0.1:{server.server_port}/api/usage"
        for query in ("period=bogus", "from=2026-02-30", "from=2026-05-20&to=2026-05-10"):
            with pytest.raises(HTTPError) as exc_info:
                urlopen(f"{base}?{query}", timeout=5)
            assert exc_info.value.code == 400
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_statuspage_server_usage_honors_configured_bind(tmp_path: Path) -> None:
    # 1. Bound to loopback (127.0.0.1): /api/usage strictly rejects non-loopback Host/Origin
    lb_stop = threading.Event()
    lb_server = statuspage_server.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        statuspage_server.StatusPageHandler,
        targets=[],
        multi_repo=True,
        hub_mode=True,
        stop_event=lb_stop,
        usage_db_path=tmp_path / "usage-lb.db",
        usage_sessions_dir=tmp_path / "sessions-lb",
    )
    lb_thread = threading.Thread(target=lb_server.serve_forever, daemon=True)
    lb_thread.start()
    try:
        bad_req = Request(
            f"http://127.0.0.1:{lb_server.server_port}/api/usage",
            headers={"Host": f"192.168.1.50:{lb_server.server_port}"},
        )
        with pytest.raises(HTTPError) as host_exc:
            urlopen(bad_req, timeout=5)
        assert host_exc.value.code == 403
    finally:
        lb_stop.set()
        lb_server.shutdown()
        lb_server.server_close()
        lb_thread.join(timeout=2)

    # 2. Bound non-loopback (0.0.0.0): /api/usage allows IP Host + same-origin, blocks DNS-rebinding & cross-origin
    lan_stop = threading.Event()
    lan_server = statuspage_server.StatusPageHTTPServer(
        ("0.0.0.0", 0),
        statuspage_server.StatusPageHandler,
        targets=[],
        multi_repo=True,
        hub_mode=True,
        stop_event=lan_stop,
        usage_db_path=tmp_path / "usage-lan.db",
        usage_sessions_dir=tmp_path / "sessions-lan",
    )
    lan_thread = threading.Thread(target=lan_server.serve_forever, daemon=True)
    lan_thread.start()
    try:
        port = lan_server.server_port
        ok_req = Request(
            f"http://127.0.0.1:{port}/api/usage?period=all",
            headers={"Host": f"192.168.1.50:{port}", "Origin": f"http://192.168.1.50:{port}"},
        )
        with urlopen(ok_req, timeout=5) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["period"] == "all"

        for bad_headers in (
            {"Host": f"rebind.evil.com:{port}"},
            {"Host": f"192.168.1.50:{port}", "Origin": "https://evil.example"},
            {"Host": f"192.168.1.50:{port}", "Origin": "http://localhost:3000"},
        ):
            bad_req = Request(f"http://127.0.0.1:{port}/api/usage", headers=bad_headers)
            with pytest.raises(HTTPError) as exc:
                urlopen(bad_req, timeout=5)
            assert exc.value.code == 403
    finally:
        lan_stop.set()
        lan_server.shutdown()
        lan_server.server_close()
        lan_thread.join(timeout=2)


def test_verify_statuspage_passes_with_usage_tab(tmp_path: Path) -> None:
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    _render_minimal_statuspage(out_dir)
    assert verify_statuspage.main(["--out", str(out_dir)]) == 0


@pytest.mark.parametrize("removed_id", ["sidebar-usage-tab", "usage-tree-toggle"])
def test_verify_statuspage_fails_when_usage_markup_missing(tmp_path: Path, removed_id: str) -> None:
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    rendered = _render_minimal_statuspage(out_dir)
    (out_dir / "index.html").write_text(rendered.replace(f'id="{removed_id}"', 'id="removed"'), encoding="utf-8")
    assert verify_statuspage.main(["--out", str(out_dir)]) == 1


def test_duplicate_session_ids_receive_unique_session_keys(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    (sessions_dir / "--workspace-dup--").mkdir(parents=True)
    (sessions_dir / "--workspace-dup-.worktrees-wt1--").mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sessions_dir / "--workspace-dup--" / "a.jsonl").write_text(
        _session_header("shared-session-uuid-1234567890", "/workspace/dup", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.50
        ),
        encoding="utf-8",
    )
    (sessions_dir / "--workspace-dup-.worktrees-wt1--" / "b.jsonl").write_text(
        _session_header("shared-session-uuid-1234567890", "/workspace/dup/.worktrees/wt1", "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )

    data_all = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=sessions_dir, force=True)
    # Worktree sessions collapse into the parent project, each with its own cwd.
    assert data_all["totals"]["projects"] == 1
    assert data_all["totals"]["sessions"] == 2
    assert data_all["projects"][0]["project_key"] == "/workspace/dup"
    sessions = data_all["projects"][0]["sessions"]
    assert len(sessions) == 2
    assert sessions[0]["session_key"] != sessions[1]["session_key"]
    assert sessions[0]["session_key"].startswith("shared-session-uuid-1234567890#")
    assert sessions[1]["session_key"].startswith("shared-session-uuid-1234567890#")

    # Verify session_key is period-invariant even when only one copy is active in a narrower period
    local_tz = datetime.now().astimezone().tzinfo
    assert local_tz is not None
    ts_today = datetime(2026, 5, 30, 12, 0, 0, tzinfo=local_tz).isoformat()
    with open(sessions_dir / "--workspace-dup-.worktrees-wt1--" / "b.jsonl", "ab") as fh:
        fh.write(
            _assistant_turn(ts=ts_today, provider="openai", model="gpt-5", inp=50, out=25, cost_total=0.05).encode(
                "utf-8"
            )
        )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    today_data = usage_db.query_usage(period="today", db_path=db_path, today=date(2026, 5, 30))
    all_after = usage_db.query_usage(period="all", db_path=db_path, today=date(2026, 5, 30))
    today_key = today_data["projects"][0]["sessions"][0]["session_key"]
    all_keys = {s["session_cwd"]: s["session_key"] for s in all_after["projects"][0]["sessions"]}
    assert today_key == all_keys["/workspace/dup/.worktrees/wt1"]


def test_usage_db_tracks_per_kind_breakdown(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    (sessions_dir / "--workspace-kinds--").mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    subagent_entry = (
        json.dumps({
            "type": "usage",
            "id": "u-sub-1",
            "parentId": "m1",
            "timestamp": "2026-05-10T09:02:00Z",
            "kind": "subagent",
            "provider": "anthropic",
            "model": "claude-sonnet-4-5",
            "note": "python-expert",
            "usage": {
                "input": 300,
                "output": 100,
                "cacheRead": 0,
                "cacheWrite": 0,
                "totalTokens": 400,
                "cost": {"total": 0.15},
            },
        })
        + "\n"
    )
    advisor_entry = (
        json.dumps({
            "type": "usage",
            "id": "u-adv-1",
            "parentId": "u-sub-1",
            "timestamp": "2026-05-10T09:03:00Z",
            "kind": "advisor",
            "provider": "google",
            "model": "gemini-2.5-flash",
            "note": "interval",
            "usage": {
                "input": 100,
                "output": 20,
                "cacheRead": 0,
                "cacheWrite": 0,
                "totalTokens": 120,
                "cost": {"total": 0.05},
            },
        })
        + "\n"
    )

    (sessions_dir / "--workspace-kinds--" / "session.jsonl").write_text(
        _session_header("sess-kinds", "/workspace/kinds", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z",
            provider="anthropic",
            model="claude-sonnet-4-5",
            inp=500,
            out=100,
            cost_total=0.80,
        )
        + subagent_entry
        + advisor_entry,
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert data["totals"]["cost_usd"] == pytest.approx(1.0)
    assert data["totals"]["turns"] == 3

    kinds = {k["kind"]: k for k in data["kinds"]}
    assert set(kinds.keys()) == {"assistant", "subagent", "advisor"}
    assert kinds["assistant"]["cost_usd"] == pytest.approx(0.80)
    assert kinds["subagent"]["cost_usd"] == pytest.approx(0.15)
    assert kinds["advisor"]["cost_usd"] == pytest.approx(0.05)
    assert [k["kind"] for k in data["kinds"]] == ["assistant", "subagent", "advisor"]

    proj_kinds = {k["kind"]: k for k in data["projects"][0]["kinds"]}
    sess_kinds = {k["kind"]: k for k in data["projects"][0]["sessions"][0]["kinds"]}
    assert set(proj_kinds.keys()) == {"assistant", "subagent", "advisor"}
    assert set(sess_kinds.keys()) == {"assistant", "subagent", "advisor"}


def test_usage_db_tracks_decision_model_kind_and_cost(tmp_path: Path) -> None:
    """Decision-model usage entries (`kind: 'decision'`, 0 output tokens) roll up everywhere (#1857)."""
    sessions_dir = tmp_path / "sessions"
    (sessions_dir / "--workspace-decision--").mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    decision_entry = (
        json.dumps({
            "type": "usage",
            "id": "u-dec-1",
            "parentId": "turn-1",
            "timestamp": "2026-05-10T09:04:00Z",
            "kind": "decision",
            "provider": "google",
            "model": "gemini-decision-2",
            "note": "bash-policy",
            "usage": {
                "input": 10000,
                "output": 0,
                "cacheRead": 0,
                "cacheWrite": 0,
                "totalTokens": 10000,
                "cost": {"input": 0.001, "output": 0.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 0.001},
            },
        })
        + "\n"
    )

    (sessions_dir / "--workspace-decision--" / "session.jsonl").write_text(
        _session_header("sess-decision", "/workspace/decision", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z",
            provider="anthropic",
            model="claude-sonnet-4-5",
            inp=500,
            out=100,
            cost_total=0.25,
        )
        + decision_entry,
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert data["totals"]["cost_usd"] == pytest.approx(0.251)
    assert data["totals"]["turns"] == 2
    assert data["totals"]["input_tokens"] == 10500
    assert data["totals"]["output_tokens"] == 100

    models = {(m["provider"], m["model"]): m for m in data["models"]}
    assert ("google", "gemini-decision-2") in models
    assert models[("google", "gemini-decision-2")]["cost_usd"] == pytest.approx(0.001)
    assert models[("google", "gemini-decision-2")]["input_tokens"] == 10000
    assert models[("google", "gemini-decision-2")]["output_tokens"] == 0

    kinds = {k["kind"]: k for k in data["kinds"]}
    assert set(kinds.keys()) == {"assistant", "decision"}
    assert kinds["decision"]["cost_usd"] == pytest.approx(0.001)
    assert kinds["decision"]["input_tokens"] == 10000
    assert kinds["decision"]["turns"] == 1

    proj = data["projects"][0]
    assert proj["cost_usd"] == pytest.approx(0.251)
    proj_kinds = {k["kind"]: k for k in proj["kinds"]}
    assert proj_kinds["decision"]["cost_usd"] == pytest.approx(0.001)

    sess = proj["sessions"][0]
    assert sess["cost_usd"] == pytest.approx(0.251)
    sess_kinds = {k["kind"]: k for k in sess["kinds"]}
    assert sess_kinds["decision"]["cost_usd"] == pytest.approx(0.001)


def test_usage_db_migrates_legacy_schema_without_kind_column(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    (sessions_dir / "--workspace-legacy--").mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE indexed_files (
            path TEXT PRIMARY KEY,
            inode INTEGER NOT NULL,
            mtime_ns INTEGER NOT NULL,
            size INTEGER NOT NULL,
            byte_offset INTEGER NOT NULL DEFAULT 0,
            prefix_hash TEXT NOT NULL DEFAULT '',
            project_key TEXT NOT NULL,
            project_name TEXT NOT NULL,
            session_id TEXT NOT NULL DEFAULT '',
            session_cwd TEXT NOT NULL DEFAULT '',
            session_name TEXT NOT NULL DEFAULT '',
            first_ts TEXT NOT NULL DEFAULT '',
            last_ts TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE usage_buckets (
            file_path TEXT NOT NULL,
            day TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            turns INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            cost_usd REAL NOT NULL DEFAULT 0.0,
            PRIMARY KEY (file_path, day, provider, model)
        );
        INSERT INTO indexed_files (path, inode, mtime_ns, size, project_key, project_name)
        VALUES ('/stale/old.jsonl', 1, 1, 10, '/stale', 'stale');
        """
    )
    conn.close()

    (sessions_dir / "--workspace-legacy--" / "session.jsonl").write_text(
        _session_header("sess-legacy", "/workspace/legacy", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z",
            provider="anthropic",
            model="claude-sonnet-4-5",
            inp=100,
            out=50,
            cost_total=0.25,
        ),
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert data["totals"]["cost_usd"] == pytest.approx(0.25)
    assert [k["kind"] for k in data["kinds"]] == ["assistant"]

    conn = sqlite3.connect(str(db_path))
    cols = {row[1] for row in conn.execute("PRAGMA table_info(usage_buckets)").fetchall()}
    stale = conn.execute("SELECT path FROM indexed_files WHERE path = '/stale/old.jsonl'").fetchall()
    conn.close()
    assert "kind" in cols
    assert stale == []


def _seed_multiday_usage_db(tmp_path: Path) -> tuple[Path, Path]:
    sessions_dir = tmp_path / "sessions"
    proj_dir = sessions_dir / "--workspace-cal--"
    proj_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    local_tz = datetime.now().astimezone().tzinfo
    assert local_tz is not None
    ts_d1 = datetime(2026, 5, 10, 12, 0, 0, tzinfo=local_tz).isoformat()
    ts_d2 = datetime(2026, 5, 12, 12, 0, 0, tzinfo=local_tz).isoformat()
    ts_d3 = datetime(2026, 5, 15, 12, 0, 0, tzinfo=local_tz).isoformat()
    ts_d4 = datetime(2026, 5, 20, 12, 0, 0, tzinfo=local_tz).isoformat()

    (proj_dir / "cal.jsonl").write_text(
        _session_header("sess-cal", "/workspace/cal", ts_d1)
        + _assistant_turn(ts=ts_d1, provider="anthropic", model="m1", inp=100, out=50, cost_total=1.0)
        + _assistant_turn(ts=ts_d2, provider="anthropic", model="m1", inp=100, out=50, cost_total=2.0)
        + _assistant_turn(ts=ts_d3, provider="anthropic", model="m1", inp=100, out=50, cost_total=4.0)
        + _assistant_turn(ts=ts_d4, provider="anthropic", model="m1", inp=100, out=50, cost_total=8.0),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    return db_path, sessions_dir


@pytest.mark.parametrize(
    ("from_day", "to_day", "date_range", "expected_cost", "expected_turns"),
    [
        ("2026-05-12", "2026-05-12", {"from": "2026-05-12", "to": "2026-05-12"}, 2.0, 1),
        ("2026-05-12", "2026-05-15", {"from": "2026-05-12", "to": "2026-05-15"}, 6.0, 2),
        ("2026-05-15", None, {"from": "2026-05-15", "to": None}, 12.0, 2),
        (None, "2026-05-12", {"from": None, "to": "2026-05-12"}, 3.0, 2),
    ],
)
def test_query_usage_date_ranges(
    tmp_path: Path,
    from_day: str | None,
    to_day: str | None,
    date_range: dict[str, str | None],
    expected_cost: float,
    expected_turns: int,
) -> None:
    db_path, _ = _seed_multiday_usage_db(tmp_path)
    data = usage_db.query_usage(from_day=from_day, to_day=to_day, db_path=db_path)
    assert data["period"] == "custom"
    assert data["date_range"] == date_range
    assert data["totals"]["cost_usd"] == pytest.approx(expected_cost)
    assert data["totals"]["turns"] == expected_turns
    # Active days are reported sorted across the whole DB, not just the window.
    assert data["active_days"] == ["2026-05-10", "2026-05-12", "2026-05-15", "2026-05-20"]


def test_query_usage_rejects_invalid_date_ranges(tmp_path: Path) -> None:
    db_path = tmp_path / "missing.db"
    for bad in ("2026-5-1", "not-a-date", "2026-02-30", "2026-13-01"):
        with pytest.raises(ValueError, match="invalid from date"):
            usage_db.query_usage(from_day=bad, db_path=db_path)
        with pytest.raises(ValueError, match="invalid to date"):
            usage_db.query_usage(to_day=bad, db_path=db_path)
    with pytest.raises(ValueError, match="must be <= to"):
        usage_db.query_usage(from_day="2026-05-20", to_day="2026-05-10", db_path=db_path)


def test_query_usage_active_days_uses_covering_index_without_join(tmp_path: Path) -> None:
    db_path, _ = _seed_multiday_usage_db(tmp_path)
    conn = sqlite3.connect(str(db_path))
    try:
        plan_rows = conn.execute(
            """
            EXPLAIN QUERY PLAN
            WITH RECURSIVE active_days_cte(d) AS (
                SELECT MIN(day) FROM usage_buckets WHERE day > ''
                UNION ALL
                SELECT (SELECT MIN(day) FROM usage_buckets WHERE day > active_days_cte.d)
                FROM active_days_cte
                WHERE d IS NOT NULL
            )
            SELECT d FROM active_days_cte WHERE d IS NOT NULL
            """
        ).fetchall()
    finally:
        conn.close()
    plan_text = "\n".join(str(row) for row in plan_rows)
    assert "COVERING INDEX idx_usage_buckets_day" in plan_text
    assert "indexed_files" not in plan_text


def test_query_usage_scopes_active_days_to_project_and_session(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    alpha = sessions_dir / "--workspace-alpha--"
    beta = sessions_dir / "--workspace-beta--"
    alpha.mkdir(parents=True)
    beta.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    local_tz = datetime.now().astimezone().tzinfo
    assert local_tz is not None
    ts_a1 = datetime(2026, 5, 10, 12, 0, 0, tzinfo=local_tz).isoformat()
    ts_a2 = datetime(2026, 5, 19, 12, 0, 0, tzinfo=local_tz).isoformat()
    ts_b = datetime(2026, 5, 22, 12, 0, 0, tzinfo=local_tz).isoformat()

    (alpha / "s1.jsonl").write_text(
        _session_header("sess-a1", "/workspace/alpha", ts_a1)
        + _assistant_turn(ts=ts_a1, provider="anthropic", model="m1", inp=100, out=50, cost_total=1.0),
        encoding="utf-8",
    )
    (alpha / "s2.jsonl").write_text(
        _session_header("sess-a2", "/workspace/alpha", ts_a2)
        + _assistant_turn(ts=ts_a2, provider="anthropic", model="m1", inp=100, out=50, cost_total=2.0),
        encoding="utf-8",
    )
    (beta / "b.jsonl").write_text(
        _session_header("sess-b", "/workspace/beta", ts_b)
        + _assistant_turn(ts=ts_b, provider="anthropic", model="m1", inp=100, out=50, cost_total=4.0),
        encoding="utf-8",
    )
    all_data = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=sessions_dir, force=True)
    s1_key = next(
        s["session_key"] for proj in all_data["projects"] for s in proj["sessions"] if s["session_id"] == "sess-a1"
    )

    alpha_data = usage_db.query_usage(period="all", active_days_project="/workspace/alpha", db_path=db_path)
    assert alpha_data["active_days"] == ["2026-05-10", "2026-05-19"]
    assert len(alpha_data["projects"]) == 2

    sess_data = usage_db.query_usage(
        period="all",
        active_days_project="/workspace/alpha",
        active_days_session=s1_key,
        db_path=db_path,
    )
    assert sess_data["active_days"] == ["2026-05-10"]


def test_default_sandboxes_dir_matches_podman_resolver(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PI_COMS_SANDBOX_DIR", raising=False)
    monkeypatch.setenv("PI_PEER_SANDBOX_DIR", str(tmp_path / "ignored"))
    assert usage_db.default_sandboxes_dir() == Path.home() / ".pi" / "sandboxes"

    coms_dir = tmp_path / "coms-sb"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(coms_dir))
    assert usage_db.default_sandboxes_dir() == coms_dir


def test_sandbox_meta_attributes_worktree_to_parent_repo(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    host_proj_dir = sessions_dir / "--home-alice-git-demo--"
    host_proj_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    container_name = "pi-peer-home__alice__git-worker-1-a1b2c3d4"
    sandbox_dir = sandboxes_dir / container_name
    sb_sess_dir = sandbox_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sandbox_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "worker-1",
            "project": "home__alice__git__demo",
            "sourceCwd": "/home/alice/git/demo/.worktrees/feat-1772",
            "containerName": container_name,
        }),
        encoding="utf-8",
    )
    (host_proj_dir / "host.jsonl").write_text(
        _session_header("host-s1", "/home/alice/git/demo", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z",
            provider="anthropic",
            model="claude-sonnet-4-5",
            inp=100,
            out=50,
            cost_total=0.25,
        ),
        encoding="utf-8",
    )
    (sb_sess_dir / "peer-unnamed.jsonl").write_text(
        _session_header("peer-s1", str(sandbox_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z",
            provider="google",
            model="gemini-4-carbon",
            inp=300,
            out=100,
            cost_total=0.75,
        ),
        encoding="utf-8",
    )
    (sb_sess_dir / "peer-named.jsonl").write_text(
        _session_header("peer-s2", str(sandbox_dir / "workspace"), "2026-05-10T11:00:00Z")
        + _session_info("Custom Peer Title", "2026-05-10T11:00:05Z")
        + _assistant_turn(
            ts="2026-05-10T11:01:00Z",
            provider="google",
            model="gemini-4-carbon",
            inp=200,
            out=50,
            cost_total=0.50,
        ),
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert len(data["projects"]) == 1
    proj = data["projects"][0]
    assert proj["project_key"] == "/home/alice/git/demo"
    assert proj["project_name"] == "demo"
    assert proj["sessions_count"] == 3
    assert data["totals"]["cost_usd"] == pytest.approx(1.50)

    by_id = {s["session_id"]: s for s in proj["sessions"]}
    assert by_id["peer-s1"]["session_name"] == "peer:worker-1"
    assert by_id["peer-s1"]["session_cwd"] == "/home/alice/git/demo/.worktrees/feat-1772"
    assert by_id["peer-s2"]["session_name"] == "Custom Peer Title"


def test_native_peer_sessions_receive_unified_peer_label(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    wt_dir = sessions_dir / "--home-alice-git-demo-wt--"
    wt_dir.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    # Stopped native peer recorded via piSessionId in peers/*.json
    (peers_dir / "native-stopped@home__alice__git__demo.json").write_text(
        json.dumps({
            "cname": "native-stopped",
            "project": "home__alice__git__demo",
            "cwd": "/home/alice/git/demo/.worktrees/native-1",
            "piSessionId": "native-sess-1",
            "startedAt": "2026-05-10T09:00:00Z",
            "exitedAt": "2026-05-10T09:10:00Z",
        }),
        encoding="utf-8",
    )
    # Live native peer recorded via piSessionId in peers/*.json
    (peers_dir / "native-live@home__alice__git__demo.json").write_text(
        json.dumps({
            "cname": "native-live",
            "project": "home__alice__git__demo",
            "cwd": "/home/alice/git/demo/.worktrees/native-2",
            "piSessionId": "native-sess-2",
            "startedAt": "2026-05-10T10:00:00Z",
        }),
        encoding="utf-8",
    )

    (wt_dir / "native1.jsonl").write_text(
        _session_header("native-sess-1", "/home/alice/git/demo/.worktrees/native-1", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.35
        ),
        encoding="utf-8",
    )
    (wt_dir / "native2.jsonl").write_text(
        _session_header("native-sess-2", "/home/alice/git/demo/.worktrees/native-2", "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=120, out=60, cost_total=0.45
        ),
        encoding="utf-8",
    )
    (wt_dir / "tui.jsonl").write_text(
        _session_header("tui-sess-3", "/home/alice/git/demo", "2026-05-10T11:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T11:01:00Z", provider="anthropic", model="claude-sonnet-4-5", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )
    assert len(data["projects"]) == 1
    proj = data["projects"][0]
    assert proj["project_key"] == "/home/alice/git/demo"
    assert proj["project_name"] == "demo"
    by_id = {s["session_id"]: s for s in proj["sessions"]}
    assert by_id["native-sess-1"]["session_name"] == "peer:native-stopped"
    assert by_id["native-sess-2"]["session_name"] == "peer:native-live"
    assert by_id["tui-sess-3"]["session_name"] == ""


def test_sandbox_sessions_fallback_to_coms_peers_json_for_prechange_sandboxes(tmp_path: Path) -> None:
    real_repo = tmp_path / "bob-repo"
    real_repo.mkdir()
    real_slug = str(real_repo).lstrip("/").replace("/", "__")

    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    peers_dir = tmp_path / "coms-peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    # Sandbox A: matched by container name in peers/*.json (project slug encodes worktree of real repo)
    sb_a = sandboxes_dir / "pi-peer-bob-repo-fix-1-1111aaaa"
    sb_a_sess = sb_a / "agent-dir" / "sessions" / "--workspace--"
    sb_a_sess.mkdir(parents=True)
    (peers_dir / "fix-1@bob-repo.json").write_text(
        json.dumps({
            "cname": "fix-1",
            "project": f"{real_slug}__.worktrees__fix-1",
            "cwd": str(sb_a / "workspace"),
            "container": sb_a.name,
            "startedAt": "2026-05-10T08:00:00Z",
        }),
        encoding="utf-8",
    )
    (sb_a_sess / "s1.jsonl").write_text(
        _session_header("pre-s1", str(sb_a / "workspace"), "2026-05-10T08:10:00Z")
        + _assistant_turn(
            ts="2026-05-10T08:11:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.40
        ),
        encoding="utf-8",
    )

    # Sandbox B: matched by sandbox workspace path; sourceCwd preferred over sandbox cwd
    sb_b = sandboxes_dir / "pi-peer-custom-2222bbbb"
    sb_b_sess = sb_b / "agent-dir" / "sessions" / "--workspace--"
    sb_b_sess.mkdir(parents=True)
    (peers_dir / "review-2@bob-repo.json").write_text(
        json.dumps({
            "cname": "review-2",
            "project": "custom-alias",
            "cwd": str(sb_b / "workspace"),
            "sourceCwd": f"{real_repo}/.worktrees/review-2",
            "startedAt": "2026-05-10T09:00:00Z",
        }),
        encoding="utf-8",
    )
    (sb_b_sess / "s2.jsonl").write_text(
        _session_header("pre-s2", str(sb_b / "workspace"), "2026-05-10T09:10:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:11:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.60
        ),
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )
    assert len(data["projects"]) == 1
    proj = data["projects"][0]
    assert proj["project_key"] == str(real_repo)
    assert proj["project_name"] == "bob-repo"
    assert data["totals"]["cost_usd"] == pytest.approx(1.00)
    by_id = {s["session_id"]: s for s in proj["sessions"]}
    assert by_id["pre-s1"]["session_name"] == "peer:fix-1"
    assert by_id["pre-s2"]["session_name"] == "peer:review-2"


def test_coms_slug_preserves_literal_double_underscore_dir(tmp_path: Path) -> None:
    real_dir = tmp_path / "demo__tools"
    real_dir.mkdir()
    slug = str(real_dir).lstrip("/").replace("/", "__")

    pk, pn = usage_db._project_from_coms_slug(slug)
    assert pk == str(real_dir)
    assert pn == "demo__tools"

    missing_pk, missing_pn = usage_db._project_from_coms_slug("nonexistent__alice__demo__tools")
    assert missing_pk == "coms:nonexistent__alice__demo__tools"
    assert missing_pn == "nonexistent__alice__demo__tools"


@pytest.mark.parametrize(
    ("rel_parts", "expected_name", "expected_slug_fragment"),
    [
        pytest.param(("prefix_", "child"), "child", "prefix___child", id="trailing-underscore-parent"),
        pytest.param(("prefix", "_child"), "_child", "prefix___child", id="leading-underscore-child"),
        pytest.param(
            ("prefix_", "_child"), "_child", "prefix____child", id="adjacent-trailing-and-leading-underscores"
        ),
        pytest.param(
            ("pi-pytest-iso-abc_", "demo__tools"),
            "demo__tools",
            "pi-pytest-iso-abc___demo__tools",
            id="literal-double-underscore-under-trailing-underscore-parent",
        ),
    ],
)
def test_coms_slug_resolves_underscore_boundary_dirs(
    tmp_path: Path,
    rel_parts: tuple[str, ...],
    expected_name: str,
    expected_slug_fragment: str,
) -> None:
    real_dir = tmp_path.joinpath(*rel_parts)
    real_dir.mkdir(parents=True)
    slug = str(real_dir).lstrip("/").replace("/", "__")

    assert expected_slug_fragment in slug
    assert usage_db._resolve_existing_path_from_coms_slug(slug) == str(real_dir)
    assert usage_db._project_from_coms_slug(slug) == (str(real_dir), expected_name)


def test_coms_slug_backtracks_when_trailing_underscore_prefix_lacks_child(tmp_path: Path) -> None:
    (tmp_path / "prefix_").mkdir()
    real_dir = tmp_path / "prefix" / "_child"
    real_dir.mkdir(parents=True)
    slug = str(real_dir).lstrip("/").replace("/", "__")

    assert "prefix___child" in slug
    assert usage_db._resolve_existing_path_from_coms_slug(slug) == str(real_dir)
    assert usage_db._project_from_coms_slug(slug) == (str(real_dir), "_child")


def test_coms_slug_prefers_longest_matching_segment_on_ambiguity(tmp_path: Path) -> None:
    preferred = tmp_path / "prefix_" / "child"
    alternate = tmp_path / "prefix" / "_child"
    preferred.mkdir(parents=True)
    alternate.mkdir(parents=True)
    slug = str(preferred).lstrip("/").replace("/", "__")

    assert slug == str(alternate).lstrip("/").replace("/", "__")
    assert usage_db._resolve_existing_path_from_coms_slug(slug) == str(preferred)
    assert usage_db._project_from_coms_slug(slug) == (str(preferred), "child")


@pytest.mark.parametrize(
    "slug",
    [
        "nonexistent__prefix___child",
        "nonexistent__prefix____child",
    ],
)
def test_project_from_coms_slug_returns_coms_fallback_for_missing_paths(slug: str) -> None:
    assert usage_db._project_from_coms_slug(slug) == (f"coms:{slug}", slug)


@pytest.mark.parametrize(
    "slug",
    [
        "",
        "__",
        "____",
        "..",
        "{existing}__..",
        "{existing}__.",
        "nonexistent__prefix___child",
        "nonexistent__prefix____child",
    ],
)
def test_resolve_existing_path_from_coms_slug_returns_none_for_invalid_or_missing_slugs(
    tmp_path: Path, slug: str
) -> None:
    existing_slug = str(tmp_path).lstrip("/").replace("/", "__")
    assert usage_db._resolve_existing_path_from_coms_slug(slug.format(existing=existing_slug)) is None


def test_coms_slug_rejects_oversized_slug_without_probing() -> None:
    slug = "tmp__" + "_" * (usage_db._COMS_SLUG_MAX_LEN + 100)
    mount_cache: dict[str, Any | None] = {}

    assert usage_db._resolve_existing_path_from_coms_slug(slug, mount_cache=mount_cache) is None
    assert mount_cache == {}
    assert usage_db._project_from_coms_slug(slug, mount_cache=mount_cache) == (f"coms:{slug}", slug)
    assert mount_cache == {}


def test_coms_slug_bounds_probes_and_segment_length_on_underscore_heavy_slug(tmp_path: Path) -> None:
    (tmp_path / "_" / "_").mkdir(parents=True)
    existing_slug = str(tmp_path).lstrip("/").replace("/", "__")
    suffix_len = min(2000, usage_db._COMS_SLUG_MAX_LEN - len(existing_slug) - 3)
    assert suffix_len > usage_db._COMS_SLUG_MAX_SEGMENT_BYTES
    slug = f"{existing_slug}__{'_' * suffix_len}"
    mount_cache: dict[str, Any | None] = {}

    assert usage_db._resolve_existing_path_from_coms_slug(slug, mount_cache=mount_cache) is None
    assert 0 < len(mount_cache) <= usage_db._COMS_SLUG_MAX_PROBES
    assert all(
        len(part.encode("utf-8")) <= usage_db._COMS_SLUG_MAX_SEGMENT_BYTES
        for cached_path in mount_cache
        for part in Path(cached_path).parts
    )


def test_coms_slug_respects_probe_budget_limit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / "_" / "_").mkdir(parents=True)
    existing_slug = str(tmp_path).lstrip("/").replace("/", "__")
    suffix_len = min(200, usage_db._COMS_SLUG_MAX_LEN - len(existing_slug) - 3)
    assert suffix_len > 0
    slug = f"{existing_slug}__{'_' * suffix_len}"
    mount_cache: dict[str, Any | None] = {}
    monkeypatch.setattr(usage_db, "_COMS_SLUG_MAX_PROBES", 5)

    assert usage_db._resolve_existing_path_from_coms_slug(slug, mount_cache=mount_cache) is None
    assert 0 < len(mount_cache) <= 5


def test_default_coms_dirs_reads_global_settings_coms_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_home = tmp_path / "home"
    pi_dir = fake_home / ".pi"
    pi_dir.mkdir(parents=True)
    custom_coms = tmp_path / "custom-coms"
    (pi_dir / "pi-config-settings.jsonc").write_text(
        f'// custom coms path\n{{"coms_dir": "{custom_coms}"}}\n',
        encoding="utf-8",
    )
    monkeypatch.delenv("PI_COMS_DIR", raising=False)
    monkeypatch.setattr(Path, "home", lambda: fake_home)

    dirs = usage_db.default_coms_dirs()
    assert dirs[0] == custom_coms
    assert fake_home / ".pi" / "coms" in dirs


def test_sandbox_incremental_append_updates_without_double_counting(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sandbox_dir = sandboxes_dir / "pi-peer-home__alice__app-peer-a-deadbeef"
    sb_sess_dir = sandbox_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sandbox_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "peer-a",
            "project": "home__alice__app",
            "sourceCwd": "/home/alice/app",
            "containerName": sandbox_dir.name,
        }),
        encoding="utf-8",
    )
    sb_file = sb_sess_dir / "peer.jsonl"
    sb_file.write_text(
        _session_header("peer-1", str(sandbox_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=200, out=80, cost_total=0.30
        ),
        encoding="utf-8",
    )

    s1 = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "no-peers",
        force=True,
    )
    assert s1["files_updated"] == 1

    s2 = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "no-peers",
        force=True,
    )
    assert s2["files_updated"] == 0

    with open(sb_file, "ab") as fh:
        fh.write(
            _assistant_turn(
                ts="2026-05-10T10:05:00Z",
                provider="google",
                model="gemini-4-carbon",
                inp=150,
                out=50,
                cost_total=0.45,
            ).encode("utf-8")
        )
    s3 = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "no-peers",
        force=True,
    )
    assert s3["files_updated"] == 1
    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["turns"] == 2
    assert res["totals"]["cost_usd"] == pytest.approx(0.75)


def test_sandbox_rows_retained_when_sandbox_dir_deleted(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-app--"
    host_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sandbox_dir = sandboxes_dir / "pi-peer-home__alice__app-peer-a-deadbeef"
    sb_sess_dir = sandbox_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sandbox_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "peer-a",
            "project": "home__alice__app",
            "sourceCwd": "/home/alice/app",
            "containerName": sandbox_dir.name,
        }),
        encoding="utf-8",
    )
    host_file = host_dir / "host.jsonl"
    host_file.write_text(
        _session_header("host-1", "/home/alice/app", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )
    (sb_sess_dir / "peer.jsonl").write_text(
        _session_header("peer-1", str(sandbox_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=200, out=80, cost_total=0.30
        ),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "no-peers",
        force=True,
    )

    shutil.rmtree(sandbox_dir)
    host_file.unlink()
    stats = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "no-peers",
        force=True,
    )
    assert stats["files_pruned"] == 1
    assert stats["files_indexed"] == 1
    after = usage_db.query_usage(period="all", db_path=db_path)
    assert after["totals"]["cost_usd"] == pytest.approx(0.30)
    assert after["projects"][0]["project_key"] == "/home/alice/app"
    assert after["projects"][0]["sessions"][0]["session_name"] == "peer:peer-a"


def test_host_profile_switch_prunes_old_host_rows_without_pruning_sandboxes(tmp_path: Path) -> None:
    profile_a = tmp_path / "profile-a" / "sessions"
    (profile_a / "--repo-a--").mkdir(parents=True)
    profile_b = tmp_path / "profile-b" / "sessions"
    (profile_b / "--repo-b--").mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-repo-a-w1-11112222"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({"cname": "w1", "project": "repo-a", "sourceCwd": "/work/repo-a", "containerName": sb_dir.name}),
        encoding="utf-8",
    )
    (profile_a / "--repo-a--" / "a.jsonl").write_text(
        _session_header("a1", "/work/repo-a", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )
    (sb_sess / "p1.jsonl").write_text(
        _session_header("p1", str(sb_dir / "workspace"), "2026-05-10T09:05:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:06:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.50
        ),
        encoding="utf-8",
    )
    (profile_b / "--repo-b--" / "b.jsonl").write_text(
        _session_header("b1", "/work/repo-b", "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.40
        ),
        encoding="utf-8",
    )

    usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=profile_a,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    shutil.rmtree(sb_dir)
    stats = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=profile_b,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    # Old host profile-a row is pruned, while historical sandbox row is preserved.
    assert stats["files_pruned"] == 1
    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["cost_usd"] == pytest.approx(0.90)
    assert {p["project_key"] for p in res["projects"]} == {"/work/repo-a", "/work/repo-b"}


def test_sandbox_reclone_preserves_earlier_session_provenance(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-shared-w1-aaaabbbb"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    meta_file = sb_dir / "sandbox-meta.json"
    meta_file.write_text(
        json.dumps({"cname": "w1", "project": "shared", "sourceCwd": "/work/repo-a", "containerName": sb_dir.name}),
        encoding="utf-8",
    )
    (sb_sess / "s1.jsonl").write_text(
        _session_header("s1", str(sb_dir / "workspace"), "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.30
        ),
        encoding="utf-8",
    )
    usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )

    # Re-clone same sandbox dir against repo-b and add a second session
    meta_file.write_text(
        json.dumps({"cname": "w1", "project": "shared", "sourceCwd": "/work/repo-b", "containerName": sb_dir.name}),
        encoding="utf-8",
    )
    (sb_sess / "s2.jsonl").write_text(
        _session_header("s2", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.70
        ),
        encoding="utf-8",
    )
    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    by_proj = {p["project_key"]: p["cost_usd"] for p in res["projects"]}
    assert by_proj["/work/repo-a"] == pytest.approx(0.30)
    assert by_proj["/work/repo-b"] == pytest.approx(0.70)


def test_explicit_sessions_dir_remains_hermetic(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    isolated_sess = tmp_path / "isolated-sessions" / "--home-alice-iso--"
    isolated_sess.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__main-sb1-12345678"
    sb_sess_dir = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess_dir.mkdir(parents=True)
    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "sb1",
            "project": "home__alice__main",
            "sourceCwd": "/home/alice/main",
            "containerName": sb_dir.name,
        }),
        encoding="utf-8",
    )
    (sb_sess_dir / "sb.jsonl").write_text(
        _session_header("sb-s1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.80
        ),
        encoding="utf-8",
    )
    (isolated_sess / "iso.jsonl").write_text(
        _session_header("iso-s1", "/home/alice/iso", "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.10
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(sandboxes_dir))
    monkeypatch.setenv("PI_COMS_DIR", str(tmp_path / "empty-coms"))

    iso_res = usage_db.sync_and_query_usage(
        period="all", db_path=tmp_path / "iso.db", sessions_dir=tmp_path / "isolated-sessions", force=True
    )
    assert iso_res["totals"]["sessions"] == 1
    assert iso_res["totals"]["cost_usd"] == pytest.approx(0.10)
    assert [p["project_key"] for p in iso_res["projects"]] == ["/home/alice/iso"]


def test_default_sessions_dir_automatically_scans_sandboxes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    agent_dir = tmp_path / "agent"
    (agent_dir / "sessions").mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__main-sb1-12345678"
    sb_sess_dir = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess_dir.mkdir(parents=True)
    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "sb1",
            "project": "home__alice__main",
            "sourceCwd": "/home/alice/main",
            "containerName": sb_dir.name,
        }),
        encoding="utf-8",
    )
    (sb_sess_dir / "sb.jsonl").write_text(
        _session_header("sb-s1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.80
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(agent_dir))
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(sandboxes_dir))
    monkeypatch.setenv("PI_COMS_DIR", str(tmp_path / "empty-coms"))

    def_res = usage_db.sync_and_query_usage(period="all", db_path=tmp_path / "default.db", force=True)
    assert def_res["totals"]["sessions"] == 1
    assert def_res["totals"]["cost_usd"] == pytest.approx(0.80)
    assert def_res["projects"][0]["project_key"] == "/home/alice/main"
    assert def_res["projects"][0]["sessions"][0]["session_name"] == "peer:sb1"


def test_sandbox_meta_ignores_symlink(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    secret_file = tmp_path / "secret.json"
    secret_file.write_text(json.dumps({"cname": "leaked", "sourceCwd": "/etc/secret"}), encoding="utf-8")

    sb_sym = sandboxes_dir / "pi-peer-sym-11111111"
    (sb_sym / "agent-dir" / "sessions" / "--workspace--").mkdir(parents=True)
    (sb_sym / "sandbox-meta.json").symlink_to(secret_file)
    (sb_sym / "agent-dir" / "sessions" / "--workspace--" / "s1.jsonl").write_text(
        _session_header("sym-s1", str(sb_sym / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(ts="2026-05-10T10:01:00Z", provider="openai", model="gpt-5", inp=50, out=25, cost_total=0.10),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=tmp_path / "usage.db",
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert [p["project_key"] for p in res["projects"]] == [f"sandbox:{sb_sym.name}"]


def test_sandbox_meta_ignores_fifo(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_fifo = sandboxes_dir / "pi-peer-fifo-22222222"
    (sb_fifo / "agent-dir" / "sessions" / "--workspace--").mkdir(parents=True)
    os.mkfifo(sb_fifo / "sandbox-meta.json")
    (sb_fifo / "agent-dir" / "sessions" / "--workspace--" / "s2.jsonl").write_text(
        _session_header("fifo-s2", str(sb_fifo / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(ts="2026-05-10T10:01:00Z", provider="openai", model="gpt-5", inp=50, out=25, cost_total=0.15),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=tmp_path / "usage.db",
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert [p["project_key"] for p in res["projects"]] == [f"sandbox:{sb_fifo.name}"]


def test_confined_open_rejects_symlink_escape_in_sandbox(tmp_path: Path) -> None:
    outside = tmp_path / "outside.jsonl"
    outside.write_text(
        _session_header("secret", "/etc/secret", "2026-05-10T10:00:00Z")
        + _assistant_turn(ts="2026-05-10T10:01:00Z", provider="openai", model="gpt-5", inp=99, out=1, cost_total=9.99),
        encoding="utf-8",
    )
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-escape-33333333"
    sess_sub = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sess_sub.mkdir(parents=True)
    (sess_sub / "link.jsonl").symlink_to(outside)

    assert (
        usage_db._open_confined_regular_file(
            sandboxes_dir, (sb_dir.name, "agent-dir", "sessions", "--workspace--", "link.jsonl")
        )
        is None
    )


def test_confined_open_rejects_fifo_in_sandbox(tmp_path: Path) -> None:
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-fifo-33333333"
    sess_sub = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sess_sub.mkdir(parents=True)
    os.mkfifo(sess_sub / "pipe.jsonl")

    assert (
        usage_db._open_confined_regular_file(
            sandboxes_dir, (sb_dir.name, "agent-dir", "sessions", "--workspace--", "pipe.jsonl")
        )
        is None
    )


def test_invalid_peer_numeric_totals_do_not_break_usage_reports(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-good--"
    host_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-bad-nums-44444444"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (host_dir / "good.jsonl").write_text(
        _session_header("good-1", "/home/alice/good", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )
    # Peer transcript with >64-bit integer tokens and Infinity cost
    bad_line = (
        '{"type":"message","id":"m-bad","timestamp":"2026-05-10T10:01:00Z","message":{'
        '"role":"assistant","provider":"google","model":"gemini-4-carbon","content":[],'
        '"usage":{"input":99999999999999999999999999,"output":50,"totalTokens":99999999999999999999999999,'
        '"cost":{"total":1e309}}}}\n'
    )
    (sb_sess / "bad.jsonl").write_text(
        _session_header("bad-1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z") + bad_line,
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    # Valid host session survives and JSON serialization is strictly finite (allow_nan=False).
    serialized = json.dumps(res, allow_nan=False)
    assert serialized
    assert res["totals"]["cost_usd"] == pytest.approx(0.25)


def test_oversized_peer_jsonl_line_is_skipped(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(usage_db, "_MAX_LINE_BYTES", 2048)
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-dos-55555555"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    oversized_line = '{"type":"message","usage":{"pad":"' + ("x" * 4096) + '"}}\n'
    (sb_sess / "dos.jsonl").write_text(
        _session_header("dos-1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + oversized_line
        + _assistant_turn(
            ts="2026-05-10T10:02:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.35
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert res["totals"]["cost_usd"] == pytest.approx(0.35)


def test_deeply_nested_peer_json_is_isolated(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-good--"
    host_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-nest-66666666"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (host_dir / "good.jsonl").write_text(
        _session_header("good-1", "/home/alice/good", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )
    deeply_nested = ('{"a":' * 1500) + '"usage"' + ("}" * 1500) + "\n"
    (sb_sess / "nest.jsonl").write_text(
        _session_header("nest-1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + deeply_nested
        + _assistant_turn(
            ts="2026-05-10T10:02:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.35
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert res["totals"]["cost_usd"] == pytest.approx(0.60)


def test_peer_sessions_record_kind_peer_while_keeping_subagent_separate(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__demo-pod-1-aabbccdd"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "pod-1",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
        }),
        encoding="utf-8",
    )
    (peers_dir / "nat-1@home__alice__demo.json").write_text(
        json.dumps({
            "cname": "nat-1",
            "project": "home__alice__demo",
            "cwd": "/home/alice/demo",
            "piSessionId": "nat-s1",
            "startedAt": "2026-05-10T09:00:00Z",
        }),
        encoding="utf-8",
    )

    subagent_usage = (
        json.dumps({
            "type": "usage",
            "id": "u-sub",
            "timestamp": "2026-05-10T10:02:00Z",
            "provider": "anthropic",
            "model": "claude-haiku-4-5",
            "kind": "subagent",
            "usage": {"input": 50, "output": 20, "totalTokens": 70, "cost": {"total": 0.15}},
        })
        + "\n"
    )

    # Interactive main TUI session -> kind="assistant"
    (host_dir / "tui.jsonl").write_text(
        _session_header("tui-s1", "/home/alice/demo", "2026-05-10T08:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T08:01:00Z", provider="anthropic", model="claude-sonnet-4-5", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )
    # Native peer session -> primary turn kind="peer", explicit subagent stays kind="subagent"
    (host_dir / "native-peer.jsonl").write_text(
        _session_header("nat-s1", "/home/alice/demo", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.30
        )
        + subagent_usage,
        encoding="utf-8",
    )
    # Podman sandbox peer session -> primary turn kind="peer", explicit subagent stays kind="subagent"
    (sb_sess / "podman-peer.jsonl").write_text(
        _session_header("pod-s1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=200, out=80, cost_total=0.50
        )
        + subagent_usage,
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )
    kinds_by_name = {k["kind"]: k for k in res["kinds"]}
    assert set(kinds_by_name.keys()) == {"peer", "subagent", "assistant"}
    assert kinds_by_name["peer"]["cost_usd"] == pytest.approx(0.80)
    assert kinds_by_name["peer"]["turns"] == 2
    assert kinds_by_name["subagent"]["cost_usd"] == pytest.approx(0.30)
    assert kinds_by_name["subagent"]["turns"] == 2
    assert kinds_by_name["assistant"]["cost_usd"] == pytest.approx(0.20)
    assert kinds_by_name["assistant"]["turns"] == 1


def test_previously_indexed_peer_migrates_from_assistant_to_peer_kind(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (host_dir / "peer.jsonl").write_text(
        _session_header("late-peer-1", "/home/alice/demo", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.40
        ),
        encoding="utf-8",
    )

    # First sync before peers/*.json records piSessionId -> indexed as assistant
    before = usage_db.sync_and_query_usage(
        period="all", db_path=db_path, sessions_dir=sessions_dir, coms_peers_dir=peers_dir, force=True
    )
    assert [k["kind"] for k in before["kinds"]] == ["assistant"]

    # Later peers/*.json publishes piSessionId (without modifying the JSONL file)
    peer_record = peers_dir / "late@home__alice__demo.json"
    peer_record.write_text(
        json.dumps({
            "cname": "late",
            "project": "home__alice__demo",
            "cwd": "/home/alice/demo",
            "piSessionId": "late-peer-1",
            "startedAt": "2026-05-10T09:00:00Z",
        }),
        encoding="utf-8",
    )
    migrated = usage_db.sync_and_query_usage(
        period="all", db_path=db_path, sessions_dir=sessions_dir, coms_peers_dir=peers_dir, force=True
    )
    assert [k["kind"] for k in migrated["kinds"]] == ["peer"]
    assert migrated["kinds"][0]["cost_usd"] == pytest.approx(0.40)
    assert migrated["projects"][0]["sessions"][0]["session_name"] == "peer:late"

    # Even after peers/*.json is cleaned up, is_peer persists monotonically
    peer_record.unlink()
    after_cleanup = usage_db.sync_and_query_usage(
        period="all", db_path=db_path, sessions_dir=sessions_dir, coms_peers_dir=peers_dir, force=True
    )
    assert [k["kind"] for k in after_cleanup["kinds"]] == ["peer"]
    assert after_cleanup["kinds"][0]["cost_usd"] == pytest.approx(0.40)


def test_huge_numeric_timestamp_does_not_abort_usage_sync(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-good--"
    host_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-bad-ts-77777777"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (host_dir / "good.jsonl").write_text(
        _session_header("good-1", "/home/alice/good", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="openai", model="gpt-5", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )
    huge_ts = 10**400
    (sb_sess / "huge-ts.jsonl").write_text(
        f'{{"type":"session","version":3,"id":"ts-1","timestamp":{huge_ts},"cwd":"/workspace"}}\n'
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.30
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert res["totals"]["cost_usd"] == pytest.approx(0.55)


def test_unterminated_oversized_peer_record_respects_sync_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(usage_db, "_MAX_LINE_BYTES", 512)
    monkeypatch.setattr(usage_db, "_MAX_SANDBOX_SYNC_BYTES", 2048)
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-huge-unterm-88888888"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    huge_file = sb_sess / "unterm.jsonl"
    huge_file.write_bytes(b'{"type":"message","usage":"' + (b"x" * 10000))

    usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    conn = sqlite3.connect(str(db_path))
    try:
        row = conn.execute("SELECT byte_offset, size FROM indexed_files WHERE path = ?", (str(huge_file),)).fetchone()
    finally:
        conn.close()
    assert row is not None
    # Advanced past budget-bounded chunk rather than re-reading from offset 0 or draining all 10000 bytes.
    assert 0 < int(row[0]) <= 2048
    assert int(row[1]) == int(row[0])


def test_multiday_large_buckets_do_not_overflow_query_sum(tmp_path: Path) -> None:
    db_path = tmp_path / "usage.db"
    conn = usage_db._connect(db_path, readonly=False)
    try:
        conn.execute(
            """
            INSERT INTO indexed_files (
                path, inode, mtime_ns, size, byte_offset, prefix_hash,
                project_key, project_name, session_id, session_cwd,
                session_name, first_ts, last_ts, source_kind, is_peer
            ) VALUES (
                '/sb/p.jsonl', 1, 1, 100, 100, '', '/work/demo', 'demo',
                'p1', '/work/demo', 'peer:p1', '2026-05-10T00:00:00Z',
                '2026-05-11T00:00:00Z', 'sandbox', 1
            )
            """
        )
        # Insert two daily buckets each at SQLite's max int64 to verify TOTAL() never overflows on read
        max_i64 = (1 << 63) - 1
        conn.executemany(
            """
            INSERT INTO usage_buckets VALUES (?, ?, 'google', 'gemini-4-carbon', 'peer', 1, ?, 0, 0, 0, 0, ?, 1.0)
            """,
            [("/sb/p.jsonl", "2026-05-10", max_i64, max_i64), ("/sb/p.jsonl", "2026-05-11", max_i64, max_i64)],
        )
    finally:
        conn.close()

    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["turns"] == 2
    assert res["totals"]["input_tokens"] > max_i64


def test_confined_open_supports_non_dirfd_platform_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sessions_dir = tmp_path / "sessions"
    proj_dir = sessions_dir / "--home-win-repo--"
    proj_dir.mkdir(parents=True)
    target = proj_dir / "s1.jsonl"
    target.write_text(_session_header("win-1", "/home/win/repo", "2026-05-10T09:00:00Z"), encoding="utf-8")

    monkeypatch.setattr(os, "supports_dir_fd", set())
    opened = usage_db._open_confined_regular_file(sessions_dir, ("--home-win-repo--", "s1.jsonl"))
    assert opened is not None
    fd, st = opened
    os.close(fd)
    assert stat.S_ISREG(st.st_mode)


def test_sandbox_budget_cutoff_mid_record_resumes_on_next_sync(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-budget-mid-99999999"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    header = _session_header("mid-1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
    turn1 = _assistant_turn(
        ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.25
    )
    turn2 = _assistant_turn(
        ts="2026-05-10T10:02:00Z", provider="google", model="gemini-4-carbon", inp=200, out=80, cost_total=0.50
    )
    (sb_sess / "mid.jsonl").write_text(header + turn1 + turn2, encoding="utf-8")

    # Set budget to cut off right inside turn2 (after header + turn1, before end of turn2)
    cutoff_budget = len((header + turn1).encode("utf-8")) + 20
    monkeypatch.setattr(usage_db, "_MAX_SANDBOX_SYNC_BYTES", cutoff_budget)

    first = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert first["totals"]["turns"] == 1
    assert first["totals"]["cost_usd"] == pytest.approx(0.25)

    # Without modifying the completed file on disk, the next sync must resume and capture turn2
    second = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert second["totals"]["turns"] == 2
    assert second["totals"]["cost_usd"] == pytest.approx(0.75)

    # Once fully indexed, a third sync performs 0 updates
    third_stats = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert third_stats["files_updated"] == 0


def test_resumed_oversized_record_tail_is_not_parsed_as_usage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(usage_db, "_MAX_LINE_BYTES", 512)
    monkeypatch.setattr(usage_db, "_MAX_SANDBOX_SYNC_BYTES", 1024)
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-tail-frag-12121212"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    header = _session_header("frag-1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
    # Place forged_tail starting at the EXACT 1024-byte resume boundary so sync 2 resumes directly on `{`.
    forged_tail = _assistant_turn(
        ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=999, out=999, cost_total=99.0
    )
    prefix = '{"pad":"'
    pad_len = 1024 - len(header.encode("utf-8")) - len(prefix)
    assert pad_len > 512
    oversized_with_forged_tail = prefix + ("x" * pad_len) + forged_tail
    legit_turn = _assistant_turn(
        ts="2026-05-10T10:02:00Z", provider="google", model="gemini-4-carbon", inp=100, out=50, cost_total=0.25
    )
    frag_file = sb_sess / "frag.jsonl"
    frag_file.write_text(header + oversized_with_forged_tail + legit_turn, encoding="utf-8")

    # Sync 1 stops mid-way through the oversized record right at byte 1024 (start of forged_tail)
    usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    conn = sqlite3.connect(str(db_path))
    try:
        offset_after_sync1 = int(
            conn.execute("SELECT byte_offset FROM indexed_files WHERE path = ?", (str(frag_file),)).fetchone()[0]
        )
    finally:
        conn.close()
    assert offset_after_sync1 == 1024
    assert frag_file.read_bytes()[offset_after_sync1:].startswith(forged_tail.encode("utf-8"))
    # Sync 2 (and 3 if needed) finishes draining the oversized tail without counting forged_tail,
    # then indexes legit_turn accurately.
    usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert res["totals"]["turns"] == 1
    assert res["totals"]["cost_usd"] == pytest.approx(0.25)


def test_usage_db_migrates_legacy_schema_add_parent_session_id(tmp_path: Path) -> None:
    """Legacy DB without parent_session_id migrates automatically and backfills unchanged peer rows."""
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__demo-pod-1-aabbccdd"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    pod_file = sb_sess / "pod.jsonl"
    pod_file.write_text(
        _session_header("pod-s1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.40
        ),
        encoding="utf-8",
    )
    st = pod_file.stat()

    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            CREATE TABLE indexed_files (
                path TEXT PRIMARY KEY,
                inode INTEGER NOT NULL,
                mtime_ns INTEGER NOT NULL,
                size INTEGER NOT NULL,
                byte_offset INTEGER NOT NULL DEFAULT 0,
                prefix_hash TEXT NOT NULL DEFAULT '',
                project_key TEXT NOT NULL,
                project_name TEXT NOT NULL,
                session_id TEXT NOT NULL DEFAULT '',
                session_cwd TEXT NOT NULL DEFAULT '',
                session_name TEXT NOT NULL DEFAULT '',
                first_ts TEXT NOT NULL DEFAULT '',
                last_ts TEXT NOT NULL DEFAULT '',
                source_kind TEXT NOT NULL DEFAULT 'host',
                is_peer INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE usage_buckets (
                file_path TEXT NOT NULL,
                day TEXT NOT NULL,
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                kind TEXT NOT NULL DEFAULT 'assistant',
                turns INTEGER NOT NULL DEFAULT 0,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_write_tokens INTEGER NOT NULL DEFAULT 0,
                reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                total_tokens INTEGER NOT NULL DEFAULT 0,
                cost_usd REAL NOT NULL DEFAULT 0.0,
                PRIMARY KEY (file_path, day, provider, model, kind),
                FOREIGN KEY (file_path) REFERENCES indexed_files(path) ON DELETE CASCADE
            );
            """
        )
        conn.execute(
            """
            INSERT INTO indexed_files VALUES (?, ?, ?, ?, ?, '', '/home/alice/demo', 'demo',
                'pod-s1', '/home/alice/demo', 'peer:pod-1', '2026-05-10T10:00:00Z', '2026-05-10T10:01:00Z',
                'sandbox', 1)
            """,
            (str(pod_file), st.st_ino, st.st_mtime_ns, st.st_size, st.st_size),
        )
        conn.execute(
            "INSERT INTO usage_buckets VALUES "
            "(?, '2026-05-10', 'google', 'gemini-4-neon', 'peer', 1, 100, 50, 0, 0, 0, 150, 0.40)",
            (str(pod_file),),
        )
        conn.commit()
    finally:
        conn.close()

    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "pod-1",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
            "parentPiSessionId": "main-uuid-1234",
        }),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )
    sess = res["projects"][0]["sessions"][0]
    assert sess["is_peer"] is True
    assert sess["parent_session_id"] == "main-uuid-1234"


def test_usage_db_podman_peer_falls_back_to_coms_peer_created_by_session(tmp_path: Path) -> None:
    """Pre-existing Podman sandbox without parentPiSessionId links via ~/.pi/coms/peers/*.json createdBySession."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__demo-pod-old-11223344"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "pod-old",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
        }),
        encoding="utf-8",
    )
    (peers_dir / "pod-old@home__alice__demo.json").write_text(
        json.dumps({
            "cname": "pod-old",
            "project": "home__alice__demo",
            "container": sb_dir.name,
            "createdBySession": "main-uuid-existing",
            "parentSessionId": "9999:/home/alice/demo",
            "startedAt": "2026-05-10T09:00:00Z",
        }),
        encoding="utf-8",
    )
    (sb_sess / "pod.jsonl").write_text(
        _session_header("pod-old-s1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.35
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )
    sess = res["projects"][0]["sessions"][0]
    assert sess["is_peer"] is True
    assert sess["parent_session_id"] == "main-uuid-existing"


def test_usage_db_prefers_transcript_hint_over_sandbox_owner_on_reuse(tmp_path: Path) -> None:
    """Old unindexed sandbox transcript keeps its own owner instead of landing under a new sandbox reuser."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__demo-reused-11223344"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "reused",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
            "parentPiSessionId": "main-new",
            "parentUpdatedAt": "2026-05-10T12:00:00Z",
            "sessionParents": {"old-s1": "main-old", "preexisting-unowned": ""},
        }),
        encoding="utf-8",
    )
    (sb_sess / "old.jsonl").write_text(
        _session_header("old-s1", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )
    (sb_sess / "unowned.jsonl").write_text(
        _session_header("preexisting-unowned", str(sb_dir / "workspace"), "2026-05-10T10:30:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:31:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.15
        ),
        encoding="utf-8",
    )
    (sb_sess / "new.jsonl").write_text(
        _session_header("new-s2", str(sb_dir / "workspace"), "2026-05-10T12:05:00Z")
        + _assistant_turn(
            ts="2026-05-10T12:06:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.30
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )
    by_id = {s["session_id"]: s for s in res["projects"][0]["sessions"]}
    assert by_id["old-s1"]["parent_session_id"] == "main-old"
    assert by_id["preexisting-unowned"]["parent_session_id"] == ""
    assert by_id["new-s2"]["parent_session_id"] == "main-new"


def test_usage_db_native_peer_links_parent_via_supervision_record(tmp_path: Path) -> None:
    """Native peer links createdBySession via its supervision record in peers/*.json."""
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (peers_dir / "nat-live@home__alice__demo.json").write_text(
        json.dumps({
            "cname": "nat-live",
            "project": "home__alice__demo",
            "instanceId": "inst-live-1",
            "piSessionId": "nat-live-s1",
            "cwd": "/home/alice/demo",
            "createdBySession": "main-uuid-live",
            "startedAt": "2026-05-10T09:00:00Z",
        }),
        encoding="utf-8",
    )
    (host_dir / "main.jsonl").write_text(
        _session_header("main-uuid-live", "/home/alice/demo", "2026-05-10T08:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T08:01:00Z", provider="anthropic", model="claude-sonnet-4-5", inp=100, out=50, cost_total=0.60
        ),
        encoding="utf-8",
    )
    (host_dir / "nat-live.jsonl").write_text(
        _session_header("nat-live-s1", "/home/alice/demo", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=tmp_path / "empty-sandboxes",
        coms_peers_dir=peers_dir,
        force=True,
    )
    by_id = {s["session_id"]: s for s in res["projects"][0]["sessions"]}
    assert by_id["main-uuid-live"]["is_peer"] is False
    assert by_id["main-uuid-live"]["parent_session_id"] == ""
    assert by_id["nat-live-s1"]["is_peer"] is True
    assert by_id["nat-live-s1"]["parent_session_id"] == "main-uuid-live"


def test_usage_db_ignores_pidash_pid_cwd_parent_session_id(tmp_path: Path) -> None:
    """Peer record with only PiDash pid:cwd parentSessionId leaves parent_session_id empty."""
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (peers_dir / "nat-orphan@home__alice__demo.json").write_text(
        json.dumps({
            "cname": "nat-orphan",
            "project": "home__alice__demo",
            "cwd": "/home/alice/demo",
            "piSessionId": "nat-orphan-s1",
            "parentSessionId": "4242:/home/alice/demo",
            "startedAt": "2026-05-10T09:05:00Z",
        }),
        encoding="utf-8",
    )
    (host_dir / "nat-orphan.jsonl").write_text(
        _session_header("nat-orphan-s1", "/home/alice/demo", "2026-05-10T09:05:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:06:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.15
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=tmp_path / "empty-sandboxes",
        coms_peers_dir=peers_dir,
        force=True,
    )
    sess = res["projects"][0]["sessions"][0]
    assert sess["is_peer"] is True
    assert sess["parent_session_id"] == ""


def test_usage_db_does_not_inherit_stopped_peer_parent_for_interactive_session(tmp_path: Path) -> None:
    """Interactive session reusing a stopped peer's name is not marked as a peer or linked to its parent."""
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (peers_dir / "worker@home__alice__demo.json").write_text(
        json.dumps({
            "cname": "worker",
            "project": "home__alice__demo",
            "cwd": "/home/alice/demo",
            "createdBySession": "old-main-uuid",
            "startedAt": "2026-05-10T08:00:00Z",
            "exitedAt": "2026-05-10T08:30:00Z",
        }),
        encoding="utf-8",
    )
    (host_dir / "tui.jsonl").write_text(
        _session_header("interactive-tui-s1", "/home/alice/demo", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="anthropic", model="claude-sonnet-4-5", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=tmp_path / "empty-sandboxes",
        coms_peers_dir=peers_dir,
        force=True,
    )
    sess = res["projects"][0]["sessions"][0]
    assert sess["is_peer"] is False
    assert sess["parent_session_id"] == ""


def test_usage_db_clears_previous_parent_when_replaced_transcript_has_new_session_id(tmp_path: Path) -> None:
    """Full reindex of a path replaced with a different session_id resolves fresh ownership instead of keeping old."""
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    target = host_dir / "slot.jsonl"
    (peers_dir / "p1@home__alice__demo.json").write_text(
        json.dumps({
            "cname": "p1",
            "project": "home__alice__demo",
            "piSessionId": "peer-old-id",
            "createdBySession": "main-old-owner",
            "startedAt": "2026-05-10T08:00:00Z",
        }),
        encoding="utf-8",
    )
    target.write_text(
        _session_header("peer-old-id", "/home/alice/demo", "2026-05-10T08:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T08:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )
    res1 = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=tmp_path / "empty-sandboxes",
        coms_peers_dir=peers_dir,
        force=True,
    )
    assert res1["projects"][0]["sessions"][0]["parent_session_id"] == "main-old-owner"

    # Rewrite the same file path in place with a brand-new unrelated main session ID
    target.write_text(
        _session_header("brand-new-main-id", "/home/alice/demo", "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="anthropic", model="claude-sonnet-4-5", inp=200, out=80, cost_total=0.50
        ),
        encoding="utf-8",
    )
    res2 = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=tmp_path / "empty-sandboxes",
        coms_peers_dir=peers_dir,
        force=True,
    )
    sess = res2["projects"][0]["sessions"][0]
    assert sess["session_id"] == "brand-new-main-id"
    assert sess["is_peer"] is False
    assert sess["parent_session_id"] == ""


def test_usage_db_keeps_sandbox_session_parent_pin_over_revive_hint(tmp_path: Path) -> None:
    """Sandbox sessionParents pin beats a newer reviver's peers/*.json hint on first scan or rebuild."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__demo-revived-11223344"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "revived",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
            "parentPiSessionId": "main-reviver",
            "sessionParents": {"peer-orig-s1": "main-original"},
        }),
        encoding="utf-8",
    )
    (peers_dir / "revived@home__alice__demo.json").write_text(
        json.dumps({
            "cname": "revived",
            "project": "home__alice__demo",
            "container": sb_dir.name,
            "session": "peer-orig-s1",
            "createdBySession": "main-reviver",
            "startedAt": "2026-05-10T12:00:00Z",
        }),
        encoding="utf-8",
    )
    (sb_sess / "peer.jsonl").write_text(
        _session_header("peer-orig-s1", str(sb_dir / "workspace"), "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )
    assert res["projects"][0]["sessions"][0]["parent_session_id"] == "main-original"


def test_usage_db_ignores_stem_pin_when_reused_filename_has_new_session_id(tmp_path: Path) -> None:
    """Replaced sandbox file with a new session UUID ignores any older filename-stem pin."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__demo-stem-11223344"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "stem",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
            "parentPiSessionId": "main-current",
            "sessionParents": {"slot": "main-old"},
        }),
        encoding="utf-8",
    )
    (sb_sess / "slot.jsonl").write_text(
        _session_header("brand-new-peer-uuid", str(sb_dir / "workspace"), "2026-05-10T12:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T12:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert res["projects"][0]["sessions"][0]["parent_session_id"] == "main-current"


def test_usage_db_compares_offset_timestamps_as_utc_instants(tmp_path: Path) -> None:
    """Transcript with numeric UTC offset earlier than parentUpdatedAt does not inherit newer owner."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__demo-tz-11223344"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    # 2026-05-10T01:30:00+02:00 is 2026-05-09T23:30:00Z, which is BEFORE 2026-05-10T00:00:00Z
    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "tz",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
            "parentPiSessionId": "main-new",
            "parentUpdatedAt": "2026-05-10T00:00:00Z",
        }),
        encoding="utf-8",
    )
    (sb_sess / "tz.jsonl").write_text(
        _session_header("tz-old-s1", str(sb_dir / "workspace"), "2026-05-10T01:30:00+02:00")
        + _assistant_turn(
            ts="2026-05-10T01:31:00+02:00", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert res["projects"][0]["sessions"][0]["parent_session_id"] == ""


def test_usage_db_handles_out_of_range_utc_offset_timestamp_without_crashing(tmp_path: Path) -> None:
    """Overflowing UTC offset timestamps in a sandbox transcript fail soft instead of aborting sync."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-home__alice__demo-ovf-11223344"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "ovf",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
            "parentPiSessionId": "main-new",
            "parentUpdatedAt": "2026-05-10T00:00:00Z",
        }),
        encoding="utf-8",
    )
    (sb_sess / "ovf.jsonl").write_text(
        _session_header("ovf-s1", str(sb_dir / "workspace"), "0001-01-01T00:00:00+05:00")
        + _assistant_turn(
            ts="2026-05-10T01:00:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert res["totals"]["turns"] == 1
    assert res["projects"][0]["sessions"][0]["parent_session_id"] == ""


def test_peer_attribution_index_reads_supervision_records_without_scanning_projects(tmp_path: Path) -> None:
    """Supervision records in peers/*.json attribute piSessionId/parent while projects/*/agents/*.json is ignored."""
    coms_root = tmp_path / "coms"
    peers_dir = coms_root / "peers"
    agents_dir = coms_root / "projects" / "home__alice__demo" / "agents"
    peers_dir.mkdir(parents=True)
    agents_dir.mkdir(parents=True)

    (peers_dir / "worker-a@home__alice__demo.json").write_text(
        json.dumps({
            "piSessionId": "peer-sid-a",
            "createdBySession": "parent-uuid-a",
            "startedAt": "2026-05-10T10:00:00Z",
        }),
        encoding="utf-8",
    )
    (peers_dir / "worker-b@home__alice__demo.json").write_text(
        json.dumps({
            "cname": "worker-b",
            "session": "/tmp/sessions/--demo--/2026-05-10T10-00-00Z_peer-sid-b.jsonl",
            "parent_pi_session_id": "parent-uuid-b",
            "startedAt": "2026-05-10T10:01:00Z",
        }),
        encoding="utf-8",
    )
    # Legacy COMS registry under projects/ must never be read.
    (agents_dir / "legacy-tui.json").write_text(
        json.dumps({
            "name": "legacy-tui",
            "pi_session_id": "legacy-sid-ignored",
            "supervised": True,
            "createdBySession": "legacy-parent-ignored",
        }),
        encoding="utf-8",
    )

    idx = usage_db._build_peer_attribution_index([peers_dir])
    assert idx["by_session_id"]["peer-sid-a"] == "worker-a"
    assert idx["parent_by_session_id"]["peer-sid-a"] == "parent-uuid-a"
    assert idx["by_session_id"]["peer-sid-b"] == "worker-b"
    assert idx["parent_by_session_id"]["peer-sid-b"] == "parent-uuid-b"
    assert "legacy-sid-ignored" not in idx["by_session_id"]
    assert "legacy-sid-ignored" not in idx["parent_by_session_id"]


_AUDIT_IO_LOCK = threading.Lock()
_AUDIT_IO_INSTALLED = False
_AUDIT_IO_CAPTURE: list[tuple[str, str]] | None = None


def _audit_io_hook(event: str, args: tuple[Any, ...]) -> None:
    capture = _AUDIT_IO_CAPTURE
    if capture is None:
        return
    if event in ("open", "os.scandir", "os.listdir") and args and isinstance(args[0], (str, bytes, os.PathLike)):
        capture.append((event, os.fsdecode(args[0])))


@contextlib.contextmanager
def _capture_fs_io() -> Generator[list[tuple[str, str]]]:
    """Capture OS-level file opens and directory listings via CPython's audit hook."""
    global _AUDIT_IO_INSTALLED, _AUDIT_IO_CAPTURE
    events: list[tuple[str, str]] = []
    with _AUDIT_IO_LOCK:
        if not _AUDIT_IO_INSTALLED:
            sys.addaudithook(_audit_io_hook)
            _AUDIT_IO_INSTALLED = True
        prev = _AUDIT_IO_CAPTURE
        _AUDIT_IO_CAPTURE = events
    try:
        yield events
    finally:
        with _AUDIT_IO_LOCK:
            _AUDIT_IO_CAPTURE = prev


def _path_under(candidate: str, root: Path) -> bool:
    norm_cand = os.path.normpath(candidate)
    for base in {os.path.normpath(str(root)), os.path.normpath(str(root.resolve()))}:
        if norm_cand == base or norm_cand.startswith(base + os.sep):
            return True
    return False


def test_default_coms_dirs_deduplicates_repeated_project_roots(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Duplicate project roots return deduplicated COMS dirs without repeated settings reads."""
    fake_home = tmp_path / "home"
    (fake_home / ".pi").mkdir(parents=True)
    proj_root = tmp_path / "repo-dup"
    (proj_root / ".pi").mkdir(parents=True)
    custom_coms = tmp_path / "custom-coms"
    custom_coms.mkdir()
    (proj_root / ".pi" / "pi-config-settings.json").write_text(
        json.dumps({"coms_dir": str(custom_coms)}),
        encoding="utf-8",
    )
    monkeypatch.delenv("PI_COMS_DIR", raising=False)
    monkeypatch.setattr(Path, "home", lambda: fake_home)

    with _capture_fs_io() as single_io:
        single_dirs = usage_db.default_coms_dirs(extra_project_roots=[str(proj_root)])

    roots = [str(proj_root), f"{proj_root}/", f"{proj_root}/."] * 100
    with _capture_fs_io() as duped_io:
        duped_dirs = usage_db.default_coms_dirs(extra_project_roots=roots)

    assert duped_dirs == single_dirs
    assert custom_coms in duped_dirs
    assert duped_dirs.count(custom_coms) == 1
    single_opens = [p for ev, p in single_io if ev == "open" and _path_under(p, proj_root / ".pi")]
    duped_opens = [p for ev, p in duped_io if ev == "open" and _path_under(p, proj_root / ".pi")]
    assert single_opens
    assert len(duped_opens) == len(single_opens)


def test_incremental_sync_skips_unchanged_sandbox_attribution(tmp_path: Path) -> None:
    """Incremental sync preserves totals and peer attribution while skipping reads and DB writes on unchanged files."""
    sessions_dir = tmp_path / "sessions"
    host_dir = sessions_dir / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (host_dir / "host.jsonl").write_text(
        _session_header("host-1", "/home/alice/demo", "2026-05-10T08:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T08:01:00Z", provider="anthropic", model="claude-sonnet-4-5", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )
    sandbox_count = 15
    for idx in range(sandbox_count):
        sb_dir = sandboxes_dir / f"pi-peer-demo-w{idx}-1111{idx:04d}"
        sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
        sb_sess.mkdir(parents=True)
        (sb_dir / "sandbox-meta.json").write_text(
            json.dumps({
                "cname": f"w{idx}",
                "project": "home__alice__demo",
                "sourceCwd": "/home/alice/demo",
                "containerName": sb_dir.name,
                "parentPiSessionId": "host-1",
            }),
            encoding="utf-8",
        )
        (sb_sess / f"s{idx}.jsonl").write_text(
            _session_header(f"peer-{idx}", str(sb_dir / "workspace"), "2026-05-10T09:00:00Z")
            + _assistant_turn(
                ts="2026-05-10T09:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.10
            ),
            encoding="utf-8",
        )

    first = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )
    assert first["files_updated"] == 1 + sandbox_count
    assert first["files_indexed"] == 1 + sandbox_count

    before = usage_db.query_usage(period="all", db_path=db_path)
    assert before["totals"]["sessions"] == 1 + sandbox_count
    assert before["totals"]["cost_usd"] == pytest.approx(0.20 + sandbox_count * 0.10)
    before_parents = {s["session_id"]: s["parent_session_id"] for p in before["projects"] for s in p["sessions"]}
    assert all(before_parents[f"peer-{idx}"] == "host-1" for idx in range(sandbox_count))

    observer = sqlite3.connect(str(db_path))
    try:
        version_before = observer.execute("PRAGMA data_version").fetchone()[0]
        with _capture_fs_io() as io_events:
            second = usage_db.sync_usage_db(
                db_path=db_path,
                sessions_dir=sessions_dir,
                sandboxes_dir=sandboxes_dir,
                coms_peers_dir=peers_dir,
                force=True,
            )
        version_after = observer.execute("PRAGMA data_version").fetchone()[0]
    finally:
        observer.close()

    assert second["files_updated"] == 0
    assert second["files_indexed"] == 1 + sandbox_count
    assert second["files_pruned"] == 0
    assert version_after == version_before
    assert [p for ev, p in io_events if ev == "open" and _path_under(p, sandboxes_dir)] == []
    assert [p for ev, p in io_events if ev == "open" and _path_under(p, sessions_dir)] == []

    after = usage_db.query_usage(period="all", db_path=db_path)
    assert after["totals"] == before["totals"]
    after_parents = {s["session_id"]: s["parent_session_id"] for p in after["projects"] for s in p["sessions"]}
    assert after_parents == before_parents


def test_sandbox_discovery_skips_workspace_tree(tmp_path: Path) -> None:
    """Sandbox discovery ignores cloned workspace trees so decoy transcripts never inflate usage."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    sb_dir = sandboxes_dir / "pi-peer-demo-w1-aaaabbbb"
    sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
    sb_sess.mkdir(parents=True)
    workspace_nested = sb_dir / "workspace" / "src" / "deep"
    workspace_nested.mkdir(parents=True)
    workspace_fake_sess = sb_dir / "workspace" / "agent-dir" / "sessions" / "--workspace--"
    workspace_fake_sess.mkdir(parents=True)
    (sb_dir / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "w1",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_dir.name,
            "parentPiSessionId": "parent-1",
        }),
        encoding="utf-8",
    )
    (sb_sess / "real.jsonl").write_text(
        _session_header("real-peer", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )
    (workspace_nested / "decoy.jsonl").write_text(
        _session_header("decoy", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=999, out=999, cost_total=9.99
        ),
        encoding="utf-8",
    )
    (workspace_fake_sess / "nested-decoy.jsonl").write_text(
        _session_header("nested-decoy", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=500, out=500, cost_total=5.00
        ),
        encoding="utf-8",
    )

    with _capture_fs_io() as io_events:
        res = usage_db.sync_and_query_usage(
            period="all",
            db_path=tmp_path / "usage.db",
            sessions_dir=sessions_dir,
            sandboxes_dir=sandboxes_dir,
            coms_peers_dir=tmp_path / "empty-peers",
            force=True,
        )
    assert res["totals"]["sessions"] == 1
    assert res["totals"]["turns"] == 1
    assert res["totals"]["cost_usd"] == pytest.approx(0.25)
    assert [(ev, p) for ev, p in io_events if _path_under(p, sb_dir / "workspace")] == []


def test_incremental_sandbox_sync_updates_only_dirty_sandboxes(tmp_path: Path) -> None:
    """Modified or new sandbox files update SQLite accurately without reopening clean sandboxes."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    sb_clean = sandboxes_dir / "pi-peer-demo-clean-11111111"
    sb_dirty = sandboxes_dir / "pi-peer-demo-dirty-22222222"
    for name, sb_dir, sid in (("clean", sb_clean, "s-clean"), ("dirty", sb_dirty, "s-dirty")):
        sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
        sb_sess.mkdir(parents=True)
        (sb_dir / "sandbox-meta.json").write_text(
            json.dumps({
                "cname": name,
                "project": "home__alice__demo",
                "sourceCwd": "/home/alice/demo",
                "containerName": sb_dir.name,
                "parentPiSessionId": "main-1",
            }),
            encoding="utf-8",
        )
        (sb_sess / f"{sid}.jsonl").write_text(
            _session_header(sid, str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
            + _assistant_turn(
                ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.30
            ),
            encoding="utf-8",
        )

    usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=peers_dir,
        force=True,
    )

    # Append a turn to sb_dirty and add a brand-new sandbox sb_new
    dirty_file = sb_dirty / "agent-dir" / "sessions" / "--workspace--" / "s-dirty.jsonl"
    with open(dirty_file, "ab") as fh:
        fh.write(
            _assistant_turn(
                ts="2026-05-10T10:05:00Z", provider="google", model="gemini-4-neon", inp=200, out=80, cost_total=0.45
            ).encode("utf-8")
        )
    sb_new = sandboxes_dir / "pi-peer-demo-new-33333333"
    sb_new_sess = sb_new / "agent-dir" / "sessions" / "--workspace--"
    sb_new_sess.mkdir(parents=True)
    (sb_new / "sandbox-meta.json").write_text(
        json.dumps({
            "cname": "fresh",
            "project": "home__alice__demo",
            "sourceCwd": "/home/alice/demo",
            "containerName": sb_new.name,
            "parentPiSessionId": "main-2",
        }),
        encoding="utf-8",
    )
    (sb_new_sess / "s-new.jsonl").write_text(
        _session_header("s-new", str(sb_new / "workspace"), "2026-05-10T11:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T11:01:00Z", provider="google", model="gemini-4-neon", inp=150, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )

    with _capture_fs_io() as io_events:
        res = usage_db.sync_and_query_usage(
            period="all",
            db_path=db_path,
            sessions_dir=sessions_dir,
            sandboxes_dir=sandboxes_dir,
            coms_peers_dir=peers_dir,
            force=True,
        )

    assert [p for ev, p in io_events if ev == "open" and _path_under(p, sb_clean)] == []
    assert [p for ev, p in io_events if ev == "open" and _path_under(p, sb_dirty)]
    assert [p for ev, p in io_events if ev == "open" and _path_under(p, sb_new)]
    assert res["totals"]["sessions"] == 3
    assert res["totals"]["turns"] == 4
    assert res["totals"]["cost_usd"] == pytest.approx(1.30)
    by_sid = {s["session_id"]: s for p in res["projects"] for s in p["sessions"]}
    assert by_sid["s-clean"]["parent_session_id"] == "main-1"
    assert by_sid["s-clean"]["cost_usd"] == pytest.approx(0.30)
    assert by_sid["s-dirty"]["parent_session_id"] == "main-1"
    assert by_sid["s-dirty"]["cost_usd"] == pytest.approx(0.75)
    assert by_sid["s-new"]["parent_session_id"] == "main-2"
    assert by_sid["s-new"]["cost_usd"] == pytest.approx(0.25)


def test_sandbox_discovery_checks_nested_network_mount(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A network mount nested under sandboxes_dir is still checked and skipped safely."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"

    sb_good = sandboxes_dir / "pi-peer-good-11111111"
    (sb_good / "agent-dir" / "sessions" / "--workspace--").mkdir(parents=True)
    (sb_good / "sandbox-meta.json").write_text(
        json.dumps({"cname": "good", "sourceCwd": "/home/alice/good", "parentPiSessionId": "p1"}),
        encoding="utf-8",
    )
    (sb_good / "agent-dir" / "sessions" / "--workspace--" / "good.jsonl").write_text(
        _session_header("good-1", str(sb_good / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )

    sb_nfs = sandboxes_dir / "pi-peer-nfs-22222222"
    nfs_sess = sb_nfs / "agent-dir" / "sessions"
    (nfs_sess / "--workspace--").mkdir(parents=True)
    (nfs_sess / "--workspace--" / "bad.jsonl").write_text(
        _session_header("bad-1", str(sb_nfs / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=9.99
        ),
        encoding="utf-8",
    )

    nm_mod = usage_db._load_network_mounts_mod()
    nested_entry = nm_mod.MountEntry(
        mountpoint=str(nfs_sess.resolve()),
        fstype="nfs4",
        source="192.0.2.1:/export",
        options="rw",
        is_network=True,
    )
    monkeypatch.setattr(nm_mod, "load_mounts", lambda *_a, **_kw: (nested_entry,))

    def _fake_unavail(path: Path | str, **_kw: Any) -> Any:
        if os.path.normpath(str(path)) == os.path.normpath(str(nfs_sess.resolve())):
            return nested_entry.to_network_mount()
        return None

    monkeypatch.setattr(nm_mod, "get_unreachable_network_mount", _fake_unavail)

    res = usage_db.sync_and_query_usage(
        period="all",
        db_path=tmp_path / "usage.db",
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    assert res["totals"]["sessions"] == 1
    assert res["totals"]["cost_usd"] == pytest.approx(0.20)


def test_peer_record_fallback_attributes_sandboxes_in_single_pass(tmp_path: Path) -> None:
    """Peer-record fallback reads each peer record once to attribute all sandboxes, then skips on unchanged sync."""
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    peers_dir = tmp_path / "coms" / "peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    sandbox_count = 30
    unmatched_peers = 30
    peer_record_count = unmatched_peers + sandbox_count
    for idx in range(peer_record_count):
        container = (
            f"pi-peer-other-{idx:04d}"
            if idx < unmatched_peers
            else f"pi-peer-demo-w{idx - unmatched_peers}-0000{idx - unmatched_peers:04d}"
        )
        (peers_dir / f"p{idx}@repo.json").write_text(
            json.dumps({
                "cname": f"p{idx}",
                "project": "home__alice__demo",
                "cwd": str(tmp_path / f"repo-{idx}"),
                "container": container,
                "createdBySession": f"main-{idx}",
                "startedAt": f"2026-05-10T10:{idx % 60:02d}:{idx // 60:02d}Z",
            }),
            encoding="utf-8",
        )

    for idx in range(sandbox_count):
        sb_dir = sandboxes_dir / f"pi-peer-demo-w{idx}-0000{idx:04d}"
        sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
        sb_sess.mkdir(parents=True)
        # Deliberately omit parentPiSessionId so sandbox attribution exercises peer_index fallback.
        (sb_dir / "sandbox-meta.json").write_text(
            json.dumps({
                "cname": f"p{idx + unmatched_peers}",
                "project": "home__alice__demo",
                "sourceCwd": "/home/alice/demo",
                "containerName": sb_dir.name,
            }),
            encoding="utf-8",
        )
        (sb_sess / f"s{idx}.jsonl").write_text(
            _session_header(f"sb-{idx}", str(sb_dir / "workspace"), "2026-05-10T10:00:00Z")
            + _assistant_turn(
                ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.10
            ),
            encoding="utf-8",
        )

    with _capture_fs_io() as cold_io:
        first = usage_db.sync_usage_db(
            db_path=db_path,
            sessions_dir=sessions_dir,
            sandboxes_dir=sandboxes_dir,
            coms_peers_dir=peers_dir,
            force=True,
        )
    assert first["files_updated"] == sandbox_count
    cold_peer_opens = [p for ev, p in cold_io if ev == "open" and _path_under(p, peers_dir)]
    assert len(cold_peer_opens) == peer_record_count

    queried = usage_db.query_usage(period="all", db_path=db_path)
    assert queried["totals"]["sessions"] == sandbox_count
    assert queried["totals"]["cost_usd"] == pytest.approx(sandbox_count * 0.10)
    parents = {s["session_id"]: s["parent_session_id"] for p in queried["projects"] for s in p["sessions"]}
    for idx in range(sandbox_count):
        assert parents[f"sb-{idx}"] == f"main-{idx + unmatched_peers}"

    observer = sqlite3.connect(str(db_path))
    try:
        version_before = observer.execute("PRAGMA data_version").fetchone()[0]
        with _capture_fs_io() as warm_io:
            second = usage_db.sync_usage_db(
                db_path=db_path,
                sessions_dir=sessions_dir,
                sandboxes_dir=sandboxes_dir,
                coms_peers_dir=peers_dir,
                force=True,
            )
        version_after = observer.execute("PRAGMA data_version").fetchone()[0]
    finally:
        observer.close()

    assert second["files_updated"] == 0
    assert version_after == version_before
    assert [p for ev, p in warm_io if ev == "open" and _path_under(p, sandboxes_dir)] == []
    assert [p for ev, p in warm_io if ev == "open" and _path_under(p, peers_dir)] == []


def test_statuspage_server_usage_refresh_skips_unchanged_sandboxes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """GET /api/usage?refresh=1 preserves totals and attribution without reopening unchanged sandbox files."""
    fake_home = tmp_path / "home"
    (fake_home / ".pi").mkdir(parents=True)
    agent_dir = tmp_path / "agent"
    host_dir = agent_dir / "sessions" / "--home-alice-demo--"
    host_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    coms_dir = tmp_path / "coms"
    (coms_dir / "peers").mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (host_dir / "host.jsonl").write_text(
        _session_header("host-1", "/home/alice/demo", "2026-05-10T08:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T08:01:00Z", provider="anthropic", model="claude-sonnet-4-5", inp=100, out=50, cost_total=0.20
        ),
        encoding="utf-8",
    )
    sandbox_count = 15
    for idx in range(sandbox_count):
        sb_dir = sandboxes_dir / f"pi-peer-demo-w{idx}-2222{idx:04d}"
        sb_sess = sb_dir / "agent-dir" / "sessions" / "--workspace--"
        sb_sess.mkdir(parents=True)
        (sb_dir / "sandbox-meta.json").write_text(
            json.dumps({
                "cname": f"w{idx}",
                "project": "home__alice__demo",
                "sourceCwd": "/home/alice/demo",
                "containerName": sb_dir.name,
                "parentPiSessionId": "host-1",
            }),
            encoding="utf-8",
        )
        (sb_sess / f"s{idx}.jsonl").write_text(
            _session_header(f"peer-{idx}", str(sb_dir / "workspace"), "2026-05-10T09:00:00Z")
            + _assistant_turn(
                ts="2026-05-10T09:01:00Z", provider="google", model="gemini-4-neon", inp=100, out=50, cost_total=0.10
            ),
            encoding="utf-8",
        )

    monkeypatch.setattr(Path, "home", lambda: fake_home)
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(agent_dir))
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(sandboxes_dir))
    monkeypatch.setenv("PI_COMS_DIR", str(coms_dir))

    stop_event = threading.Event()
    server = statuspage_server.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        statuspage_server.StatusPageHandler,
        targets=[],
        multi_repo=True,
        hub_mode=True,
        stop_event=stop_event,
        usage_db_path=db_path,
        usage_sessions_dir=None,
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        url = f"http://127.0.0.1:{server.server_port}/api/usage?period=all&refresh=1"
        with urlopen(url, timeout=10) as resp:
            assert resp.status == 200
            cold = json.loads(resp.read().decode("utf-8"))
        assert cold["totals"]["sessions"] == 1 + sandbox_count
        assert cold["totals"]["cost_usd"] == pytest.approx(0.20 + sandbox_count * 0.10)

        observer = sqlite3.connect(str(db_path))
        try:
            version_before = observer.execute("PRAGMA data_version").fetchone()[0]
            with _capture_fs_io() as warm_io:
                with urlopen(url, timeout=10) as resp:
                    assert resp.status == 200
                    warm = json.loads(resp.read().decode("utf-8"))
            version_after = observer.execute("PRAGMA data_version").fetchone()[0]
        finally:
            observer.close()

        assert warm["totals"] == cold["totals"]
        warm_parents = {s["session_id"]: s["parent_session_id"] for p in warm["projects"] for s in p["sessions"]}
        assert all(warm_parents[f"peer-{idx}"] == "host-1" for idx in range(sandbox_count))
        assert version_after == version_before
        assert [p for ev, p in warm_io if ev == "open" and _path_under(p, sandboxes_dir)] == []
        assert [p for ev, p in warm_io if ev == "open" and _path_under(p, agent_dir / "sessions")] == []
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
