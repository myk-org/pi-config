from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
import threading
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


def _create_usage_schema(db_path: Path) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS indexed_files (
                path TEXT PRIMARY KEY,
                inode INTEGER NOT NULL DEFAULT 0,
                mtime_ns INTEGER NOT NULL DEFAULT 0,
                size INTEGER NOT NULL DEFAULT 0,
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
                is_peer INTEGER NOT NULL DEFAULT 0,
                parent_session_id TEXT NOT NULL DEFAULT '',
                machine TEXT NOT NULL DEFAULT '',
                remote INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS usage_buckets (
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
                PRIMARY KEY (file_path, day, provider, model, kind)
            );
            CREATE INDEX IF NOT EXISTS idx_usage_buckets_day ON usage_buckets(day);
            CREATE INDEX IF NOT EXISTS idx_indexed_files_project_key ON indexed_files(project_key);
            """
        )
    finally:
        conn.close()


def _seed_multiday_usage_db(tmp_path: Path) -> Path:
    """Seed a pi-ws-server-shaped usage.db."""
    db_path = tmp_path / "usage.db"
    _create_usage_schema(db_path)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO indexed_files (
                path, inode, mtime_ns, size, byte_offset, prefix_hash,
                project_key, project_name, session_id, session_cwd,
                session_name, first_ts, last_ts, source_kind, is_peer,
                parent_session_id, machine, remote
            ) VALUES (
                'ws-session://sess-cal', 0, 0, 0, 0, '',
                '/workspace/cal', 'cal', 'sess-cal', '/workspace/cal',
                'Calendar', '2026-05-10T12:00:00+00:00',
                '2026-05-20T12:00:00+00:00', 'ws-hub', 0, '', 'host-a', 0
            )
            """
        )
        for day, cost in (("2026-05-10", 1.0), ("2026-05-12", 2.0), ("2026-05-15", 4.0), ("2026-05-20", 8.0)):
            conn.execute(
                """
                INSERT INTO usage_buckets (
                    file_path, day, provider, model, kind, turns,
                    input_tokens, output_tokens, cache_read_tokens,
                    cache_write_tokens, reasoning_tokens, total_tokens, cost_usd
                ) VALUES ('ws-session://sess-cal', ?, 'anthropic', 'm1', 'assistant',
                          1, 100, 50, 0, 0, 0, 150, ?)
                """,
                (day, cost),
            )
        conn.commit()
    finally:
        conn.close()
    return db_path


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
    db_path = _seed_multiday_usage_db(tmp_path)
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
    db_path = _seed_multiday_usage_db(tmp_path)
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


def test_multiday_large_buckets_do_not_overflow_query_sum(tmp_path: Path) -> None:
    db_path = tmp_path / "usage.db"
    _create_usage_schema(db_path)
    conn = sqlite3.connect(str(db_path))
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
        conn.commit()
    finally:
        conn.close()

    res = usage_db.query_usage(period="all", db_path=db_path)
    assert res["totals"]["turns"] == 2
    assert res["totals"]["input_tokens"] > max_i64


def test_query_usage_surfaces_remote_machine_attribution(tmp_path: Path) -> None:
    db_path = tmp_path / "usage.db"
    _create_usage_schema(db_path)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO indexed_files (
                path, inode, mtime_ns, size, byte_offset, prefix_hash,
                project_key, project_name, session_id, session_cwd,
                session_name, first_ts, last_ts, source_kind, is_peer,
                parent_session_id, machine, remote
            ) VALUES (
                'ws-session://remote-sess', 0, 0, 0, 0, '',
                '/home/user/remote-proj', 'remote-proj', 'remote-sess',
                '/home/user/remote-proj', 'Remote Peer',
                '2026-05-10T10:00:00Z', '2026-05-10T10:05:00Z',
                'ws-hub', 1, 'parent-1', 'build-host', 1
            )
            """
        )
        conn.execute(
            """
            INSERT INTO usage_buckets (
                file_path, day, provider, model, kind, turns,
                input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, total_tokens, cost_usd
            ) VALUES (
                'ws-session://remote-sess', '2026-05-10', 'google',
                'gemini-4-neon', 'peer', 1, 100, 50, 0, 0, 0, 150, 0.25
            )
            """
        )
        conn.commit()
    finally:
        conn.close()

    payload = usage_db.query_usage(period="all", db_path=db_path)
    session = payload["projects"][0]["sessions"][0]
    assert session["session_id"] == "remote-sess"
    assert session["is_peer"] is True
    assert session["parent_session_id"] == "parent-1"
    assert session["machine"] == "build-host"
    assert session["remote"] is True


def test_statuspage_usage_api_serves_the_database(tmp_path: Path) -> None:
    db_path = tmp_path / "usage.db"
    _create_usage_schema(db_path)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO indexed_files (
                path, inode, mtime_ns, size, byte_offset, prefix_hash,
                project_key, project_name, session_id, session_cwd,
                session_name, first_ts, last_ts, source_kind, is_peer,
                parent_session_id, machine, remote
            ) VALUES (
                'ws-session://db-only', 0, 0, 0, 0, '',
                '/workspace/db-only', 'db-only', 'db-only',
                '/workspace/db-only', 'DB Only',
                '2026-05-10T10:00:00Z', '2026-05-10T10:05:00Z',
                'ws-hub', 0, '', 'host-a', 0
            )
            """
        )
        conn.execute(
            """
            INSERT INTO usage_buckets (
                file_path, day, provider, model, kind, turns,
                input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, total_tokens, cost_usd
            ) VALUES (
                'ws-session://db-only', '2026-05-10', 'anthropic',
                'm1', 'assistant', 1, 1, 1, 0, 0, 0, 2, 0.5
            )
            """
        )
        conn.commit()
    finally:
        conn.close()

    stop_event = threading.Event()
    server = statuspage_server.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        statuspage_server.StatusPageHandler,
        targets=[],
        multi_repo=True,
        hub_mode=True,
        stop_event=stop_event,
        usage_db_path=db_path,
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with urlopen(f"http://127.0.0.1:{server.server_port}/api/usage?period=all", timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        assert payload["totals"]["cost_usd"] == pytest.approx(0.5)
        assert payload["totals"]["sessions"] == 1
        assert payload["projects"][0]["sessions"][0]["session_id"] == "db-only"
        assert payload["projects"][0]["sessions"][0]["machine"] == "host-a"
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_query_usage_kind_breakdown_and_active_days_scope(tmp_path: Path) -> None:
    db_path = tmp_path / "usage.db"
    _create_usage_schema(db_path)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO indexed_files (
                path, inode, mtime_ns, size, byte_offset, prefix_hash,
                project_key, project_name, session_id, session_cwd,
                session_name, first_ts, last_ts, source_kind, is_peer,
                parent_session_id, machine, remote
            ) VALUES (
                'ws-session://s1', 0, 0, 0, 0, '',
                '/workspace/alpha', 'alpha', 's1', '/workspace/alpha',
                'Alpha', '2026-05-10T10:00:00Z', '2026-05-10T10:05:00Z',
                'ws-hub', 0, '', 'host-a', 0
            )
            """
        )
        conn.executemany(
            """
            INSERT INTO usage_buckets (
                file_path, day, provider, model, kind, turns,
                input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, total_tokens, cost_usd
            ) VALUES ('ws-session://s1', ?, ?, ?, ?, 1, ?, ?, 0, 0, 0, ?, ?)
            """,
            [
                ("2026-05-10", "anthropic", "claude", "assistant", 100, 50, 150, 0.5),
                ("2026-05-10", "google", "decision", "decision", 10, 0, 10, 0.01),
                ("2026-05-11", "google", "decision", "decision", 20, 0, 20, 0.02),
            ],
        )
        conn.commit()
    finally:
        conn.close()

    payload = usage_db.query_usage(period="all", db_path=db_path)
    kinds = {k["kind"]: k for k in payload["kinds"]}
    assert kinds["assistant"]["turns"] == 1
    assert kinds["decision"]["turns"] == 2
    assert payload["totals"]["cost_usd"] == pytest.approx(0.53)

    scoped = usage_db.query_usage(
        period="all",
        active_days_project="/workspace/alpha",
        active_days_session="s1",
        db_path=db_path,
    )
    assert scoped["active_days"] == ["2026-05-10", "2026-05-11"]
