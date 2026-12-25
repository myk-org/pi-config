"""The Status Page never reads a path on a network mount (#1817, #2138).

The mount table and symlinks are fakes; no test touches a real mount, folder, process, or port.
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

STATUSPAGE_DIR = Path(__file__).resolve().parents[2] / "scripts" / "statuspage"
SHARE = "/mnt/share"
MOUNT_TABLE = f"/dev/sda1 / ext4 rw 0 0\n192.0.2.10:/ {SHARE} nfs4 rw 0 0\n"


def _load_mod(name: str, filename: str) -> Any:
    existing = sys.modules.get(name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(name, STATUSPAGE_DIR / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


network_mounts = _load_mod("_statuspage_network_mounts", "network_mounts.py")
server = _load_mod("test_nm_statuspage_server", "statuspage_server.py")
statuspage = _load_mod("test_nm_statuspage_mod", "statuspage.py")
usage_db = _load_mod("test_nm_usage_db", "usage_db.py")


@pytest.fixture
def share(monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    """Fake mount table with a network share; returns the fake symlinks (path -> target)."""
    links: dict[str, str] = {}
    entries = network_mounts.parse_proc_mounts(MOUNT_TABLE)

    def readlink(path: Any) -> str:
        key = os.fspath(path)
        assert not (key + "/").startswith(SHARE + "/"), f"the share was read: {key}"
        if key not in links:
            raise OSError(key)
        return links[key]

    monkeypatch.setattr(network_mounts, "load_mounts", lambda *_a, **_k: entries)
    monkeypatch.setattr(network_mounts, "os", SimpleNamespace(path=os.path, readlink=readlink, getcwd=os.getcwd))
    return links


# ── Mount table ──────────────────────────────────────────────────────────


def _entry(table: str, mountpoint: str) -> Any:
    return next(e for e in network_mounts.parse_proc_mounts(table) if e.mountpoint == mountpoint)


def test_last_mount_on_a_mountpoint_wins() -> None:
    table = f"systemd-1 {SHARE} autofs rw 0 0\n192.0.2.10:/ {SHARE} nfs4 rw 0 0"
    assert _entry(table, SHARE).fstype == "nfs4"


def test_octal_escapes_are_decoded_once() -> None:
    entries = network_mounts.parse_proc_mounts("//nas/x /mnt/my\\040nas\\134040\\011tab cifs rw 0 0\n")
    assert entries[0].mountpoint == "/mnt/my nas\\040\ttab"


def test_unicode_whitespace_does_not_split_a_field() -> None:
    mountpoint = "/mnt/media\u00a0server\u3000dir"
    assert _entry(f"192.0.2.10:/ {mountpoint} nfs4 rw 0 0\n", mountpoint).is_network is True


def test_local_windows_drive_under_wsl_is_local() -> None:
    assert _entry("C: /mnt/c 9p rw,aname=drvfs 0 0\n", "/mnt/c").is_network is False


@pytest.mark.usefixtures("share")
@pytest.mark.parametrize(
    ("path", "on_share"),
    [
        (SHARE, True),
        (f"{SHARE}/repo", True),
        (f"{SHARE}2/repo", False),
        ("/home/dev/repo", False),
    ],
)
def test_path_is_matched_by_whole_folder_names(path: str, on_share: bool) -> None:
    assert (network_mounts.find_network_mount(path) is not None) is on_share


@pytest.mark.parametrize(
    "links",
    [
        pytest.param({"/home/dev/link": f"{SHARE}/repo"}, id="direct"),
        pytest.param({"/home/dev/link": "/home/dev/second", "/home/dev/second": f"{SHARE}/repo"}, id="chain"),
        pytest.param({"/home/dev/link": f"../..{SHARE}/repo"}, id="relative"),
    ],
)
def test_symlink_to_a_share_is_found_without_reading_the_share(share: dict[str, str], links: dict[str, str]) -> None:
    share.update(links)
    assert network_mounts.find_network_mount("/home/dev/link/src") is not None


def test_symlink_loop_ends(share: dict[str, str]) -> None:
    share.update({"/home/dev/a": "/home/dev/b", "/home/dev/b": "/home/dev/a"})
    assert network_mounts.find_network_mount("/home/dev/a") is None


# ── Server ───────────────────────────────────────────────────────────────


def _share_target() -> Any:
    return server.RepoTarget(slug="r", label="r", repo_path=Path(f"{SHARE}/r"), out_dir=Path(f"{SHARE}/r/out"))


@pytest.mark.usefixtures("share")
def test_registry_entry_on_a_share_is_removed(monkeypatch: pytest.MonkeyPatch) -> None:
    saved: list[list[Any]] = []
    monkeypatch.setattr(server, "_load_registry", lambda _p: [{"repo_path": f"{SHARE}/r", "label": "r", "out_dir": ""}])
    monkeypatch.setattr(server, "_save_registry", lambda _p, targets: saved.append(list(targets)))
    registry = SimpleNamespace(is_file=lambda: True)

    targets, _slugs, _paths = server._load_hub_targets(registry)

    assert targets == []
    assert saved == [[]]


def test_registry_entry_on_an_idle_automount_is_kept(monkeypatch: pytest.MonkeyPatch) -> None:
    mount = network_mounts.NetworkMount("/data", "autofs", "systemd-1")
    monkeypatch.setattr(server, "_unavailable_network_mount", lambda _p: mount)
    monkeypatch.setattr(server, "_load_registry", lambda _p: [{"repo_path": "/data/r", "label": "r", "out_dir": ""}])
    monkeypatch.setattr(server, "_save_registry", lambda *_a: pytest.fail("the registry must not change"))

    targets, _slugs, _paths = server._load_hub_targets(SimpleNamespace(is_file=lambda: True))

    assert [str(t.repo_path) for t in targets] == ["/data/r"]


@pytest.mark.usefixtures("share")
def test_repo_on_a_share_cannot_be_registered() -> None:
    with pytest.raises(ValueError, match="network mounts are not read"):
        server.StatusPageHTTPServer.register_repo(SimpleNamespace(), Path(f"{SHARE}/r"))


@pytest.mark.usefixtures("share")
def test_repo_on_a_share_is_not_refreshed() -> None:
    code, detail, _at = server.regenerate_target(_share_target())
    assert (code, detail) == (1, f"network mounts are not read: {SHARE} (nfs4)")


# ── Generator and usage database ─────────────────────────────────────────


@pytest.mark.usefixtures("share")
@pytest.mark.parametrize(
    "argv",
    [
        pytest.param(["--repo-path", f"{SHARE}/r"], id="repo"),
        pytest.param(["--repo-path", "/home/dev/r", "--config", f"{SHARE}/c.json"], id="config"),
    ],
)
def test_generator_refuses_a_share(argv: list[str], capsys: pytest.CaptureFixture[str]) -> None:
    assert statuspage.main(argv) == 1
    assert "network mounts are not read" in capsys.readouterr().err


@pytest.mark.usefixtures("share")
def test_generator_keeps_a_share_path_as_text() -> None:
    assert statuspage._safe_resolve_path(f"{SHARE}/r") == Path(f"{SHARE}/r")


@pytest.mark.usefixtures("share")
def test_usage_database_skips_a_project_on_a_share() -> None:
    dirs = usage_db.default_coms_dirs(extra_project_roots=[f"{SHARE}/r"])
    assert not [d for d in dirs if str(d).startswith(SHARE)]


@pytest.mark.usefixtures("share")
def test_usage_database_skips_a_peers_folder_on_a_share() -> None:
    assert usage_db._load_coms_peer_records(Path(f"{SHARE}/peers")) == []
