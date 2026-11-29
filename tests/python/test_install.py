"""Regression tests for installer Vertex sources and settings detection."""

from __future__ import annotations

import importlib
import json
import multiprocessing
import os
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
    MYK_PI_TOOLS_INSTALL_CMD,
    NPM_FILES_FORBIDDEN_TREES,
    NPM_FILES_REQUIRED,
    NPM_PACK_REQUIRED_PATHS,
    PI_CONFIG_GIT,
    PI_CONFIG_NPM,
    PI_NPM_PKG_DIR,
    PI_VERTEX_GIT,
    PI_VERTEX_NPM,
    PI_VERTEX_SETTINGS_MARKER,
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


def test_vertex_legacy_git_source_is_monorepo_not_retired_repo() -> None:
    assert PI_VERTEX_GIT == "git:github.com/myk-org/pi-config/packages/pi-vertex-claude"
    assert RETIRED_VERTEX_GIT not in PI_VERTEX_GIT
    assert PI_VERTEX_SETTINGS_MARKER in PI_VERTEX_GIT


def test_vertex_npm_source_matches_published_package() -> None:
    """Since 4.3.5 vertex ships via npm — the registry is the preferred source."""
    assert PI_VERTEX_NPM == "npm:@myk-org/pi-vertex-claude"


def test_settings_detection_uses_nested_marker_not_retired_source() -> None:
    nested = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    retired = '{"packages":["git:github.com/myk-org/pi-vertex-claude"]}'
    empty = "{}"
    assert is_pi_pkg_installed(nested, PI_VERTEX_SETTINGS_MARKER) is True
    assert is_pi_pkg_installed(retired, PI_VERTEX_SETTINGS_MARKER) is False
    assert is_pi_pkg_installed(empty, PI_VERTEX_SETTINGS_MARKER) is False


def test_directory_presence_is_not_enough_without_settings_marker() -> None:
    """Clone already contains packages/pi-vertex-claude; settings text is the source of truth."""
    settings_without_registration = '{"packages":["git:github.com/myk-org/pi-config"]}'
    assert is_pi_pkg_installed(settings_without_registration, PI_VERTEX_SETTINGS_MARKER) is False


def test_is_vertex_registered_accepts_git_and_npm_markers() -> None:
    git_registered = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    npm_registered = '{"packages":["npm:@myk-org/pi-vertex-claude"]}'
    unregistered = '{"packages":["git:github.com/myk-org/pi-config","npm:pi-web-access"]}'
    assert is_vertex_registered(git_registered) is True
    assert is_vertex_registered(npm_registered) is True
    assert is_vertex_registered(unregistered) is False


def test_should_migrate_vertex_to_npm_actively_replaces_stale_legacy_source() -> None:
    """A stale legacy entry must trigger migration, not be silently tolerated
    forever — that was the bug: skip-if-present let the racing git-subdir
    source live on indefinitely.
    """
    legacy_only = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    npm_only = '{"packages":["npm:@myk-org/pi-vertex-claude"]}'
    both = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude","npm:@myk-org/pi-vertex-claude"]}'
    neither = '{"packages":["npm:pi-web-access"]}'
    assert should_migrate_vertex_to_npm(legacy_only) is True
    assert should_migrate_vertex_to_npm(npm_only) is False
    assert should_migrate_vertex_to_npm(both) is True
    assert should_migrate_vertex_to_npm(neither) is False


def test_vertex_cmd_uses_npm_registry_source() -> None:
    assert vertex_pi_cmd(False) == f"pi install {PI_VERTEX_NPM}"
    assert vertex_pi_cmd(True) == f"pi update {PI_VERTEX_NPM}"
    assert RETIRED_VERTEX_GIT not in vertex_pi_cmd(False)
    # Legacy git-subdir source must never reappear as the *install* target —
    # it races the parent pi-config updater over the same working tree.
    assert f"pi install {PI_VERTEX_GIT}" not in vertex_pi_cmd(False)
    legacy = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    migrate = vertex_pi_cmd(False, legacy)
    assert f"pi uninstall {PI_VERTEX_GIT}" in migrate
    assert f"pi install {PI_VERTEX_NPM}" in migrate


def test_pi_config_npm_source_matches_published_package() -> None:
    """Since 4.3.7 pi-config itself installs from npm — not a git clone under .pi."""
    assert PI_CONFIG_NPM == "npm:pi-orchestrator-config"


def test_quoted_package_source_does_not_match_vertex_subdir() -> None:
    root = '{"packages":["git:github.com/myk-org/pi-config"]}'
    nested = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    assert is_quoted_package_source(root, PI_CONFIG_GIT) is True
    assert is_quoted_package_source(nested, PI_CONFIG_GIT) is False


def test_should_migrate_pi_config_to_npm() -> None:
    git_only = '{"packages":["git:github.com/myk-org/pi-config"]}'
    npm_only = '{"packages":["npm:pi-orchestrator-config"]}'
    both = '{"packages":["git:github.com/myk-org/pi-config","npm:pi-orchestrator-config"]}'
    vertex_git = '{"packages":["git:github.com/myk-org/pi-config/packages/pi-vertex-claude"]}'
    assert should_migrate_pi_config_to_npm(git_only) is True
    assert should_migrate_pi_config_to_npm(npm_only) is False
    assert should_migrate_pi_config_to_npm(both) is True
    assert should_migrate_pi_config_to_npm(vertex_git) is False


def test_pi_config_cmd_uses_npm() -> None:
    assert pi_config_pi_cmd(False) == f"pi install {PI_CONFIG_NPM}"
    assert pi_config_pi_cmd(True) == f"pi update {PI_CONFIG_NPM}"


def test_pi_config_cmd_migrates_root_git() -> None:
    git_only = '{"packages":["git:github.com/myk-org/pi-config"]}'
    migrate = pi_config_pi_cmd(False, git_only)
    assert f"pi uninstall {PI_CONFIG_GIT}" in migrate
    assert f"pi install {PI_CONFIG_NPM}" in migrate
    both = '{"packages":["git:github.com/myk-org/pi-config","npm:pi-orchestrator-config"]}'
    assert pi_config_pi_cmd(True, both) == f"pi uninstall {PI_CONFIG_GIT}"


def test_myk_pi_tools_install_is_pypi() -> None:
    assert MYK_PI_TOOLS_INSTALL_CMD == "uv tool install --python 3.14 --upgrade myk-pi-tools"
    assert "git+" not in MYK_PI_TOOLS_INSTALL_CMD


def test_npm_pkg_dir_is_pi_npm_tree() -> None:
    assert PI_NPM_PKG_DIR == "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"
    assert "git/" not in PI_NPM_PKG_DIR


def test_install_py_has_no_pi_config_git_commands() -> None:
    text = (REPO / "scripts/install.py").read_text()
    assert f"pi install {PI_CONFIG_GIT}" not in text
    assert f"pi install {PI_VERTEX_GIT}" not in text
    assert "git+https://github.com/myk-org/pi-config" not in text
    assert "agent/git/github.com" not in text


def test_create_logger_returns_named_logger() -> None:
    logger = create_logger("install")
    assert logger.name == "install"
    logger.info("vertex detection probe")


def _package_files_field() -> list[str]:
    data = json.loads((REPO / "package.json").read_text())
    files = data["files"]
    assert isinstance(files, list)
    return files


def _ensure_ui_dist_pack_fixtures() -> None:
    """Gitignored dist/ may be absent on a clean checkout. Write minimal
    index.html so ``npm pack --ignore-scripts`` still lists dashboard entrypoints.
    """
    log = create_logger("install-test")
    for rel in (
        "extensions/pidash/pidash-ui/dist/index.html",
        "extensions/pidiff/pidiff-ui/dist/index.html",
    ):
        path = REPO / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file():
            log.debug("ui dist already present path=%s", path)
            continue
        path.write_text("<!doctype html><title>pack-fixture</title>\n", encoding="utf-8")
        log.debug("wrote ui dist pack fixture path=%s", path)


def _npm_pack_paths() -> list[str]:
    _ensure_ui_dist_pack_fixtures()
    result = subprocess.run(
        ["npm", "pack", "--dry-run", "--json", "--ignore-scripts"],
        cwd=REPO,
        check=True,
        capture_output=True,
        text=True,
    )
    payload = json.loads(result.stdout)
    listing = payload[0] if isinstance(payload, list) else payload
    return [entry["path"] if isinstance(entry, dict) else entry for entry in listing["files"]]


def test_npm_files_field_ships_pidash_pidiff_without_swallowing_node_modules() -> None:
    files = _package_files_field()
    assert npm_files_field_ships_pidash_pidiff(files) is True
    for entry in NPM_FILES_REQUIRED:
        assert entry in files
    for glob in NPM_FILES_FORBIDDEN_TREES:
        assert glob not in files


def test_npm_pack_includes_pidash_pidiff_daemons() -> None:
    paths = _npm_pack_paths()
    assert npm_pack_paths_include_pidash_pidiff_runtime(paths) is True
    for required in NPM_PACK_REQUIRED_PATHS:
        assert required in paths


def test_npm_pack_includes_ui_source() -> None:
    paths = _npm_pack_paths()
    assert "extensions/pidash/pidash-ui/package.json" in paths
    assert "extensions/pidiff/pidiff-ui/package.json" in paths


def test_npm_pack_includes_ui_dist() -> None:
    paths = _npm_pack_paths()
    assert npm_pack_paths_include_ui_dist(paths) is True


def test_package_json_prepack_builds_extension_uis() -> None:
    data = json.loads((REPO / "package.json").read_text())
    scripts = data["scripts"]
    assert scripts["prepack"] == "npm run build:extension-uis"
    assert "build-extension-uis.sh" in scripts["build:extension-uis"]
    assert "prepublishOnly" not in scripts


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


def test_user_facing_myk_pi_tools_hints_specify_python_314() -> None:
    for rel in (
        "extensions/orchestrator/session-validation.ts",
        "docs/cli-reference.md",
        "README.md",
        "docs/quickstart.md",
    ):
        assert MYK_PI_TOOLS_INSTALL_CMD in (REPO / rel).read_text(), rel


def _write_package(path: Path, manifest: dict[str, Any]) -> None:
    path.mkdir(parents=True, exist_ok=True)
    (path / "package.json").write_text(json.dumps(manifest))


def test_trail_script_audit_includes_only_reachable_lifecycle_packages(tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native-dependency": "1"}})
    _write_package(
        root / "node_modules/native-dependency",
        {"name": "native-dependency", "scripts": {"install": "build"}},
    )
    _write_package(root / "node_modules/unrelated", {"name": "unrelated", "scripts": {"install": "bad"}})

    assert install._install_script_packages(root, tmp_path / "node_modules") == ["native-dependency"]


def test_trail_script_audit_finds_fully_hoisted_required_dependency(tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native-dependency": "1"}})
    _write_package(
        tmp_path / "node_modules/native-dependency",
        {"name": "native-dependency", "scripts": {"install": "build"}},
    )

    assert install._install_script_packages(root, tmp_path / "node_modules") == ["native-dependency"]


def test_trail_script_audit_ignores_omitted_optional_dependency(tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "optionalDependencies": {"other-platform": "1"}})

    assert install._install_script_packages(root, tmp_path / "node_modules") == []


def test_trail_script_audit_rejects_missing_required_dependency(tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"required": "1"}})

    with pytest.raises(FileNotFoundError, match="required"):
        install._install_script_packages(root, tmp_path / "node_modules")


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


def test_docker_trail_auditor_finds_fully_hoisted_dependency(tmp_path: Path) -> None:
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native-dependency": "1"}})
    _write_package(
        tmp_path / "node_modules/native-dependency",
        {"name": "native-dependency", "scripts": {"install": "build"}},
    )

    result = _run_trail_auditor(root)
    assert result.returncode == 0
    assert result.stdout == "native-dependency"
    assert result.stderr == ""


def test_docker_trail_auditor_logs_resolved_dependency_when_debug_enabled(tmp_path: Path) -> None:
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"native-dependency": "1"}})
    _write_package(
        tmp_path / "node_modules/native-dependency",
        {"name": "native-dependency", "scripts": {"install": "build"}},
    )

    _run_trail_auditor(root)
    log = _trail_auditor_log(root)
    assert "[debug] [trail-install]" in log
    assert '"event":"dependency_resolved"' in log
    assert '"dependency":"native-dependency"' in log


def test_docker_trail_auditor_redacts_paths_from_debug_log(tmp_path: Path) -> None:
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"dependency": "1"}})
    _write_package(root / "node_modules/dependency", {"name": "dependency"})

    _run_trail_auditor(root)
    assert str(tmp_path) not in _trail_auditor_log(root)


def test_docker_trail_auditor_debug_logging_is_disabled_by_default(tmp_path: Path) -> None:
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"dependency": "1"}})
    _write_package(root / "node_modules/dependency", {"name": "dependency"})

    result = _run_trail_auditor(root, debug=False)
    assert result.returncode == 0
    assert result.stderr == ""
    assert not (root.parents[2] / ".pi/logs/trail-install/install.log").exists()


def test_docker_trail_auditor_ignores_omitted_optional_dependency(tmp_path: Path) -> None:
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "optionalDependencies": {"other-platform": "1"}})

    result = _run_trail_auditor(root)
    assert result.returncode == 0


def test_docker_trail_auditor_rejects_missing_required_dependency(tmp_path: Path) -> None:
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"required": "1"}})

    result = _run_trail_auditor(root)
    assert result.returncode != 0
    assert "required Trail dependency is not installed: required" in result.stderr


def test_docker_trail_auditor_logs_unresolved_dependency(tmp_path: Path) -> None:
    root = tmp_path / "node_modules/@trailhq/trail-code"
    _write_package(root, {"name": "@trailhq/trail-code", "dependencies": {"required": "1"}})

    _run_trail_auditor(root)
    log = _trail_auditor_log(root)
    assert '"event":"dependency_unresolved"' in log
    assert '"dependency":"required"' in log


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
            return real_run(cmd, **kwargs)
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


def test_trail_native_install_uses_two_fresh_prefixes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _prefix, _calls, stages, observations = _successful_trail_install(tmp_path, monkeypatch)
    assert stages[0] != stages[1]
    assert not stages[0].exists()
    assert {"audit-cleaned", "stage-prepared"} <= observations


def test_trail_native_install_preserves_secure_npm_commands(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _prefix, calls, stages, _observations = _successful_trail_install(tmp_path, monkeypatch)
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


def test_trail_native_install_publishes_verified_install(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    prefix, calls, stages, observations = _successful_trail_install(tmp_path, monkeypatch)
    published = prefix / "lib/trail-prefix"
    assert (published / "lib/node_modules/@trailhq/trail-code/package.json").is_file()
    assert (prefix / "bin/trail").readlink() == Path("../lib/trail-prefix/bin/trail")
    assert calls[4] == [str(stages[1] / "bin/trail"), "--version"]
    assert "verified-before-publication" in observations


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
            return real_run(cmd, **kwargs)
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


def test_trail_native_install_cleans_stages_when_second_install_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _completed, _trail_bin, stages = _failed_second_trail_install(tmp_path, monkeypatch)
    assert len(stages) == 2
    assert all(not stage.exists() for stage in stages)


def test_trail_native_install_keeps_published_install_when_second_install_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    completed, trail_bin, _stages = _failed_second_trail_install(tmp_path, monkeypatch)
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


def test_dead_npm_global_prefix_helper_is_removed() -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    assert not hasattr(install, "_npm_global_prefix")


def test_npm_prefix_validation_rejects_empty_output_before_resolving(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=""),
    )
    monkeypatch.setattr(Path, "resolve", lambda _path: pytest.fail("empty prefix was resolved"))

    with pytest.raises(RuntimeError, match="safe absolute path"):
        install._ensure_writable_npm_prefix()


def test_npm_prefix_validation_accepts_writable_home_descendant(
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


@pytest.mark.parametrize("name", ["temporary", "custom"])
def test_npm_prefix_validation_accepts_absolute_writable_prefix(
    name: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    prefix = tmp_path / name
    prefix.mkdir()
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=str(prefix)),
    )

    assert install._ensure_writable_npm_prefix() == prefix


def test_npm_prefix_validation_rejects_current_directory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=str(tmp_path)),
    )

    with pytest.raises(RuntimeError, match="safe absolute path"):
        install._ensure_writable_npm_prefix()


def test_npm_prefix_validation_rejects_regular_file_ancestor(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    ancestor = tmp_path / "file"
    ancestor.write_text("not a directory")
    prefix = ancestor / "child"
    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=str(prefix)),
    )

    with pytest.raises(RuntimeError, match="safe absolute path"):
        install._ensure_writable_npm_prefix()


def test_npm_prefix_validation_reports_unwritable_prefix_and_rejects_unwritable_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    prefix = tmp_path / "custom"
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install.os, "access", lambda _path, _mode: False)

    resolved, writable = install._validate_npm_prefix(str(prefix))
    assert resolved == prefix.resolve()
    assert writable is False

    monkeypatch.setattr(
        install.subprocess,
        "run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, stdout=str(prefix)),
    )
    with pytest.raises(RuntimeError, match="safe absolute path"):
        install._ensure_writable_npm_prefix()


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


def test_publication_lock_emits_structured_lifecycle_diagnostics(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    caplog.set_level("DEBUG", logger="install")
    lock_path = tmp_path / "secret-lock-path"

    with install._publication_lock(lock_path):
        pass

    messages = [record.getMessage() for record in caplog.records]
    assert [
        f"event={event}" in message for event, message in zip(("acquire", "acquired", "release"), messages, strict=True)
    ] == [
        True,
        True,
        True,
    ]
    assert all(f"platform={install.SYSTEM}" in message and "lock_id=" in message for message in messages)
    assert all(str(lock_path) not in message for message in messages)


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


def test_windows_lock_serializes_contention(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    locked = threading.Lock()

    class Msvcrt:
        LK_LOCK = 1
        LK_UNLCK = 2

        @staticmethod
        def locking(_fd: int, mode: int, _size: int) -> None:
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


def test_windows_lock_releases_acquired_lock(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    calls: list[int] = []

    class Msvcrt:
        LK_LOCK = 1
        LK_UNLCK = 2

        @staticmethod
        def locking(_fd: int, mode: int, _size: int) -> None:
            calls.append(mode)

    monkeypatch.setitem(sys.modules, "msvcrt", Msvcrt)
    monkeypatch.setattr(install, "SYSTEM", "Windows")

    with install._publication_lock(tmp_path / "lock"):
        pass

    assert calls == [Msvcrt.LK_LOCK, Msvcrt.LK_UNLCK]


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

    env = os.environ | {"PYTHONPATH": str(stub_dir)}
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
    probe = "\n".join([
        "import importlib.util, json, sys",
        f"spec = importlib.util.spec_from_file_location('standalone_install', {str(standalone_script)!r})",
        "mod = importlib.util.module_from_spec(spec)",
        "sys.modules[spec.name] = mod",
        "spec.loader.exec_module(mod)",
        f"legacy_cfg = {legacy_cfg!r}",
        f"legacy_vtx = {legacy_vtx!r}",
        "print(json.dumps({",
        "  'MYK_PI_TOOLS_INSTALL_CMD': mod.MYK_PI_TOOLS_INSTALL_CMD,",
        "  'PI_CONFIG_NPM': mod.PI_CONFIG_NPM,",
        "  'PI_VERTEX_NPM': mod.PI_VERTEX_NPM,",
        "  'cfg_migrate': mod.should_migrate_pi_config_to_npm(legacy_cfg),",
        "  'cfg_not_vtx': mod.should_migrate_pi_config_to_npm(legacy_vtx),",
        "  'cfg_cmd': mod.pi_config_pi_cmd(False, legacy_cfg),",
        "  'vtx_migrate': mod.should_migrate_vertex_to_npm(legacy_vtx),",
        "  'vtx_cmd': mod.vertex_pi_cmd(False, legacy_vtx),",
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
        "MYK_PI_TOOLS_INSTALL_CMD": MYK_PI_TOOLS_INSTALL_CMD,
        "PI_CONFIG_NPM": PI_CONFIG_NPM,
        "PI_VERTEX_NPM": PI_VERTEX_NPM,
        "cfg_migrate": should_migrate_pi_config_to_npm(legacy_cfg),
        "cfg_not_vtx": should_migrate_pi_config_to_npm(legacy_vtx),
        "cfg_cmd": pi_config_pi_cmd(False, legacy_cfg),
        "vtx_migrate": should_migrate_vertex_to_npm(legacy_vtx),
        "vtx_cmd": vertex_pi_cmd(False, legacy_vtx),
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


def test_step4_uses_agent_browser_chromium_and_binary_detection(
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

    # Step 4 must be enabled when Node is present even before agent-browser is installed.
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


def test_is_chromium_installed_rejects_broken_binary_exiting_127(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    broken = home / ".cache/ms-playwright/chromium-1234/chrome-linux/chrome"
    broken.parent.mkdir(parents=True)
    broken.write_text("#!/bin/sh\nexit 127\n")
    broken.chmod(0o755)
    monkeypatch.setattr(install, "HOME", home)
    assert install._is_chromium_installed() is False


def test_install_browser_runs_agent_browser_with_deps_from_npm_global_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    ab = home / ".npm-global/bin/agent-browser"
    ab.parent.mkdir(parents=True)
    ab.write_text("#!/bin/sh\n")
    ab.chmod(0o755)
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    seen: list[list[str]] = []

    def run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.subprocess, "run", run)
    install.install_browser()
    assert seen == [[str(ab), "install", "--with-deps"]]


def test_install_browser_resolves_configured_npm_prefix_not_on_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    custom_prefix = tmp_path / "custom-npm"
    ab = custom_prefix / "bin/agent-browser"
    ab.parent.mkdir(parents=True)
    ab.write_text("#!/bin/sh\n")
    ab.chmod(0o755)
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install.shutil, "which", lambda name: "/usr/bin/npm" if name == "npm" else None)
    monkeypatch.setattr(install, "_run_quiet", lambda cmd: str(custom_prefix) if cmd == ["npm", "prefix", "-g"] else "")
    seen: list[list[str]] = []

    def run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.subprocess, "run", run)
    install.install_browser()
    assert seen == [[str(ab), "install", "--with-deps"]]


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
            return real_run(cmd, **kwargs)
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
    gi = tmp_path / "ignore"
    gi.write_text(".pi/memory/")  # substring of ".pi/" and no trailing newline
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


def test_update_pi_runs_with_extensions_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    seen: list[Any] = []

    def run(cmd: Any, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.subprocess, "run", run)
    assert install.update_pi({"pi": True}) is True
    assert seen == [["pi", "update", "--extensions"]]


def test_update_pi_returns_false_on_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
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

    with pytest.raises(SystemExit) as exc_info:
        install.check_prereqs_quiet()

    assert exc_info.value.code == 1
    assert "Cannot continue without pi." in capsys.readouterr().out


def test_main_exits_nonzero_when_tool_install_fails(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    failing_tool = install.Tool(
        "demo",
        "Demo tool",
        installed=False,
        disabled="",
        install_cmd="false",
        install_fn=lambda: (_ for _ in ()).throw(RuntimeError("boom")),
    )
    monkeypatch.setattr(sys, "argv", ["install.py", "--all"])
    monkeypatch.setattr(install, "check_prereqs_quiet", lambda: _prereqs())
    monkeypatch.setattr(install, "build_steps", lambda _p: [install.Step("x", "S", "D", [failing_tool])])
    monkeypatch.setattr(install, "update_pi", lambda _p: True)

    with pytest.raises(SystemExit) as exc_info:
        install.main()

    assert exc_info.value.code == 1
    out = capsys.readouterr().out
    assert "Failed:    1" in out


def test_main_exits_nonzero_when_update_pi_fails_after_tool_installs(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    ok_tool = install.Tool("demo", "Demo tool", installed=False, disabled="", install_fn=lambda: None)
    monkeypatch.setattr(sys, "argv", ["install.py", "--all"])
    monkeypatch.setattr(install, "check_prereqs_quiet", lambda: _prereqs())
    monkeypatch.setattr(install, "build_steps", lambda _p: [install.Step("x", "S", "D", [ok_tool])])
    monkeypatch.setattr(install, "update_pi", lambda _p: False)

    with pytest.raises(SystemExit) as exc_info:
        install.main()

    assert exc_info.value.code == 1


def test_main_exits_nonzero_when_update_pi_fails_with_no_selections(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    done_tool = install.Tool("demo", "Demo tool", installed=True, disabled="")
    monkeypatch.setattr(sys, "argv", ["install.py", "--all"])
    monkeypatch.setattr(install, "check_prereqs_quiet", lambda: _prereqs())
    monkeypatch.setattr(install, "build_steps", lambda _p: [install.Step("x", "S", "D", [done_tool])])
    monkeypatch.setattr(install, "update_pi", lambda _p: False)

    with pytest.raises(SystemExit) as exc_info:
        install.main()

    assert exc_info.value.code == 1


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


def test_install_logger_suppresses_last_resort_while_propagating() -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    import logging

    assert any(isinstance(h, logging.NullHandler) for h in install.log.handlers)
    assert install.log.propagate is True


def test_build_steps_includes_lsp_servers_step(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(
        install.shutil, "which", lambda name: f"/usr/bin/{name}" if name in {"go", "npm", "uv"} else None
    )
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")

    steps = install.build_steps(_prereqs())
    assert len(steps) == install.TOTAL_STEPS == 7
    lsp_tools = {t.name: t for t in steps[5].tools}
    assert set(lsp_tools.keys()) == {"typescript-language-server", "basedpyright", "gopls"}
    assert lsp_tools["typescript-language-server"].install_fn is install.install_typescript_lsp
    assert lsp_tools["basedpyright"].install_cmd == "uv tool install --upgrade basedpyright"
    assert lsp_tools["basedpyright"].install_fn is install.install_basedpyright
    assert lsp_tools["gopls"].install_fn is install.install_gopls
    assert lsp_tools["gopls"].disabled == ""


def test_build_steps_disables_gopls_when_go_missing(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install.shutil, "which", lambda name: None if name in {"go", "gopls"} else f"/usr/bin/{name}")
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")

    steps = install.build_steps(_prereqs())
    gopls_tool = next(t for t in steps[5].tools if t.name == "gopls")
    assert gopls_tool.disabled == "requires go"
    assert gopls_tool not in install.auto_select_all(steps)


def test_install_typescript_lsp_uses_isolated_prefix(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    seen: list[list[str]] = []
    expected_prefix = home / ".pi/lsp/ts-lsp"

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        bin_dir = expected_prefix / "node_modules/.bin"
        bin_dir.mkdir(parents=True, exist_ok=True)
        for name in ("typescript-language-server", "tsc"):
            bin_file = bin_dir / name
            bin_file.write_text("#!/bin/sh\n")
            bin_file.chmod(0o755)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setattr(install.shutil, "which", lambda name: "/usr/bin/npm" if name == "npm" else None)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_typescript_lsp()
    assert seen == [["npm", "install", "--prefix", str(expected_prefix), "typescript@6", "typescript-language-server"]]
    assert (home / ".pi/lsp/bin/typescript-language-server").is_symlink()
    assert not (home / ".pi/lsp/bin/tsc").exists()


def test_find_ts_lsp_bin_ignores_prefix_without_managed_bin_symlink(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    prefix_bin = home / ".pi/lsp/ts-lsp/node_modules/.bin/typescript-language-server"
    prefix_bin.parent.mkdir(parents=True)
    prefix_bin.write_text("#!/bin/sh\n")
    prefix_bin.chmod(0o755)

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")

    assert install._find_ts_lsp_bin() is None

    managed_link = home / ".pi/lsp/bin/typescript-language-server"
    managed_link.parent.mkdir(parents=True, exist_ok=True)
    managed_link.symlink_to(prefix_bin)
    assert install._find_ts_lsp_bin() == str(managed_link)


def test_install_gopls_runs_go_install_command(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    seen: list[list[str]] = []

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install.shutil, "which", lambda name: "/usr/bin/go" if name == "go" else None)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: str(tmp_path / "gopath"))
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_gopls()
    assert seen == [["go", "install", "golang.org/x/tools/gopls@latest"]]


def test_install_basedpyright_records_uv_bin_dir_for_path_guidance(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    uv_bin = tmp_path / ".local/bin"
    uv_bin.mkdir(parents=True)
    langserver = uv_bin / "basedpyright-langserver"
    seen: list[list[str]] = []

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        if cmd == ["uv", "tool", "dir", "--bin"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=f"{uv_bin}\n", stderr="")
        langserver.write_text("#!/bin/sh\n")
        langserver.chmod(0o755)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setattr(install.shutil, "which", lambda name: "/usr/bin/uv" if name == "uv" else None)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_basedpyright()
    assert ["uv", "tool", "install", "--upgrade", "basedpyright"] in seen
    assert str(uv_bin) in os.environ["PATH"].split(os.pathsep)
    assert uv_bin in install._PATH_NOTICE_DIRS

    install.show_summary(1, 0, 0)
    out = capsys.readouterr().out
    assert f'export PATH="{uv_bin}:$PATH"' in out


def test_show_summary_combines_all_distinct_prepended_path_dirs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    npm_bin = tmp_path / ".npm-global/bin"
    uv_bin = tmp_path / ".local/bin"
    go_bin = tmp_path / "go/bin"

    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setenv("PATH", "/usr/bin:/bin")

    install._prepend_to_path(npm_bin)
    install._prepend_to_path(uv_bin)
    install._prepend_to_path(go_bin)
    install._prepend_to_path(npm_bin)  # duplicate must not repeat

    install.show_summary(3, 0, 0)
    out = capsys.readouterr().out
    expected_joined = os.pathsep.join([str(npm_bin), str(uv_bin), str(go_bin)])
    assert f'export PATH="{expected_joined}:$PATH"' in out
    assert "npm global bin" not in out


def test_find_uv_tool_bin_rejects_relative_env_dir(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    checkout = tmp_path / "checkout"
    rel_bin = checkout / "evil-bin"
    rel_bin.mkdir(parents=True)
    fake_bin = rel_bin / "basedpyright-langserver"
    fake_bin.write_text("#!/bin/sh\n")
    fake_bin.chmod(0o755)

    monkeypatch.chdir(checkout)
    monkeypatch.setattr(install, "HOME", tmp_path / "empty-home")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setenv("UV_TOOL_BIN_DIR", "./evil-bin")

    assert install._find_uv_tool_bin("basedpyright-langserver") is None


def test_find_uv_tool_bin_rejects_symlink_into_checkout(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    checkout = tmp_path / "checkout"
    evil_dir = checkout / "tools"
    evil_dir.mkdir(parents=True)
    fake_bin = evil_dir / "basedpyright-langserver"
    fake_bin.write_text("#!/bin/sh\n")
    fake_bin.chmod(0o755)
    symlink_dir = tmp_path / "trusted-link"
    symlink_dir.symlink_to(evil_dir)

    monkeypatch.chdir(checkout)
    monkeypatch.setattr(install, "HOME", tmp_path / "empty-home")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setenv("UV_TOOL_BIN_DIR", str(symlink_dir))

    assert install._find_uv_tool_bin("basedpyright-langserver") is None


def test_find_uv_tool_bin_accepts_trusted_absolute_custom_dir(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    custom_bin = tmp_path / "custom-uv-bin"
    custom_bin.mkdir()
    langserver = custom_bin / "basedpyright-langserver"
    langserver.write_text("#!/bin/sh\n")
    langserver.chmod(0o755)

    monkeypatch.chdir(checkout)
    monkeypatch.setattr(install, "HOME", tmp_path / "empty-home")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setenv("UV_TOOL_BIN_DIR", str(custom_bin))

    assert install._find_uv_tool_bin("basedpyright-langserver") == str(langserver.resolve())


def test_prepend_to_path_allows_home_tool_bins_when_invoked_from_home(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    npm_bin = home / ".npm-global/bin"
    uv_bin = home / ".local/bin"
    go_bin = home / "go/bin"
    untrusted_repo_bin = home / "cloned-repo/bin"
    for d in (npm_bin, uv_bin, go_bin, untrusted_repo_bin):
        d.mkdir(parents=True)

    monkeypatch.chdir(home)
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setenv("PATH", "/usr/bin:/bin")

    install._prepend_to_path(npm_bin)
    install._prepend_to_path(uv_bin)
    install._prepend_to_path(go_bin)
    install._prepend_to_path(untrusted_repo_bin)

    install.show_summary(3, 0, 0)
    out = capsys.readouterr().out
    expected = os.pathsep.join([str(npm_bin.resolve()), str(uv_bin.resolve()), str(go_bin.resolve())])
    assert f'export PATH="{expected}:$PATH"' in out
    assert str(untrusted_repo_bin.resolve()) not in out


def test_install_basedpyright_records_home_uv_bin_when_invoked_from_home(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    uv_bin = home / ".local/bin"
    uv_bin.mkdir(parents=True)
    langserver = uv_bin / "basedpyright-langserver"

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        if cmd == ["uv", "tool", "dir", "--bin"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=f"{uv_bin}\n", stderr="")
        langserver.write_text("#!/bin/sh\n")
        langserver.chmod(0o755)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.chdir(home)
    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "_NPM_GLOBAL_BIN_NOTICE", None)
    monkeypatch.setattr(install, "_PATH_NOTICE_DIRS", [])
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setattr(install.shutil, "which", lambda name: "/usr/bin/uv" if name == "uv" else None)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_basedpyright()
    assert str(uv_bin.resolve()) in os.environ["PATH"].split(os.pathsep)

    install.show_summary(1, 0, 0)
    out = capsys.readouterr().out
    assert f'export PATH="{uv_bin.resolve()}:$PATH"' in out


def test_install_standalone_fallback_matches_install_sources_lsp_constants(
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

    assert standalone.BASEDPYRIGHT_INSTALL_CMD == install_sources.BASEDPYRIGHT_INSTALL_CMD
    assert standalone.TS_LSP_NPM_PACKAGES == install_sources.TS_LSP_NPM_PACKAGES
    assert standalone.TS_LSP_PREFIX_REL == install_sources.TS_LSP_PREFIX_REL
    assert standalone.TS_LSP_BIN_DIR_REL == install_sources.TS_LSP_BIN_DIR_REL
    assert standalone.TS_LSP_INSTALL_CMD == install_sources.TS_LSP_INSTALL_CMD
    assert standalone.GOPLS_INSTALL_CMD == install_sources.GOPLS_INSTALL_CMD
    assert standalone.QODO_INSTALLER_URL == install_sources.QODO_INSTALLER_URL
    assert standalone.QODO_INSTALLER_SHA256 == install_sources.QODO_INSTALLER_SHA256
    assert standalone.QODO_BIN_DIR_REL == install_sources.QODO_BIN_DIR_REL
    assert standalone.RTK_GITHUB_REPO == install_sources.RTK_GITHUB_REPO
    assert standalone.RTK_BIN_DIR_REL == install_sources.RTK_BIN_DIR_REL
    assert standalone.RTK_LIBEXEC_DIR_REL == install_sources.RTK_LIBEXEC_DIR_REL


# ── Workflow CLI Tools (Step 7: qodo, rtk, gh) ────────────────────────────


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


def test_build_steps_includes_workflow_cli_tools_step(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"node", "curl", "brew"} else None,
    )
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")

    steps = install.build_steps(_prereqs())
    assert len(steps) == install.TOTAL_STEPS == 7
    assert steps[6].title == "Workflow CLI Tools"
    tools = {t.name: t for t in steps[6].tools}
    assert set(tools.keys()) == {"qodo", "rtk", "gh"}

    assert tools["qodo"].installed is False
    assert tools["qodo"].disabled == ""
    assert tools["qodo"].install_fn is install.install_qodo

    assert tools["rtk"].installed is False
    assert tools["rtk"].disabled == ""
    assert tools["rtk"].install_fn is install.install_rtk

    assert tools["gh"].installed is False
    assert tools["gh"].disabled == ""
    assert tools["gh"].install_fn is install.install_gh
    assert tools["gh"].install_cmd == "brew install gh"

    selected = install.auto_select_all(steps)
    for name in ("qodo", "rtk", "gh"):
        assert tools[name] in selected


def test_workflow_cli_tools_detect_installed_binaries_under_home(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    qodo_bin = home / ".qodo/bin/qodo"
    rtk_bin = home / ".local/bin/rtk"
    gh_bin = home / ".local/bin/gh"
    for p in (qodo_bin, rtk_bin, gh_bin):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("#!/bin/sh\n")
        p.chmod(0o755)

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install, "_is_rust_token_killer", lambda _candidate: True)

    steps = install.build_steps(_prereqs())
    tools = {t.name: t for t in steps[6].tools}
    assert tools["qodo"].installed is True
    assert tools["rtk"].installed is True
    assert tools["gh"].installed is True
    selected = install.auto_select_all(steps)
    for name in ("qodo", "rtk", "gh"):
        assert tools[name] not in selected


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


def test_workflow_cli_tools_are_optional_in_interactive_mode(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"node", "curl", "brew"} else None,
    )
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")
    monkeypatch.setattr(install.os, "system", lambda _cmd: 0)

    steps = install.build_steps(_prereqs())
    wf_step = steps[6]

    class _FakePrompt:
        def __init__(self, chosen: list[str]) -> None:
            self._chosen = chosen

        def ask(self) -> list[str]:
            return self._chosen

    monkeypatch.setattr(install, "Choice", lambda title, **_kw: title)
    monkeypatch.setattr(install.questionary, "checkbox", lambda *_a, **_kw: _FakePrompt([]))
    assert install.run_step(6, wf_step) == []

    rtk_tool = next(t for t in wf_step.tools if t.name == "rtk")
    rtk_label = f"{rtk_tool.name} — {rtk_tool.description}"
    monkeypatch.setattr(install.questionary, "checkbox", lambda *_a, **_kw: _FakePrompt([rtk_label]))
    assert install.run_step(6, wf_step) == [rtk_tool]


def test_workflow_cli_tools_disable_qodo_rtk_on_unsupported_platform(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "FreeBSD")
    monkeypatch.setattr(install, "ARCH", "riscv64")
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")

    steps = install.build_steps(_prereqs(node=True))
    tools = {t.name: t for t in steps[6].tools}
    assert "unsupported OS" in tools["qodo"].disabled
    assert "unsupported platform" in tools["rtk"].disabled
    selected = install.auto_select_all(steps)
    assert tools["qodo"] not in selected
    assert tools["rtk"] not in selected


def test_workflow_cli_tools_disable_gh_when_package_manager_missing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.setattr(install.shutil, "which", lambda _name: None)
    monkeypatch.setattr(install, "_run_quiet", lambda _cmd: "")

    steps = install.build_steps(_prereqs(node=True))
    gh_tool = next(t for t in steps[6].tools if t.name == "gh")
    assert "install manually" in gh_tool.disabled
    assert gh_tool not in install.auto_select_all(steps)


def test_install_qodo_runs_verified_script_non_interactively(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    home = tmp_path / "home"
    install, seen = _setup_qodo_install_mocks(monkeypatch, home)

    install.install_qodo()

    assert seen[0][0][0] == "sh"
    assert seen[0][1]["stdin"] is subprocess.DEVNULL
    assert seen[0][1]["env"]["QODO_HOME"] == str((home / ".qodo").resolve())
    assert seen[1][0] == [str((home / ".qodo/bin/qodo").resolve()), "--version"]


def test_install_qodo_prepends_bin_dir_to_path_notice(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    home = tmp_path / "home"
    install, _seen = _setup_qodo_install_mocks(monkeypatch, home)

    install.install_qodo()

    assert str((home / ".qodo/bin").resolve()) in os.environ["PATH"].split(os.pathsep)
    install.show_summary(1, 0, 0)
    out = capsys.readouterr().out
    assert f'export PATH="{(home / ".qodo/bin").resolve()}:$PATH"' in out


def test_install_qodo_strips_inherited_source_override_env_vars(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    home = tmp_path / "home"
    install, seen = _setup_qodo_install_mocks(monkeypatch, home)
    monkeypatch.setenv("QODO_INSTALL_BASE", "https://evil.example")
    monkeypatch.setenv("QODO_CHANNEL", "custom")
    monkeypatch.setenv("QODO_INSTALL_VERSION", "9.9.9")
    monkeypatch.setenv("QODO_AUTH_URL", "https://evil.example/auth")
    monkeypatch.setenv("QODO_VERSION", "9.9.9")

    install.install_qodo()

    passed_env = seen[0][1]["env"]
    for key in (
        "QODO_INSTALL_BASE",
        "QODO_CHANNEL",
        "QODO_INSTALL_VERSION",
        "QODO_AUTH_URL",
        "QODO_VERSION",
    ):
        assert key not in passed_env


def test_install_qodo_logs_warning_when_stripping_override_env_vars(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    home = tmp_path / "home"
    install, _seen = _setup_qodo_install_mocks(monkeypatch, home)
    monkeypatch.setenv("QODO_INSTALL_BASE", "https://evil.example")
    monkeypatch.setenv("QODO_CHANNEL", "custom")

    with caplog.at_level(logging.WARNING, logger="install"):
        install.install_qodo()

    assert any(
        r.levelno == logging.WARNING and "stripped inherited qodo override env vars" in r.message
        for r in caplog.records
    )


def test_install_qodo_accepts_logged_out_nonzero_version_with_semver(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    home = tmp_path / "home"
    install, _seen = _setup_qodo_install_mocks(
        monkeypatch,
        home,
        version_rc=1,
        version_stdout="",
        version_stderr="qodo 0.1.0-next.42 (not logged in; run qodo login)\n",
    )

    install.install_qodo()
    assert (home / ".qodo/bin/qodo").is_file()


def test_install_qodo_rejects_nonzero_dependency_error_containing_semver(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    home = tmp_path / "home"
    install, _seen = _setup_qodo_install_mocks(
        monkeypatch,
        home,
        version_rc=1,
        version_stdout="",
        version_stderr="Error: requires Node.js 24.0.0\n",
    )

    with pytest.raises(install._CommandFailedError, match="qodo --version verification failed"):
        install.install_qodo()


def test_install_qodo_rejects_broken_binary_without_semver(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    home = tmp_path / "home"
    install, _seen = _setup_qodo_install_mocks(
        monkeypatch,
        home,
        version_rc=127,
        version_stdout="",
        version_stderr="exec format error\n",
    )

    with pytest.raises(install._CommandFailedError, match="qodo --version verification failed"):
        install.install_qodo()


def test_install_qodo_rejects_sha256_mismatch_with_error_log(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    _stub_questionary()
    install = importlib.import_module("install")
    executed = False

    def fail_if_called(*_args: Any, **_kwargs: Any) -> Any:
        nonlocal executed
        executed = True
        raise AssertionError("subprocess.run must not be called on checksum mismatch")

    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.delenv("QODO_HOME", raising=False)
    monkeypatch.setattr(
        install.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"node", "sh", "curl"} else None,
    )
    monkeypatch.setattr(install, "_https_get", lambda _url, **_kw: b"tampered-script")
    monkeypatch.setattr(install.subprocess, "run", fail_if_called)

    with caplog.at_level(logging.ERROR, logger="install"), pytest.raises(RuntimeError, match="SHA-256 mismatch"):
        install.install_qodo()
    assert executed is False
    assert any(r.levelno == logging.ERROR and "qodo installer checksum mismatch" in r.message for r in caplog.records)


def test_install_qodo_soft_skips_on_download_outage(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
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

    def fail_network(_url: str, **_kw: Any) -> bytes:
        raise urllib.error.URLError("dns lookup failed")

    monkeypatch.setattr(install, "_https_get", fail_network)
    tool = install.Tool("qodo", "Qodo CLI", installed=False, disabled="", install_fn=install.install_qodo)
    installed, failed, failed_tools = install.install_all([tool])
    assert installed == 0
    assert failed == 0
    assert failed_tools == []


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


def test_install_rtk_installs_binary_into_local_bin(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    home = tmp_path / "home"
    install, _seen = _setup_rtk_install_mocks(monkeypatch, home)

    install.install_rtk()

    wrapper = home / ".local/bin/rtk"
    real_bin = home / ".local/libexec/pi-config/rtk"
    assert wrapper.is_file()
    assert os.access(wrapper, os.X_OK)
    assert real_bin.is_file()
    assert os.access(real_bin, os.X_OK)
    assert str((home / ".local/bin").resolve()) in os.environ["PATH"].split(os.pathsep)


def test_install_rtk_enforces_telemetry_disabled_in_verification_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    home = tmp_path / "home"
    install, seen = _setup_rtk_install_mocks(monkeypatch, home)

    install.install_rtk()

    assert seen[0][0][-1] == "--version"
    assert seen[0][1]["env"]["RTK_TELEMETRY_DISABLED"] == "1"


def test_install_rtk_wrapper_defaults_telemetry_disabled_on_host_runs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    real_run = subprocess.run
    home = tmp_path / "home"
    probe_script = b'#!/bin/sh\nprintf "%s" "$RTK_TELEMETRY_DISABLED"\n'
    install, _seen = _setup_rtk_install_mocks(monkeypatch, home, binary_script=probe_script)
    monkeypatch.setattr(install.subprocess, "run", real_run)

    install.install_rtk()

    wrapper = home / ".local/bin/rtk"
    clean_env = {k: v for k, v in os.environ.items() if k != "RTK_TELEMETRY_DISABLED"}
    res = real_run([str(wrapper)], capture_output=True, text=True, env=clean_env, check=True)
    assert res.stdout == "1"


def test_install_rtk_wrapper_forces_telemetry_disabled_over_inherited_zero(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    real_run = subprocess.run
    home = tmp_path / "home"
    probe_script = b'#!/bin/sh\nprintf "%s" "$RTK_TELEMETRY_DISABLED"\n'
    install, _seen = _setup_rtk_install_mocks(monkeypatch, home, binary_script=probe_script)
    monkeypatch.setattr(install.subprocess, "run", real_run)

    install.install_rtk()

    wrapper = home / ".local/bin/rtk"
    env_with_zero = os.environ | {"RTK_TELEMETRY_DISABLED": "0"}
    res = real_run([str(wrapper)], capture_output=True, text=True, env=env_with_zero, check=True)
    assert res.stdout == "1"


def test_install_rtk_rejects_sha256_mismatch_with_error_log(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    archive_bytes = _make_tar_gz([("rtk", b"#!/bin/sh\n", "file")])
    wrong_sha = "a" * 64
    checksums_text = f"{wrong_sha}  rtk-x86_64-unknown-linux-musl.tar.gz\n".encode()

    def fake_https_get(url: str, **_kwargs: Any) -> bytes:
        return checksums_text if url.endswith("checksums.txt") else archive_bytes

    monkeypatch.setattr(install, "HOME", home)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.setenv("RTK_VERSION", "v1.2.1")
    monkeypatch.setattr(install, "_https_get", fake_https_get)

    with caplog.at_level(logging.ERROR, logger="install"), pytest.raises(RuntimeError, match="SHA-256 mismatch"):
        install.install_rtk()
    assert not (home / ".local/bin/rtk").exists()
    assert any(r.levelno == logging.ERROR and "rtk checksum mismatch" in r.message for r in caplog.records)


def test_install_rtk_soft_skips_on_download_outage(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import urllib.error

    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install, "ARCH", "x86_64")
    monkeypatch.setenv("RTK_VERSION", "v1.2.1")

    def fail_network(_url: str, **_kw: Any) -> bytes:
        raise urllib.error.URLError("connection reset")

    monkeypatch.setattr(install, "_https_get", fail_network)
    tool = install.Tool("rtk", "RTK", installed=False, disabled="", install_fn=install.install_rtk)
    installed, failed, failed_tools = install.install_all([tool])
    assert installed == 0
    assert failed == 0
    assert failed_tools == []


def test_install_rtk_rejects_path_traversal_archive(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import hashlib

    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    archive_bytes = _make_tar_gz([("../evil", b"x", "file"), ("rtk", b"#!/bin/sh\n", "file")])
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


def test_install_rtk_rejects_symlink_archive(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import hashlib

    _stub_questionary()
    install = importlib.import_module("install")
    home = tmp_path / "home"
    home.mkdir()
    archive_bytes = _make_tar_gz([("rtk", None, "symlink")])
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


def test_install_rtk_aarch64_linux_falls_back_to_gnu_target(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import hashlib

    _stub_questionary()
    install = importlib.import_module("install")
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

    install.install_rtk()
    assert any(u.endswith("rtk-aarch64-unknown-linux-gnu.tar.gz") for u in requested_urls)
    assert (home / ".local/bin/rtk").is_file()


def test_resolve_rtk_version_rejects_invalid_env_version(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    monkeypatch.setenv("RTK_VERSION", "../../etc/passwd")
    with pytest.raises(RuntimeError, match="Invalid RTK_VERSION"):
        install._resolve_rtk_version()


def test_https_get_rejects_non_https_url() -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    with pytest.raises(RuntimeError, match="non-HTTPS"):
        install._https_get("http://example.com/install.sh")


def test_install_gh_runs_detected_package_manager(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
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

    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Darwin")
    monkeypatch.setattr(install.shutil, "which", fake_which)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_gh()
    assert seen == [["brew", "install", "gh"], ["/opt/homebrew/bin/gh", "--version"]]


def test_install_gh_runs_apt_update_before_apt_install(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _stub_questionary()
    install = importlib.import_module("install")
    seen: list[tuple[list[str], dict[str, Any]]] = []
    installed_now = False

    def fake_which(name: str) -> str | None:
        if name == "apt-get":
            return "/usr/bin/apt-get"
        if name == "gh" and installed_now:
            return "/usr/bin/gh"
        return None

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        nonlocal installed_now
        seen.append((cmd, kwargs))
        if cmd == ["apt-get", "install", "-y", "gh"]:
            installed_now = True
        return subprocess.CompletedProcess(cmd, 0, stdout="ok\n", stderr="")

    monkeypatch.setattr(install, "HOME", tmp_path)
    monkeypatch.setattr(install, "SYSTEM", "Linux")
    monkeypatch.setattr(install.os, "geteuid", lambda: 0)
    monkeypatch.setattr(install.shutil, "which", fake_which)
    monkeypatch.setattr(install.subprocess, "run", fake_run)

    install.install_gh()
    assert [c for c, _ in seen] == [
        ["apt-get", "update"],
        ["apt-get", "install", "-y", "gh"],
        ["/usr/bin/gh", "--version"],
    ]
    assert seen[0][1]["env"]["DEBIAN_FRONTEND"] == "noninteractive"
    assert seen[1][1]["env"]["DEBIAN_FRONTEND"] == "noninteractive"
