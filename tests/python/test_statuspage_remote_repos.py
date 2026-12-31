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


def test_remote_repo_is_listed_with_its_machine(hub: Any) -> None:
    hub.sync_remote_repos([_session()])
    entry = srv._repo_summary_entry(hub.all_targets()[0])
    assert (entry["slug"], entry["label"], entry["path"]) == (
        "example-repo-build-host",
        "example-repo",
        "/home/dev/example-repo",
    )
    assert entry["remote"] == {"machine": "build-host", "origin": ORIGIN, "state": "connected", "disconnected_at": ""}
    assert entry["remote_session_ids"] == ["s-1"]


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


def test_sessions_of_one_repo_on_one_machine_are_one_entry(hub: Any) -> None:
    hub.sync_remote_repos([_session("s-1"), _session("s-2")])
    assert [t.remote.session_ids for t in hub.all_targets()] == [["s-1", "s-2"]]


def test_two_clones_on_one_machine_show_all_worktrees(hub: Any) -> None:
    hub.sync_remote_repos([_session("s-1", path="/home/dev/a"), _session("s-2", path="/home/dev/b")])
    assert [wt["path"] for wt in hub.all_targets()[0].remote.worktrees] == ["/home/dev/a", "/home/dev/b"]


@pytest.mark.parametrize(
    "session",
    [
        pytest.param(_session(supervised=True), id="peer"),
        pytest.param(_session(subagentChild=True), id="subagent"),
        pytest.param(_session(remote=False), id="local"),
        pytest.param(_session(repo={"worktrees": []}), id="no-git-repo"),
        pytest.param(_session(repo=None), id="older-pi"),
    ],
)
def test_other_sessions_list_no_repo(hub: Any, session: dict[str, Any]) -> None:
    hub.sync_remote_repos([session])
    assert hub.all_targets() == []


def test_remote_repo_goes_when_it_is_registered_locally(hub: Any) -> None:
    hub.sync_remote_repos([_session()])
    local = _add_local(hub, ORIGIN)
    hub.sync_remote_repos([_session()])
    assert hub.all_targets() == [local]


# ── Connection state ─────────────────────────────────────────────────────


def test_disconnected_repo_stays_and_says_so(hub: Any) -> None:
    hub.sync_remote_repos([_session()])
    version = hub.repos_version
    hub.sync_remote_repos([])
    entry = srv._repo_summary_entry(hub.all_targets()[0])
    assert entry["remote"]["state"] == "disconnected"
    assert entry["remote"]["disconnected_at"]
    assert entry["remote_sessions"] == {"count": 0, "machines": []}
    assert hub.repos_version > version


def test_silent_hub_does_not_mean_disconnected(hub: Any) -> None:
    hub.sync_remote_repos([_session()])
    hub.sync_remote_repos(None)
    assert srv._repo_summary_entry(hub.all_targets()[0], hub_reachable=False)["remote"]["state"] == "unknown"


def test_repo_is_connected_again_under_the_same_slug(hub: Any) -> None:
    hub.sync_remote_repos([_session()])
    slug = hub.all_targets()[0].slug
    hub.sync_remote_repos([])
    hub.sync_remote_repos([_session("s-9")])
    assert [(t.slug, t.remote.connected) for t in hub.all_targets()] == [(slug, True)]


def test_disconnected_repo_goes_after_a_day(hub: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1000.0]
    monkeypatch.setattr(srv, "time", SimpleNamespace(monotonic=lambda: now[0]))
    hub.sync_remote_repos([_session()])
    hub.sync_remote_repos([])
    now[0] += srv.REMOTE_DISCONNECTED_KEEP_SECONDS
    hub.sync_remote_repos([])
    assert hub.all_targets() == []


# ── Refresh ──────────────────────────────────────────────────────────────


def test_new_state_is_refreshed_but_not_more_often_than_the_limit(hub: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1000.0]
    monkeypatch.setattr(srv, "time", SimpleNamespace(monotonic=lambda: now[0]))
    hub.sync_remote_repos([_session()])
    first = len(hub.take_remote_refresh())
    hub.sync_remote_repos([
        _session(repo={"origin": ORIGIN, "worktrees": [_worktree("/home/dev/example-repo", changed=3)]})
    ])
    too_early = len(hub.take_remote_refresh())
    now[0] += srv.REMOTE_REFRESH_MIN_SECONDS
    assert (first, too_early, len(hub.take_remote_refresh())) == (1, 0, 1)


def test_unchanged_state_is_not_refreshed(hub: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1000.0]
    monkeypatch.setattr(srv, "time", SimpleNamespace(monotonic=lambda: now[0]))
    hub.sync_remote_repos([_session()])
    hub.take_remote_refresh()
    now[0] += srv.REMOTE_REFRESH_MIN_SECONDS
    hub.sync_remote_repos([_session()])
    assert hub.take_remote_refresh() == []


# ── Requests ─────────────────────────────────────────────────────────────


def test_repos_json_has_the_remote_repo(hub: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(srv, "_fetch_live_ws_sessions", lambda: [_session()])
    _status, payload = _get(hub, "/repos.json")
    assert [r["slug"] for r in payload["repos"]] == ["example-repo-build-host"]


@pytest.mark.parametrize(
    ("session", "slug"),
    [
        # A peer works in its own clone, so its folder says nothing.
        (_session("asked", "", ORIGIN, "/home/dev/.pi/sandboxes/peer/workspace"), "example-repo-build-host"),
        # The same path on two computers.
        (_session("asked", "", "", "/nonexistent/notes/docs"), "notes"),
        (_session("asked", "", "", "/nonexistent/notes-old"), ""),
        (_session("other"), ""),
    ],
)
def test_repos_json_names_the_repo_of_the_session(
    hub: Any, monkeypatch: pytest.MonkeyPatch, session: dict[str, Any], slug: str
) -> None:
    _add_local(hub, "", label="notes")
    session["remote"] = False
    monkeypatch.setattr(srv, "_fetch_live_ws_sessions", lambda: [_session(), session])
    _status, payload = _get(hub, "/repos.json?ts=1&session=asked")
    assert payload["session_repo"] == slug
    assert payload["services"] == {"pidash": 19190, "pidiff": 19290}


def test_unknown_repo_in_the_url_does_not_show_the_first_repo(hub: Any) -> None:
    _add_local(hub, "", label="first-repo")
    _status, page = _get(hub, "/?repo=no-such-repo")
    assert "no-such-repo" in page
    assert "first-repo" not in page


def test_repo_in_the_url_is_the_one_that_is_served(hub: Any) -> None:
    _add_local(hub, "", label="first-repo")
    _add_local(hub, "", label="second-repo")
    _status, page = _get(hub, "/?repo=second-repo")
    assert "second-repo" in page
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


def test_worktrees_of_a_remote_repo_come_from_the_hub_state(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sp, "gh_json", lambda _args: [{"number": 7, "headRefName": "fix/one", "state": "OPEN"}])
    monkeypatch.setattr(sp, "run", lambda *_a, **_k: pytest.fail("no command may run in a checkout"))
    members = sp.remote_stage_members(
        _remote(
            _worktree("/home/dev/example-repo"),
            _worktree("/home/dev/wt/one", "fix/one", main=False, changed=2),
            _worktree("/home/dev/wt/two", "fix/two", main=False, changed=None),
        ),
        "example-org/example-repo",
    )
    assert [(m["branch"], m["pr"], m["pr_state"], m["changed_files"]) for m in members] == [
        ("fix/one", 7, "OPEN", 2),
        ("fix/two", None, None, 0),
    ]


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


def test_agents_of_a_remote_repo_are_those_of_its_sessions(monkeypatch: pytest.MonkeyPatch) -> None:
    agents = [
        {"id": "a", "sessionId": "s-1", "name": "ours", "status": "running"},
        {"id": "b", "sessionId": "s-1", "name": "finished", "status": "completed"},
        {"id": "c", "sessionId": "s-2", "name": "other", "status": "running"},
    ]
    monkeypatch.setattr(sp, "_fetch_pi_ws_json", lambda _path: {"agents": agents})
    assert [a["name"] for a in sp.collect_remote_running_agents(_remote())] == ["ours"]


def test_peers_of_a_remote_repo_are_those_on_its_machine(monkeypatch: pytest.MonkeyPatch) -> None:
    peers = [{"name": "there", "machine": "build-host"}, {"name": "here", "machine": "workstation"}]
    monkeypatch.setattr(sp, "_collect_coms_peers_from_pi_ws", lambda _slugs: peers)
    found = sp.collect_remote_coms_peers(_remote(_worktree("/home/dev/example-repo")))
    assert [p["name"] for p in found] == ["there"]


def test_podman_peer_belongs_to_the_machine_that_started_it(monkeypatch: pytest.MonkeyPatch) -> None:
    raw = {"supervised": True, "project": "demo", "machine": "pi-peer-demo-1"}
    peers = [{**raw, "name": "theirs", "originMachine": "build-host"}, {**raw, "name": "ours"}]
    monkeypatch.setattr(sp, "_fetch_pi_ws_json", lambda _path, **_kw: {"peers": peers})
    monkeypatch.setattr(sp, "coms_cwd_slugs", lambda _path: ["demo"])
    found = sp.collect_remote_coms_peers(_remote(_worktree("/home/dev/example-repo")))
    assert [p["name"] for p in found] == ["theirs"]

    # The same path on the machine of the hub shows only its own peer; a client of a remote hub shows all.
    for remote_hub, names in ((None, ["ours"]), (("hub.example.com", "token"), ["ours", "theirs"])):
        monkeypatch.setattr(sp, "_remote_hub", lambda hub=remote_hub: hub)
        assert [p["name"] for p in sp.collect_coms_peers(Path("/demo"))] == names


def test_unreadable_repo_is_reported_once_until_it_is_readable_again(
    hub: Any, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    hub.targets = [SimpleNamespace(slug="example-repo", repo_path=Path("/nonexistent/example-repo"))]
    states = iter(["transient_error", "transient_error", "valid", "transient_error"])
    monkeypatch.setattr(srv, "_classify_repo_root", lambda _p: next(states))
    for expected in (1, 1, 1, 2):
        assert srv.StatusPageHTTPServer.prune_stale_targets(hub) == []
        assert caplog.text.count("skipping_prune_transient_error") == expected


def test_closed_browser_connection_is_not_printed_as_a_crash(hub: Any, capsys: pytest.CaptureFixture[str]) -> None:
    for error, printed in ((BrokenPipeError("gone"), False), (ValueError("real bug"), True)):
        try:
            raise error
        except (OSError, ValueError):
            hub.handle_error(None, ("127.0.0.1", 1))
        assert ("Traceback" in capsys.readouterr().err) is printed


def test_local_repos_are_refreshed_at_start_also_when_one_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    done: list[str] = []

    def regenerate(target: Any, **_: Any) -> None:
        done.append(target.slug)
        if target.slug == "broken":
            raise OSError("no access")

    monkeypatch.setattr(srv, "regenerate_target", regenerate)
    targets = [SimpleNamespace(slug="broken"), SimpleNamespace(slug="example-repo")]
    server = SimpleNamespace(stop_event=threading.Event(), snapshot_targets=lambda: targets, multi_repo=True)
    srv.refresh_local_repos(server)
    assert done == ["broken", "example-repo"]
    server.stop_event.set()
    srv.refresh_local_repos(server)
    assert len(done) == 2, "nothing is refreshed while the server stops"


@pytest.mark.parametrize("multi_repo", [False, True])
def test_server_refreshes_its_repos_at_start_in_every_mode(monkeypatch: pytest.MonkeyPatch, multi_repo: bool) -> None:
    refreshed = threading.Event()
    locks: list[bool] = []
    target = SimpleNamespace(slug="example-repo", out_dir="out")

    class FakeServer:
        server_port = 47145

        def __init__(self, *_: Any, **kwargs: Any) -> None:
            self.stop_event = kwargs["stop_event"]
            self.multi_repo = multi_repo

        def snapshot_targets(self) -> list[Any]:
            return [target]

        def serve_forever(self) -> None:
            assert refreshed.wait(5)

        def server_close(self) -> None:
            pass

    def regenerate(_target: Any, *, use_global_lock: bool, **_: Any) -> None:
        locks.append(use_global_lock)
        refreshed.set()

    monkeypatch.setattr(srv, "StatusPageHTTPServer", FakeServer)
    monkeypatch.setattr(srv, "build_targets", lambda _args: ([target], multi_repo))
    monkeypatch.setattr(srv, "auto_refresh_loop", lambda _server: None)
    monkeypatch.setattr(srv, "regenerate_target", regenerate)
    monkeypatch.setattr(srv.signal, "signal", lambda *_: None)
    args = ["--bind", "127.0.0.1", "--refresh-interval-minutes", "0", "--no-watch", "--no-lockfile"]
    assert srv.main(args) == 0
    assert locks == [not multi_repo]
