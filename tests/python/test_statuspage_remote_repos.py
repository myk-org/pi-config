"""Repos of other machines on the Status Page: hub data only, never files or folder names (#2138)."""

from __future__ import annotations

import importlib.util
import json
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
CASES = json.loads((Path(__file__).parent / "fixtures" / "repo_identity_cases.json").read_text(encoding="utf-8"))
ORIGIN = "github.com/example-org/example-repo"


def _load_mod(name: str, filename: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / "statuspage" / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


srv = _load_mod("test_rr_statuspage_server", "statuspage_server.py")
sp = _load_mod("test_rr_statuspage", "statuspage.py")


def _worktree(path: str, branch: str = "main", *, main: bool = True, changed: int | None = 0) -> dict[str, Any]:
    return {"path": path, "branch": branch, "head": "1" * 40, "isMain": main, "changedFiles": changed}


def _session(
    sid: str = "s-1",
    machine: str = "build-host",
    origin: str = ORIGIN,
    path: str = "/home/dev/example-repo",
    **extra: Any,
) -> dict[str, Any]:
    repo = {"worktrees": [_worktree(path)], **({"origin": origin} if origin else {})}
    return {"sessionId": sid, "remote": True, "active": True, "machine": machine, "cwd": path, "repo": repo, **extra}


@pytest.fixture
def hub(monkeypatch: pytest.MonkeyPatch) -> Any:
    """Hub server object without a socket, a registry file, or local repos."""
    monkeypatch.setattr(srv.ThreadingHTTPServer, "__init__", lambda *_a, **_k: None)
    monkeypatch.setattr(srv, "_load_hub_targets", lambda *_a, **_k: ([], set(), set()))
    monkeypatch.setattr(srv, "_unavailable_network_mount", lambda _p: None)
    monkeypatch.setattr(srv, "_fetch_service_ports", lambda: {"pidash": 19190, "pidiff": 19290})
    server = srv.StatusPageHTTPServer(
        ("127.0.0.1", 0),
        srv.StatusPageHandler,
        targets=[],
        multi_repo=True,
        stop_event=threading.Event(),
        hub_mode=True,
        registry_path=Path("/nonexistent/statuspage/repos.json"),
        auto_refresh=SimpleNamespace(snapshot=dict),
    )
    server.prune_stale_targets = list
    return server


def _add_local(server: Any, identity: str, label: str = "example-repo") -> Any:
    target = srv.RepoTarget(
        slug=label, label=label, repo_path=Path(f"/nonexistent/{label}"), out_dir=Path("/nonexistent/o")
    )
    target.identity, target.identity_mono = identity, float("inf")
    server.targets.append(target)
    server.targets_by_slug[label] = target
    return target


def _get(server: Any, path: str) -> tuple[int, Any]:
    """Answer of the request handler for ``GET path``."""
    handler = srv.StatusPageHandler.__new__(srv.StatusPageHandler)
    handler.server, handler.path, handler.command = server, path, "GET"
    answers: list[tuple[int, Any]] = []
    handler._reject_disallowed_request = lambda: False
    handler._send_json = lambda status, payload: answers.append((status, payload))
    handler._send_bytes = lambda status, _ctype, body: answers.append((status, body.decode()))
    handler.do_GET()
    return answers[0]


# ── Identity ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize(("url", "identity"), CASES)
def test_identity_from_remote_url(url: str, identity: str) -> None:
    assert sp.repo_identity_from_remote_url(url) == identity


@pytest.mark.parametrize(
    ("identity", "repo"),
    [
        (ORIGIN, "example-org/example-repo"),
        ("git.example.com/team/example-repo", ""),
        ("github.com/a/b/c", ""),
        ("", ""),
    ],
)
def test_only_a_github_repo_has_pr_data(identity: str, repo: str) -> None:
    assert sp.github_repo_from_identity(identity) == repo


# ── Which repos are listed ───────────────────────────────────────────────


def test_session_of_a_local_repo_belongs_to_the_local_entry(hub: Any) -> None:
    local = _add_local(hub, ORIGIN)
    hub.sync_remote_repos([_session()])
    assert hub.all_targets() == [local]
    assert srv._repo_summary_entry(local, live_sessions=[_session()])["remote_session_ids"] == ["s-1"]


def test_local_repo_with_the_same_folder_name_stays_separate(hub: Any) -> None:
    local = _add_local(hub, "github.com/other-org/example-repo")
    hub.sync_remote_repos([_session()])
    assert [t.slug for t in hub.all_targets()] == ["example-repo", "example-repo-build-host"]
    assert srv._repo_summary_entry(local, live_sessions=[_session()])["remote_session_ids"] == []


def test_same_folder_on_two_machines_stays_separate(hub: Any) -> None:
    hub.sync_remote_repos([_session("s-1", "host-a", origin=""), _session("s-2", "host-b", origin="")])
    targets = hub.all_targets()
    assert [t.slug for t in targets] == ["example-repo-host-a", "example-repo-host-b"]
    assert targets[0].out_dir != targets[1].out_dir


# ── Connection state ─────────────────────────────────────────────────────


def test_silent_hub_does_not_mean_disconnected(hub: Any) -> None:
    hub.sync_remote_repos([_session()])
    hub.sync_remote_repos(None)
    assert srv._repo_summary_entry(hub.all_targets()[0], hub_reachable=False)["remote"]["state"] == "unknown"


# ── Requests ─────────────────────────────────────────────────────────────


def test_unknown_repo_in_the_url_does_not_show_the_first_repo(hub: Any) -> None:
    _add_local(hub, "", label="first-repo")
    _status, page = _get(hub, "/?repo=no-such-repo")
    assert "no-such-repo" in page
    assert "first-repo" not in page


# ── Generator ────────────────────────────────────────────────────────────


def _remote(*worktrees: dict[str, Any], origin: str = ORIGIN) -> Any:
    return sp.RemoteRepo.from_json({
        "name": "example-repo",
        "machine": "build-host",
        "origin": origin,
        "session_ids": ["s-1"],
        "worktrees": list(worktrees),
    })


def test_unpushed_commits_and_old_prs_of_a_remote_repo_are_seen(monkeypatch: pytest.MonkeyPatch) -> None:
    recent = [
        {"number": n, "headRefName": f"new/{n}", "state": "OPEN", "headRefOid": "aaaa"} for n in range(300, 100, -1)
    ]
    old = {"number": 7, "headRefName": "fix/old", "state": "OPEN", "headRefOid": "aaaa"}
    monkeypatch.setattr(sp, "gh_json", lambda args: [old] if "fix/old" in args else [] if "--head" in args else recent)
    members = sp.remote_stage_members(
        _remote(
            {**_worktree("/w/ahead", "new/300", main=False), "head": "bbbb", "unpushed": True},
            {**_worktree("/w/behind", "new/299", main=False), "head": "bbbb", "unpushed": False},
            _worktree("/w/old", "fix/old", main=False),
            _worktree("/w/none", "fix/none", main=False),
        ),
        "example-org/example-repo",
    )
    assert [(m["pr"], m["unpushed"]) for m in members] == [(300, True), (299, False), (7, False), (None, False)]
