#!/usr/bin/env python3
"""Read-only query engine for the pi-ws-server-written Pi usage database.

``pi-ws-server`` is the sole writer of ``~/.pi/statuspage/usage.db``; this
module only reads the ``indexed_files`` / ``usage_buckets`` rollups (plus the
``machine`` / ``remote`` attribution columns) for Status Page. Historical rows
written by the retired local JSONL indexer remain queryable, but no local
transcript scanning or schema migration happens here.

Standard library only (``sqlite3``). Safe under concurrent readers.
"""

from __future__ import annotations

import hashlib
import logging
import math
import os
import re
import sqlite3
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

log = logging.getLogger("statuspage_usage_db")


VALID_PERIODS = frozenset({"all", "today", "7d", "30d"})
_BUSY_TIMEOUT_MS = 5000
_MAX_SAFE_COST_USD = 1e12

_ISO_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def default_db_path() -> Path:
    """Resolve the default usage SQLite DB path (honoring ``PI_STATUSPAGE_USAGE_DB``)."""
    override = os.environ.get("PI_STATUSPAGE_USAGE_DB", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".pi" / "statuspage" / "usage.db"


def _connect(db_path: Path) -> sqlite3.Connection:
    """Open the usage DB read-only; ``pi-ws-server`` creates and migrates it."""
    uri = f"file:{db_path.as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=_BUSY_TIMEOUT_MS / 1000.0, isolation_level=None)
    conn.execute(f"PRAGMA busy_timeout = {_BUSY_TIMEOUT_MS}")
    return conn


def _safe_float(value: Any) -> float:
    if isinstance(value, bool) or value is None:
        return 0.0
    try:
        parsed = float(value)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    if not math.isfinite(parsed) or parsed < 0.0 or parsed > _MAX_SAFE_COST_USD:
        return 0.0
    return parsed


def _local_today() -> date:
    return datetime.now().astimezone().date()


def _cache_hit_pct(input_tokens: int, cache_read_tokens: int, cache_write_tokens: int) -> float:
    denom = input_tokens + cache_read_tokens + cache_write_tokens
    if denom <= 0:
        return 0.0
    return round((100.0 * cache_read_tokens) / denom, 1)


def _share_pct(cost_usd: float, total_cost_usd: float, tokens: int, total_tokens: int) -> float:
    if total_cost_usd > 0:
        return round((100.0 * cost_usd) / total_cost_usd, 1)
    if total_tokens > 0:
        return round((100.0 * tokens) / total_tokens, 1)
    return 0.0


def _validate_iso_day(raw: str | None, param_name: str) -> str | None:
    """Validate an optional ``YYYY-MM-DD`` calendar date string (fail-closed)."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError(f"invalid {param_name} date: {raw!r}; expected YYYY-MM-DD")
    cleaned = raw.strip()
    if not cleaned:
        return None
    if not _ISO_DAY_RE.match(cleaned):
        raise ValueError(f"invalid {param_name} date: {raw!r}; expected YYYY-MM-DD")
    try:
        date.fromisoformat(cleaned)
    except ValueError as exc:
        raise ValueError(f"invalid {param_name} date: {raw!r}; expected a valid calendar date YYYY-MM-DD") from exc
    return cleaned


def _validate_date_range(
    from_day: str | None,
    to_day: str | None,
) -> tuple[str | None, str | None]:
    """Validate optional ``from_day`` and ``to_day`` bounds and enforce ``from <= to``."""
    norm_from = _validate_iso_day(from_day, "from")
    norm_to = _validate_iso_day(to_day, "to")
    if norm_from is not None and norm_to is not None and norm_from > norm_to:
        raise ValueError(f"invalid date range: from ({norm_from}) must be <= to ({norm_to})")
    return norm_from, norm_to


def _period_cutoff_day(period: str, *, today: date | None = None) -> str | None:
    if period not in VALID_PERIODS:
        raise ValueError(f"invalid period: {period!r}; expected one of all, today, 7d, 30d")
    if period == "all":
        return None
    ref_day = today if today is not None else _local_today()
    if period == "today":
        return ref_day.isoformat()
    if period == "7d":
        return (ref_day - timedelta(days=6)).isoformat()
    return (ref_day - timedelta(days=29)).isoformat()


def _finalize_models(
    model_map: dict[tuple[str, str], dict[str, Any]],
    total_cost_usd: float,
    total_tokens: int,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for (provider, model), acc in model_map.items():
        cost_usd = round(float(acc["cost_usd"]), 6)
        inp = int(acc["input_tokens"])
        out = int(acc["output_tokens"])
        cr = int(acc["cache_read_tokens"])
        cw = int(acc["cache_write_tokens"])
        reas = int(acc["reasoning_tokens"])
        tot = int(acc["total_tokens"])
        rows.append({
            "provider": provider,
            "model": model,
            "turns": int(acc["turns"]),
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "reasoning_tokens": reas,
            "total_tokens": tot,
            "cache_hit_pct": _cache_hit_pct(inp, cr, cw),
            "cost_usd": cost_usd,
            "share_pct": _share_pct(cost_usd, total_cost_usd, tot, total_tokens),
        })
    rows.sort(key=lambda r: (-r["cost_usd"], -r["total_tokens"], r["provider"], r["model"]))
    return rows


def _add_model_acc(
    model_map: dict[tuple[str, str], dict[str, Any]],
    provider: str,
    model: str,
    turns: int,
    inp: int,
    out: int,
    cr: int,
    cw: int,
    reas: int,
    tot: int,
    cost: float,
) -> None:
    key = (provider, model)
    acc = model_map.get(key)
    if acc is None:
        model_map[key] = {
            "turns": turns,
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "reasoning_tokens": reas,
            "total_tokens": tot,
            "cost_usd": cost,
        }
    else:
        acc["turns"] += turns
        acc["input_tokens"] += inp
        acc["output_tokens"] += out
        acc["cache_read_tokens"] += cr
        acc["cache_write_tokens"] += cw
        acc["reasoning_tokens"] += reas
        acc["total_tokens"] += tot
        acc["cost_usd"] += cost


def _add_kind_acc(
    kind_map: dict[str, dict[str, Any]],
    kind: str,
    turns: int,
    inp: int,
    out: int,
    cr: int,
    cw: int,
    reas: int,
    tot: int,
    cost: float,
) -> None:
    acc = kind_map.get(kind)
    if acc is None:
        kind_map[kind] = {
            "turns": turns,
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "reasoning_tokens": reas,
            "total_tokens": tot,
            "cost_usd": cost,
        }
    else:
        acc["turns"] += turns
        acc["input_tokens"] += inp
        acc["output_tokens"] += out
        acc["cache_read_tokens"] += cr
        acc["cache_write_tokens"] += cw
        acc["reasoning_tokens"] += reas
        acc["total_tokens"] += tot
        acc["cost_usd"] += cost


def _finalize_kinds(
    kind_map: dict[str, dict[str, Any]],
    total_cost_usd: float,
    total_tokens: int,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for kind, acc in kind_map.items():
        inp = int(acc["input_tokens"])
        out = int(acc["output_tokens"])
        cr = int(acc["cache_read_tokens"])
        cw = int(acc["cache_write_tokens"])
        reas = int(acc["reasoning_tokens"])
        tot = int(acc["total_tokens"])
        cost_usd = round(float(acc["cost_usd"]), 6)
        rows.append({
            "kind": kind,
            "turns": int(acc["turns"]),
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "reasoning_tokens": reas,
            "total_tokens": tot,
            "cache_hit_pct": _cache_hit_pct(inp, cr, cw),
            "cost_usd": cost_usd,
            "share_pct": _share_pct(cost_usd, total_cost_usd, tot, total_tokens),
        })
    rows.sort(key=lambda r: (-r["cost_usd"], -r["total_tokens"], r["kind"]))
    return rows


def _session_key_for_file(session_id: str, file_path: str) -> str:
    return f"{session_id}#{hashlib.sha256(file_path.encode('utf-8')).hexdigest()[:8]}"


def _query_active_days(
    conn: sqlite3.Connection,
    *,
    project_key: str | None = None,
    session_selector: str | None = None,
) -> list[str]:
    """Return sorted ``YYYY-MM-DD`` active days without full-table joins.

    - Unscoped: loose index scan over covering ``idx_usage_buckets_day`` (``O(D * log N)``).
    - Scoped to project/session: index lookup on ``idx_indexed_files_project_key`` followed
      by PK-prefix lookup ``usage_buckets(file_path, day)``.
    """
    norm_project = (project_key or "").strip()
    norm_session = (session_selector or "").strip() if norm_project else ""

    if not norm_project:
        # Loose index scan: 1 B-tree seek per distinct day on covering idx_usage_buckets_day.
        rows = conn.execute(
            """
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
        return [str(r[0]) for r in rows if r and isinstance(r[0], str) and _ISO_DAY_RE.match(r[0])]

    file_rows = conn.execute(
        "SELECT path, session_id FROM indexed_files WHERE project_key = ?",
        (norm_project,),
    ).fetchall()
    if norm_session:
        if "#" in norm_session:
            file_paths = [
                str(fp) for fp, sid in file_rows if _session_key_for_file(str(sid or ""), str(fp)) == norm_session
            ]
        else:
            file_paths = [str(fp) for fp, sid in file_rows if str(sid or "") == norm_session]
    else:
        file_paths = [str(fp) for fp, _sid in file_rows]

    if not file_paths:
        return []

    day_set: set[str] = set()
    chunk_size = 500
    for start in range(0, len(file_paths), chunk_size):
        chunk = file_paths[start : start + chunk_size]
        placeholders = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"SELECT DISTINCT day FROM usage_buckets WHERE file_path IN ({placeholders}) AND day > ''",
            tuple(chunk),
        ).fetchall()
        for r in rows:
            if r and isinstance(r[0], str) and _ISO_DAY_RE.match(r[0]):
                day_set.add(r[0])
    return sorted(day_set)


def query_usage(
    *,
    period: str = "all",
    from_day: str | None = None,
    to_day: str | None = None,
    active_days_project: str | None = None,
    active_days_session: str | None = None,
    db_path: Path | str | None = None,
    db_stats: dict[str, Any] | None = None,
    today: date | None = None,
) -> dict[str, Any]:
    """Query aggregated usage totals, models, projects, and sessions from SQLite."""
    normalized_period = (period or "all").strip().lower()
    cutoff_day = _period_cutoff_day(normalized_period, today=today)
    norm_from, norm_to = _validate_date_range(from_day, to_day)
    has_custom_range = norm_from is not None or norm_to is not None
    effective_period = "custom" if has_custom_range else normalized_period
    date_range_out: dict[str, str | None] = {"from": norm_from, "to": norm_to}
    resolved_db = Path(db_path).expanduser().resolve() if db_path is not None else default_db_path().resolve()

    stats_out = {
        "files_indexed": int((db_stats or {}).get("files_indexed", 0)),
        "files_updated": int((db_stats or {}).get("files_updated", 0)),
        "sync_ms": float((db_stats or {}).get("sync_ms", 0.0)),
    }

    if not resolved_db.is_file():
        return {
            "period": effective_period,
            "date_range": date_range_out,
            "active_days": [],
            "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
            "db_stats": stats_out,
            "totals": {
                "cost_usd": 0.0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_read_tokens": 0,
                "cache_write_tokens": 0,
                "reasoning_tokens": 0,
                "total_tokens": 0,
                "cache_hit_pct": 0.0,
                "turns": 0,
                "sessions": 0,
                "projects": 0,
            },
            "models": [],
            "kinds": [],
            "projects": [],
        }

    conn = _connect(resolved_db)
    try:
        if db_stats is None:
            row = conn.execute("SELECT COUNT(*) FROM indexed_files").fetchone()
            stats_out["files_indexed"] = int(row[0]) if row else 0

        bucket_cols = {r[1] for r in conn.execute("PRAGMA table_info(usage_buckets)").fetchall()}
        has_kind_col = "kind" in bucket_cols
        kind_select = "b.kind" if has_kind_col else "'assistant'"
        group_by = "f.path, b.provider, b.model, b.kind" if has_kind_col else "f.path, b.provider, b.model"

        file_cols = {r[1] for r in conn.execute("PRAGMA table_info(indexed_files)").fetchall()}
        is_peer_select = "f.is_peer" if "is_peer" in file_cols else "0"
        has_parent = "parent_session_id" in file_cols
        parent_sid_select = "f.parent_session_id" if has_parent else "''"
        # Looked up here: with a date filter the session that started the peer may be missing in the result.
        parent_project_select = (
            """COALESCE((
                SELECT p.project_name FROM indexed_files p
                WHERE f.parent_session_id <> '' AND p.session_id = f.parent_session_id
                ORDER BY p.last_ts DESC LIMIT 1
            ), '')"""
            if has_parent
            else "''"
        )
        machine_select = "f.machine" if "machine" in file_cols else "''"
        remote_select = "f.remote" if "remote" in file_cols else "0"

        active_days = _query_active_days(
            conn,
            project_key=active_days_project,
            session_selector=active_days_session,
        )

        where_clauses: list[str] = []
        params: list[Any] = []
        if has_custom_range:
            if norm_from is not None:
                where_clauses.append("b.day >= ?")
                params.append(norm_from)
            if norm_to is not None:
                where_clauses.append("b.day <= ?")
                params.append(norm_to)
        elif cutoff_day is not None:
            where_clauses.append("b.day >= ?")
            params.append(cutoff_day)

        where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""
        rows = conn.execute(
            f"""
            SELECT
                f.path, f.project_key, f.project_name,
                f.session_id, f.session_cwd, f.session_name,
                f.first_ts, f.last_ts, {is_peer_select}, {parent_sid_select},
                {parent_project_select},
                {machine_select}, {remote_select},
                b.provider, b.model, {kind_select},
                TOTAL(b.turns), TOTAL(b.input_tokens), TOTAL(b.output_tokens),
                TOTAL(b.cache_read_tokens), TOTAL(b.cache_write_tokens),
                TOTAL(b.reasoning_tokens), TOTAL(b.total_tokens), TOTAL(b.cost_usd)
            FROM usage_buckets b
            JOIN indexed_files f ON f.path = b.file_path
            {where_sql}
            GROUP BY {group_by}
            """,
            tuple(params),
        ).fetchall()
        log.debug(
            "usage_query_complete period=%s from=%s to=%s rows=%d active_days=%d",
            effective_period,
            norm_from,
            norm_to,
            len(rows),
            len(active_days),
        )
    finally:
        conn.close()

    total_turns = 0
    total_inp = 0
    total_out = 0
    total_cr = 0
    total_cw = 0
    total_reas = 0
    total_tok = 0
    total_cost = 0.0
    global_models: dict[tuple[str, str], dict[str, Any]] = {}
    global_kinds: dict[str, dict[str, Any]] = {}
    projects_acc: dict[str, dict[str, Any]] = {}

    for row in rows:
        (
            file_path,
            project_key,
            project_name,
            session_id,
            session_cwd,
            session_name,
            first_ts,
            last_ts,
            is_peer_raw,
            parent_session_id,
            parent_project,
            machine_raw,
            remote_raw,
            provider,
            model,
            kind,
            turns,
            inp,
            out,
            cr,
            cw,
            reas,
            tot,
            cost,
        ) = row
        kind_s = str(kind or "assistant").strip() or "assistant"
        turns_i = int(turns or 0)
        inp_i = int(inp or 0)
        out_i = int(out or 0)
        cr_i = int(cr or 0)
        cw_i = int(cw or 0)
        reas_i = int(reas or 0)
        tot_i = int(tot or 0)
        cost_f = _safe_float(cost)

        total_turns += turns_i
        total_inp += inp_i
        total_out += out_i
        total_cr += cr_i
        total_cw += cw_i
        total_reas += reas_i
        total_tok += tot_i
        total_cost += cost_f

        _add_model_acc(global_models, provider, model, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)
        _add_kind_acc(global_kinds, kind_s, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)

        proj = projects_acc.get(project_key)
        if proj is None:
            proj = {
                "project_key": project_key,
                "project_name": project_name,
                "turns": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_read_tokens": 0,
                "cache_write_tokens": 0,
                "reasoning_tokens": 0,
                "total_tokens": 0,
                "cost_usd": 0.0,
                "last_ts": "",
                "models": {},
                "kinds": {},
                "sessions": {},
            }
            projects_acc[project_key] = proj

        proj["turns"] += turns_i
        proj["input_tokens"] += inp_i
        proj["output_tokens"] += out_i
        proj["cache_read_tokens"] += cr_i
        proj["cache_write_tokens"] += cw_i
        proj["reasoning_tokens"] += reas_i
        proj["total_tokens"] += tot_i
        proj["cost_usd"] += cost_f
        if last_ts and (not proj["last_ts"] or last_ts > proj["last_ts"]):
            proj["last_ts"] = last_ts
        _add_model_acc(proj["models"], provider, model, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)
        _add_kind_acc(proj["kinds"], kind_s, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)

        sess = proj["sessions"].get(file_path)
        if sess is None:
            sess = {
                "session_id": session_id,
                "session_name": session_name,
                "session_cwd": session_cwd,
                "first_ts": first_ts,
                "last_ts": last_ts,
                "is_peer": bool(int(is_peer_raw or 0)),
                "parent_session_id": str(parent_session_id or ""),
                "parent_project": str(parent_project or ""),
                "machine": str(machine_raw or ""),
                "remote": bool(int(remote_raw or 0)),
                "turns": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_read_tokens": 0,
                "cache_write_tokens": 0,
                "reasoning_tokens": 0,
                "total_tokens": 0,
                "cost_usd": 0.0,
                "models": {},
                "kinds": {},
            }
            proj["sessions"][file_path] = sess

        sess["turns"] += turns_i
        sess["input_tokens"] += inp_i
        sess["output_tokens"] += out_i
        sess["cache_read_tokens"] += cr_i
        sess["cache_write_tokens"] += cw_i
        sess["reasoning_tokens"] += reas_i
        sess["total_tokens"] += tot_i
        sess["cost_usd"] += cost_f
        _add_model_acc(sess["models"], provider, model, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)
        _add_kind_acc(sess["kinds"], kind_s, turns_i, inp_i, out_i, cr_i, cw_i, reas_i, tot_i, cost_f)

    total_cost_rounded = round(total_cost, 6)
    projects_out: list[dict[str, Any]] = []
    total_sessions_count = 0

    for proj in projects_acc.values():
        sessions_list: list[dict[str, Any]] = []
        for fpath, sess in proj["sessions"].items():
            sid = str(sess["session_id"])
            # Period-invariant per-file key so switching periods never maps one copy to another.
            s_key = _session_key_for_file(sid, fpath)
            s_cost = round(float(sess["cost_usd"]), 6)
            s_models = _finalize_models(sess["models"], s_cost, int(sess["total_tokens"]))
            s_kinds = _finalize_kinds(sess["kinds"], s_cost, int(sess["total_tokens"]))
            sessions_list.append({
                "session_key": s_key,
                "session_id": sid,
                "session_name": sess["session_name"],
                "session_cwd": sess["session_cwd"],
                "first_ts": sess["first_ts"],
                "last_ts": sess["last_ts"],
                "is_peer": bool(sess["is_peer"]),
                "parent_session_id": str(sess["parent_session_id"] or ""),
                "parent_project": sess["parent_project"],
                "machine": str(sess["machine"] or "") or None,
                "remote": bool(sess["remote"]),
                "turns": int(sess["turns"]),
                "cost_usd": s_cost,
                "total_tokens": int(sess["total_tokens"]),
                "input_tokens": int(sess["input_tokens"]),
                "output_tokens": int(sess["output_tokens"]),
                "cache_read_tokens": int(sess["cache_read_tokens"]),
                "cache_write_tokens": int(sess["cache_write_tokens"]),
                "reasoning_tokens": int(sess["reasoning_tokens"]),
                "cache_hit_pct": _cache_hit_pct(
                    int(sess["input_tokens"]), int(sess["cache_read_tokens"]), int(sess["cache_write_tokens"])
                ),
                "models": s_models,
                "kinds": s_kinds,
            })
        sessions_list.sort(key=lambda s: (s["cost_usd"], s["total_tokens"], s["last_ts"]), reverse=True)
        total_sessions_count += len(sessions_list)

        p_cost = round(float(proj["cost_usd"]), 6)
        p_models = _finalize_models(proj["models"], p_cost, int(proj["total_tokens"]))
        p_kinds = _finalize_kinds(proj["kinds"], p_cost, int(proj["total_tokens"]))
        projects_out.append({
            "project_key": proj["project_key"],
            "project_name": proj["project_name"],
            "cost_usd": p_cost,
            "total_tokens": int(proj["total_tokens"]),
            "input_tokens": int(proj["input_tokens"]),
            "output_tokens": int(proj["output_tokens"]),
            "cache_read_tokens": int(proj["cache_read_tokens"]),
            "cache_write_tokens": int(proj["cache_write_tokens"]),
            "reasoning_tokens": int(proj["reasoning_tokens"]),
            "cache_hit_pct": _cache_hit_pct(
                int(proj["input_tokens"]), int(proj["cache_read_tokens"]), int(proj["cache_write_tokens"])
            ),
            "turns": int(proj["turns"]),
            "sessions_count": len(sessions_list),
            "last_ts": proj["last_ts"],
            "models": p_models,
            "kinds": p_kinds,
            "sessions": sessions_list,
        })

    projects_out.sort(key=lambda p: (-p["cost_usd"], -p["total_tokens"], p["project_name"]))

    return {
        "period": effective_period,
        "date_range": date_range_out,
        "active_days": active_days,
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "db_stats": stats_out,
        "totals": {
            "cost_usd": total_cost_rounded,
            "input_tokens": total_inp,
            "output_tokens": total_out,
            "cache_read_tokens": total_cr,
            "cache_write_tokens": total_cw,
            "reasoning_tokens": total_reas,
            "total_tokens": total_tok,
            "cache_hit_pct": _cache_hit_pct(total_inp, total_cr, total_cw),
            "turns": total_turns,
            "sessions": total_sessions_count,
            "projects": len(projects_out),
        },
        "models": _finalize_models(global_models, total_cost_rounded, total_tok),
        "kinds": _finalize_kinds(global_kinds, total_cost_rounded, total_tok),
        "projects": projects_out,
    }
