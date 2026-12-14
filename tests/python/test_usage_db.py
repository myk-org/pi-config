from __future__ import annotations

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


def test_default_sandboxes_dir_honors_env_and_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PI_COMS_SANDBOX_DIR", raising=False)
    monkeypatch.delenv("PI_PEER_SANDBOX_DIR", raising=False)
    assert usage_db.default_sandboxes_dir() == Path.home() / ".pi" / "sandboxes"

    peer_dir = tmp_path / "peer-sb"
    monkeypatch.setenv("PI_PEER_SANDBOX_DIR", str(peer_dir))
    assert usage_db.default_sandboxes_dir() == peer_dir

    coms_dir = tmp_path / "coms-sb"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(coms_dir))
    assert usage_db.default_sandboxes_dir() == coms_dir


def test_sandbox_sessions_attributed_via_sandbox_meta_and_collapsed_worktree(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    host_proj_dir = sessions_dir / "--home-alice-git-demo--"
    host_proj_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    container_name = "pi-peer-home__alice__git-worker-1-a1b2c3d4"
    sandbox_dir = sandboxes_dir / container_name
    sb_sess_dir = sandbox_dir / "agent-dir" / "sessions" / "--home-alice--pi-sandboxes-workspace--"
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

    # Regular host session under main repo
    (host_proj_dir / "host.jsonl").write_text(
        _session_header("host-s1", "/home/alice/git/demo", "2026-05-10T09:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T09:01:00Z", provider="anthropic", model="claude-sonnet-4-5", inp=100, out=50, cost_total=0.25
        ),
        encoding="utf-8",
    )
    # Sandbox peer session without explicit session_info -> peer:<cname> fallback
    (sb_sess_dir / "peer-unnamed.jsonl").write_text(
        _session_header("peer-s1", str(sandbox_dir / "workspace"), "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z", provider="google", model="gemini-4-carbon", inp=300, out=100, cost_total=0.75
        ),
        encoding="utf-8",
    )
    # Sandbox peer session WITH explicit session_info -> keeps explicit name
    (sb_sess_dir / "peer-named.jsonl").write_text(
        _session_header("peer-s2", str(sandbox_dir / "workspace"), "2026-05-10T11:00:00Z")
        + _session_info("Custom Peer Title", "2026-05-10T11:00:05Z")
        + _assistant_turn(
            ts="2026-05-10T11:01:00Z", provider="google", model="gemini-4-carbon", inp=200, out=50, cost_total=0.50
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
    # All 3 sessions roll up under the single real host parent repo (never "workspace")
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


def test_sandbox_sessions_fallback_to_coms_peers_json_for_prechange_sandboxes(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    peers_dir = tmp_path / "coms-peers"
    peers_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    # Sandbox A: matched by container name in peers/*.json (project slug encodes worktree)
    sb_a = sandboxes_dir / "pi-peer-home__bob__repo-fix-1-1111aaaa"
    sb_a_sess = sb_a / "agent-dir" / "sessions" / "--workspace--"
    sb_a_sess.mkdir(parents=True)
    (peers_dir / "fix-1@home__bob__repo.json").write_text(
        json.dumps({
            "cname": "fix-1",
            "project": "home__bob__repo__.worktrees__fix-1",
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

    # Sandbox B: matched by sandbox workspace path in peers/*.json
    # (container omitted; sourceCwd preferred over sandbox cwd)
    sb_b = sandboxes_dir / "pi-peer-custom-2222bbbb"
    sb_b_sess = sb_b / "agent-dir" / "sessions" / "--workspace--"
    sb_b_sess.mkdir(parents=True)
    (peers_dir / "review-2@home__bob__repo.json").write_text(
        json.dumps({
            "cname": "review-2",
            "project": "custom-alias",
            "cwd": str(sb_b / "workspace"),
            "sourceCwd": "/home/bob/repo/.worktrees/review-2",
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
    assert proj["project_key"] == "/home/bob/repo"
    assert proj["project_name"] == "repo"
    assert data["totals"]["cost_usd"] == pytest.approx(1.00)
    by_id = {s["session_id"]: s for s in proj["sessions"]}
    assert by_id["pre-s1"]["session_name"] == "peer:fix-1"
    assert by_id["pre-s2"]["session_name"] == "peer:review-2"


def test_sandbox_rows_retained_after_sandbox_removal_and_incremental_deltas(tmp_path: Path) -> None:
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
    assert s1["files_indexed"] == 2
    assert s1["files_updated"] == 2

    # Unchanged re-sync performs 0 updates
    s2 = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "no-peers",
        force=True,
    )
    assert s2["files_updated"] == 0

    # Append a second turn to the sandbox session -> incremental delta without double-counting
    with open(sb_file, "ab") as fh:
        fh.write(
            _assistant_turn(
                ts="2026-05-10T10:05:00Z", provider="google", model="gemini-4-carbon", inp=150, out=50, cost_total=0.45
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
    mid = usage_db.query_usage(period="all", db_path=db_path)
    assert mid["totals"]["turns"] == 3
    assert mid["totals"]["cost_usd"] == pytest.approx(0.95)

    # Delete BOTH the sandbox directory AND the host session file:
    # host session MUST be pruned, while sandbox session MUST be retained for history!
    shutil.rmtree(sandbox_dir)
    host_file.unlink()

    s4 = usage_db.sync_usage_db(
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "no-peers",
        force=True,
    )
    assert s4["files_pruned"] == 1
    assert s4["files_indexed"] == 1

    after = usage_db.query_usage(period="all", db_path=db_path)
    assert after["totals"]["turns"] == 2
    assert after["totals"]["cost_usd"] == pytest.approx(0.75)
    assert after["projects"][0]["project_key"] == "/home/alice/app"
    assert after["projects"][0]["sessions"][0]["session_name"] == "peer:peer-a"


def test_explicit_sessions_dir_remains_hermetic_and_default_scans_sandboxes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    agent_dir = tmp_path / "agent"
    default_sess = agent_dir / "sessions" / "--home-alice-main--"
    default_sess.mkdir(parents=True)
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

    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(agent_dir))
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(sandboxes_dir))
    monkeypatch.setenv("PI_COMS_DIR", str(tmp_path / "empty-coms"))

    # 1) Explicit sessions_dir without sandboxes_dir MUST NOT pull in default sandboxes
    iso_db = tmp_path / "iso.db"
    iso_res = usage_db.sync_and_query_usage(
        period="all", db_path=iso_db, sessions_dir=tmp_path / "isolated-sessions", force=True
    )
    assert iso_res["totals"]["sessions"] == 1
    assert iso_res["totals"]["cost_usd"] == pytest.approx(0.10)
    assert [p["project_key"] for p in iso_res["projects"]] == ["/home/alice/iso"]

    # 2) Default sessions_dir (None) automatically scans default_sandboxes_dir()
    def_db = tmp_path / "default.db"
    def_res = usage_db.sync_and_query_usage(period="all", db_path=def_db, force=True)
    assert def_res["totals"]["sessions"] == 1
    assert def_res["totals"]["cost_usd"] == pytest.approx(0.80)
    assert def_res["projects"][0]["project_key"] == "/home/alice/main"
    assert def_res["projects"][0]["sessions"][0]["session_name"] == "peer:sb1"


def test_sandbox_meta_ignores_symlink_and_fifo(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir(parents=True)
    sandboxes_dir = tmp_path / "sandboxes"
    db_path = tmp_path / "usage.db"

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
        db_path=db_path,
        sessions_dir=sessions_dir,
        sandboxes_dir=sandboxes_dir,
        coms_peers_dir=tmp_path / "empty-peers",
        force=True,
    )
    proj_keys = {p["project_key"] for p in res["projects"]}
    assert "/etc/secret" not in proj_keys
    assert f"sandbox:{sb_sym.name}" in proj_keys
    assert f"sandbox:{sb_fifo.name}" in proj_keys
