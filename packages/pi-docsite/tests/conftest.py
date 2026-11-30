"""Shared pytest isolation fixtures for ``packages/pi-docsite/tests/`` (issue #1625).

Isolates every test from real host HOME/XDG directories, host git config,
ambient env vars, and ``pi_docsite.generate``'s home/git-remote discovery.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pi_docsite.generate as generate_docs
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


def _fake_home(target: Path) -> Any:
    """Return a Path.home classmethod stub bound to ``target``."""
    return classmethod(lambda _cls: target)


@pytest.fixture(autouse=True)
def _isolate_host_environment(
    tmp_path_factory: pytest.TempPathFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> Path:
    """Isolate every pi-docsite test from real host files, git config, and remotes."""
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
    monkeypatch.setenv("PI_LOG_TRAIL_INSTALL", "off")

    for var in _CLEARED_ENV_VARS:
        monkeypatch.delenv(var, raising=False)

    monkeypatch.setattr(generate_docs.Path, "home", _fake_home(home))
    monkeypatch.setattr(generate_docs, "EXAMPLE_SKILL_DEST", home / ".pi" / "agent" / "skills" / "pi-docsite")
    monkeypatch.setattr(generate_docs, "_discover_repo_url", lambda _docs_dir: "")

    return home
