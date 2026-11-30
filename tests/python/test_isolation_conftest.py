"""Regression tests verifying Python unit-test host/git/repo isolation (issue #1625)."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_autouse_fixture_isolates_home_dir() -> None:
    """Every test runs with ``HOME`` and ``USERPROFILE`` pointed at a temp directory."""
    temp_root = Path(tempfile.gettempdir()).resolve()
    home = Path(os.environ["HOME"]).resolve()

    assert home.is_dir()
    assert home.is_relative_to(temp_root)
    assert Path.home().resolve() == home
    assert os.environ["USERPROFILE"] == os.environ["HOME"]


def test_autouse_fixture_isolates_xdg_dirs() -> None:
    """Every test runs with XDG config/data/cache directories under the temp dir."""
    temp_root = Path(tempfile.gettempdir()).resolve()

    for key in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"):
        val = Path(os.environ[key]).resolve()
        assert val.is_dir(), f"{key} directory must exist"
        assert val.is_relative_to(temp_root), f"{key} must live under pytest temp dir"


def test_autouse_fixture_nullifies_git_config_env() -> None:
    """Every test runs with global/system git config nullified and Trail install logs off."""
    assert os.environ["GIT_CONFIG_GLOBAL"] == os.devnull
    assert os.environ["GIT_CONFIG_SYSTEM"] == os.devnull
    assert os.environ["GIT_CONFIG_NOSYSTEM"] == "1"
    assert os.environ["GIT_TERMINAL_PROMPT"] == "0"
    assert os.environ["PI_LOG_TRAIL_INSTALL"] == "off"


def test_autouse_fixture_clears_ambient_host_env() -> None:
    """Ambient git/qodo/statuspage override variables are stripped before each test."""
    for cleared in (
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "QODO_HOME",
        "PI_STATUSPAGE_AI_REVIEWER",
        "PI_STATUSPAGE_E2E_GATE",
        "PI_STATUSPAGE_STAGE_BRANCH",
        "PI_STATUSPAGE_BIND",
    ):
        assert cleared not in os.environ, f"{cleared} must be cleared by conftest.py"


def test_git_subprocesses_do_not_read_host_global_config(tmp_path: Path) -> None:
    """``git config --list --global`` sees nothing because GIT_CONFIG_GLOBAL=/dev/null."""
    proc = subprocess.run(
        ["git", "config", "--list", "--global"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.stdout.strip() == ""


def test_conftest_overrides_poisoned_ambient_env_in_child_pytest() -> None:
    """Poisoned host env vars are overridden/cleared by ``tests/python/conftest.py``."""
    poisoned_env = os.environ | {
        "HOME": "/nonexistent-poison-home",
        "USERPROFILE": "/nonexistent-poison-userprofile",
        "XDG_CONFIG_HOME": "/nonexistent-poison-xdg-config",
        "XDG_DATA_HOME": "/nonexistent-poison-xdg-data",
        "XDG_CACHE_HOME": "/nonexistent-poison-xdg-cache",
        "GIT_CONFIG_GLOBAL": "/nonexistent-poison-gitconfig",
        "GIT_CONFIG_SYSTEM": "/nonexistent-poison-sysconfig",
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_PARAMETERS": "'core.hooksPath=/tmp/evil'",
        "QODO_HOME": "/nonexistent-poison-qodo",
        "PI_STATUSPAGE_AI_REVIEWER": "qodo",
        "PI_STATUSPAGE_E2E_GATE": "on",
        "PI_STATUSPAGE_STAGE_BRANCH": "stage",
        "PI_STATUSPAGE_BIND": "0.0.0.0",
        "PI_LOG_TRAIL_INSTALL": "debug",
    }
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            str(Path(__file__)),
            "-k",
            "test_autouse_fixture_",
        ],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        env=poisoned_env,
        check=False,
    )
    assert proc.returncode == 0, f"child pytest failed:\n{proc.stdout}\n{proc.stderr}"


def test_npm_pack_helper_never_writes_dist_into_real_repo(tmp_path: Path) -> None:
    """Staging ``npm pack`` under ``tmp_path`` never creates dist fixtures inside ``REPO_ROOT``."""
    from test_install import _npm_pack_paths

    dist_targets = (
        REPO_ROOT / "extensions/pidash/pidash-ui/dist/index.html",
        REPO_ROOT / "extensions/pidiff/pidiff-ui/dist/index.html",
    )
    existed_before = {p: p.exists() for p in dist_targets}
    mtimes_before = {p: p.stat().st_mtime_ns for p in dist_targets if p.exists()}

    paths = _npm_pack_paths(tmp_path)
    assert "extensions/pidash/pidash-ui/dist/index.html" in paths
    assert "extensions/pidiff/pidiff-ui/dist/index.html" in paths

    for p in dist_targets:
        assert p.exists() == existed_before[p], f"{p} existence mutated in REPO_ROOT"
        if existed_before[p]:
            assert p.stat().st_mtime_ns == mtimes_before[p], f"{p} was modified in REPO_ROOT"
