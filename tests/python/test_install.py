"""Regression tests for installer Vertex sources and settings detection."""

from __future__ import annotations

import importlib
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Sequence
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))

from install_sources import (  # noqa: E402
    NPM_PACK_REQUIRED_PATHS,
    PI_CONFIG_GIT,
    PI_CONFIG_NPM,
    PI_VERTEX_GIT,
    PI_VERTEX_NPM,
    PI_WEB_ACCESS_NPM,
    create_logger,
    is_pi_pkg_installed,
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


# ── Issue #2040: settings.json packages parsing & post-install verification ──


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


def _strip_ansi(text: str) -> str:
    return re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)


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
