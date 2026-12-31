"""Tests for the built-in 2-layer Status Page generator, verifier, and loopback SSE server."""

from __future__ import annotations

import contextlib
import http.client
import importlib.util
import json
import logging
import os
import shutil
import subprocess
import sys
import threading
from collections.abc import Generator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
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


# ── Dual / Multi AI Reviewer Detection & Display (#1559) ──────────────────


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


# ── Inline Worktree Dirty Pills & Redundant Health Card Removal (#1567) ───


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


@pytest.mark.parametrize("command", ["POST", "DELETE"])
@pytest.mark.parametrize(
    ("origin", "refused"), [("http://203.0.113.5:47145", False), ("http://evil.example.com", True)]
)
def test_another_computer_can_change_the_page_but_not_another_website(command: str, origin: str, refused: bool) -> None:
    handler = sp_srv.StatusPageHandler.__new__(sp_srv.StatusPageHandler)
    handler.server = SimpleNamespace(is_loopback_bind=False)
    handler.client_address = ("192.0.2.50", 54321)
    handler.command, handler.path = command, "/refresh"
    handler.headers = {"Host": "203.0.113.5:47145", "Origin": origin}
    answers: list[int] = []
    handler._send_json = lambda status, _payload: answers.append(status)
    assert handler._reject_disallowed_request() is refused
    assert answers == ([403] if refused else [])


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


# ── SVG Favicons & Status Page Live Ready Green Dot (#1621) ───────────────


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


# ── Git-Only Repo Registration & Stale Repo Auto-Pruning (#1652) ──────────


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


# ── Resilient gh_json(), Last-Known-Good Preservation & Stale UI (#1699) ──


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
        "deploy-remote.sh",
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


# ── Remote interactive session matching (#2074, #2138) ────────────────────


def test_local_probes_ignore_the_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """The hub token must never go to the proxy of ``http_proxy``."""
    monkeypatch.setattr(sp.urllib.request, "urlopen", lambda *_a, **_kw: pytest.fail("goes through the proxy"))
    monkeypatch.setattr(sp._DIRECT_OPENER, "open", lambda *_a, **_kw: (_ for _ in ()).throw(OSError("refused")))
    assert not any(isinstance(h, sp.urllib.request.ProxyHandler) and h.proxies for h in sp._DIRECT_OPENER.handlers)
    assert sp._fetch_pidash_json("/api/health") is None
    assert sp._probe_pidiff_health(1) is None
    assert sp._fetch_pi_ws_json_status("/api/health")[1] is None
