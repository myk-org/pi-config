from __future__ import annotations

import importlib.util
import json
import os
import sqlite3
import stat
import sys
import threading
from datetime import date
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


def test_initial_scan_worktree_collapsing_and_zero_cost(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    db_path = tmp_path / "db" / "usage.db"

    proj_a_main = sessions_dir / "--workspace-alpha--"
    proj_a_wt = sessions_dir / "--workspace-alpha-.worktrees-feat-1--"
    proj_b = sessions_dir / "--workspace-beta--"
    proj_a_main.mkdir(parents=True)
    proj_a_wt.mkdir(parents=True)
    proj_b.mkdir(parents=True)

    # Project alpha main checkout session (2 models + session_info rename + tool noise)
    (proj_a_main / "s1.jsonl").write_text(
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

    # Project alpha linked worktree session — must collapse into /workspace/alpha while keeping exact session_cwd
    (proj_a_wt / "s2.jsonl").write_text(
        _session_header("sess-a2", "/workspace/alpha/.worktrees/feat-1", "2026-05-02T11:00:00Z")
        + _assistant_turn(
            ts="2026-05-02T11:05:00Z",
            provider="anthropic",
            model="claude-sonnet-4-5",
            inp=200,
            out=100,
            cache_read=800,
            cost_total=0.10,
        ),
        encoding="utf-8",
    )

    # Project beta local/zero-cost model — exact tokens + $0.00 cost (never fabricated)
    (proj_b / "s3.jsonl").write_text(
        _session_header("sess-b1", "/workspace/beta", "2026-05-02T12:00:00Z")
        + _assistant_turn(
            ts="2026-05-02T12:01:00Z",
            provider="ollama",
            model="qwen3-coder",
            inp=3000,
            out=1500,
            cost_total=0.0,
        ),
        encoding="utf-8",
    )

    payload = usage_db.sync_and_query_usage(
        period="all",
        db_path=db_path,
        sessions_dir=sessions_dir,
        force=True,
    )

    # Verify owner-only permissions on DB directory and DB file
    assert stat.S_IMODE(db_path.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(db_path.stat().st_mode) == 0o600

    assert payload["period"] == "all"
    assert payload["db_stats"]["files_indexed"] == 3
    assert payload["db_stats"]["files_updated"] == 3

    totals = payload["totals"]
    assert totals["cost_usd"] == pytest.approx(0.40)
    assert totals["turns"] == 4
    assert totals["sessions"] == 3
    assert totals["projects"] == 2
    assert totals["input_tokens"] == 4700
    assert totals["output_tokens"] == 2200
    assert totals["cache_read_tokens"] == 5300
    assert totals["cache_write_tokens"] == 500
    assert totals["reasoning_tokens"] == 100
    assert totals["total_tokens"] == 12700

    # Projects sorted by cost DESC, total_tokens DESC
    projects = payload["projects"]
    assert [p["project_name"] for p in projects] == ["alpha", "beta"]
    alpha = projects[0]
    assert alpha["project_key"] == "/workspace/alpha"
    assert alpha["sessions_count"] == 2
    assert alpha["cost_usd"] == pytest.approx(0.40)
    assert len(alpha["models"]) == 2
    assert alpha["models"][0]["model"] == "claude-sonnet-4-5"
    assert alpha["models"][0]["cost_usd"] == pytest.approx(0.35)

    by_sid = {s["session_id"]: s for s in alpha["sessions"]}
    assert by_sid["sess-a1"]["session_name"] == "Alpha Main Session"
    assert by_sid["sess-a1"]["session_cwd"] == "/workspace/alpha"
    assert len(by_sid["sess-a1"]["models"]) == 2
    assert by_sid["sess-a2"]["session_cwd"] == "/workspace/alpha/.worktrees/feat-1"
    assert by_sid["sess-a2"]["models"][0]["model"] == "claude-sonnet-4-5"

    beta = projects[1]
    assert beta["cost_usd"] == 0.0
    assert beta["total_tokens"] == 4500
    assert beta["models"][0]["provider"] == "ollama"
    assert beta["models"][0]["cost_usd"] == 0.0


def test_incremental_delta_sync_append_partial_shrink_replace_and_delete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sessions_dir = tmp_path / "sessions"
    proj_dir = sessions_dir / "--workspace-gamma--"
    proj_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"
    sess_file = proj_dir / "session.jsonl"

    initial_content = _session_header("sess-g1", "/workspace/gamma", "2026-05-10T09:00:00Z") + _assistant_turn(
        ts="2026-05-10T09:01:00Z",
        provider="openai",
        model="gpt-5",
        inp=100,
        out=50,
        cost_total=0.10,
    )
    sess_file.write_text(initial_content, encoding="utf-8")

    # Pass 1: initial full index
    s1 = usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert s1["files_indexed"] == 1
    assert s1["files_updated"] == 1

    # Pass 2: unchanged file must do ZERO file reads
    parse_calls: list[int] = []
    orig_parse = usage_db._parse_file_delta

    def _spy_parse(*args: Any, **kwargs: Any) -> Any:
        parse_calls.append(int(args[3]))
        return orig_parse(*args, **kwargs)

    monkeypatch.setattr(usage_db, "_parse_file_delta", _spy_parse)
    s2 = usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert s2["files_updated"] == 0
    assert parse_calls == []

    # Pass 3: append a complete turn + a partial (unterminated) trailing line
    turn2 = _assistant_turn(
        ts="2026-05-10T09:02:00Z",
        provider="openai",
        model="gpt-5",
        inp=200,
        out=80,
        cost_total=0.20,
    )
    turn3 = _assistant_turn(
        ts="2026-05-10T09:03:00Z",
        provider="openai",
        model="gpt-5",
        inp=300,
        out=120,
        cost_total=0.30,
    )
    half_a, half_b = turn3[:40], turn3[40:]
    with open(sess_file, "ab") as fh:
        fh.write(turn2.encode("utf-8"))
        fh.write(half_a.encode("utf-8"))

    s3 = usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert s3["files_updated"] == 1
    # Must have started from previous byte_offset (not 0!)
    assert parse_calls == [len(initial_content.encode("utf-8"))]
    q3 = usage_db.query_usage(period="all", db_path=db_path)
    assert q3["totals"]["turns"] == 2
    assert q3["totals"]["cost_usd"] == pytest.approx(0.30)

    # Pass 4: complete the trailing line — only turn3 is parsed and added
    with open(sess_file, "ab") as fh:
        fh.write(half_b.encode("utf-8"))
    s4 = usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert s4["files_updated"] == 1
    assert parse_calls[-1] == len((initial_content + turn2).encode("utf-8"))
    q4 = usage_db.query_usage(period="all", db_path=db_path)
    assert q4["totals"]["turns"] == 3
    assert q4["totals"]["cost_usd"] == pytest.approx(0.60)

    # Pass 5: shrink/truncate file — must re-index cleanly from offset 0
    shrunk = _session_header("sess-g1", "/workspace/gamma", "2026-05-10T09:00:00Z") + _assistant_turn(
        ts="2026-05-10T09:05:00Z",
        provider="openai",
        model="gpt-5",
        inp=50,
        out=25,
        cost_total=0.05,
    )
    sess_file.write_text(shrunk, encoding="utf-8")
    s5 = usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert s5["files_updated"] == 1
    assert parse_calls[-1] == 0
    q5 = usage_db.query_usage(period="all", db_path=db_path)
    assert q5["totals"]["turns"] == 1
    assert q5["totals"]["cost_usd"] == pytest.approx(0.05)

    # Pass 6: replace file via atomic rename (new inode, larger size) — must re-index from offset 0
    replacement = tmp_path / "replacement.jsonl"
    replacement.write_text(
        _session_header("sess-g2", "/workspace/gamma", "2026-05-10T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-10T10:01:00Z",
            provider="openai",
            model="gpt-5",
            inp=400,
            out=100,
            cost_total=0.40,
        )
        + _assistant_turn(
            ts="2026-05-10T10:02:00Z",
            provider="openai",
            model="gpt-5",
            inp=400,
            out=100,
            cost_total=0.40,
        ),
        encoding="utf-8",
    )
    os.replace(replacement, sess_file)
    s6 = usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert s6["files_updated"] == 1
    assert parse_calls[-1] == 0
    q6 = usage_db.query_usage(period="all", db_path=db_path)
    assert q6["totals"]["turns"] == 2
    assert q6["totals"]["cost_usd"] == pytest.approx(0.80)

    # Pass 7: delete file — must prune from indexed_files & cascade delete usage_buckets
    sess_file.unlink()
    s7 = usage_db.sync_usage_db(db_path=db_path, sessions_dir=sessions_dir, force=True)
    assert s7["files_indexed"] == 0
    assert s7["files_pruned"] == 1
    q7 = usage_db.query_usage(period="all", db_path=db_path)
    assert q7["totals"]["turns"] == 0
    assert q7["projects"] == []
    conn = sqlite3.connect(str(db_path))
    try:
        assert conn.execute("SELECT COUNT(*) FROM usage_buckets").fetchone()[0] == 0
    finally:
        conn.close()


def test_period_filtering_and_invalid_period(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-periods--"
    sessions_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    # Reference "today" = 2026-05-30
    (sessions_dir / "s.jsonl").write_text(
        _session_header("sess-p", "/workspace/periods", "2026-04-01T00:00:00Z")
        + _assistant_turn(ts="2026-05-30T08:00:00Z", provider="anthropic", model="m1", inp=100, out=50, cost_total=1.0)
        + _assistant_turn(ts="2026-05-25T08:00:00Z", provider="anthropic", model="m1", inp=100, out=50, cost_total=2.0)
        + _assistant_turn(ts="2026-05-10T08:00:00Z", provider="anthropic", model="m1", inp=100, out=50, cost_total=4.0)
        + _assistant_turn(ts="2026-04-01T08:00:00Z", provider="anthropic", model="m1", inp=100, out=50, cost_total=8.0),
        encoding="utf-8",
    )

    usage_db.sync_usage_db(db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    ref = date(2026, 5, 30)

    assert usage_db.query_usage(period="today", db_path=db_path, today=ref)["totals"]["cost_usd"] == pytest.approx(1.0)
    assert usage_db.query_usage(period="7d", db_path=db_path, today=ref)["totals"]["cost_usd"] == pytest.approx(3.0)
    assert usage_db.query_usage(period="30d", db_path=db_path, today=ref)["totals"]["cost_usd"] == pytest.approx(7.0)
    assert usage_db.query_usage(period="all", db_path=db_path, today=ref)["totals"]["cost_usd"] == pytest.approx(15.0)

    with pytest.raises(ValueError, match="invalid period"):
        usage_db.query_usage(period="99d", db_path=db_path, today=ref)


def test_statuspage_server_api_usage_endpoint_and_validation(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions"
    proj_dir = sessions_dir / "--workspace-http--"
    proj_dir.mkdir(parents=True)
    db_path = tmp_path / "usage.db"

    (proj_dir / "s1.jsonl").write_text(
        _session_header("sess-http", "/workspace/http-demo", "2026-05-20T10:00:00Z")
        + _assistant_turn(
            ts="2026-05-20T10:05:00Z",
            provider="google",
            model="gemini-2.5-flash",
            inp=500,
            out=250,
            cache_read=250,
            cost_total=0.12,
        ),
        encoding="utf-8",
    )

    stop_event = threading.Event()
    # Zero registered repos in hub mode — /api/usage and fallback HTML must still work!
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
        port = server.server_port
        with urlopen(f"http://127.0.0.1:{port}/api/usage?period=all", timeout=5) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
        assert data["period"] == "all"
        assert data["totals"]["cost_usd"] == pytest.approx(0.12)
        assert data["totals"]["projects"] == 1
        assert data["projects"][0]["project_name"] == "http-demo"
        assert data["projects"][0]["sessions"][0]["models"][0]["model"] == "gemini-2.5-flash"

        # Invalid period -> 400
        with pytest.raises(HTTPError) as exc_info:
            urlopen(f"http://127.0.0.1:{port}/api/usage?period=bogus", timeout=5)
        assert exc_info.value.code == 400

        # Non-loopback Host header rejected with 403
        bad_req = Request(f"http://127.0.0.1:{port}/api/usage", headers={"Host": "evil.example.com"})
        with pytest.raises(HTTPError) as host_exc:
            urlopen(bad_req, timeout=5)
        assert host_exc.value.code == 403

        # Empty hub fallback HTML still includes always-visible Usage tab & container
        with urlopen(f"http://127.0.0.1:{port}/index.html", timeout=5) as html_resp:
            html = html_resp.read().decode("utf-8")
        assert 'id="sidebar-usage-tab"' in html
        assert 'id="tab-usage"' in html
        assert 'id="usage-view"' in html
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_verify_statuspage_enforces_always_visible_usage_tab(tmp_path: Path) -> None:
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    html = statuspage_server._fallback_html(None).decode("utf-8")
    # Build minimal valid status.json + rendered index.html via statuspage.py template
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
    # Render via statuspage.static_cards so SSR sections match verify_statuspage invariants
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
    assert verify_statuspage.main(["--out", str(out_dir)]) == 0

    # Removing the Usage tab must cause verify_statuspage to fail
    broken = rendered.replace('id="sidebar-usage-tab"', 'id="removed-tab"')
    (out_dir / "index.html").write_text(broken, encoding="utf-8")
    assert verify_statuspage.main(["--out", str(out_dir)]) == 1
    assert 'id="usage-view"' in html


def test_usage_entry_type_and_malformed_lines_handled_safely(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "sessions" / "--workspace-edge--"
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
    (sessions_dir / "edge.jsonl").write_text(
        _session_header("sess-edge", "/workspace/edge", "2026-05-15T11:59:00Z")
        + '{"type":"message","broken json\n'
        + usage_entry,
        encoding="utf-8",
    )

    data = usage_db.sync_and_query_usage(period="all", db_path=db_path, sessions_dir=tmp_path / "sessions", force=True)
    assert data["totals"]["turns"] == 1
    assert data["totals"]["total_tokens"] == 1200
    assert data["totals"]["cost_usd"] == pytest.approx(0.04)
