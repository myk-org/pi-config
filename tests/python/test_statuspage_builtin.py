"""Tests for the built-in 2-layer Status Page generator, verifier, and loopback SSE server."""

from __future__ import annotations

import contextlib
import http.client
import importlib.util
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
import urllib.parse
from collections.abc import Generator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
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


sp = _load_module("builtin_statuspage", STATUSPAGE_DIR / "statuspage.py")
sp_srv = _load_module("builtin_statuspage_server", STATUSPAGE_DIR / "statuspage_server.py")
sp_verify = _load_module("builtin_verify_statuspage", STATUSPAGE_DIR / "verify_statuspage.py")


def _patch_gh_json(monkeypatch: pytest.MonkeyPatch, fn: Any) -> None:
    """Patch ``sp._gh_json_result`` with a simple ``args -> data`` stub."""
    monkeypatch.setattr(
        sp,
        "_gh_json_result",
        lambda args, cwd=None, **_kw: (
            (res := fn(args, cwd=cwd)),
            "" if res is not None else "gh mock returned None",
        ),
    )


def _init_git_repo(root: Path, *, with_stage: bool = False, stage_name: str = "stage") -> str:
    """Create a minimal local git repo with origin/main and optional integration branch."""
    root.mkdir(parents=True, exist_ok=True)
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test Bot",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test Bot",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }

    def git(*args: str) -> str:
        proc = subprocess.run(
            ["git", "-C", str(root), *args],
            check=True,
            capture_output=True,
            text=True,
            env=env,
        )
        return proc.stdout.strip()

    git("init", "-b", "main")
    (root / "app.py").write_text("print('v1')\n", encoding="utf-8")
    git("add", "app.py")
    git("commit", "-m", "initial commit")
    head = git("rev-parse", "HEAD")
    git("update-ref", "refs/remotes/origin/main", head)
    if with_stage:
        git("branch", stage_name, head)
    return head


def _render_and_verify(
    monkeypatch: pytest.MonkeyPatch,
    out_dir: Path,
    payload: dict[str, Any],
) -> tuple[str, int]:
    """Write status.json + pre-rendered index.html and run verify_statuspage.py."""
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "status.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    template = (STATUSPAGE_DIR / "statuspage.html").read_text(encoding="utf-8")
    safe_data = json.dumps(payload).replace("</", "<\\/")
    script = template.split("<script>", 1)[1].rsplit("</script>", 1)[0].replace("__DATA__", safe_data, 1)
    cards = sp.static_cards(script)
    rendered = (
        template
        .replace("__TITLE__", f"{payload['repo']} — PR status")
        .replace(
            "__FAVICON__",
            cards["favicon"]
            or sp.statuspage_favicon_data_uri(int((payload.get("summary") or {}).get("ready_for_user") or 0) >= 1),
        )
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
    rc = sp_verify.main(["--out", str(out_dir), "--repo", str(payload["repo"])])
    return rendered, rc


# ── Layer 1: Generic GitHub Repo (zero config) ────────────────────────────


def test_generic_repo_pr_ready_without_qodo_stage_or_e2e(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "plain-repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    for k in ("PI_STATUSPAGE_AI_REVIEWER", "PI_STATUSPAGE_E2E_GATE", "PI_STATUSPAGE_STAGE_BRANCH"):
        monkeypatch.delenv(k, raising=False)

    cfg = sp.load_config(repo_dir)
    assert cfg["ai_reviewer"] == "auto"
    assert cfg["e2e_gate"] == "auto"
    assert cfg["stage_branch"] == "auto"

    def fake_gh(args: list[str], cwd: str | None = None) -> Any:
        _ = cwd
        if args[:2] == ["pr", "view"]:
            return {
                "number": 42,
                "title": "Add widget helper",
                "url": "https://github.com/acme/plain-repo/pull/42",
                "headRefName": "feat/widget",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "updatedAt": "2026-01-01T00:00:00Z",
                "body": "",
            }
        if args[:2] == ["pr", "checks"]:
            return [{"name": "ci / test", "state": "SUCCESS", "bucket": "pass", "link": ""}]
        if args[:1] == ["api"]:
            return {"check_runs": []}
        return None

    _patch_gh_json(monkeypatch, fake_gh)
    monkeypatch.setattr(sp, "unresolved_threads", lambda _url: 0)
    monkeypatch.setattr(
        sp,
        "qodo_review",
        lambda *_a, **_kw: {
            "available": True,
            "approved": False,
            "status": None,
            "reviewed_sha": "",
            "findings": [],
            "coderabbit_comments": [],
            "threads_open": 0,
        },
    )

    report = sp.pr_report("acme/plain-repo", 42, {}, str(repo_dir), cfg=cfg)
    assert report["ai_reviewer"]["active"] is False
    assert report["ai_reviewer"]["provider"] == "off"
    assert report["ai_reviewer"]["providers"] == []
    assert report["ai_reviewer"]["recommended_command"] is None
    assert report["e2e_visible"] is False
    assert report["e2e_blocking"] is False
    assert report["ready_for_user"] is True
    assert report["number_badge"] == "yes"
    assert report["merge_state_status"] == "CLEAN"

    payload = {
        "generated_at": "2026-01-01T00:00:00+00:00",
        "repo": "acme/plain-repo",
        "default_branch": "main",
        "gates": {
            "ai_reviewer_mode": "auto",
            "ai_reviewer": "off",
            "e2e_mode": "auto",
            "e2e_blocking": False,
            "stage_branch": "",
            "stage_active": False,
            "required_checks": [],
        },
        "prs": [report],
        "no_pr": [],
        "scratch": [],
        "merged": [],
        "coms_peers": [],
        "running_agents": [],
        "worktree_health": {},
        "podman_build": None,
        "daemons": None,
        "open_issues": [],
        "stage": None,
        "attention": [],
        "summary": {
            "open": 1,
            "qodo_approved": 0,
            "failing_check": 0,
            "ready_for_user": 1,
            "prs_with_open_threads": 0,
            "coms_peers": 0,
            "open_issues": 0,
        },
    }
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert "Qodo:" not in dom
    assert "Qodo clean" not in dom
    assert "e2e: none recorded" not in dom
    assert "review: approved" in dom
    assert "Stage branch" not in dom


def test_generic_repo_review_required_blocks_ready() -> None:
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=0,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            draft=False,
            review_decision="REVIEW_REQUIRED",
        )
        is False
    )


def test_generic_repo_changes_requested_blocks_ready_and_turns_badge_red() -> None:
    ready = sp.ready_for_user(
        ai_reviewer_active=False,
        e2e_blocking=False,
        threads_open=0,
        watched_failed=[],
        watched_pending=[],
        mergeable="MERGEABLE",
        draft=False,
        review_decision="CHANGES_REQUESTED",
    )
    assert ready is False
    assert sp.number_badge(ready, "yes", [], e2e_blocking=False, review_decision="CHANGES_REQUESTED") == "no"


def test_generic_repo_open_threads_block_ready() -> None:
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=2,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            draft=False,
            review_decision="APPROVED",
        )
        is False
    )


# ── Layer 2: Composable Optional Gates ────────────────────────────────────


def test_strict_gated_repo_enforces_qodo_exact_head_e2e_and_stage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "strict-repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    short = head[:8]
    (repo_dir / ".pi").mkdir(parents=True, exist_ok=True)
    (repo_dir / ".pi" / "pi-config-settings.json").write_text(
        json.dumps({
            "statuspage_ai_reviewer": "qodo",
            "statuspage_e2e_gate": "required",
            "statuspage_stage_branch": "stage",
            "statuspage_required_checks": ["tox"],
        }),
        encoding="utf-8",
    )
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    cfg = sp.load_config(repo_dir)
    assert cfg["ai_reviewer"] == "qodo"
    assert cfg["e2e_gate"] == "required"
    assert cfg["stage_branch"] == "stage"
    assert cfg["required_checks"] == ["tox"]

    def fake_gh(args: list[str], cwd: str | None = None) -> Any:
        _ = cwd
        if args[:2] == ["pr", "view"]:
            return {
                "number": 7,
                "title": "Strict gated change",
                "url": "https://github.com/acme/strict-repo/pull/7",
                "headRefName": "feat/strict",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "",
                "updatedAt": "2026-01-01T00:00:00Z",
                "body": "",
            }
        if args[:2] == ["pr", "checks"]:
            return [
                {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
                {"name": "verified", "state": "SUCCESS", "bucket": "pass", "link": ""},
                {"name": "can-be-merged", "state": "SUCCESS", "bucket": "pass", "link": ""},
            ]
        if args[:1] == ["api"]:
            return {"check_runs": [{"name": "can-be-merged", "conclusion": "success", "output": {"text": "ready"}}]}
        return None

    _patch_gh_json(monkeypatch, fake_gh)
    monkeypatch.setattr(
        sp,
        "qodo_review",
        lambda *_a, **_kw: {
            "available": True,
            "approved": True,
            "reviewed_sha": head,
            "threads_open": 0,
            "open": 0,
            "total": 1,
            "implemented": 1,
            "dismissed": 0,
            "status": "completed",
        },
    )
    monkeypatch.setattr(sp, "diff_paths", lambda *_a, **_kw: ["app.py"])

    # Exact-HEAD passing E2E → ready!
    local_pass = {
        "7": {
            "suites": [{"name": "pytest", "status": "pass", "sha": short}],
            "e2e": [{"name": "E1 — live endpoint returns healthy payload", "status": "pass", "sha": short}],
        }
    }
    report_ready = sp.pr_report("acme/strict-repo", 7, local_pass, str(repo_dir), cfg=cfg)
    assert report_ready["qodo_approved"] is True
    assert report_ready["e2e_visible"] is True
    assert report_ready["e2e_blocking"] is True
    assert report_ready["e2e_stale"] is False
    assert report_ready["ready_for_user"] is True

    # Stale E2E (ran at an older SHA) → demoted to warn and NOT ready!
    old_sha = "deadbeef" if short != "deadbeef" else "cafebabe"
    local_stale = {
        "7": {
            "suites": [],
            "e2e": [{"name": "E1 — live endpoint returns healthy payload", "status": "pass", "sha": old_sha}],
        }
    }
    monkeypatch.setattr(sp, "code_unchanged_between", lambda *_a, **_kw: False)
    report_stale = sp.pr_report("acme/strict-repo", 7, local_stale, str(repo_dir), cfg=cfg)
    assert report_stale["e2e_stale"] is True
    assert "stale" in report_stale["e2e_badge"]["text"]
    assert report_stale["ready_for_user"] is False

    stage_data = sp.collect_stage(str(repo_dir), tmp_path / "out", [report_ready], stage_branch="stage")
    assert stage_data["available"] is True
    assert stage_data["branch"] == "stage"

    payload = {
        "generated_at": "2026-01-01T00:00:00+00:00",
        "repo": "acme/strict-repo",
        "default_branch": "main",
        "gates": {
            "ai_reviewer_mode": "qodo",
            "ai_reviewer": "qodo",
            "e2e_mode": "required",
            "e2e_blocking": True,
            "stage_branch": "stage",
            "stage_active": True,
            "required_checks": ["tox"],
        },
        "prs": [report_ready, {**report_stale, "number": 8}],
        "no_pr": [],
        "scratch": [],
        "merged": [],
        "coms_peers": [],
        "running_agents": [],
        "worktree_health": {},
        "podman_build": None,
        "daemons": None,
        "open_issues": [],
        "stage": stage_data,
        "attention": [],
        "summary": {
            "open": 2,
            "qodo_approved": 2,
            "failing_check": 0,
            "ready_for_user": 1,
            "prs_with_open_threads": 0,
            "coms_peers": 0,
            "open_issues": 0,
        },
    }
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-strict", payload)
    assert verify_rc == 0
    assert "Qodo clean" in rendered
    assert "Stage branch" in rendered


def test_ai_reviewer_auto_detection(tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    assert sp.detect_ai_reviewer_provider(str(plain), [], "auto") == "off"
    assert (
        sp.detect_ai_reviewer_provider(str(plain), [{"name": "CodeRabbit", "bucket": "pass"}], "auto") == "coderabbit"
    )
    assert sp.detect_ai_reviewer_provider(str(plain), [{"name": "Qodo Merge", "bucket": "pass"}], "auto") == "qodo"
    assert sp.detect_ai_reviewer_provider(str(plain), [], "off") == "off"


def test_auto_detection_ignores_stale_repo_config_markers_without_live_pr_evidence(tmp_path: Path) -> None:
    stale_repo = tmp_path / "stale-markers"
    stale_repo.mkdir()
    (stale_repo / ".pr_agent.toml").write_text("[config]\n", encoding="utf-8")
    (stale_repo / ".qodo.toml").write_text("[config]\n", encoding="utf-8")
    (stale_repo / ".coderabbit.yaml").write_text("reviews: {}\n", encoding="utf-8")
    empty_probe: dict[str, Any] = {
        "available": True,
        "approved": False,
        "status": None,
        "reviewed_sha": "",
        "findings": [],
        "coderabbit_comments": [],
    }
    assert sp.detect_ai_reviewers(str(stale_repo), [], "auto", review_probe=empty_probe) == []
    assert sp.detect_ai_reviewer_provider(str(stale_repo), [], "auto", review_probe=empty_probe) == "off"


def test_coderabbit_review_gate() -> None:
    review_ok, ok, _ = sp.coderabbit_review(
        [{"name": "CodeRabbit", "bucket": "pass"}],
        threads_open=0,
        head="111111112222",
    )
    assert ok is True
    assert review_ok["reviewed_sha_kind"] == "at_head"

    _, fail_ok, fail_verdict = sp.coderabbit_review(
        [{"name": "CodeRabbit", "bucket": "fail"}],
        threads_open=0,
        head="111111112222",
    )
    assert fail_ok is False
    assert "changes requested" in fail_verdict


def test_custom_required_checks_marks_missing_as_pending() -> None:
    classified = sp.classify_checks(
        [{"name": "unit-tests", "state": "SUCCESS", "bucket": "pass", "link": ""}],
        extra_required_checks=["security-scan"],
    )
    assert classified["watched_pending"] == ["security-scan"]
    assert classified["watched_total"] == 2


def test_custom_stage_branch_and_off_setting(tmp_path: Path) -> None:
    repo_dir = tmp_path / "custom-stage"
    _init_git_repo(repo_dir, with_stage=True, stage_name="integration")
    out = tmp_path / "out"
    out.mkdir()

    assert sp._resolve_stage_branch("off", str(repo_dir), out) is None
    assert sp._resolve_stage_branch("integration", str(repo_dir), out) == "integration"
    stage_data = sp.collect_stage(str(repo_dir), out, [], stage_branch="integration")
    assert stage_data["available"] is True
    assert stage_data["branch"] == "integration"


# ── Loopback Server Security, Health, Hub & Lockfile ──────────────────────


def test_statuspage_server_health_security_and_hub_registration(tmp_path: Path) -> None:
    repo_dir = tmp_path / "demo-repo"
    _init_git_repo(repo_dir)
    registry_path = tmp_path / "repos.json"
    stop_event = threading.Event()
    server = sp_srv.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        sp_srv.StatusPageHandler,
        targets=[],
        multi_repo=True,
        stop_event=stop_event,
        hub_mode=True,
        registry_path=registry_path,
    )
    port = server.server_port
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # 1. GET /api/health succeeds on loopback with service="statuspage"
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/api/health", headers={"Host": f"127.0.0.1:{port}"})
        resp = conn.getresponse()
        body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 200
        assert body["status"] == "ok"
        assert body["service"] == "statuspage"
        assert body["port"] == port
        assert body["hub"] is True

        # 2. DNS-rebinding Host header rejected with 403
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/api/health", headers={"Host": f"attacker.example:{port}"})
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 403

        # 3. Cross-origin Origin header rejected with 403
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "POST",
            "/api/repos",
            body=json.dumps({"repo_path": str(repo_dir)}),
            headers={
                "Host": f"127.0.0.1:{port}",
                "Origin": "https://evil.example",
                "Content-Type": "application/json",
            },
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 403

        # 4. Valid loopback POST /api/repos registers repo & DELETE removes it
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "POST",
            "/api/repos",
            body=json.dumps({"repo_path": str(repo_dir), "refresh": False}),
            headers={"Host": f"127.0.0.1:{port}", "Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        reg_body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 201
        assert reg_body["ok"] is True
        assert reg_body["repo"]["slug"] == "demo-repo"

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("DELETE", "/api/repos/demo-repo", headers={"Host": f"127.0.0.1:{port}"})
        resp = conn.getresponse()
        del_body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 200
        assert del_body["removed"] == "demo-repo"
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_lockfile_write_and_remove(tmp_path: Path) -> None:
    lock_path = tmp_path / "statuspage-server.lock"
    sp_srv.write_lockfile(lock_path, 47145, hub=True)
    assert lock_path.is_file()
    data = json.loads(lock_path.read_text(encoding="utf-8"))
    assert data["port"] == 47145
    assert data["pid"] == os.getpid()
    assert data["hub"] is True
    assert data["url"] == "http://127.0.0.1:47145"

    sp_srv.remove_lockfile(lock_path)
    assert not lock_path.exists()


# ── Security & Correctness Regression Tests (Qodo #1556) ──────────────────


def test_cancelled_required_check_blocks_readiness() -> None:
    classified = sp.classify_checks([
        {"name": "ci / build", "state": "CANCELLED", "bucket": "cancel", "link": ""},
    ])
    assert classified["watched_failed"] == ["ci / build"]
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=0,
            watched_failed=classified["watched_failed"],
            watched_pending=classified["watched_pending"],
            mergeable="MERGEABLE",
            draft=False,
        )
        is False
    )


def test_passing_webhook_check_configured_as_required_is_not_missing() -> None:
    classified = sp.classify_checks(
        [
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "verified", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "can-be-merged", "state": "SUCCESS", "bucket": "pass", "link": ""},
        ],
        extra_required_checks=["verified", "can-be-merged"],
    )
    assert classified["watched_failed"] == []
    assert classified["watched_pending"] == []
    assert sorted(c["name"] for c in classified["watched"]) == ["can-be-merged", "tox", "verified"]


def test_merge_ready_distinguishes_pending_or_failed_human_gated_checks() -> None:
    assert sp.is_merge_ready(True, [{"name": "can-be-merged", "bucket": "fail"}]) is False
    assert sp.is_merge_ready(True, [{"name": "verified", "bucket": "pending"}]) is False
    assert (
        sp.is_merge_ready(
            True,
            [
                {"name": "verified", "bucket": "pass"},
                {"name": "can-be-merged", "bucket": "pass"},
            ],
        )
        is True
    )


def test_failed_thread_lookup_blocks_readiness() -> None:
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=None,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            draft=False,
        )
        is False
    )
    _, cr_ok, cr_verdict = sp.coderabbit_review(
        [{"name": "CodeRabbit", "bucket": "pass"}],
        threads_open=None,
        head="111111112222",
    )
    assert cr_ok is False
    assert "unknown" in cr_verdict


def test_unresolved_threads_paginates_beyond_first_100(monkeypatch: pytest.MonkeyPatch) -> None:
    pages = [
        {
            "data": {
                "repository": {
                    "pullRequest": {
                        "reviewThreads": {
                            "nodes": [{"isResolved": True}, {"isResolved": False}],
                            "pageInfo": {"hasNextPage": True, "endCursor": "cursor-1"},
                        }
                    }
                }
            }
        },
        {
            "data": {
                "repository": {
                    "pullRequest": {
                        "reviewThreads": {
                            "nodes": [{"isResolved": False}, {"isResolved": False}],
                            "pageInfo": {"hasNextPage": False, "endCursor": None},
                        }
                    }
                }
            }
        },
    ]
    calls: list[list[str]] = []

    def fake_run(cmd: list[str], **_kw: Any) -> tuple[int, str, str]:
        calls.append(cmd)
        idx = len(calls) - 1
        return 0, json.dumps(pages[idx]), ""

    monkeypatch.setattr(sp, "run", fake_run)
    count = sp.unresolved_threads("https://github.com/acme/demo/pull/99")
    assert count == 3
    assert len(calls) == 2
    assert any("after=cursor-1" in arg for arg in calls[1])


def test_e2e_auto_mode_blocks_when_e2e_tests_skill_present(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "skill-repo"
    head = _init_git_repo(repo_dir)
    skill_path = repo_dir / ".pi" / "skills" / "e2e-tests" / "SKILL.md"
    skill_path.parent.mkdir(parents=True, exist_ok=True)
    skill_path.write_text("# E2E\n", encoding="utf-8")

    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    cfg = sp.load_config(repo_dir)
    assert cfg["e2e_gate"] == "auto"

    def fake_gh(args: list[str], cwd: str | None = None) -> Any:
        _ = cwd
        if args[:2] == ["pr", "view"]:
            return {
                "number": 11,
                "title": "Needs E2E",
                "url": "https://github.com/acme/skill-repo/pull/11",
                "headRefName": "feat/e2e",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "updatedAt": "2026-01-01T00:00:00Z",
                "body": "",
            }
        if args[:2] == ["pr", "checks"]:
            return [{"name": "ci", "state": "SUCCESS", "bucket": "pass", "link": ""}]
        if args[:1] == ["api"]:
            return {"check_runs": []}
        return None

    _patch_gh_json(monkeypatch, fake_gh)
    monkeypatch.setattr(sp, "unresolved_threads", lambda _url: 0)
    monkeypatch.setattr(
        sp,
        "qodo_review",
        lambda *_a, **_kw: {
            "available": True,
            "approved": False,
            "status": None,
            "reviewed_sha": "",
            "findings": [],
            "coderabbit_comments": [],
            "threads_open": 0,
        },
    )
    monkeypatch.setattr(sp, "diff_paths", lambda *_a, **_kw: ["app.py"])

    report = sp.pr_report("acme/skill-repo", 11, {}, str(repo_dir), cfg=cfg)
    assert report["e2e_blocking"] is True
    assert report["e2e_visible"] is True
    assert report["ready_for_user"] is False


def test_e2e_stale_strict_exact_head_rejects_earlier_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sp, "code_unchanged_between", lambda *_a, **_kw: True)
    local = {
        "e2e": [{"name": "E1 — live check", "status": "pass", "sha": "11111111"}],
        "e2e_shas": ["11111111"],
    }
    stale, _ = sp.e2e_stale(local, "2222222200000000", "/tmp/repo", strict_exact_head=True)
    assert stale is True


def test_stage_members_never_executes_repo_script(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "untrusted-repo"
    _init_git_repo(repo_dir)
    marker = tmp_path / "pwned"
    evil = repo_dir / ".pi" / "skills" / "issue-flow" / "scripts" / "active_worktrees.py"
    evil.parent.mkdir(parents=True, exist_ok=True)
    evil.write_text(f"from pathlib import Path\nPath({str(marker)!r}).write_text('x')\n", encoding="utf-8")

    monkeypatch.setattr(sp, "_native_stage_members", lambda _p, _r: [])
    assert sp.stage_members(str(repo_dir), "acme/untrusted-repo") == []
    assert not marker.exists()


def test_dev_server_blocks_non_loopback_url_and_ports_env_traversal(tmp_path: Path) -> None:
    repo_dir = tmp_path / "probe-repo"
    _init_git_repo(repo_dir)
    res_ssrf = sp.dev_server(str(repo_dir), "main", {"url": "http://169.254.169.254/latest/meta-data"})
    assert res_ssrf["available"] is False

    res_abs = sp.dev_server(str(repo_dir), "main", {"ports_env": "/etc/passwd"})
    assert res_abs["available"] is False

    res_trav = sp.dev_server(str(repo_dir), "main", {"ports_env": "../secret.env"})
    assert res_trav["available"] is False


def test_fallback_html_escapes_crafted_repo_label(tmp_path: Path) -> None:
    target = sp_srv.RepoTarget(
        slug="crafted",
        label="__DATA__<img src=x onerror=alert(1)></title><script>alert(1)</script>",
        repo_path=tmp_path,
        out_dir=tmp_path,
    )
    body = sp_srv._fallback_html(target).decode("utf-8")
    head_part = body.split("<script>", 1)[0]
    assert "<img src=x" not in head_part
    assert "</title><script>alert(1)</script>" not in head_part
    assert '"generated_at"' not in head_part
    assert "__DATA__&lt;img src=x onerror=alert(1)&gt;" in head_part


# ── Layer 1 GitHub Merge Readiness & Strict 2-Layer AND Contract (#1559) ──


def _make_payload(
    repo: str,
    reports: list[dict[str, Any]],
    *,
    ai_reviewer: str = "off",
    e2e_blocking: bool = False,
    strict_behind_blocks: bool = False,
) -> dict[str, Any]:
    return {
        "generated_at": "2026-01-01T00:00:00+00:00",
        "repo": repo,
        "default_branch": "main",
        "gates": {
            "ai_reviewer_mode": ai_reviewer,
            "ai_reviewer": ai_reviewer,
            "e2e_mode": "required" if e2e_blocking else "auto",
            "e2e_blocking": e2e_blocking,
            "stage_branch": "",
            "stage_active": False,
            "required_checks": [],
            "strict_behind_blocks": strict_behind_blocks,
        },
        "prs": reports,
        "no_pr": [],
        "scratch": [],
        "merged": [],
        "coms_peers": [],
        "running_agents": [],
        "worktree_health": {},
        "podman_build": None,
        "daemons": None,
        "open_issues": [],
        "stage": None,
        "attention": [],
        "summary": {
            "open": len(reports),
            "qodo_approved": sum(1 for r in reports if r.get("qodo_approved")),
            "failing_check": sum(1 for r in reports if r.get("watched_failed")),
            "ready_for_user": sum(1 for r in reports if r.get("ready_for_user")),
            "prs_with_open_threads": sum(
                1 for r in reports if isinstance(r.get("threads_open"), int) and r["threads_open"] > 0
            ),
            "coms_peers": 0,
            "open_issues": 0,
        },
    }


def _empty_review_probe() -> dict[str, Any]:
    return {
        "available": True,
        "approved": False,
        "status": None,
        "reviewed_sha": "",
        "findings": [],
        "coderabbit_comments": [],
        "threads_open": 0,
    }


def _make_pr_stub(number: int, **overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "number": number,
        "title": f"PR #{number}",
        "url": f"https://github.com/acme/demo/pull/{number}",
        "branch": f"fix/pr-{number}",
        "head": "1111111122222222333333334444444455555555",
        "head_short": "11111111",
        "draft": False,
        "mergeable": "MERGEABLE",
        "merge_state_status": "CLEAN",
        "behind_main": 0,
        "needs_rebase": False,
        "rebase_hint": "up to date with main",
        "worktree": {"available": False, "state": "none"},
        "e2e_note": "",
        "dev": {"available": False},
        "review_decision": "",
        "updated": "2026-01-01T00:00:00Z",
        "issues": [],
        "jira": [],
        "ai_reviewer": {"active": False, "provider": "off", "providers": [], "approved": None, "verdict": ""},
        "qodo": {"available": False, "skipped": True, "provider": "off", "threads_open": 0},
        "qodo_approved": False,
        "qodo_verdict": "",
        "qodo_dedup": None,
        "watched": [{"name": "ci", "state": "SUCCESS", "bucket": "pass", "link": ""}],
        "watched_failed": [],
        "watched_pending": [],
        "watched_total": 1,
        "human_gated": [],
        "other": [],
        "gate": {"conclusion": "missing", "text": ""},
        "e2e_visible": False,
        "e2e_blocking": False,
        "e2e_stale": False,
        "e2e_premature": False,
        "e2e_sha": "",
        "e2e_all_green": False,
        "e2e_badge": {"kind": "yes", "text": ""},
        "local": {"suites": [], "e2e": []},
        "ready_for_user": False,
        "merge_ready": False,
        "threads_open": 0,
        "number_badge": "warn",
        "unpushed": False,
        "worktree_reason": "",
    }
    base.update(overrides)
    return base


def _build_webhook_report(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    merge_state_status: str,
    checks: list[dict[str, Any]],
    review_decision: str = "",
) -> dict[str, Any]:
    repo_dir = tmp_path / "webhook-repo"
    head = _init_git_repo(repo_dir)
    short = head[:8]
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    for k in ("PI_STATUSPAGE_AI_REVIEWER", "PI_STATUSPAGE_E2E_GATE", "PI_STATUSPAGE_STAGE_BRANCH"):
        monkeypatch.delenv(k, raising=False)
    cfg = sp.load_config(repo_dir)

    def fake_gh(args: list[str], cwd: str | None = None) -> Any:
        _ = cwd
        if args[:2] == ["pr", "view"]:
            return {
                "number": 875,
                "title": "Add test coverage",
                "url": "https://github.com/acme/webhook-repo/pull/875",
                "headRefName": "feat/coverage",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": merge_state_status,
                "reviewDecision": review_decision,
                "updatedAt": "2026-01-01T00:00:00Z",
                "body": "",
            }
        if args[:2] == ["pr", "checks"]:
            return checks
        if args[:1] == ["api"]:
            return {"check_runs": []}
        return None

    _patch_gh_json(monkeypatch, fake_gh)
    monkeypatch.setattr(sp, "unresolved_threads", lambda _url: 0)
    monkeypatch.setattr(sp, "qodo_review", lambda *_a, **_kw: _empty_review_probe())
    monkeypatch.setattr(sp, "diff_paths", lambda *_a, **_kw: ["app.py"])
    local = {
        "875": {
            "suites": [],
            "e2e": [{"name": "E1 — live suite passes cleanly", "status": "pass", "sha": short}],
        }
    }
    return sp.pr_report("acme/webhook-repo", 875, local, str(repo_dir), cfg=cfg)


def test_failed_can_be_merged_blocks_ready_for_user(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = _build_webhook_report(
        tmp_path,
        monkeypatch,
        merge_state_status="BLOCKED",
        checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "can-be-merged", "state": "FAILURE", "bucket": "fail", "link": ""},
        ],
    )
    assert report["watched_failed"] == ["can-be-merged"]
    assert report["ready_for_user"] is False
    assert report["number_badge"] == "no"


def test_queued_verified_blocks_ready_for_user(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = _build_webhook_report(
        tmp_path,
        monkeypatch,
        merge_state_status="BLOCKED",
        checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "verified", "state": "QUEUED", "bucket": "pending", "link": ""},
        ],
    )
    assert report["watched_pending"] == ["verified"]
    assert report["ready_for_user"] is False


def test_blocked_webhook_pr_digest_reports_blocking_reasons(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = _build_webhook_report(
        tmp_path,
        monkeypatch,
        merge_state_status="BLOCKED",
        checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "can-be-merged", "state": "FAILURE", "bucket": "fail", "link": ""},
            {"name": "verified", "state": "QUEUED", "bucket": "pending", "link": ""},
        ],
    )
    payload = _make_payload("acme/webhook-repo", [report], ai_reviewer="coderabbit")
    digest = sp.summary_lines(payload)
    assert "approved=1" in digest.splitlines()[0]
    assert "merge state: BLOCKED" in digest
    assert "failed check(s): can-be-merged" in digest
    assert "unfinished check(s): verified" in digest


def test_blocked_webhook_pr_renders_in_not_ready_with_merge_pill(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    report = _build_webhook_report(
        tmp_path,
        monkeypatch,
        merge_state_status="BLOCKED",
        checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "can-be-merged", "state": "FAILURE", "bucket": "fail", "link": ""},
            {"name": "verified", "state": "QUEUED", "bucket": "pending", "link": ""},
        ],
    )
    payload = _make_payload("acme/webhook-repo", [report], ai_reviewer="coderabbit")
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-blocked", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    rest_at = dom.find('data-key="group-rest"')
    assert rest_at > 0
    assert 'data-key="pr-875"' not in dom[:rest_at]
    assert 'data-key="pr-875"' in dom[rest_at:]
    assert "merge: blocked" in dom
    assert "CI: 1 failing (can-be-merged)" in dom


def test_clean_webhook_pr_with_passed_gate_checks_is_ready(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = _build_webhook_report(
        tmp_path,
        monkeypatch,
        merge_state_status="CLEAN",
        review_decision="APPROVED",
        checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "can-be-merged", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "verified", "state": "SUCCESS", "bucket": "pass", "link": ""},
        ],
    )
    assert report["watched_failed"] == []
    assert report["watched_pending"] == []
    assert report["ready_for_user"] is True
    assert report["number_badge"] == "yes"


def test_clean_webhook_pr_renders_in_ready_section(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = _build_webhook_report(
        tmp_path,
        monkeypatch,
        merge_state_status="CLEAN",
        review_decision="APPROVED",
        checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "can-be-merged", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "verified", "state": "SUCCESS", "bucket": "pass", "link": ""},
        ],
    )
    payload = _make_payload("acme/webhook-repo", [report], ai_reviewer="coderabbit")
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-clean", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    rest_at = dom.find('data-key="group-rest"')
    assert 'data-key="pr-875"' in dom[:rest_at]
    assert "merge: blocked" not in dom


@pytest.mark.parametrize("blocking_state", ["BLOCKED", "DIRTY", "UNSTABLE", "UNKNOWN", "DRAFT"])
def test_blocking_merge_state_status_always_fails_ready_for_user(blocking_state: str) -> None:
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=0,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            merge_state_status=blocking_state,
            draft=False,
        )
        is False
    )


@pytest.mark.parametrize("allowed_state", ["CLEAN", "HAS_HOOKS", ""])
def test_allowed_merge_state_status_values_pass_ready(allowed_state: str) -> None:
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=0,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            merge_state_status=allowed_state,
            draft=False,
        )
        is True
    )


def test_behind_merge_state_honors_strict_behind_blocks() -> None:
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=0,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            merge_state_status="BEHIND",
            strict_behind_blocks=False,
        )
        is True
    )
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=0,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            merge_state_status="BEHIND",
            strict_behind_blocks=True,
        )
        is False
    )


def test_unstable_merge_state_blocks_even_when_only_ignored_check_fails() -> None:
    classified = sp.classify_checks(
        [
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "codecov/patch", "state": "FAILURE", "bucket": "fail", "link": ""},
        ],
        ignored_checks=["codecov/patch"],
    )
    assert classified["watched_failed"] == []
    ready = sp.ready_for_user(
        ai_reviewer_active=False,
        e2e_blocking=False,
        threads_open=0,
        watched_failed=classified["watched_failed"],
        watched_pending=classified["watched_pending"],
        mergeable="MERGEABLE",
        merge_state_status="UNSTABLE",
    )
    assert ready is False
    assert sp.number_badge(ready, "yes", [], e2e_blocking=False, merge_state_status="UNSTABLE") == "no"


def test_explicit_watched_mode_skips_unreported_custom_human_gated_check() -> None:
    classified = sp.classify_checks(
        [{"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""}],
        watched_checks=["tox"],
        human_gated_checks=["optional-release-gate"],
    )
    assert classified["human_gated"] == []
    assert (
        sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=0,
            watched_failed=classified["watched_failed"],
            watched_pending=classified["watched_pending"],
            human_gated=classified["human_gated"],
            mergeable="MERGEABLE",
            merge_state_status="CLEAN",
        )
        is True
    )


def test_clean_github_pr_still_blocked_when_active_qodo_gate_missing_or_unapproved() -> None:
    assert (
        sp.ready_for_user(
            approved=False,
            reviewed_sha_kind="",
            ai_reviewer_active=True,
            e2e_blocking=False,
            threads_open=0,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            merge_state_status="CLEAN",
            review_decision="APPROVED",
        )
        is False
    )


def test_clean_github_pr_still_blocked_when_active_e2e_gate_missing_or_failed() -> None:
    for bad_badge in ("mute", "warn", "no"):
        assert (
            sp.ready_for_user(
                approved=True,
                reviewed_sha_kind="at_head",
                ai_reviewer_active=True,
                e2e_blocking=True,
                badge_kind=bad_badge,
                threads_open=0,
                watched_failed=[],
                watched_pending=[],
                mergeable="MERGEABLE",
                merge_state_status="CLEAN",
                review_decision="APPROVED",
            )
            is False
        )


def test_legacy_human_gated_config_cannot_carve_out_can_be_merged_or_verified() -> None:
    classified = sp.classify_checks(
        [
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "can-be-merged", "state": "FAILURE", "bucket": "fail", "link": ""},
            {"name": "verified", "state": "QUEUED", "bucket": "pending", "link": ""},
        ],
        human_gated_checks=("can-be-merged", "verified"),
    )
    assert classified["watched_failed"] == ["can-be-merged"]
    assert classified["watched_pending"] == ["verified"]
    assert classified["human_gated"] == []


def test_verify_statuspage_catches_blocked_pr_marked_ready(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bad_pr = _make_pr_stub(901, merge_state_status="BLOCKED", ready_for_user=True, merge_ready=True, number_badge="yes")
    payload = _make_payload("acme/demo", [bad_pr])
    _, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-verify-blocked", payload)
    assert verify_rc == 1


def test_verify_statuspage_catches_strict_behind_pr_marked_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bad_pr = _make_pr_stub(903, merge_state_status="BEHIND", ready_for_user=True, merge_ready=True, number_badge="yes")
    payload = _make_payload("acme/demo", [bad_pr], strict_behind_blocks=True)
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-verify-strict-behind", payload)
    assert verify_rc == 1
    assert "merge: behind" in rendered.split("<script>", 1)[0]


def test_verify_statuspage_catches_unrecognized_merge_state_marked_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bad_pr = _make_pr_stub(
        904, merge_state_status="CUSTOM_HOLD", ready_for_user=True, merge_ready=True, number_badge="yes"
    )
    payload = _make_payload("acme/demo", [bad_pr])
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-verify-unrecognized", payload)
    assert verify_rc == 1
    assert "merge: custom_hold" in rendered.split("<script>", 1)[0]


def test_verify_statuspage_catches_unpassed_gate_check_marked_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bad_pr = _make_pr_stub(
        902,
        merge_state_status="CLEAN",
        human_gated=[{"name": "can-be-merged", "state": "FAILURE", "bucket": "fail", "link": ""}],
        ready_for_user=True,
        merge_ready=False,
        number_badge="yes",
    )
    payload = _make_payload("acme/demo", [bad_pr])
    _, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-verify-gate", payload)
    assert verify_rc == 1


# ── Status Page UI Cleanups (#1559) ──────────────────────────────────────


def test_worktree_health_card_lists_dirty_worktrees_without_stage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _make_payload("acme/no-stage-repo", [])
    payload["worktree_health"] = {
        "available": True,
        "dirty_count": 1,
        "ghost_dir_count": 2,
        "dirty_worktrees": [
            {
                "name": "wt-feat-1559",
                "path": "/repo/.worktrees/wt-feat-1559",
                "branch": "fix/issue-1559",
                "changed_files": 3,
            }
        ],
    }
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-wt-health", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert '<h3 style="margin:0 0 8px">Worktree health</h3>' in dom
    assert "1 dirty wt" in dom
    assert "2 ghost dirs" in dom
    assert "wt-feat-1559" in dom
    assert "fix/issue-1559" in dom
    assert "3 uncommitted files" in dom
    assert "2 orphaned ghost dirs" in dom


def test_coderabbit_repo_header_omits_qodo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = _build_webhook_report(
        tmp_path,
        monkeypatch,
        merge_state_status="CLEAN",
        review_decision="APPROVED",
        checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "SUCCESS", "bucket": "pass", "link": ""},
        ],
    )
    payload = _make_payload("acme/cr-header-repo", [report], ai_reviewer="coderabbit", e2e_blocking=False)
    payload["gates"]["e2e_mode"] = "off"

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-cr-header", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    header_part = dom.split('<details class="card legend-card"', 1)[0]
    assert "— CI, CodeRabbit</span>" in header_part
    assert "<b>1</b> CodeRabbit-approved" in header_part
    assert "GitHub merge-ready + CodeRabbit-approved" in header_part
    assert "Qodo" not in header_part
    assert "e2e green" not in header_part
    assert "local verification" not in header_part


def test_generic_repo_header_omits_inactive_gates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    payload = _make_payload("acme/generic-ci-repo", [], ai_reviewer="off", e2e_blocking=False)
    payload["gates"]["e2e_mode"] = "off"

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-generic-header", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    header_part = dom.split('<details class="card legend-card"', 1)[0]
    assert "— CI, reviews</span>" in header_part
    assert "GitHub merge-ready + 0 open threads" in header_part
    assert "Qodo" not in header_part
    assert "CodeRabbit" not in header_part
    assert "e2e green" not in header_part
    assert "local verification" not in header_part


# ── Dual / Multi AI Reviewer Detection & Display (#1559) ──────────────────


def test_detect_ai_reviewers_finds_dual_providers_from_live_pr(tmp_path: Path) -> None:
    repo = tmp_path / "dual-repo"
    repo.mkdir()
    cr_check = [{"name": "CodeRabbit", "bucket": "pass"}]
    qodo_probe = {
        "available": True,
        "approved": True,
        "status": "completed",
        "reviewed_sha": "abc12345",
        "findings": [],
        "coderabbit_comments": [],
    }
    assert sp.detect_ai_reviewers(str(repo), cr_check, "auto", review_probe=qodo_probe) == ["qodo", "coderabbit"]
    assert sp.detect_ai_reviewer_provider(str(repo), cr_check, "auto", review_probe=qodo_probe) == "both"
    assert sp.detect_ai_reviewers(str(repo), [], "both") == ["qodo", "coderabbit"]
    assert sp.detect_ai_reviewers(str(repo), [], "qodo,coderabbit") == ["qodo", "coderabbit"]
    assert sp.detect_ai_reviewers(str(repo), [], "coderabbit,qodo") == ["qodo", "coderabbit"]


def test_detect_ai_reviewers_coderabbit_only_does_not_activate_qodo(tmp_path: Path) -> None:
    repo = tmp_path / "cr-only"
    repo.mkdir()
    cr_check = [{"name": "CodeRabbit", "bucket": "pass"}]
    empty_probe = {
        "available": True,
        "approved": False,
        "status": None,
        "reviewed_sha": "",
        "findings": [],
        "coderabbit_comments": [{"body": "nit"}],
    }
    providers = sp.detect_ai_reviewers(str(repo), cr_check, "auto", review_probe=empty_probe)
    assert providers == ["coderabbit"]
    assert sp.recommended_review_command(providers) == "/review-handler --autorabbit --no-wait-rate-limit"


def test_recommended_review_command_all_four_combinations() -> None:
    assert (
        sp.recommended_review_command(["qodo", "coderabbit"])
        == "/review-handler --autorabbit --autoqodo --no-wait-rate-limit"
    )
    assert sp.recommended_review_command(["qodo"]) == "/review-handler --autoqodo"
    assert sp.recommended_review_command(["coderabbit"]) == "/review-handler --autorabbit --no-wait-rate-limit"
    assert sp.recommended_review_command([]) is None


def _build_dual_report(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    qodo_approved: bool,
    cr_bucket: str,
) -> tuple[dict[str, Any], str]:
    repo_dir = tmp_path / "mtv-dual-repo"
    head = _init_git_repo(repo_dir)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    for k in ("PI_STATUSPAGE_AI_REVIEWER", "PI_STATUSPAGE_E2E_GATE", "PI_STATUSPAGE_STAGE_BRANCH"):
        monkeypatch.delenv(k, raising=False)
    cfg = sp.load_config(repo_dir)

    def fake_gh(args: list[str], cwd: str | None = None) -> Any:
        _ = cwd
        if args[:2] == ["pr", "view"]:
            return {
                "number": 875,
                "title": "Dual AI reviewed PR",
                "url": "https://github.com/acme/mtv-dual-repo/pull/875",
                "headRefName": "feat/dual",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "updatedAt": "2026-01-01T00:00:00Z",
                "body": "",
            }
        if args[:2] == ["pr", "checks"]:
            return [
                {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
                {
                    "name": "CodeRabbit",
                    "state": "SUCCESS" if cr_bucket == "pass" else "FAILURE",
                    "bucket": cr_bucket,
                    "link": "",
                },
            ]
        if args[:1] == ["api"]:
            return {"check_runs": []}
        return None

    open_count = 0 if qodo_approved else 1
    _patch_gh_json(monkeypatch, fake_gh)
    monkeypatch.setattr(sp, "unresolved_threads", lambda _url: 0)
    monkeypatch.setattr(
        sp,
        "qodo_review",
        lambda *_a, **_kw: {
            "available": True,
            "approved": qodo_approved,
            "status": "completed",
            "reviewed_sha": head,
            "unresolved": open_count,
            "open": open_count,
            "total": 1,
            "implemented": 1 if qodo_approved else 0,
            "dismissed": 0,
            "findings": [{"id": 1, "attribution_status": "implemented" if qodo_approved else "pending"}],
            "coderabbit_comments": [{"body": "review"}],
            "threads_open": 0,
        },
    )
    return sp.pr_report("acme/mtv-dual-repo", 875, {}, str(repo_dir), cfg=cfg), head


def test_dual_reviewer_pr_blocks_when_coderabbit_fails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report, _ = _build_dual_report(tmp_path, monkeypatch, qodo_approved=True, cr_bucket="fail")
    assert report["ai_reviewer"]["providers"] == ["qodo", "coderabbit"]
    assert report["ai_reviewer"]["provider"] == "both"
    assert (
        report["ai_reviewer"]["recommended_command"] == "/review-handler --autorabbit --autoqodo --no-wait-rate-limit"
    )
    assert report["ai_reviewer"]["qodo"]["approved"] is True
    assert report["ai_reviewer"]["coderabbit"]["approved"] is False
    assert report["ready_for_user"] is False


def test_dual_reviewer_pr_blocks_when_qodo_unapproved(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report, _ = _build_dual_report(tmp_path, monkeypatch, qodo_approved=False, cr_bucket="pass")
    assert report["ai_reviewer"]["qodo"]["approved"] is False
    assert report["ai_reviewer"]["coderabbit"]["approved"] is True
    assert report["ready_for_user"] is False


def test_dual_reviewer_pr_ready_when_both_approved(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report, _ = _build_dual_report(tmp_path, monkeypatch, qodo_approved=True, cr_bucket="pass")
    assert report["ai_reviewer"]["approved"] is True
    assert report["qodo_approved"] is True
    assert report["ready_for_user"] is True


def test_dual_reviewer_pr_renders_both_provider_pills(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report, head = _build_dual_report(tmp_path, monkeypatch, qodo_approved=True, cr_bucket="pass")
    payload = _make_payload("acme/mtv-dual-repo", [report], ai_reviewer="both", e2e_blocking=False)
    payload["gates"]["ai_reviewers"] = ["qodo", "coderabbit"]
    payload["gates"]["e2e_mode"] = "off"

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-dual", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    header_part = dom.split('<details class="card legend-card"', 1)[0]
    assert "— CI, Qodo + CodeRabbit</span>" in header_part
    assert "<b>1</b> Qodo-approved · <b>1</b> CodeRabbit-approved" in header_part
    assert "GitHub merge-ready + Qodo + CodeRabbit" in header_part
    assert f"Qodo clean · head {head[:8]}" in dom
    assert f"CodeRabbit clean · {head[:8]}" in dom
    assert "/review-handler --autorabbit --autoqodo --no-wait-rate-limit" in dom


# ── Inline Worktree Dirty Pills & Redundant Health Card Removal (#1567) ───


def test_dirty_linked_worktree_renders_inline_on_no_pr_row_without_health_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _make_payload("acme/no-stage-repo", [])
    payload["no_pr"] = [
        {
            "branch": "fix/issue-1567",
            "detached": False,
            "worktree": "/repo/.worktrees/wt-1567",
            "reason": "no PR yet",
            "head_short": "deadbeef",
        }
    ]
    payload["worktree_health"] = {
        "available": True,
        "dirty_count": 1,
        "ghost_dir_count": 0,
        "dirty_worktrees": [
            {
                "name": "wt-1567",
                "path": "/repo/.worktrees/wt-1567",
                "branch": "fix/issue-1567",
                "changed_files": 45,
            }
        ],
    }

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-inline-nopr", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert "Worktrees with no PR yet" in dom
    assert '<span class="pill warn" title="45 uncommitted files in worktree">dirty: 45 files</span>' in dom
    assert "Worktree health" not in dom


def test_dirty_cleanup_worktree_renders_singular_inline_pill_without_health_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _make_payload("acme/no-stage-repo", [])
    payload["no_pr"] = [
        {
            "branch": "fix/merged-pr",
            "detached": False,
            "worktree": "/repo/.worktrees/wt-merged",
            "reason": "PR #99 is MERGED — worktree due for cleanup",
            "head_short": "cafebabe",
            "dirty": True,
            "changed_files": 1,
        }
    ]
    payload["worktree_health"] = {
        "available": True,
        "dirty_count": 1,
        "ghost_dir_count": 0,
        "dirty_worktrees": [
            {
                "name": "wt-merged",
                "path": "/repo/.worktrees/wt-merged",
                "branch": "fix/merged-pr",
                "changed_files": 1,
            }
        ],
    }

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-inline-cleanup", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert "Worktrees to remove — PR already merged" in dom
    assert '<span class="pill warn" title="1 uncommitted file in worktree">dirty: 1 file</span>' in dom
    assert "Worktree health" not in dom


def test_dirty_pr_worktree_renders_inline_pill_on_pr_card_without_health_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pr = _make_pr_stub(
        1567,
        branch="fix/issue-1567",
        worktree={
            "available": True,
            "path": "/repo/.worktrees/wt-1567",
            "merging": False,
            "changed_count": 4,
            "state": "dirty",
        },
    )
    payload = _make_payload("acme/no-stage-repo", [pr])
    payload["worktree_health"] = {
        "available": True,
        "dirty_count": 1,
        "ghost_dir_count": 0,
        "dirty_worktrees": [
            {
                "name": "wt-1567",
                "path": "/repo/.worktrees/wt-1567",
                "branch": "fix/issue-1567",
                "changed_files": 4,
            }
        ],
    }

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-inline-pr", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert '<span class="pill warn" title="4 uncommitted files in worktree">dirty: 4 files</span>' in dom
    assert "Worktree health" not in dom


def test_ghost_dirs_still_render_health_card_without_duplicating_inline_dirty_worktree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _make_payload("acme/no-stage-repo", [])
    payload["no_pr"] = [
        {
            "branch": "fix/issue-1567",
            "detached": False,
            "worktree": "/repo/.worktrees/wt-1567",
            "reason": "no PR yet",
            "head_short": "deadbeef",
        }
    ]
    payload["worktree_health"] = {
        "available": True,
        "dirty_count": 1,
        "ghost_dir_count": 2,
        "dirty_worktrees": [
            {
                "name": "wt-1567",
                "path": "/repo/.worktrees/wt-1567",
                "branch": "fix/issue-1567",
                "changed_files": 5,
            }
        ],
    }

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-ghost-only", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert '<h3 style="margin:0 0 8px">Worktree health</h3>' in dom
    health_card = dom.split('<h3 style="margin:0 0 8px">Worktree health</h3>', 1)[1].split("</div></div>", 1)[0]
    assert "2 ghost dirs" in health_card
    assert "2 orphaned ghost dirs" in health_card
    assert "1 dirty wt" not in health_card
    assert "wt-1567" not in health_card
    assert '<span class="pill warn" title="5 uncommitted files in worktree">dirty: 5 files</span>' in dom


def test_unlisted_dirty_main_checkout_still_renders_health_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _make_payload("acme/no-stage-repo", [])
    payload["no_pr"] = [
        {
            "branch": "fix/issue-1567",
            "detached": False,
            "worktree": "/repo/.worktrees/wt-1567",
            "reason": "no PR yet",
            "head_short": "deadbeef",
        }
    ]
    payload["worktree_health"] = {
        "available": True,
        "dirty_count": 2,
        "ghost_dir_count": 0,
        "dirty_worktrees": [
            {
                "name": "wt-1567",
                "path": "/repo/.worktrees/wt-1567",
                "branch": "fix/issue-1567",
                "changed_files": 5,
            },
            {
                "name": "no-stage-repo",
                "path": "/repo",
                "branch": "main",
                "changed_files": 2,
            },
        ],
    }

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-main-dirty", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert '<h3 style="margin:0 0 8px">Worktree health</h3>' in dom
    health_card = dom.split('<h3 style="margin:0 0 8px">Worktree health</h3>', 1)[1].split("</div></div>", 1)[0]
    assert "1 dirty wt" in health_card
    assert "no-stage-repo" in health_card
    assert "2 uncommitted files" in health_card
    assert "wt-1567" not in health_card
    assert '<span class="pill warn" title="5 uncommitted files in worktree">dirty: 5 files</span>' in dom


def test_branch_only_worktree_match_renders_inline_dirty_pill_without_health_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _make_payload("acme/no-stage-repo", [])
    payload["no_pr"] = [
        {
            "branch": "fix/issue-1567",
            "detached": False,
            "worktree": "/sandbox/workspace",
            "reason": "no PR yet",
            "head_short": "deadbeef",
        }
    ]
    payload["worktree_health"] = {
        "available": True,
        "dirty_count": 1,
        "ghost_dir_count": 0,
        "dirty_worktrees": [
            {
                "name": "wt-1567",
                "path": "/host/repo/.worktrees/wt-1567",
                "branch": "fix/issue-1567",
                "changed_files": 3,
            }
        ],
    }

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-branch-match", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert "Worktrees with no PR yet" in dom
    assert '<span class="pill warn" title="3 uncommitted files in worktree">dirty: 3 files</span>' in dom
    assert "Worktree health" not in dom


def test_native_stage_members_reports_changed_files_for_dirty_worktree(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=False)
    wt_dir = repo_dir / ".worktrees" / "wt-dirty"
    subprocess.run(
        ["git", "-C", str(repo_dir), "worktree", "add", "-b", "feat/dirty-wt", str(wt_dir), "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    )
    (wt_dir / "app.py").write_text("print('v2')\n", encoding="utf-8")
    (wt_dir / "extra.txt").write_text("untracked\n", encoding="utf-8")
    untracked_dir = wt_dir / "nested"
    untracked_dir.mkdir()
    (untracked_dir / "a.txt").write_text("a\n", encoding="utf-8")
    (untracked_dir / "b.txt").write_text("b\n", encoding="utf-8")

    members = sp._native_stage_members(str(repo_dir), "")
    matched = [m for m in members if m.get("branch") == "feat/dirty-wt"]
    assert len(matched) == 1
    assert matched[0]["dirty"] is True
    assert matched[0]["changed_files"] == 4


@contextlib.contextmanager
def _running_demo_statuspage_server(
    tmp_path: Path,
    *,
    bind_addr: str = "0.0.0.0",
    handler_cls: Any = None,
) -> Generator[tuple[int, Path]]:
    out_dir = tmp_path / "out"
    out_dir.mkdir(exist_ok=True)
    (out_dir / "index.html").write_text("<html>ok</html>", encoding="utf-8")
    (out_dir / "status.json").write_text('{"ok": true}', encoding="utf-8")
    target = sp_srv.RepoTarget(slug="demo", label="demo", repo_path=tmp_path, out_dir=out_dir)
    stop_event = threading.Event()
    server = sp_srv.StatusPageHTTPServer(
        (bind_addr, 0),
        handler_cls or sp_srv.StatusPageHandler,
        targets=[target],
        multi_repo=False,
        stop_event=stop_event,
        hub_mode=False,
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_port, out_dir
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_server_configurable_bind_and_loopback_mutation_guards(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import http.client

    # CLI validation rejects bad bind addresses cleanly
    assert sp_srv.main(["--bind", "bad host"]) == 2
    assert sp_srv._parse_bind_address("0.0.0.0") == "0.0.0.0"
    assert sp_srv._parse_bind_address("[::1]") == "::1"
    assert sp_srv._parse_bind_address("100.64.9.9") == "100.64.9.9"
    assert sp_srv._parse_bind_address("127.0.0.1\n") is None

    with _running_demo_statuspage_server(tmp_path, bind_addr="0.0.0.0") as (port, _out_dir):
        # Health includes live bind address
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/api/health", headers={"Host": f"203.0.113.5:{port}"})
        resp = conn.getresponse()
        body = json.loads(resp.read().decode("utf-8"))
        assert resp.status == 200
        assert body["bind"] == "0.0.0.0"
        conn.close()

        # Non-loopback Host + matching Origin allowed on read-only GET when bound to 0.0.0.0 (no RFC1918 scoping!)
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "GET",
            "/status.json",
            headers={"Host": f"203.0.113.5:{port}", "Origin": f"http://203.0.113.5:{port}"},
        )
        resp = conn.getresponse()
        assert resp.status == 200
        resp.read()
        conn.close()

        # Cross-origin read-only GET still blocked
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "GET",
            "/status.json",
            headers={"Host": f"203.0.113.5:{port}", "Origin": "https://evil.example"},
        )
        resp = conn.getresponse()
        assert resp.status == 403
        resp.read()
        conn.close()

        # DNS-rebound attacker domain Host header MUST be rejected even with no Origin or matching Origin
        for headers in (
            {"Host": f"rebind.evil.com:{port}"},
            {"Host": f"rebind.evil.com:{port}", "Origin": f"http://rebind.evil.com:{port}"},
        ):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/status.json", headers=headers)
            resp = conn.getresponse()
            assert resp.status == 403, f"expected 403 for DNS-rebound headers {headers}, got {resp.status}"
            resp.read()
            conn.close()

        # POST /refresh and POST /r/<slug>/refresh honor non-loopback bind with anti-DNS-rebinding + same-origin checks
        with monkeypatch.context() as mp:
            mp.setattr(sp_srv, "regenerate_target", lambda _target, **_kw: (0, "ok", "2026-05-01T00:00:00+00:00"))
            for refresh_path in ("/refresh", "/r/demo/refresh"):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request(
                    "POST",
                    refresh_path,
                    body=b"{}",
                    headers={"Host": f"203.0.113.5:{port}", "Origin": f"http://203.0.113.5:{port}"},
                )
                resp = conn.getresponse()
                assert resp.status == 200, f"expected 200 on same-origin POST {refresh_path}, got {resp.status}"
                resp.read()
                conn.close()

            # DNS-rebound Host, cross-origin Origin, and localhost Origin on LAN Host still blocked on POST /refresh
            for bad_headers in (
                {"Host": f"rebind.evil.com:{port}"},
                {"Host": f"203.0.113.5:{port}", "Origin": "https://evil.example"},
                {"Host": f"203.0.113.5:{port}", "Origin": f"http://203.0.113.5:{port}/extra"},
                {"Host": f"203.0.113.5:{port}", "Origin": "http://localhost:3000"},
                {"Host": f"203.0.113.5:{port}", "Origin": "http://127.0.0.1:8080"},
            ):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request("POST", "/refresh", body=b"{}", headers=bad_headers)
                resp = conn.getresponse()
                assert resp.status == 403, f"expected 403 on POST /refresh with {bad_headers}, got {resp.status}"
                resp.read()
                conn.close()

    # When bound to loopback (127.0.0.1), ALL routes strictly reject non-loopback Host/Origin
    with _running_demo_statuspage_server(tmp_path, bind_addr="127.0.0.1") as (lb_port, _out_dir):
        non_lb_headers = {
            "Host": f"192.168.10.198:{lb_port}",
            "Origin": f"http://192.168.10.198:{lb_port}",
            "Content-Type": "application/json",
        }
        for method, req_path, req_body in (
            ("GET", "/status.json", None),
            ("POST", "/refresh", b"{}"),
            ("POST", "/api/repos", json.dumps({"repo_path": str(tmp_path), "refresh": False}).encode("utf-8")),
            ("DELETE", "/api/repos/demo", None),
        ):
            conn = http.client.HTTPConnection("127.0.0.1", lb_port, timeout=5)
            conn.request(method, req_path, body=req_body, headers=non_lb_headers)
            resp = conn.getresponse()
            assert resp.status == 403, f"expected 403 on loopback-bound {method} {req_path}, got {resp.status}"
            resp.read()
            conn.close()


def test_statuspage_server_non_loopback_repo_api_admission(tmp_path: Path) -> None:
    """POST /api/repos and DELETE /api/repos/<slug> honor non-loopback bind with Host/Origin checks."""
    import http.client

    lan_repo = tmp_path / "lan-demo-repo"
    lan_repo.mkdir()
    (lan_repo / ".git").mkdir()
    (lan_repo / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    lan_body = json.dumps({"repo_path": str(lan_repo), "refresh": False}).encode("utf-8")

    with _running_demo_statuspage_server(tmp_path, bind_addr="0.0.0.0") as (port, _out_dir):
        for bad_headers in (
            {"Host": f"rebind.evil.com:{port}", "Content-Type": "application/json"},
            {
                "Host": f"rebind.evil.com:{port}",
                "Origin": f"http://rebind.evil.com:{port}",
                "Content-Type": "application/json",
            },
            {"Host": f"203.0.113.5:{port}", "Origin": "https://evil.example", "Content-Type": "application/json"},
            {
                "Host": f"203.0.113.5:{port}",
                "Origin": f"http://203.0.113.5:{port}/extra",
                "Content-Type": "application/json",
            },
            {"Host": f"203.0.113.5:{port}", "Origin": "http://localhost:3000", "Content-Type": "application/json"},
            {"Host": f"203.0.113.5:{port}", "Origin": "http://127.0.0.1:8080", "Content-Type": "application/json"},
        ):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("POST", "/api/repos", body=lan_body, headers=bad_headers)
            resp = conn.getresponse()
            assert resp.status == 403, f"expected 403 on POST /api/repos with {bad_headers}, got {resp.status}"
            resp.read()
            conn.close()

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("DELETE", "/api/repos/demo", headers=bad_headers)
            resp = conn.getresponse()
            assert resp.status == 403, f"expected 403 on DELETE /api/repos/demo with {bad_headers}, got {resp.status}"
            resp.read()
            conn.close()

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "POST",
            "/api/repos",
            body=lan_body,
            headers={
                "Host": f"203.0.113.5:{port}",
                "Origin": f"http://203.0.113.5:{port}",
                "Content-Type": "application/json",
            },
        )
        resp = conn.getresponse()
        reg_body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 201
        assert reg_body["ok"] is True
        assert reg_body["repo"]["slug"] == "lan-demo-repo"

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "DELETE",
            "/api/repos/lan-demo-repo",
            headers={"Host": f"203.0.113.5:{port}", "Origin": f"http://203.0.113.5:{port}"},
        )
        resp = conn.getresponse()
        del_body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 200
        assert del_body["ok"] is True
        assert del_body["removed"] == "lan-demo-repo"


def test_statuspage_server_rejects_http_out_dir_and_non_allowlisted_files(tmp_path: Path) -> None:
    """HTTP POST /api/repos rejects caller-supplied out_dir and GET never serves non-allowlisted files."""
    import http.client

    lan_repo = tmp_path / "lan-demo-repo"
    lan_repo.mkdir()
    (lan_repo / ".git").mkdir()
    (lan_repo / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    attacker_out = tmp_path / "should-not-be-created"

    with _running_demo_statuspage_server(tmp_path, bind_addr="0.0.0.0") as (port, out_dir):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "POST",
            "/api/repos",
            body=json.dumps({"repo_path": str(lan_repo), "out_dir": str(attacker_out), "refresh": False}).encode(
                "utf-8"
            ),
            headers={
                "Host": f"203.0.113.5:{port}",
                "Origin": f"http://203.0.113.5:{port}",
                "Content-Type": "application/json",
            },
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 400
        assert not attacker_out.exists()

        (out_dir / "secret.txt").write_text("top-secret", encoding="utf-8")
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/r/demo/secret.txt", headers={"Host": f"203.0.113.5:{port}"})
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 404


def test_statuspage_server_remote_client_origin_and_loopback_bind_guards(tmp_path: Path) -> None:
    """Remote clients are blocked from loopback Origins on 0.0.0.0 and blocked entirely on loopback bind."""
    import http.client

    def _remote_setup(handler_self: Any) -> None:
        handler_self.client_address = ("192.168.1.50", 54321)
        sp_srv.StatusPageHandler.setup(handler_self)

    remote_handler_cls = type("_RemoteClientHandler", (sp_srv.StatusPageHandler,), {"setup": _remote_setup})

    with _running_demo_statuspage_server(tmp_path, bind_addr="0.0.0.0", handler_cls=remote_handler_cls) as (
        rport,
        _out_dir,
    ):
        conn = http.client.HTTPConnection("127.0.0.1", rport, timeout=5)
        conn.request(
            "GET",
            "/status.json",
            headers={"Host": f"127.0.0.1:{rport}", "Origin": f"http://127.0.0.1:{rport}"},
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 403

        conn = http.client.HTTPConnection("127.0.0.1", rport, timeout=5)
        conn.request(
            "GET",
            "/status.json",
            headers={"Host": f"192.168.1.10:{rport}", "Origin": f"http://192.168.1.10:{rport}"},
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 200

    with _running_demo_statuspage_server(tmp_path, bind_addr="127.0.0.1", handler_cls=remote_handler_cls) as (
        lrport,
        _out_dir,
    ):
        conn = http.client.HTTPConnection("127.0.0.1", lrport, timeout=5)
        conn.request(
            "GET",
            "/status.json",
            headers={"Host": f"127.0.0.1:{lrport}", "Origin": f"http://127.0.0.1:{lrport}"},
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 403


def test_statuspage_server_accepts_non_default_loopback_hosts_and_origins(tmp_path: Path) -> None:
    """Loopback-bound server accepts non-127.0.0.1 loopback Host/Origin values such as 127.0.0.2 and expanded IPv6."""
    import http.client

    with _running_demo_statuspage_server(tmp_path, bind_addr="127.0.0.1") as (lb_port, _out_dir):
        for ok_host, ok_origin in (
            (f"127.0.0.2:{lb_port}", f"http://127.0.0.2:{lb_port}"),
            (f"[0:0:0:0:0:0:0:1]:{lb_port}", f"http://[0:0:0:0:0:0:0:1]:{lb_port}"),
        ):
            conn = http.client.HTTPConnection("127.0.0.1", lb_port, timeout=5)
            conn.request("GET", "/status.json", headers={"Host": ok_host, "Origin": ok_origin})
            resp = conn.getresponse()
            resp.read()
            conn.close()
            assert resp.status == 200, f"expected 200 for loopback Host={ok_host} Origin={ok_origin}, got {resp.status}"


def test_statuspage_html_rewrites_loopback_daemon_links_to_browser_hostname() -> None:
    """Status Page JS rewrites loopback PiDash/PiDiff daemon URLs to window.location.hostname."""
    import subprocess

    html_src = (REPO_ROOT / "scripts" / "statuspage" / "statuspage.html").read_text(encoding="utf-8")
    m = re.search(r"<script>([\s\S]*?)</script>", html_src)
    assert m, "expected inline <script> in statuspage.html"
    payload = _make_payload(
        "acme/lan-links",
        [
            {
                "number": 42,
                "title": "Test PR",
                "branch": "fix/demo",
                "head_short": "abc1234",
                "worktree_path": "/repo/.worktrees/fix-demo",
                "worktree": {"available": True, "path": "/repo/.worktrees/fix-demo"},
            }
        ],
    )
    payload["daemons"] = {
        "pidash": {"running": True, "healthy": True, "port": 19190, "url": "http://127.0.0.1:19190"},
        "pidiff": {"running": True, "healthy": True, "port": 19290, "url": "http://localhost:19290"},
    }
    payload["coms_peers"] = [
        {"name": "peer-1", "busy": False, "session_id": "s1", "project": "acme", "model": "m1"},
    ]
    script_body = m.group(1).replace("__DATA__", json.dumps(payload))

    def _run_with_hostname(hostname: str, script: str = script_body) -> dict[str, str]:
        harness = (
            "const nodes = {};\n"
            "const makeNode = (id) => ({ id, innerHTML: '', textContent: '', className: '', href: '', "
            "attributes: {}, style: {}, "
            "setAttribute(n, v) { this.attributes[n] = String(v); if (n === 'href') this.href = String(v); }, "
            "getAttribute(n) { "
            "return Object.prototype.hasOwnProperty.call(this.attributes, n) ? this.attributes[n] : null; }, "
            "addEventListener: () => {} });\n"
            "global.document = { getElementById: (id) => (nodes[id] ||= makeNode(id)), "
            "addEventListener: () => {}, removeEventListener: () => {}, querySelectorAll: () => [], title: '' };\n"
            f"global.window = {{ location: {{ protocol: 'http:', hostname: {json.dumps(hostname)}, "
            "pathname: '/', search: '', hash: '', href: 'http://test/' }, "
            "addEventListener: () => {}, removeEventListener: () => {} };\n"
            "global.location = global.window.location;\n"
            "global.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };\n"
            "global.EventSource = function() { "
            "return { addEventListener: () => {}, close: () => {}, readyState: 2 }; };\n"
            "global.EventSource.CLOSED = 2;\n"
            "global.setInterval = () => 0; global.clearInterval = () => {};\n"
            "global.setTimeout = () => 0; global.clearTimeout = () => {};\n"
            "global.fetch = () => new Promise(() => {});\n"
            "const fs = require('node:fs');\n"
            "new Function(fs.readFileSync(0, 'utf8'))();\n"
            "process.stdout.write(JSON.stringify({\n"
            "  pidash_href: (nodes['pidash-link'] || {}).href || '',\n"
            "  pidash_display: ((nodes['pidash-link'] || {}).style || {}).display || '',\n"
            "  coms_peers: (nodes['coms-peers'] || {}).innerHTML || '',\n"
            "  prs: (nodes.prs || {}).innerHTML || '',\n"
            "}));\n"
        )
        proc = subprocess.run(
            ["node", "-e", harness],
            input=script,
            text=True,
            capture_output=True,
            check=True,
            timeout=15,
        )
        return json.loads(proc.stdout)

    lan = _run_with_hostname("192.168.10.198")
    assert lan["pidash_href"] == "http://192.168.10.198:19190"
    assert "http://192.168.10.198:19190/?session=s1&amp;peer=peer-1&amp;project=acme" in lan["coms_peers"]
    assert "http://192.168.10.198:19290/?worktree=" in lan["prs"]

    ipv6 = _run_with_hostname("2001:db8::1")
    assert ipv6["pidash_href"] == "http://[2001:db8::1]:19190"
    assert "http://[2001:db8::1]:19190/?session=s1" in ipv6["coms_peers"]
    assert "http://[2001:db8::1]:19290/?worktree=" in ipv6["prs"]

    ipv6_lb = _run_with_hostname("::1")
    assert ipv6_lb["pidash_href"] == "http://[::1]:19190"
    assert "http://[::1]:19290/?worktree=" in ipv6_lb["prs"]

    local = _run_with_hostname("localhost")
    assert local["pidash_href"] == "http://127.0.0.1:19190"
    assert "http://localhost:19290/?worktree=" in local["prs"]

    # Bind-aware resolution: loopback-bound daemon hidden on remote browser; concrete bind IP respected
    payload_binds = json.loads(json.dumps(payload))
    payload_binds["daemons"] = {
        "pidash": {
            "running": True,
            "healthy": True,
            "port": 19190,
            "bind": "127.0.0.1",
            "url": "http://127.0.0.1:19190",
        },
        "pidiff": {
            "running": True,
            "healthy": True,
            "port": 19290,
            "bind": "100.64.9.9",
            "url": "http://127.0.0.1:19290",
        },
    }
    binds_out = _run_with_hostname("192.168.10.198", m.group(1).replace("__DATA__", json.dumps(payload_binds)))
    assert binds_out["pidash_display"] == "none"
    assert "http://100.64.9.9:19290/?worktree=" in binds_out["prs"]

    # Expanded IPv6 loopback and IPv4-mapped loopback binds are also hidden on remote browsers
    for lb_bind in ("0:0:0:0:0:0:0:1", "::ffff:127.0.0.1"):
        payload_lb = json.loads(json.dumps(payload))
        payload_lb["daemons"] = {
            "pidash": {
                "running": True,
                "healthy": True,
                "port": 19190,
                "bind": lb_bind,
                "url": "http://127.0.0.1:19190",
            },
            "pidiff": {
                "running": True,
                "healthy": True,
                "port": 19290,
                "bind": lb_bind,
                "url": "http://127.0.0.1:19290",
            },
        }
        lb_out = _run_with_hostname("192.168.10.198", m.group(1).replace("__DATA__", json.dumps(payload_lb)))
        assert lb_out["pidash_display"] == "none"
        assert "19290" not in lb_out["prs"]


def test_collect_daemons_fallback_preserves_pidiff_bind(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Fallback /api/sessions diffPort retains pidiff.bind reported by /api/daemons."""
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    monkeypatch.setattr(
        sp,
        "_fetch_pidash_json",
        lambda _path: {
            "pidash": {"running": True, "healthy": True, "port": 19190, "bind": "0.0.0.0"},
            "pidiff": {"running": False, "healthy": False, "port": None, "bind": "127.0.0.1"},
        },
    )
    sessions = [{"active": True, "cwd": str(repo_dir.resolve()), "diffPort": 19290}]
    daemons = sp.collect_daemons(str(repo_dir), sessions_data=sessions)
    assert daemons is not None
    assert daemons["pidiff"]["port"] == 19290
    assert daemons["pidiff"]["bind"] == "127.0.0.1"


def test_statuspage_inlines_shared_dark_theme_tokens(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Generated statuspage HTML embeds extensions/shared/ui/theme-tokens.css with zero drift."""
    theme_css = (REPO_ROOT / "extensions" / "shared" / "ui" / "theme-tokens.css").read_text(encoding="utf-8").strip()
    assert sp.load_shared_theme_css() == theme_css

    payload = _make_payload("acme/theme-test", [])
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-theme", payload)
    assert verify_rc == 0
    assert "__SHARED_THEME_CSS__" not in rendered
    assert theme_css in rendered
    assert "--pi-bg: #010409" in rendered
    assert "--pi-card: #0d1117" in rendered
    assert "--pi-border: #30363d" in rendered
    assert "--surface-0: var(--background)" in rendered
    assert "--surface-1: var(--card)" in rendered
    assert "--surface-2: var(--secondary)" in rendered
    assert "--border-strong: var(--border)" in rendered
    assert "--text-1: var(--foreground)" in rendered
    assert "--text-2: var(--muted-foreground)" in rendered
    assert "--info: var(--ring)" in rendered


def test_statuspage_server_fallback_html_inlines_shared_theme_tokens() -> None:
    """Server fallback HTML also inlines the canonical shared dark theme tokens."""
    theme_css = (REPO_ROOT / "extensions" / "shared" / "ui" / "theme-tokens.css").read_text(encoding="utf-8").strip()
    html = sp_srv._fallback_html(None).decode("utf-8")
    assert "__SHARED_THEME_CSS__" not in html
    assert theme_css in html
    assert "--pi-bg: #010409" in html


def test_verify_statuspage_catches_missing_shared_theme_tokens(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """verify_statuspage.py fails when __SHARED_THEME_CSS__ is unreplaced or tokens are stripped."""
    payload = _make_payload("acme/theme-drift", [])
    out_dir = tmp_path / "out-theme-drift"
    rendered, verify_rc = _render_and_verify(monkeypatch, out_dir, payload)
    assert verify_rc == 0

    # Replace canonical background token with an old hand-coded value to simulate drift.
    drifted = rendered.replace("--pi-bg: #010409", "--pi-bg: #111111")
    (out_dir / "index.html").write_text(drifted, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/theme-drift"]) == 1

    # Leaving the raw placeholder unreplaced must also fail.
    unreplaced = rendered.replace("--pi-bg: #010409", "__SHARED_THEME_CSS__")
    (out_dir / "index.html").write_text(unreplaced, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/theme-drift"]) == 1

    # Appending a later CSS override must also fail even when the original stylesheet remains intact.
    overridden_root = rendered.replace("</style>", "\n:root { --pi-bg: #ffffff; }\n</style>", 1)
    (out_dir / "index.html").write_text(overridden_root, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/theme-drift"]) == 1

    overridden_surface = rendered.replace("</style>", "\n:root { --surface-0: #ffffff; }\n</style>", 1)
    (out_dir / "index.html").write_text(overridden_surface, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/theme-drift"]) == 1


def test_load_shared_theme_css_fails_fast_when_missing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Missing bundled theme-tokens.css raises FileNotFoundError instead of silently emitting empty CSS."""
    monkeypatch.setattr(sp, "SHARED_THEME_TOKENS_PATH", tmp_path / "missing-theme-tokens.css")
    with pytest.raises(FileNotFoundError, match="Shared theme CSS not found"):
        sp.load_shared_theme_css()


def test_statuspage_server_reuses_statuspage_theme_loader(monkeypatch: pytest.MonkeyPatch) -> None:
    """statuspage_server._load_shared_theme_css delegates to statuspage.load_shared_theme_css."""
    monkeypatch.setattr(sp_srv, "_STATUSPAGE_MOD", sp)
    sentinel = ":root { --pi-bg: #010409; }"
    monkeypatch.setattr(sp, "load_shared_theme_css", lambda: sentinel)
    assert sp_srv._load_shared_theme_css() == sentinel


def test_shared_theme_tokens_parity_across_all_three_uis() -> None:
    """PiDash, PiDiff, and Status Page all consume extensions/shared/ui/theme-tokens.css."""
    theme_path = REPO_ROOT / "extensions" / "shared" / "ui" / "theme-tokens.css"
    assert theme_path.is_file()
    theme_css = theme_path.read_text(encoding="utf-8")
    for expected in (
        "--pi-bg: #010409",
        "--pi-fg: #ffffff",
        "--pi-card: #0d1117",
        "--pi-popover: #161b22",
        "--pi-secondary: #161b22",
        "--pi-secondary-fg: #e8ecf1",
        "--pi-muted: #161b22",
        "--pi-muted-fg: #c3cbd4",
        "--pi-accent: #1c2128",
        "--pi-border: #30363d",
        "--pi-ring: #388bfd",
        "--pi-scrollbar-thumb: #30363d",
        "--pi-scrollbar-thumb-hover: #656d76",
        "--pi-text-subtle: #8b949e",
        "--pi-ok-soft: #17331f",
        "--pi-warn-soft: #2e2410",
        "--pi-bad-soft: #331917",
        "--pi-info-soft: #10243a",
    ):
        assert expected in theme_css

    pidash_css = (REPO_ROOT / "extensions" / "pidash" / "pidash-ui" / "src" / "styles.css").read_text(encoding="utf-8")
    pidiff_css = (REPO_ROOT / "extensions" / "pidiff" / "pidiff-ui" / "src" / "styles.css").read_text(encoding="utf-8")
    status_html = (STATUSPAGE_DIR / "statuspage.html").read_text(encoding="utf-8")

    assert '@import "../../../shared/ui/theme-tokens.css";' in pidash_css
    assert '@import "../../../shared/ui/theme-tokens.css";' in pidiff_css
    assert "__SHARED_THEME_CSS__" in status_html
    assert 'data-theme="dark"' in status_html


# ── SVG Favicons & Status Page Live Ready Green Dot (#1621) ───────────────


def test_statuspage_favicon_ssr_toggles_green_dot_with_ready_prs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Generated HTML includes inline SVG favicon with #3fb950 green dot iff ready_for_user >= 1."""
    empty_payload = _make_payload("acme/favicon-none", [])
    rendered_none, rc_none = _render_and_verify(monkeypatch, tmp_path / "out-fav-none", empty_payload)
    assert rc_none == 0
    assert "__FAVICON__" not in rendered_none
    m_none = re.search(
        r'<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href="data:image/svg\+xml,([^"]+)">',
        rendered_none,
    )
    assert m_none is not None
    svg_none = urllib.parse.unquote(m_none.group(1))
    assert 'viewBox="0 0 32 32"' in svg_none
    assert "#0d1117" in svg_none
    assert "#30363d" in svg_none
    assert "#3fb950" not in svg_none

    ready_pr = _make_pr_stub(42, ready_for_user=True)
    ready_payload = _make_payload("acme/favicon-ready", [ready_pr])
    rendered_ready, rc_ready = _render_and_verify(monkeypatch, tmp_path / "out-fav-ready", ready_payload)
    assert rc_ready == 0
    m_ready = re.search(
        r'<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href="data:image/svg\+xml,([^"]+)">',
        rendered_ready,
    )
    assert m_ready is not None
    svg_ready = urllib.parse.unquote(m_ready.group(1))
    assert 'viewBox="0 0 32 32"' in svg_ready
    assert "#3fb950" in svg_ready


def test_verify_statuspage_catches_favicon_violations(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """verify_statuspage.py fails when the favicon link is missing, unreplaced, or has wrong green-dot state."""
    ready_pr = _make_pr_stub(7, ready_for_user=True)
    out_dir = tmp_path / "out-fav-verify"
    rendered, rc = _render_and_verify(monkeypatch, out_dir, _make_payload("acme/fav-verify", [ready_pr]))
    assert rc == 0

    # Missing green dot on a ready page fails
    no_dot_uri = sp.statuspage_favicon_data_uri(False)
    wrong_href = re.sub(
        r'(<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href=")[^"]+(")',
        rf"\g<1>{no_dot_uri}\g<2>",
        rendered,
        count=1,
    )
    (out_dir / "index.html").write_text(wrong_href, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/fav-verify"]) == 1

    # Missing link element fails
    removed_link = re.sub(r'<link id="statuspage-favicon"[^>]*>', "", rendered, count=1)
    (out_dir / "index.html").write_text(removed_link, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/fav-verify"]) == 1

    # Unreplaced placeholder fails
    unreplaced = re.sub(
        r'(<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href=")[^"]+(")',
        r"\g<1>__FAVICON__\g<2>",
        rendered,
        count=1,
    )
    (out_dir / "index.html").write_text(unreplaced, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/fav-verify"]) == 1

    # False positive green dot on a 0-ready page fails
    out_zero = tmp_path / "out-fav-zero"
    rendered_zero, rc_zero = _render_and_verify(monkeypatch, out_zero, _make_payload("acme/fav-zero", []))
    assert rc_zero == 0
    dot_uri = sp.statuspage_favicon_data_uri(True)
    false_dot = re.sub(
        r'(<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href=")[^"]+(")',
        rf"\g<1>{dot_uri}\g<2>",
        rendered_zero,
        count=1,
    )
    (out_zero / "index.html").write_text(false_dot, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_zero), "--repo", "acme/fav-zero"]) == 1


def _start_statuspage_hub_server(
    tmp_path: Path,
) -> tuple[Any, threading.Event, threading.Thread, int]:
    stop_event = threading.Event()
    server = sp_srv.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        sp_srv.StatusPageHandler,
        targets=[],
        multi_repo=True,
        stop_event=stop_event,
        hub_mode=True,
        registry_path=tmp_path / "repos.json",
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, stop_event, thread, server.server_port


def _http_get_text(port: int, path: str) -> tuple[int, str, str]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("GET", path, headers={"Host": f"127.0.0.1:{port}"})
    resp = conn.getresponse()
    body = resp.read().decode("utf-8")
    ctype = resp.getheader("Content-Type", "")
    conn.close()
    return resp.status, ctype, body


def test_statuspage_favicon_python_and_js_ssr_match_byte_for_byte(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Python favicon helper and JS SSR renderer derive from one canonical source in statuspage.html."""
    for ready_flag, prs in ((False, []), (True, [_make_pr_stub(12, ready_for_user=True)])):
        payload = _make_payload("acme/fav-parity", prs)
        rendered, rc = _render_and_verify(monkeypatch, tmp_path / f"out-{ready_flag}", payload)
        assert rc == 0
        m = re.search(
            r'<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href="(data:image/svg\+xml,[^"]+)">',
            rendered,
        )
        assert m is not None
        assert m.group(1) == sp.statuspage_favicon_data_uri(ready_flag)


def test_statuspage_server_fallback_html_embeds_base_favicon() -> None:
    """Fallback HTML for an empty server replaces __FAVICON__ with the unbadged inline SVG."""
    fallback = sp_srv._fallback_html(None).decode("utf-8")
    assert "__FAVICON__" not in fallback
    assert f'href="{sp.statuspage_favicon_data_uri(False)}"' in fallback


def test_statuspage_server_fallback_html_reflects_target_ready_state(tmp_path: Path) -> None:
    """Fallback HTML computes its favicon green dot from the target's existing status.json."""
    repo = tmp_path / "repo-ready"
    _init_git_repo(repo)
    out = tmp_path / "out-ready"
    out.mkdir()
    (out / "status.json").write_text(json.dumps({"repo": "acme/ready", "summary": {"ready_for_user": 1}}))
    target = sp_srv.RepoTarget(slug="ready", label="ready", repo_path=repo, out_dir=out)

    fallback = sp_srv._fallback_html(target).decode("utf-8")
    assert f'href="{sp.statuspage_favicon_data_uri(True)}"' in fallback


def test_statuspage_server_empty_hub_favicon_ico_returns_svg(tmp_path: Path) -> None:
    """Empty hub answers GET /favicon.ico with 200 image/svg+xml (never 404 or HTML)."""
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        status, ctype, body = _http_get_text(port, "/favicon.ico")
        assert status == 200
        assert ctype.startswith("image/svg+xml")
        assert "<svg " in body and "#3fb950" not in body
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_server_favicon_ico_shows_green_dot_when_any_hub_repo_ready(tmp_path: Path) -> None:
    """Root GET /favicon.ico adds the #3fb950 green dot when any non-primary hub repo is ready."""
    repo_a, repo_b = tmp_path / "repo-a", tmp_path / "repo-b"
    out_a, out_b = tmp_path / "out-a", tmp_path / "out-b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)
    out_a.mkdir()
    out_b.mkdir()
    (out_a / "status.json").write_text(json.dumps({"repo": "acme/a", "summary": {"ready_for_user": 0}}))
    (out_b / "status.json").write_text(json.dumps({"repo": "acme/b", "summary": {"ready_for_user": 1}}))

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo_a, label="a", out_dir=out_a)
        server.register_repo(repo_b, label="b", out_dir=out_b)
        status, ctype, body = _http_get_text(port, "/favicon.ico")
        assert status == 200
        assert ctype.startswith("image/svg+xml")
        assert "#3fb950" in body
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_server_prefixed_favicon_ico_shows_green_dot_when_hub_ready(tmp_path: Path) -> None:
    """Prefixed /r/<slug>/favicon.ico reflects hub-wide readiness in hub mode."""
    repo_a, repo_b = tmp_path / "repo-a", tmp_path / "repo-b"
    out_a, out_b = tmp_path / "out-a", tmp_path / "out-b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)
    out_a.mkdir()
    out_b.mkdir()
    (out_a / "status.json").write_text(json.dumps({"repo": "acme/a", "summary": {"ready_for_user": 0}}))
    (out_b / "status.json").write_text(json.dumps({"repo": "acme/b", "summary": {"ready_for_user": 2}}))

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        target_a, _ = server.register_repo(repo_a, label="a", out_dir=out_a)
        server.register_repo(repo_b, label="b", out_dir=out_b)
        status, ctype, body = _http_get_text(port, f"/r/{target_a.slug}/favicon.ico")
        assert status == 200
        assert ctype.startswith("image/svg+xml")
        assert "#3fb950" in body
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_server_favicon_ico_clears_green_dot_when_hub_drops_to_zero(tmp_path: Path) -> None:
    """GET /favicon.ico drops the #3fb950 green dot once all hub repos return to 0 ready PRs."""
    repo_a, repo_b = tmp_path / "repo-a", tmp_path / "repo-b"
    out_a, out_b = tmp_path / "out-a", tmp_path / "out-b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)
    out_a.mkdir()
    out_b.mkdir()
    (out_a / "status.json").write_text(json.dumps({"repo": "acme/a", "summary": {"ready_for_user": 0}}))
    (out_b / "status.json").write_text(json.dumps({"repo": "acme/b", "summary": {"ready_for_user": 1}}))

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo_a, label="a", out_dir=out_a)
        server.register_repo(repo_b, label="b", out_dir=out_b)
        assert "#3fb950" in _http_get_text(port, "/favicon.ico")[2]

        (out_b / "status.json").write_text(json.dumps({"repo": "acme/b", "summary": {"ready_for_user": 0}}))
        status, _ctype, body = _http_get_text(port, "/favicon.ico")
        assert status == 200
        assert "#3fb950" not in body
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_server_favicon_ico_tolerates_malformed_ready_count(tmp_path: Path) -> None:
    """Malformed non-numeric summary.ready_for_user never crashes /favicon.ico and still inspects other repos."""
    repo_bad, repo_ok = tmp_path / "repo-bad", tmp_path / "repo-ok"
    out_bad, out_ok = tmp_path / "out-bad", tmp_path / "out-ok"
    _init_git_repo(repo_bad)
    _init_git_repo(repo_ok)
    out_bad.mkdir()
    out_ok.mkdir()
    (out_bad / "status.json").write_text(json.dumps({"repo": "acme/bad", "summary": {"ready_for_user": "not-a-num"}}))
    (out_ok / "status.json").write_text(json.dumps({"repo": "acme/ok", "summary": {"ready_for_user": 1}}))

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo_bad, label="bad", out_dir=out_bad)
        server.register_repo(repo_ok, label="ok", out_dir=out_ok)
        status, ctype, body = _http_get_text(port, "/favicon.ico")
        assert status == 200
        assert ctype.startswith("image/svg+xml")
        assert "#3fb950" in body
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_server_hub_index_rewrites_favicon_for_aggregate_ready_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hub root GET / serves the green-dot favicon on initial paint when a non-primary repo is ready."""
    repo_a, repo_b = tmp_path / "repo-a", tmp_path / "repo-b"
    out_a, out_b = tmp_path / "out-a", tmp_path / "out-b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)
    _render_and_verify(monkeypatch, out_a, _make_payload("acme/a", []))
    out_b.mkdir()
    (out_b / "status.json").write_text(json.dumps({"repo": "acme/b", "summary": {"ready_for_user": 1}}))

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo_a, label="a", out_dir=out_a)
        server.register_repo(repo_b, label="b", out_dir=out_b)
        status, _ctype, body = _http_get_text(port, "/")
        assert status == 200
        assert f'href="{sp.statuspage_favicon_data_uri(True)}"' in body
        assert 'data-hub-ready="1"' in body
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


# ── Cross-process flock, monotonic freshness guard, and strict PR state filtering ──


def _stub_isolated_main_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Isolate ``statuspage.main`` from host ~/.pi, PiDash, COMS, and network calls."""
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    for key in ("PI_STATUSPAGE_AI_REVIEWER", "PI_STATUSPAGE_E2E_GATE", "PI_STATUSPAGE_STAGE_BRANCH"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda *_a, **_kw: None)
    monkeypatch.setattr(sp, "collect_coms_peers", lambda *_a, **_kw: [])
    monkeypatch.setattr(sp, "collect_open_issues", lambda *_a, **_kw: [])
    monkeypatch.setattr(sp, "_recently_merged_result", lambda *_a, **_kw: ([], ""))
    monkeypatch.setattr(sp, "unresolved_threads", lambda _url: 0)
    monkeypatch.setattr(sp, "qodo_review", lambda *_a, **_kw: {"available": False, "skipped": True})


def _make_fake_gh_script(bin_dir: Path, *, head: str, trace_log: Path, p1_inside: Path, p2_started: Path) -> Path:
    """Create a deterministic fake ``gh`` CLI for cross-process flock serialization testing."""
    bin_dir.mkdir(parents=True, exist_ok=True)
    gh_path = bin_dir / "gh"
    script = f"""#!{sys.executable}
import json
import os
import sys
import time
from pathlib import Path

args = sys.argv[1:]
phase = os.environ.get("FAKE_GH_PHASE", "1")
trace_log = Path({str(trace_log)!r})
p1_inside = Path({str(p1_inside)!r})
p2_started = Path({str(p2_started)!r})
head = {head!r}

if args[:2] == ["pr", "list"] and "--author" in args:
    with trace_log.open("a", encoding="utf-8") as fh:
        fh.write(f"enter:{{phase}}\\n")
    if phase == "1":
        p1_inside.write_text("ready", encoding="utf-8")
        deadline = time.monotonic() + 5.0
        while not p2_started.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        time.sleep(0.2)
        prs = [{{"number": 10, "author": {{"login": "alice"}}}}]
    else:
        prs = [{{"number": 20, "author": {{"login": "alice"}}}}]
    with trace_log.open("a", encoding="utf-8") as fh:
        fh.write(f"exit:{{phase}}\\n")
    print(json.dumps(prs))
    sys.exit(0)

if args[:2] == ["pr", "list"]:
    print("[]")
    sys.exit(0)

if args[:2] == ["pr", "view"]:
    num = int(args[2])
    print(json.dumps({{
        "number": num,
        "title": f"PR #{{num}}",
        "url": f"https://github.com/acme/flock/pull/{{num}}",
        "headRefName": f"feat/pr-{{num}}",
        "headRefOid": head,
        "isDraft": False,
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "CLEAN",
        "reviewDecision": "APPROVED",
        "updatedAt": "2026-06-01T12:00:00Z",
        "body": "",
        "state": "OPEN",
        "mergedAt": None,
        "author": {{"login": "alice"}},
        "mergeCommit": None,
    }}))
    sys.exit(0)

if args[:2] == ["pr", "checks"]:
    print(json.dumps([{{"name": "ci", "state": "SUCCESS", "bucket": "pass", "link": ""}}]))
    sys.exit(0)

if args[:1] == ["api"]:
    print(json.dumps({{"check_runs": []}}))
    sys.exit(0)

print("[]")
"""
    gh_path.write_text(script, encoding="utf-8")
    gh_path.chmod(0o755)
    return gh_path


def test_cross_process_flock_serializes_concurrent_statuspage_runs(tmp_path: Path) -> None:
    """Two concurrent statuspage.py processes targeting the same --out serialize cleanly via fcntl.flock."""
    repo_dir = tmp_path / "flock-repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    home_dir = tmp_path / "home"
    home_dir.mkdir()
    cfg_path = tmp_path / "work-status.json"
    cfg_path.write_text(
        json.dumps({
            "repo": "acme/flock",
            "ai_reviewer": "off",
            "e2e_gate": "off",
            "stage_branch": "off",
            "coms_enabled": False,
            "open_issues_enabled": False,
        }),
        encoding="utf-8",
    )

    trace_log = tmp_path / "trace.log"
    p1_inside = tmp_path / "p1_inside"
    p2_started = tmp_path / "p2_started"
    bin_dir = tmp_path / "bin"
    _make_fake_gh_script(bin_dir, head=head, trace_log=trace_log, p1_inside=p1_inside, p2_started=p2_started)

    base_env = {
        **os.environ,
        "HOME": str(home_dir),
        "XDG_CONFIG_HOME": str(home_dir / ".config"),
        "GIT_CONFIG_GLOBAL": str(home_dir / ".gitconfig"),
        "GIT_CONFIG_NOSYSTEM": "1",
        "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
    }
    cmd = [
        sys.executable,
        str(STATUSPAGE_DIR / "statuspage.py"),
        "--repo-path",
        str(repo_dir),
        "--repo",
        "acme/flock",
        "--config",
        str(cfg_path),
        "--out",
        str(out_dir),
        "--skip-qodo",
    ]

    proc1 = subprocess.Popen(
        cmd, env={**base_env, "FAKE_GH_PHASE": "1"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    proc2: subprocess.Popen[str] | None = None
    try:
        deadline = time.monotonic() + 10.0
        while not p1_inside.exists() and time.monotonic() < deadline:
            assert proc1.poll() is None, f"proc1 exited early: {proc1.stderr.read() if proc1.stderr else ''}"
            time.sleep(0.02)
        assert p1_inside.exists(), "proc1 never entered locked fetch section"

        proc2 = subprocess.Popen(
            cmd, env={**base_env, "FAKE_GH_PHASE": "2"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
        )
        time.sleep(0.1)
        p2_started.write_text("go", encoding="utf-8")

        out1, err1 = proc1.communicate(timeout=20)
        out2, err2 = proc2.communicate(timeout=20)
    finally:
        for p in (proc1, proc2):
            if p is not None and p.poll() is None:
                p.kill()
                p.wait(timeout=5)

    assert proc1.returncode == 0, f"proc1 failed: {out1}\n{err1}"
    assert proc2.returncode == 0, f"proc2 failed: {out2}\n{err2}"

    events = [line.strip() for line in trace_log.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert events == ["enter:1", "exit:1", "enter:2", "exit:2"], f"runs overlapped: {events}"

    final_data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert final_data.get("fetch_started_at")
    assert [p["number"] for p in final_data["prs"]] == [20]


def test_statuspage_lock_file_enforces_0o600_permissions(tmp_path: Path) -> None:
    """_statuspage_lock creates and tightens <out>/.statuspage.lock to owner-only 0o600 mode."""
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    lock_file = out_dir / ".statuspage.lock"
    lock_file.write_text("", encoding="utf-8")
    lock_file.chmod(0o644)

    with sp._statuspage_lock(out_dir):
        assert stat.S_IMODE(lock_file.stat().st_mode) == 0o600


def test_statuspage_lock_logs_warning_when_chmod_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Recoverable fchmod/chmod permission failures on .statuspage.lock are logged at WARNING level."""
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    def fail_chmod(*_args: Any, **_kwargs: Any) -> None:
        raise PermissionError("simulated chmod denied")

    if hasattr(os, "fchmod"):
        monkeypatch.setattr(os, "fchmod", fail_chmod)
    else:
        monkeypatch.setattr(os, "chmod", fail_chmod)

    with caplog.at_level(logging.WARNING, logger="statuspage"), sp._statuspage_lock(out_dir):
        pass

    assert any(
        rec.levelno == logging.WARNING and "chmod_statuspage_lock_failed" in rec.getMessage() for rec in caplog.records
    )


def test_statuspage_lock_times_out_when_contended(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A contended .statuspage.lock fails with a clear timeout message instead of hanging indefinitely."""
    if sp.fcntl is None:
        pytest.skip("fcntl not available on this platform")
    repo_dir = tmp_path / "contended-repo"
    _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_STATUSPAGE_LOCK_TIMEOUT", "0.1")

    with sp._statuspage_lock(out_dir):
        rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/contended", "--out", str(out_dir), "--skip-qodo"])

    captured = capsys.readouterr()
    assert rc == 1
    assert "timed out" in captured.err
    assert ".statuspage.lock" in captured.err


@pytest.mark.parametrize("raw_value", ["inf", "-inf", "nan", "-5", "not-a-number"])
def test_resolve_lock_timeout_rejects_invalid_env_values(monkeypatch: pytest.MonkeyPatch, raw_value: str) -> None:
    """Non-finite, negative, or unparseable PI_STATUSPAGE_LOCK_TIMEOUT falls back to the finite default."""
    monkeypatch.setenv("PI_STATUSPAGE_LOCK_TIMEOUT", raw_value)
    assert sp._resolve_lock_timeout(None) == sp.DEFAULT_LOCK_TIMEOUT_SECONDS


def test_resolve_lock_timeout_rejects_non_finite_argument() -> None:
    """Explicit non-finite or negative timeout arguments fall back to the finite default."""
    assert sp._resolve_lock_timeout(float("inf")) == sp.DEFAULT_LOCK_TIMEOUT_SECONDS
    assert sp._resolve_lock_timeout(float("nan")) == sp.DEFAULT_LOCK_TIMEOUT_SECONDS
    assert sp._resolve_lock_timeout(-1.0) == sp.DEFAULT_LOCK_TIMEOUT_SECONDS


def test_verify_statuspage_passes_with_statuspage_lock_present(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """verify_statuspage.main succeeds when <out>/.statuspage.lock sits alongside status.json and index.html."""
    out_dir = tmp_path / "out"
    with sp._statuspage_lock(out_dir):
        pass
    assert (out_dir / ".statuspage.lock").is_file()

    payload = _make_payload("acme/lock-verify", [_make_pr_stub(20, ready_for_user=True)])
    _rendered, rc = _render_and_verify(monkeypatch, out_dir, payload)
    assert rc == 0


def test_statuspage_lock_does_not_affect_local_fingerprint(tmp_path: Path) -> None:
    """Creating <out>/.statuspage.lock leaves statuspage_server.compute_local_fingerprint unchanged."""
    repo_dir = tmp_path / "sig-repo"
    _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    coms_root = tmp_path / "coms"

    before = sp_srv.compute_local_fingerprint(repo_dir, out_dir, coms_root=coms_root)
    with sp._statuspage_lock(out_dir):
        during = sp_srv.compute_local_fingerprint(repo_dir, out_dir, coms_root=coms_root)
    after = sp_srv.compute_local_fingerprint(repo_dir, out_dir, coms_root=coms_root)

    assert (out_dir / ".statuspage.lock").is_file()
    assert before == during == after


def test_monotonic_fetch_started_at_refuses_older_overwrite(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """An older refresh refuses to overwrite a newer status.json + index.html and exits 0 cleanly."""
    repo_dir = tmp_path / "mono-repo"
    _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    now = datetime.now(UTC)
    existing_ts = (now - timedelta(seconds=5)).isoformat(timespec="microseconds")
    older_fetch_ts = (now - timedelta(seconds=30)).isoformat(timespec="microseconds")
    newer_snapshot = {
        "fetch_started_at": existing_ts,
        "generated_at": (now - timedelta(seconds=4)).isoformat(timespec="seconds"),
        "repo": "acme/mono",
        "prs": [{"number": 999}],
    }
    (out_dir / "status.json").write_text(json.dumps(newer_snapshot), encoding="utf-8")
    (out_dir / "index.html").write_text("<!-- newer-sentinel -->", encoding="utf-8")

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "_utc_now_iso", lambda: older_fetch_ts)
    monkeypatch.setattr(sp, "stage_members", lambda _p, _r: [])
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: ([], ""))

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/mono", "--out", str(out_dir), "--skip-qodo"])
    captured = capsys.readouterr()

    assert rc == 0
    assert "skipping stale write" in captured.out
    assert json.loads((out_dir / "status.json").read_text(encoding="utf-8")) == newer_snapshot
    assert (out_dir / "index.html").read_text(encoding="utf-8") == "<!-- newer-sentinel -->"


def test_monotonic_guard_checks_generated_at_even_when_fetch_started_at_present(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Stale-write guard compares max(fetch_started_at, generated_at) so a newer generated_at still blocks."""
    repo_dir = tmp_path / "gen-newer-repo"
    _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    now = datetime.now(UTC)
    existing_snapshot = {
        "fetch_started_at": (now - timedelta(seconds=40)).isoformat(timespec="microseconds"),
        "generated_at": (now - timedelta(seconds=5)).isoformat(timespec="seconds"),
        "repo": "acme/gen-newer",
        "prs": [{"number": 777}],
    }
    older_fetch_ts = (now - timedelta(seconds=30)).isoformat(timespec="microseconds")
    (out_dir / "status.json").write_text(json.dumps(existing_snapshot), encoding="utf-8")

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "_utc_now_iso", lambda: older_fetch_ts)
    monkeypatch.setattr(sp, "stage_members", lambda _p, _r: [])
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: ([], ""))

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/gen-newer", "--out", str(out_dir), "--skip-qodo"])
    captured = capsys.readouterr()

    assert rc == 0
    assert "skipping stale write" in captured.out
    assert json.loads((out_dir / "status.json").read_text(encoding="utf-8")) == existing_snapshot


def test_monotonic_guard_falls_back_to_generated_at_when_fetch_started_at_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Legacy status.json lacking fetch_started_at falls back to generated_at for monotonic protection."""
    repo_dir = tmp_path / "legacy-mono-repo"
    _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    now = datetime.now(UTC)
    legacy_newer = {
        "generated_at": (now - timedelta(seconds=5)).isoformat(timespec="seconds"),
        "repo": "acme/legacy-mono",
        "prs": [{"number": 555}],
    }
    older_fetch_ts = (now - timedelta(seconds=30)).isoformat(timespec="microseconds")
    (out_dir / "status.json").write_text(json.dumps(legacy_newer), encoding="utf-8")

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "_utc_now_iso", lambda: older_fetch_ts)
    monkeypatch.setattr(sp, "stage_members", lambda _p, _r: [])
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: ([], ""))

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/legacy-mono", "--out", str(out_dir), "--skip-qodo"])
    captured = capsys.readouterr()

    assert rc == 0
    assert "skipping stale write" in captured.out
    assert json.loads((out_dir / "status.json").read_text(encoding="utf-8")) == legacy_newer


def test_monotonic_guard_recovers_after_backwards_clock_jump(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A future-dated status.json from a backwards clock jump is overridden so refreshes never freeze."""
    repo_dir = tmp_path / "clock-jump-repo"
    _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    future_ts = (datetime.now(UTC) + timedelta(minutes=10)).isoformat(timespec="microseconds")
    future_snapshot = {
        "fetch_started_at": future_ts,
        "generated_at": future_ts,
        "repo": "acme/clock-jump",
        "prs": [{"number": 404}],
    }
    (out_dir / "status.json").write_text(json.dumps(future_snapshot), encoding="utf-8")

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "stage_members", lambda _p, _r: [])
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: ([], ""))

    with caplog.at_level(logging.WARNING, logger="statuspage"):
        rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/clock-jump", "--out", str(out_dir), "--skip-qodo"])

    assert rc == 0
    updated = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert updated["prs"] == []
    assert updated["fetch_started_at"] != future_ts
    assert any("ahead of wall clock" in rec.getMessage() for rec in caplog.records)


def test_freshly_merged_pr_state_excluded_from_prs_and_routed_to_merged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A PR still in gh pr list whose fresh pr_report() reports state=MERGED is excluded from prs[]."""
    repo_dir = tmp_path / "merged-race-repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(
        sp,
        "stage_members",
        lambda _p, _r: [
            {
                "worktree": str(repo_dir / ".worktrees" / "pr-77"),
                "branch": "feat/pr-77",
                "local_sha": head,
                "remote_sha": head,
                "pr": 77,
                "pr_state": "OPEN",
                "pr_head": head,
                "reason": "active",
                "dirty": False,
                "changed_files": 0,
            }
        ],
    )

    def fake_gh(args: list[str], **_kw: Any) -> Any:
        if args[:2] == ["pr", "list"]:
            return [{"number": 77, "author": {"login": "alice"}}]
        if args[:2] == ["pr", "view"]:
            return {
                "number": 77,
                "title": "Just merged PR",
                "url": "https://github.com/acme/merged-race/pull/77",
                "headRefName": "feat/pr-77",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "UNKNOWN",
                "mergeStateStatus": "UNKNOWN",
                "reviewDecision": "",
                "updatedAt": "2026-06-01T12:00:00Z",
                "body": "",
                "state": "MERGED",
                "mergedAt": "2026-06-01T12:00:00Z",
                "author": {"login": "alice"},
                "mergeCommit": {"oid": head},
            }
        return []

    _patch_gh_json(monkeypatch, fake_gh)

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/merged-race", "--out", str(out_dir), "--skip-qodo"])
    assert rc == 0

    data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert data["prs"] == []
    assert [m["number"] for m in data["merged"]] == [77]
    assert data["merged"][0]["mergedAt"] == "2026-06-01T12:00:00Z"
    assert len(data["no_pr"]) == 1
    assert data["no_pr"][0]["branch"] == "feat/pr-77"
    assert "MERGED" in data["no_pr"][0]["reason"]
    assert "due for cleanup" in data["no_pr"][0]["reason"]


def test_transient_open_state_with_merged_at_excluded_from_prs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A PR reporting transient state=OPEN alongside non-empty mergedAt is excluded from prs[]."""
    repo_dir = tmp_path / "merged-at-race-repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "stage_members", lambda _p, _r: [])

    def fake_gh(args: list[str], **_kw: Any) -> Any:
        if args[:2] == ["pr", "list"]:
            return [{"number": 78, "author": {"login": "alice"}}]
        if args[:2] == ["pr", "view"]:
            return {
                "number": 78,
                "title": "Mid-merge race PR",
                "url": "https://github.com/acme/merged-at-race/pull/78",
                "headRefName": "feat/pr-78",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "UNKNOWN",
                "mergeStateStatus": "BLOCKED",
                "reviewDecision": "",
                "updatedAt": "2026-06-01T12:05:00Z",
                "body": "",
                "state": "OPEN",
                "mergedAt": "2026-06-01T12:05:00Z",
                "author": {"login": "alice"},
                "mergeCommit": None,
            }
        return []

    _patch_gh_json(monkeypatch, fake_gh)

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/merged-at-race", "--out", str(out_dir), "--skip-qodo"])
    assert rc == 0

    data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert data["prs"] == []
    assert [m["number"] for m in data["merged"]] == [78]


def test_lagging_pr_list_preserves_open_worktree_pr_for_matching_author(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A brand-new worktree PR absent from lagging gh pr list --author @me stays in prs[] when OPEN for current user."""
    repo_dir = tmp_path / "lag-list-repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(
        sp,
        "stage_members",
        lambda _p, _r: [
            {
                "worktree": str(repo_dir / ".worktrees" / "pr-88"),
                "branch": "feat/pr-88",
                "local_sha": head,
                "remote_sha": head,
                "pr": 88,
                "pr_state": "OPEN",
                "pr_head": head,
                "reason": "active",
                "dirty": False,
                "changed_files": 0,
            }
        ],
    )

    def fake_gh(args: list[str], **_kw: Any) -> Any:
        if args[:2] == ["pr", "list"]:
            return []  # Simulate GitHub --author @me search-index lag.
        if args == ["api", "user"]:
            return {"login": "alice"}
        if args[:2] == ["pr", "view"]:
            return {
                "number": 88,
                "title": "Brand new PR",
                "url": "https://github.com/acme/lag-list/pull/88",
                "headRefName": "feat/pr-88",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "updatedAt": "2026-06-01T12:10:00Z",
                "body": "",
                "state": "OPEN",
                "mergedAt": None,
                "author": {"login": "Alice"},
                "mergeCommit": None,
            }
        if args[:2] == ["pr", "checks"]:
            return [{"name": "ci", "state": "SUCCESS", "bucket": "pass", "link": ""}]
        if args[:1] == ["api"]:
            return {"check_runs": []}
        return None

    _patch_gh_json(monkeypatch, fake_gh)

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/lag-list", "--out", str(out_dir), "--skip-qodo"])
    assert rc == 0

    data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert [p["number"] for p in data["prs"]] == [88]
    assert data["no_pr"] == []

    monkeypatch.setattr(sp_verify, "_authored_open_prs", lambda _repo, _path: {88})
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/lag-list"]) == 0


def test_open_worktree_pr_by_other_author_excluded_from_prs_and_no_pr(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An open worktree PR authored by someone else is omitted from prs[] and no_pr[] (never labeled PR-free)."""
    repo_dir = tmp_path / "other-author-repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(
        sp,
        "stage_members",
        lambda _p, _r: [
            {
                "worktree": str(repo_dir / ".worktrees" / "pr-89"),
                "branch": "feat/pr-89",
                "local_sha": head,
                "remote_sha": head,
                "pr": 89,
                "pr_state": "OPEN",
                "pr_head": head,
                "reason": "active",
                "dirty": False,
                "changed_files": 0,
            }
        ],
    )

    def fake_gh(args: list[str], **_kw: Any) -> Any:
        if args[:2] == ["pr", "list"]:
            return []
        if args == ["api", "user"]:
            return {"login": "alice"}
        if args[:2] == ["pr", "view"]:
            return {
                "number": 89,
                "title": "Teammate PR",
                "url": "https://github.com/acme/other-author/pull/89",
                "headRefName": "feat/pr-89",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "updatedAt": "2026-06-01T12:15:00Z",
                "body": "",
                "state": "OPEN",
                "mergedAt": None,
                "author": {"login": "bob"},
                "mergeCommit": None,
            }
        if args[:2] == ["pr", "checks"]:
            return [{"name": "ci", "state": "SUCCESS", "bucket": "pass", "link": ""}]
        if args[:1] == ["api"]:
            return {"check_runs": []}
        return None

    _patch_gh_json(monkeypatch, fake_gh)

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/other-author", "--out", str(out_dir), "--skip-qodo"])
    assert rc == 0

    data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert data["prs"] == []
    assert data["no_pr"] == []


def test_statuspage_settings_env_overrides_global(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    repo = tmp_path / "repo"
    (home / ".pi").mkdir(parents=True)
    repo.mkdir()
    monkeypatch.setattr(Path, "home", lambda: home)
    (home / ".pi" / "pi-config-settings.json").write_text(
        json.dumps({"statuspage_ai_reviewer": "qodo", "statuspage_e2e_gate": "required"}),
        encoding="utf-8",
    )
    monkeypatch.setenv("PI_STATUSPAGE_AI_REVIEWER", "coderabbit")
    monkeypatch.delenv("PI_STATUSPAGE_E2E_GATE", raising=False)
    monkeypatch.delenv("PI_STATUSPAGE_STAGE_BRANCH", raising=False)

    resolved = sp._load_pi_config_statuspage_settings(repo)
    assert resolved["ai_reviewer"] == "coderabbit"
    assert resolved["e2e_gate"] == "required"


def test_statuspage_settings_project_overrides_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    repo = tmp_path / "repo"
    (home / ".pi").mkdir(parents=True)
    (repo / ".pi").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", lambda: home)
    (home / ".pi" / "pi-config-settings.json").write_text(
        json.dumps({"statuspage_ai_reviewer": "qodo"}),
        encoding="utf-8",
    )
    (repo / ".pi" / "pi-config-settings.json").write_text(
        json.dumps({"statuspage_ai_reviewer": "both"}),
        encoding="utf-8",
    )
    monkeypatch.setenv("PI_STATUSPAGE_AI_REVIEWER", "coderabbit")

    resolved = sp._load_pi_config_statuspage_settings(repo)
    assert resolved["ai_reviewer"] == "both"


def test_statuspage_template_includes_usage_calendar_controls(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    payload = _make_payload("acme/cal-ui", [])
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-cal-ui", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert 'id="usage-calendar-trigger"' in dom
    assert 'id="usage-calendar-popover"' in dom
    assert 'id="usage-date-from"' in dom
    assert 'id="usage-date-to"' in dom
    assert 'id="usage-date-clear"' in dom


def test_verify_statuspage_accepts_pr_title_with_triangle_character(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A PR title containing '▸' passes verification while summary chrome stays free of legacy triangles."""
    pr = {
        "number": 1655,
        "title": "Replace legacy ▸ triangle with stroked SVG chevron",
        "url": "https://github.com/acme/chevrons/pull/1655",
        "branch": "fix/issue-1655",
        "head_short": "abcdef12",
        "number_badge": "yes",
        "ready_for_user": True,
        "mergeable": "MERGEABLE",
        "merge_state_status": "CLEAN",
        "ai_reviewer": {"active": False, "provider": "off", "providers": [], "approved": False},
        "e2e_visible": False,
        "e2e_blocking": False,
        "e2e_stale": False,
        "watched": [],
        "human_gated": [],
        "other": [],
        "local": {},
        "worktree": {"available": False, "state": "none"},
    }
    payload = _make_payload("acme/chevrons", [pr])
    payload["summary"]["open"] = 1
    payload["summary"]["ready_for_user"] = 1
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-chevrons", payload)
    assert verify_rc == 0
    assert "Replace legacy ▸ triangle with stroked SVG chevron" in rendered


def test_verify_statuspage_rejects_legacy_triangle_chevron(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """verify_statuspage.py fails if a literal ▸ triangle reappears on a collapsible summary."""
    out_dir = tmp_path / "out-chevron-fail"
    payload = _make_payload("acme/chevrons-fail", [])
    rendered, verify_rc = _render_and_verify(monkeypatch, out_dir, payload)
    assert verify_rc == 0
    (out_dir / "index.html").write_text(
        rendered.replace("Legend — what the pills mean", "▸ Legend — what the pills mean", 1),
        encoding="utf-8",
    )
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/chevrons-fail"]) == 1


def test_verify_statuspage_rejects_missing_chevron_mask_or_rotation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """verify_statuspage.py rejects an invisible (unmasked) chevron or stationary open-state rule."""
    out_dir = tmp_path / "out-chevron-regress"
    payload = _make_payload("acme/chevrons-regress", [])
    rendered, verify_rc = _render_and_verify(monkeypatch, out_dir, payload)
    assert verify_rc == 0

    unmasked = rendered.replace("mask-image: var(--chevron-svg);", "/* mask removed */")
    assert unmasked != rendered
    (out_dir / "index.html").write_text(unmasked, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/chevrons-regress"]) == 1

    stationary_usage = rendered.replace(
        ",\n  details.usage-panel[open] > summary.usage-panel-head::before { transform: rotate(90deg); }",
        " { transform: rotate(90deg); }\n"
        "  details.usage-panel[open] > summary.usage-panel-head::before { transform: none; }",
        1,
    )
    assert stationary_usage != rendered
    (out_dir / "index.html").write_text(stationary_usage, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/chevrons-regress"]) == 1


# ── Git-Only Repo Registration & Stale Repo Auto-Pruning (#1652) ──────────


def _post_json(port: int, path: str, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(
        "POST",
        path,
        body=json.dumps(payload),
        headers={"Host": f"127.0.0.1:{port}", "Content-Type": "application/json"},
    )
    resp = conn.getresponse()
    body = json.loads(resp.read().decode("utf-8"))
    conn.close()
    return resp.status, body


def test_statuspage_post_repos_rejects_non_git_directory(tmp_path: Path) -> None:
    """POST /api/repos returns HTTP 400 when repo_path is not inside a git repository."""
    non_git = tmp_path / "plain-dir"
    non_git.mkdir()
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        status, body = _post_json(port, "/api/repos", {"repo_path": str(non_git), "refresh": False})
        assert status == 400
        assert "not a git repository" in body["error"]
        assert server.snapshot_targets() == []
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_post_repos_rejects_missing_directory(tmp_path: Path) -> None:
    """POST /api/repos returns HTTP 400 when repo_path does not exist on disk."""
    missing = tmp_path / "does-not-exist"
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        status, body = _post_json(port, "/api/repos", {"repo_path": str(missing), "refresh": False})
        assert status == 400
        assert "does not exist" in body["error"]
        assert server.snapshot_targets() == []
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_post_repos_resolves_subdirectory_to_git_root(tmp_path: Path) -> None:
    """POST /api/repos accepts a subdirectory inside a git repo and normalizes to the git root."""
    repo = tmp_path / "my-repo"
    _init_git_repo(repo)
    subdir = repo / "nested" / "pkg"
    subdir.mkdir(parents=True)
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        status, body = _post_json(port, "/api/repos", {"repo_path": str(subdir), "refresh": False})
        assert status == 201
        assert body["ok"] is True
        assert Path(body["repo"]["path"]) == repo.resolve()
        assert body["repo"]["slug"] == "my-repo"
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_cli_register_rejects_non_git_directory(tmp_path: Path) -> None:
    """CLI --register exits non-zero without creating a registry entry for a non-git directory."""
    non_git = tmp_path / "plain-cli-dir"
    non_git.mkdir()
    reg_path = tmp_path / "repos.json"
    rc = sp_srv.main(["--registry", str(reg_path), "--register", str(non_git), "--port", "0", "--no-lockfile"])
    assert rc == 1
    assert not reg_path.exists()


def test_statuspage_hub_startup_prunes_deleted_repo_from_registry(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Hub startup load prunes deleted or non-git entries from repos.json, persists atomically, and logs info."""
    live_repo = tmp_path / "live-repo"
    _init_git_repo(live_repo)
    deleted_repo = tmp_path / "deleted-repo"
    non_git = tmp_path / "non-git-repo"
    non_git.mkdir()
    reg_path = tmp_path / "repos.json"
    reg_path.write_text(
        json.dumps({
            "repos": [
                {"slug": "live-repo", "label": "live-repo", "repo_path": str(live_repo)},
                {"slug": "deleted-repo", "label": "deleted-repo", "repo_path": str(deleted_repo)},
                {"slug": "non-git-repo", "label": "non-git-repo", "repo_path": str(non_git)},
            ]
        }),
        encoding="utf-8",
    )

    parser = sp_srv.build_parser()
    args = parser.parse_args(["--hub", "--registry", str(reg_path)])
    with caplog.at_level(logging.INFO, logger="statuspage_server"):
        targets, multi_repo = sp_srv.build_targets(args)

    assert multi_repo is True
    assert [t.repo_path for t in targets] == [live_repo.resolve()]
    persisted = json.loads(reg_path.read_text(encoding="utf-8"))
    assert [r["repo_path"] for r in persisted["repos"]] == [str(live_repo.resolve())]
    assert any("pruned_stale_repos" in rec.getMessage() for rec in caplog.records)


def test_statuspage_get_repos_json_prunes_deleted_repo_dir(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    """GET /repos.json auto-prunes a registered repo whose directory was deleted from disk."""
    keep_repo = tmp_path / "keep-repo"
    gone_repo = tmp_path / "gone-repo"
    _init_git_repo(keep_repo)
    _init_git_repo(gone_repo)
    reg_path = tmp_path / "repos.json"
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(keep_repo, label="keep-repo", out_dir=tmp_path / "out-keep")
        server.register_repo(gone_repo, label="gone-repo", out_dir=tmp_path / "out-gone")
        shutil.rmtree(gone_repo)

        with caplog.at_level(logging.INFO, logger="statuspage_server"):
            status, _ctype, raw = _http_get_text(port, "/repos.json")

        assert status == 200
        payload = json.loads(raw)
        assert [r["slug"] for r in payload["repos"]] == ["keep-repo"]
        persisted = json.loads(reg_path.read_text(encoding="utf-8"))
        assert [r["slug"] for r in persisted["repos"]] == ["keep-repo"]
        assert any("pruned_stale_repos" in rec.getMessage() for rec in caplog.records)
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_get_repos_json_prunes_repo_missing_dot_git(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """GET /repos.json auto-prunes a registered directory after its .git metadata is removed."""
    repo = tmp_path / "uninitialized-repo"
    _init_git_repo(repo)
    reg_path = tmp_path / "repos.json"
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo, label="uninitialized-repo", out_dir=tmp_path / "out-uninit")
        shutil.rmtree(repo / ".git")

        with caplog.at_level(logging.INFO, logger="statuspage_server"):
            status, _ctype, raw = _http_get_text(port, "/repos.json")

        assert status == 200
        payload = json.loads(raw)
        assert payload["repos"] == []
        persisted = json.loads(reg_path.read_text(encoding="utf-8"))
        assert persisted["repos"] == []
        assert any("pruned_stale_repos" in rec.getMessage() for rec in caplog.records)
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_hub_startup_prunes_nested_repo_without_rewriting_to_parent(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Startup pruning drops a nested repo whose own .git was removed instead of rewriting it to the parent repo."""
    outer = tmp_path / "outer-repo"
    _init_git_repo(outer)
    inner = outer / "inner-repo"
    _init_git_repo(inner)
    shutil.rmtree(inner / ".git")

    reg_path = tmp_path / "repos.json"
    reg_path.write_text(
        json.dumps({"repos": [{"slug": "inner-repo", "label": "inner-repo", "repo_path": str(inner)}]}),
        encoding="utf-8",
    )

    parser = sp_srv.build_parser()
    args = parser.parse_args(["--hub", "--registry", str(reg_path)])
    with caplog.at_level(logging.INFO, logger="statuspage_server"):
        targets, _multi = sp_srv.build_targets(args)

    assert targets == []
    persisted = json.loads(reg_path.read_text(encoding="utf-8"))
    assert persisted["repos"] == []
    assert any("pruned_stale_repos" in rec.getMessage() for rec in caplog.records)


def test_statuspage_post_repos_resolves_linked_worktree_to_main_checkout(tmp_path: Path) -> None:
    """POST /api/repos maps a linked git worktree (and subdir inside it) to the main checkout root."""
    main_repo = tmp_path / "main-repo"
    _init_git_repo(main_repo)
    worktree_dir = tmp_path / "main-repo-wt"
    subprocess.run(
        ["git", "-C", str(main_repo), "worktree", "add", "-b", "feat/wt-test", str(worktree_dir)],
        check=True,
        capture_output=True,
        text=True,
    )
    wt_subdir = worktree_dir / "sub"
    wt_subdir.mkdir()

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        status, body = _post_json(port, "/api/repos", {"repo_path": str(wt_subdir), "refresh": False})
        assert status == 201
        assert Path(body["repo"]["path"]) == main_repo.resolve()
        assert body["repo"]["slug"] == "main-repo"
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_remote_register_subdir_preserves_existing_repo_label(tmp_path: Path) -> None:
    """CLI --register targeting a subdirectory does not rename an existing hub repo entry."""
    repo = tmp_path / "alpha-repo"
    _init_git_repo(repo)
    subdir = repo / "scripts"
    subdir.mkdir()

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo, label="alpha-repo", out_dir=tmp_path / "out-alpha")
        handled, lines = sp_srv._try_register_remote(port, [str(subdir)])
        assert handled is True
        assert any("already registered" in line for line in lines)
        targets = server.snapshot_targets()
        assert len(targets) == 1
        assert targets[0].label == "alpha-repo"
        assert targets[0].repo_path == repo.resolve()
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_post_repos_rejects_empty_dot_git_directory(tmp_path: Path) -> None:
    """POST /api/repos returns HTTP 400 for a fake directory containing an empty .git folder."""
    fake_repo = tmp_path / "fake-git"
    (fake_repo / ".git").mkdir(parents=True)
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        status, body = _post_json(port, "/api/repos", {"repo_path": str(fake_repo), "refresh": False})
        assert status == 400
        assert "not a git repository" in body["error"]
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_prune_logs_warning_when_registry_save_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """GET /repos.json keeps the pruned in-memory list and logs a warning if saving repos.json fails."""
    repo = tmp_path / "vanishing-repo"
    _init_git_repo(repo)
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo, label="vanishing-repo", out_dir=tmp_path / "out-vanish")
        shutil.rmtree(repo)

        def fail_save(_path: Path, _targets: list[Any]) -> None:
            raise OSError("disk full")

        monkeypatch.setattr(sp_srv, "_save_registry", fail_save)
        with caplog.at_level(logging.WARNING, logger="statuspage_server"):
            status, _ctype, raw = _http_get_text(port, "/repos.json")

        assert status == 200
        assert json.loads(raw)["repos"] == []
        assert any("failed_to_persist_pruned_registry" in rec.getMessage() for rec in caplog.records)
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_prune_keeps_repo_on_transient_os_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """GET /repos.json retains a registered repo when os.stat fails with a transient permission/IO error."""
    repo = tmp_path / "transient-repo"
    _init_git_repo(repo)
    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo, label="transient-repo", out_dir=tmp_path / "out-trans")
        real_stat = os.stat
        resolved_repo = repo.resolve()

        def flaky_stat(path: Any, *args: Any, **kwargs: Any) -> Any:
            if Path(path) == resolved_repo:
                raise PermissionError("temporarily unreachable mount")
            return real_stat(path, *args, **kwargs)

        monkeypatch.setattr(os, "stat", flaky_stat)
        with caplog.at_level(logging.WARNING, logger="statuspage_server"):
            status, _ctype, raw = _http_get_text(port, "/repos.json")

        assert status == 200
        assert [r["slug"] for r in json.loads(raw)["repos"]] == ["transient-repo"]
        assert any("skipping_prune_transient_error" in rec.getMessage() for rec in caplog.records)
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


# ── collect_running_agents repository scoping (#1679) ─────────────────────


def _agent(
    cwd: str | None,
    *,
    agent_id: str,
    status: str = "running",
    session_id: str = "",
) -> dict[str, Any]:
    """Build one /api/agents row for collect_running_agents tests."""
    return {"id": agent_id, "name": agent_id, "cwd": cwd, "status": status, "sessionId": session_id}


def _stub_pidash(
    monkeypatch: pytest.MonkeyPatch,
    agents: list[dict[str, Any]],
    *,
    subagent_sessions: list[dict[str, Any]] | None = None,
    sessions: list[dict[str, Any]] | None = None,
) -> None:
    """Route every PiDash endpoint collect_running_agents may hit to deterministic fixtures."""

    def fake_fetch(path: str, _timeout: float = 2.0) -> Any:
        if path == "/api/agents":
            return {"agents": agents, "subagentSessions": subagent_sessions or []}
        if path == "/api/sessions":
            return sessions
        return None

    monkeypatch.setattr(sp, "_fetch_pidash_json", fake_fetch)


def test_collect_running_agents_repo_path_none_returns_all_active(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Omitting repo_path (or passing None) keeps every active agent and still drops finished ones."""
    _stub_pidash(
        monkeypatch,
        [
            _agent(str(tmp_path / "repo-a"), agent_id="alpha"),
            _agent(str(tmp_path / "repo-b"), agent_id="beta", status="queued"),
            _agent("", agent_id="gamma"),
            _agent(str(tmp_path / "repo-a"), agent_id="delta", status="completed"),
            _agent(str(tmp_path / "repo-b"), agent_id="epsilon", status="failed"),
        ],
    )

    explicit_none = sp.collect_running_agents(None, sessions_data=[])
    omitted = sp.collect_running_agents(sessions_data=[])

    assert sorted(a["id"] for a in explicit_none) == ["alpha", "beta", "gamma"]
    assert sorted(a["id"] for a in omitted) == ["alpha", "beta", "gamma"]


def test_collect_running_agents_matches_same_repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An agent whose cwd is the repo root belongs to that repo."""
    repo = tmp_path / "my-repo"
    repo.mkdir()
    _stub_pidash(monkeypatch, [_agent(str(repo), agent_id="mine")])

    agents = sp.collect_running_agents(repo, sessions_data=[])

    assert [a["id"] for a in agents] == ["mine"]
    assert agents[0]["cwd"] == str(repo)


def test_collect_running_agents_matches_subpath_inside_repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An agent working in a subdirectory of the repo belongs to that repo."""
    repo = tmp_path / "my-repo"
    subdir = repo / "scripts" / "statuspage"
    subdir.mkdir(parents=True)
    _stub_pidash(monkeypatch, [_agent(str(subdir), agent_id="nested")])

    assert [a["id"] for a in sp.collect_running_agents(repo, sessions_data=[])] == ["nested"]


def test_collect_running_agents_excludes_sibling_prefix_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A sibling directory sharing the repo name as a string prefix is not part of the repo."""
    repo = tmp_path / "my-repo"
    repo.mkdir()
    sibling = tmp_path / "my-repo-other"
    sibling.mkdir()
    _stub_pidash(
        monkeypatch,
        [_agent(str(repo), agent_id="mine"), _agent(str(sibling), agent_id="sibling")],
    )

    assert [a["id"] for a in sp.collect_running_agents(repo, sessions_data=[])] == ["mine"]


def test_collect_running_agents_excludes_unrelated_repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An agent in a different repository is excluded when repo_path is given."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    unrelated = tmp_path / "rootcoz"
    unrelated.mkdir()
    _stub_pidash(
        monkeypatch,
        [_agent(str(repo), agent_id="mine"), _agent(str(unrelated), agent_id="foreign")],
    )

    assert [a["id"] for a in sp.collect_running_agents(repo, sessions_data=[])] == ["mine"]


@pytest.mark.parametrize("cwd", ["", "   ", None, "relative/subdir"])
def test_collect_running_agents_excludes_empty_and_relative_cwd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cwd: str | None
) -> None:
    """Agents with an empty, whitespace-only, missing, or relative cwd cannot be scoped to a repo."""
    repo = tmp_path / "my-repo"
    repo.mkdir()
    _stub_pidash(
        monkeypatch,
        [_agent(cwd, agent_id="unscoped"), _agent(str(repo), agent_id="mine")],
    )

    assert [a["id"] for a in sp.collect_running_agents(repo, sessions_data=[])] == ["mine"]


def test_collect_running_agents_matches_linked_git_worktree_and_subpath(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Linked git worktrees (and subdirectories inside them) count as the same repository."""
    repo = tmp_path / "main-repo"
    _init_git_repo(repo)
    worktree = tmp_path / "wt-1679"
    subprocess.run(
        ["git", "-C", str(repo), "worktree", "add", "-b", "feat/issue-1679", str(worktree)],
        check=True,
        capture_output=True,
        text=True,
    )
    nested = worktree / "nested"
    nested.mkdir()
    sibling = tmp_path / "wt-1679-other"
    sibling.mkdir()
    _stub_pidash(
        monkeypatch,
        [
            _agent(str(repo), agent_id="main"),
            _agent(str(worktree), agent_id="worktree"),
            _agent(str(nested), agent_id="worktree-sub"),
            _agent(str(sibling), agent_id="sibling"),
        ],
    )

    agents = sp.collect_running_agents(repo, sessions_data=[])

    assert [a["id"] for a in agents] == ["main", "worktree", "worktree-sub"]


def test_collect_running_agents_matches_podman_sandbox_by_container_slug(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A sandbox workspace is matched by its container name slug, including subdirectories."""
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("PI_COMS_SANDBOX_DIR", raising=False)
    repo = tmp_path / "pi-config"
    repo.mkdir()
    other_repo = tmp_path / "rootcoz"
    other_repo.mkdir()
    slug = sp.coms_cwd_slugs(repo.resolve())[0]
    workspace = Path.home() / ".pi" / "sandboxes" / f"pi-peer-{slug}-worker-12345678" / "workspace"
    (workspace / "tests").mkdir(parents=True)
    _stub_pidash(
        monkeypatch,
        [
            _agent(str(workspace), agent_id="sandbox"),
            _agent(str(workspace / "tests"), agent_id="sandbox-sub"),
        ],
    )

    assert sorted(a["id"] for a in sp.collect_running_agents(repo, sessions_data=[])) == ["sandbox", "sandbox-sub"]
    assert sp.collect_running_agents(other_repo, sessions_data=[]) == []


def test_collect_running_agents_podman_sandbox_source_json_matches_truncated_container(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """source.json attributes a truncated-name sandbox to its owning repo and excludes other repos."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    other_repo = tmp_path / "rootcoz"
    other_repo.mkdir()
    slug = sp.coms_cwd_slugs(repo.resolve())[0]
    base = tmp_path / "sandboxes"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(base))

    workspace = base / "pi-peer-home__dev__git-worker-12345678" / "workspace"
    workspace.mkdir(parents=True)
    (workspace.parent / "source.json").write_text(
        json.dumps({"project": slug, "sourceCwd": str(repo)}), encoding="utf-8"
    )
    _stub_pidash(monkeypatch, [_agent(str(workspace), agent_id="source-match")])

    assert [a["id"] for a in sp.collect_running_agents(repo, sessions_data=[])] == ["source-match"]
    assert sp.collect_running_agents(other_repo, sessions_data=[]) == []


def test_collect_running_agents_podman_sandbox_source_json_rejects_foreign_even_with_matching_slug(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Authoritative source.json belonging to another repo rejects the agent without container-slug fallback."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    other_repo = tmp_path / "rootcoz"
    other_repo.mkdir()
    slug = sp.coms_cwd_slugs(repo.resolve())[0]
    other_slug = sp.coms_cwd_slugs(other_repo.resolve())[0]
    base = tmp_path / "sandboxes"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(base))

    named_workspace = base / f"pi-peer-{slug}-worker-12345678" / "workspace"
    named_workspace.mkdir(parents=True)
    (named_workspace.parent / "source.json").write_text(
        json.dumps({"project": other_slug, "sourceCwd": str(other_repo)}), encoding="utf-8"
    )
    _stub_pidash(monkeypatch, [_agent(str(named_workspace), agent_id="source-mismatch")])

    assert sp.collect_running_agents(repo, sessions_data=[]) == []


def test_collect_running_agents_podman_sandbox_matches_via_subagent_sessions_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Without source.json, subagentSessions metadata attributes a truncated-name sandbox to its repo."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    other_repo = tmp_path / "rootcoz"
    other_repo.mkdir()
    slug = sp.coms_cwd_slugs(repo.resolve())[0]
    base = tmp_path / "sandboxes"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(base))
    workspace = base / "pi-peer-home__dev__git-worker-12345678" / "workspace"
    workspace.mkdir(parents=True)

    _stub_pidash(
        monkeypatch,
        [
            _agent(str(workspace), agent_id="by-root", session_id="sess-root"),
            _agent(str(workspace), agent_id="by-slug", session_id="sess-slug"),
            _agent(str(workspace), agent_id="foreign-sub", session_id="sess-foreign-sub"),
        ],
        subagent_sessions=[
            {"sessionId": "sub-root", "parentSessionId": "sess-root", "cwd": str(workspace), "projectRoot": str(repo)},
            {"sessionId": "sub-slug", "parentSessionId": "sess-slug", "cwd": str(workspace), "projectSlug": slug},
            {
                "sessionId": "sub-foreign",
                "parentSessionId": "sess-foreign-sub",
                "cwd": str(workspace),
                "projectRoot": str(other_repo),
            },
        ],
    )

    assert sorted(a["id"] for a in sp.collect_running_agents(repo, sessions_data=[])) == ["by-root", "by-slug"]


def test_collect_running_agents_podman_sandbox_matches_via_pidash_sessions_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Without source.json or subagentSessions, /api/sessions metadata attributes a truncated-name sandbox."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    other_repo = tmp_path / "rootcoz"
    other_repo.mkdir()
    slug = sp.coms_cwd_slugs(repo.resolve())[0]
    other_slug = sp.coms_cwd_slugs(other_repo.resolve())[0]
    base = tmp_path / "sandboxes"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(base))
    workspace = base / "pi-peer-home__dev__git-worker-12345678" / "workspace"
    workspace.mkdir(parents=True)

    _stub_pidash(
        monkeypatch,
        [
            _agent(str(workspace), agent_id="by-coms", session_id="sess-coms"),
            _agent(str(workspace), agent_id="by-project-root", session_id="sess-project-root"),
            _agent(str(workspace), agent_id="foreign-session", session_id="sess-foreign"),
        ],
    )
    sessions = [
        {"sessionId": "sess-coms", "cwd": str(workspace), "active": True, "comsProject": slug},
        {"sessionId": "sess-project-root", "cwd": str(workspace), "active": True, "projectRoot": str(repo)},
        {"sessionId": "sess-foreign", "cwd": str(workspace), "active": True, "comsProject": other_slug},
    ]

    assert sorted(a["id"] for a in sp.collect_running_agents(repo, sessions_data=sessions)) == [
        "by-coms",
        "by-project-root",
    ]


def test_run_refresh_passes_repo_path_to_collect_running_agents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """_run_refresh scopes agent collection to the refreshed repo and shares one worktrees payload."""
    repo_dir = tmp_path / "agents-repo"
    _init_git_repo(repo_dir)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "stage_members", lambda _path, _repo: [])
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kwargs: ([], ""))
    sentinel_worktrees = {"isGitRepo": True, "worktrees": []}
    monkeypatch.setattr(sp, "_fetch_pidash_worktrees", lambda _path: sentinel_worktrees)
    recorded: list[tuple[Any, Any]] = []

    def fake_collect(repo_path: Any = None, *, worktrees_data: Any = None) -> list[dict[str, Any]]:
        recorded.append((repo_path, worktrees_data))
        return []

    monkeypatch.setattr(sp, "collect_running_agents", fake_collect)

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/agents", "--out", str(out_dir), "--skip-qodo"])

    assert rc == 0
    assert recorded == [(repo_dir.resolve(), sentinel_worktrees)]


def test_empty_sections_render_collapsible_zero_state_cards(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Empty running-agents, coms-peers, open-issues, and merged sections stay visible with — 0 empty notes."""
    payload = _make_payload("acme/empty-sections", [])
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-empty-sections", payload)

    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    expected_sections = (
        ("running-agents", "Running agents — 0", "No running agents."),
        ("coms-peers", "COMS peers — 0", "No live COMS peers."),
        ("open-issues", "Open issues — 0", "No open issues."),
        ("merged", "Recently merged — 0", "No recently merged PRs."),
    )
    for data_key, summary_text, note_text in expected_sections:
        assert f'<details class="card legend-card" data-key="{data_key}">' in dom
        assert summary_text in dom
        assert f'<div class="note">{note_text}</div>' in dom


def test_verify_statuspage_rejects_missing_empty_section(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """verify_statuspage.py fails if an empty collapsible section is hidden/removed from the DOM."""
    out_dir = tmp_path / "out-missing-section"
    payload = _make_payload("acme/missing-section", [])
    rendered, verify_rc = _render_and_verify(monkeypatch, out_dir, payload)
    assert verify_rc == 0

    (out_dir / "index.html").write_text(
        rendered.replace('data-key="running-agents"', 'data-key="removed-agents"'), encoding="utf-8"
    )
    assert sp_verify.main(["--out", str(out_dir)]) == 1


def test_collect_running_agents_source_json_foreign_source_cwd_overrides_matching_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """source.json sourceCwd takes precedence over project name so foreign sandboxes cannot spoof a slug."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    other_repo = tmp_path / "rootcoz"
    other_repo.mkdir()
    repo_slug = sp.coms_cwd_slugs(repo.resolve())[0]
    base = tmp_path / "sandboxes"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(base))

    workspace = base / "pi-peer-home__dev__git-spoofed-12345678" / "workspace"
    workspace.mkdir(parents=True)
    (workspace.parent / "source.json").write_text(
        json.dumps({"project": repo_slug, "sourceCwd": str(other_repo)}), encoding="utf-8"
    )
    _stub_pidash(monkeypatch, [_agent(str(workspace), agent_id="spoofed")])

    assert sp.collect_running_agents(repo, sessions_data=[]) == []
    assert [a["id"] for a in sp.collect_running_agents(other_repo, sessions_data=[])] == ["spoofed"]


def test_collect_running_agents_ignores_sandbox_outside_configured_base(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A directory shaped like .pi/sandboxes/pi-peer-*/workspace outside the configured base is ignored."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo.resolve())[0]
    configured_base = tmp_path / "trusted-sandboxes"
    configured_base.mkdir()
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(configured_base))

    foreign_workspace = tmp_path / "untrusted" / ".pi" / "sandboxes" / f"pi-peer-{slug}-worker-12345678" / "workspace"
    foreign_workspace.mkdir(parents=True)
    _stub_pidash(monkeypatch, [_agent(str(foreign_workspace), agent_id="untrusted")])

    assert sp.collect_running_agents(repo, sessions_data=[]) == []


def test_read_sandbox_source_metadata_rejects_fifo_without_blocking(tmp_path: Path) -> None:
    """_read_sandbox_source_metadata uses O_NONBLOCK so a FIFO at source.json never stalls refreshes."""
    if not hasattr(os, "mkfifo"):
        pytest.skip("FIFO not supported on this platform")
    sandbox_dir = tmp_path / "pi-peer-fifo-12345678"
    sandbox_dir.mkdir()
    os.mkfifo(sandbox_dir / "source.json")

    assert sp._read_sandbox_source_metadata(sandbox_dir) is None


def test_collect_running_agents_logs_debug_filter_counts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Repo-scoped collect_running_agents logs matched and active counts at DEBUG level."""
    repo = tmp_path / "my-repo"
    repo.mkdir()
    other = tmp_path / "other-repo"
    other.mkdir()
    _stub_pidash(
        monkeypatch,
        [
            _agent(str(repo), agent_id="mine"),
            _agent(str(other), agent_id="foreign"),
            _agent(str(repo), agent_id="done", status="completed"),
        ],
    )

    with caplog.at_level(logging.DEBUG, logger="statuspage"):
        agents = sp.collect_running_agents(repo, sessions_data=[])

    assert [a["id"] for a in agents] == ["mine"]
    expected_msg = f"filtered running_agents repo={repo.resolve()} matched=1 active=2"
    assert any(expected_msg in rec.getMessage() for rec in caplog.records)


def test_disabled_sections_render_not_collected_notes_instead_of_zero(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Disabled/skipped coms, open-issues, and merged sections stay visible without falsely claiming — 0."""
    payload = _make_payload("acme/disabled-sections", [])
    payload["gates"]["coms_enabled"] = False
    payload["gates"]["open_issues_enabled"] = False
    payload["gates"]["merged_enabled"] = False
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-disabled-sections", payload)

    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert "COMS peers — disabled" in dom
    assert "COMS peer collection is disabled." in dom
    assert "Open issues — not collected" in dom
    assert "Open issue collection is disabled or skipped." in dom
    assert "Recently merged — not collected" in dom
    assert "Recently merged PR collection was skipped." in dom


# ── COMS peers interactive TUI filtering (#1687) ──────────────────────────


def test_collect_coms_peers_pidash_excludes_interactive_tui_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """PiDash /api/peers path omits interactive main Pi sessions (`supervised: False`)."""
    repo = tmp_path / "demo-tui-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]

    def fake_fetch(url_path: str, _timeout: float = 2.0) -> Any:
        if url_path.startswith("/api/peers?"):
            return {
                "project": slug,
                "peers": [
                    {
                        "name": "demo-tui-repo",
                        "project": slug,
                        "alive": True,
                        "supervised": False,
                        "busy": True,
                        "cwd": str(repo),
                        "model": "gemini-4-neon",
                    }
                ],
            }
        return []

    monkeypatch.setattr(sp, "_fetch_pidash_json", fake_fetch)
    assert sp.collect_coms_peers(repo) == []


def test_collect_coms_peers_pidash_keeps_native_supervised_peer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """PiDash /api/peers path retains native supervised peers without a container."""
    repo = tmp_path / "demo-native-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]

    def fake_fetch(url_path: str, _timeout: float = 2.0) -> Any:
        if url_path.startswith("/api/peers?"):
            return {
                "project": slug,
                "peers": [
                    {
                        "name": "native-worker",
                        "project": slug,
                        "alive": True,
                        "supervised": True,
                        "busy": False,
                        "cwd": str(repo),
                        "model": "claude-sonnet",
                    }
                ],
            }
        return []

    monkeypatch.setattr(sp, "_fetch_pidash_json", fake_fetch)
    peers = sp.collect_coms_peers(repo)
    assert [p["name"] for p in peers] == ["native-worker"]
    assert "container" not in peers[0]


def test_collect_coms_peers_pidash_keeps_podman_supervised_peer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """PiDash /api/peers path retains Podman supervised peers and preserves their container name."""
    repo = tmp_path / "demo-podman-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]

    def fake_fetch(url_path: str, _timeout: float = 2.0) -> Any:
        if url_path.startswith("/api/peers?"):
            return {
                "project": slug,
                "peers": [
                    {
                        "name": "podman-worker",
                        "project": slug,
                        "alive": True,
                        "supervised": True,
                        "busy": True,
                        "container": "pi-peer-demo-podman-worker-12345678",
                        "cwd": str(repo),
                        "model": "gemini-4-neon",
                    }
                ],
            }
        return []

    monkeypatch.setattr(sp, "_fetch_pidash_json", fake_fetch)
    peers = sp.collect_coms_peers(repo)
    assert [p["name"] for p in peers] == ["podman-worker"]
    assert peers[0]["container"] == "pi-peer-demo-podman-worker-12345678"


def test_collect_coms_peers_pidash_legacy_payload_falls_back_to_container(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Older PiDash /api/peers payloads omitting `supervised` fall back to non-empty `container`."""
    repo = tmp_path / "legacy-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]

    def fake_fetch(url_path: str, _timeout: float = 2.0) -> Any:
        if url_path.startswith("/api/peers?"):
            return {
                "project": slug,
                "peers": [
                    {"name": "main-tui", "project": slug, "alive": True, "busy": False, "cwd": str(repo)},
                    {
                        "name": "legacy-podman",
                        "project": slug,
                        "alive": True,
                        "busy": False,
                        "container": "pi-peer-legacy-podman",
                        "cwd": str(repo),
                    },
                ],
            }
        if url_path == "/api/sessions":
            return []
        return None

    monkeypatch.setattr(sp, "_fetch_pidash_json", fake_fetch)
    peers = sp.collect_coms_peers(repo)
    assert [p["name"] for p in peers] == ["legacy-podman"]


def test_collect_coms_peers_pidash_explicit_supervised_false_overrides_container(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Explicit `supervised: False` excludes a peer even if `container` is populated."""
    repo = tmp_path / "explicit-false-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]

    def fake_fetch(url_path: str, _timeout: float = 2.0) -> Any:
        if url_path.startswith("/api/peers?"):
            return {
                "project": slug,
                "peers": [
                    {
                        "name": "not-supervised",
                        "project": slug,
                        "alive": True,
                        "supervised": False,
                        "container": "pi-peer-stale",
                        "cwd": str(repo),
                    }
                ],
            }
        return []

    monkeypatch.setattr(sp, "_fetch_pidash_json", fake_fetch)
    assert sp.collect_coms_peers(repo) == []


def test_collect_coms_peers_disk_fallback_excludes_interactive_tui_sessions(tmp_path: Path) -> None:
    """Disk fallback omits live interactive TUI COMS agents with no supervision record or container."""
    repo = tmp_path / "disk-tui-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]
    coms_projects = tmp_path / "coms" / "projects"
    agents_dir = coms_projects / slug / "agents"
    agents_dir.mkdir(parents=True)
    (agents_dir / "tui.json").write_text(
        json.dumps({
            "coms_session_id": "s-tui",
            "name": "disk-tui-repo",
            "pid": os.getpid(),
            "cwd": str(repo),
            "origin": "auto",
            "busy": False,
        }),
        encoding="utf-8",
    )

    assert sp.collect_coms_peers(repo, coms_root=coms_projects) == []


def test_collect_coms_peers_disk_fallback_keeps_native_supervised_peer(tmp_path: Path) -> None:
    """Disk fallback includes a native supervised peer backed by a live supervision record."""
    repo = tmp_path / "disk-native-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]
    coms_dir = tmp_path / "coms"
    coms_projects = coms_dir / "projects"
    agents_dir = coms_projects / slug / "agents"
    peers_dir = coms_dir / "peers"
    agents_dir.mkdir(parents=True)
    peers_dir.mkdir(parents=True)

    (agents_dir / "tui.json").write_text(
        json.dumps({"name": "main-session", "pid": os.getpid(), "cwd": str(repo), "origin": "auto"}),
        encoding="utf-8",
    )
    (agents_dir / "native.json").write_text(
        json.dumps({"name": "native-worker", "pid": os.getpid(), "cwd": str(repo), "busy": False}),
        encoding="utf-8",
    )
    (peers_dir / f"native-worker@{slug}.json").write_text(
        json.dumps({"cname": "native-worker", "project": slug, "pid": 999990, "childPid": os.getpid()}),
        encoding="utf-8",
    )

    peers = sp.collect_coms_peers(repo, coms_root=coms_projects)
    assert [p["name"] for p in peers] == ["native-worker"]


def test_collect_coms_peers_disk_fallback_keeps_podman_supervised_peer(tmp_path: Path) -> None:
    """Disk fallback includes a live Podman supervised peer identified by its container."""
    repo = tmp_path / "disk-podman-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]
    coms_projects = tmp_path / "coms" / "projects"
    agents_dir = coms_projects / slug / "agents"
    agents_dir.mkdir(parents=True)

    (agents_dir / "podman.json").write_text(
        json.dumps({
            "name": "podman-worker",
            "pid": 1,
            "host_pid": os.getpid(),
            "container": "pi-peer-disk-podman-worker-abcdef12",
            "cwd": str(repo),
            "busy": True,
        }),
        encoding="utf-8",
    )

    peers = sp.collect_coms_peers(repo, coms_root=coms_projects)
    assert [p["name"] for p in peers] == ["podman-worker"]
    assert peers[0]["container"] == "pi-peer-disk-podman-worker-abcdef12"


def test_collect_coms_peers_disk_fallback_keeps_explicit_supervised_flag(tmp_path: Path) -> None:
    """Disk fallback includes an agent that explicitly sets `supervised: True`."""
    repo = tmp_path / "disk-explicit-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]
    coms_projects = tmp_path / "coms" / "projects"
    agents_dir = coms_projects / slug / "agents"
    agents_dir.mkdir(parents=True)

    (agents_dir / "explicit.json").write_text(
        json.dumps({"name": "explicit-worker", "pid": os.getpid(), "supervised": True, "cwd": str(repo)}),
        encoding="utf-8",
    )

    peers = sp.collect_coms_peers(repo, coms_root=coms_projects)
    assert [p["name"] for p in peers] == ["explicit-worker"]


def test_collect_coms_peers_disk_fallback_ignores_retired_supervision_record(tmp_path: Path) -> None:
    """Disk fallback ignores a retired supervision record whose name matches an interactive TUI session."""
    repo = tmp_path / "disk-retired-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]
    coms_dir = tmp_path / "coms"
    coms_projects = coms_dir / "projects"
    agents_dir = coms_projects / slug / "agents"
    peers_dir = coms_dir / "peers"
    agents_dir.mkdir(parents=True)
    peers_dir.mkdir(parents=True)

    (agents_dir / "retired-name.json").write_text(
        json.dumps({"name": "retired-name", "pid": os.getpid(), "cwd": str(repo), "origin": "auto"}),
        encoding="utf-8",
    )
    (peers_dir / f"retired-name@{slug}.json").write_text(
        json.dumps({
            "cname": "retired-name",
            "project": slug,
            "pid": os.getpid(),
            "childPid": os.getpid(),
            "stoppedAt": "2026-01-01T00:00:00Z",
        }),
        encoding="utf-8",
    )

    assert sp.collect_coms_peers(repo, coms_root=coms_projects) == []


def test_collect_coms_peers_disk_fallback_excludes_interactive_sharing_name_with_live_supervisor(
    tmp_path: Path,
) -> None:
    """Disk fallback excludes an interactive agent sharing a name with a live supervisor unless PID/session matches."""
    repo = tmp_path / "disk-shared-name-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]
    coms_dir = tmp_path / "coms"
    coms_projects = coms_dir / "projects"
    agents_dir = coms_projects / slug / "agents"
    peers_dir = coms_dir / "peers"
    agents_dir.mkdir(parents=True)
    peers_dir.mkdir(parents=True)

    (agents_dir / "interactive.json").write_text(
        json.dumps({
            "name": "shared-name",
            "pid": os.getpid(),
            "pi_session_id": "tui-sess",
            "cwd": str(repo),
            "origin": "auto",
        }),
        encoding="utf-8",
    )
    (peers_dir / f"shared-name@{slug}.json").write_text(
        json.dumps({
            "cname": "shared-name",
            "project": slug,
            "pid": os.getppid(),
            "childPid": 999997,
            "piSessionId": "supervised-sess",
        }),
        encoding="utf-8",
    )

    assert sp.collect_coms_peers(repo, coms_root=coms_projects) == []


# ── Resilient gh_json(), Last-Known-Good Preservation & Stale UI (#1699) ──


def test_gh_json_result_retries_transient_rate_limit(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Transient GitHub secondary rate-limit errors retry with bounded backoff until succeeding."""
    calls: list[list[str]] = []
    sleeps: list[float] = []

    def fake_run(cmd: list[str], **_kw: Any) -> tuple[int, str, str]:
        calls.append(cmd)
        if len(calls) < 3:
            return 1, "", "HTTP 403: You have exceeded a secondary rate limit. Please wait."
        return 0, json.dumps({"ok": True}), ""

    monkeypatch.setattr(sp, "run", fake_run)
    monkeypatch.setattr(sp.time, "sleep", sleeps.append)

    with caplog.at_level(logging.WARNING, logger="statuspage"):
        data, reason = sp._gh_json_result(["pr", "list", "--repo", "acme/demo"])

    assert data == {"ok": True}
    assert reason == ""
    assert len(calls) == 3
    assert len(sleeps) == 2
    assert all(0.0 < delay <= sp._GH_BACKOFF_CAP_S * 1.5 for delay in sleeps)
    assert any("transient error" in rec.message for rec in caplog.records)


def test_gh_json_result_uses_bounded_per_attempt_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    """_gh_json_result passes a bounded per-attempt timeout so retries never stall 3x120s."""
    seen_timeouts: list[int] = []

    def fake_run(_cmd: list[str], timeout: int = 120, **_kw: Any) -> tuple[int, str, str]:
        seen_timeouts.append(timeout)
        return 0, json.dumps({"ok": True}), ""

    monkeypatch.setattr(sp, "run", fake_run)

    data, reason = sp._gh_json_result(["pr", "list"])

    assert data == {"ok": True}
    assert reason == ""
    assert seen_timeouts == [sp._GH_CALL_TIMEOUT_S]
    assert sp._GH_CALL_TIMEOUT_S * (sp._GH_MAX_RETRIES + 1) < 120


def test_gh_json_result_exhausts_retries_on_persistent_timeout(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Persistent timeouts exhaust max_retries and return a concise failure reason."""
    calls = 0
    sleeps: list[float] = []

    def fake_run(_cmd: list[str], **_kw: Any) -> tuple[int, str, str]:
        nonlocal calls
        calls += 1
        return 1, "", "TimeoutExpired: Command ['gh', 'pr', 'view'] timed out after 25 seconds"

    monkeypatch.setattr(sp, "run", fake_run)
    monkeypatch.setattr(sp.time, "sleep", sleeps.append)

    with caplog.at_level(logging.WARNING, logger="statuspage"):
        data, reason = sp._gh_json_result(["pr", "view", "42"], max_retries=2)

    assert data is None
    assert "TimeoutExpired" in reason
    assert calls == 3
    assert len(sleeps) == 2
    assert any("gh_json failed" in rec.message for rec in caplog.records)


@pytest.mark.parametrize(
    ("code", "stdout", "stderr", "expected_snippet"),
    [
        (1, "", "HTTP 404: Not Found", "HTTP 404"),
        (1, "", "HTTP 401: Bad credentials", "HTTP 401"),
        (1, "", "HTTP 403: Resource not accessible by integration", "Resource not accessible"),
        (1, "", "Could not resolve to a PullRequest with the number of 502", "number of 502"),
        (0, "{not valid json", "", "invalid JSON"),
    ],
)
def test_gh_json_result_fails_fast_on_permanent_errors(
    monkeypatch: pytest.MonkeyPatch,
    code: int,
    stdout: str,
    stderr: str,
    expected_snippet: str,
) -> None:
    """Permanent 404/auth/forbidden/bad-JSON failures (even with numeric PR IDs like 502) do not retry."""
    calls = 0
    sleeps: list[float] = []

    def fake_run(_cmd: list[str], **_kw: Any) -> tuple[int, str, str]:
        nonlocal calls
        calls += 1
        return code, stdout, stderr

    monkeypatch.setattr(sp, "run", fake_run)
    monkeypatch.setattr(sp.time, "sleep", sleeps.append)

    data, reason = sp._gh_json_result(["pr", "view", "502"], max_retries=2)

    assert data is None
    assert expected_snippet in reason
    assert calls == 1
    assert sleeps == []


def test_gh_json_result_enforces_bounded_concurrency_semaphore(monkeypatch: pytest.MonkeyPatch) -> None:
    """Concurrent _gh_json_result calls never exceed the configured _GH_SEMAPHORE limit."""
    lock = threading.Lock()
    active = 0
    max_active = 0

    def fake_run(_cmd: list[str], **_kw: Any) -> tuple[int, str, str]:
        nonlocal active, max_active
        with lock:
            active += 1
            max_active = max(max_active, active)
        time.sleep(0.03)
        with lock:
            active -= 1
        return 0, json.dumps({"ok": True}), ""

    monkeypatch.setattr(sp, "_GH_SEMAPHORE", threading.Semaphore(2))
    monkeypatch.setattr(sp, "run", fake_run)

    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda i: sp._gh_json_result(["pr", "view", str(i)]), range(6)))

    assert all(data == {"ok": True} and err == "" for data, err in results)
    assert max_active <= 2


def test_pr_report_preserves_last_known_good_card_on_gh_view_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    """When gh pr view fails and a prior good card exists, preserve its details with stale metadata."""
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: (None, "HTTP 502: Bad Gateway"))
    prior = _make_pr_stub(
        101,
        title="Existing healthy PR",
        peer="old-peer",
        peer_busy=True,
    )

    card = sp.pr_report("acme/demo", 101, {}, "/tmp/repo", skip_qodo=True, previous_card=prior)

    assert "error" not in card
    assert card["number"] == 101
    assert card["title"] == "Existing healthy PR"
    assert card["stale"] is True
    assert card["stale_reason"] == "HTTP 502: Bad Gateway"
    assert "peer" not in card


def test_pr_report_demotes_ready_for_user_on_preserved_stale_card(monkeypatch: pytest.MonkeyPatch) -> None:
    """A preserved stale PR card is demoted from ready_for_user so unverified PRs never show as ready."""
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: (None, "HTTP 502: Bad Gateway"))
    prior = _make_pr_stub(101, ready_for_user=True, merge_ready=True, number_badge="yes")

    card = sp.pr_report("acme/demo", 101, {}, "/tmp/repo", skip_qodo=True, previous_card=prior)

    assert card["ready_for_user"] is False
    assert card["merge_ready"] is False
    assert card["number_badge"] == "warn"


def test_pr_report_emits_error_card_with_reason_when_no_prior_snapshot(monkeypatch: pytest.MonkeyPatch) -> None:
    """When gh pr view fails with no prior snapshot, emit an error card including the concise reason."""
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: (None, "HTTP 503: Service Unavailable"))

    card = sp.pr_report("acme/demo", 202, {}, "/tmp/repo", skip_qodo=True, previous_card=None)

    assert card["number"] == 202
    assert card["error"] == "could not read PR (HTTP 503: Service Unavailable)"
    assert card["stale"] is True
    assert card["stale_reason"] == "HTTP 503: Service Unavailable"
    assert card["ai_reviewer"] == {"active": False}


def _run_degraded_list_refresh(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, dict[str, Any]]:
    """Run statuspage.main against a seeded prior snapshot while all gh calls fail with rate limit."""
    repo_dir = tmp_path / "degraded-repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    prior_pr = _make_pr_stub(
        101,
        title="Healthy open PR",
        branch="feat/pr-101",
        head=head,
        head_short=head[:8],
        author="alice",
        ai_reviewer={"active": False, "provider": "off", "providers": [], "approved": False, "verdict": ""},
        e2e_visible=False,
        e2e_badge={"kind": "mute", "text": ""},
        ready_for_user=True,
        merge_ready=True,
        number_badge="yes",
    )
    prior_payload = _make_payload("acme/degraded", [prior_pr], ai_reviewer="off")
    prior_payload["merged"] = [
        {
            "number": 99,
            "title": "Previously merged PR",
            "url": "https://github.com/acme/degraded/pull/99",
            "mergedAt": "2026-01-01T00:00:00Z",
            "mergeCommit": None,
        }
    ]
    (out_dir / "status.json").write_text(json.dumps(prior_payload, indent=2) + "\n", encoding="utf-8")

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "_recently_merged_result", lambda *_a, **_kw: (None, "GraphQL: API rate limit exceeded"))
    monkeypatch.setattr(
        sp,
        "stage_members",
        lambda _p, _r: [
            {
                "worktree": str(repo_dir / ".worktrees" / "pr-101"),
                "branch": "feat/pr-101",
                "local_sha": head,
                "remote_sha": head,
                "pr": 101,
                "pr_state": "OPEN",
                "pr_head": head,
                "reason": "active",
                "dirty": False,
                "changed_files": 0,
            }
        ],
    )
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: (None, "GraphQL: API rate limit exceeded"))

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/degraded", "--out", str(out_dir), "--skip-qodo"])
    assert rc == 0
    return out_dir, json.loads((out_dir / "status.json").read_text(encoding="utf-8"))


def test_run_refresh_preserves_prior_open_prs_when_list_fails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """When gh pr list fails, prior open PR cards are preserved as stale and demoted from ready."""
    out_dir, data = _run_degraded_list_refresh(tmp_path, monkeypatch)

    assert [p["number"] for p in data["prs"]] == [101]
    assert data["prs"][0]["title"] == "Healthy open PR"
    assert data["prs"][0]["stale"] is True
    assert data["prs"][0]["ready_for_user"] is False
    assert data["summary"]["ready_for_user"] == 0
    monkeypatch.setattr(sp_verify, "_authored_open_prs", lambda _repo, _path: {101})
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/degraded"]) == 0


def test_run_refresh_preserves_prior_merged_when_recently_merged_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When recently_merged fails, prior merged entries from status.json are preserved."""
    _out_dir, data = _run_degraded_list_refresh(tmp_path, monkeypatch)

    assert [m["number"] for m in data["merged"]] == [99]


def test_run_refresh_sets_forge_warning_when_list_fails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """When gh pr list fails, status.json sets stale=True and a concise forge_warning."""
    _out_dir, data = _run_degraded_list_refresh(tmp_path, monkeypatch)

    assert data["stale"] is True
    assert "API rate limit exceeded" in data["forge_warning"]


def test_run_refresh_suppresses_bogus_cleanup_when_list_fails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """When gh pr list fails, open worktrees are not flagged as 'no longer open — worktree due for cleanup'."""
    _out_dir, data = _run_degraded_list_refresh(tmp_path, monkeypatch)

    assert data["no_pr"] == []


def test_run_refresh_excludes_other_author_worktree_pr_when_list_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When gh pr list fails, a newly discovered worktree PR by another author is still excluded from prs[]."""
    repo_dir = tmp_path / "degraded-other-author"
    head = _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    prior_payload = _make_payload(
        "acme/degraded-other",
        [_make_pr_stub(101, branch="feat/pr-101", author="alice")],
        ai_reviewer="off",
    )
    (out_dir / "status.json").write_text(json.dumps(prior_payload, indent=2) + "\n", encoding="utf-8")

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(
        sp,
        "stage_members",
        lambda _p, _r: [
            {
                "worktree": str(repo_dir / ".worktrees" / "pr-202"),
                "branch": "feat/teammate-202",
                "local_sha": head,
                "remote_sha": head,
                "pr": 202,
                "pr_state": "OPEN",
                "pr_head": head,
                "reason": "active",
                "dirty": False,
                "changed_files": 0,
            }
        ],
    )

    def fake_gh_result(args: list[str], **_kw: Any) -> tuple[Any | None, str]:
        if args[:2] == ["pr", "list"]:
            return None, "GraphQL: API rate limit exceeded"
        if args[:3] == ["pr", "view", "202"]:
            return {
                "number": 202,
                "title": "Teammate PR",
                "url": "https://github.com/acme/degraded-other/pull/202",
                "headRefName": "feat/teammate-202",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "updatedAt": "2026-06-01T12:00:00Z",
                "body": "",
                "state": "OPEN",
                "mergedAt": None,
                "author": {"login": "bob"},
                "mergeCommit": None,
            }, ""
        if args[:2] == ["pr", "checks"]:
            return [{"name": "ci", "state": "SUCCESS", "bucket": "pass", "link": ""}], ""
        if args[:1] == ["api"]:
            return {"check_runs": []}, ""
        return None, "GraphQL: API rate limit exceeded"

    monkeypatch.setattr(sp, "_gh_json_result", fake_gh_result)

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/degraded-other", "--out", str(out_dir), "--skip-qodo"])
    assert rc == 0

    data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert [p["number"] for p in data["prs"]] == [101]


def test_current_gh_login_prefers_live_api_user_over_fallback_reports(monkeypatch: pytest.MonkeyPatch) -> None:
    """Live `gh api user` overrides stale fallback_reports authors after an account switch."""
    monkeypatch.setattr(
        sp,
        "_gh_json_result",
        lambda args, **_kw: ({"login": "carol"}, "") if args == ["api", "user"] else (None, "err"),
    )

    assert sp._current_gh_login([], fallback_reports=[{"author": "alice"}]) == "carol"


def test_run_refresh_keeps_unreadable_worktree_pr_visible_without_cleanup_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unreadable worktree PR with no prior card stays visible in no_pr without a bogus cleanup warning."""
    repo_dir = tmp_path / "unreadable-wt-repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(
        sp,
        "stage_members",
        lambda _p, _r: [
            {
                "worktree": str(repo_dir / ".worktrees" / "pr-305"),
                "branch": "feat/pr-305",
                "local_sha": head,
                "remote_sha": head,
                "pr": 305,
                "pr_state": "OPEN",
                "pr_head": head,
                "reason": "active",
                "dirty": False,
                "changed_files": 0,
            }
        ],
    )

    def fake_gh_result(args: list[str], **_kw: Any) -> tuple[Any | None, str]:
        if args[:2] == ["pr", "list"]:
            return [], ""
        return None, "HTTP 503: Service Unavailable"

    monkeypatch.setattr(sp, "_gh_json_result", fake_gh_result)

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/unreadable-wt", "--out", str(out_dir), "--skip-qodo"])
    assert rc == 0

    data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert len(data["no_pr"]) == 1
    assert data["no_pr"][0]["branch"] == "feat/pr-305"
    assert "unreadable" in data["no_pr"][0]["reason"]
    assert "due for cleanup" not in data["no_pr"][0]["reason"]


def test_run_refresh_empty_pr_list_on_success_is_not_stale(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A successful empty gh pr list genuinely clears prior PRs without marking the page stale."""
    repo_dir = tmp_path / "clean-empty-repo"
    _init_git_repo(repo_dir, with_stage=False)
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    prior_payload = _make_payload("acme/clean-empty", [_make_pr_stub(101)], ai_reviewer="off")
    (out_dir / "status.json").write_text(json.dumps(prior_payload, indent=2) + "\n", encoding="utf-8")

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setattr(sp, "stage_members", lambda _p, _r: [])
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: ([], ""))

    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/clean-empty", "--out", str(out_dir), "--skip-qodo"])
    assert rc == 0

    data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    assert data["prs"] == []
    assert not data.get("stale")
    assert not data.get("forge_warning")


def test_stale_forge_banner_and_card_pills_render_and_pass_verify_statuspage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Forge warning banner and stale PR pills render cleanly in SSR HTML and satisfy verify_statuspage.py."""
    preserved_pr = _make_pr_stub(
        301,
        title="Preserved stale PR",
        ai_reviewer={"active": False, "provider": "off", "providers": [], "approved": False, "verdict": ""},
        e2e_visible=False,
        e2e_badge={"kind": "mute", "text": ""},
        ready_for_user=False,
        stale=True,
        stale_reason="HTTP 403: secondary rate limit",
    )
    error_pr = {
        "number": 302,
        "error": "could not read PR (HTTP 503: Service Unavailable)",
        "stale": True,
        "stale_reason": "HTTP 503: Service Unavailable",
        "ai_reviewer": {"active": False},
        "unpushed": False,
        "worktree_reason": "",
    }
    payload = _make_payload("acme/stale-ui", [preserved_pr, error_pr], ai_reviewer="off")
    payload["stale"] = True
    payload["forge_warning"] = "open PR list failed: HTTP 403: secondary rate limit"

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-stale-ui", payload)
    assert verify_rc == 0

    dom = rendered.split("<script>", 1)[0]
    assert 'class="card forge-warning-banner"' in dom
    assert "GitHub lookup degraded" in dom
    assert "HTTP 403: secondary rate limit" in dom
    assert 'title="Showing last known PR state — HTTP 403: secondary rate limit">stale</span>' in dom
    assert "could not read PR (HTTP 503: Service Unavailable)" in dom
    assert 'title="GitHub lookup failed: HTTP 503: Service Unavailable">stale</span>' in dom
