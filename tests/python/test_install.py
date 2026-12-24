"""Regression tests for installer Vertex sources and settings detection."""

from __future__ import annotations

import importlib
import json
import logging
import multiprocessing
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))

from install_sources import (  # noqa: E402
    NPM_FILES_FORBIDDEN_TREES,
    NPM_FILES_REQUIRED,
    NPM_PACK_REQUIRED_PATHS,
    PI_CONFIG_GIT,
    PI_CONFIG_NPM,
    PI_VERTEX_GIT,
    PI_VERTEX_NPM,
    PI_VERTEX_SETTINGS_MARKER,
    PI_WEB_ACCESS_NPM,
    RETIRED_VERTEX_GIT,
    create_logger,
    is_pi_pkg_installed,
    is_quoted_package_source,
    is_vertex_registered,
    npm_files_field_ships_pidash_pidiff,
    npm_pack_paths_include_pidash_pidiff_runtime,
    npm_pack_paths_include_ui_dist,
    pi_config_pi_cmd,
    should_migrate_pi_config_to_npm,
    should_migrate_vertex_to_npm,
    vertex_pi_cmd,
)

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def _isolate_install_module_home(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep ``install.HOME`` aligned with the per-test isolated ``HOME``."""
    monkeypatch.delenv("PI_CODING_AGENT_DIR", raising=False)
    install = sys.modules.get("install")
    if install is not None:
        monkeypatch.setattr(install, "HOME", Path.home())


def _isolated_trail_auditor_env(tmp_path: Path, base_env: dict[str, str] | None = None) -> dict[str, str]:
    """Isolate ``trail-allow-scripts.mjs`` subprocesses from host HOME and log output."""
    env = dict(base_env if base_env is not None else os.environ)
    isolated_home = tmp_path / "trail-auditor-home"
    isolated_home.mkdir(parents=True, exist_ok=True)
    env["HOME"] = str(isolated_home)
    env["PI_LOG_TRAIL_INSTALL"] = "off"
    return env


def _publish_trail_worker(
    prefix_raw: str,
    marker: str,
    inside: Any,
    release: Any,
    results: Any,
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    prefix = Path(prefix_raw)
    trail_prefix = prefix / "lib/trail-prefix"
    trail_bin = prefix / "bin/trail"
    stage = trail_prefix.parent / f".trail-prefix-{marker}"
    stage.mkdir()
    (stage / "marker").write_text(marker)
    (stage / "bin").mkdir()
    (stage / "bin/trail").write_text(marker)
    replace = install.os.replace

    def controlled_replace(source: Path, destination: Path) -> None:
        if Path(source) == stage:
            inside.set()
            if release is not None and not release.wait(5):
                raise TimeoutError("publication pause timed out")
        replace(source, destination)

    install.os.replace = controlled_replace
    try:
        install._publish_trail(stage, trail_prefix, trail_bin, prefix / ".trail-install.lock")
        results.put((marker, None))
    except BaseException as exc:
        results.put((marker, repr(exc)))


def test_vertex_detection_requires_nested_settings_marker() -> None:
    nested = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    unregistered_root = '{"packages":["git:github.com/myk-org/pi-config"]}'
    npm_registered = '{"packages":["npm:@myk-org/pi-vertex-claude"]}'
    # Clone already contains packages/pi-vertex-claude; settings text is the source of truth.
    assert is_pi_pkg_installed(nested, PI_VERTEX_SETTINGS_MARKER) is True
    assert is_pi_pkg_installed(unregistered_root, PI_VERTEX_SETTINGS_MARKER) is False
    assert is_pi_pkg_installed("{}", PI_VERTEX_SETTINGS_MARKER) is False
    assert is_vertex_registered(nested) is True
    assert is_vertex_registered(npm_registered) is True
    assert is_vertex_registered('{"packages":["git:github.com/myk-org/pi-config","npm:pi-web-access"]}') is False


def test_vertex_migration_actively_replaces_stale_legacy_source() -> None:
    """A stale legacy entry must trigger migration, not be silently tolerated
    forever — that was the bug: skip-if-present let the racing git-subdir
    source live on indefinitely.
    """
    legacy_only = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    npm_only = '{"packages":["npm:@myk-org/pi-vertex-claude"]}'
    both = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude","npm:@myk-org/pi-vertex-claude"]}'
    assert should_migrate_vertex_to_npm(legacy_only) is True
    assert should_migrate_vertex_to_npm(npm_only) is False
    assert should_migrate_vertex_to_npm(both) is True
    assert should_migrate_vertex_to_npm('{"packages":["npm:pi-web-access"]}') is False

    assert vertex_pi_cmd(False) == f"pi install {PI_VERTEX_NPM}"
    assert vertex_pi_cmd(True) == f"pi update {PI_VERTEX_NPM}"
    # Legacy git-subdir source must never reappear as the *install* target —
    # it races the parent pi-config updater over the same working tree.
    assert RETIRED_VERTEX_GIT not in vertex_pi_cmd(False)
    assert f"pi install {PI_VERTEX_GIT}" not in vertex_pi_cmd(False)
    migrate = vertex_pi_cmd(False, legacy_only)
    assert f"pi uninstall {PI_VERTEX_GIT}" in migrate
    assert f"pi install {PI_VERTEX_NPM}" in migrate


def test_pi_config_migration_moves_root_git_clone_to_npm() -> None:
    git_only = '{"packages":["git:github.com/myk-org/pi-config"]}'
    npm_only = '{"packages":["npm:pi-orchestrator-config"]}'
    both = '{"packages":["git:github.com/myk-org/pi-config","npm:pi-orchestrator-config"]}'
    vertex_git = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    # The vertex subdir must not be mistaken for a root pi-config clone.
    assert is_quoted_package_source(git_only, PI_CONFIG_GIT) is True
    assert is_quoted_package_source(vertex_git, PI_CONFIG_GIT) is False
    assert should_migrate_pi_config_to_npm(git_only) is True
    assert should_migrate_pi_config_to_npm(npm_only) is False
    assert should_migrate_pi_config_to_npm(both) is True
    assert should_migrate_pi_config_to_npm(vertex_git) is False
    assert pi_config_pi_cmd(False) == f"pi install {PI_CONFIG_NPM}"
    assert pi_config_pi_cmd(True) == f"pi update {PI_CONFIG_NPM}"
    migrate = pi_config_pi_cmd(False, git_only)
    assert f"pi uninstall {PI_CONFIG_GIT}" in migrate
    assert f"pi install {PI_CONFIG_NPM}" in migrate
    assert pi_config_pi_cmd(True, both) == f"pi uninstall {PI_CONFIG_GIT}"


def _package_files_field() -> list[str]:
    data = json.loads((REPO / "package.json").read_text())
    files = data["files"]
    assert isinstance(files, list)
    return files


def _stage_npm_pack_copy(stage: Path) -> None:
    """Stage a temporary copy of packable repo entries so ``npm pack`` never writes to ``REPO``.

    Gitignored ``dist/`` and ``extensions-dist/`` may be absent on a clean
    checkout. Write minimal fixtures only inside ``stage`` so ``npm pack
    --ignore-scripts`` still lists dashboard and precompiled extension
    entrypoints without mutating the real repo tree.
    """
    log = create_logger("install-test")
    stage.mkdir(parents=True, exist_ok=True)
    ignore = shutil.ignore_patterns("node_modules", ".git", "__pycache__", ".venv", "*.pyc")
    pkg_data = json.loads((REPO / "package.json").read_text(encoding="utf-8"))
    top_entries = {
        "package.json",
        "README.md",
        "LICENSE",
        "CHANGELOG.md",
        ".gitignore",
        ".npmignore",
        *(entry.split("/", 1)[0] for entry in pkg_data.get("files", []) if entry and not entry.startswith("!")),
    }
    for name in sorted(top_entries):
        src = REPO / name
        dst = stage / name
        if not src.exists() or dst.exists():
            continue
        if src.is_dir():
            shutil.copytree(src, dst, ignore=ignore)
        else:
            shutil.copy2(src, dst)

    for rel in (
        "extensions/pidash/pidash-ui/dist/index.html",
        "extensions/pidiff/pidiff-ui/dist/index.html",
    ):
        path = stage / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file():
            log.debug("ui dist already present in stage path=%s", path)
            continue
        path.write_text("<!doctype html><title>pack-fixture</title>\n", encoding="utf-8")
        log.debug("wrote ui dist pack fixture in stage path=%s", path)

    for rel, content in (
        ("extensions-dist/index.mjs", "export default async function registerAllExtensions() {}\n"),
        ("extensions-dist/package.json", '{\n  "type": "module"\n}\n'),
    ):
        path = stage / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file():
            log.debug("extensions-dist file already present in stage path=%s", path)
            continue
        path.write_text(content, encoding="utf-8")
        log.debug("wrote extensions-dist pack fixture in stage path=%s", path)


def _npm_pack_paths(stage: Path) -> list[str]:
    pkg_stage = stage / "pkg"
    stage_home = stage / "home"
    stage_home.mkdir(parents=True, exist_ok=True)
    _stage_npm_pack_copy(pkg_stage)
    env = os.environ | {
        "HOME": str(stage_home),
        "npm_config_cache": str(stage_home / ".npm"),
    }
    result = subprocess.run(
        ["npm", "pack", "--dry-run", "--json", "--ignore-scripts"],
        cwd=pkg_stage,
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    payload = json.loads(result.stdout)
    listing = payload[0] if isinstance(payload, list) else payload
    return [entry["path"] if isinstance(entry, dict) else entry for entry in listing["files"]]


@pytest.fixture(scope="module")
def npm_pack_paths(tmp_path_factory: pytest.TempPathFactory) -> list[str]:
    return _npm_pack_paths(tmp_path_factory.mktemp("npm-pack-stage"))


def test_package_json_files_field_and_prepack_ship_pidash_pidiff() -> None:
    files = _package_files_field()
    assert npm_files_field_ships_pidash_pidiff(files) is True
    for entry in NPM_FILES_REQUIRED:
        assert entry in files
    for glob in NPM_FILES_FORBIDDEN_TREES:
        assert glob not in files
    scripts = json.loads((REPO / "package.json").read_text())["scripts"]
    assert scripts["prepack"] == "npm run build:extensions -- --prune-all && npm run build:extension-uis"
    assert "build-extensions.mjs" in scripts["build:extensions"]
    assert "build-extension-uis.sh" in scripts["build:extension-uis"]
    assert "prepublishOnly" not in scripts


def test_npm_pack_includes_runtime_daemons_and_ui_dist(npm_pack_paths: list[str]) -> None:
    assert npm_pack_paths_include_pidash_pidiff_runtime(npm_pack_paths) is True
    assert npm_pack_paths_include_ui_dist(npm_pack_paths) is True
    for required in NPM_PACK_REQUIRED_PATHS:
        assert required in npm_pack_paths
    assert "extensions/pidash/pidash-ui/package.json" in npm_pack_paths
    assert "extensions/pidiff/pidiff-ui/package.json" in npm_pack_paths


def _prereqs(*, node: bool = True, git: bool = True, pi: bool = True, uv: bool = True) -> dict[str, bool]:
    return {"node": node, "git": git, "pi": pi, "uv": uv}


def _stub_questionary() -> None:
    if "questionary" in sys.modules:
        return
    q = ModuleType("questionary")
    q.__dict__.update({
        "Choice": type("Choice", (), {}),
        "Style": lambda *_args: None,
        "confirm": lambda *_args, **_kwargs: None,
        "checkbox": lambda *_args, **_kwargs: None,
    })
    sys.modules["questionary"] = q


def _tool(
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    *,
    node: bool = True,
    installed: str | None = None,
) -> Any:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", Path.home())
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 1, stdout="", stderr=""),
    )
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda candidate, *_args, **_kwargs: installed if candidate == name else None,
    )
    for step in install.build_steps(_prereqs(node=node)):
        for tool in step.tools:
            if tool.name == name:
                return tool
    raise AssertionError(f"{name} tool missing from build_steps")


def test_trail_native_install_uses_audited_strict_npm12_installer(monkeypatch: pytest.MonkeyPatch) -> None:
    tool = _tool(monkeypatch, "trail")
    assert tool.install_fn
    assert not tool.install_cmd


def test_show_summary_does_not_print_unaudited_npm_install_for_failed_trail(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    tool = _tool(monkeypatch, "trail")
    install = importlib.import_module("install")
    install.show_summary(0, 1, 0, [tool])
    out = capsys.readouterr().out
    assert "re-run the installer to retry" in out
    assert "npm install -g @trailhq/trail-code" not in out


def _write_package(path: Path, manifest: dict[str, Any]) -> None:
    path.mkdir(parents=True, exist_ok=True)
    (path / "package.json").write_text(json.dumps(manifest))


def test_trail_script_audit_covers_reachable_hoisted_optional_and_missing(tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")

    def root_of(name: str) -> Path:
        return tmp_path / name / "node_modules/@trailhq/trail-code"

    # Reachable nested lifecycle package is audited; unrelated sibling is not.
    root = root_of("nested")
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native-dependency": "1"}})
    _write_package(
        root / "node_modules/native-dependency",
        {"name": "native-dependency", "scripts": {"install": "build"}},
    )
    _write_package(root / "node_modules/unrelated", {"name": "unrelated", "scripts": {"install": "bad"}})
    assert install._install_script_packages(root, root.parents[1]) == ["native-dependency"]

    # Fully hoisted required dependency is still found.
    root = root_of("hoisted")
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native-dependency": "1"}})
    _write_package(
        root.parents[1] / "native-dependency",
        {"name": "native-dependency", "scripts": {"install": "build"}},
    )
    assert install._install_script_packages(root, root.parents[1]) == ["native-dependency"]

    # Omitted optional dependency is tolerated.
    root = root_of("optional")
    _write_package(root, {"name": "@trailhq/trail-code", "optionalDependencies": {"other-platform": "1"}})
    assert install._install_script_packages(root, root.parents[1]) == []

    # Missing required dependency is rejected.
    root = root_of("missing")
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"required": "1"}})
    with pytest.raises(FileNotFoundError, match="required"):
        install._install_script_packages(root, root.parents[1])


def test_trail_script_audit_standalone_fallback_without_sibling_auditor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    standalone_script = tmp_path / "standalone/install.py"
    standalone_script.parent.mkdir(parents=True)
    standalone_script.write_text("# standalone\n")
    monkeypatch.setattr(install, "__file__", str(standalone_script))

    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native-dependency": "1"}})
    _write_package(
        tmp_path / "node_modules/native-dependency",
        {"name": "native-dependency", "scripts": {"install": "build"}},
    )

    assert install._install_script_packages(root, tmp_path / "node_modules") == ["native-dependency"]


def _run_trail_auditor(root: Path, *, debug: bool = True) -> subprocess.CompletedProcess[str]:
    env = os.environ | {
        "HOME": str(root.parents[2]),
        "PI_LOG_TRAIL_INSTALL": "debug" if debug else "off",
    }
    return subprocess.run(
        ["node", str(REPO / "scripts/trail-allow-scripts.mjs"), str(root), str(root.parents[1])],
        capture_output=True,
        text=True,
        env=env,
    )


def _trail_auditor_log(root: Path) -> str:
    return (root.parents[2] / ".pi/logs/trail-install/install.log").read_text()


def test_docker_trail_auditor_exit_behavior_for_hoisted_optional_and_missing(tmp_path: Path) -> None:
    root = tmp_path / "hoisted/node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native-dependency": "1"}})
    _write_package(
        tmp_path / "hoisted/node_modules/native-dependency",
        {"name": "native-dependency", "scripts": {"install": "build"}},
    )
    result = _run_trail_auditor(root)
    assert result.returncode == 0
    assert result.stdout == "native-dependency"
    assert result.stderr == ""

    root = tmp_path / "optional/node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "optionalDependencies": {"other-platform": "1"}})
    assert _run_trail_auditor(root).returncode == 0

    root = tmp_path / "missing/node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"required": "1"}})
    result = _run_trail_auditor(root)
    assert result.returncode != 0
    assert "required Trail dependency is not installed: required" in result.stderr


def test_docker_trail_auditor_debug_log_redacts_paths_and_defaults_off(tmp_path: Path) -> None:
    debug_root = tmp_path / "debug/node_modules/@trailhq/trail-code"
    _write_package(debug_root, {"name": "@trailhq/trail-code", "dependencies": {"dependency": "1"}})
    _write_package(debug_root / "node_modules/dependency", {"name": "dependency"})

    result = _run_trail_auditor(debug_root)
    assert result.returncode == 0
    assert str(tmp_path) not in _trail_auditor_log(debug_root)

    quiet_root = tmp_path / "quiet/node_modules/@trailhq/trail-code"
    _write_package(quiet_root, {"name": "@trailhq/trail-code", "dependencies": {"dependency": "1"}})
    _write_package(quiet_root / "node_modules/dependency", {"name": "dependency"})

    result = _run_trail_auditor(quiet_root, debug=False)
    assert result.returncode == 0
    assert result.stderr == ""
    assert not (quiet_root.parents[2] / ".pi/logs/trail-install/install.log").exists()


def _successful_trail_install(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[Path, list[list[str]], list[Path], set[str]]:
    _stub_questionary()
    install = importlib.import_module("install")
    prefix = tmp_path / "global"
    calls: list[list[str]] = []
    stages: list[Path] = []
    observations: set[str] = set()
    real_run = subprocess.run

    def run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        if cmd == ["npm", "prefix", "-g"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=str(prefix))
        if len(cmd) >= 2 and cmd[0] == "node" and cmd[1].endswith("trail-allow-scripts.mjs"):
            return real_run(cmd, **{**kwargs, "env": _isolated_trail_auditor_env(tmp_path, kwargs.get("env"))})
        if cmd[:3] == ["npm", "install", "-g"]:
            stage = Path(cmd[cmd.index("--prefix") + 1])
            stages.append(stage)
            if len(stages) == 2:
                if not stages[0].exists():
                    observations.add("audit-cleaned")
                if (stage / "lib").is_dir():
                    observations.add("stage-prepared")
            root = stage / "lib/node_modules/@trailhq/trail-code"
            _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native": "1"}})
            _write_package(stage / "lib/node_modules/native", {"name": "native", "scripts": {"install": "build"}})
            (stage / "bin").mkdir()
            (stage / "bin/trail").write_text("#!/bin/sh\n")
        elif cmd[-1:] == ["--version"] and not (prefix / "lib/trail-prefix").exists():
            observations.add("verified-before-publication")
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(install.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "12.0.2")
    monkeypatch.setattr(install.subprocess, "run", run)
    install.install_trail()
    return prefix, calls, stages, observations


def test_trail_native_install_uses_fresh_stages_and_publishes_verified_install(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prefix, calls, stages, observations = _successful_trail_install(tmp_path, monkeypatch)
    # Two fresh staging prefixes; the audit stage is cleaned and re-prepared.
    assert stages[0] != stages[1]
    assert not stages[0].exists()
    assert {"audit-cleaned", "stage-prepared"} <= observations
    # Secure npm commands: audited install, script audit, strict scoped install.
    assert calls[0] == ["npm", "prefix", "-g"]
    audit_cmd, auditor_cmd, install_cmd = calls[1:4]
    assert audit_cmd[5:] == ["@trailhq/trail-code@latest", "--ignore-scripts"]
    assert auditor_cmd[0] == "node"
    assert auditor_cmd[1].endswith("trail-allow-scripts.mjs")
    assert install_cmd == [
        "npm",
        "install",
        "-g",
        "--prefix",
        str(stages[1]),
        "@trailhq/trail-code@latest",
        "--allow-scripts=native",
        "--strict-allow-scripts",
    ]
    # Publication happens only after `trail --version` verified the staged install.
    assert calls[4] == [str(stages[1] / "bin/trail"), "--version"]
    assert "verified-before-publication" in observations
    published = prefix / "lib/trail-prefix"
    assert (published / "lib/node_modules/@trailhq/trail-code/package.json").is_file()
    assert (prefix / "bin/trail").readlink() == Path("../lib/trail-prefix/bin/trail")


def _failed_second_trail_install(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path, list[Path]]:
    _stub_questionary()
    install = importlib.import_module("install")
    prefix = tmp_path / "global"
    completed = prefix / "lib/trail-prefix"
    completed.mkdir(parents=True)
    (completed / "marker").write_text("old")
    trail_bin = prefix / "bin/trail"
    trail_bin.parent.mkdir(parents=True)
    trail_bin.symlink_to("../lib/trail-prefix/bin/trail")
    stages: list[Path] = []
    real_run = subprocess.run

    def run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if cmd == ["npm", "prefix", "-g"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=str(prefix))
        if len(cmd) >= 2 and cmd[0] == "node" and cmd[1].endswith("trail-allow-scripts.mjs"):
            return real_run(cmd, **{**kwargs, "env": _isolated_trail_auditor_env(tmp_path, kwargs.get("env"))})
        if cmd[:3] == ["npm", "install", "-g"]:
            stage = Path(cmd[cmd.index("--prefix") + 1])
            stages.append(stage)
            if len(stages) == 2:
                raise subprocess.CalledProcessError(1, cmd)
            root = stage / "lib/node_modules/@trailhq/trail-code"
            _write_package(root, {"name": "@trailhq/trail-code", "scripts": {"install": "build"}})
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(install.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "12.0.2")
    monkeypatch.setattr(install.subprocess, "run", run)
    with pytest.raises(subprocess.CalledProcessError):
        install.install_trail()
    return completed, trail_bin, stages


def test_trail_native_install_failed_second_install_cleans_stages_and_keeps_published(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    completed, trail_bin, stages = _failed_second_trail_install(tmp_path, monkeypatch)
    assert len(stages) == 2
    assert all(not stage.exists() for stage in stages)
    assert (completed / "marker").read_text() == "old"
    assert trail_bin.readlink() == Path("../lib/trail-prefix/bin/trail")


@pytest.mark.parametrize("prefix_output", ["", ".", "relative/prefix", "/"])
def test_trail_native_install_rejects_unsafe_npm_prefix(
    prefix_output: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.chdir(tmp_path)
    completed = tmp_path / "lib/trail-prefix"
    completed.mkdir(parents=True)
    (completed / "marker").write_text("old")
    trail_bin = tmp_path / "bin/trail"
    trail_bin.parent.mkdir(parents=True)
    trail_bin.symlink_to("../lib/trail-prefix/bin/trail")

    monkeypatch.setattr(install.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "12.0.2")
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=prefix_output),
    )

    with pytest.raises(RuntimeError, match="safe absolute path"):
        install.install_trail()

    assert (completed / "marker").read_text() == "old"
    assert trail_bin.readlink() == Path("../lib/trail-prefix/bin/trail")


@pytest.mark.parametrize("kind", ["empty", "cwd", "file-ancestor", "unwritable"])
def test_npm_prefix_validation_rejects_unsafe_prefixes(
    kind: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    prefix_output = ""
    if kind == "empty":
        # Empty output must be rejected before any path resolution.
        monkeypatch.setattr(Path, "resolve", lambda _path: pytest.fail("empty prefix was resolved"))
    elif kind == "cwd":
        monkeypatch.chdir(tmp_path)
        prefix_output = str(tmp_path)
    elif kind == "file-ancestor":
        ancestor = tmp_path / "file"
        ancestor.write_text("not a directory")
        prefix_output = str(ancestor / "child")
    else:  # unwritable prefix and unwritable fallback
        home = tmp_path / "home"
        home.mkdir()
        monkeypatch.setattr(install, "HOME", home)
        monkeypatch.setattr(install.os, "access", lambda _path, _mode: False)
        prefix_output = str(tmp_path / "custom")

    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=prefix_output),
    )
    with pytest.raises(RuntimeError, match="safe absolute path"):
        install._ensure_writable_npm_prefix()


def test_npm_prefix_validation_accepts_writable_home_and_custom_prefixes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")

    home = tmp_path / "home"
    prefix = home / ".npm-global"
    home.mkdir()
    monkeypatch.chdir(home)
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=str(prefix)),
    )
    assert install._ensure_writable_npm_prefix() == prefix

    for name in ("temporary", "custom"):
        custom = tmp_path / name
        custom.mkdir()
        monkeypatch.setattr(
            install.subprocess,
            "run",
            lambda cmd, _p=custom, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=str(_p)),
        )
        assert install._ensure_writable_npm_prefix() == custom


def test_trail_native_install_checks_npm_prefix_command(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "12.0.2")

    def run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        assert cmd == ["npm", "prefix", "-g"]
        assert kwargs["check"] is True
        raise subprocess.CalledProcessError(1, cmd)

    monkeypatch.setattr(install.subprocess, "run", run)

    with pytest.raises(subprocess.CalledProcessError):
        install.install_trail()

    assert not (tmp_path / "lib/trail-prefix").exists()


def test_trail_publication_restores_previous_install_when_link_replace_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    prefix = tmp_path / "global"
    trail_prefix = prefix / "lib/trail-prefix"
    trail_bin = prefix / "bin/trail"
    trail_prefix.mkdir(parents=True)
    (trail_prefix / "marker").write_text("old")
    trail_bin.parent.mkdir(parents=True)
    trail_bin.symlink_to("../lib/trail-prefix/bin/trail")
    stage = Path(tempfile.mkdtemp(prefix=".trail-prefix-", dir=trail_prefix.parent))
    (stage / "marker").write_text("new")
    replace = install.os.replace

    def fail_link_replace(source: Path, destination: Path) -> None:
        if destination == trail_bin:
            raise OSError("link publication failed")
        replace(source, destination)

    monkeypatch.setattr(install.os, "replace", fail_link_replace)

    with pytest.raises(OSError, match="link publication failed"):
        install._publish_trail(stage, trail_prefix, trail_bin, prefix / ".trail-install.lock")

    assert (trail_prefix / "marker").read_text() == "old"
    assert trail_bin.readlink() == Path("../lib/trail-prefix/bin/trail")
    artifacts = (
        stage,
        stage.with_name(f"{stage.name}.previous"),
        trail_bin.with_name(f".{stage.name}-trail"),
    )
    assert all(not artifact.exists() and not artifact.is_symlink() for artifact in artifacts)
    assert list(trail_prefix.parent.glob(".trail-prefix-*.previous")) == []


def test_trail_publication_serializes_overlapping_attempts(tmp_path: Path) -> None:
    _stub_questionary()
    prefix = tmp_path / "global"
    trail_prefix = prefix / "lib/trail-prefix"
    trail_bin = prefix / "bin/trail"
    trail_prefix.parent.mkdir(parents=True)
    trail_bin.parent.mkdir(parents=True)
    context = multiprocessing.get_context("spawn")
    first_inside = context.Event()
    release_first = context.Event()
    second_inside = context.Event()
    results = context.Queue()

    first = context.Process(
        target=_publish_trail_worker,
        args=(str(prefix), "first", first_inside, release_first, results),
    )
    second = context.Process(
        target=_publish_trail_worker,
        args=(str(prefix), "second", second_inside, None, results),
    )
    first.start()
    assert first_inside.wait(5)
    second.start()
    second_inspected_shared_state = second_inside.wait(1)
    release_first.set()
    first.join(5)
    second.join(5)

    assert not second_inspected_shared_state
    assert first.exitcode == second.exitcode == 0
    assert sorted(results.get(timeout=1) for _ in range(2)) == [("first", None), ("second", None)]
    assert (trail_prefix / "marker").read_text() == "second"
    assert trail_bin.readlink() == Path("../lib/trail-prefix/bin/trail")
    assert trail_bin.resolve().read_text() == "second"
    assert list(trail_prefix.parent.glob(".trail-prefix-*")) == []


def test_publication_lock_emits_structured_failure_diagnostic(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")

    class Fcntl:
        LOCK_EX = 1
        LOCK_UN = 2

        @staticmethod
        def flock(_lock: Any, _mode: int) -> None:
            raise OSError("lock failed")

    monkeypatch.setitem(sys.modules, "fcntl", Fcntl)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    caplog.set_level("DEBUG", logger="install")
    lock_path = tmp_path / "secret-lock-path"

    with pytest.raises(OSError, match="lock failed"), install._publication_lock(lock_path):
        pass

    message = caplog.records[-1].getMessage()
    assert "event=failure" in message
    assert "phase=acquire" in message
    assert "platform=Linux" in message
    assert "lock_id=" in message
    assert str(lock_path) not in message


def test_windows_lock_serializes_contention_and_releases(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    locked = threading.Lock()
    calls: list[int] = []

    class Msvcrt:
        LK_LOCK = 1
        LK_UNLCK = 2

        @staticmethod
        def locking(_fd: int, mode: int, _size: int) -> None:
            calls.append(mode)
            (locked.acquire if mode == Msvcrt.LK_LOCK else locked.release)()

    monkeypatch.setitem(sys.modules, "msvcrt", Msvcrt)
    monkeypatch.setattr(install, "SYSTEM", "Windows")
    first_inside = threading.Event()
    release_first = threading.Event()
    second_inside = threading.Event()

    def hold(inside: threading.Event, release: threading.Event | None) -> None:
        with install._publication_lock(tmp_path / "lock"):
            inside.set()
            if release is not None:
                assert release.wait(5)

    first = threading.Thread(target=hold, args=(first_inside, release_first))
    second = threading.Thread(target=hold, args=(second_inside, None))
    first.start()
    assert first_inside.wait(5)
    second.start()
    time.sleep(0.1)
    assert not second_inside.is_set()
    release_first.set()
    first.join(5)
    second.join(5)

    assert second_inside.is_set()
    # Every acquisition is paired with a release: two locks, two unlocks.
    assert calls.count(Msvcrt.LK_LOCK) == calls.count(Msvcrt.LK_UNLCK) == 2


def test_trail_publication_rolls_back_with_windows_lock(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    prefix = tmp_path / "global"
    trail_prefix = prefix / "lib/trail-prefix"
    trail_bin = prefix / "bin/trail"
    trail_prefix.mkdir(parents=True)
    (trail_prefix / "marker").write_text("old")
    trail_bin.parent.mkdir(parents=True)
    monkeypatch.setattr(Path, "symlink_to", lambda _self, _target: None)
    stage = trail_prefix.parent / ".trail-prefix-new"
    stage.mkdir()
    (stage / "marker").write_text("new")
    replace = install.os.replace

    class Msvcrt:
        LK_LOCK = 1
        LK_UNLCK = 2

        @staticmethod
        def locking(_fd: int, _mode: int, _size: int) -> None:
            pass

    def fail_link_replace(source: Path, destination: Path) -> None:
        if destination == trail_bin:
            raise OSError("link publication failed")
        replace(source, destination)

    monkeypatch.setitem(sys.modules, "msvcrt", Msvcrt)
    monkeypatch.setattr(install, "SYSTEM", "Windows")
    monkeypatch.setattr(install.os, "replace", fail_link_replace)

    with pytest.raises(OSError, match="link publication failed"):
        install._publish_trail(stage, trail_prefix, trail_bin, prefix / ".trail-install.lock")

    assert (trail_prefix / "marker").read_text() == "old"
    assert not stage.exists()
    assert not stage.with_name(f"{stage.name}.previous").exists()


def test_trail_native_install_checks_node_gyp_prerequisites(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.os, "geteuid", lambda: 1000, raising=False)
    monkeypatch.setattr(install.shutil, "which", lambda name: None if name == "make" else f"/usr/bin/{name}")
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 1),
    )
    with pytest.raises(RuntimeError, match=r"make.*sudo dnf install -y make gcc-c\+\+"):
        install.install_trail()


def test_install_py_runs_standalone_without_install_sources(tmp_path: Path) -> None:
    standalone_dir = tmp_path / "standalone"
    standalone_dir.mkdir()
    standalone_script = standalone_dir / "install.py"
    standalone_script.write_text((REPO / "scripts/install.py").read_text())

    # Stub questionary in a separate dir so standalone import runs without scripts/ on sys.path.
    stub_dir = tmp_path / "stubs"
    stub_dir.mkdir()
    (stub_dir / "questionary.py").write_text(
        "class Choice:\n    def __init__(self, *a, **kw): pass\n"
        "def Style(*a, **kw): return None\n"
        "def confirm(*a, **kw): return None\n"
        "def checkbox(*a, **kw): return None\n"
    )

    isolated_home = tmp_path / "home"
    isolated_home.mkdir()
    env = os.environ | {"PYTHONPATH": str(stub_dir), "HOME": str(isolated_home)}
    help_proc = subprocess.run(
        [sys.executable, str(standalone_script), "--help"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env=env,
    )
    assert help_proc.returncode == 0
    assert "--all" in help_proc.stdout

    # Verify standalone fallback constants & helpers stay 100% in sync with install_sources.py.
    legacy_cfg = '{"packages":["git:github.com/myk-org/pi-config"]}'
    legacy_vtx = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    changelog_only = json.dumps({
        "extensionChangelogVersions": {
            json.dumps({"source": PI_CONFIG_NPM, "scope": "user"}): "8.11.0",
            json.dumps({"source": PI_CONFIG_GIT, "scope": "user"}): "8.10.0",
            json.dumps({"source": PI_VERTEX_NPM, "scope": "user"}): "2.0.0",
            json.dumps({"source": PI_WEB_ACCESS_NPM, "scope": "user"}): "1.2.3",
        },
        "packages": [],
    })
    object_pkgs = json.dumps({
        "packages": [
            {"source": PI_CONFIG_NPM, "extensions": ["x.ts"]},
            {"source": PI_WEB_ACCESS_NPM},
            {"source": PI_CONFIG_GIT},
        ]
    })
    legacy_cfg_with_changelog = json.dumps({
        "packages": [PI_CONFIG_GIT],
        "extensionChangelogVersions": {json.dumps({"source": PI_CONFIG_NPM, "scope": "user"}): "8.11.0"},
    })
    legacy_vtx_with_changelog = json.dumps({
        "packages": [PI_VERTEX_GIT],
        "extensionChangelogVersions": {json.dumps({"source": PI_VERTEX_NPM, "scope": "user"}): "2.0.0"},
    })
    probe = "\n".join([
        "import importlib.util, json, sys",
        f"spec = importlib.util.spec_from_file_location('standalone_install', {str(standalone_script)!r})",
        "mod = importlib.util.module_from_spec(spec)",
        "sys.modules[spec.name] = mod",
        "spec.loader.exec_module(mod)",
        f"legacy_cfg = {legacy_cfg!r}",
        f"legacy_vtx = {legacy_vtx!r}",
        f"changelog_only = {changelog_only!r}",
        f"object_pkgs = {object_pkgs!r}",
        f"legacy_cfg_with_changelog = {legacy_cfg_with_changelog!r}",
        f"legacy_vtx_with_changelog = {legacy_vtx_with_changelog!r}",
        "print(json.dumps({",
        "  'PI_CONFIG_NPM': mod.PI_CONFIG_NPM,",
        "  'PI_VERTEX_NPM': mod.PI_VERTEX_NPM,",
        "  'cfg_migrate': mod.should_migrate_pi_config_to_npm(legacy_cfg),",
        "  'cfg_not_vtx': mod.should_migrate_pi_config_to_npm(legacy_vtx),",
        "  'cfg_cmd': mod.pi_config_pi_cmd(False, legacy_cfg),",
        "  'vtx_migrate': mod.should_migrate_vertex_to_npm(legacy_vtx),",
        "  'vtx_cmd': mod.vertex_pi_cmd(False, legacy_vtx),",
        "  'changelog_cfg_installed': mod.is_pi_pkg_installed(changelog_only, mod.PI_CONFIG_NPM),",
        "  'changelog_vtx_installed': mod.is_pi_pkg_installed(changelog_only, mod.PI_VERTEX_NPM),",
        "  'changelog_web_installed': mod.is_pi_pkg_installed(changelog_only, 'pi-web-access'),",
        "  'changelog_git_quoted': mod.is_quoted_package_source(changelog_only, mod._PI_CONFIG_GIT),",
        "  'obj_cfg_installed': mod.is_pi_pkg_installed(object_pkgs, mod.PI_CONFIG_NPM),",
        "  'obj_web_installed': mod.is_pi_pkg_installed(object_pkgs, 'pi-web-access'),",
        "  'obj_git_quoted': mod.is_quoted_package_source(object_pkgs, mod._PI_CONFIG_GIT),",
        "  'cfg_migrate_with_changelog_cmd': mod.pi_config_pi_cmd(False, legacy_cfg_with_changelog),",
        "  'vtx_migrate_with_changelog_cmd': mod.vertex_pi_cmd(False, legacy_vtx_with_changelog),",
        "}))",
    ])
    sync_proc = subprocess.run(
        [sys.executable, "-c", probe],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env=env,
    )
    assert sync_proc.returncode == 0, sync_proc.stderr
    data = json.loads(sync_proc.stdout)
    assert data == {
        "PI_CONFIG_NPM": PI_CONFIG_NPM,
        "PI_VERTEX_NPM": PI_VERTEX_NPM,
        "cfg_migrate": should_migrate_pi_config_to_npm(legacy_cfg),
        "cfg_not_vtx": should_migrate_pi_config_to_npm(legacy_vtx),
        "cfg_cmd": pi_config_pi_cmd(False, legacy_cfg),
        "vtx_migrate": should_migrate_vertex_to_npm(legacy_vtx),
        "vtx_cmd": vertex_pi_cmd(False, legacy_vtx),
        "changelog_cfg_installed": False,
        "changelog_vtx_installed": False,
        "changelog_web_installed": False,
        "changelog_git_quoted": False,
        "obj_cfg_installed": True,
        "obj_web_installed": True,
        "obj_git_quoted": True,
        "cfg_migrate_with_changelog_cmd": f"pi uninstall {PI_CONFIG_GIT} && pi install {PI_CONFIG_NPM}",
        "vtx_migrate_with_changelog_cmd": f"pi uninstall {PI_VERTEX_GIT} && pi install {PI_VERTEX_NPM}",
    }


def test_ensure_writable_npm_prefix_falls_back_to_user_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    ro_prefix = tmp_path / "usr-local"
    ro_prefix.mkdir()
    calls: list[list[str]] = []

    def run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        if cmd == ["npm", "prefix", "-g"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=str(ro_prefix))
        return subprocess.CompletedProcess(cmd, 0, stdout="")

    real_access = os.access
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setattr(install.subprocess, "run", run)
    monkeypatch.setattr(
        install.os,
        "access",
        lambda path, mode: False if Path(path).resolve() == ro_prefix.resolve() else real_access(path, mode),
    )

    result = install._ensure_writable_npm_prefix()
    expected = (home / ".npm-global").resolve()
    assert result == expected
    assert (expected / "bin").is_dir()
    assert ["npm", "config", "set", "prefix", str(home / ".npm-global")] in calls
    assert os.environ["PATH"].split(os.pathsep)[0] == str(expected / "bin")
    assert install._NPM_GLOBAL_BIN_NOTICE == expected / "bin"

    install.show_summary(1, 0, 0)
    out = capsys.readouterr().out
    assert str(expected / "bin") in out


def test_step4_chromium_detection_ignores_empty_and_broken_binaries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(install, "HOME", home)
    # Empty broken dirs must NOT trigger false-positive installed status.
    (home / ".cache/ms-playwright/chromium-1234").mkdir(parents=True)
    (home / ".agent-browser/browsers/chrome-134").mkdir(parents=True)
    assert install._is_chromium_installed() is False

    # A broken binary exiting 127 must also not count as installed.
    broken = home / ".cache/ms-playwright/chromium-1234/chrome-linux/chrome"
    broken.parent.mkdir(parents=True)
    broken.write_text("#!/bin/sh\nexit 127\n")
    broken.chmod(0o755)
    assert install._is_chromium_installed() is False

    # Step 4 must be enabled when Node is present even before agent-browser is installed.
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    steps = install.build_steps(_prereqs(node=True))
    browser_tool = steps[3].tools[0]
    assert browser_tool.install_cmd == "agent-browser install --with-deps"
    assert browser_tool.install_fn is install.install_browser
    assert browser_tool.disabled == ""
    assert browser_tool.installed is False

    # An actual executable Chrome binary inside agent-browser cache must be detected.
    chrome_bin = home / ".agent-browser/browsers/chrome-134/chrome-linux64/chrome"
    chrome_bin.parent.mkdir(parents=True)
    chrome_bin.write_text("#!/bin/sh\n")
    chrome_bin.chmod(0o755)
    assert install._is_chromium_installed() is True


def test_install_browser_resolves_binary_from_path_or_configured_npm_prefix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    seen: list[list[str]] = []

    def run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.subprocess, "run", run)

    # Falls back to the npm-global bin dir under HOME when not on PATH.
    home = tmp_path / "home"
    ab = home / ".npm-global/bin/agent-browser"
    ab.parent.mkdir(parents=True)
    ab.write_text("#!/bin/sh\n")
    ab.chmod(0o755)
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    install.install_browser()
    assert seen == [[str(ab), "install", "--with-deps"]]

    # Resolves the configured npm prefix when the binary is not on PATH.
    seen.clear()
    home2 = tmp_path / "home2"
    home2.mkdir()
    custom_prefix = tmp_path / "custom-npm"
    ab2 = custom_prefix / "bin/agent-browser"
    ab2.parent.mkdir(parents=True)
    ab2.write_text("#!/bin/sh\n")
    ab2.chmod(0o755)
    monkeypatch.setattr(install, "HOME", home2)
    monkeypatch.setattr(install.shutil, "which", lambda name: "/usr/bin/npm" if name == "npm" else None)
    monkeypatch.setattr(install, "_run_quiet", lambda cmd: str(custom_prefix) if cmd == ["npm", "prefix", "-g"] else "")
    install.install_browser()
    assert seen == [[str(ab2), "install", "--with-deps"]]


def test_install_browser_auto_installs_agent_browser_when_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    installed_bin = home / ".npm-global/bin/agent-browser"
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    events: list[Any] = []

    def fake_install_agent_browser() -> None:
        events.append("install_agent_browser")
        installed_bin.parent.mkdir(parents=True, exist_ok=True)
        installed_bin.write_text("#!/bin/sh\n")
        installed_bin.chmod(0o755)

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        events.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install, "install_agent_browser", fake_install_agent_browser)
    monkeypatch.setattr(install.subprocess, "run", fake_run)
    install.install_browser()
    assert events == ["install_agent_browser", [str(installed_bin), "install", "--with-deps"]]


def test_trail_native_install_npm10_uses_ignore_scripts_and_scoped_rebuild(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    prefix = tmp_path / "global"
    calls: list[list[str]] = []
    stages: list[Path] = []
    real_run = subprocess.run

    def run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        if cmd == ["npm", "prefix", "-g"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=str(prefix))
        if len(cmd) >= 2 and cmd[0] == "node" and cmd[1].endswith("trail-allow-scripts.mjs"):
            return real_run(cmd, **{**kwargs, "env": _isolated_trail_auditor_env(tmp_path, kwargs.get("env"))})
        if cmd[:3] == ["npm", "install", "-g"]:
            stage = Path(cmd[cmd.index("--prefix") + 1])
            stages.append(stage)
            root = stage / "lib/node_modules/@trailhq/trail-code"
            _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native": "1"}})
            _write_package(stage / "lib/node_modules/native", {"name": "native", "scripts": {"install": "build"}})
            (stage / "bin").mkdir()
            (stage / "bin/trail").write_text("#!/bin/sh\n")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "10.9.4")
    monkeypatch.setattr(install.subprocess, "run", run)
    install.install_trail()

    assert calls[0] == ["npm", "prefix", "-g"]
    assert calls[1][5:] == ["@trailhq/trail-code@latest", "--ignore-scripts"]
    assert calls[3] == [
        "npm",
        "install",
        "-g",
        "--prefix",
        str(stages[1]),
        "@trailhq/trail-code@latest",
        "--ignore-scripts",
    ]
    assert calls[4] == ["npm", "rebuild", "-g", "--prefix", str(stages[1]), "native"]
    assert calls[5] == [str(stages[1] / "bin/trail"), "--version"]
    assert (prefix / "bin/trail").readlink() == Path("../lib/trail-prefix/bin/trail")


def test_trail_native_install_rejects_npm_below_10(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "9.8.1")
    with pytest.raises(RuntimeError, match="npm 10\\+"):
        install.install_trail()


def test_trail_prereqs_auto_installs_build_tools_with_passwordless_sudo(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    installed_build_tools = {"ok": False}
    calls: list[list[str]] = []

    def fake_which(name: str) -> str | None:
        if name in {"make", "g++"} and not installed_build_tools["ok"]:
            return None
        if name == "apt-get":
            return None
        return f"/usr/bin/{name}"

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        if cmd == ["sudo", "-n", "dnf", "install", "-y", "make", "gcc-c++"]:
            installed_build_tools["ok"] = True
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.os, "geteuid", lambda: 1000, raising=False)
    monkeypatch.setattr(install.shutil, "which", fake_which)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install._ensure_trail_prerequisites()
    assert calls == [
        ["sudo", "-n", "true"],
        ["sudo", "-n", "dnf", "install", "-y", "make", "gcc-c++"],
    ]


def test_trail_prereqs_surfaces_auto_install_failure_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")

    def fake_which(name: str) -> str | None:
        if name in {"make", "g++", "apt-get"}:
            return None
        return f"/usr/bin/{name}"

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        if cmd == ["sudo", "-n", "true"]:
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        raise subprocess.CalledProcessError(1, cmd, stderr="Error: Unable to find a match: gcc-c++\n")

    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.os, "geteuid", lambda: 1000, raising=False)
    monkeypatch.setattr(install.shutil, "which", fake_which)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    with pytest.raises(RuntimeError, match="auto-install failed: Error: Unable to find a match: gcc-c\\+\\+"):
        install._ensure_trail_prerequisites()


def test_add_to_gitignore_uses_exact_line_match(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    gi = tmp_path / "ignore"
    gi.write_text(".pi/memory/")  # substring of ".pi/" and no trailing newline
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install, "_gitignore_path", lambda: str(gi))
    monkeypatch.setattr(install.shutil, "which", lambda _name: "/usr/bin/git")
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0),
    )

    steps = install.build_steps(_prereqs())
    pi_tool = next(t for t in steps[4].tools if t.name == ".pi/ in gitignore")
    assert pi_tool.installed is False
    pi_tool.install_fn()
    lines = gi.read_text().splitlines()
    assert lines == [".pi/memory/", ".pi/"]


def test_update_pi_runs_extensions_flag_and_reports_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    seen: list[Any] = []

    def run(cmd: Any, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.subprocess, "run", run)
    assert install.update_pi({"pi": True}) is True
    assert seen == [["pi", "update", "--extensions"]]

    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 1, stdout="", stderr="network error"),
    )
    assert install.update_pi({"pi": True}) is False


def test_check_prereqs_quiet_exits_nonzero_when_pi_missing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install.shutil, "which", lambda name: None if name == "pi" else f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "v22.22.0")
    monkeypatch.setattr(install, "install_pi", lambda: (_ for _ in ()).throw(RuntimeError("offline")))

    with pytest.raises(SystemExit) as exc_info:
        install.check_prereqs_quiet()

    assert exc_info.value.code == 1
    out = capsys.readouterr().out
    assert "Cannot continue without pi." in out
    assert "https://pi.dev/install.sh" in out


@pytest.mark.parametrize(
    "scenario",
    ["tool-failure", "update-failure", "update-failure-no-selections"],
)
def test_main_exits_nonzero_on_tool_or_update_failure(
    scenario: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    update_result = True
    if scenario == "tool-failure":
        tool: Any = install.Tool(
            "demo",
            "Demo tool",
            installed=False,
            disabled="",
            install_cmd="false",
            install_fn=lambda: (_ for _ in ()).throw(RuntimeError("boom")),
        )
    elif scenario == "update-failure":
        tool = install.Tool("demo", "Demo tool", installed=False, disabled="", install_fn=lambda: None)
        update_result = False
    else:
        tool = install.Tool("demo", "Demo tool", installed=True, disabled="")
        update_result = False
    monkeypatch.setattr(sys, "argv", ["install.py", "--all"])
    monkeypatch.setattr(install, "check_prereqs_quiet", lambda: _prereqs())
    monkeypatch.setattr(install, "build_steps", lambda _p: [install.Step("x", "S", "D", [tool])])
    monkeypatch.setattr(install, "update_pi", lambda _p: update_result)

    with pytest.raises(SystemExit) as exc_info:
        install.main()

    assert exc_info.value.code == 1
    if scenario == "tool-failure":
        assert "Failed:    1" in capsys.readouterr().out


def test_meaningful_error_lines_filters_npm_boilerplate_and_caps_at_five() -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    stderr = "\n".join([
        "npm error line 1",
        "npm error line 2",
        "npm error code EACCES",
        "npm error syscall mkdir",
        "npm error path /usr/local/lib/node_modules",
        "npm error errno -13",
        "npm error permission denied",
        "npm error A complete log of this run can be found in:",
        "npm error     /home/user/.npm/_logs/2026-04-01-debug-0.log",
        "",
    ])
    lines = install._meaningful_error_lines(stderr)
    assert lines == [
        "npm error code EACCES",
        "npm error syscall mkdir",
        "npm error path /usr/local/lib/node_modules",
        "npm error errno -13",
        "npm error permission denied",
    ]


def test_validate_safe_tool_bin_dir_rejects_relative_and_checkout_symlink_dirs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    checkout = tmp_path / "checkout"
    rel_bin = checkout / "evil-bin"
    rel_bin.mkdir(parents=True)
    evil_dir = checkout / "tools"
    evil_dir.mkdir(parents=True)
    symlink_dir = tmp_path / "trusted-link"
    symlink_dir.symlink_to(evil_dir)

    monkeypatch.chdir(checkout)
    monkeypatch.setattr(install, "HOME", tmp_path / "empty-home")

    assert install._validate_safe_tool_bin_dir("./evil-bin") is None
    assert install._validate_safe_tool_bin_dir(str(symlink_dir)) is None


def test_prepend_to_path_only_accepts_trusted_home_tool_bins(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    npm_bin = home / ".npm-global/bin"
    uv_bin = home / ".local/bin"
    go_bin = home / "go/bin"
    untrusted_repo_bin = home / "cloned-repo/bin"
    custom_bin = tmp_path / "custom-tool-bin"
    for d in (npm_bin, uv_bin, go_bin, untrusted_repo_bin, custom_bin):
        d.mkdir(parents=True)

    monkeypatch.chdir(home)
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setenv("PATH", "/usr/bin:/bin")

    # Trusted absolute custom dirs outside the checkout are accepted.
    assert install._validate_safe_tool_bin_dir(str(custom_bin)) == custom_bin.resolve()

    install._prepend_to_path(npm_bin)
    install._prepend_to_path(uv_bin)
    install._prepend_to_path(go_bin)
    install._prepend_to_path(untrusted_repo_bin)
    install._prepend_to_path(npm_bin)  # duplicate must not repeat

    install.show_summary(3, 0, 0)
    out = capsys.readouterr().out
    expected = os.pathsep.join([str(npm_bin.resolve()), str(uv_bin.resolve()), str(go_bin.resolve())])
    assert f'export PATH="{expected}:$PATH"' in out
    # Untrusted repo bins are rejected, so they never reach PATH or the summary.
    assert str(untrusted_repo_bin.resolve()) not in out
    assert "npm global bin" not in out


def test_install_standalone_fallback_matches_install_sources_constants(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib.util

    import install_sources

    _stub_questionary()
    monkeypatch.setitem(sys.modules, "install_sources", None)
    spec = importlib.util.spec_from_file_location("_install_standalone_fallback_check", SCRIPTS / "install.py")
    assert spec is not None and spec.loader is not None
    standalone = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, standalone)
    spec.loader.exec_module(standalone)

    assert standalone.UV_INSTALLER_URL == install_sources.UV_INSTALLER_URL
    assert standalone.PI_INSTALLER_URL == install_sources.PI_INSTALLER_URL
    assert standalone.QODO_INSTALLER_URL == install_sources.QODO_INSTALLER_URL
    assert standalone.QODO_INSTALLER_SHA256 == install_sources.QODO_INSTALLER_SHA256
    assert standalone.QODO_BIN_DIR_REL == install_sources.QODO_BIN_DIR_REL
    assert standalone.RTK_GITHUB_REPO == install_sources.RTK_GITHUB_REPO
    assert standalone.RTK_BIN_DIR_REL == install_sources.RTK_BIN_DIR_REL
    assert standalone.RTK_LIBEXEC_DIR_REL == install_sources.RTK_LIBEXEC_DIR_REL


# ── Workflow CLI Tools (Step 6: qodo, rtk, gh) ────────────────────────────


def _make_tar_gz(entries: Sequence[tuple[str, bytes | None, str]]) -> bytes:
    """Build an in-memory .tar.gz archive from (name, content_or_None, kind) tuples."""
    import io
    import tarfile

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, data, kind in entries:
            info = tarfile.TarInfo(name=name)
            if kind == "file":
                payload = data or b""
                info.size = len(payload)
                info.mode = 0o755
                tf.addfile(info, io.BytesIO(payload))
            elif kind == "symlink":
                info.type = tarfile.SYMTYPE
                info.linkname = "/etc/passwd"
                tf.addfile(info)
    return buf.getvalue()


def _setup_qodo_install_mocks(
    monkeypatch: pytest.MonkeyPatch,
    home: Path,
    *,
    version_rc: int = 0,
    version_stdout: str = "0.1.0-next.42\n",
    version_stderr: str = "",
) -> tuple[Any, list[tuple[list[str], dict[str, Any]]]]:
    import hashlib

    _stub_questionary()
    install = importlib.import_module("install")
    home.mkdir(parents=True, exist_ok=True)
    fake_script = b"#!/bin/sh\necho installed\n"
    expected_sha = hashlib.sha256(fake_script).hexdigest()
    seen: list[tuple[list[str], dict[str, Any]]] = []

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append((cmd, kwargs))
        if cmd[0] == "sh":
            qodo_bin = home / ".qodo/bin/qodo"
            qodo_bin.parent.mkdir(parents=True, exist_ok=True)
            qodo_bin.write_text("#!/bin/sh\n")
            qodo_bin.chmod(0o755)
            return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")
        if cmd[-1] == "--version":
            return subprocess.CompletedProcess(cmd, version_rc, stdout=version_stdout, stderr=version_stderr)
        raise AssertionError(f"Unexpected cmd: {cmd}")

    monkeypatch.chdir(home)
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "QODO_INSTALLER_SHA256", expected_sha)
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"node", "sh", "curl"} else None,
    )
    monkeypatch.setattr(install, "_https_get", lambda _url, **_kw: fake_script)
    monkeypatch.setattr(install.subprocess, "run", fake_run)
    return install, seen


def test_workflow_cli_tools_step_wiring_and_detection(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.delenv("QODO_HOME", raising=False)

    # Nothing installed: step 6 wires qodo/rtk/gh/rex/podman install fns and auto-selects them.
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install.os, "geteuid", lambda: 0)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"node", "curl", "brew", "dnf"} else None,
    )
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")

    steps = install.build_steps(_prereqs())
    assert len(steps) == install.TOTAL_STEPS == 6
    assert steps[5].title == "Workflow CLI Tools"
    tools = {t.name: t for t in steps[5].tools}
    assert set(tools.keys()) == {"qodo", "rtk", "gh", "rex", "podman"}
    assert tools["qodo"].install_fn is install.install_qodo
    assert tools["rtk"].install_fn is install.install_rtk
    assert tools["gh"].install_fn is install.install_gh
    assert tools["rex"].install_fn is install.install_rex
    assert tools["podman"].install_fn is install.install_podman
    assert tools["gh"].install_cmd == "brew install gh"
    assert tools["podman"].install_cmd == "dnf install -y podman"
    for name in ("qodo", "rtk", "gh", "rex", "podman"):
        assert tools[name].installed is False
        assert tools[name].disabled == ""
        assert tools[name] in install.auto_select_all(steps)

    # Installed binaries under HOME: all five detected, none auto-selected.
    home = tmp_path / "home"
    for rel in (
        ".qodo/bin/qodo",
        ".local/bin/rtk",
        ".local/bin/gh",
        ".local/bin/rex",
        ".local/bin/podman",
    ):
        p = home / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("#!/bin/sh\n")
        p.chmod(0o755)

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setattr(install, "_is_rust_token_killer", lambda _candidate: True)
    monkeypatch.setattr(install, "_is_superlogical_rex", lambda _candidate: True)

    steps = install.build_steps(_prereqs())
    tools = {t.name: t for t in steps[5].tools}
    selected = install.auto_select_all(steps)
    for name in ("qodo", "rtk", "gh", "rex", "podman"):
        assert tools[name].installed is True
        assert tools[name] not in selected


def test_workflow_cli_tools_are_optional_and_platform_gated(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.delenv("QODO_HOME", raising=False)

    # Interactive mode: step 6 is optional (an empty selection is allowed).
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"node", "curl", "brew"} else None,
    )
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install.os, "system", lambda _cmd: 0)

    steps = install.build_steps(_prereqs())
    wf_step = steps[5]

    class _FakePrompt:
        def __init__(self, chosen: list[str]) -> None:
            self._chosen = chosen

        def ask(self) -> list[str]:
            return self._chosen

    questionary_mod = sys.modules["questionary"]
    monkeypatch.setattr(questionary_mod, "Choice", lambda title, **_kw: title)
    monkeypatch.setattr(questionary_mod, "checkbox", lambda *_a, **_kw: _FakePrompt([]))
    assert install.run_step(5, wf_step) == []

    rtk_tool = next(t for t in wf_step.tools if t.name == "rtk")
    rtk_label = f"{rtk_tool.name} — {rtk_tool.description}"
    monkeypatch.setattr(questionary_mod, "checkbox", lambda *_a, **_kw: _FakePrompt([rtk_label]))
    assert install.run_step(5, wf_step) == [rtk_tool]

    # Unsupported platform: qodo/rtk/rex are disabled and never auto-selected.
    monkeypatch.setattr(install, "SYSTEM", "FreeBSD")
    monkeypatch.setattr(install, "ARCH", "riscv64")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)

    steps = install.build_steps(_prereqs(node=True))
    tools = {t.name: t for t in steps[5].tools}
    assert "unsupported OS" in tools["qodo"].disabled
    assert "unsupported platform" in tools["rtk"].disabled
    assert "unsupported platform" in tools["rex"].disabled
    selected = install.auto_select_all(steps)
    assert tools["qodo"] not in selected
    assert tools["rtk"] not in selected
    assert tools["rex"] not in selected

    # Missing package manager: gh is disabled with a manual-install hint.
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 1, stdout="", stderr=""),
    )

    steps = install.build_steps(_prereqs(node=True))
    gh_tool = next(t for t in steps[5].tools if t.name == "gh")
    assert "install manually" in gh_tool.disabled
    assert gh_tool not in install.auto_select_all(steps)


def test_find_rex_bin_ignores_unrelated_perl_rex(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install.shutil, "which", lambda name: "/usr/bin/rex" if name == "rex" else None)
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout="(R)?ex 1.14.3\n", stderr=""),
    )
    assert install._find_rex_bin() is None


def test_find_rex_bin_accepts_rex_version_subcommand(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    candidate = "/usr/local/bin/rex"
    monkeypatch.setattr(install.shutil, "which", lambda name: candidate if name == "rex" else None)

    seen_cmds: list[list[str]] = []
    rex_version_output = (
        "rex 1.0.1\n"
        "commit: fd6318a2a8b1aeb29f554dc25d55aaaa8febbdb0\n"
        "built: 2026-12-03T16:21:45Z\n"
        "api: revision 31 (supports 0 to 31)\n"
    )

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen_cmds.append(cmd)
        if cmd == [candidate, "version"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=rex_version_output, stderr="")
        return subprocess.CompletedProcess(cmd, 2, stdout="", stderr="unknown flag: --version\n")

    monkeypatch.setattr(install.subprocess, "run", fake_run)
    assert install._find_rex_bin() == candidate
    assert seen_cmds == [[candidate, "version"]]


def test_find_rtk_bin_ignores_unrelated_rust_type_kit(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install.shutil, "which", lambda name: "/usr/local/bin/rtk" if name == "rtk" else None)

    seen_cmds: list[tuple[list[str], dict[str, str]]] = []

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen_cmds.append((cmd, kwargs["env"]))
        return subprocess.CompletedProcess(cmd, 2, stdout="", stderr="unrecognized subcommand 'gain'")

    monkeypatch.setattr(install.subprocess, "run", fake_run)
    assert install._find_rtk_bin() is None
    assert seen_cmds[0][0] == ["/usr/local/bin/rtk", "gain", "--help"]
    assert seen_cmds[0][1]["RTK_TELEMETRY_DISABLED"] == "1"


def test_install_qodo_runs_verified_script_with_clean_env_and_path_notice(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    import logging

    home = tmp_path / "home"
    install, seen = _setup_qodo_install_mocks(monkeypatch, home)
    monkeypatch.setenv("QODO_INSTALL_BASE", "https://evil.example")
    monkeypatch.setenv("QODO_CHANNEL", "custom")
    monkeypatch.setenv("QODO_INSTALL_VERSION", "9.9.9")
    monkeypatch.setenv("QODO_AUTH_URL", "https://evil.example/auth")
    monkeypatch.setenv("QODO_VERSION", "9.9.9")

    with caplog.at_level(logging.WARNING, logger="install"):
        install.install_qodo()

    assert any(
        r.levelno == logging.WARNING and "stripped inherited qodo override env vars" in r.message
        for r in caplog.records
    )

    assert seen[0][0][0] == "sh"
    assert seen[0][1]["stdin"] is subprocess.DEVNULL
    assert seen[0][1]["env"]["QODO_HOME"] == str((home / ".qodo").resolve())
    assert seen[1][0] == [str((home / ".qodo/bin/qodo").resolve()), "--version"]
    # Inherited source override env vars are stripped from the installer env.
    passed_env = seen[0][1]["env"]
    for key in (
        "QODO_INSTALL_BASE",
        "QODO_CHANNEL",
        "QODO_INSTALL_VERSION",
        "QODO_AUTH_URL",
        "QODO_VERSION",
    ):
        assert key not in passed_env
    # The bin dir is prepended to PATH and surfaced in the summary.
    assert str((home / ".qodo/bin").resolve()) in os.environ["PATH"].split(os.pathsep)
    install.show_summary(1, 0, 0)
    out = capsys.readouterr().out
    assert f'export PATH="{(home / ".qodo/bin").resolve()}:$PATH"' in out


@pytest.mark.parametrize(
    ("version_rc", "version_stderr", "expect_success"),
    [
        (1, "qodo 0.1.0-next.42 (not logged in; run qodo login)\n", True),
        (1, "Error: requires Node.js 24.0.0\n", False),
        (127, "exec format error\n", False),
    ],
)
def test_install_qodo_version_verification_semantics(
    version_rc: int, version_stderr: str, expect_success: bool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    home = tmp_path / "home"
    install, _seen = _setup_qodo_install_mocks(
        monkeypatch, home, version_rc=version_rc, version_stdout="", version_stderr=version_stderr
    )

    if expect_success:
        install.install_qodo()
        assert (home / ".qodo/bin/qodo").is_file()
    else:
        with pytest.raises(install._CommandFailedError, match="qodo --version verification failed"):
            install.install_qodo()


def test_install_qodo_rejects_sha256_mismatch_and_soft_skips_on_outage(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging
    import urllib.error

    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"node", "sh", "curl"} else None,
    )
    monkeypatch.setattr(install, "_https_get", lambda _url, **_kw: b"tampered-script")

    def fail_if_called(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("subprocess.run must not be called on checksum mismatch")

    monkeypatch.setattr(install.subprocess, "run", fail_if_called)
    with caplog.at_level(logging.ERROR, logger="install"), pytest.raises(RuntimeError, match="SHA-256 mismatch"):
        install.install_qodo()
    assert any(r.levelno == logging.ERROR and "qodo installer checksum mismatch" in r.message for r in caplog.records)

    # A download outage soft-skips the tool instead of failing the installer.
    def fail_network(_url: str, **_kw: Any) -> bytes:
        raise urllib.error.URLError("dns lookup failed")

    monkeypatch.setattr(install, "_https_get", fail_network)
    tool = install.Tool("qodo", "Qodo CLI", installed=False, disabled="", install_fn=install.install_qodo)
    installed, failed, failed_tools = install.install_all([tool])
    assert (installed, failed, failed_tools) == (0, 0, [])


def test_find_qodo_bin_rejects_unsafe_relative_qodo_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    checkout = tmp_path / "checkout"
    evil = checkout / "fake-qodo/bin/qodo"
    evil.parent.mkdir(parents=True)
    evil.write_text("#!/bin/sh\n")
    evil.chmod(0o755)

    monkeypatch.chdir(checkout)
    monkeypatch.setattr(install, "HOME", tmp_path / "empty-home")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setenv("QODO_HOME", "./fake-qodo")

    assert install._find_qodo_bin() is None
    with pytest.raises(RuntimeError, match="Unsafe QODO_HOME"):
        install._qodo_home_dir()


def _setup_rtk_install_mocks(
    monkeypatch: pytest.MonkeyPatch,
    home: Path,
    *,
    binary_script: bytes = b"#!/bin/sh\necho rtk 1.2.1\n",
) -> tuple[Any, list[tuple[list[str], dict[str, Any]]]]:
    import hashlib

    _stub_questionary()
    install = importlib.import_module("install")
    home.mkdir(parents=True, exist_ok=True)
    archive_bytes = _make_tar_gz([("rtk", binary_script, "file")])
    archive_sha = hashlib.sha256(archive_bytes).hexdigest()
    checksums_text = (
        f"{'0' * 64}  rtk-aarch64-apple-darwin.tar.gz\n{archive_sha}  rtk-x86_64-unknown-linux-musl.tar.gz\n"
    ).encode()

    def fake_https_get(url: str, **_kwargs: Any) -> bytes:
        if url.endswith("/v1.2.1/checksums.txt"):
            return checksums_text
        if url.endswith("/v1.2.1/rtk-x86_64-unknown-linux-musl.tar.gz"):
            return archive_bytes
        raise AssertionError(f"Unexpected URL: {url}")

    seen: list[tuple[list[str], dict[str, Any]]] = []

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append((cmd, kwargs))
        return subprocess.CompletedProcess(cmd, 0, stdout="rtk 1.2.1\n", stderr="")

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setenv("RTK_VERSION", "v1.2.1")
    monkeypatch.delenv("RTK_TELEMETRY_DISABLED", raising=False)
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setattr(install, "_https_get", fake_https_get)
    monkeypatch.setattr(install.subprocess, "run", fake_run)
    return install, seen


def test_install_rtk_installs_telemetry_enforcing_wrapper(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    real_run = subprocess.run
    home = tmp_path / "home"
    probe_script = b'#!/bin/sh\nprintf "%s" "$RTK_TELEMETRY_DISABLED"\n'
    install, seen = _setup_rtk_install_mocks(monkeypatch, home, binary_script=probe_script)

    install.install_rtk()

    wrapper = home / ".local/bin/rtk"
    real_bin = home / ".local/libexec/pi-config/rtk"
    assert wrapper.is_file()
    assert os.access(wrapper, os.X_OK)
    assert real_bin.is_file()
    assert os.access(real_bin, os.X_OK)
    assert str((home / ".local/bin").resolve()) in os.environ["PATH"].split(os.pathsep)
    # Verification env pins telemetry off.
    assert seen[0][0][-1] == "--version"
    assert seen[0][1]["env"]["RTK_TELEMETRY_DISABLED"] == "1"
    # The wrapper defaults telemetry off on host runs and forces it over an inherited 0.
    clean_env = {k: v for k, v in os.environ.items() if k != "RTK_TELEMETRY_DISABLED"}
    assert real_run([str(wrapper)], capture_output=True, text=True, env=clean_env, check=True).stdout == "1"
    env_with_zero = os.environ | {"RTK_TELEMETRY_DISABLED": "0"}
    assert real_run([str(wrapper)], capture_output=True, text=True, env=env_with_zero, check=True).stdout == "1"


def test_install_rtk_rejects_sha256_mismatch_and_soft_skips_on_outage(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging
    import urllib.error

    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    archive_bytes = _make_tar_gz([("rtk", b"#!/bin/sh\n", "file")])
    wrong_sha = "a" * 64
    checksums_text = f"{wrong_sha}  rtk-x86_64-unknown-linux-musl.tar.gz\n".encode()

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.setenv("RTK_VERSION", "v1.2.1")
    monkeypatch.setattr(
        install,
        "_https_get",
        lambda url, **_kw: checksums_text if url.endswith("checksums.txt") else archive_bytes,
    )
    with caplog.at_level(logging.ERROR, logger="install"), pytest.raises(RuntimeError, match="SHA-256 mismatch"):
        install.install_rtk()
    assert not (home / ".local/bin/rtk").exists()
    assert any(r.levelno == logging.ERROR and "rtk checksum mismatch" in r.message for r in caplog.records)

    # A download outage soft-skips the tool instead of failing the installer.
    monkeypatch.setattr(install, "HOME", tmp_path)

    def fail_network(_url: str, **_kw: Any) -> bytes:
        raise urllib.error.URLError("connection reset")

    monkeypatch.setattr(install, "_https_get", fail_network)
    tool = install.Tool("rtk", "RTK", installed=False, disabled="", install_fn=install.install_rtk)
    installed, failed, failed_tools = install.install_all([tool])
    assert (installed, failed, failed_tools) == (0, 0, [])


@pytest.mark.parametrize("kind", ["path-traversal", "symlink"])
def test_install_rtk_rejects_unsafe_archive_entries(kind: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import hashlib

    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    entries: list[tuple[str, bytes | None, str]]
    if kind == "symlink":
        entries = [("rtk", None, "symlink")]
    else:
        entries = [("../evil", b"x", "file"), ("rtk", b"#!/bin/sh\n", "file")]
    archive_bytes = _make_tar_gz(entries)
    sha = hashlib.sha256(archive_bytes).hexdigest()
    checksums_text = f"{sha}  rtk-x86_64-unknown-linux-musl.tar.gz\n".encode()

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.setenv("RTK_VERSION", "v1.2.1")
    monkeypatch.setattr(
        install,
        "_https_get",
        lambda url, **_kw: checksums_text if url.endswith("checksums.txt") else archive_bytes,
    )
    with pytest.raises(RuntimeError, match="unsafe entry"):
        install.install_rtk()
    assert not (home / ".local/bin/rtk").exists()


def test_install_rtk_aarch64_fallback_and_version_url_guards(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import hashlib

    _stub_questionary()
    install = importlib.import_module("install")
    real_https_get = install._https_get
    home = tmp_path / "home"
    home.mkdir()
    archive_bytes = _make_tar_gz([("rtk", b"#!/bin/sh\n", "file")])
    sha = hashlib.sha256(archive_bytes).hexdigest()
    checksums_text = f"{sha}  rtk-aarch64-unknown-linux-gnu.tar.gz\n".encode()
    requested_urls: list[str] = []

    def fake_https_get(url: str, **_kwargs: Any) -> bytes:
        requested_urls.append(url)
        return checksums_text if url.endswith("checksums.txt") else archive_bytes

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "aarch64")
    monkeypatch.setenv("RTK_VERSION", "v1.2.1")
    monkeypatch.setenv("RTK_TELEMETRY_DISABLED", "1")
    monkeypatch.setattr(install, "_https_get", fake_https_get)
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kw: subprocess.CompletedProcess(cmd, 0, stdout="rtk 1.2.1\n", stderr=""),
    )

    # aarch64 Linux falls back to the gnu target.
    install.install_rtk()
    assert any(u.endswith("rtk-aarch64-unknown-linux-gnu.tar.gz") for u in requested_urls)
    assert (home / ".local/bin/rtk").is_file()

    # Invalid RTK_VERSION and non-HTTPS URLs are rejected.
    monkeypatch.setenv("RTK_VERSION", "../../etc/passwd")
    with pytest.raises(RuntimeError, match="Invalid RTK_VERSION"):
        install._resolve_rtk_version()
    with pytest.raises(RuntimeError, match="non-HTTPS"):
        real_https_get("http://example.com/install.sh")


def test_install_gh_runs_detected_package_manager(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)

    # macOS: brew installs, then the new binary is verified.
    seen: list[list[str]] = []
    installed_now = False

    def fake_which(name: str) -> str | None:
        if name == "brew":
            return "/opt/homebrew/bin/brew"
        if name == "gh" and installed_now:
            return "/opt/homebrew/bin/gh"
        return None

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        nonlocal installed_now
        seen.append(cmd)
        if cmd == ["brew", "install", "gh"]:
            installed_now = True
        return subprocess.CompletedProcess(cmd, 0, stdout="gh version 2.65.0\n", stderr="")

    monkeypatch.setattr(install, "SYSTEM", "Darwin")
    monkeypatch.setattr(install.shutil, "which", fake_which)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_gh()
    assert seen == [["brew", "install", "gh"], ["/opt/homebrew/bin/gh", "--version"]]

    # Linux root: apt-get update runs first, both with a noninteractive frontend.
    seen_pairs: list[tuple[list[str], dict[str, Any]]] = []
    installed_now = False

    def fake_which_apt(name: str) -> str | None:
        if name == "apt-get":
            return "/usr/bin/apt-get"
        if name == "gh" and installed_now:
            return "/usr/bin/gh"
        return None

    def fake_run_apt(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        nonlocal installed_now
        seen_pairs.append((cmd, kwargs))
        if cmd == ["apt-get", "install", "-y", "gh"]:
            installed_now = True
        return subprocess.CompletedProcess(cmd, 0, stdout="ok\n", stderr="")

    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.os, "geteuid", lambda: 0)
    monkeypatch.setattr(install.shutil, "which", fake_which_apt)
    monkeypatch.setattr(install.subprocess, "run", fake_run_apt)

    install.install_gh()
    assert [c for c, _ in seen_pairs] == [
        ["apt-get", "update"],
        ["apt-get", "install", "-y", "gh"],
        ["/usr/bin/gh", "--version"],
    ]
    assert seen_pairs[0][1]["env"]["DEBIAN_FRONTEND"] == "noninteractive"
    assert seen_pairs[1][1]["env"]["DEBIAN_FRONTEND"] == "noninteractive"


def test_myk_pi_tools_not_installed_globally(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    install_sources = importlib.import_module("install_sources")
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)

    steps = install.build_steps(_prereqs())
    tool_names = [tool.name for step in steps for tool in step.tools]
    assert "myk-pi-tools" not in tool_names
    assert not hasattr(install_sources, "MYK_PI_TOOLS_INSTALL_CMD")
    assert not hasattr(install, "MYK_PI_TOOLS_INSTALL_CMD")


@pytest.mark.parametrize("flag", ["--help", "--all"])
def test_install_cli_runs_without_questionary(flag: str, tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    rtk_stub = bin_dir / "rtk"
    rtk_stub.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    rtk_stub.chmod(0o755)
    pi_stub = bin_dir / "pi"
    pi_stub.write_text(
        f'#!/bin/sh\nexec "{sys.executable}" -I -S -c \'\n'
        "import json, os, pathlib, sys\n"
        'if len(sys.argv) >= 3 and sys.argv[1] == "install":\n'
        '    p = pathlib.Path(os.environ["HOME"]) / ".pi/agent/settings.json"\n'
        "    p.parent.mkdir(parents=True, exist_ok=True)\n"
        '    d = json.loads(p.read_text(encoding="utf-8")) if p.exists() else {"packages": []}\n'
        '    d.setdefault("packages", []).append(sys.argv[2])\n'
        '    p.write_text(json.dumps(d), encoding="utf-8")\n'
        '\' "$@"\n',
        encoding="utf-8",
    )
    pi_stub.chmod(0o755)

    # -I -S isolates from user env and site-packages so questionary cannot be imported.
    env = {"HOME": str(home), "PATH": str(bin_dir), "TMPDIR": str(tmp_path)}
    proc = subprocess.run(
        [sys.executable, "-I", "-S", str(REPO / "scripts/install.py"), flag],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    expected = "--all" if flag == "--help" else "Install Complete"
    assert expected in proc.stdout


def test_load_questionary_exits_with_uv_hint_when_missing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    install = importlib.import_module("install")
    monkeypatch.setitem(sys.modules, "questionary", None)

    with pytest.raises(SystemExit) as exc_info:
        install._load_questionary()

    assert exc_info.value.code == 1
    out = capsys.readouterr().out
    assert "uv run scripts/install.py" in out
    assert "python3 scripts/install.py --all" in out


def test_load_questionary_logs_error_when_missing(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    install = importlib.import_module("install")
    monkeypatch.setitem(sys.modules, "questionary", None)
    caplog.set_level("ERROR", logger="install")

    with pytest.raises(SystemExit) as exc_info:
        install._load_questionary()

    assert exc_info.value.code == 1
    assert any(record.levelname == "ERROR" and "questionary" in record.getMessage() for record in caplog.records)


def test_install_browser_prepends_linux_which_shim(monkeypatch: pytest.MonkeyPatch) -> None:
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "_find_agent_browser", lambda: "/fake/agent-browser")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)

    seen_shim: tuple[Path, int] | None = None

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        nonlocal seen_shim
        env = kwargs.get("env")
        assert env is not None
        first_dir = Path(env["PATH"].split(os.pathsep)[0])
        shim_file = first_dir / "which"
        assert shim_file.is_file()
        seen_shim = (first_dir, stat.S_IMODE(shim_file.stat().st_mode))
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_browser()

    assert seen_shim is not None
    shim_dir, shim_mode = seen_shim
    assert shim_dir.name.startswith("pi-which-shim-")
    assert shim_mode == 0o700


@pytest.mark.parametrize("returncode", [0, 1])
def test_install_browser_removes_linux_which_shim_after_run(returncode: int, monkeypatch: pytest.MonkeyPatch) -> None:
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "_find_agent_browser", lambda: "/fake/agent-browser")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)

    captured_dir: Path | None = None

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        nonlocal captured_dir
        env = kwargs.get("env")
        assert env is not None
        captured_dir = Path(env["PATH"].split(os.pathsep)[0])
        assert captured_dir.name.startswith("pi-which-shim-")
        assert captured_dir.is_dir()
        return subprocess.CompletedProcess(cmd, returncode, stdout="", stderr="boom" if returncode else "")

    monkeypatch.setattr(install.subprocess, "run", fake_run)

    if returncode == 0:
        install.install_browser()
    else:
        with pytest.raises(install._CommandFailedError):
            install.install_browser()

    assert captured_dir is not None
    assert not captured_dir.exists()


def test_linux_which_shim_logs_temp_dir(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    caplog.set_level("INFO", logger="install")

    with install._linux_which_shim_env() as shim_env:
        assert shim_env is not None
        shim_dir = shim_env["PATH"].split(os.pathsep)[0]

    assert any(
        record.levelname == "INFO"
        and "using temporary POSIX which shim" in record.getMessage()
        and shim_dir in record.getMessage()
        for record in caplog.records
    )


@pytest.mark.parametrize(
    ("system", "which_path"),
    [
        ("Linux", "/usr/bin/which"),
        ("Darwin", None),
    ],
)
def test_install_browser_skips_which_shim_when_unneeded(
    system: str, which_path: str | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "SYSTEM", system)
    monkeypatch.setattr(install, "_find_agent_browser", lambda: "/fake/agent-browser")
    monkeypatch.setattr(install.shutil, "which", lambda name: which_path if name == "which" else None)

    sentinel = object()
    seen_envs: list[Any] = []

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen_envs.append(kwargs.get("env", sentinel))
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_browser()
    assert seen_envs == [None]


def test_linux_which_shim_posix_behavior(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    if os.name != "posix":
        pytest.skip("POSIX /bin/sh required")

    install = importlib.import_module("install")
    decoy_dir = tmp_path / "decoy"
    first_dir = tmp_path / "first"
    second_dir = tmp_path / "second"
    for d in (decoy_dir, first_dir, second_dir):
        d.mkdir()

    decoy_dnf = decoy_dir / "dnf"
    decoy_dnf.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    decoy_dnf.chmod(0o644)

    first_dnf = first_dir / "dnf"
    first_dnf.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    first_dnf.chmod(0o755)

    second_dnf = second_dir / "dnf"
    second_dnf.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    second_dnf.chmod(0o755)

    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setenv("PATH", os.pathsep.join([str(decoy_dir), str(first_dir), str(second_dir)]))

    cases = [
        (["dnf"], 0, f"{first_dnf}\n"),
        (["-s", "dnf"], 0, ""),
        (["-a", "dnf"], 0, f"{first_dnf}\n{second_dnf}\n"),
        (["missing_cmd"], 1, ""),
        (["dnf", "missing_cmd"], 1, f"{first_dnf}\n"),
        ([], 1, ""),
    ]

    with install._linux_which_shim_env() as shim_env:
        assert shim_env is not None
        shim_bin = Path(shim_env["PATH"].split(os.pathsep)[0]) / "which"
        for args, expected_rc, expected_stdout in cases:
            proc = subprocess.run(
                [str(shim_bin), *args],
                capture_output=True,
                text=True,
                env=shim_env,
                timeout=10,
            )
            assert proc.returncode == expected_rc, (args, proc.stdout, proc.stderr)
            assert proc.stdout == expected_stdout, (args, proc.stdout, proc.stderr)


@pytest.mark.parametrize("fn_name", ["check_prereqs_quiet", "check_prereqs"])
def test_prereq_checks_include_dnf_git_hint_when_git_missing(
    fn_name: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install.shutil, "which", lambda name: None if name == "git" else f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "v22.22.0")
    if fn_name == "check_prereqs":

        class _ConfirmYes:
            def ask(self) -> bool:
                return True

        monkeypatch.setattr(sys.modules["questionary"], "confirm", lambda *_a, **_kw: _ConfirmYes())

    prereqs = getattr(install, fn_name)()
    assert prereqs["git"] is False
    assert "dnf install git" in capsys.readouterr().out


def test_prereq_pi_hint_uses_official_installer_url() -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    assert install._PREREQ_HINTS["pi"] == "Install: curl -fsSL https://pi.dev/install.sh | sh"


def test_install_uv_downloads_official_installer_and_verifies_version(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.delenv("XDG_BIN_HOME", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"sh", "curl"} else None,
    )

    fetched_urls: list[str] = []
    fake_script = b"#!/bin/sh\nexit 0\n"

    def fake_https_get(url: str, **_kwargs: Any) -> bytes:
        fetched_urls.append(url)
        return fake_script

    seen: list[list[str]] = []
    observed_modes: list[int] = []
    uv_bin = home / ".local/bin/uv"

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        if cmd[0] == "sh":
            script = Path(cmd[1])
            observed_modes.append(stat.S_IMODE(script.stat().st_mode))
            assert script.read_bytes() == fake_script
            uv_bin.parent.mkdir(parents=True, exist_ok=True)
            uv_bin.write_text("#!/bin/sh\necho uv 0.6.0\n")
            uv_bin.chmod(0o755)
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout="uv 0.6.0\n", stderr="")

    monkeypatch.setattr(install, "_https_get", fake_https_get)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_uv()

    assert fetched_urls == ["https://astral.sh/uv/install.sh"]
    assert observed_modes == [0o700]
    assert seen[0][0] == "sh"
    assert seen[0][1].endswith("install.sh")
    assert seen[1] == [str(uv_bin.resolve()), "--version"]
    assert os.environ["PATH"].split(os.pathsep)[0] == str(uv_bin.parent.resolve())


def test_check_prereqs_auto_installs_missing_uv(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.delenv("XDG_BIN_HOME", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setattr(install.shutil, "which", lambda name: None if name == "uv" else f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "v22.22.0")

    called: list[bool] = []
    monkeypatch.setattr(install, "install_uv", lambda: called.append(True))

    prereqs = install.check_prereqs(auto_all=True)

    assert called == [True]
    assert prereqs["uv"] is True


def test_install_pi_downloads_official_installer_and_verifies_version(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.delenv("PI_CODING_AGENT_DIR", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"sh", "curl", "node", "npm"} else None,
    )

    fetched_urls: list[str] = []
    fake_script = b"#!/bin/sh\nexit 0\n"

    def fake_https_get(url: str, **_kwargs: Any) -> bytes:
        fetched_urls.append(url)
        return fake_script

    seen: list[list[str]] = []
    ran_scripts: list[Path] = []
    observed_modes: list[int] = []
    pi_bin = home / ".local/bin/pi"

    def fake_run_installer(script_path: Path, _env: dict[str, str]) -> subprocess.CompletedProcess[str]:
        ran_scripts.append(script_path)
        observed_modes.append(stat.S_IMODE(script_path.stat().st_mode))
        assert script_path.read_bytes() == fake_script
        pi_bin.parent.mkdir(parents=True, exist_ok=True)
        pi_bin.write_text("#!/bin/sh\necho 1.2.3\n")
        pi_bin.chmod(0o755)
        return subprocess.CompletedProcess(["sh", str(script_path)], 0, stdout="", stderr="")

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="1.2.3\n", stderr="")

    monkeypatch.setattr(install, "_https_get", fake_https_get)
    monkeypatch.setattr(install, "_run_pi_installer", fake_run_installer)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_pi()

    assert fetched_urls == ["https://pi.dev/install.sh"]
    assert observed_modes == [0o700]
    assert len(ran_scripts) == 1
    assert ran_scripts[0].name == "install.sh"
    assert seen == [[str(pi_bin.resolve()), "--version"]]
    assert os.environ["PATH"].split(os.pathsep)[0] == str(pi_bin.parent.resolve())


def test_install_pi_prepends_agent_bin_and_standalone_node_dir(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.chdir(home)
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.delenv("PI_CODING_AGENT_DIR", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"sh", "curl"} else None,
    )
    monkeypatch.setattr(install, "_https_get", lambda _url, **_kwargs: b"#!/bin/sh\nexit 0\n")

    pi_bin = home / ".pi/agent/bin/pi"
    node_bin = home / ".local/share/pi-node/current/bin/node"

    def fake_run_installer(script_path: Path, _env: dict[str, str]) -> subprocess.CompletedProcess[str]:
        for binary in (pi_bin, node_bin):
            binary.parent.mkdir(parents=True, exist_ok=True)
            binary.write_text("#!/bin/sh\nexit 0\n")
            binary.chmod(0o755)
        return subprocess.CompletedProcess(["sh", str(script_path)], 0, stdout="", stderr="")

    monkeypatch.setattr(install, "_run_pi_installer", fake_run_installer)
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout="1.2.3\n", stderr=""),
    )

    install.install_pi()

    path_parts = os.environ["PATH"].split(os.pathsep)
    agent_bin_str = str(pi_bin.parent.resolve())
    node_bin_str = str(node_bin.parent.resolve())
    assert agent_bin_str in path_parts
    assert node_bin_str in path_parts
    assert path_parts.index(agent_bin_str) < path_parts.index("/usr/bin")
    assert path_parts.index(node_bin_str) < path_parts.index("/usr/bin")


@pytest.mark.skipif(os.name != "posix", reason="POSIX PTY required")
def test_run_pi_installer_with_pty_auto_confirms_prompts(tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    script = tmp_path / "fake-pi-install.sh"
    script.write_text(
        "#!/bin/sh\n"
        "set -eu\n"
        "printf 'Missing Node.js. Install them now? [Y/n] ' >/dev/tty\n"
        "IFS= read -r ans1 </dev/tty\n"
        "printf 'Choose an action:\\n  y) Install standalone Node\\n  n) Do nothing\\n' >/dev/tty\n"
        "old_stty=$(stty -g </dev/tty)\n"
        "stty -icanon -echo min 1 time 0 </dev/tty\n"
        "ans2=$(dd bs=1 count=1 </dev/tty 2>/dev/null)\n"
        'stty "$old_stty" </dev/tty\n'
        "printf 'Add ~/.pi/agent/bin to your PATH in ~/.bashrc? [Y/n] ' >/dev/tty\n"
        "IFS= read -r ans3 </dev/tty\n"
        'printf \'ans1=%s\\nans2=%s\\nans3=%s\\n\' "$ans1" "$ans2" "$ans3"\n'
    )
    script.chmod(0o700)

    result = install._run_pi_installer_with_pty(script, os.environ.copy(), timeout=15)

    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines() == ["ans1=y", "ans2=y", "ans3=y"]


def test_run_pi_installer_uses_pty_on_posix(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    script = tmp_path / "install.sh"
    env = {"HOME": str(tmp_path)}
    expected = subprocess.CompletedProcess(["sh", str(script)], 0, stdout="ok", stderr="")
    calls: list[tuple[Path, dict[str, str]]] = []

    monkeypatch.setattr(install.os, "name", "posix")
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"node", "npm"} else None,
    )

    def fake_pty_run(script_path: Path, passed_env: dict[str, str]) -> subprocess.CompletedProcess[str]:
        calls.append((script_path, passed_env))
        return expected

    monkeypatch.setattr(install, "_run_pi_installer_with_pty", fake_pty_run)
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda *_args, **_kwargs: pytest.fail("subprocess.run should not be called on POSIX"),
    )

    result = install._run_pi_installer(script, env)

    assert result is expected
    assert calls == [(script, env)]


@pytest.mark.skipif(os.name != "posix", reason="POSIX PTY required")
def test_run_pi_installer_with_pty_declines_start_pi_prompt(tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    script = tmp_path / "fake-start-pi-prompt.sh"
    script.write_text(
        "#!/bin/sh\n"
        "set -eu\n"
        "printf 'Start pi now? [Y/n] ' >/dev/tty\n"
        "IFS= read -r ans </dev/tty\n"
        "printf 'start=%s\\n' \"$ans\"\n"
    )
    script.chmod(0o700)

    result = install._run_pi_installer_with_pty(script, os.environ.copy(), timeout=15)

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "start=n"


@pytest.mark.skipif(os.name != "posix", reason="POSIX PTY required")
def test_run_pi_installer_with_pty_kills_process_group_on_timeout(tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    pid_file = tmp_path / "child.pid"
    script = tmp_path / "hang-with-child.sh"
    script.write_text(
        '#!/bin/sh\nset -eu\nsleep 30 &\nchild=$!\nprintf \'%s\\n\' "$child" > "$PID_FILE"\nwait "$child"\n'
    )
    script.chmod(0o700)

    started = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        install._run_pi_installer_with_pty(script, os.environ.copy() | {"PID_FILE": str(pid_file)}, timeout=1)
    elapsed = time.monotonic() - started

    assert elapsed < 8
    child_pid = int(pid_file.read_text().strip())
    deadline = time.monotonic() + 1.0
    while True:
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            break
        if time.monotonic() >= deadline:
            pytest.fail(f"Child process {child_pid} still alive after timeout kill")
        time.sleep(0.05)


def test_check_prereqs_auto_installs_missing_pi_and_reprobes_node(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.delenv("PI_CODING_AGENT_DIR", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: None if name in {"pi", "node"} else f"/usr/bin/{name}",
    )
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "v22.22.0")

    called: list[bool] = []
    standalone_node = home / ".local/share/pi-node/current/bin/node"

    def fake_install_pi() -> None:
        called.append(True)
        standalone_node.parent.mkdir(parents=True, exist_ok=True)
        standalone_node.write_text("#!/bin/sh\necho v22.22.0\n")
        standalone_node.chmod(0o755)

    monkeypatch.setattr(install, "install_pi", fake_install_pi)

    prereqs = install.check_prereqs(auto_all=True)

    assert called == [True]
    assert prereqs["pi"] is True
    assert prereqs["node"] is True


def test_install_podman_runs_dnf_and_verifies_version(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.os, "geteuid", lambda: 0)

    seen: list[list[str]] = []
    installed_now = False

    def fake_which(name: str) -> str | None:
        if name == "dnf":
            return "/usr/bin/dnf"
        if name == "podman" and installed_now:
            return "/usr/bin/podman"
        return None

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        nonlocal installed_now
        seen.append(cmd)
        if cmd == ["dnf", "install", "-y", "podman"]:
            installed_now = True
        return subprocess.CompletedProcess(cmd, 0, stdout="podman version 5.4.0\n", stderr="")

    monkeypatch.setattr(install.shutil, "which", fake_which)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_podman()

    assert seen == [["dnf", "install", "-y", "podman"], ["/usr/bin/podman", "--version"]]


def test_install_podman_runs_apt_get_update_and_install(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.os, "geteuid", lambda: 0)

    seen: list[tuple[list[str], dict[str, Any]]] = []
    installed_now = False

    def fake_which(name: str) -> str | None:
        if name == "apt-get":
            return "/usr/bin/apt-get"
        if name == "podman" and installed_now:
            return "/usr/bin/podman"
        return None

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        nonlocal installed_now
        seen.append((cmd, kwargs))
        if cmd == ["apt-get", "install", "-y", "podman"]:
            installed_now = True
        return subprocess.CompletedProcess(cmd, 0, stdout="podman version 5.4.0\n", stderr="")

    monkeypatch.setattr(install.shutil, "which", fake_which)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_podman()

    assert [cmd for cmd, _ in seen] == [
        ["apt-get", "update"],
        ["apt-get", "install", "-y", "podman"],
        ["/usr/bin/podman", "--version"],
    ]
    assert seen[0][1]["env"]["DEBIAN_FRONTEND"] == "noninteractive"
    assert seen[1][1]["env"]["DEBIAN_FRONTEND"] == "noninteractive"


@pytest.mark.parametrize(
    ("system", "available_bins", "euid", "expected_hint"),
    [
        ("Darwin", {"brew"}, 501, "brew install podman"),
        ("Linux", set(), 0, "dnf/apt install podman"),
        ("Linux", {"dnf"}, 1000, "dnf/apt install podman"),
    ],
)
def test_podman_step_disabled_without_linux_pkg_manager(
    system: str,
    available_bins: set[str],
    euid: int,
    expected_hint: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", system)
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.setattr(install.os, "geteuid", lambda: euid)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in available_bins else None,
    )
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")

    steps = install.build_steps(_prereqs())
    podman_tool = next(t for t in steps[5].tools if t.name == "podman")

    assert podman_tool.installed is False
    assert "install manually:" in podman_tool.disabled
    assert expected_hint in podman_tool.disabled
    assert podman_tool.install_fn is None
    assert podman_tool not in install.auto_select_all(steps)


def test_check_prereqs_auto_all_skips_questionary_when_soft_prereq_missing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setitem(sys.modules, "questionary", None)
    monkeypatch.setattr(
        install,
        "_load_questionary",
        lambda: (_ for _ in ()).throw(AssertionError("_load_questionary must not be called")),
    )
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: None if name in {"git", "node"} else f"/usr/bin/{name}",
    )

    prereqs = install.check_prereqs(auto_all=True)
    out = capsys.readouterr().out

    assert prereqs == {"node": False, "git": False, "pi": True, "uv": True}
    assert "Some prerequisites missing. Dependent tools will be skipped." in out


# ── Issue #2040: settings.json packages parsing & post-install verification ──


@pytest.mark.parametrize("include_empty_packages", [True, False])
def test_extension_changelog_versions_only_is_not_treated_as_installed(
    include_empty_packages: bool,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Mentions in ``extensionChangelogVersions`` alone must never mark packages installed."""
    _stub_questionary()
    install = importlib.import_module("install")
    settings_obj: dict[str, Any] = {
        "extensionChangelogVersions": {
            json.dumps({"source": PI_CONFIG_NPM, "scope": "user"}): "8.11.0",
            json.dumps({"source": PI_CONFIG_GIT, "scope": "user"}): "8.10.0",
            json.dumps({"source": PI_VERTEX_NPM, "scope": "user"}): "2.0.0",
            json.dumps({"source": PI_WEB_ACCESS_NPM, "scope": "user"}): "1.2.3",
        },
    }
    if include_empty_packages:
        settings_obj["packages"] = []
    settings_text = json.dumps(settings_obj)

    assert is_pi_pkg_installed(settings_text, PI_CONFIG_NPM) is False
    assert is_quoted_package_source(settings_text, PI_CONFIG_GIT) is False
    assert is_pi_pkg_installed(settings_text, PI_VERTEX_NPM) is False
    assert is_pi_pkg_installed(settings_text, "pi-web-access") is False
    assert pi_config_pi_cmd(False, settings_text) == f"pi install {PI_CONFIG_NPM}"
    assert vertex_pi_cmd(False, settings_text) == f"pi install {PI_VERTEX_NPM}"

    home = tmp_path / "home"
    settings_path = home / ".pi/agent/settings.json"
    settings_path.parent.mkdir(parents=True)
    settings_path.write_text(settings_text, encoding="utf-8")
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)

    step1_tools = {t.name: t for t in install.build_steps(_prereqs())[0].tools}
    assert step1_tools["pi-config"].installed is False
    assert step1_tools["pi-config"].install_cmd == f"pi install {PI_CONFIG_NPM}"
    assert step1_tools["pi-config"].verify_pi_package == PI_CONFIG_NPM
    assert step1_tools["pi-vertex-claude"].installed is False
    assert step1_tools["pi-vertex-claude"].install_cmd == f"pi install {PI_VERTEX_NPM}"
    assert step1_tools["pi-vertex-claude"].verify_pi_package == PI_VERTEX_NPM
    assert step1_tools["pi-web-access"].installed is False
    assert step1_tools["pi-web-access"].install_cmd == f"pi install {PI_WEB_ACCESS_NPM}"
    assert step1_tools["pi-web-access"].verify_pi_package == PI_WEB_ACCESS_NPM


def test_legacy_git_migration_installs_npm_even_when_changelog_mentions_npm() -> None:
    """Legacy git->npm migration must uninstall git AND install npm if npm is only in changelog."""
    cfg_settings = json.dumps({
        "packages": [PI_CONFIG_GIT],
        "extensionChangelogVersions": {
            json.dumps({"source": PI_CONFIG_NPM, "scope": "user"}): "8.11.0",
        },
    })
    assert should_migrate_pi_config_to_npm(cfg_settings) is True
    cfg_cmd = pi_config_pi_cmd(False, cfg_settings)
    assert f"pi uninstall {PI_CONFIG_GIT}" in cfg_cmd
    assert f"pi install {PI_CONFIG_NPM}" in cfg_cmd

    vtx_settings = json.dumps({
        "packages": [PI_VERTEX_GIT],
        "extensionChangelogVersions": {
            json.dumps({"source": PI_VERTEX_NPM, "scope": "user"}): "2.0.0",
        },
    })
    assert should_migrate_vertex_to_npm(vtx_settings) is True
    vtx_cmd = vertex_pi_cmd(False, vtx_settings)
    assert f"pi uninstall {PI_VERTEX_GIT}" in vtx_cmd
    assert f"pi install {PI_VERTEX_NPM}" in vtx_cmd


@pytest.mark.parametrize(
    ("settings_text", "name", "expected"),
    [
        # Object-form packages entries
        (
            '{"packages":[{"source":"npm:pi-orchestrator-config","extensions":["x.ts"]},{"source":"npm:pi-web-access"}]}',
            PI_CONFIG_NPM,
            True,
        ),
        (
            '{"packages":[{"source":"npm:pi-orchestrator-config","extensions":["x.ts"]},{"source":"npm:pi-web-access"}]}',
            "pi-web-access",
            True,
        ),
        # JSONC with BOM, line/block comments, trailing commas, and URL containing //
        (
            "\ufeff{\n"
            "  // line comment\n"
            '  "packages": [\n'
            "    /* block comment */\n"
            '    "https://example.com/pkg",\n'
            '    "npm:pi-orchestrator-config",\n'
            "  ],\n"
            "}\n",
            PI_CONFIG_NPM,
            True,
        ),
        (
            "\ufeff{\n"
            "  // line comment\n"
            '  "packages": [\n'
            "    /* block comment */\n"
            '    "https://example.com/pkg",\n'
            "  ],\n"
            "}\n",
            "https://example.com/pkg",
            True,
        ),
        # Version-pinned specs match unversioned names
        ('{"packages":["npm:pi-orchestrator-config@8.11.0"]}', PI_CONFIG_NPM, True),
        ('{"packages":["npm:pi-web-access@1.2.3"]}', "pi-web-access", True),
        ('{"packages":["npm:@myk-org/pi-vertex-claude@2.0.0"]}', PI_VERTEX_NPM, True),
        # Non-matching collisions must return False
        ('{"packages":["npm:pi-web-access-extra"]}', "pi-web-access", False),
        ('{"packages":["npm:@other/pi-web-access"]}', "pi-web-access", False),
        ('{"packages":["npm:pi-orchestrator-config-dev"]}', PI_CONFIG_NPM, False),
        # Fail-closed on invalid/corrupt JSON, empty string, non-dict top-level, non-list packages
        ("{not-json", PI_CONFIG_NPM, False),
        ("", PI_CONFIG_NPM, False),
        ('["npm:pi-orchestrator-config"]', PI_CONFIG_NPM, False),
        ('{"packages":"npm:pi-orchestrator-config"}', PI_CONFIG_NPM, False),
    ],
)
def test_is_pi_pkg_installed_formats_jsonc_versions_collisions_and_fail_closed(
    settings_text: str,
    name: str,
    expected: bool,
) -> None:
    assert is_pi_pkg_installed(settings_text, name) is expected


@pytest.mark.parametrize(
    ("settings_text", "source", "expected"),
    [
        ('{"packages":[{"source":"git:github.com/myk-org/pi-config"}]}', PI_CONFIG_GIT, True),
        (
            '{"packages":[{"source":"git:github.com/myk-org/pi-config/packages/pi-vertex-claude"}]}',
            PI_CONFIG_GIT,
            False,
        ),
        ("{not-json", PI_CONFIG_GIT, False),
        ("", PI_CONFIG_GIT, False),
        ('["git:github.com/myk-org/pi-config"]', PI_CONFIG_GIT, False),
        ('{"packages":"git:github.com/myk-org/pi-config"}', PI_CONFIG_GIT, False),
    ],
)
def test_is_quoted_package_source_object_form_and_fail_closed(
    settings_text: str,
    source: str,
    expected: bool,
) -> None:
    assert is_quoted_package_source(settings_text, source) is expected


def test_pi_settings_path_respects_pi_coding_agent_dir_override(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setenv("HOME", str(home))

    # Unset and blank values fall back to HOME/.pi/agent/settings.json
    monkeypatch.delenv("PI_CODING_AGENT_DIR", raising=False)
    assert install._pi_settings_path() == home / ".pi/agent/settings.json"
    monkeypatch.setenv("PI_CODING_AGENT_DIR", "   ")
    assert install._pi_settings_path() == home / ".pi/agent/settings.json"

    # Explicit custom directory
    custom_dir = tmp_path / "custom-agent"
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(custom_dir))
    assert install._pi_settings_path() == custom_dir / "settings.json"

    # Tilde expansion
    monkeypatch.setenv("PI_CODING_AGENT_DIR", "~/custom-pi-agent")
    assert install._pi_settings_path() == home / "custom-pi-agent/settings.json"


def test_build_steps_reads_settings_from_pi_coding_agent_dir(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    default_settings = home / ".pi/agent/settings.json"
    default_settings.parent.mkdir(parents=True)
    default_settings.write_text(json.dumps({"packages": [PI_CONFIG_NPM]}), encoding="utf-8")

    custom_dir = tmp_path / "custom-agent"
    custom_dir.mkdir()
    (custom_dir / "settings.json").write_text(json.dumps({"packages": [PI_WEB_ACCESS_NPM]}), encoding="utf-8")

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(custom_dir))
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)

    step1_tools = {t.name: t for t in install.build_steps(_prereqs())[0].tools}
    assert step1_tools["pi-config"].installed is False
    assert step1_tools["pi-web-access"].installed is True


def _strip_ansi(text: str) -> str:
    return re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)


@pytest.mark.parametrize("use_custom_agent_dir", [False, True])
def test_install_all_verifies_pi_package_happy_path(
    use_custom_agent_dir: bool,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(install, "HOME", home)
    if use_custom_agent_dir:
        custom_dir = tmp_path / "custom-agent"
        monkeypatch.setenv("PI_CODING_AGENT_DIR", str(custom_dir))
        settings_path = custom_dir / "settings.json"
    else:
        settings_path = home / ".pi/agent/settings.json"
    expected_content = '{\n  "theme": "dark",\n  "packages": ["npm:pi-orchestrator-config"]\n}\n'
    written_inode: int | None = None

    def fake_run(cmd: str, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        nonlocal written_inode
        settings_path.parent.mkdir(parents=True, exist_ok=True)
        settings_path.write_text(expected_content, encoding="utf-8")
        written_inode = settings_path.stat().st_ino
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.subprocess, "run", fake_run)
    tool = install.Tool(
        "pi-config",
        "Orchestrator",
        installed=False,
        disabled="",
        install_cmd=f"pi install {PI_CONFIG_NPM}",
        verify_pi_package=PI_CONFIG_NPM,
    )

    with caplog.at_level(logging.INFO, logger="install"):
        ok, fail, failed_tools = install.install_all([tool])

    plain = _strip_ansi(capsys.readouterr().out)
    assert (ok, fail, failed_tools) == (1, 0, [])
    assert "✓ pi-config" in plain
    assert settings_path.read_text(encoding="utf-8") == expected_content
    assert settings_path.stat().st_ino == written_inode
    assert not any(rec.levelno >= logging.WARNING for rec in caplog.records)


@pytest.mark.parametrize("scenario", ["existing_empty_packages", "missing_file", "custom_agent_dir_overrides_home"])
def test_install_all_fails_without_mutating_missing_pi_package_entry(
    scenario: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(install, "HOME", home)

    changelog = {json.dumps({"source": PI_CONFIG_NPM, "scope": "user"}): "8.11.0"}
    raw_content = json.dumps({"theme": "dark", "extensionChangelogVersions": changelog, "packages": []})

    if scenario == "custom_agent_dir_overrides_home":
        home_settings = home / ".pi/agent/settings.json"
        home_settings.parent.mkdir(parents=True, exist_ok=True)
        home_settings.write_text(json.dumps({"packages": [PI_CONFIG_NPM]}), encoding="utf-8")
        custom_dir = tmp_path / "custom-agent"
        monkeypatch.setenv("PI_CODING_AGENT_DIR", str(custom_dir))
        settings_path = custom_dir / "settings.json"
    else:
        settings_path = home / ".pi/agent/settings.json"

    before_inode: int | None = None
    before_bytes: bytes | None = None
    if scenario != "missing_file":
        settings_path.parent.mkdir(parents=True, exist_ok=True)
        settings_path.write_text(raw_content, encoding="utf-8")
        before_bytes = settings_path.read_bytes()
        before_inode = settings_path.stat().st_ino

    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout="", stderr=""),
    )
    install_cmd = f"pi install {PI_CONFIG_NPM}"
    tool = install.Tool(
        "pi-config",
        "Orchestrator",
        installed=False,
        disabled="",
        install_cmd=install_cmd,
        verify_pi_package=PI_CONFIG_NPM,
    )

    with caplog.at_level(logging.ERROR, logger="install"):
        ok, fail, failed_tools = install.install_all([tool])

    plain = _strip_ansi(capsys.readouterr().out)
    assert (ok, fail, failed_tools) == (0, 1, [tool])
    assert "✗ pi-config — failed" in plain
    assert "✓" not in plain
    if scenario == "missing_file":
        assert not settings_path.exists()
    else:
        assert settings_path.read_bytes() == before_bytes
        assert settings_path.stat().st_ino == before_inode
    error_messages = [rec.getMessage() for rec in caplog.records if rec.levelno == logging.ERROR]
    assert any(install_cmd in msg and str(settings_path) in msg for msg in error_messages)


@pytest.mark.parametrize(
    "install_cmd",
    [
        f"pi update {PI_CONFIG_NPM}",
        f"pi uninstall {PI_CONFIG_GIT}",
    ],
)
def test_install_all_missing_pi_package_cites_actual_command(
    install_cmd: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    settings_path = home / ".pi/agent/settings.json"
    settings_path.parent.mkdir(parents=True)
    raw_content = json.dumps({"theme": "dark", "packages": []})
    settings_path.write_text(raw_content, encoding="utf-8")
    before_bytes = settings_path.read_bytes()
    before_inode = settings_path.stat().st_ino

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout="", stderr=""),
    )
    tool = install.Tool(
        "pi-config",
        "Orchestrator",
        installed=False,
        disabled="",
        install_cmd=install_cmd,
        verify_pi_package=PI_CONFIG_NPM,
    )

    with caplog.at_level(logging.ERROR, logger="install"):
        ok, fail, failed_tools = install.install_all([tool])

    plain = _strip_ansi(capsys.readouterr().out)
    assert (ok, fail, failed_tools) == (0, 1, [tool])
    assert "✗ pi-config — failed" in plain
    assert "✓" not in plain
    assert "pi install exited 0" not in plain
    assert settings_path.read_bytes() == before_bytes
    assert settings_path.stat().st_ino == before_inode
    error_messages = [rec.getMessage() for rec in caplog.records if rec.levelno == logging.ERROR]
    assert any(f"{install_cmd} exited 0" in msg for msg in error_messages)
    assert all("pi install exited 0" not in msg for msg in error_messages)

    with pytest.raises(install._CommandFailedError) as exc_info:
        install._verify_pi_package_registered(PI_CONFIG_NPM, install_cmd)
    assert install_cmd in str(exc_info.value)
    assert "pi install exited 0" not in str(exc_info.value)


@pytest.mark.parametrize("raw_content", ["{not-json", '{"packages": "corrupt"}'])
def test_install_all_fails_without_overwriting_corrupt_settings(
    raw_content: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    settings_path = home / ".pi/agent/settings.json"
    settings_path.parent.mkdir(parents=True)
    settings_path.write_text(raw_content, encoding="utf-8")
    before_bytes = settings_path.read_bytes()
    before_inode = settings_path.stat().st_ino
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout="", stderr=""),
    )
    install_cmd = f"pi install {PI_CONFIG_NPM}"
    tool = install.Tool(
        "pi-config",
        "Orchestrator",
        installed=False,
        disabled="",
        install_cmd=install_cmd,
        verify_pi_package=PI_CONFIG_NPM,
    )

    with caplog.at_level(logging.ERROR, logger="install"):
        ok, fail, failed_tools = install.install_all([tool])

    plain = _strip_ansi(capsys.readouterr().out)
    assert (ok, fail, failed_tools) == (0, 1, [tool])
    assert "✓" not in plain
    assert "✗ pi-config — failed" in plain
    assert settings_path.read_bytes() == before_bytes
    assert settings_path.stat().st_ino == before_inode
    error_messages = [rec.getMessage() for rec in caplog.records if rec.levelno == logging.ERROR]
    assert any(install_cmd in msg for msg in error_messages)


@pytest.mark.parametrize(
    ("claude_path", "packages", "expected"),
    [
        (None, [], "requires claude"),
        ("/fake/claude", [], ""),
        (None, ["npm:@myk-org/pi-claude-sdk"], ""),
    ],
)
def test_claude_sdk_provider_is_offered_only_with_claude(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, claude_path: str | None, packages: list[str], expected: str
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    settings_path = tmp_path / ".pi/agent/settings.json"
    settings_path.parent.mkdir(parents=True)
    settings_path.write_text(json.dumps({"packages": packages}), encoding="utf-8")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install.shutil, "which", lambda name: claude_path if name == "claude" else None)

    tools = {tool.name: tool for tool in install.build_steps(_prereqs())[0].tools}
    assert tools["pi-claude-sdk"].disabled == expected
