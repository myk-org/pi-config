"""Shared pytest isolation fixtures for ``tests/python/`` (issue #1625).

Every test runs by default with isolated ``HOME``/XDG directories under a
per-test temporary directory, nullified global/system git config, disabled
Trail install logging, and cleared ambient host/statuspage/qodo env vars so
unit tests can never read or mutate real host files or inherit host gitconfig.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

_CLEARED_ENV_VARS: tuple[str, ...] = (
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "QODO_HOME",
    "PI_STATUSPAGE_AI_REVIEWER",
    "PI_STATUSPAGE_E2E_GATE",
    "PI_STATUSPAGE_STAGE_BRANCH",
    "PI_STATUSPAGE_BIND",
)


@pytest.fixture(autouse=True)
def _isolate_host_environment(
    tmp_path_factory: pytest.TempPathFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> Path:
    """Isolate every pytest test from real host HOME, XDG, git config, and ambient env."""
    base = tmp_path_factory.mktemp("isolated-env")
    home = base / "home"
    xdg_config = base / "xdg-config"
    xdg_data = base / "xdg-data"
    xdg_cache = base / "xdg-cache"
    for directory in (home, xdg_config, xdg_data, xdg_cache):
        directory.mkdir(parents=True, exist_ok=True)

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(xdg_config))
    monkeypatch.setenv("XDG_DATA_HOME", str(xdg_data))
    monkeypatch.setenv("XDG_CACHE_HOME", str(xdg_cache))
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

    for var in _CLEARED_ENV_VARS:
        monkeypatch.delenv(var, raising=False)

    return home
