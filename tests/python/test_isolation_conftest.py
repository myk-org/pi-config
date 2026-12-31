"""Regression tests verifying Python unit-test host/git/repo isolation (issues #1625, #1916)."""

from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_python_conftest() -> Any:
    """Load ``tests/python/conftest.py`` unambiguously (avoids mypy collision with other conftest.py files)."""
    conftest_path = Path(__file__).with_name("conftest.py")
    spec = importlib.util.spec_from_file_location("_tests_python_conftest", conftest_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


conftest: Any = _load_python_conftest()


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


def test_autouse_fixture_sets_pi_isolation_env() -> None:
    """Every test runs with ``PI_TEST_ISOLATED=1`` and ``PI_CONFIG_DIR`` under temp ``HOME``."""
    expected_pi_dir = Path(os.environ["HOME"]) / ".pi"
    assert os.environ["PI_TEST_ISOLATED"] == "1"
    assert os.environ["PI_CONFIG_DIR"] == str(expected_pi_dir)
    assert expected_pi_dir.is_dir()


def test_autouse_fixture_clears_ambient_host_env() -> None:
    """Ambient git/qodo/statuspage override variables are stripped before each test."""
    for cleared in (
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "QODO_HOME",
        "PI_STATUSPAGE_AI_REVIEWER",
        "PI_STATUSPAGE_E2E_GATE",
        "PI_STATUSPAGE_STAGE_BRANCH",
    ):
        assert cleared not in os.environ, f"{cleared} must be cleared by conftest.py"


def test_autouse_fixture_scrubs_prefixed_daemon_env() -> None:
    """Prefix scrubbing removes PI_WS_*, PI_STATUSPAGE_*, PI_COMS_*, PI_PEER_*, PI_PIDASH_*, and PI_PIDIFF_*."""
    prefixes = ("PI_WS_", "PI_STATUSPAGE_", "PI_COMS_", "PI_PEER_", "PI_PIDASH_", "PI_PIDIFF_")
    assert set(prefixes).issubset(conftest.SCRUB_ENV_PREFIXES)
    # The two ports are set to one where nothing listens, so no test falls back to a real server.
    left = {key: value for key, value in os.environ.items() if key.startswith(prefixes)}
    assert left == {"PI_WS_PORT": "1", "PI_PIDASH_PORT": "1"}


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
        "PI_STATUSPAGE_PORT": "9996",
        "PI_WS_PORT": "9999",
        "PI_WS_LOCKFILE": "/nonexistent-poison-ws.lock",
        "PI_COMS_DIR": "/nonexistent-poison-coms",
        "PI_PEER_CNAME": "poison-peer",
        "PI_PEER_PURPOSE": "poison-purpose",
        "PI_PEER_PROJECT": "poison-project",
        "PI_PEER_SESSION": "/nonexistent-poison-session",
        "PI_PIDASH_PORT": "9998",
        "PI_PIDIFF_PORT": "9997",
        "PI_CONFIG_DIR": "/nonexistent-poison-pi-config",
        "PI_TEST_ISOLATED": "0",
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


@pytest.mark.parametrize("command", ["pkill", "killall"])
def test_path_blocker_shims_block_process_kill_commands(command: str) -> None:
    """``pkill`` and ``killall`` resolve to session blocker shims and exit 126."""
    resolved = shutil.which(command)
    assert resolved is not None
    session_root = Path(tempfile.gettempdir()).resolve().parent
    assert Path(resolved).resolve().is_relative_to(session_root)
    assert Path(resolved).parent.name == "bin"

    proc = subprocess.run(  # test-isolation-ok: tests conftest pkill/killall blocker shim
        [command, "-f", "nonexistent-test-pattern"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 126
    assert "BLOCKED BY TEST ISOLATION" in proc.stderr


def test_session_teardown_fails_when_test_mutates_real_home_daemon_lockfile(tmp_path: Path) -> None:
    """Child pytest fails loudly at session teardown if a test mutates a monitored host lockfile."""
    fake_home = tmp_path / "fake-home"
    (fake_home / ".pi").mkdir(parents=True)
    lock_target = fake_home / ".pi" / "pi-ws-server.lock"

    child_test = tmp_path / "test_mutate_daemon_lockfile.py"
    child_test.write_text(
        "from pathlib import Path\n\n"
        "def test_mutates_host_lockfile() -> None:\n"
        f"    Path({str(lock_target)!r}).write_text('{{\"pid\": 999999}}', encoding='utf-8')\n",
        encoding="utf-8",
    )

    conftest_dir = str(REPO_ROOT / "tests" / "python")
    existing_pythonpath = os.environ.get("PYTHONPATH", "")
    pythonpath = f"{conftest_dir}{os.pathsep}{existing_pythonpath}" if existing_pythonpath else conftest_dir
    child_env = os.environ | {
        "HOME": str(fake_home),
        "USERPROFILE": str(fake_home),
        "PYTHONPATH": pythonpath,
    }

    proc = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "conftest", str(child_test)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env=child_env,
        check=False,
    )
    output = proc.stdout + proc.stderr
    assert proc.returncode != 0, f"expected session teardown failure, got rc=0:\n{output}"
    assert "HOST ISOLATION VIOLATION" in output
    assert "pi-ws-server.lock" in output
