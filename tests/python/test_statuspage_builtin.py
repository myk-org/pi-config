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


def test_generic_repo_human_review_states_block_ready() -> None:
    for review_decision, threads_open in (("REVIEW_REQUIRED", 0), ("CHANGES_REQUESTED", 0), ("APPROVED", 2)):
        ready = sp.ready_for_user(
            ai_reviewer_active=False,
            e2e_blocking=False,
            threads_open=threads_open,
            watched_failed=[],
            watched_pending=[],
            mergeable="MERGEABLE",
            draft=False,
            review_decision=review_decision,
        )
        assert ready is False
    assert sp.number_badge(False, "yes", [], e2e_blocking=False, review_decision="CHANGES_REQUESTED") == "no"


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

    report_stale_8 = {**report_stale, "number": 8}
    stage_data = sp.collect_stage(str(repo_dir), tmp_path / "out", [report_ready, report_stale_8], stage_branch="stage")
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
        "prs": [report_ready, report_stale_8],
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
    assert sp.detect_ai_reviewers(str(plain), [], "auto") == []
    assert sp.detect_ai_reviewers(str(plain), [{"name": "CodeRabbit", "bucket": "pass"}], "auto") == ["coderabbit"]
    assert sp.detect_ai_reviewers(str(plain), [{"name": "Qodo Merge", "bucket": "pass"}], "auto") == ["qodo"]
    assert sp.detect_ai_reviewers(str(plain), [], "off") == []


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
        assert body["version"] == json.loads((REPO_ROOT / "package.json").read_text())["version"]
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


def test_blocked_webhook_pr_reports_reasons_and_renders_not_ready(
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
    assert report["watched_failed"] == ["can-be-merged"]
    assert report["watched_pending"] == ["verified"]
    assert report["ready_for_user"] is False
    assert report["number_badge"] == "no"

    payload = _make_payload("acme/webhook-repo", [report], ai_reviewer="coderabbit")
    digest = sp.summary_lines(payload)
    assert "approved=1" in digest.splitlines()[0]
    assert "merge state: BLOCKED" in digest
    assert "failed check(s): can-be-merged" in digest
    assert "unfinished check(s): verified" in digest

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-blocked", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    rest_at = dom.find('data-key="group-rest"')
    assert rest_at > 0
    assert 'data-key="pr-875"' not in dom[:rest_at]
    assert 'data-key="pr-875"' in dom[rest_at:]
    assert "merge: blocked" in dom
    assert "CI: 1 failing (can-be-merged)" in dom


def test_clean_webhook_pr_is_ready_and_renders_in_ready_section(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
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


def test_verify_statuspage_catches_prs_falsely_marked_ready(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bad_prs = (
        _make_pr_stub(901, merge_state_status="BLOCKED", ready_for_user=True, merge_ready=True, number_badge="yes"),
        _make_pr_stub(903, merge_state_status="BEHIND", ready_for_user=True, merge_ready=True, number_badge="yes"),
        _make_pr_stub(904, merge_state_status="CUSTOM_HOLD", ready_for_user=True, merge_ready=True, number_badge="yes"),
        _make_pr_stub(
            902,
            merge_state_status="CLEAN",
            human_gated=[{"name": "can-be-merged", "state": "FAILURE", "bucket": "fail", "link": ""}],
            ready_for_user=True,
            merge_ready=False,
            number_badge="yes",
        ),
    )
    for bad_pr in bad_prs:
        payload = _make_payload("acme/demo", [bad_pr], strict_behind_blocks=bad_pr["number"] == 903)
        rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / f"out-verify-{bad_pr['number']}", payload)
        assert verify_rc == 1
        if bad_pr["number"] == 903:
            assert "merge: behind" in rendered.split("<script>", 1)[0]
        if bad_pr["number"] == 904:
            assert "merge: custom_hold" in rendered.split("<script>", 1)[0]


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
    repo_dir = tmp_path / "example-dual-repo"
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
                "url": "https://github.com/acme/example-dual-repo/pull/875",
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
    return sp.pr_report("acme/example-dual-repo", 875, {}, str(repo_dir), cfg=cfg), head


def test_dual_reviewer_pr_ready_requires_both_providers_approved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for case, (qodo_approved, cr_bucket, expect_ready) in enumerate((
        (True, "fail", False),
        (False, "pass", False),
        (True, "pass", True),
    )):
        report, _ = _build_dual_report(
            tmp_path / f"case-{case}", monkeypatch, qodo_approved=qodo_approved, cr_bucket=cr_bucket
        )
        assert report["ai_reviewer"]["providers"] == ["qodo", "coderabbit"]
        assert report["ai_reviewer"]["qodo"]["approved"] is qodo_approved
        assert report["ai_reviewer"]["coderabbit"]["approved"] is (cr_bucket == "pass")
        assert report["ready_for_user"] is expect_ready


def test_dual_reviewer_pr_renders_both_provider_pills(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report, head = _build_dual_report(tmp_path, monkeypatch, qodo_approved=True, cr_bucket="pass")
    payload = _make_payload("acme/example-dual-repo", [report], ai_reviewer="both", e2e_blocking=False)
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


def test_dirty_worktrees_render_inline_pills_without_redundant_health_card(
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
    payload["no_pr"] = [
        {
            "branch": "fix/issue-1567b",
            "detached": False,
            "worktree": "/repo/.worktrees/wt-1567b",
            "reason": "no PR yet",
            "head_short": "deadbeef",
        }
    ]
    payload["worktree_health"] = {
        "available": True,
        "dirty_count": 2,
        "ghost_dir_count": 0,
        "dirty_worktrees": [
            {"name": "wt-1567", "path": "/repo/.worktrees/wt-1567", "branch": "fix/issue-1567", "changed_files": 4},
            {"name": "wt-1567b", "path": "/repo/.worktrees/wt-1567b", "branch": "fix/issue-1567b", "changed_files": 45},
        ],
    }

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-inline-pills", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert "Worktrees with no PR yet" in dom
    assert '<span class="pill warn" title="4 uncommitted files in worktree">dirty: 4 files</span>' in dom
    assert '<span class="pill warn" title="45 uncommitted files in worktree">dirty: 45 files</span>' in dom
    assert "Worktree health" not in dom


def test_ghost_dirs_and_unlisted_dirty_checkouts_still_render_health_card(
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
        "ghost_dir_count": 2,
        "dirty_worktrees": [
            {"name": "wt-1567", "path": "/repo/.worktrees/wt-1567", "branch": "fix/issue-1567", "changed_files": 5},
            {"name": "no-stage-repo", "path": "/repo", "branch": "main", "changed_files": 2},
        ],
    }

    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-health-card", payload)
    assert verify_rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert '<h3 style="margin:0 0 8px">Worktree health</h3>' in dom
    health_card = dom.split('<h3 style="margin:0 0 8px">Worktree health</h3>', 1)[1].split("</div></div>", 1)[0]
    assert "2 ghost dirs" in health_card
    assert "2 orphaned ghost dirs" in health_card
    assert "1 dirty wt" in health_card
    assert "no-stage-repo" in health_card
    assert "2 uncommitted files" in health_card
    assert "wt-1567" not in health_card
    assert '<span class="pill warn" title="5 uncommitted files in worktree">dirty: 5 files</span>' in dom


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


def _add_native_worktree(repo_dir: Path, branch: str, name: str) -> tuple[Path, str]:
    """Add a .worktrees/ checkout at the current main HEAD and return it with its HEAD sha."""
    wt_dir = repo_dir / ".worktrees" / name
    subprocess.run(
        ["git", "-C", str(repo_dir), "worktree", "add", "-b", branch, str(wt_dir), "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    )
    return wt_dir, _git_run(wt_dir, "rev-parse", "HEAD")


def _commit_in_worktree(wt_dir: Path, filename: str, content: str, message: str) -> str:
    """Commit a file in a linked worktree and return its new HEAD sha."""
    (wt_dir / filename).write_text(content, encoding="utf-8")
    _git_run(wt_dir, "add", filename)
    _git_run(wt_dir, "commit", "-m", message)
    return _git_run(wt_dir, "rev-parse", "HEAD")


def _native_member_for_branch(
    repo_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    branch: str,
    pr_summaries: list[dict[str, Any]],
) -> dict[str, Any]:
    """Run native worktree classification with a deterministic ``gh pr list`` payload."""
    monkeypatch.setattr(
        sp,
        "gh_json",
        lambda args: pr_summaries if args[:2] == ["pr", "list"] else None,
    )
    matched = [m for m in sp._native_stage_members(str(repo_dir), "acme/demo") if m.get("branch") == branch]
    assert len(matched) == 1
    return matched[0]


def _pr_summary(number: int, branch: str, head: str, *, state: str = "OPEN", merged_at: str = "") -> dict[str, Any]:
    return {
        "number": number,
        "headRefName": branch,
        "state": state,
        "headRefOid": head,
        "mergedAt": merged_at,
    }


def test_native_stage_members_uses_pr_head_when_origin_ref_is_stale(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Issue #2080: a stale origin/<branch> must not hide a worktree already pushed to its PR head."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    _wt_dir, wt_sha = _add_native_worktree(repo_dir, "feat/stale-origin", "wt-stale-origin")
    assert wt_sha == head
    stale_sha = _git_run(repo_dir, "commit-tree", f"{head}^{{tree}}", "-p", head, "-m", "stale remote-tracking ref")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/feat/stale-origin", stale_sha)

    member = _native_member_for_branch(
        repo_dir, monkeypatch, "feat/stale-origin", [_pr_summary(2077, "feat/stale-origin", head)]
    )

    assert member["pr"] == 2077
    assert member["pr_head"] == head
    assert member["remote_sha"] == head
    assert member["unpushed"] is False
    assert member["reason"] == "active"


def test_native_stage_members_uses_pr_head_when_origin_ref_is_absent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Issue #2080: peer clones often lack origin/<branch>; the PR head still proves the branch exists."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    _wt_dir, wt_sha = _add_native_worktree(repo_dir, "feat/no-origin-ref", "wt-no-origin-ref")
    assert wt_sha == head

    member = _native_member_for_branch(
        repo_dir, monkeypatch, "feat/no-origin-ref", [_pr_summary(2080, "feat/no-origin-ref", head)]
    )

    assert member["remote_sha"] == head
    assert member["unpushed"] is False
    assert member["reason"] == "active"


def test_native_stage_members_stale_worktree_is_not_unpushed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A worktree behind the PR head (wt_sha is an ancestor of pr_head) must not block ready."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    _wt_dir, wt_sha = _add_native_worktree(repo_dir, "feat/stale-worktree", "wt-stale-worktree")
    assert wt_sha == head
    pr_head = _git_run(repo_dir, "commit-tree", f"{head}^{{tree}}", "-p", head, "-m", "PR head is ahead")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/feat/stale-worktree", head)

    member = _native_member_for_branch(
        repo_dir, monkeypatch, "feat/stale-worktree", [_pr_summary(2078, "feat/stale-worktree", pr_head)]
    )

    assert member["local_sha"] == wt_sha
    assert member["remote_sha"] == pr_head
    assert member["unpushed"] is False
    assert member["stale"] is True
    assert member["reason"] == "active"


def test_native_stage_members_marks_worktree_unpushed_when_local_is_ahead(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A local commit on top of the PR head is genuinely unpushed."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    wt_dir, _wt_sha = _add_native_worktree(repo_dir, "feat/local-ahead", "wt-local-ahead")
    local_sha = _commit_in_worktree(wt_dir, "local.txt", "local only\n", "local commit not pushed")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/feat/local-ahead", head)

    member = _native_member_for_branch(
        repo_dir, monkeypatch, "feat/local-ahead", [_pr_summary(2081, "feat/local-ahead", head)]
    )

    assert member["local_sha"] == local_sha
    assert member["remote_sha"] == head
    assert member["unpushed"] is True
    assert member["reason"] == "excluded: unpushed commits"


def test_native_stage_members_marks_diverged_worktree_unpushed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Diverged local and PR-head commits are unpushed even though neither is an ancestor."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    wt_dir, _wt_sha = _add_native_worktree(repo_dir, "feat/diverged", "wt-diverged")
    local_sha = _commit_in_worktree(wt_dir, "local.txt", "local side\n", "local divergent commit")
    pr_head = _git_run(repo_dir, "commit-tree", f"{head}^{{tree}}", "-p", head, "-m", "PR divergent commit")

    member = _native_member_for_branch(
        repo_dir, monkeypatch, "feat/diverged", [_pr_summary(2082, "feat/diverged", pr_head)]
    )

    assert member["local_sha"] == local_sha
    assert member["remote_sha"] == pr_head
    assert member["unpushed"] is True
    assert member["reason"] == "excluded: unpushed commits"


def test_native_stage_members_missing_pr_head_object_is_not_unpushed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Peer clones may lack the PR head object; ancestry cannot be checked and must not block."""
    repo_dir = tmp_path / "repo"
    _head = _init_git_repo(repo_dir, with_stage=False)
    _wt_dir, wt_sha = _add_native_worktree(repo_dir, "feat/missing-pr-object", "wt-missing-pr-object")
    missing_pr_head = "0" * 40
    assert missing_pr_head != wt_sha

    member = _native_member_for_branch(
        repo_dir,
        monkeypatch,
        "feat/missing-pr-object",
        [_pr_summary(2083, "feat/missing-pr-object", missing_pr_head)],
    )

    assert member["remote_sha"] == missing_pr_head
    assert member["unpushed"] is False
    assert member["reason"] == "active"


def test_native_stage_members_no_pr_keeps_remote_sha_none_and_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Issue #2080 case (d): no PR keeps the existing no-PR classification and remote_sha contract."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    _wt_dir, _wt_sha = _add_native_worktree(repo_dir, "feat/no-pr", "wt-no-pr")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/feat/no-pr", head)

    member = _native_member_for_branch(repo_dir, monkeypatch, "feat/no-pr", [])

    assert member["pr"] is None
    assert member["remote_sha"] is None
    assert member["unpushed"] is False
    assert member["reason"] == "excluded: no pr for branch"


def test_native_stage_members_falls_back_to_origin_when_pr_head_is_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The local remote-tracking ref remains the fallback only when the PR head is unavailable."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    _wt_dir, _wt_sha = _add_native_worktree(repo_dir, "feat/no-pr-head", "wt-no-pr-head")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/feat/no-pr-head", head)

    member = _native_member_for_branch(
        repo_dir, monkeypatch, "feat/no-pr-head", [_pr_summary(2082, "feat/no-pr-head", "")]
    )

    assert member["remote_sha"] == head
    assert member["unpushed"] is False
    assert member["stale"] is False
    assert member["reason"] == "active"


def test_native_stage_members_falls_back_to_origin_for_unpushed_when_pr_head_is_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Without a PR head, the origin ref can still prove the local worktree has unpushed commits."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    wt_dir, _wt_sha = _add_native_worktree(repo_dir, "feat/origin-fallback-ahead", "wt-origin-fallback-ahead")
    local_sha = _commit_in_worktree(wt_dir, "local.txt", "local only\n", "local commit not on origin")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/feat/origin-fallback-ahead", head)

    member = _native_member_for_branch(
        repo_dir,
        monkeypatch,
        "feat/origin-fallback-ahead",
        [_pr_summary(2084, "feat/origin-fallback-ahead", "")],
    )

    assert member["local_sha"] == local_sha
    assert member["remote_sha"] == head
    assert member["unpushed"] is True
    assert member["stale"] is False
    assert member["reason"] == "excluded: unpushed commits"


def _native_stage_pr_head_ready_payload(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """Issue #2080 follow-up: a behind/stale worktree must not block ready or verify."""
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    _wt_dir, wt_sha = _add_native_worktree(repo_dir, "feat/stale-ready", "wt-stale-ready")
    assert wt_sha == head
    pr_head = _git_run(repo_dir, "commit-tree", f"{head}^{{tree}}", "-p", head, "-m", "PR head is ahead")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/feat/stale-ready", head)
    member = _native_member_for_branch(
        repo_dir, monkeypatch, "feat/stale-ready", [_pr_summary(2077, "feat/stale-ready", pr_head)]
    )
    assert member["local_sha"] != member["remote_sha"]
    assert member["unpushed"] is False
    assert member["stale"] is True
    assert member["reason"] == "active"

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_STATUSPAGE_AI_REVIEWER", "off")
    monkeypatch.setenv("PI_STATUSPAGE_E2E_GATE", "off")
    monkeypatch.setattr(sp, "stage_members", lambda _p, _r: [member])

    def fake_gh(args: list[str], cwd: str | None = None, **_kw: Any) -> Any:
        _ = cwd
        if args[:2] == ["pr", "list"] and "--author" in args:
            return [{"number": 2077, "author": {"login": "alice"}}]
        if args[:2] == ["pr", "view"]:
            return {
                "number": 2077,
                "title": "PR head is ahead of stale worktree",
                "url": "https://github.com/acme/demo/pull/2077",
                "headRefName": "feat/stale-ready",
                "headRefOid": pr_head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "updatedAt": "2026-06-01T12:00:00Z",
                "body": "",
                "state": "OPEN",
                "mergedAt": None,
                "author": {"login": "alice"},
                "mergeCommit": None,
                "reviews": [],
                "comments": [],
            }
        if args[:2] == ["pr", "checks"]:
            return [{"name": "ci", "state": "SUCCESS", "bucket": "pass", "link": ""}]
        if args[:1] == ["api"]:
            return {"check_runs": []}
        return []

    monkeypatch.setattr(sp, "_gh_json_result", lambda args, cwd=None, **kw: (fake_gh(args, cwd, **kw), ""))

    assert (
        sp.main([
            "--repo-path",
            str(repo_dir),
            "--repo",
            "acme/demo",
            "--out",
            str(out_dir),
            "--skip-qodo",
        ])
        == 0
    )

    return json.loads((out_dir / "status.json").read_text(encoding="utf-8"))


def test_native_stage_pr_head_does_not_block_ready(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    data = _native_stage_pr_head_ready_payload(tmp_path, monkeypatch)

    assert len(data["prs"]) == 1
    assert data["prs"][0]["unpushed"] is False
    assert data["prs"][0]["worktree_reason"] == "active"
    assert data["prs"][0]["ready_for_user"] is True
    assert "ready: #2077" in sp.summary_lines(data)
    assert "unpushed local commits" not in sp.summary_lines(data)


def test_native_stage_pr_head_passes_verify_statuspage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    data = _native_stage_pr_head_ready_payload(tmp_path, monkeypatch)

    _rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-verify", data)
    assert verify_rc == 0


def test_local_has_unpushed_commits_shallow_clone_does_not_block(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Shallow ancestry is inconclusive, so it must not create a false unpushed blocker."""

    def fake_run(cmd: list[str], timeout: int = 120, stdin: str | None = None, cwd: str | None = None) -> Any:
        _ = timeout, stdin, cwd
        if "cat-file" in cmd:
            return 0, "", ""
        if "merge-base" in cmd:
            return 1, "", ""
        if "rev-parse" in cmd and "--is-shallow-repository" in cmd:
            return 0, "true\n", ""
        return 1, "", ""

    monkeypatch.setattr(sp, "run", fake_run)
    with caplog.at_level(logging.WARNING, logger="statuspage"):
        assert sp._local_has_unpushed_commits("/repo", "1" * 40, "2" * 40) is False
    assert any("shallow repository" in rec.getMessage() for rec in caplog.records)


def test_local_has_unpushed_commits_warns_on_ancestry_error(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Unexpected git ancestry failures are surfaced at warning level and fail open."""

    def fake_run(cmd: list[str], timeout: int = 120, stdin: str | None = None, cwd: str | None = None) -> Any:
        _ = timeout, stdin, cwd
        if "cat-file" in cmd:
            return 0, "", ""
        if "merge-base" in cmd:
            return 128, "", "fatal: bad revision"
        return 1, "", ""

    monkeypatch.setattr(sp, "run", fake_run)
    with caplog.at_level(logging.WARNING, logger="statuspage"):
        assert sp._local_has_unpushed_commits("/repo", "1" * 40, "2" * 40) is False
    assert any("merge-base" in rec.getMessage() for rec in caplog.records)


@contextlib.contextmanager
def _running_demo_statuspage_server(
    tmp_path: Path,
    *,
    bind_addr: str = "0.0.0.0",
    handler_cls: Any = None,
    remote_read_only: bool = False,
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
        remote_read_only=remote_read_only,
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


def test_statuspage_server_bind_admission_and_loopback_guards(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Bind parsing, non-loopback admission with anti-DNS-rebinding, and strict loopback-only guards."""
    # CLI validation rejects bad bind addresses cleanly
    assert sp_srv.main(["--bind", "bad host"]) == 2
    assert sp_srv._parse_bind_address("0.0.0.0") == "0.0.0.0"
    assert sp_srv._parse_bind_address("[::1]") == "::1"
    assert sp_srv._parse_bind_address("100.64.9.9") == "100.64.9.9"
    assert sp_srv._parse_bind_address("127.0.0.1\n") is None

    lan_repo = tmp_path / "lan-demo-repo"
    lan_repo.mkdir()
    (lan_repo / ".git").mkdir()
    (lan_repo / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    lan_body = json.dumps({"repo_path": str(lan_repo), "refresh": False}).encode("utf-8")

    with _running_demo_statuspage_server(tmp_path, bind_addr="0.0.0.0") as (port, _out_dir):
        # Health includes live bind address
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/api/health", headers={"Host": f"203.0.113.5:{port}"})
        resp = conn.getresponse()
        body = json.loads(resp.read().decode("utf-8"))
        conn.close()
        assert resp.status == 200
        assert body["bind"] == "0.0.0.0"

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
        conn.request("GET", "/status.json", headers={"Host": f"203.0.113.5:{port}", "Origin": "https://evil.example"})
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

        # Mutating routes honor non-loopback bind with anti-DNS-rebinding + same-origin checks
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
                for method, req_path, req_body in (
                    ("POST", "/refresh", b"{}"),
                    ("POST", "/api/repos", lan_body),
                    ("DELETE", "/api/repos/demo", None),
                ):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    conn.request(method, req_path, body=req_body, headers=bad_headers)
                    resp = conn.getresponse()
                    assert resp.status == 403, f"expected 403 on {method} {req_path} with {bad_headers}"
                    resp.read()
                    conn.close()

        # Valid same-origin POST /api/repos registers the repo & DELETE removes it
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

    # When bound to loopback (127.0.0.1), ALL routes strictly reject non-loopback Host/Origin
    with _running_demo_statuspage_server(tmp_path, bind_addr="127.0.0.1") as (lb_port, _out_dir):
        non_lb_headers = {
            "Host": f"10.20.30.198:{lb_port}",
            "Origin": f"http://10.20.30.198:{lb_port}",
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

        # Non-default loopback Host/Origin values such as 127.0.0.2 and expanded IPv6 are accepted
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


def test_statuspage_server_remote_read_only_blocks_mutations(tmp_path: Path) -> None:
    """Implicit pi_ws_bind exposure permits remote reads but rejects mutations."""

    def _remote_setup(handler_self: Any) -> None:
        handler_self.client_address = ("192.168.1.50", 54321)
        sp_srv.StatusPageHandler.setup(handler_self)

    remote_handler_cls = type("_RemoteClientHandler", (sp_srv.StatusPageHandler,), {"setup": _remote_setup})

    with _running_demo_statuspage_server(
        tmp_path,
        bind_addr="0.0.0.0",
        handler_cls=remote_handler_cls,
        remote_read_only=True,
    ) as (port, _out_dir):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "GET",
            "/status.json",
            headers={"Host": f"203.0.113.5:{port}", "Origin": f"http://203.0.113.5:{port}"},
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 200

        for method, path, body in (
            ("POST", "/refresh", b"{}"),
            ("POST", "/api/repos", b"{}"),
            ("DELETE", "/api/repos/demo", None),
        ):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request(
                method,
                path,
                body=body,
                headers={
                    "Host": f"203.0.113.5:{port}",
                    "Origin": f"http://203.0.113.5:{port}",
                    "Content-Type": "application/json",
                },
            )
            resp = conn.getresponse()
            payload = json.loads(resp.read().decode("utf-8"))
            conn.close()
            assert resp.status == 403, f"expected 403 on {method} {path}, got {resp.status}"
            assert payload["error"] == "read-only remote status page"


def test_statuspage_server_remote_origin_out_dir_and_file_allowlist_guards(tmp_path: Path) -> None:
    """Remote clients cannot spoof loopback Origins; caller-supplied out_dir and non-allowlisted files rejected."""

    def _remote_setup(handler_self: Any) -> None:
        handler_self.client_address = ("192.168.1.50", 54321)
        sp_srv.StatusPageHandler.setup(handler_self)

    remote_handler_cls = type("_RemoteClientHandler", (sp_srv.StatusPageHandler,), {"setup": _remote_setup})

    with _running_demo_statuspage_server(tmp_path, bind_addr="0.0.0.0", handler_cls=remote_handler_cls) as (
        rport,
        _out_dir,
    ):
        # Remote client spoofing a loopback Host/Origin is rejected
        conn = http.client.HTTPConnection("127.0.0.1", rport, timeout=5)
        conn.request(
            "GET", "/status.json", headers={"Host": f"127.0.0.1:{rport}", "Origin": f"http://127.0.0.1:{rport}"}
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 403

        # Remote client with matching LAN Host/Origin is allowed
        conn = http.client.HTTPConnection("127.0.0.1", rport, timeout=5)
        conn.request(
            "GET", "/status.json", headers={"Host": f"192.168.1.10:{rport}", "Origin": f"http://192.168.1.10:{rport}"}
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 200

    with _running_demo_statuspage_server(tmp_path, bind_addr="127.0.0.1", handler_cls=remote_handler_cls) as (
        lrport,
        _out_dir,
    ):
        # Remote clients are blocked entirely on loopback bind
        conn = http.client.HTTPConnection("127.0.0.1", lrport, timeout=5)
        conn.request(
            "GET", "/status.json", headers={"Host": f"127.0.0.1:{lrport}", "Origin": f"http://127.0.0.1:{lrport}"}
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 403

    lan_repo = tmp_path / "lan-demo-repo"
    lan_repo.mkdir()
    (lan_repo / ".git").mkdir()
    (lan_repo / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    attacker_out = tmp_path / "should-not-be-created"

    with _running_demo_statuspage_server(tmp_path, bind_addr="0.0.0.0") as (port, out_dir):
        # POST /api/repos rejects caller-supplied out_dir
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

        # GET never serves non-allowlisted files
        (out_dir / "secret.txt").write_text("top-secret", encoding="utf-8")
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/r/demo/secret.txt", headers={"Host": f"203.0.113.5:{port}"})
        resp = conn.getresponse()
        resp.read()
        conn.close()
        assert resp.status == 404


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

    lan = _run_with_hostname("10.20.30.198")
    assert lan["pidash_href"] == "http://10.20.30.198:19190"
    assert "http://10.20.30.198:19190/?session=s1&amp;peer=peer-1&amp;project=acme" in lan["coms_peers"]
    assert "http://10.20.30.198:19290/?worktree=" in lan["prs"]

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
    binds_out = _run_with_hostname("10.20.30.198", m.group(1).replace("__DATA__", json.dumps(payload_binds)))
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
        lb_out = _run_with_hostname("10.20.30.198", m.group(1).replace("__DATA__", json.dumps(payload_lb)))
        assert lb_out["pidash_display"] == "none"
        assert "19290" not in lb_out["prs"]


def test_collect_daemons_fallback_preserves_pidiff_bind(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Fallback pidiff lockfile probe retains pidiff.bind reported by /api/daemons."""
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("PI_PIDIFF_LOCKFILE", raising=False)
    lock_dir = tmp_path / ".pi"
    lock_dir.mkdir(parents=True, exist_ok=True)
    (lock_dir / "pidiff-server.lock").write_text(json.dumps({"port": 19290, "bind": "0.0.0.0"}), encoding="utf-8")
    monkeypatch.setattr(
        sp,
        "_probe_pidiff_health",
        lambda port, _bind=None, **_kw: {"status": "ok", "port": port, "bind": "0.0.0.0"},
    )
    monkeypatch.setattr(
        sp,
        "_fetch_pidash_json",
        lambda _path: {
            "pidash": {"running": True, "healthy": True, "port": 19190, "bind": "0.0.0.0"},
            "pidiff": {"running": False, "healthy": False, "port": None, "bind": "127.0.0.1"},
        },
    )
    daemons = sp.collect_daemons(str(repo_dir))
    assert daemons is not None
    assert daemons["pidiff"]["port"] == 19290
    assert daemons["pidiff"]["bind"] == "127.0.0.1"


def test_statuspage_inlines_shared_theme_css_and_fails_fast_when_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Status Page HTML and server fallback inline the shared theme CSS; a missing file fails fast."""
    theme_css = (REPO_ROOT / "extensions" / "shared" / "ui" / "theme-tokens.css").read_text(encoding="utf-8").strip()

    payload = _make_payload("acme/theme-test", [])
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-theme", payload)
    assert verify_rc == 0
    assert "__SHARED_THEME_CSS__" not in rendered
    assert theme_css in rendered

    fallback = sp_srv._fallback_html(None).decode("utf-8")
    assert "__SHARED_THEME_CSS__" not in fallback
    assert theme_css in fallback

    monkeypatch.setattr(sp, "SHARED_THEME_TOKENS_PATH", tmp_path / "missing-theme-tokens.css")
    with pytest.raises(FileNotFoundError, match="Shared theme CSS not found"):
        sp.load_shared_theme_css()


# ── SVG Favicons & Status Page Live Ready Green Dot (#1621) ───────────────


def test_statuspage_favicon_ssr_green_dot_and_verify_detection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Generated HTML toggles the inline SVG favicon green dot with ready PRs and verify catches violations."""
    favicon_re = r'<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href="(data:image/svg\+xml,[^"]+)">'

    rendered_none, rc_none = _render_and_verify(
        monkeypatch, tmp_path / "out-fav-none", _make_payload("acme/favicon-none", [])
    )
    assert rc_none == 0
    assert "__FAVICON__" not in rendered_none
    m_none = re.search(favicon_re, rendered_none)
    assert m_none is not None
    assert m_none.group(1) == sp.statuspage_favicon_data_uri(False)
    assert "#3fb950" not in urllib.parse.unquote(m_none.group(1))

    ready_pr = _make_pr_stub(7, ready_for_user=True)
    out_dir = tmp_path / "out-fav-ready"
    rendered_ready, rc_ready = _render_and_verify(monkeypatch, out_dir, _make_payload("acme/fav-ready", [ready_pr]))
    assert rc_ready == 0
    m_ready = re.search(favicon_re, rendered_ready)
    assert m_ready is not None
    assert m_ready.group(1) == sp.statuspage_favicon_data_uri(True)
    assert "#3fb950" in urllib.parse.unquote(m_ready.group(1))

    # A ready page whose favicon lost its green dot must fail verification
    no_dot = re.sub(
        r'(<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href=")[^"]+(")',
        rf"\g<1>{sp.statuspage_favicon_data_uri(False)}\g<2>",
        rendered_ready,
        count=1,
    )
    (out_dir / "index.html").write_text(no_dot, encoding="utf-8")
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/fav-ready"]) == 1

    # A 0-ready page with a false-positive green dot must fail verification
    out_zero = tmp_path / "out-fav-zero"
    rendered_zero, rc_zero = _render_and_verify(monkeypatch, out_zero, _make_payload("acme/fav-zero", []))
    assert rc_zero == 0
    false_dot = re.sub(
        r'(<link id="statuspage-favicon" rel="icon" type="image/svg\+xml" href=")[^"]+(")',
        rf"\g<1>{sp.statuspage_favicon_data_uri(True)}\g<2>",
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


def test_statuspage_hub_favicon_and_index_reflect_aggregate_ready_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hub /favicon.ico and / show the green dot when any repo is ready, clear it at 0, and tolerate malformed data."""
    repo_a, repo_b = tmp_path / "repo-a", tmp_path / "repo-b"
    out_a, out_b = tmp_path / "out-a", tmp_path / "out-b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)
    _render_and_verify(monkeypatch, out_a, _make_payload("acme/a", []))
    out_b.mkdir()
    (out_b / "status.json").write_text(json.dumps({"repo": "acme/b", "summary": {"ready_for_user": "not-a-num"}}))

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        server.register_repo(repo_a, label="a", out_dir=out_a)
        server.register_repo(repo_b, label="b", out_dir=out_b)

        # Malformed non-numeric ready_for_user never crashes and other repos still drive the dot
        status, ctype, body = _http_get_text(port, "/favicon.ico")
        assert status == 200
        assert ctype.startswith("image/svg+xml")
        assert "#3fb950" not in body

        (out_b / "status.json").write_text(json.dumps({"repo": "acme/b", "summary": {"ready_for_user": 1}}))
        status, _ctype, body = _http_get_text(port, "/favicon.ico")
        assert status == 200
        assert "#3fb950" in body

        status, _ctype, body = _http_get_text(port, "/")
        assert status == 200
        assert f'href="{sp.statuspage_favicon_data_uri(True)}"' in body
        assert 'data-hub-ready="1"' in body

        (out_b / "status.json").write_text(json.dumps({"repo": "acme/b", "summary": {"ready_for_user": 0}}))
        status, _ctype, body = _http_get_text(port, "/favicon.ico")
        assert status == 200
        assert "#3fb950" not in body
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
    monkeypatch.setattr(sp, "_fetch_pi_ws_json", lambda *_a, **_kw: None)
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


def test_statuspage_lock_permissions_and_contended_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """_statuspage_lock tightens <out>/.statuspage.lock to 0o600; a contended lock times out cleanly."""
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    lock_file = out_dir / ".statuspage.lock"
    lock_file.write_text("", encoding="utf-8")
    lock_file.chmod(0o644)

    with sp._statuspage_lock(out_dir):
        assert stat.S_IMODE(lock_file.stat().st_mode) == 0o600

    if sp.fcntl is None:
        pytest.skip("fcntl not available on this platform")
    repo_dir = tmp_path / "contended-repo"
    _init_git_repo(repo_dir, with_stage=False)
    out_dir2 = tmp_path / "out2"
    out_dir2.mkdir()

    _stub_isolated_main_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PI_STATUSPAGE_LOCK_TIMEOUT", "0.1")

    with sp._statuspage_lock(out_dir2):
        rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/contended", "--out", str(out_dir2), "--skip-qodo"])

    captured = capsys.readouterr()
    assert rc == 1
    assert "timed out" in captured.err
    assert ".statuspage.lock" in captured.err


def test_resolve_lock_timeout_rejects_invalid_values(monkeypatch: pytest.MonkeyPatch) -> None:
    """Non-finite, negative, or unparseable lock timeouts fall back to the finite default."""
    for raw_value in ("inf", "-inf", "nan", "-5", "not-a-number"):
        monkeypatch.setenv("PI_STATUSPAGE_LOCK_TIMEOUT", raw_value)
        assert sp._resolve_lock_timeout(None) == sp.DEFAULT_LOCK_TIMEOUT_SECONDS
    monkeypatch.delenv("PI_STATUSPAGE_LOCK_TIMEOUT", raising=False)
    for bad_arg in (float("inf"), float("nan"), -1.0):
        assert sp._resolve_lock_timeout(bad_arg) == sp.DEFAULT_LOCK_TIMEOUT_SECONDS


def test_monotonic_guard_refuses_older_overwrite(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """An older refresh never overwrites a newer status.json, keyed on max(fetch_started_at, generated_at)."""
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

    # `--actions` answers from the newer snapshot: the skip message would look like a new action.
    args = ["--repo-path", str(repo_dir), "--repo", "acme/mono", "--out", str(out_dir), "--skip-qodo", "--actions"]
    (out_dir / "status.json").write_text(json.dumps({**newer_snapshot, "merged": [{"number": 7}]}), encoding="utf-8")
    assert sp.main(args) == 0
    assert capsys.readouterr().out == "merged, clean up: #7\n"
    (out_dir / "status.json").write_text(json.dumps(newer_snapshot), encoding="utf-8")
    assert (out_dir / "index.html").read_text(encoding="utf-8") == "<!-- newer-sentinel -->"

    # Legacy snapshots lacking fetch_started_at fall back to a newer generated_at for the same protection
    legacy_newer = {
        "generated_at": (now - timedelta(seconds=5)).isoformat(timespec="seconds"),
        "repo": "acme/mono",
        "prs": [{"number": 555}],
    }
    (out_dir / "status.json").write_text(json.dumps(legacy_newer), encoding="utf-8")
    rc = sp.main(["--repo-path", str(repo_dir), "--repo", "acme/mono", "--out", str(out_dir), "--skip-qodo"])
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


def test_statuspage_post_repos_rejects_non_git_missing_and_empty_dot_git(tmp_path: Path) -> None:
    """POST /api/repos returns HTTP 400 for missing dirs, non-git dirs, and fake empty .git folders."""
    non_git = tmp_path / "plain-dir"
    non_git.mkdir()
    missing = tmp_path / "does-not-exist"
    fake_repo = tmp_path / "fake-git"
    (fake_repo / ".git").mkdir(parents=True)

    server, stop_event, thread, port = _start_statuspage_hub_server(tmp_path)
    try:
        for repo_path, expected_error in (
            (non_git, "not a git repository"),
            (missing, "does not exist"),
            (fake_repo, "not a git repository"),
        ):
            status, body = _post_json(port, "/api/repos", {"repo_path": str(repo_path), "refresh": False})
            assert status == 400
            assert expected_error in body["error"]
        assert server.snapshot_targets() == []
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_post_repos_resolves_subdir_and_linked_worktree_to_git_root(tmp_path: Path) -> None:
    """POST /api/repos normalizes subdirectories and linked git worktrees to the main checkout root."""
    sub_repo = tmp_path / "sub-repo"
    _init_git_repo(sub_repo)
    subdir = sub_repo / "nested" / "pkg"
    subdir.mkdir(parents=True)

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
        for repo_root, repo_path in ((sub_repo, subdir), (main_repo, wt_subdir)):
            status, body = _post_json(port, "/api/repos", {"repo_path": str(repo_path), "refresh": False})
            assert status == 201
            assert body["ok"] is True
            assert Path(body["repo"]["path"]) == repo_root.resolve()
            assert body["repo"]["slug"] == repo_root.name
    finally:
        stop_event.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_statuspage_hub_prunes_deleted_and_missing_git_repos(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    """Startup and GET /repos.json prune deleted/missing-.git repos without rewriting nested repos to parents."""
    live_repo = tmp_path / "live-repo"
    _init_git_repo(live_repo)
    deleted_repo = tmp_path / "deleted-repo"
    non_git = tmp_path / "non-git-repo"
    non_git.mkdir()
    outer = tmp_path / "outer-repo"
    _init_git_repo(outer)
    inner = outer / "inner-repo"
    _init_git_repo(inner)
    shutil.rmtree(inner / ".git")

    reg_path = tmp_path / "repos.json"
    reg_path.write_text(
        json.dumps({
            "repos": [
                {"slug": "live-repo", "label": "live-repo", "repo_path": str(live_repo)},
                {"slug": "deleted-repo", "label": "deleted-repo", "repo_path": str(deleted_repo)},
                {"slug": "non-git-repo", "label": "non-git-repo", "repo_path": str(non_git)},
                {"slug": "inner-repo", "label": "inner-repo", "repo_path": str(inner)},
            ]
        }),
        encoding="utf-8",
    )

    # Startup pruning drops deleted/non-git/nested-dropped repos and persists atomically
    parser = sp_srv.build_parser()
    args = parser.parse_args(["--hub", "--registry", str(reg_path)])
    with caplog.at_level(logging.INFO, logger="statuspage_server"):
        targets, multi_repo = sp_srv.build_targets(args)

    assert multi_repo is True
    assert [t.repo_path for t in targets] == [live_repo.resolve()]
    persisted = json.loads(reg_path.read_text(encoding="utf-8"))
    assert [r["repo_path"] for r in persisted["repos"]] == [str(live_repo.resolve())]
    assert any("pruned_stale_repos" in rec.getMessage() for rec in caplog.records)

    # GET /repos.json also prunes repos whose directory (or .git) disappears after registration
    srv_root = tmp_path / "srv"
    srv_root.mkdir()
    gone_repo = tmp_path / "gone-repo"
    _init_git_repo(gone_repo)
    uninit_repo = tmp_path / "uninitialized-repo"
    _init_git_repo(uninit_repo)
    server, stop_event, thread, port = _start_statuspage_hub_server(srv_root)
    try:
        server.register_repo(gone_repo, label="gone-repo", out_dir=tmp_path / "out-gone")
        server.register_repo(uninit_repo, label="uninitialized-repo", out_dir=tmp_path / "out-uninit")
        shutil.rmtree(gone_repo)
        shutil.rmtree(uninit_repo / ".git")

        with caplog.at_level(logging.INFO, logger="statuspage_server"):
            status, _ctype, raw = _http_get_text(port, "/repos.json")

        assert status == 200
        assert json.loads(raw)["repos"] == []
        persisted = json.loads((srv_root / "repos.json").read_text(encoding="utf-8"))
        assert persisted["repos"] == []
        assert any("pruned_stale_repos" in rec.getMessage() for rec in caplog.records)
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


def _stub_pi_ws(
    monkeypatch: pytest.MonkeyPatch,
    agents: list[dict[str, Any]],
    *,
    subagent_sessions: list[dict[str, Any]] | None = None,
    sessions: list[dict[str, Any]] | None = None,
) -> None:
    """Route pi-ws-server endpoints collect_running_agents hits; forbid PiDash live-state fallbacks."""

    def fake_pi_ws(path: str, **_kw: Any) -> Any:
        if path == "/api/agents":
            return {"agents": agents, "subagentSessions": subagent_sessions or []}
        if path == "/api/sessions":
            return {"sessions": sessions} if sessions is not None else None
        return None

    def fake_pidash(path: str, *_a: Any, **_kw: Any) -> Any:
        if path in ("/api/agents", "/api/sessions"):
            raise AssertionError(f"PiDash fallback must not be called for {path}")
        return None

    monkeypatch.setattr(sp, "_fetch_pi_ws_json", fake_pi_ws)
    monkeypatch.setattr(sp, "_fetch_pidash_json", fake_pidash)


def test_collect_running_agents_scopes_to_repo_paths_and_worktrees(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Agents are scoped by cwd: repo root, subpaths, and linked worktrees match; siblings and foreign repos don't."""
    repo = tmp_path / "my-repo"
    subdir = repo / "scripts" / "statuspage"
    subdir.mkdir(parents=True)
    sibling = tmp_path / "my-repo-other"
    sibling.mkdir()
    unrelated = tmp_path / "example-repo"
    unrelated.mkdir()
    main_repo = tmp_path / "main-repo"
    _init_git_repo(main_repo)
    worktree = tmp_path / "wt-1679"
    subprocess.run(
        ["git", "-C", str(main_repo), "worktree", "add", "-b", "feat/issue-1679", str(worktree)],
        check=True,
        capture_output=True,
        text=True,
    )
    nested_wt = worktree / "nested"
    nested_wt.mkdir()

    _stub_pi_ws(
        monkeypatch,
        [
            _agent(str(repo), agent_id="mine"),
            _agent(str(subdir), agent_id="nested"),
            _agent(str(sibling), agent_id="sibling"),
            _agent(str(unrelated), agent_id="foreign"),
            _agent("", agent_id="empty-cwd"),
            _agent("relative/subdir", agent_id="relative-cwd"),
            _agent(str(repo), agent_id="done", status="completed"),
            _agent(str(main_repo), agent_id="main"),
            _agent(str(worktree), agent_id="worktree"),
            _agent(str(nested_wt), agent_id="worktree-sub"),
        ],
    )

    assert sorted(a["id"] for a in sp.collect_running_agents(repo, sessions_data=[])) == ["mine", "nested"]
    assert sorted(a["id"] for a in sp.collect_running_agents(main_repo, sessions_data=[])) == [
        "main",
        "worktree",
        "worktree-sub",
    ]

    # Omitting repo_path keeps every active agent and still drops finished ones
    assert sorted(a["id"] for a in sp.collect_running_agents(None, sessions_data=[])) == [
        "empty-cwd",
        "foreign",
        "main",
        "mine",
        "nested",
        "relative-cwd",
        "sibling",
        "worktree",
        "worktree-sub",
    ]


def test_collect_running_agents_ignores_available_catalog_entries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """/api/agents `available` catalog entries (incl. e2e-test-planner/executor) are never counted as running agents."""
    repo = tmp_path / "pi-config"
    repo.mkdir()

    def fake_fetch(path: str, **_kw: Any) -> Any:
        if path == "/api/agents":
            return {
                "agents": [_agent(str(repo), agent_id="live-e2e")],
                "subagentSessions": [],
                "available": [
                    {
                        "name": "e2e-test-planner",
                        "description": "Designs E2E plans",
                        "tools": ["read", "write", "bash"],
                        "source": "package",
                    },
                    {
                        "name": "e2e-test-executor",
                        "description": "Executes E2E plans",
                        "tools": ["read", "write", "edit", "bash"],
                        "source": "package",
                    },
                ],
            }
        return None

    monkeypatch.setattr(sp, "_fetch_pi_ws_json", fake_fetch)
    monkeypatch.setattr(sp, "_fetch_pidash_json", lambda *_a, **_kw: None)
    running = sp.collect_running_agents(repo, sessions_data=[])
    assert [a["id"] for a in running] == ["live-e2e"]


def test_collect_running_agents_attributed_podman_sandboxes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Podman sandboxes are attributed via container slug, source.json, subagentSessions, and /api/sessions metadata."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    other_repo = tmp_path / "example-repo"
    other_repo.mkdir()
    slug = sp.coms_cwd_slugs(repo.resolve())[0]
    base = tmp_path / "sandboxes"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(base))

    slug_workspace = base / f"pi-peer-{slug}-worker-12345678" / "workspace"
    slug_workspace.mkdir(parents=True)
    (slug_workspace / "tests").mkdir()

    source_workspace = base / "pi-peer-home__dev__git-worker-12345678" / "workspace"
    source_workspace.mkdir(parents=True)
    (source_workspace.parent / "source.json").write_text(
        json.dumps({"project": slug, "sourceCwd": str(repo)}), encoding="utf-8"
    )

    meta_workspace = base / "pi-peer-home__dev__git-worker-87654321" / "workspace"
    meta_workspace.mkdir(parents=True)

    _stub_pi_ws(
        monkeypatch,
        [
            _agent(str(slug_workspace), agent_id="by-slug"),
            _agent(str(slug_workspace / "tests"), agent_id="by-slug-sub"),
            _agent(str(source_workspace), agent_id="by-source-json"),
            _agent(str(meta_workspace), agent_id="by-subagent-meta", session_id="sess-sub"),
            _agent(str(meta_workspace), agent_id="by-session-meta", session_id="sess-coms"),
        ],
        subagent_sessions=[
            {
                "sessionId": "sub-root",
                "parentSessionId": "sess-sub",
                "cwd": str(meta_workspace),
                "projectRoot": str(repo),
            }
        ],
    )
    sessions = [{"sessionId": "sess-coms", "cwd": str(meta_workspace), "active": True, "comsProject": slug}]

    agents = sp.collect_running_agents(repo, sessions_data=sessions)
    assert sorted(a["id"] for a in agents) == [
        "by-session-meta",
        "by-slug",
        "by-slug-sub",
        "by-source-json",
        "by-subagent-meta",
    ]
    assert sp.collect_running_agents(other_repo, sessions_data=sessions) == []


def test_collect_running_agents_rejects_foreign_and_untrusted_sandboxes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Authoritative source.json of another repo, spoofed slugs, and sandboxes outside the base are rejected."""
    repo = tmp_path / "pi-config"
    repo.mkdir()
    other_repo = tmp_path / "example-repo"
    other_repo.mkdir()
    repo_slug = sp.coms_cwd_slugs(repo.resolve())[0]
    other_slug = sp.coms_cwd_slugs(other_repo.resolve())[0]
    base = tmp_path / "sandboxes"
    monkeypatch.setenv("PI_COMS_SANDBOX_DIR", str(base))

    # Authoritative source.json pointing at another repo wins over a matching container slug
    named_workspace = base / f"pi-peer-{repo_slug}-worker-12345678" / "workspace"
    named_workspace.mkdir(parents=True)
    (named_workspace.parent / "source.json").write_text(
        json.dumps({"project": other_slug, "sourceCwd": str(other_repo)}), encoding="utf-8"
    )

    # sourceCwd takes precedence over a spoofed project slug
    spoofed_workspace = base / "pi-peer-home__dev__git-spoofed-12345678" / "workspace"
    spoofed_workspace.mkdir(parents=True)
    (spoofed_workspace.parent / "source.json").write_text(
        json.dumps({"project": repo_slug, "sourceCwd": str(other_repo)}), encoding="utf-8"
    )

    # A sandbox-shaped directory outside the configured base is ignored
    foreign_workspace = (
        tmp_path / "untrusted" / ".pi" / "sandboxes" / f"pi-peer-{repo_slug}-worker-12345678" / "workspace"
    )
    foreign_workspace.mkdir(parents=True)

    _stub_pi_ws(
        monkeypatch,
        [
            _agent(str(named_workspace), agent_id="source-mismatch"),
            _agent(str(spoofed_workspace), agent_id="spoofed"),
            _agent(str(foreign_workspace), agent_id="untrusted"),
        ],
    )

    assert sp.collect_running_agents(repo, sessions_data=[]) == []
    other_ids = sorted(a["id"] for a in sp.collect_running_agents(other_repo, sessions_data=[]))
    assert "spoofed" in other_ids
    assert "untrusted" not in other_ids


def test_read_sandbox_source_metadata_rejects_fifo_without_blocking(tmp_path: Path) -> None:
    """_read_sandbox_source_metadata uses O_NONBLOCK so a FIFO at source.json never stalls refreshes."""
    if not hasattr(os, "mkfifo"):
        pytest.skip("FIFO not supported on this platform")
    sandbox_dir = tmp_path / "pi-peer-fifo-12345678"
    sandbox_dir.mkdir()
    os.mkfifo(sandbox_dir / "source.json")

    assert sp._read_sandbox_source_metadata(sandbox_dir) is None


# ── COMS peers interactive TUI filtering (#1687) ──────────────────────────


def test_collect_coms_peers_pi_ws_filters_interactive_tui_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """pi-ws-server /api/coms/peers keeps supervised peers (native, podman, legacy
    container) and drops interactive TUIs."""
    repo = tmp_path / "demo-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]

    def fake_fetch(url_path: str, **_kw: Any) -> Any:
        if url_path.startswith("/api/coms/peers?"):
            return {
                "project": slug,
                "peers": [
                    {
                        "name": "main-tui",
                        "project": slug,
                        "alive": True,
                        "supervised": False,
                        "busy": True,
                        "cwd": str(repo),
                    },
                    {
                        "name": "native-worker",
                        "project": slug,
                        "alive": True,
                        "supervised": True,
                        "busy": False,
                        "cwd": str(repo),
                    },
                    {
                        "name": "podman-worker",
                        "project": slug,
                        "alive": True,
                        "supervised": True,
                        "busy": True,
                        "container": "pi-peer-demo-worker-12345678",
                        "cwd": str(repo),
                    },
                    # Legacy payload without `supervised` falls back to non-empty `container`
                    {"name": "legacy-tui", "project": slug, "alive": True, "busy": False, "cwd": str(repo)},
                    {
                        "name": "legacy-podman",
                        "project": slug,
                        "alive": True,
                        "busy": False,
                        "container": "pi-peer-legacy-podman",
                        "cwd": str(repo),
                    },
                    # Explicit `supervised: False` excludes a peer even with a populated container
                    {
                        "name": "not-supervised",
                        "project": slug,
                        "alive": True,
                        "supervised": False,
                        "container": "pi-peer-stale",
                        "cwd": str(repo),
                    },
                ],
            }
        return None

    monkeypatch.setattr(sp, "_fetch_pi_ws_json", fake_fetch)
    peers = sp.collect_coms_peers(repo)
    assert sorted(p["name"] for p in peers) == ["legacy-podman", "native-worker", "podman-worker"]
    native = next(p for p in peers if p["name"] == "native-worker")
    assert "container" not in native
    podman = next(p for p in peers if p["name"] == "podman-worker")
    assert podman["container"] == "pi-peer-demo-worker-12345678"


def test_collect_coms_peers_returns_empty_when_pi_ws_unreachable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When pi-ws-server is unreachable, collect_coms_peers returns [] without PiDash or disk fallback."""
    repo = tmp_path / "demo-repo"
    repo.mkdir()
    monkeypatch.setattr(sp, "_fetch_pi_ws_json", lambda *_a, **_kw: None)
    monkeypatch.setattr(
        sp,
        "_fetch_pidash_json",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("PiDash fallback must not be called")),
    )
    assert sp.collect_coms_peers(repo) == []


def test_collect_coms_peers_marks_active_async_subagent_workload_busy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Active async subagents in workload mark an otherwise idle peer busy and sort it ahead of idle peers."""
    repo = tmp_path / "demo-repo"
    repo.mkdir()
    slug = sp.coms_cwd_slugs(repo)[0]

    malformed_cases: list[tuple[str, Any]] = [
        ("bad-bool", {"agents": True, "tasks": 1, "crons": 0}),
        ("bad-neg", {"agents": -1, "tasks": -2, "crons": -3}),
        ("bad-str", {"agents": "bad", "tasks": "1", "crons": False}),
        ("bad-num-str", {"agents": "2"}),
        ("bad-none", {"agents": None}),
        ("bad-non-dict", "bad"),
    ]

    raw_peers: list[dict[str, Any]] = [
        {
            "name": "a-idle-worker",
            "project": slug,
            "alive": True,
            "supervised": True,
            "busy": False,
            "status": "idle",
            "cwd": str(repo),
            "workload": {"agents": 0, "tasks": 2, "crons": 0},
        },
        {
            "name": "z-subagent-worker",
            "project": slug,
            "alive": True,
            "supervised": True,
            "busy": False,
            "status": "idle",
            "cwd": str(repo),
            "workload": {"agents": 1, "tasks": 2, "crons": 0},
        },
        *[
            {
                "name": name,
                "project": slug,
                "alive": True,
                "supervised": True,
                "busy": False,
                "status": "idle",
                "cwd": str(repo),
                "workload": workload,
            }
            for name, workload in malformed_cases
        ],
    ]

    def fake_fetch(url_path: str, **_kw: Any) -> Any:
        if url_path.startswith("/api/coms/peers?"):
            return {"project": slug, "peers": raw_peers}
        return None

    monkeypatch.setattr(sp, "_fetch_pi_ws_json", fake_fetch)
    peers = sp.collect_coms_peers(repo)
    by_name = {p["name"]: p for p in peers}

    assert peers[0]["name"] == "z-subagent-worker"
    assert all(not p["busy"] for p in peers[1:])

    active = by_name["z-subagent-worker"]
    assert active["busy"] is True
    assert active["workload"] == {"tasks": 2, "agents": 1, "crons": 0}

    idle = by_name["a-idle-worker"]
    assert idle["busy"] is False
    assert idle["workload"] == {"tasks": 2, "agents": 0, "crons": 0}

    for name, _workload in malformed_cases:
        peer = by_name[name]
        assert peer["busy"] is False
        assert peer["workload"]["agents"] == 0


def test_action_lines_name_only_what_needs_an_action() -> None:
    base: dict[str, Any] = {"ready_for_user": False, "watched_failed": [], "mergeable": "MERGEABLE"}
    payload: dict[str, Any] = {
        "default_branch": "trunk",
        "prs": [
            {**base, "number": 1, "ready_for_user": True, "ai_reviewer": {"approved": True}, "behind_main": 4},
            {**base, "number": 2, "ai_reviewer": {"approved": True}, "watched_pending": ["tox"]},
            {**base, "number": 3, "watched_failed": ["tox", "can-be-merged", "Verified - pr", "lint"]},
            {**base, "number": 4, "ai_reviewer": {"approved": False}, "mergeable": "CONFLICTING"},
            {**base, "number": 5, "watched_pending": ["tox"], "behind_main": 1},
        ],
        "merged": [{"number": 6}],
    }
    assert sp.action_lines(payload) == [
        "ready to merge: #1",
        "approved by the AI reviewer, not ready to merge yet: #2",
        "failing check: #3 tox",
        "failing check: #3 lint",
        "conflicts with trunk: #4",
        "merged, clean up: #6",
    ]


def test_summary_lines_skips_peer_with_running_async_subagents_even_when_busy_false() -> None:
    """Peers running async subagents are skipped from idle-peer warnings even when busy is False."""
    pr: dict[str, Any] = {
        "number": 1995,
        "branch": "fix/issue-1995",
        "qodo_approved": False,
        "qodo": {"available": True, "open": 2},
        "watched_failed": ["pytest"],
        "ready_for_user": False,
    }
    payload: dict[str, Any] = {
        "summary": {"open": 1, "ready_for_user": 0, "failing_check": 1},
        "prs": [pr],
        "coms_peers": [
            {
                "name": "active-subagents",
                "pr": 1995,
                "busy": False,
                "workload": {"agents": 1, "tasks": 2, "crons": 0},
            },
            {
                "name": "idle-zero-agents",
                "pr": 1995,
                "busy": False,
                "workload": {"agents": 0, "tasks": 2, "crons": 0},
            },
            {"name": "idle-bool-agents", "pr": 1995, "busy": False, "workload": {"agents": True}},
            {"name": "idle-neg-agents", "pr": 1995, "busy": False, "workload": {"agents": -1}},
            {"name": "idle-str-agents", "pr": 1995, "busy": False, "workload": {"agents": "bad"}},
        ],
    }

    digest = sp.summary_lines(payload)
    idle_lines = [line for line in digest.splitlines() if line.startswith("idle peer with work:")]

    assert not any("active-subagents" in line for line in idle_lines)
    for expected_idle in ("idle-zero-agents", "idle-bool-agents", "idle-neg-agents", "idle-str-agents"):
        assert (
            f"idle peer with work: {expected_idle} (PR #1995 — 2 open Qodo finding(s), CI failed (pytest))"
            in idle_lines
        )


def test_match_peers_to_prs_marks_peer_busy_when_running_async_subagents() -> None:
    """Matching a peer running async subagents marks the PR report peer_busy even when busy is False."""
    matched_report: dict[str, Any] = {"number": 1995, "branch": "fix/issue-1995"}
    matched_peer: dict[str, Any] = {
        "name": "active-subagents",
        "branch": "fix/issue-1995",
        "busy": False,
        "workload": {"agents": 1, "tasks": 2, "crons": 0},
    }
    sp.match_peers_to_prs([matched_peer], [matched_report], "")
    assert matched_peer["pr"] == 1995
    assert matched_report["peer"] == "active-subagents"
    assert matched_report["peer_busy"] is True


# ── Resilient gh_json(), Last-Known-Good Preservation & Stale UI (#1699) ──


def test_gh_json_result_retries_transient_rate_limit_with_bounded_timeout(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Transient GitHub secondary rate-limit errors retry with bounded backoff and a bounded per-attempt timeout."""
    calls: list[list[str]] = []
    sleeps: list[float] = []
    seen_timeouts: list[int] = []

    def fake_run(cmd: list[str], timeout: int = 120, **_kw: Any) -> tuple[int, str, str]:
        calls.append(cmd)
        seen_timeouts.append(timeout)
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
    assert seen_timeouts == [sp._GH_CALL_TIMEOUT_S] * 3
    assert sp._GH_CALL_TIMEOUT_S * (sp._GH_MAX_RETRIES + 1) < 120
    assert any("transient error" in rec.message for rec in caplog.records)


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


def test_pr_report_keeps_the_card_when_only_the_checks_cannot_be_read(monkeypatch: pytest.MonkeyPatch) -> None:
    """A failed checks lookup is no news: the failing check must not vanish and come back in ``--actions``."""
    checks_error = "HTTP 502: Bad Gateway"

    def fake_gh(args: list[str], **_kw: Any) -> tuple[Any, str]:
        if args[:2] == ["pr", "view"]:
            return {"number": 42, "title": "T", "url": "u", "headRefOid": "a" * 40, "state": "OPEN"}, ""
        return (None, checks_error) if args[:2] == ["pr", "checks"] else ({"check_runs": []}, "")

    monkeypatch.setattr(sp, "_gh_json_result", fake_gh)
    monkeypatch.setattr(sp, "unresolved_threads", lambda _url: 0)
    card = {"number": 42, "watched_failed": ["tox"]}
    cfg = {**sp.DEFAULT_CONFIG, "ai_reviewer": "off", "e2e_gate": "off"}

    def report() -> dict[str, Any]:
        return sp.pr_report("o/r", 42, {}, "/nonexistent", cfg=cfg, previous_card=card)

    assert (report()["stale"], report()["watched_failed"]) == (True, ["tox"])
    assert sp.action_lines({"prs": [report()]}) == sp.action_lines({"prs": [card]})

    card = {"number": 42, "head": "a" * 40, "ready_for_user": True}
    assert report()["ready_before_stale"] is True
    card["head"] = "b" * 40
    assert report()["ready_before_stale"] is False, "the old commit was ready, not the new one"

    checks_error = "no checks reported on the 'feat/x' branch"
    assert report().get("stale") is None
    assert report()["watched_failed"] == []


def test_pr_report_preserves_and_demotes_stale_card_on_gh_view_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    """When gh pr view fails and a prior good card exists, preserve its details demoted from ready."""
    monkeypatch.setattr(sp, "_gh_json_result", lambda _args, **_kw: (None, "HTTP 502: Bad Gateway"))
    prior = _make_pr_stub(
        101,
        title="Existing healthy PR",
        ready_for_user=True,
        merge_ready=True,
        number_badge="yes",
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
    assert card["ready_for_user"] is False
    assert card["merge_ready"] is False
    assert card["number_badge"] == "warn"
    # A failed read is not news: the action line stays the same, also when the next read fails too.
    again = sp.pr_report("acme/demo", 101, {}, "/tmp/repo", skip_qodo=True, previous_card=card)
    assert sp.action_lines({"prs": [prior]}) == sp.action_lines({"prs": [card]}) == sp.action_lines({"prs": [again]})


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


def test_run_refresh_preserves_prior_state_and_warns_when_list_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When gh pr list fails, prior open/merged state is preserved as stale with a forge warning."""
    out_dir, data = _run_degraded_list_refresh(tmp_path, monkeypatch)

    assert [p["number"] for p in data["prs"]] == [101]
    assert data["prs"][0]["title"] == "Healthy open PR"
    assert data["prs"][0]["stale"] is True
    assert data["prs"][0]["ready_for_user"] is False
    assert data["summary"]["ready_for_user"] == 0
    assert [m["number"] for m in data["merged"]] == [99]
    assert data["no_pr"] == []
    assert data["stale"] is True
    assert "API rate limit exceeded" in data["forge_warning"]
    monkeypatch.setattr(sp_verify, "_authored_open_prs", lambda _repo, _path: {101})
    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/degraded"]) == 0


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


def _run_usage_sidebar_node_check(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scenario_js: str) -> None:
    """Render statuspage HTML, verify invariants, and execute a focused Node VM check."""
    payload = _make_payload("acme/usage-nested", [], ai_reviewer="off")
    rendered, verify_rc = _render_and_verify(monkeypatch, tmp_path / "out-usage", payload)
    assert verify_rc == 0

    script_file = tmp_path / "statuspage-script.js"
    script_file.write_text(rendered.split("<script>", 1)[1].rsplit("</script>", 1)[0], encoding="utf-8")
    harness = (
        r"""
const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const scriptSrc = fs.readFileSync(process.argv[1], "utf8");

function runWithStorage(storeMap, opts) {
  let treeHtml = "";
  let focusedKey = null;
  let activeEl = null;
  const listEl = {
    get innerHTML() { return treeHtml; },
    set innerHTML(v) { treeHtml = String(v); },
    querySelectorAll(sel) {
      if (sel !== "[data-usage-peer-toggle]") return [];
      const matches = [];
      const re = /data-usage-peer-toggle="([^"]+)"/g;
      let m;
      while ((m = re.exec(treeHtml)) !== null) {
        const key = m[1];
        matches.push({
          getAttribute: (a) => (a === "data-usage-peer-toggle" ? key : null),
          focus: () => { focusedKey = key; },
        });
      }
      return matches;
    },
  };
  const filterWrap = { style: {} };
  const byId = { "usage-tree-list": listEl, "usage-tree-filter-wrap": filterWrap };
  const localStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => { storeMap.set(k, String(v)); },
    removeItem: (k) => { storeMap.delete(k); },
  };
  const clickListeners = [];
  const doc = {
    get activeElement() { return activeEl; },
    getElementById: (id) => byId[id] || null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => { if (ev === "click") clickListeners.push(fn); },
    documentElement: { setAttribute: () => {}, getAttribute: () => null },
  };
  const ctx = vm.createContext({
    console, URLSearchParams, Date, Math, JSON, Set, Map, Array, Number, String, Boolean, Object,
    encodeURIComponent, decodeURIComponent, localStorage,
    window: {
      location: { search: (opts && opts.search) || "", pathname: "/", hostname: "127.0.0.1" },
      addEventListener: () => {},
    },
    history: { replaceState: () => {}, pushState: () => {} },
    Element: class FakeElement {},
    document: doc,
    fetch: (opts && opts.fetch) || (() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
    setTimeout: () => 0, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    queueMicrotask: () => {},
  });
  vm.runInContext(scriptSrc, ctx);
  const togglePeerGroup = async (groupKey, { focused = false } = {}) => {
    const attrGetter = { getAttribute: (a) => (a === "data-usage-peer-toggle" ? groupKey : null) };
    const fakeTarget = Object.assign(new ctx.Element(), {
      closest: (sel) => (sel === "[data-usage-peer-toggle]" ? attrGetter : null),
    });
    activeEl = focused ? attrGetter : null;
    for (const fn of clickListeners) {
      await fn({ target: fakeTarget });
    }
  };
  return { ctx, getTreeHtml: () => treeHtml, getFocusedKey: () => focusedKey, togglePeerGroup };
}

const sampleUsage = {
  projects: [{
    project_key: "/workspace/pi-config",
    project_name: "pi-config",
    cost_usd: 2.0,
    sessions: [
      {
        session_key: "main-1#aaa", session_id: "main-1", session_name: "Main LLM",
        cost_usd: 1.0, is_peer: false, parent_session_id: "",
      },
      {
        session_key: "peer-a#bbb", session_id: "peer-a", session_name: "peer:feat-1778",
        cost_usd: 0.4, is_peer: true, parent_session_id: "main-1",
      },
      {
        session_key: "peer-b#ccc", session_id: "peer-b", session_name: "peer:feat-1779",
        cost_usd: 0.3, is_peer: true, parent_session_id: "main-1",
      },
      {
        session_key: "peer-orphan#ddd", session_id: "peer-orphan", session_name: "peer:solo",
        cost_usd: 0.3, is_peer: true, parent_session_id: "missing-parent",
      },
    ],
  }],
};

(async () => {
"""
        + scenario_js
        + "\n})().catch((err) => { console.error(err); process.exit(1); });"
    )
    proc = subprocess.run(
        ["node", "-e", harness, str(script_file)], capture_output=True, text=True, check=False, timeout=20
    )
    assert proc.returncode == 0, f"node harness failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"


def test_usage_sidebar_surfaces_remote_machine_attribution(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Remote native / remote Podman sessions show hub-stamped machine attribution."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const storage = new Map([["work-status-usage-expanded-projects", JSON.stringify(["/workspace/pi-config"])]]);
  sampleUsage.projects[0].sessions[0].machine = "host-a";
  sampleUsage.projects[0].sessions[0].remote = false;
  sampleUsage.projects[0].sessions[1].machine = "test-host";
  sampleUsage.projects[0].sessions[1].remote = true;
  const inst = runWithStorage(storage, { search: "" });
  vm.runInContext('expandedUsagePeerGroups.add(usageParentPeersKey("/workspace/pi-config", "main-1"));', inst.ctx);
  vm.runInContext("usageData = " + JSON.stringify(sampleUsage) + "; renderUsageSidebarTree(usageData);", inst.ctx);
  const html = inst.getTreeHtml();
  assert.ok(html.includes('data-usage-machine="test-host"'));
  assert.ok(html.includes('data-usage-remote="1"'));
  assert.ok(html.includes("remote · test-host"));
  assert.ok(html.includes("local · host-a"));
""",
    )


def test_usage_sidebar_nests_peers_collapsed_by_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Nested peer sub-trees render collapsed by default under their owning main session."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const storage = new Map([["work-status-usage-expanded-projects", JSON.stringify(["/workspace/pi-config"])]]);
  const inst = runWithStorage(storage);
  inst.ctx.hydratePersistedTreeStates();
  inst.ctx.renderUsageSidebarTree(sampleUsage);
  const html = inst.getTreeHtml();
  assert.ok(html.includes("Main LLM"));
  assert.ok(html.includes("2 peers"));
  assert.ok(!html.includes("peer:feat-1778"));
""",
    )


def test_usage_sidebar_groups_orphan_peers_collapsed_by_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Orphan peers render under a collapsed Peers (N) fallback group by default."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const storage = new Map([["work-status-usage-expanded-projects", JSON.stringify(["/workspace/pi-config"])]]);
  const inst = runWithStorage(storage);
  inst.ctx.hydratePersistedTreeStates();
  inst.ctx.renderUsageSidebarTree(sampleUsage);
  const html = inst.getTreeHtml();
  assert.ok(html.includes("Peers (1)"));
  assert.ok(!html.includes("peer:solo"));
""",
    )


def test_usage_sidebar_persists_expanded_peer_group_across_reload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Expanding a parent or orphan peer group persists in localStorage across reload."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const storage = new Map([["work-status-usage-expanded-projects", JSON.stringify(["/workspace/pi-config"])]]);
  const first = runWithStorage(storage);
  first.ctx.hydratePersistedTreeStates();
  vm.runInContext("usageData = " + JSON.stringify(sampleUsage) + ";", first.ctx);
  first.ctx.renderUsageSidebarTree(sampleUsage);
  const parentKey = first.ctx.usageParentPeersKey("/workspace/pi-config", "main-1");
  await first.togglePeerGroup(parentKey);
  assert.ok(first.getTreeHtml().includes("peer:feat-1778"));

  const reloaded = runWithStorage(storage);
  reloaded.ctx.hydratePersistedTreeStates();
  reloaded.ctx.renderUsageSidebarTree(sampleUsage);
  const html = reloaded.getTreeHtml();
  assert.ok(html.includes("peer:feat-1778"));
  assert.ok(html.includes('data-usage-nested-under="main-1#aaa"'));
  assert.ok(!html.includes("peer:solo"));
""",
    )


def test_usage_sidebar_auto_expands_selected_peer_after_initial_fetch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cold Status Page deep link to a peer opens its owning peer group once usageData arrives."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const storage = new Map();
  const deepSearch = "?view=usage&project=%2Fworkspace%2Fpi-config&session=peer-a%23bbb";
  const inst = runWithStorage(storage, {
    search: deepSearch,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(sampleUsage) }),
  });
  inst.ctx.applyUrlAndStorageState(false);
  await inst.ctx.fetchUsage(false);
  const html = inst.getTreeHtml();
  assert.ok(html.includes("peer:feat-1778"));
  assert.ok(!html.includes("peer:solo"));
""",
    )


def test_usage_sidebar_restores_focus_after_peer_toggle_rerender(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Activating a focused peer toggle restores keyboard focus to the replacement button."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const storage = new Map([["work-status-usage-expanded-projects", JSON.stringify(["/workspace/pi-config"])]]);
  const inst = runWithStorage(storage);
  inst.ctx.hydratePersistedTreeStates();
  vm.runInContext("usageData = " + JSON.stringify(sampleUsage) + ";", inst.ctx);
  inst.ctx.renderUsageSidebarTree(sampleUsage);
  const orphanKey = inst.ctx.usageOrphanPeersKey("/workspace/pi-config");
  await inst.togglePeerGroup(orphanKey, { focused: true });
  assert.equal(inst.getFocusedKey(), orphanKey);
  assert.ok(inst.getTreeHtml().includes("peer:solo"));
""",
    )


def test_usage_sidebar_keeps_peer_under_canonical_copy_for_duplicate_parent_uuid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Duplicate main session UUIDs attach peers deterministically by session_key regardless of spend order."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const dupUsage = {
    projects: [{
      project_key: "/workspace/pi-config",
      project_name: "pi-config",
      cost_usd: 6.3,
      sessions: [
        {
          session_key: "dup#zzzz", session_id: "dup", session_name: "Copy Z",
          cost_usd: 5.0, is_peer: false, parent_session_id: "",
        },
        {
          session_key: "dup#aaaa", session_id: "dup", session_name: "Copy A",
          cost_usd: 1.0, is_peer: false, parent_session_id: "",
        },
        {
          session_key: "peer#1111", session_id: "peer-1", session_name: "peer:child",
          cost_usd: 0.3, is_peer: true, parent_session_id: "dup",
        },
      ],
    }],
  };
  const storage = new Map();
  const inst = runWithStorage(storage);
  const grouped = inst.ctx.groupUsageProjectSessions(dupUsage.projects[0].sessions);
  const copyA = grouped.nodes.find((n) => n.session.session_key === "dup#aaaa");
  const copyZ = grouped.nodes.find((n) => n.session.session_key === "dup#zzzz");
  assert.equal(copyA.peers.length, 1);
  assert.equal(copyZ.peers.length, 0);
""",
    )


def test_usage_sidebar_preserves_manual_collapse_on_refresh(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Refreshing Usage does not reopen a manually collapsed tree or project."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const storage = new Map();
  const deepSearch = "?view=usage&project=%2Fworkspace%2Fpi-config&session=peer-a%23bbb";
  const inst = runWithStorage(storage, {
    search: deepSearch,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(sampleUsage) }),
  });
  inst.ctx.applyUrlAndStorageState(false);
  await inst.ctx.fetchUsage(false);
  assert.equal(storage.get("work-status-usage-tree-open"), "1");

  // User manually collapses outer Usage tree and clicks Refresh
  vm.runInContext("usageTreeOpen = false;", inst.ctx);
  storage.set("work-status-usage-tree-open", "0");
  await inst.ctx.fetchUsage(true);
  assert.equal(storage.get("work-status-usage-tree-open"), "0");
""",
    )


def test_usage_sidebar_opens_orphan_group_when_date_filter_hides_parent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Changing date range so a selected peer's parent vanishes auto-opens the orphan Peers group."""
    _run_usage_sidebar_node_check(
        tmp_path,
        monkeypatch,
        """
  const storage = new Map();
  const withoutParent = {
    projects: [{
      ...sampleUsage.projects[0],
      sessions: sampleUsage.projects[0].sessions.filter((s) => s.session_id !== "main-1"),
    }],
  };
  let hideParent = false;
  const deepSearch = "?view=usage&project=%2Fworkspace%2Fpi-config&session=peer-a%23bbb";
  const inst = runWithStorage(storage, {
    search: deepSearch,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(hideParent ? withoutParent : sampleUsage) }),
  });
  inst.ctx.applyUrlAndStorageState(false);
  await inst.ctx.fetchUsage(false);
  assert.ok(inst.getTreeHtml().includes('data-usage-nested-under="main-1#aaa"'));

  // Subsequent fetch filters out main-1: peer-a moves to orphan group, which must auto-open
  hideParent = true;
  await inst.ctx.fetchUsage(true);
  const html = inst.getTreeHtml();
  assert.ok(html.includes('data-usage-nested-under-project="/workspace/pi-config"'));
  assert.ok(html.includes("peer:feat-1778"));
""",
    )


# ── Issue #1823: Per-PR Stage & Deployed Chips ────────────────────────────


def _git_run(repo_dir: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test Bot",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test Bot",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), *args],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    return proc.stdout.strip()


def _commit_on_branch(repo_dir: Path, branch: str, filename: str, content: str, *, base: str = "main") -> str:
    _git_run(repo_dir, "checkout", "-B", branch, base)
    (repo_dir / filename).write_text(content, encoding="utf-8")
    _git_run(repo_dir, "add", filename)
    _git_run(repo_dir, "commit", "-m", f"update {filename} on {branch}")
    sha = _git_run(repo_dir, "rev-parse", "HEAD")
    _git_run(repo_dir, "checkout", "main")
    return sha


def _stage_payload(
    prs: list[dict[str, Any]],
    stage_data: dict[str, Any] | None,
    *,
    no_pr: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    payload = _make_payload("acme/stage-repo", prs)
    stage_active = bool(isinstance(stage_data, dict) and stage_data.get("available"))
    payload["gates"]["stage_branch"] = str(stage_data.get("branch") or "") if stage_active and stage_data else ""
    payload["gates"]["stage_active"] = stage_active
    payload["stage"] = stage_data
    if no_pr is not None:
        payload["no_pr"] = no_pr
    return payload


def test_stage_status_marks_pr_head_in_stage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    pr_sha = _commit_on_branch(repo_dir, "feat/in-stage", "a.txt", "in stage\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/in-stage", "-m", "merge feat/in-stage")
    _git_run(repo_dir, "checkout", "main")

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(10, branch="feat/in-stage", head=pr_sha, head_short=pr_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["branch"] == "stage"
    assert pr["stage_status"]["in_stage"] is True

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert '<span class="pill yes"' in rendered
    assert ">in stage</span>" in rendered


def test_stage_status_marks_pr_head_not_in_stage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    pr_sha = _commit_on_branch(repo_dir, "feat/not-in-stage", "b.txt", "not merged\n")

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(11, branch="feat/not-in-stage", head=pr_sha, head_short=pr_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">not in stage</span>" in rendered


def test_stage_status_marks_pr_head_deployed_when_ancestor_of_deployed_sha(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    pr_sha = _commit_on_branch(repo_dir, "feat/dep", "c.txt", "deployed\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/dep", "-m", "merge feat/dep")
    stage_head = _git_run(repo_dir, "rev-parse", "HEAD")
    _git_run(repo_dir, "checkout", "main")

    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": stage_head, "branch": "stage", "deployed_at": "2026-05-01T12:00:00Z"}),
        encoding="utf-8",
    )
    pr = _make_pr_stub(12, branch="feat/dep", head=pr_sha, head_short=pr_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["deployed"] is True
    assert pr["stage_status"]["deployed_sha"] == stage_head[:8]
    assert pr["stage_status"]["deployed_at"] == "2026-05-01T12:00:00Z"
    assert stage_data["deployed"]["matches_stage_head"] is True

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">deployed</span>" in rendered
    assert f"Deployed {stage_head[:8]} at 2026-05-01T12:00:00Z" in rendered


def test_stage_status_marks_pr_in_stage_not_latest_after_new_commit_pushed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    v1_sha = _commit_on_branch(repo_dir, "feat/stale-stage", "d.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/stale-stage", "-m", "merge v1")
    v2_sha = _commit_on_branch(repo_dir, "feat/stale-stage", "d.txt", "v2\n", base=v1_sha)

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(13, branch="feat/stale-stage", head=v2_sha, head_short=v2_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "stale"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">in stage: behind</span>" in rendered


def test_stage_status_marks_pr_deployed_not_latest_after_new_commit_pushed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    v1_sha = _commit_on_branch(repo_dir, "feat/stale-dep", "d.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/stale-dep", "-m", "merge v1")
    deployed_stage_head = _git_run(repo_dir, "rev-parse", "HEAD")
    v2_sha = _commit_on_branch(repo_dir, "feat/stale-dep", "d.txt", "v2\n", base=v1_sha)

    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": deployed_stage_head, "branch": "stage", "deployed_at": "2026-05-01T11:00:00Z"}),
        encoding="utf-8",
    )
    pr = _make_pr_stub(13, branch="feat/stale-dep", head=v2_sha, head_short=v2_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["deployed"] is False
    assert pr["stage_status"]["deploy_state"] == "stale"
    assert pr["stage_status"]["deployed_sha"] == deployed_stage_head[:8]

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">deployed: behind</span>" in rendered


def test_stage_status_handles_missing_deployed_json(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    out = tmp_path / "out"
    out.mkdir()

    pr = _make_pr_stub(14, branch="feat/no-deploy", head=head, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["deployed"] is False
    assert pr["stage_status"]["deployed_sha"] == ""
    assert stage_data["deployed"]["matches_stage_head"] is False

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert '<span class="pill mute" title="No valid local deploy recorded' in rendered
    assert ">not deployed</span>" in rendered


def test_stage_status_handles_corrupt_deployed_json(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text("{not-valid-json", encoding="utf-8")

    pr = _make_pr_stub(15, branch="feat/corrupt-deploy", head=head, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["deployed"] is False
    assert pr["stage_status"]["deployed_sha"] == ""

    _rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0


def test_stage_status_handles_unresolvable_deployed_sha(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": "deadbeef" * 5, "branch": "stage", "deployed_at": "2026-05-01T10:00:00Z"}),
        encoding="utf-8",
    )

    pr = _make_pr_stub(16, branch="feat/missing-sha", head=head, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["deployed"] is False
    assert pr["stage_status"]["deployed_sha"] == ""
    assert stage_data["deployed"]["sha"] == ""


def test_stage_chips_omitted_when_stage_branch_absent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out = tmp_path / "out"
    out.mkdir()

    pr = _make_pr_stub(17, branch="feat/no-stage", head=head, head_short=head[:8], stage_status=None)
    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], None))

    assert rc == 0
    assert ">in stage</span>" not in rendered
    assert ">not in stage</span>" not in rendered
    assert ">deployed</span>" not in rendered
    assert ">not deployed</span>" not in rendered


def test_verify_statuspage_fails_when_stage_chip_mismatches_status_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    out = tmp_path / "out"
    out.mkdir()

    pr = _make_pr_stub(18, branch="feat/mismatch", head=head, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")
    payload = _stage_payload([pr], stage_data)
    _rendered, rc_ok = _render_and_verify(monkeypatch, out, payload)
    assert rc_ok == 0

    payload["prs"][0]["stage_status"]["in_stage"] = False
    (out / "status.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    assert sp_verify.main(["--out", str(out), "--repo", "acme/stage-repo"]) == 1


def test_verify_statuspage_fails_when_stage_chips_present_without_active_stage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)
    out = tmp_path / "out"
    out.mkdir()

    pr = _make_pr_stub(
        19,
        branch="feat/stray-stage",
        head=head,
        head_short=head[:8],
        stage_status={
            "branch": "stage",
            "in_stage": True,
            "deployed": False,
            "deployed_sha": "",
            "deployed_at": "",
        },
    )
    _rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], None))
    assert rc == 1


def test_statuspage_server_fingerprint_tracks_deployed_json(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    out = tmp_path / "out"
    out.mkdir()

    fp_before = sp_srv.compute_local_fingerprint(repo_dir, out)
    (out / "deployed.json").write_text('{"sha":"1234567"}\n', encoding="utf-8")
    fp_after = sp_srv.compute_local_fingerprint(repo_dir, out)
    assert fp_before != fp_after


def test_deploy_all_writes_atomic_deployed_json_to_main_repo_root(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    worktree_dir = tmp_path / "wt-stage"
    _git_run(repo_dir, "worktree", "add", str(worktree_dir), "stage")

    dev_dir = worktree_dir / "development"
    dev_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(REPO_ROOT / "development" / "deploy-all.sh", dev_dir / "deploy-all.sh")
    for sub in (
        "deploy-python.sh",
        "deploy-agents.sh",
        "deploy-prompts.sh",
        "deploy-rules.sh",
        "deploy-skills.sh",
        "deploy-extensions.sh",
        "deploy-pidash.sh",
        "deploy-pidiff.sh",
    ):
        stub = dev_dir / sub
        stub.write_text("#!/bin/bash\nexit 0\n", encoding="utf-8")
        stub.chmod(0o755)

    fake_home = tmp_path / "home"
    pkg_dir = fake_home / ".pi" / "agent" / "npm" / "node_modules" / "pi-orchestrator-config"
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "package.json").write_text('{"name":"pi-orchestrator-config"}\n', encoding="utf-8")

    env = {
        **os.environ,
        "HOME": str(fake_home),
        "XDG_CONFIG_HOME": str(fake_home / ".config"),
        "GIT_CONFIG_GLOBAL": str(fake_home / ".gitconfig"),
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    proc = subprocess.run(
        ["bash", str(dev_dir / "deploy-all.sh")],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    assert "Deploy stamp written" in proc.stdout

    stamp_path = repo_dir / ".pi" / "tmp" / "statuspage" / "deployed.json"
    assert stamp_path.is_file()
    stamp = json.loads(stamp_path.read_text(encoding="utf-8"))
    assert stamp["sha"] == head
    assert stamp["branch"] == "stage"
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", stamp["deployed_at"])


def _setup_stub_deploy_all(
    tmp_path: Path,
    *,
    fail_script: str | None = None,
) -> tuple[Path, Path, dict[str, str]]:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    dev_dir = repo_dir / "development"
    dev_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(REPO_ROOT / "development" / "deploy-all.sh", dev_dir / "deploy-all.sh")
    for sub in (
        "deploy-python.sh",
        "deploy-agents.sh",
        "deploy-prompts.sh",
        "deploy-rules.sh",
        "deploy-skills.sh",
        "deploy-extensions.sh",
        "deploy-pidash.sh",
        "deploy-pidiff.sh",
    ):
        stub = dev_dir / sub
        rc = 1 if sub == fail_script else 0
        stub.write_text(f"#!/bin/bash\nexit {rc}\n", encoding="utf-8")
        stub.chmod(0o755)
    fake_home = tmp_path / "home"
    pkg_dir = fake_home / ".pi" / "agent" / "npm" / "node_modules" / "pi-orchestrator-config"
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "package.json").write_text('{"name":"pi-orchestrator-config"}\n', encoding="utf-8")
    env = {
        **os.environ,
        "HOME": str(fake_home),
        "XDG_CONFIG_HOME": str(fake_home / ".config"),
        "GIT_CONFIG_GLOBAL": str(fake_home / ".gitconfig"),
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    return repo_dir, dev_dir / "deploy-all.sh", env


def test_deploy_all_clears_stale_deployed_json_on_partial_failure(tmp_path: Path) -> None:
    repo_dir, script, env = _setup_stub_deploy_all(tmp_path, fail_script="deploy-pidash.sh")
    stamp_path = repo_dir / ".pi" / "tmp" / "statuspage" / "deployed.json"
    stamp_path.parent.mkdir(parents=True, exist_ok=True)
    stamp_path.write_text(
        '{"sha":"oldsha12","branch":"stage","deployed_at":"2026-01-01T00:00:00Z"}\n',
        encoding="utf-8",
    )

    proc = subprocess.run(["bash", str(script)], check=False, capture_output=True, text=True, env=env)
    assert proc.returncode != 0
    assert not stamp_path.exists()


def test_deploy_all_writes_reload_flag_when_stamp_write_fails(tmp_path: Path) -> None:
    repo_dir, script, env = _setup_stub_deploy_all(tmp_path)
    blocker = repo_dir / ".pi" / "tmp" / "statuspage"
    blocker.parent.mkdir(parents=True, exist_ok=True)
    blocker.write_text("file blocking mkdir\n", encoding="utf-8")

    proc = subprocess.run(["bash", str(script)], check=False, capture_output=True, text=True, env=env)
    assert proc.returncode == 0
    assert "failed to write deploy stamp" in proc.stderr
    assert (repo_dir / ".pi" / "run" / "reload.flag").is_file()


def test_stage_status_marks_stage_head_deployed_when_descendant_commit_deployed(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    stage_head = _git_run(repo_dir, "rev-parse", "stage")
    later_sha = _commit_on_branch(repo_dir, "feat/later", "later.txt", "later\n", base=stage_head)

    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": later_sha, "branch": "feat/later", "deployed_at": "2026-05-02T00:00:00Z"}),
        encoding="utf-8",
    )
    stage_data = sp.collect_stage(str(repo_dir), out, [], stage_branch="stage")
    assert stage_data["deployed"]["matches_stage_head"] is True


def test_stage_status_marks_unfetched_pr_head_not_in_stage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    out = tmp_path / "out"
    out.mkdir()
    unfetched_sha = "abcdef0123456789abcdef0123456789abcdef01"  # pragma: allowlist secret
    pr = _make_pr_stub(20, branch="feat/unfetched", head=unfetched_sha, head_short=unfetched_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert stage_data["prs"][0]["in_stage"] is False

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">not in stage</span>" in rendered
    assert ">stage: ?</span>" not in rendered


def test_stage_status_marks_unfetched_pr_head_not_deployed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": head, "branch": "stage", "deployed_at": "2026-05-02T00:00:00Z"}),
        encoding="utf-8",
    )
    unfetched_sha = "abcdef0123456789abcdef0123456789abcdef01"  # pragma: allowlist secret
    pr = _make_pr_stub(23, branch="feat/unfetched-dep", head=unfetched_sha, head_short=unfetched_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["deployed"] is False
    assert stage_data["prs"][0]["deployed"] is False

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">not deployed</span>" in rendered
    assert ">deploy: ?</span>" not in rendered


def test_stage_status_marks_pr_deployed_unknown_on_git_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": head, "branch": "stage", "deployed_at": "2026-05-02T00:00:00Z"}),
        encoding="utf-8",
    )
    real_run = sp.run

    def flaky_run(
        cmd: list[str],
        timeout: int = 120,
        stdin: str | None = None,
        cwd: str | None = None,
    ) -> tuple[int, str, str]:
        if "merge-base" in cmd and "--is-ancestor" in cmd:
            return 1, "", "TimeoutExpired: git merge-base timed out"
        return real_run(cmd, timeout=timeout, stdin=stdin, cwd=cwd)

    monkeypatch.setattr(sp, "run", flaky_run)
    pr = _make_pr_stub(24, branch="feat/git-error", head=head, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is None
    assert pr["stage_status"]["deployed"] is None

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">stage: ?</span>" in rendered
    assert ">deploy: ?</span>" in rendered


def test_stage_status_falls_back_to_main_repo_deployed_json_for_custom_out_dir(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)
    default_stamp = repo_dir / ".pi" / "tmp" / "statuspage" / "deployed.json"
    default_stamp.parent.mkdir(parents=True, exist_ok=True)
    default_stamp.write_text(
        json.dumps({"sha": head, "branch": "stage", "deployed_at": "2026-05-02T01:00:00Z"}),
        encoding="utf-8",
    )
    custom_out = tmp_path / "custom-out"
    custom_out.mkdir()
    pr = _make_pr_stub(21, branch="feat/custom-out", head=head, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), custom_out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["deployed"] is True
    assert pr["stage_status"]["deployed_sha"] == head[:8]
    assert stage_data["deployed"]["matches_stage_head"] is True


def test_statuspage_server_fingerprint_tracks_repo_default_deployed_json_for_custom_out_dir(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    custom_out = tmp_path / "custom-out"
    custom_out.mkdir()

    fp_before = sp_srv.compute_local_fingerprint(repo_dir, custom_out)
    default_stamp = repo_dir / ".pi" / "tmp" / "statuspage" / "deployed.json"
    default_stamp.parent.mkdir(parents=True, exist_ok=True)
    default_stamp.write_text('{"sha":"1234567"}\n', encoding="utf-8")
    fp_after = sp_srv.compute_local_fingerprint(repo_dir, custom_out)
    assert fp_before != fp_after


def test_verify_statuspage_handles_emoji_stage_branch_near_pill_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    emoji_branch = "🚀" + "a" * 44
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True, stage_name=emoji_branch)
    out = tmp_path / "out"
    out.mkdir()

    pr = _make_pr_stub(22, branch="feat/emoji-stage", head=head, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch=emoji_branch)
    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert f"in {emoji_branch[:42]}…" in rendered


def test_stage_status_marks_pr_in_stage_not_latest_for_unfetched_head_matching_local_branch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    _commit_on_branch(repo_dir, "feat/remote-push", "r.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/remote-push", "-m", "Merge branch 'feat/remote-push' into stage")
    _git_run(repo_dir, "checkout", "main")

    out = tmp_path / "out"
    out.mkdir()
    unfetched_v2 = "fedcba9876543210fedcba9876543210fedcba98"  # pragma: allowlist secret
    pr = _make_pr_stub(25, branch="feat/remote-push", head=unfetched_v2, head_short=unfetched_v2[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "stale"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">in stage: behind</span>" in rendered


def test_stage_status_marks_pr_in_stage_not_latest_after_rebase_via_merge_subject(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    _commit_on_branch(repo_dir, "feat/rebased", "rb.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/rebased", "-m", "Merge branch 'feat/rebased' into stage")
    # Advance main and rewrite feat/rebased onto new main so no commit SHA overlaps with stage.
    new_main = _commit_on_branch(repo_dir, "main", "base.txt", "main v2\n")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/main", new_main)
    rebased_sha = _commit_on_branch(repo_dir, "feat/rebased", "rb.txt", "v1 rebased\n", base="main")

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(26, branch="feat/rebased", head=rebased_sha, head_short=rebased_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "stale"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">in stage: behind</span>" in rendered


def test_stage_status_does_not_false_match_prefix_branch_in_merge_subject(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    _commit_on_branch(repo_dir, "feat/foo-bar", "fb.txt", "foo-bar\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/foo-bar", "-m", "Merge branch 'feat/foo-bar' into stage")
    foo_sha = _commit_on_branch(repo_dir, "feat/foo", "f.txt", "foo\n")

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(27, branch="feat/foo", head=foo_sha, head_short=foo_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "absent"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">not in stage</span>" in rendered


def test_stage_status_marks_unmerged_pr_absent_not_deployed_when_stage_deployed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    _commit_on_branch(repo_dir, "feat/other", "o.txt", "other\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/other", "-m", "Merge branch 'feat/other' into stage")
    stage_head = _git_run(repo_dir, "rev-parse", "HEAD")
    unmerged_sha = _commit_on_branch(repo_dir, "feat/unmerged", "u.txt", "unmerged\n")

    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": stage_head, "branch": "stage", "deployed_at": "2026-05-02T02:00:00Z"}),
        encoding="utf-8",
    )
    pr = _make_pr_stub(28, branch="feat/unmerged", head=unmerged_sha, head_short=unmerged_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["deployed"] is False
    assert pr["stage_status"]["deploy_state"] == "absent"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert '<span class="pill warn" title="Deployed ' in rendered
    assert ">not deployed</span>" in rendered


def test_deploy_all_does_not_publish_empty_deployed_json_when_uv_fails(tmp_path: Path) -> None:
    repo_dir, script, env = _setup_stub_deploy_all(tmp_path)
    fake_bin = tmp_path / "fake-bin"
    fake_bin.mkdir()
    bad_uv = fake_bin / "uv"
    bad_uv.write_text("#!/bin/bash\nexit 1\n", encoding="utf-8")
    bad_uv.chmod(0o755)
    env = {**env, "PATH": f"{fake_bin}:{env.get('PATH', '')}"}

    proc = subprocess.run(["bash", str(script)], check=False, capture_output=True, text=True, env=env)
    assert proc.returncode == 0
    assert "failed to write deploy stamp" in proc.stderr
    assert not (repo_dir / ".pi" / "tmp" / "statuspage" / "deployed.json").exists()
    assert (repo_dir / ".pi" / "run" / "reload.flag").is_file()


def test_stage_status_marks_pr_branched_from_stage_as_absent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    _commit_on_branch(repo_dir, "feat/merged-other", "other.txt", "other\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/merged-other", "-m", "Merge branch 'feat/merged-other' into stage")
    stage_head = _git_run(repo_dir, "rev-parse", "HEAD")
    pr_sha = _commit_on_branch(repo_dir, "feat/from-stage", "fs.txt", "new\n", base=stage_head)

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(29, branch="feat/from-stage", head=pr_sha, head_short=pr_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "absent"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">not in stage</span>" in rendered


def test_stage_status_marks_pr_merging_stage_into_itself_as_absent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    _commit_on_branch(repo_dir, "feat/merged-other", "other.txt", "other\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/merged-other", "-m", "Merge branch 'feat/merged-other' into stage")
    _commit_on_branch(repo_dir, "feat/pulls-stage", "ps.txt", "mine\n")
    _git_run(repo_dir, "checkout", "feat/pulls-stage")
    _git_run(repo_dir, "merge", "--no-ff", "stage", "-m", "Merge branch 'stage' into feat/pulls-stage")
    pr_sha = _git_run(repo_dir, "rev-parse", "HEAD")
    _git_run(repo_dir, "checkout", "main")

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(30, branch="feat/pulls-stage", head=pr_sha, head_short=pr_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "absent"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">not in stage</span>" in rendered


def test_stage_status_detects_behind_after_earlier_integration_reaches_main(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    v1_sha = _commit_on_branch(repo_dir, "feat/early-merge", "e.txt", "v1\n")
    _git_run(repo_dir, "checkout", "main")
    _git_run(repo_dir, "merge", "--no-ff", "feat/early-merge", "-m", "Merge branch 'feat/early-merge' into main")
    new_main = _git_run(repo_dir, "rev-parse", "HEAD")
    _git_run(repo_dir, "update-ref", "refs/remotes/origin/main", new_main)
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--ff-only", "main")
    v2_sha = _commit_on_branch(repo_dir, "feat/early-merge", "e.txt", "v2\n", base=v1_sha)

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(31, branch="feat/early-merge", head=v2_sha, head_short=v2_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "stale"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">in stage: behind</span>" in rendered


def test_stage_status_marks_fast_forwarded_pr_behind_after_new_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    v1_sha = _commit_on_branch(repo_dir, "feat/ff-pr", "ff.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--ff-only", "feat/ff-pr")
    stage_head = _git_run(repo_dir, "rev-parse", "HEAD")
    v2_sha = _commit_on_branch(repo_dir, "feat/ff-pr", "ff.txt", "v2\n", base=v1_sha)

    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": stage_head, "branch": "stage", "deployed_at": "2026-05-02T03:00:00Z"}),
        encoding="utf-8",
    )
    pr = _make_pr_stub(32, branch="feat/ff-pr", head=v2_sha, head_short=v2_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "stale"
    assert pr["stage_status"]["deployed"] is False
    assert pr["stage_status"]["deploy_state"] == "stale"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">in stage: behind</span>" in rendered
    assert ">deployed: behind</span>" in rendered


def test_stage_status_ignores_dropped_fast_forward_after_stage_reset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    v1_sha = _commit_on_branch(repo_dir, "feat/ff-drop", "ffd.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--ff-only", "feat/ff-drop")
    _git_run(repo_dir, "reset", "--hard", "origin/main")
    _git_run(repo_dir, "checkout", "main")

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(33, branch="feat/ff-drop", head=v1_sha, head_short=v1_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "absent"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">not in stage</span>" in rendered


def test_stage_status_ignores_branch_reset_reflog_at_base(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    # Put a non-base commit on stage so base_ref..stage is non-empty and the reflog scan executes,
    # then record a `reset: moving to feat/unmerged` reflog entry at that shared non-base commit.
    shared_sha = _commit_on_branch(repo_dir, "stage", "stage_only.txt", "stage commit\n")
    _git_run(repo_dir, "branch", "feat/unmerged", shared_sha)
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "reset", "--hard", "feat/unmerged")
    pr_sha = _commit_on_branch(repo_dir, "feat/unmerged", "unm.txt", "only on pr\n", base=shared_sha)

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(34, branch="feat/unmerged", head=pr_sha, head_short=pr_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [pr], stage_branch="stage")

    assert pr["stage_status"] is not None
    assert pr["stage_status"]["in_stage"] is False
    assert pr["stage_status"]["stage_state"] == "absent"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([pr], stage_data))
    assert rc == 0
    assert ">not in stage</span>" in rendered


# ── Qodo PR Comment / CLI Detection & Probe Resilience (#1900) ────────────


def _setup_auto_pr_env(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    head: str | None = None,
    reviews: list[dict[str, Any]] | None = None,
    comments: list[dict[str, Any]] | None = None,
    checks: list[dict[str, Any]] | None = None,
) -> tuple[Path, str, dict[str, Any]]:
    repo_dir = tmp_path / "repo"
    repo_head = _init_git_repo(repo_dir, with_stage=False) if not repo_dir.exists() else head or ""
    effective_head = head or repo_head
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    for k in ("PI_STATUSPAGE_AI_REVIEWER", "PI_STATUSPAGE_E2E_GATE", "PI_STATUSPAGE_STAGE_BRANCH"):
        monkeypatch.delenv(k, raising=False)
    cfg = sp.load_config(repo_dir)

    def fake_gh(args: list[str], cwd: str | None = None) -> Any:
        _ = cwd
        if args[:2] == ["pr", "view"]:
            return {
                "number": 1898,
                "title": "Qodo-reviewed PR without check-runs",
                "url": "https://github.com/acme/repo/pull/1898",
                "headRefName": "feat/qodo-fix",
                "headRefOid": effective_head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "updatedAt": "2026-06-01T00:00:00Z",
                "body": "",
                "state": "OPEN",
                "mergedAt": None,
                "author": {"login": "alice"},
                "mergeCommit": None,
                "reviews": reviews or [],
                "comments": comments or [],
            }
        if args[:2] == ["pr", "checks"]:
            return (
                checks
                if checks is not None
                else [{"name": "ci / test", "state": "SUCCESS", "bucket": "pass", "link": ""}]
            )
        if args[:1] == ["api"]:
            return {"check_runs": []}
        return None

    _patch_gh_json(monkeypatch, fake_gh)
    monkeypatch.setattr(sp, "unresolved_threads", lambda _url: 0)
    return repo_dir, effective_head, cfg


def test_detect_ai_reviewers_uses_qodo_bot_review_without_check_runs(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    assert sp.detect_ai_reviewers(
        str(repo),
        [],
        "auto",
        pr_reviews=[{"author": {"login": "Qodo-Code-Review[bot]"}, "body": "LGTM"}],
    ) == ["qodo"]


def test_detect_ai_reviewers_uses_qodo_bot_comment_without_check_runs(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    assert sp.detect_ai_reviewers(
        str(repo),
        [],
        "auto",
        pr_comments=[{"author": {"login": "qodo-merge-pro"}, "body": "Reviewed"}],
    ) == ["qodo"]


def test_detect_ai_reviewers_uses_review_probe_cli_evidence(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    assert sp.detect_ai_reviewers(
        str(repo),
        [],
        "auto",
        review_probe={"available": True, "approved": True, "reviewed_sha": "abc12345"},
    ) == ["qodo"]


def test_detect_ai_reviewers_ignores_non_bot_comment_with_qodo_markers(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    assert (
        sp.detect_ai_reviewers(
            str(repo),
            [],
            "auto",
            pr_reviews=[{"author": {"login": "alice"}, "body": "PR Reviewer Guide <!-- pr-agent -->"}],
            pr_comments=[
                {"author": {"login": "bob"}, "body": "<h3>Code Review by Qodo</h3>"},
                {"author": {"login": "github-actions"}, "body": "<!-- qodo --> PR Code Suggestions"},
            ],
        )
        == []
    )


def test_pr_report_detects_qodo_from_bot_review_without_check_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir, _head, cfg = _setup_auto_pr_env(
        tmp_path,
        monkeypatch,
        reviews=[{"author": {"login": "qodo-code-review[bot]"}, "body": "Approved"}],
    )
    monkeypatch.setattr(sp, "qodo_review", lambda *_a, **_kw: {"available": False, "error": "timed out"})

    report = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg)

    assert report["ai_reviewer"]["active"] is True
    assert report["ai_reviewer"]["provider"] == "qodo"
    assert report["ai_reviewer"]["providers"] == ["qodo"]
    assert report["qodo"]["provider"] == "qodo"
    assert report["qodo"]["skipped"] is False
    assert report["qodo"]["probe_failed"] is True
    assert report["qodo_verdict"] == "Qodo unavailable"
    assert report["qodo"]["error"] == "Qodo probe unavailable (timed out)"
    assert report["qodo"]["error"] != "AI reviewer inactive"

    rendered, rc = _render_and_verify(
        monkeypatch,
        tmp_path / "out-qodo-failed",
        _make_payload("acme/repo", [report], ai_reviewer="qodo"),
    )
    assert rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert ">Qodo: unavailable</span>" in dom
    assert ">Qodo: skipped</span>" not in dom


def test_pr_report_skip_qodo_surfaces_probe_skipped_status(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir, _head, cfg = _setup_auto_pr_env(tmp_path, monkeypatch)
    probe_called = False

    def fail_if_called(*_a: Any, **_kw: Any) -> dict[str, Any]:
        nonlocal probe_called
        probe_called = True
        return {}

    monkeypatch.setattr(sp, "qodo_review", fail_if_called)

    report = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg, skip_qodo=True)

    assert probe_called is False
    assert report["qodo"]["skipped"] is True
    assert report["qodo"]["probe_failed"] is False
    assert report["qodo"]["error"] == "Qodo probe skipped"
    assert report["qodo"]["provider"] != "off"
    assert report["ai_reviewer"]["provider"] == "unknown"
    assert report["ai_reviewer"]["skipped"] is True
    assert report["ai_reviewer"]["probe_failed"] is False

    rendered, rc = _render_and_verify(
        monkeypatch,
        tmp_path / "out-qodo-skipped",
        _make_payload("acme/repo", [report], ai_reviewer="off"),
    )
    assert rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert ">Qodo probe: skipped</span>" in dom
    assert "<dt>Qodo probe</dt><dd>Qodo probe skipped</dd>" in dom


def test_pr_report_failed_qodo_probe_without_other_signals_surfaces_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir, _head, cfg = _setup_auto_pr_env(tmp_path, monkeypatch)
    monkeypatch.setattr(sp, "qodo_review", lambda *_a, **_kw: {"available": False, "error": "timed out"})

    report = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg)

    assert report["ai_reviewer"]["active"] is False
    assert report["ai_reviewer"]["provider"] == "unknown"
    assert report["ai_reviewer"]["skipped"] is False
    assert report["ai_reviewer"]["probe_failed"] is True
    assert report["qodo"]["skipped"] is False
    assert report["qodo"]["probe_failed"] is True
    assert report["qodo"]["error"] == "Qodo probe unavailable (timed out)"

    rendered, rc = _render_and_verify(
        monkeypatch,
        tmp_path / "out-qodo-probe-failed",
        _make_payload("acme/repo", [report], ai_reviewer="off"),
    )
    assert rc == 0
    dom = rendered.split("<script>", 1)[0]
    assert ">Qodo probe: unavailable</span>" in dom
    assert "<dt>Qodo probe</dt><dd>Qodo probe unavailable (timed out)</dd>" in dom


def test_pr_report_skip_qodo_keeps_qodo_active_from_pr_comments(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir, _head, cfg = _setup_auto_pr_env(
        tmp_path,
        monkeypatch,
        comments=[{"author": {"login": "qodo-code-review[bot]"}, "body": "<h3>Code Review by Qodo</h3>"}],
    )

    report = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg, skip_qodo=True)

    assert report["ai_reviewer"]["active"] is True
    assert report["ai_reviewer"]["provider"] == "qodo"
    assert report["qodo"]["skipped"] is True
    assert report["qodo"]["provider"] == "qodo"
    assert report["qodo"]["error"] == "Qodo probe skipped"


def test_pr_report_transient_probe_failure_preserves_exact_head_qodo_approval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir, head, cfg = _setup_auto_pr_env(tmp_path, monkeypatch)
    monkeypatch.setattr(
        sp,
        "qodo_review",
        lambda *_a, **_kw: {
            "available": True,
            "approved": True,
            "status": "completed",
            "reviewed_sha": head,
            "unresolved": 0,
            "open": 0,
            "total": 2,
            "implemented": 2,
            "dismissed": 0,
            "findings": [{"id": 1, "attribution_status": "implemented"}],
            "coderabbit_comments": [],
            "threads_open": 0,
        },
    )
    prior = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg)
    assert prior["qodo_approved"] is True
    assert prior["ai_reviewer"]["provider"] == "qodo"

    monkeypatch.setattr(sp, "qodo_review", lambda *_a, **_kw: {"available": False, "error": "reviews fetch timed out"})
    report = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg, previous_card=prior)

    assert report["ai_reviewer"]["active"] is True
    assert report["ai_reviewer"]["provider"] == "qodo"
    assert report["qodo_approved"] is True
    assert report["qodo"]["available"] is True
    assert report["qodo"]["preserved"] is True
    assert report["qodo"]["reviewed_sha"] == head
    assert report["ready_for_user"] is True


def test_pr_report_transient_probe_failure_rejects_stale_head_approval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir, old_head, cfg = _setup_auto_pr_env(tmp_path, monkeypatch)
    monkeypatch.setattr(
        sp,
        "qodo_review",
        lambda *_a, **_kw: {
            "available": True,
            "approved": True,
            "status": "completed",
            "reviewed_sha": old_head,
            "unresolved": 0,
            "open": 0,
            "total": 1,
            "implemented": 1,
            "dismissed": 0,
            "findings": [],
            "coderabbit_comments": [],
            "threads_open": 0,
        },
    )
    prior = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg)
    assert prior["qodo_approved"] is True

    new_head = "9" * 40 if old_head != "9" * 40 else "8" * 40
    _setup_auto_pr_env(
        tmp_path,
        monkeypatch,
        head=new_head,
        reviews=[{"author": {"login": "qodo-code-review[bot]"}, "body": "Previous review"}],
    )
    monkeypatch.setattr(sp, "qodo_review", lambda *_a, **_kw: {"available": False, "error": "timeout"})
    report = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg, previous_card=prior)

    assert report["ai_reviewer"]["active"] is True
    assert report["ai_reviewer"]["provider"] == "qodo"
    assert report["qodo_approved"] is False
    assert report["ready_for_user"] is False
    assert report["qodo"]["error"] == "Qodo probe unavailable (timeout)"


def test_pr_report_unreviewed_pr_without_ai_evidence_reports_inactive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir, _head, cfg = _setup_auto_pr_env(tmp_path, monkeypatch)
    monkeypatch.setattr(sp, "qodo_review", lambda *_a, **_kw: _empty_review_probe())

    report = sp.pr_report("acme/repo", 1898, {}, str(repo_dir), cfg=cfg)

    assert report["ai_reviewer"]["active"] is False
    assert report["ai_reviewer"]["provider"] == "off"
    assert report["ai_reviewer"]["providers"] == []
    assert report["qodo"]["provider"] == "off"
    assert report["qodo"]["error"] == "AI reviewer inactive"
    assert report["ready_for_user"] is True


# ── Issue #1901: Per-Worktree (no_pr) Stage & Deployed Chips ──────────────


def _make_no_pr_stub(
    branch: str,
    *,
    head: str = "",
    head_short: str = "",
    pr: int | None = None,
    worktree: str | None = None,
    reason: str = "no PR yet",
    detached: bool = False,
    stage_status: dict[str, Any] | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "branch": branch,
        "head_short": head_short,
        "worktree": worktree if worktree is not None else f".worktrees/{branch.replace('/', '-')}",
        "reason": reason,
        "detached": detached,
        "stage_status": stage_status,
    }
    if head:
        entry["head"] = head
    if pr is not None:
        entry["pr"] = pr
    return entry


def test_no_pr_stage_status_latest_when_merged_into_deployed_stage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    wt_sha = _commit_on_branch(repo_dir, "feat/wt-latest", "wt.txt", "latest\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/wt-latest", "-m", "merge feat/wt-latest")
    stage_head = _git_run(repo_dir, "rev-parse", "HEAD")
    _git_run(repo_dir, "checkout", "main")

    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": stage_head, "branch": "stage", "deployed_at": "2026-05-03T12:00:00Z"}),
        encoding="utf-8",
    )
    wt = _make_no_pr_stub("feat/wt-latest", head_short=wt_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert wt["stage_status"] is not None
    assert wt["stage_status"]["in_stage"] is True
    assert wt["stage_status"]["stage_state"] == "latest"
    assert wt["stage_status"]["deployed"] is True
    assert wt["stage_status"]["deploy_state"] == "latest"
    assert wt["stage_status"]["deployed_sha"] == stage_head[:8]
    assert [entry["branch"] for entry in stage_data["worktrees"]] == ["feat/wt-latest"]

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([], stage_data, no_pr=[wt]))
    assert rc == 0
    row_match = re.search(r'<div class="note wt-row" data-wt-branch="feat/wt-latest">.*?</div>', rendered, re.DOTALL)
    assert row_match is not None
    assert ">in stage</span>" in row_match.group(0)
    assert ">deployed</span>" in row_match.group(0)


def test_no_pr_stage_status_stale_after_new_commit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    v1_sha = _commit_on_branch(repo_dir, "feat/wt-stale", "wt.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/wt-stale", "-m", "merge feat/wt-stale v1")
    stage_head = _git_run(repo_dir, "rev-parse", "HEAD")
    v2_sha = _commit_on_branch(repo_dir, "feat/wt-stale", "wt.txt", "v2\n", base=v1_sha)

    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": stage_head, "branch": "stage", "deployed_at": "2026-05-03T12:00:00Z"}),
        encoding="utf-8",
    )
    wt = _make_no_pr_stub("feat/wt-stale", head_short=v2_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert wt["stage_status"] is not None
    assert wt["stage_status"]["in_stage"] is False
    assert wt["stage_status"]["stage_state"] == "stale"
    assert wt["stage_status"]["deployed"] is False
    assert wt["stage_status"]["deploy_state"] == "stale"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([], stage_data, no_pr=[wt]))
    assert rc == 0
    row_match = re.search(r'<div class="note wt-row" data-wt-branch="feat/wt-stale">.*?</div>', rendered, re.DOTALL)
    assert row_match is not None
    assert ">in stage: behind</span>" in row_match.group(0)
    assert ">deployed: behind</span>" in row_match.group(0)


def test_no_pr_stage_status_absent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    wt_sha = _commit_on_branch(repo_dir, "feat/wt-absent", "wt.txt", "never merged\n")

    out = tmp_path / "out"
    out.mkdir()
    wt = _make_no_pr_stub("feat/wt-absent", head_short=wt_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert wt["stage_status"] is not None
    assert wt["stage_status"]["in_stage"] is False
    assert wt["stage_status"]["stage_state"] == "absent"
    assert wt["stage_status"]["deployed"] is False
    assert wt["stage_status"]["deploy_state"] == "absent"

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([], stage_data, no_pr=[wt]))
    assert rc == 0
    row_match = re.search(r'<div class="note wt-row" data-wt-branch="feat/wt-absent">.*?</div>', rendered, re.DOTALL)
    assert row_match is not None
    assert ">not in stage</span>" in row_match.group(0)
    assert ">not deployed</span>" in row_match.group(0)


def test_no_pr_stage_status_omitted_when_stage_inactive(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)

    out = tmp_path / "out"
    out.mkdir()
    wt = _make_no_pr_stub(
        "feat/wt-no-stage",
        head_short=head[:8],
        stage_status={"branch": "stage", "in_stage": True},
    )
    stage_data = sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert stage_data["available"] is False
    assert stage_data["worktrees"] == []
    assert wt["stage_status"] is None

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([], None, no_pr=[wt]))
    assert rc == 0
    row_match = re.search(r'<div class="note wt-row" data-wt-branch="feat/wt-no-stage">.*?</div>', rendered, re.DOTALL)
    assert row_match is not None
    assert '<span class="pill' not in row_match.group(0)


def test_verify_statuspage_fails_when_no_pr_stage_chip_mismatches_status_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    wt_sha = _commit_on_branch(repo_dir, "feat/wt-mismatch", "wt.txt", "mismatch\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/wt-mismatch", "-m", "merge feat/wt-mismatch")
    _git_run(repo_dir, "checkout", "main")

    out = tmp_path / "out"
    out.mkdir()
    wt = _make_no_pr_stub("feat/wt-mismatch", head_short=wt_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")
    payload = _stage_payload([], stage_data, no_pr=[wt])
    _rendered, rc_ok = _render_and_verify(monkeypatch, out, payload)
    assert rc_ok == 0

    payload["no_pr"][0]["stage_status"]["in_stage"] = False
    (out / "status.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    assert sp_verify.main(["--out", str(out), "--repo", "acme/stage-repo"]) == 1


def test_verify_statuspage_fails_when_no_pr_stage_status_present_without_active_stage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=False)

    out = tmp_path / "out"
    out.mkdir()
    wt = _make_no_pr_stub(
        "feat/wt-stray-stage",
        head_short=head[:8],
        stage_status={
            "branch": "stage",
            "in_stage": True,
            "stage_state": "latest",
            "deployed": False,
            "deploy_state": "absent",
            "deployed_sha": "",
            "deployed_at": "",
        },
    )
    _rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([], None, no_pr=[wt]))
    assert rc == 1


def test_no_pr_stage_summary_chip_reflects_undeployed_worktree(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "repo"
    initial_stage = _init_git_repo(repo_dir, with_stage=True)

    out = tmp_path / "out"
    out.mkdir()
    (out / "deployed.json").write_text(
        json.dumps({"sha": initial_stage, "branch": "stage", "deployed_at": "2026-05-03T12:00:00Z"}),
        encoding="utf-8",
    )

    wt_sha = _commit_on_branch(repo_dir, "feat/wt-undeployed", "wt.txt", "undeployed\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/wt-undeployed", "-m", "merge feat/wt-undeployed")
    _git_run(repo_dir, "checkout", "main")

    wt = _make_no_pr_stub("feat/wt-undeployed", head_short=wt_sha[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert wt["stage_status"] is not None
    assert wt["stage_status"]["stage_state"] == "latest"
    assert wt["stage_status"]["deploy_state"] == "absent"
    assert stage_data["deployed"]["sha_short"] == initial_stage[:8]

    rendered, rc = _render_and_verify(monkeypatch, out, _stage_payload([], stage_data, no_pr=[wt]))
    assert rc == 0
    banner = re.search(r'<details class="card legend-card" data-key="stage">.*?</details>', rendered, re.DOTALL)
    assert banner is not None
    assert re.search(r'<span class="pill warn"[^>]*>feat/wt-undeployed in · not deployed</span>', banner.group(0))
    assert ">feat/wt-undeployed in</span>" not in banner.group(0)


def test_no_pr_stage_status_uses_captured_head_after_branch_moves(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    v1_sha = _commit_on_branch(repo_dir, "feat/wt-captured", "wt.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/wt-captured", "-m", "merge feat/wt-captured v1")
    _commit_on_branch(repo_dir, "feat/wt-captured", "wt.txt", "v2\n", base=v1_sha)

    out = tmp_path / "out"
    out.mkdir()
    wt = _make_no_pr_stub("feat/wt-captured", head=v1_sha, head_short=v1_sha[:8])
    sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert wt["stage_status"] is not None
    assert wt["stage_status"]["in_stage"] is True
    assert wt["stage_status"]["stage_state"] == "latest"


def test_no_pr_stage_status_skips_detached_worktree(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)

    out = tmp_path / "out"
    out.mkdir()
    wt = _make_no_pr_stub("", detached=True, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert wt["stage_status"] is None
    assert stage_data["worktrees"] == []


def test_no_pr_stage_status_skips_unnamed_worktree(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    head = _init_git_repo(repo_dir, with_stage=True)

    out = tmp_path / "out"
    out.mkdir()
    wt = _make_no_pr_stub("", detached=False, head_short=head[:8])
    stage_data = sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert wt["stage_status"] is None
    assert stage_data["worktrees"] == []


def test_no_pr_cleanup_row_matches_pr_number_in_stage_merge(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    _commit_on_branch(repo_dir, "feat/other-name", "other.txt", "v1\n")
    _git_run(repo_dir, "checkout", "stage")
    _git_run(repo_dir, "merge", "--no-ff", "feat/other-name", "-m", "Merge pull request #77 from acme/old-name")
    v2_sha = _commit_on_branch(repo_dir, "feat/wt-cleanup", "cleanup.txt", "v2\n")

    out = tmp_path / "out"
    out.mkdir()
    wt = _make_no_pr_stub(
        "feat/wt-cleanup",
        head=v2_sha,
        head_short=v2_sha[:8],
        pr=77,
        reason="PR #77 is MERGED — worktree due for cleanup",
    )
    sp.collect_stage(str(repo_dir), out, [], [wt], stage_branch="stage")

    assert wt["stage_status"] is not None
    assert wt["stage_status"]["in_stage"] is False
    assert wt["stage_status"]["stage_state"] == "stale"


def test_collect_stage_logs_counts_at_debug(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, with_stage=True)
    pr_sha = _commit_on_branch(repo_dir, "feat/pr-log", "pr.txt", "pr\n")
    wt_sha = _commit_on_branch(repo_dir, "feat/wt-log", "wt.txt", "wt\n")

    out = tmp_path / "out"
    out.mkdir()
    pr = _make_pr_stub(88, branch="feat/pr-log", head=pr_sha, head_short=pr_sha[:8])
    wt = _make_no_pr_stub("feat/wt-log", head=wt_sha, head_short=wt_sha[:8])

    with caplog.at_level(logging.DEBUG, logger=sp.log.name):
        sp.collect_stage(str(repo_dir), out, [pr], [wt], stage_branch="stage")

    assert "collect_stage branch=stage prs=1 worktrees=1" in caplog.text


def test_qodo_review_invokes_uvx_myk_pi_tools_latest(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    qodo_dir = tmp_path / "qodo"
    pr_url = "https://github.com/acme/demo/pull/42"
    seen_cmds: list[list[str]] = []

    payload = {
        "approved": True,
        "qodo_cli_state": {
            "status": "approved",
            "reason": "clean",
            "commit_sha": "abc1234",
            "head_sha": "abc1234",
            "unresolved_count": 0,
            "total_findings": 1,
        },
        "qodo": [{"attribution_status": "implemented"}],
        "coderabbit": [],
    }

    def fake_run(cmd: list[str], **_kwargs: Any) -> tuple[int, str, str]:
        seen_cmds.append(cmd)
        return 0, json.dumps(payload), ""

    monkeypatch.setattr(sp, "run", fake_run)
    monkeypatch.setattr(sp, "unresolved_threads", lambda _url: 0)

    result = sp.qodo_review(pr_url, qodo_dir=qodo_dir)

    assert seen_cmds == [
        [
            "uvx",
            "myk-pi-tools@latest",
            "reviews",
            "fetch",
            "--include-resolved",
            "--output-dir",
            str(qodo_dir),
            pr_url,
        ]
    ]
    assert result["available"] is True
    assert result["approved"] is True
    assert result["threads_open"] == 0
    assert result["implemented"] == 1


# ── Remote interactive session matching (#2074, #2138) ────────────────────


def _remote_session(session_id: str = "s-1", machine: str = "build-host", **extra: Any) -> dict[str, Any]:
    return {
        "sessionId": session_id,
        "remote": True,
        "active": True,
        "cwd": "/home/dev/demo-repo",
        "machine": machine,
        "repo": {"origin": "github.com/acme/demo-repo", "worktrees": []},
        **extra,
    }


def test_match_remote_interactive_sessions_matches_repo_identity() -> None:
    result = sp.match_remote_interactive_sessions([_remote_session()], "github.com/Acme/demo-repo")
    assert result == {"count": 1, "machines": ["build-host"], "session_ids": ["s-1"]}


@pytest.mark.parametrize(
    ("session", "identity"),
    [
        pytest.param(_remote_session(), "github.com/other/demo-repo", id="same-folder-name-other-repo"),
        pytest.param(_remote_session(repo=None), "github.com/acme/demo-repo", id="session-without-repo"),
        pytest.param(_remote_session(repo={"worktrees": []}), "", id="both-without-remote"),
        pytest.param(_remote_session(remote=False), "github.com/acme/demo-repo", id="local-session"),
        pytest.param(_remote_session(supervised=True), "github.com/acme/demo-repo", id="supervised"),
        pytest.param(_remote_session(supervisedPeer=True), "github.com/acme/demo-repo", id="supervised-peer"),
        pytest.param(_remote_session(subagentChild=True), "github.com/acme/demo-repo", id="subagent"),
        pytest.param(_remote_session(active=False), "github.com/acme/demo-repo", id="inactive"),
    ],
)
def test_match_remote_interactive_sessions_excludes(session: dict[str, Any], identity: str) -> None:
    assert sp.match_remote_interactive_sessions([session], identity)["count"] == 0


def test_match_remote_interactive_sessions_counts_each_session_and_machine_once() -> None:
    sessions = [
        _remote_session("s-1", "zeta-box"),
        _remote_session("s-1", "zeta-box"),
        _remote_session("s-2", "alpha-box"),
        _remote_session("s-3", "zeta-box"),
    ]
    result = sp.match_remote_interactive_sessions(sessions, "github.com/acme/demo-repo")
    assert result == {"count": 3, "machines": ["alpha-box", "zeta-box"], "session_ids": ["s-1", "s-2", "s-3"]}


def test_local_probes_ignore_the_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """The hub token must never go to the proxy of ``http_proxy``."""
    monkeypatch.setattr(sp.urllib.request, "urlopen", lambda *_a, **_kw: pytest.fail("goes through the proxy"))
    monkeypatch.setattr(sp._DIRECT_OPENER, "open", lambda *_a, **_kw: (_ for _ in ()).throw(OSError("refused")))
    assert not any(isinstance(h, sp.urllib.request.ProxyHandler) and h.proxies for h in sp._DIRECT_OPENER.handlers)
    assert sp._fetch_pidash_json("/api/health") is None
    assert sp._probe_pidiff_health(1) is None
    assert sp._fetch_pi_ws_json_status("/api/health")[1] is None
