"""Focused single-behavior tests for issue #1561: CodeRabbit rate-limit fallback."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

from myk_pi_tools.coderabbit import rate_limit
from myk_pi_tools.coderabbit.rate_limit import RateLimitStatus
from myk_pi_tools.coderabbit.utils import SUMMARY_MARKER
from myk_pi_tools.reviews import poll

REPO_ROOT = Path(__file__).resolve().parents[2]
STATUSPAGE_DIR = REPO_ROOT / "scripts" / "statuspage"


def _load_module(name: str, path: Path) -> Any:
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


sp = _load_module("builtin_statuspage_1561", STATUSPAGE_DIR / "statuspage.py")

_SHA = "a" * 40


def _freeze_rate_limit_now(now: datetime) -> MagicMock:
    mock_dt = MagicMock()
    mock_dt.now.return_value = now
    mock_dt.fromisoformat = datetime.fromisoformat
    return mock_dt


def _init_git_repo(root: Path) -> str:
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
    return head


def _make_dual_reviewer_report(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    qodo_approved: bool,
    threads_open: int,
    merge_state_status: str,
    check_runs_payload: Any,
    pr_checks: list[dict[str, Any]] | None = None,
    required_checks: list[str] | None = None,
    watched_checks: list[str] | None = None,
) -> tuple[dict[str, Any], str]:
    repo_dir = tmp_path / "dual-repo"
    head = _init_git_repo(repo_dir)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    for key in ("PI_STATUSPAGE_AI_REVIEWER", "PI_STATUSPAGE_E2E_GATE", "PI_STATUSPAGE_STAGE_BRANCH"):
        monkeypatch.delenv(key, raising=False)

    cfg = sp.load_config(repo_dir)
    cfg["ai_reviewer"] = "both"
    cfg["e2e_gate"] = "off"
    if required_checks is not None:
        cfg["required_checks"] = list(required_checks)
    if watched_checks is not None:
        cfg["watched_checks"] = list(watched_checks)

    checks_list = (
        pr_checks
        if pr_checks is not None
        else [
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "NEUTRAL", "bucket": "skipping", "link": ""},
        ]
    )

    def fake_gh(args: list[str], cwd: str | None = None) -> Any:
        _ = cwd
        if args[:2] == ["pr", "view"]:
            return {
                "number": 101,
                "title": "Dual reviewer PR",
                "url": "https://github.com/acme/dual-repo/pull/101",
                "headRefName": "feat/dual",
                "headRefOid": head,
                "isDraft": False,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": merge_state_status,
                "reviewDecision": "",
                "updatedAt": "2026-04-01T10:00:00Z",
                "body": "",
            }
        if args[:2] == ["pr", "checks"]:
            return checks_list
        if args[:1] == ["api"]:
            return check_runs_payload
        return None

    monkeypatch.setattr(
        sp,
        "_gh_json_result",
        lambda args, cwd=None, **_kw: (
            (res := fake_gh(args, cwd=cwd)),
            "" if res is not None else "gh mock returned None",
        ),
    )
    monkeypatch.setattr(
        sp,
        "qodo_review",
        lambda _url, **_kw: {
            "available": True,
            "approved": qodo_approved,
            "status": "completed",
            "reason": "",
            "reviewed_sha": head,
            "head_sha": head,
            "unresolved": 0 if qodo_approved else 1,
            "open": 0 if qodo_approved else 1,
            "implemented": 0,
            "dismissed": 0,
            "total": 0 if qodo_approved else 1,
            "threads_total": threads_open,
            "threads_open": threads_open,
            "findings": [],
        },
    )

    report = sp.pr_report("acme/dual-repo", 101, {}, str(repo_dir), cfg=cfg)
    return report, head


# ── reviews poll --exit-on-rate-limit ─────────────────────────────────────


def test_poll_exit_on_rate_limit_emits_structured_json_without_sleeping(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    now = datetime(2026, 4, 1, 10, 11, 0, tzinfo=UTC)
    status = RateLimitStatus(
        rate_limited=True,
        check_run_id=9101,
        head_sha=_SHA,
        conclusion="neutral",
        title="Review rate limited",
        updated_at="2026-04-01T10:01:00Z",  # 600s elapsed
        parsed_wait_seconds=1000,  # 400s remaining
    )
    with (
        patch.object(poll, "get_pr_info", return_value=("o", "r", "42")),
        patch.object(poll, "validate_owner_repo", return_value=True),
        patch.object(poll, "find_summary_comment", return_value=(10, f"{SUMMARY_MARKER}\nPending", "", "")),
        patch.object(poll, "fetch_run", return_value={"human": [], "qodo": [], "coderabbit": []}),
        patch.object(poll, "detect_rate_limit", return_value=(status, "")),
        patch.object(poll, "run_trigger") as mock_trigger,
        patch.object(poll.time, "sleep") as mock_sleep,
        patch.object(rate_limit, "datetime", _freeze_rate_limit_now(now)),
    ):
        rc = poll.run(source="coderabbit", output_dir=str(tmp_path), exit_on_rate_limit=True)

    assert rc == 0
    mock_trigger.assert_not_called()
    mock_sleep.assert_not_called()
    payload = json.loads(capsys.readouterr().out)
    assert payload == {
        "approved": False,
        "rate_limited": True,
        "source": "coderabbit",
        "wait_seconds": 400,
        "pr_number": 42,
        "owner_repo": "o/r",
    }


def test_poll_actionable_comments_take_precedence_over_exit_on_rate_limit(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    actionable = {
        "human": [],
        "qodo": [],
        "coderabbit": [{"id": 1, "path": "a.py", "line": 10, "status": "pending", "is_auto_skipped": False}],
    }
    with (
        patch.object(poll, "get_pr_info", return_value=("o", "r", "42")),
        patch.object(poll, "validate_owner_repo", return_value=True),
        patch.object(poll, "find_summary_comment", return_value=(10, f"{SUMMARY_MARKER}\nPending", "", "")),
        patch.object(poll, "fetch_run", return_value=actionable),
        patch.object(poll, "detect_rate_limit") as mock_detect,
        patch.object(poll.time, "sleep") as mock_sleep,
    ):
        rc = poll.run(source="coderabbit", output_dir=str(tmp_path), exit_on_rate_limit=True)

    assert rc == 0
    mock_detect.assert_not_called()
    mock_sleep.assert_not_called()
    payload = json.loads(capsys.readouterr().out)
    assert payload["approved"] is False
    assert "rate_limited" not in payload
    assert len(payload["coderabbit"]) == 1


# ── Status Page CodeRabbit rate-limit waiver ──────────────────────────────


_RL_CHECK_RUN = [
    {
        "id": 500,
        "name": "CodeRabbit",
        "app": {"slug": "coderabbitai"},
        "status": "completed",
        "conclusion": "neutral",
        "completed_at": "2026-04-01T10:01:00Z",
        "output": {
            "title": "Review rate limited",
            "summary": "Rate limit exceeded for this repository.",
            "text": "",
        },
    }
]


def test_statuspage_waives_rate_limited_coderabbit_for_approved_clean_pr(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    report, _ = _make_dual_reviewer_report(
        tmp_path,
        monkeypatch,
        qodo_approved=True,
        threads_open=0,
        merge_state_status="CLEAN",
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
        pr_checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "NEUTRAL", "bucket": "pending", "link": ""},
        ],
    )

    assert report["coderabbit_rate_limit"] == {
        "rate_limited": True,
        "waived": True,
        "label": "CodeRabbit: rate-limited (Qodo approved)",
        "check_name": "CodeRabbit",
    }
    assert report["watched_pending"] == []
    assert report["ready_for_user"] is True


def test_statuspage_waiver_preserves_unrelated_failing_coderabbit_check(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    report, _ = _make_dual_reviewer_report(
        tmp_path,
        monkeypatch,
        qodo_approved=True,
        threads_open=0,
        merge_state_status="CLEAN",
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
        pr_checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "NEUTRAL", "bucket": "pending", "link": ""},
            {"name": "CodeRabbit Finishing Touches", "state": "FAILURE", "bucket": "fail", "link": ""},
        ],
    )

    assert report["watched_failed"] == ["CodeRabbit Finishing Touches"]
    assert report["ready_for_user"] is False


@pytest.mark.parametrize(
    ("qodo_approved", "threads_open", "merge_state_status"),
    [
        (True, 1, "CLEAN"),  # open threads block the waiver
        (False, 0, "CLEAN"),  # Qodo not approved blocks the waiver
        (True, 0, "BLOCKED"),  # blocked merge state blocks the waiver
    ],
)
def test_statuspage_blocks_rate_limited_coderabbit_waiver(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    qodo_approved: bool,
    threads_open: int,
    merge_state_status: str,
) -> None:
    report, _ = _make_dual_reviewer_report(
        tmp_path,
        monkeypatch,
        qodo_approved=qodo_approved,
        threads_open=threads_open,
        merge_state_status=merge_state_status,
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
    )

    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["ready_for_user"] is False


def test_statuspage_refuses_waiver_when_layer1_gates_block(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Human-gated failing/queued checks, CodeRabbit in required_checks, and
    CodeRabbit in watched_checks each refuse the waiver."""
    report, _ = _make_dual_reviewer_report(
        tmp_path / "gated",
        monkeypatch,
        qodo_approved=True,
        threads_open=0,
        merge_state_status="BLOCKED",
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
        pr_checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "NEUTRAL", "bucket": "skipping", "link": ""},
            {"name": "can-be-merged", "state": "FAILURE", "bucket": "fail", "link": ""},
            {"name": "verified", "state": "QUEUED", "bucket": "pending", "link": ""},
        ],
    )
    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["ready_for_user"] is False

    report, _ = _make_dual_reviewer_report(
        tmp_path / "required",
        monkeypatch,
        qodo_approved=True,
        threads_open=0,
        merge_state_status="CLEAN",
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
        pr_checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "NEUTRAL", "bucket": "skipping", "link": ""},
        ],
        required_checks=["CodeRabbit"],
    )
    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["ready_for_user"] is False

    report, _ = _make_dual_reviewer_report(
        tmp_path / "watched",
        monkeypatch,
        qodo_approved=True,
        threads_open=0,
        merge_state_status="CLEAN",
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
        pr_checks=[
            {"name": "tox", "state": "SUCCESS", "bucket": "pass", "link": ""},
            {"name": "CodeRabbit", "state": "NEUTRAL", "bucket": "pending", "link": ""},
        ],
        required_checks=[],
        watched_checks=["tox", "CodeRabbit"],
    )
    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["watched_pending"] == ["CodeRabbit"]
    assert report["ready_for_user"] is False


def test_statuspage_rate_limit_predicate_ignores_spoofed_and_text_only_runs() -> None:
    """Only the real CodeRabbit app with a rate-limit title/summary counts; a
    same-named other app and output.text-only mentions do not."""
    spoofed = [
        {
            "id": 600,
            "name": "CodeRabbit",
            "app": {"slug": "other-app"},
            "conclusion": "neutral",
            "output": {"title": "Review rate limited", "summary": "Rate limit exceeded."},
        },
        {
            "id": 601,
            "name": "CodeRabbit Finishing Touches",
            "app": {"slug": "coderabbitai"},
            "conclusion": "neutral",
            "output": {"title": "Review rate limited", "summary": "Rate limit exceeded."},
        },
    ]
    assert sp.is_coderabbit_rate_limited(spoofed) is False

    text_only = [
        {
            "id": 602,
            "name": "CodeRabbit",
            "app": {"slug": "coderabbitai"},
            "conclusion": "neutral",
            "output": {"title": "Review neutral", "summary": "No issues.", "text": "rate-limit notice"},
        }
    ]
    assert sp.is_coderabbit_rate_limited(text_only) is False


def test_statuspage_newer_success_check_run_clears_rate_limited_state() -> None:
    runs = [
        *_RL_CHECK_RUN,
        {
            "id": 501,
            "name": "CodeRabbit",
            "app": {"slug": "coderabbitai"},
            "status": "completed",
            "conclusion": "success",
            "completed_at": "2026-04-01T10:30:00Z",
            "output": {"title": "Review completed", "summary": "Looks good"},
        },
    ]
    assert sp.is_coderabbit_rate_limited(runs) is False
