"""Regression tests verifying Python unit-test host/git/repo isolation (issues #1625, #1916)."""

from __future__ import annotations

import importlib.util
import json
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


def test_session_isolates_tmpdir_for_tempfile() -> None:
    """Session configure points TMPDIR/TEMP/TMP and tempfile.gettempdir() at the isolated session temp dir."""
    session_tmp = Path(os.environ["TMPDIR"]).resolve()
    assert session_tmp.is_dir()
    assert os.environ["TEMP"] == os.environ["TMPDIR"]
    assert os.environ["TMP"] == os.environ["TMPDIR"]
    assert Path(tempfile.gettempdir()).resolve() == session_tmp
    assert "pi-pytest-iso-" in str(session_tmp)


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


def test_autouse_fixture_scrubs_prefixed_daemon_env() -> None:
    """Prefix scrubbing removes PI_WS_*, PI_STATUSPAGE_*, PI_COMS_*, PI_PEER_*, PI_PIDASH_*, and PI_PIDIFF_*."""
    prefixes = ("PI_WS_", "PI_STATUSPAGE_", "PI_COMS_", "PI_PEER_", "PI_PIDASH_", "PI_PIDIFF_")
    assert set(prefixes).issubset(conftest.SCRUB_ENV_PREFIXES)
    # The two ports are set to one where nothing listens, so no test falls back to a real server.
    left = {key: value for key, value in os.environ.items() if key.startswith(prefixes)}
    assert left == {"PI_WS_PORT": "1", "PI_PIDASH_PORT": "1"}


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


@pytest.mark.parametrize(
    ("lock_name", "before_payload", "after_payload", "before_alive", "after_alive", "expected_fragment"),
    [
        ("pi-ws-server.lock", {"pid": 12345}, {"pid": 12345}, frozenset({12345}), frozenset(), "died"),
        ("pidash-server.lock", {"pid": 111}, {"pid": 222}, frozenset({111}), frozenset({111, 222}), "111 -> 222"),
        (
            "pi-ws-server.lock",
            {"pid": 111, "port": 19192},
            {"pid": 111, "port": 19999},
            frozenset({111}),
            frozenset({111}),
            "content mutated",
        ),
        ("pidiff-server.lock", None, {"pid": 333}, frozenset(), frozenset(), "created"),
        ("statuspage-server.lock", {"pid": 444}, None, frozenset(), frozenset(), "deleted"),
        ("pidash.lock", {"pid": 555}, {"pid": 555}, frozenset({555}), frozenset({555}), None),
    ],
    ids=["live_daemon_death", "pid_change", "content_mutated", "lockfile_created", "lockfile_deleted", "unchanged"],
)
def test_daemon_lockfile_tripwire_detects_mutations(
    tmp_path: Path,
    lock_name: str,
    before_payload: dict[str, int] | None,
    after_payload: dict[str, int] | None,
    before_alive: frozenset[int],
    after_alive: frozenset[int],
    expected_fragment: str | None,
) -> None:
    """Daemon lockfile tripwire detects daemon death, PID change, metadata edits, creation, and deletion."""
    pi_dir = tmp_path / ".pi"
    pi_dir.mkdir()
    lock_path = pi_dir / lock_name

    if before_payload is not None:
        lock_path.write_text(json.dumps(before_payload), encoding="utf-8")
    before = conftest.snapshot_daemon_lockfiles(tmp_path, is_pid_alive_fn=lambda pid: pid in before_alive)

    if after_payload is None:
        lock_path.unlink(missing_ok=True)
    else:
        lock_path.write_text(json.dumps(after_payload), encoding="utf-8")
    after = conftest.snapshot_daemon_lockfiles(tmp_path, is_pid_alive_fn=lambda pid: pid in after_alive)

    violations = conftest.diff_daemon_snapshots(before, after, is_pid_alive_fn=lambda pid: pid in after_alive)
    if expected_fragment is None:
        assert violations == []
    else:
        assert len(violations) == 1
        assert lock_name in violations[0]
        assert expected_fragment in violations[0]


@pytest.mark.parametrize(
    ("before_content", "after_content", "expect_violation"),
    [
        (None, "v1\n", True),
        ("v1\n", "v2\n", True),
        ("v1\n", None, True),
        ("v1\n", "v1\n", False),
    ],
    ids=["created", "modified", "deleted", "unchanged"],
)
def test_reload_flag_tripwire_detects_mutations(
    tmp_path: Path,
    before_content: str | None,
    after_content: str | None,
    expect_violation: bool,
) -> None:
    """Reload-flag tripwire detects creation, modification, and deletion."""
    flag_path = tmp_path / ".pi" / "run" / "reload.flag"
    flag_path.parent.mkdir(parents=True)

    if before_content is not None:
        flag_path.write_text(before_content, encoding="utf-8")
    before = conftest.snapshot_reload_flags([flag_path])

    if after_content is None:
        flag_path.unlink(missing_ok=True)
    elif after_content != before_content:
        flag_path.write_text(after_content, encoding="utf-8")
    after = conftest.snapshot_reload_flags([flag_path])

    violations = conftest.diff_reload_flags(before, after)
    if expect_violation:
        assert len(violations) == 1
        assert str(flag_path) in violations[0]
    else:
        assert violations == []


def test_import_time_code_runs_under_isolated_home(tmp_path: Path) -> None:
    """Module-level code evaluated during pytest collection already sees isolated HOME and TMPDIR."""
    fake_home = tmp_path / "real-host-home"
    fake_home.mkdir()
    child_test = tmp_path / "test_import_time_iso.py"
    child_test.write_text(
        "import os\n"
        "IMPORT_HOME = os.environ['HOME']\n"
        "IMPORT_ISOLATED = os.environ.get('PI_TEST_ISOLATED')\n"
        "def test_import_time_saw_isolation() -> None:\n"
        f"    assert IMPORT_HOME != {str(fake_home)!r}\n"
        "    assert 'pi-pytest-iso-' in IMPORT_HOME\n"
        "    assert IMPORT_ISOLATED == '1'\n",
        encoding="utf-8",
    )

    conftest_dir = str(REPO_ROOT / "tests" / "python")
    existing_pythonpath = os.environ.get("PYTHONPATH", "")
    pythonpath = f"{conftest_dir}{os.pathsep}{existing_pythonpath}" if existing_pythonpath else conftest_dir
    child_env = os.environ | {"HOME": str(fake_home), "PYTHONPATH": pythonpath}
    proc = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "conftest", str(child_test)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env=child_env,
        check=False,
    )
    assert proc.returncode == 0, f"import-time isolation check failed:\n{proc.stdout}\n{proc.stderr}"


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
