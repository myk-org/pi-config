"""Shared pytest isolation fixtures for ``tests/python/`` (issues #1625, #1916).

Layers enforced automatically for every pytest session and test:
  1. Session-scoped host/XDG/PI_CONFIG_DIR isolation + ambient env scrubbing.
  2. POSIX ``PATH`` blocker shims for ``pkill`` and ``killall`` (exit 126).
  3. Before/after session tripwires over real host daemon lockfiles and
     ``.pi/run/reload.flag`` files that fail loudly if any test mutates them.
  4. Per-test isolated ``HOME``, XDG dirs, ``PI_CONFIG_DIR``, git config, and
     ambient env scrubbing.
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path
from typing import Any

import pytest

DAEMON_LOCKFILE_NAMES: tuple[str, ...] = (
    "pi-ws-server.lock",
    "pidash-server.lock",
    "pidash.lock",
    "pidiff-server.lock",
    "statuspage-server.lock",
)

BLOCKED_SHIM_COMMANDS: tuple[str, ...] = ("pkill", "killall")

SCRUB_ENV_PREFIXES: tuple[str, ...] = (
    "PI_WS_",
    "PI_STATUSPAGE_",
    "PI_COMS_",
    "PI_PEER_",
    "PI_PIDASH_",
    "PI_PIDIFF_",
)

_CLEARED_ENV_VARS: tuple[str, ...] = (
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "QODO_HOME",
    "PI_STATUSPAGE_AI_REVIEWER",
    "PI_STATUSPAGE_E2E_GATE",
    "PI_STATUSPAGE_STAGE_BRANCH",
    "PI_STATUSPAGE_BIND",
    "PI_AGENT_DIR",
    "PI_CODING_AGENT_DIR",
    "PI_SUBAGENT_CHILD",
    "PI_SUBAGENT_NAME",
    "PI_AGENT_NAME",
)

_MAX_LOCKFILE_BYTES = 8192

_BLOCKER_SHIM_SCRIPT = (
    "#!/bin/sh\n"
    "printf \"BLOCKED BY TEST ISOLATION: '%s' is disabled inside unit tests "
    '(inject a stub instead of killing host processes).\\n" "$0" >&2\n'
    "exit 126\n"
)


def is_pid_alive(pid: int) -> bool:
    """Return True when ``pid`` is a positive PID of a live OS process."""
    if isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def read_lockfile_pid(lock_path: Path) -> int | None:
    """Read a positive integer PID from a small regular non-symlink lockfile."""
    try:
        st = lock_path.lstat()
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size > _MAX_LOCKFILE_BYTES:
        return None
    try:
        raw = lock_path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None
    if not raw:
        return None

    try:
        data = json.loads(raw)
    except ValueError:
        data = None

    if isinstance(data, dict):
        pid_val = data.get("pid")
        if isinstance(pid_val, int) and not isinstance(pid_val, bool) and pid_val > 0:
            return pid_val
        return None
    if isinstance(data, int) and not isinstance(data, bool):
        return data if data > 0 else None
    if data is not None:
        return None

    try:
        parsed = int(raw)
    except ValueError:
        return None
    return parsed if parsed > 0 else None


def snapshot_daemon_lockfiles(
    home_dir: Path,
    *,
    is_pid_alive_fn: Callable[[int], bool] = is_pid_alive,
) -> dict[str, dict[str, Any]]:
    """Snapshot real host daemon lockfiles under ``<home_dir>/.pi/``."""
    pi_dir = home_dir / ".pi"
    snapshot: dict[str, dict[str, Any]] = {}
    for name in DAEMON_LOCKFILE_NAMES:
        lock_path = pi_dir / name
        exists = lock_path.exists() or lock_path.is_symlink()
        pid = read_lockfile_pid(lock_path) if exists else None
        alive = bool(pid is not None and is_pid_alive_fn(pid))
        snapshot[name] = {"exists": exists, "pid": pid, "alive": alive}
    return snapshot


def diff_daemon_snapshots(
    before: dict[str, dict[str, Any]],
    after: dict[str, dict[str, Any]],
    *,
    is_pid_alive_fn: Callable[[int], bool] = is_pid_alive,
) -> list[str]:
    """Return human-readable violations for any host daemon or lockfile change."""
    violations: list[str] = []
    empty: dict[str, Any] = {"exists": False, "pid": None, "alive": False}
    for name in sorted(set(before) | set(after)):
        b = before.get(name, empty)
        a = after.get(name, empty)
        b_exists = bool(b.get("exists", False))
        b_pid = b.get("pid")
        b_alive = bool(b.get("alive", False))
        a_exists = bool(a.get("exists", False))
        a_pid = a.get("pid")
        a_alive = bool(a.get("alive", False))

        if b_alive and b_pid is not None and not is_pid_alive_fn(b_pid):
            if a_exists and a_alive and a_pid != b_pid:
                violations.append(f"{name}: live host daemon died and PID changed during tests ({b_pid} -> {a_pid})")
            else:
                violations.append(
                    f"{name}: live host daemon (pid={b_pid}) died during tests "
                    f"(after: exists={a_exists}, pid={a_pid}, alive={a_alive})"
                )
        elif b_alive and not (a_exists and a_alive):
            violations.append(
                f"{name}: live host daemon (pid={b_pid}) is no longer active after tests "
                f"(after: exists={a_exists}, pid={a_pid}, alive={a_alive})"
            )
        elif b_alive and a_pid != b_pid:
            violations.append(f"{name}: live host daemon PID changed during tests ({b_pid} -> {a_pid})")
        elif b_exists != a_exists or b_pid != a_pid:
            if not b_exists and a_exists:
                violations.append(f"{name}: real daemon lockfile created during tests (pid={a_pid})")
            elif b_exists and not a_exists:
                violations.append(f"{name}: real daemon lockfile deleted during tests (before pid={b_pid})")
            else:
                violations.append(f"{name}: real daemon lockfile PID mutated during tests ({b_pid} -> {a_pid})")
    return violations


def collect_reload_flag_paths(repo_root: Path, cwd: Path | None = None) -> list[Path]:
    """Return deduplicated sorted ``.pi/run/reload.flag`` paths for repo root and cwd."""
    candidates = {repo_root.resolve() / ".pi" / "run" / "reload.flag"}
    if cwd is not None:
        candidates.add(cwd.resolve() / ".pi" / "run" / "reload.flag")
    return sorted(candidates)


def snapshot_reload_flags(flag_paths: Sequence[Path]) -> dict[str, str]:
    """Snapshot guarded reload.flag paths as ``MISSING`` or ``<sha256>:<mtime_ns>``."""
    snapshot: dict[str, str] = {}
    for path in flag_paths:
        key = str(path)
        try:
            st = path.stat()
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
        except OSError:
            snapshot[key] = "MISSING"
        else:
            snapshot[key] = f"{digest}:{st.st_mtime_ns}"
    return snapshot


def diff_reload_flags(before: dict[str, str], after: dict[str, str]) -> list[str]:
    """Return violation strings for any guarded reload.flag path whose snapshot changed."""
    violations: list[str] = []
    for path in sorted(set(before) | set(after)):
        b_val = before.get(path, "MISSING")
        a_val = after.get(path, "MISSING")
        if b_val != a_val:
            violations.append(f"{path}: reload.flag mutated during tests ({b_val} -> {a_val})")
    return violations


def create_blocker_shims(bin_dir: Path) -> Path:
    """Create executable blocker shims for ``pkill`` and ``killall`` inside ``bin_dir``."""
    bin_dir.mkdir(parents=True, exist_ok=True)
    for command in BLOCKED_SHIM_COMMANDS:
        shim = bin_dir / command
        shim.write_text(_BLOCKER_SHIM_SCRIPT, encoding="utf-8")
        shim.chmod(0o755)
    return bin_dir


def _scrub_ambient_env(mp: pytest.MonkeyPatch) -> None:
    """Delete known host override variables and all ``SCRUB_ENV_PREFIXES`` variables."""
    for var in _CLEARED_ENV_VARS:
        mp.delenv(var, raising=False)
    for key in list(os.environ):
        if key.startswith(SCRUB_ENV_PREFIXES):
            mp.delenv(key, raising=False)


@pytest.fixture(scope="session", autouse=True)
def _isolate_host_session(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Path]:
    """Isolate the entire pytest session and fail loudly if host daemons or reload flags change."""
    # Capture real host HOME before mutating env so before/after tripwires watch real host state.
    real_home = Path(os.environ.get("HOME") or str(Path.home())).expanduser()
    repo_root = Path(__file__).resolve().parents[2]
    flag_paths = collect_reload_flag_paths(repo_root, Path.cwd())

    before_daemons = snapshot_daemon_lockfiles(real_home)
    before_reload = snapshot_reload_flags(flag_paths)

    base = tmp_path_factory.mktemp("isolated-session")
    home = base / "home"
    pi_dir = home / ".pi"
    xdg_config = base / "xdg-config"
    xdg_data = base / "xdg-data"
    xdg_cache = base / "xdg-cache"
    bin_dir = base / "bin"
    for directory in (home, pi_dir, xdg_config, xdg_data, xdg_cache):
        directory.mkdir(parents=True, exist_ok=True)
    create_blocker_shims(bin_dir)

    mp = pytest.MonkeyPatch()
    real_uv_cache = real_home / ".cache" / "uv"
    if not os.environ.get("UV_CACHE_DIR") and real_uv_cache.is_dir():
        mp.setenv("UV_CACHE_DIR", str(real_uv_cache))

    mp.setenv("HOME", str(home))
    mp.setenv("USERPROFILE", str(home))
    mp.setenv("XDG_CONFIG_HOME", str(xdg_config))
    mp.setenv("XDG_DATA_HOME", str(xdg_data))
    mp.setenv("XDG_CACHE_HOME", str(xdg_cache))
    mp.setenv("PI_CONFIG_DIR", str(pi_dir))
    mp.setenv("PI_TEST_ISOLATED", "1")
    if os.name != "nt":
        current_path = os.environ.get("PATH", "")
        mp.setenv("PATH", f"{bin_dir}{os.pathsep}{current_path}" if current_path else str(bin_dir))
    _scrub_ambient_env(mp)

    try:
        yield home
    finally:
        try:
            after_daemons = snapshot_daemon_lockfiles(real_home)
            after_reload = snapshot_reload_flags(flag_paths)
        finally:
            mp.undo()

        daemon_violations = diff_daemon_snapshots(before_daemons, after_daemons)
        reload_violations = diff_reload_flags(before_reload, after_reload)
        if daemon_violations or reload_violations:
            lines = ["HOST ISOLATION VIOLATION: unit tests mutated real host state!"]
            if daemon_violations:
                lines.append("Daemon lockfile / process violations:")
                lines.extend(f"  - {item}" for item in daemon_violations)
            if reload_violations:
                lines.append("Reload flag violations:")
                lines.extend(f"  - {item}" for item in reload_violations)
            pytest.fail("\n".join(lines), pytrace=False)


@pytest.fixture(autouse=True)
def _isolate_host_environment(
    tmp_path_factory: pytest.TempPathFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> Path:
    """Isolate every pytest test from real host HOME, XDG, git config, and ambient env."""
    base = tmp_path_factory.mktemp("isolated-env")
    home = base / "home"
    pi_dir = home / ".pi"
    xdg_config = base / "xdg-config"
    xdg_data = base / "xdg-data"
    xdg_cache = base / "xdg-cache"
    for directory in (home, pi_dir, xdg_config, xdg_data, xdg_cache):
        directory.mkdir(parents=True, exist_ok=True)

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(xdg_config))
    monkeypatch.setenv("XDG_DATA_HOME", str(xdg_data))
    monkeypatch.setenv("XDG_CACHE_HOME", str(xdg_cache))
    monkeypatch.setenv("PI_CONFIG_DIR", str(pi_dir))
    monkeypatch.setenv("PI_TEST_ISOLATED", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_SYSTEM", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_TERMINAL_PROMPT", "0")
    existing_ceilings = [c for c in os.environ.get("GIT_CEILING_DIRECTORIES", "").split(os.pathsep) if c]
    for ceiling in (str(tmp_path_factory.getbasetemp()), str(base)):
        if ceiling not in existing_ceilings:
            existing_ceilings.append(ceiling)
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", os.pathsep.join(existing_ceilings))
    monkeypatch.setenv("PI_LOG_TRAIL_INSTALL", "off")
    _scrub_ambient_env(monkeypatch)

    return home
