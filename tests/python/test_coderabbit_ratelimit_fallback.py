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
from click.testing import CliRunner

from myk_pi_tools.coderabbit import rate_limit
from myk_pi_tools.coderabbit.approved import _APPROVED_MARKER
from myk_pi_tools.coderabbit.rate_limit import RateLimitStatus
from myk_pi_tools.coderabbit.utils import SUMMARY_MARKER
from myk_pi_tools.reviews import poll
from myk_pi_tools.reviews.commands import reviews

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
sp_verify = _load_module("builtin_verify_statuspage_1561", STATUSPAGE_DIR / "verify_statuspage.py")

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


def _run_default_poll_cycle(
    tmp_path: Path,
) -> tuple[int, MagicMock]:
    now = datetime(2026, 4, 1, 10, 11, 0, tzinfo=UTC)
    status = RateLimitStatus(
        rate_limited=True,
        check_run_id=9103,
        head_sha=_SHA,
        conclusion="neutral",
        title="Review rate limited",
        updated_at="2026-04-01T10:01:00Z",  # 600s elapsed
        parsed_wait_seconds=1000,  # 400s remaining + 30s buffer = 430s
    )
    summary_calls = 0

    def fake_find_summary(_owner_repo: str, _pr: int) -> tuple[int, str, str, str]:
        nonlocal summary_calls
        summary_calls += 1
        if summary_calls == 1:
            return (10, f"{SUMMARY_MARKER}\nPending", "", "")
        return (10, f"{SUMMARY_MARKER}\n{_APPROVED_MARKER}", "", "")

    with (
        patch.object(poll, "get_pr_info", return_value=("o", "r", "42")),
        patch.object(poll, "validate_owner_repo", return_value=True),
        patch.object(poll, "find_summary_comment", side_effect=fake_find_summary),
        patch.object(poll, "fetch_run", return_value={"human": [], "qodo": [], "coderabbit": []}),
        patch.object(poll, "detect_rate_limit", return_value=(status, "")),
        patch.object(poll, "run_trigger", return_value=0) as mock_trigger,
        patch.object(rate_limit, "datetime", _freeze_rate_limit_now(now)),
    ):
        rc = poll.run(source="coderabbit", output_dir=str(tmp_path))
    return rc, mock_trigger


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


def test_poll_exit_on_rate_limit_emits_null_wait_seconds_when_unparsed(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    status = RateLimitStatus(
        rate_limited=True,
        check_run_id=9102,
        head_sha=_SHA,
        conclusion="neutral",
        title="Review rate limited",
        updated_at="2026-04-01T10:01:00Z",
        parsed_wait_seconds=None,
    )
    with (
        patch.object(poll, "get_pr_info", return_value=("o", "r", "42")),
        patch.object(poll, "validate_owner_repo", return_value=True),
        patch.object(poll, "find_summary_comment", return_value=(10, f"{SUMMARY_MARKER}\nPending", "", "")),
        patch.object(poll, "fetch_run", return_value={"human": [], "qodo": [], "coderabbit": []}),
        patch.object(poll, "detect_rate_limit", return_value=(status, "")),
        patch.object(poll, "run_trigger") as mock_trigger,
        patch.object(poll.time, "sleep") as mock_sleep,
    ):
        rc = poll.run(source="coderabbit", output_dir=str(tmp_path), exit_on_rate_limit=True)

    assert rc == 0
    mock_trigger.assert_not_called()
    mock_sleep.assert_not_called()
    payload = json.loads(capsys.readouterr().out)
    assert payload["rate_limited"] is True
    assert payload["wait_seconds"] is None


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


def test_poll_default_mode_triggers_after_remaining_wait(tmp_path: Path) -> None:
    rc, mock_trigger = _run_default_poll_cycle(tmp_path)

    assert rc == 0
    mock_trigger.assert_called_once_with("o/r", 42, 430)


def test_poll_default_mode_returns_approved_after_retrigger(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    rc, _ = _run_default_poll_cycle(tmp_path)

    assert rc == 0
    assert json.loads(capsys.readouterr().out)["approved"] is True


def test_cli_reviews_poll_forwards_exit_on_rate_limit_flag(tmp_path: Path) -> None:
    runner = CliRunner()
    with patch.object(poll, "run", return_value=0) as mock_run:
        res = runner.invoke(
            reviews,
            ["poll", "--source", "coderabbit", "--output-dir", str(tmp_path), "--exit-on-rate-limit"],
        )

    assert res.exit_code == 0
    mock_run.assert_called_once_with("", source="coderabbit", output_dir=str(tmp_path), exit_on_rate_limit=True)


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


def test_statuspage_renders_amber_waiver_pill(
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
    )
    out_dir = tmp_path / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "generated_at": "2026-04-01T10:05:00+00:00",
        "repo": "acme/dual-repo",
        "default_branch": "main",
        "gates": {
            "ai_reviewer_mode": "both",
            "ai_reviewer": "both",
            "ai_reviewers": ["qodo", "coderabbit"],
            "e2e_mode": "off",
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
            "qodo_approved": 1,
            "failing_check": 0,
            "ready_for_user": 1,
            "prs_with_open_threads": 0,
            "coms_peers": 0,
            "open_issues": 0,
        },
    }
    (out_dir / "status.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    template = (STATUSPAGE_DIR / "statuspage.html").read_text(encoding="utf-8")
    html = (
        template
        .replace("__TITLE__", "acme/dual-repo — PR status")
        .replace("__SHARED_THEME_CSS__", sp.load_shared_theme_css())
        .replace("__HEADING__", "acme/dual-repo PR status")
        .replace("__DATA__", json.dumps(payload).replace("</", "<\\/"))
    )
    cards = sp.static_cards(html.split("<script>", 1)[1].rsplit("</script>", 1)[0])
    rendered = (
        html
        .replace("__FAVICON__", cards["favicon"] or sp.statuspage_favicon_data_uri(True))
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

    assert sp_verify.main(["--out", str(out_dir), "--repo", "acme/dual-repo"]) == 0
    dom = rendered.split("<script>", 1)[0]
    assert '<span class="pill warn">CodeRabbit: rate-limited (Qodo approved)</span>' in dom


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


def test_statuspage_blocks_rate_limited_coderabbit_when_open_threads_exist(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    report, _ = _make_dual_reviewer_report(
        tmp_path,
        monkeypatch,
        qodo_approved=True,
        threads_open=1,
        merge_state_status="CLEAN",
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
    )

    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["ready_for_user"] is False


def test_statuspage_blocks_rate_limited_coderabbit_when_qodo_not_approved(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    report, _ = _make_dual_reviewer_report(
        tmp_path,
        monkeypatch,
        qodo_approved=False,
        threads_open=0,
        merge_state_status="CLEAN",
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
    )

    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["ready_for_user"] is False


def test_statuspage_blocks_rate_limited_coderabbit_when_merge_state_blocked(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    report, _ = _make_dual_reviewer_report(
        tmp_path,
        monkeypatch,
        qodo_approved=True,
        threads_open=0,
        merge_state_status="BLOCKED",
        check_runs_payload={"check_runs": _RL_CHECK_RUN},
    )

    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["ready_for_user"] is False


def test_statuspage_refuses_waiver_when_human_gated_checks_block_layer1(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    report, _ = _make_dual_reviewer_report(
        tmp_path,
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


def test_statuspage_refuses_waiver_when_coderabbit_in_required_checks(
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
            {"name": "CodeRabbit", "state": "NEUTRAL", "bucket": "skipping", "link": ""},
        ],
        required_checks=["CodeRabbit"],
    )

    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["ready_for_user"] is False


def test_statuspage_refuses_waiver_when_coderabbit_in_watched_checks(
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
        required_checks=[],
        watched_checks=["tox", "CodeRabbit"],
    )

    assert report["coderabbit_rate_limit"]["waived"] is False
    assert report["watched_pending"] == ["CodeRabbit"]
    assert report["ready_for_user"] is False


def test_statuspage_detects_rate_limited_coderabbit_on_later_check_runs_page(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    paginated_runs = [
        {"check_runs": [{"id": 1, "name": "tox", "conclusion": "success"}]},
        {"check_runs": _RL_CHECK_RUN},
    ]
    report, _ = _make_dual_reviewer_report(
        tmp_path,
        monkeypatch,
        qodo_approved=True,
        threads_open=0,
        merge_state_status="CLEAN",
        check_runs_payload=paginated_runs,
    )

    assert report["coderabbit_rate_limit"]["waived"] is True
    assert report["ready_for_user"] is True


def test_statuspage_ignores_rate_limit_from_non_coderabbit_app() -> None:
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


def test_statuspage_rate_limit_predicate_ignores_output_text_only() -> None:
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


def test_statuspage_coderabbit_review_reports_rate_limited_without_pr_checks_entry() -> None:
    review, approved, verdict = sp.coderabbit_review([], 0, _SHA, check_runs=_RL_CHECK_RUN)

    assert review["available"] is True
    assert review["status"] == "rate_limited"
    assert approved is False
    assert verdict == "rate-limited"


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


def test_review_handler_prompt_supports_standalone_no_wait_rate_limit() -> None:
    prompt = (REPO_ROOT / "prompts" / "review-handler.md").read_text(encoding="utf-8")

    assert "--autorabbit --no-wait-rate-limit" in prompt
    assert "--exit-on-rate-limit" in prompt


def test_review_handler_prompt_supports_dual_mode_no_wait_rate_limit() -> None:
    prompt = (REPO_ROOT / "prompts" / "review-handler.md").read_text(encoding="utf-8")

    assert "--autorabbit --autoqodo --no-wait-rate-limit" in prompt
    assert "coderabbit check" in prompt
    assert "reviews fetch" in prompt
    assert "asyncKill" in prompt
