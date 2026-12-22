#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["questionary"]
# ///
"""
pi-config Installer
====================
Interactive CLI installer for pi-config and related tooling.

Usage:
    uv run scripts/install.py
    uvx scripts/install.py

Options:
    --all     Install everything non-interactively (no prompts)
    --help    Show help message
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import hmac
import io
import json
import logging
import os
import platform
import re
import select
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

try:
    from install_sources import (
        PI_CONFIG_NPM,
        PI_INSTALLER_URL,
        PI_VERTEX_NPM,
        PI_WEB_ACCESS_NPM,
        QODO_BIN_DIR_REL,
        QODO_INSTALLER_SHA256,
        QODO_INSTALLER_URL,
        REX_BIN_DIR_REL,
        REX_DOCS_URL,
        REX_INSTALLER_URL,
        RTK_BIN_DIR_REL,
        RTK_GITHUB_REPO,
        RTK_LIBEXEC_DIR_REL,
        UV_INSTALLER_URL,
        create_logger,
        extract_package_sources,
        is_pi_pkg_installed,
        is_quoted_package_source,
        parse_settings_json,
        pi_config_pi_cmd,
        should_migrate_pi_config_to_npm,
        should_migrate_vertex_to_npm,
        vertex_pi_cmd,
    )
except ModuleNotFoundError:
    _PI_CONFIG_GIT = "git:github.com/myk-org/pi-config"
    _PI_VERTEX_GIT = "git:github.com/myk-org/pi-config/packages/pi-vertex-claude"
    PI_VERTEX_NPM = "npm:@myk-org/pi-vertex-claude"
    PI_CONFIG_NPM = "npm:pi-orchestrator-config"
    PI_WEB_ACCESS_NPM = "npm:pi-web-access"
    UV_INSTALLER_URL = "https://astral.sh/uv/install.sh"
    PI_INSTALLER_URL = "https://pi.dev/install.sh"
    QODO_INSTALLER_URL = (
        "https://get.qodo.ai/installers/bd546a0fc51ac4bb32486c9f766870ba0dedef27bf0472bb1e15ffdede52acf8/install.sh"
    )
    QODO_INSTALLER_SHA256 = (
        "bd546a0fc51ac4bb32486c9f766870ba0dedef27bf0472bb1e15ffdede52acf8"  # pragma: allowlist secret
    )
    QODO_BIN_DIR_REL = ".qodo/bin"
    RTK_GITHUB_REPO = "rtk-ai/rtk"
    RTK_BIN_DIR_REL = ".local/bin"
    RTK_LIBEXEC_DIR_REL = ".local/libexec/pi-config"
    REX_INSTALLER_URL = "https://pkgs.superlogical.com/rex/install.sh"
    REX_DOCS_URL = "https://www.superlogical.com/rex/docs/installation"
    REX_BIN_DIR_REL = ".local/bin"

    _JSONC_COMMENT_RE = re.compile(r'"(?:\\.|[^"\\])*"|//[^\r\n]*|/\*[\s\S]*?\*/')
    _JSONC_TRAILING_COMMA_RE = re.compile(r'"(?:\\.|[^"\\])*"|,(?=\s*[}\]])')

    def create_logger(name: str = "install") -> logging.Logger:
        return logging.getLogger(name)

    def _keep_string_literal(match: re.Match[str]) -> str:
        token = match.group(0)
        return token if token.startswith('"') else ""

    def parse_settings_json(settings_text: str) -> dict[str, Any] | None:
        cleaned = settings_text.lstrip("\ufeff")
        if not cleaned.strip():
            return None
        cleaned = _JSONC_COMMENT_RE.sub(_keep_string_literal, cleaned)
        cleaned = _JSONC_TRAILING_COMMA_RE.sub(_keep_string_literal, cleaned)
        try:
            data = json.loads(cleaned)
        except (json.JSONDecodeError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def extract_package_sources(settings_text: str) -> list[str]:
        data = parse_settings_json(settings_text)
        if data is None:
            return []
        packages = data.get("packages")
        if not isinstance(packages, list):
            return []
        sources: list[str] = []
        for item in packages:
            if isinstance(item, str) and item:
                sources.append(item)
            elif isinstance(item, dict):
                source = item.get("source")
                if isinstance(source, str) and source:
                    sources.append(source)
        return sources

    def _strip_source_ref(spec: str) -> str:
        if spec.startswith("npm:"):
            body = spec[4:]
            if body.startswith("@"):
                slash = body.find("/")
                if slash != -1:
                    at = body.find("@", slash + 1)
                    if at != -1:
                        return f"npm:{body[:at]}"
                return spec
            at = body.find("@")
            return f"npm:{body[:at]}" if at != -1 else spec
        if spec.startswith("git:") or "://" in spec:
            slash = spec.rfind("/")
            if slash != -1:
                at = spec.find("@", slash + 1)
                if at != -1:
                    spec = spec[:at]
            if spec.endswith(".git"):
                spec = spec[:-4]
            return spec
        return spec

    def _package_source_matches(source: str, name: str) -> bool:
        if not source or not name:
            return False
        base = _strip_source_ref(source)
        if source == name or base == name:
            return True
        if ":" not in name:
            if base.startswith("npm:"):
                return base == f"npm:{name}"
            return base.endswith(f"/{name}")
        return False

    def is_pi_pkg_installed(settings_text: str, name: str) -> bool:
        found = bool(name) and any(_package_source_matches(src, name) for src in extract_package_sources(settings_text))
        log.debug("pi package marker=%s found=%s", name, found)
        return found

    def is_quoted_package_source(settings_text: str, source: str) -> bool:
        found = bool(source) and any(src == source for src in extract_package_sources(settings_text))
        log.debug("quoted package source=%s found=%s", source, found)
        return found

    def should_migrate_vertex_to_npm(settings_text: str) -> bool:
        return is_pi_pkg_installed(settings_text, _PI_VERTEX_GIT)

    def vertex_pi_cmd(installed: bool, settings_text: str = "") -> str:
        if should_migrate_vertex_to_npm(settings_text):
            parts = [f"pi uninstall {_PI_VERTEX_GIT}"]
            if not is_pi_pkg_installed(settings_text, PI_VERTEX_NPM):
                parts.append(f"pi install {PI_VERTEX_NPM}")
            return " && ".join(parts)
        return f"pi {'update' if installed else 'install'} {PI_VERTEX_NPM}"

    def should_migrate_pi_config_to_npm(settings_text: str) -> bool:
        return is_quoted_package_source(settings_text, _PI_CONFIG_GIT)

    def pi_config_pi_cmd(installed: bool, settings_text: str = "") -> str:
        if should_migrate_pi_config_to_npm(settings_text):
            parts = [f"pi uninstall {_PI_CONFIG_GIT}"]
            if not is_pi_pkg_installed(settings_text, PI_CONFIG_NPM):
                parts.append(f"pi install {PI_CONFIG_NPM}")
            return " && ".join(parts)
        return f"pi {'update' if installed else 'install'} {PI_CONFIG_NPM}"


log = create_logger("install")
if not log.handlers:
    # Prevent Python's logging.lastResort from printing raw warnings onto active spinner lines.
    log.addHandler(logging.NullHandler())

# ── Constants ──────────────────────────────────────────────────────────────

SYSTEM = platform.system()
ARCH = platform.machine()
ARCH_DL = {"x86_64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(ARCH, ARCH)
OS_LOWER = SYSTEM.lower()
HOME = Path.home()
TOTAL_STEPS = 6


GREEN = "\033[32m"
RED = "\033[31m"
DIM = "\033[90m"
BOLD = "\033[1m"
CYAN = "\033[36m"
RESET = "\033[0m"

ALL_MODE = False
_NPM_GLOBAL_BIN_NOTICE: Path | None = None
_PATH_NOTICE_DIRS: list[Path] = []
_RTK_VERSION_RE = re.compile(r"^v?[0-9]+\.[0-9]+\.[0-9]+(?:[.-][0-9A-Za-z.-]+)?$")
_SHA256_HEX_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_SEMVER_RE = re.compile(r"\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b")
_QODO_STRIPPED_ENV_VARS = frozenset({
    "QODO_INSTALL_BASE",
    "QODO_CHANNEL",
    "QODO_INSTALL_VERSION",
    "QODO_AUTH_URL",
    "QODO_VERSION",
})
_PREREQ_HINTS = {
    "node": "Install: https://nodejs.org or nvm install 22",
    "git": "Install: dnf install git / apt install git / brew install git",
    "pi": "Install: curl -fsSL https://pi.dev/install.sh | sh",
    "uv": "Install: curl -LsSf https://astral.sh/uv/install.sh | sh",
}
_POSIX_WHICH_SHIM = r"""#!/bin/sh
set -f
all=0
silent=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --) shift; break ;;
        -a) all=1; shift ;;
        -s) silent=1; shift ;;
        -as|-sa) all=1; silent=1; shift ;;
        -?*) shift ;;
        *) break ;;
    esac
done
[ "$#" -gt 0 ] || exit 1
status=0
for name in "$@"; do
    found=0
    case "$name" in
        "") ;;
        */*)
            if [ -f "$name" ] && [ -x "$name" ]; then
                [ "$silent" -eq 1 ] || printf '%s\n' "$name"
                found=1
            fi
            ;;
        *)
            old_ifs=$IFS
            IFS=:
            for dir in $PATH; do
                [ -n "$dir" ] || dir=.
                cand="${dir%/}/$name"
                if [ -f "$cand" ] && [ -x "$cand" ]; then
                    [ "$silent" -eq 1 ] || printf '%s\n' "$cand"
                    found=1
                    [ "$all" -eq 1 ] || break
                fi
            done
            IFS=$old_ifs
            ;;
    esac
    [ "$found" -eq 1 ] || status=1
done
exit "$status"
"""


class _CommandFailedError(RuntimeError):
    """Raised by install_fn helpers when a subprocess fails with captured output."""

    def __init__(self, message: str, output: str = "") -> None:
        super().__init__(message)
        self.output = output


class _OptionalToolUnavailableError(RuntimeError):
    """Raised when an optional workflow CLI download or package source is transiently unavailable."""


# ── Data Models ────────────────────────────────────────────────────────────


@dataclass
class Tool:
    name: str
    description: str
    installed: bool
    disabled: str  # "" if enabled, "requires X" if disabled
    install_cmd: str = ""
    install_fn: Any = None  # optional callable, used instead of install_cmd
    installed_label: str = "installed"
    verify_pi_package: str = ""


@dataclass
class Step:
    icon: str
    title: str
    description: str
    tools: list[Tool] = field(default_factory=list)


# ── Helpers ────────────────────────────────────────────────────────────────


def _load_questionary() -> Any:
    """Import questionary lazily for interactive TUI prompts."""
    try:
        import questionary
    except ModuleNotFoundError:
        log.error("questionary package is missing; required for interactive mode")
        print()
        print(f"  {RED}{BOLD}Interactive mode requires the 'questionary' package.{RESET}")
        print("  Run via uv (installs dependencies automatically):")
        print("    uv run scripts/install.py")
        print("  Or run non-interactively without questionary:")
        print("    python3 scripts/install.py --all")
        sys.exit(1)
    return questionary


def _run_quiet(cmd: list[str]) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception:
        return ""


def _gitignore_path() -> str:
    path = ""
    if shutil.which("git"):
        path = _run_quiet(["git", "config", "--global", "core.excludesfile"])
    if not path:
        path = str(HOME / ".config/git/ignore")
    return path.replace("~", str(HOME))


def _meaningful_error_lines(text: str, limit: int = 5) -> list[str]:
    """Return up to the last ``limit`` non-empty error lines, skipping npm log-path boilerplate."""
    lines: list[str] = []
    skip_next_log_path = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if "A complete log of this run can be found in:" in line:
            skip_next_log_path = line.endswith(":")
            continue
        if skip_next_log_path:
            skip_next_log_path = False
            if "_logs" in line or line.endswith(".log"):
                continue
        lines.append(line)
    return lines[-limit:]


def _validate_npm_prefix(raw: str) -> tuple[Path, bool]:
    """Validate an npm global prefix path; return ``(resolved_path, is_writable)``."""
    prefix = Path(raw)
    if not raw or not prefix.is_absolute():
        log.warning("trail unsafe npm global prefix rejected value=%r", raw)
        raise RuntimeError("npm prefix -g must return a safe absolute path")
    resolved = prefix.resolve()
    cwd = Path.cwd().resolve()
    writable_parent = resolved
    while not writable_parent.exists():
        writable_parent = writable_parent.parent
    if (
        resolved == Path(resolved.anchor)
        or resolved == cwd
        or (resolved.exists() and not resolved.is_dir())
        or not writable_parent.is_dir()
    ):
        log.warning("trail unsafe npm global prefix rejected value=%r", raw)
        raise RuntimeError("npm prefix -g must return a safe absolute path")
    return resolved, os.access(writable_parent, os.W_OK)


def _pi_standalone_node_bin_dir() -> Path:
    """Return pi's standalone Node bin directory (honoring XDG_DATA_HOME when set)."""
    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    base = Path(xdg_data) if xdg_data else HOME / ".local/share"
    return base / "pi-node/current/bin"


def _trusted_home_tool_bin_dirs() -> tuple[Path, ...]:
    """Standard user-owned tool bin directories that remain valid even when cwd is $HOME."""
    home = HOME.resolve()
    dirs: list[Path] = [
        (home / ".local/bin").resolve(),
        (home / ".npm-global/bin").resolve(),
        (home / QODO_BIN_DIR_REL).resolve(),
        (home / "go/bin").resolve(),
        (home / ".pi/agent/bin").resolve(),
        (home / ".local/share/pi-node/current/bin").resolve(),
    ]
    for env_var, suffix in (
        ("PI_CODING_AGENT_DIR", "bin"),
        ("XDG_DATA_HOME", "pi-node/current/bin"),
    ):
        raw = os.environ.get(env_var, "").strip()
        if raw:
            candidate = Path(raw)
            if candidate.is_absolute():
                dirs.append((candidate / suffix).resolve())
    return tuple(dirs)


def _probe_node() -> bool:
    """Return True when Node.js >= 22 is available on PATH or in pi's standalone Node dir."""
    node_cmd: str | None = "node" if shutil.which("node") else None
    if node_cmd is None:
        safe_dir = _validate_safe_tool_bin_dir(_pi_standalone_node_bin_dir())
        if safe_dir is not None:
            candidate = safe_dir / "node"
            if candidate.is_file() and os.access(candidate, os.X_OK):
                _prepend_to_path(safe_dir)
                node_cmd = str(candidate)
    if node_cmd is None:
        return False
    ver = _run_quiet([node_cmd, "--version"]).lstrip("v")
    try:
        return int(ver.split(".")[0]) >= 22
    except ValueError:
        return False


def _validate_safe_tool_bin_dir(raw: str | Path) -> Path | None:
    """Return resolved absolute bin dir if safe (not relative, not root, not an untrusted checkout dir)."""
    if isinstance(raw, str):
        raw = raw.strip()
        if not raw:
            return None
        candidate = Path(raw)
    else:
        candidate = raw
    if not candidate.is_absolute():
        log.warning("unsafe relative tool bin dir rejected value=%r", str(candidate))
        return None
    try:
        resolved = candidate.resolve()
        cwd = Path.cwd().resolve()
    except OSError:
        return None
    if resolved == Path(resolved.anchor):
        log.warning("unsafe root tool bin dir rejected path=%s", resolved)
        return None
    if resolved.exists() and not resolved.is_dir():
        return None
    if resolved in _trusted_home_tool_bin_dirs() and resolved != cwd:
        return resolved
    if resolved == cwd or cwd in resolved.parents:
        log.warning("unsafe checkout tool bin dir rejected path=%s", resolved)
        return None
    return resolved


def _prepend_to_path(bin_dir: Path) -> None:
    global _NPM_GLOBAL_BIN_NOTICE
    safe_dir = _validate_safe_tool_bin_dir(bin_dir)
    if safe_dir is None:
        return
    bin_str = str(safe_dir)
    current = os.environ.get("PATH", "")
    parts = current.split(os.pathsep) if current else []
    if bin_str not in parts:
        os.environ["PATH"] = f"{bin_str}{os.pathsep}{current}" if current else bin_str
        _NPM_GLOBAL_BIN_NOTICE = safe_dir
        if safe_dir not in _PATH_NOTICE_DIRS:
            _PATH_NOTICE_DIRS.append(safe_dir)


def _ensure_writable_npm_prefix() -> Path:
    """Return a safe, user-writable global npm prefix, switching to ``~/.npm-global`` if root-owned."""
    result = subprocess.run(["npm", "prefix", "-g"], capture_output=True, text=True, timeout=5, check=True)
    resolved, writable = _validate_npm_prefix(result.stdout.strip())
    if writable:
        return resolved
    fallback = HOME / ".npm-global"
    (fallback / "bin").mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["npm", "config", "set", "prefix", str(fallback)],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    fallback_resolved, fallback_writable = _validate_npm_prefix(str(fallback))
    if not fallback_writable:
        raise RuntimeError("npm prefix -g must return a safe absolute path")
    _prepend_to_path(fallback_resolved / "bin")
    log.info("configured user-writable npm prefix=%s", fallback_resolved)
    return fallback_resolved


@contextmanager
def _publication_lock(lock_path: Path) -> Generator[None]:
    lock_id = hashlib.sha256(os.fsencode(lock_path)).hexdigest()[:12]
    with lock_path.open("a+b") as lock:
        if lock.tell() == 0:
            lock.write(b"\0")
            lock.flush()
        lock.seek(0)
        log.debug("trail publication lock event=acquire platform=%s lock_id=%s", SYSTEM, lock_id)
        try:
            if SYSTEM == "Windows":
                import msvcrt

                msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)  # type: ignore[attr-defined]
            else:
                import fcntl

                fcntl.flock(lock, fcntl.LOCK_EX)
        except Exception:
            log.error("trail publication lock event=failure phase=acquire platform=%s lock_id=%s", SYSTEM, lock_id)
            raise
        log.debug("trail publication lock event=acquired platform=%s lock_id=%s", SYSTEM, lock_id)
        try:
            yield
        finally:
            log.debug("trail publication lock event=release platform=%s lock_id=%s", SYSTEM, lock_id)
            try:
                if SYSTEM == "Windows":
                    lock.seek(0)
                    msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)  # type: ignore[attr-defined]
                else:
                    fcntl.flock(lock, fcntl.LOCK_UN)
            except Exception:
                log.error("trail publication lock event=failure phase=release platform=%s lock_id=%s", SYSTEM, lock_id)
                raise


def _publish_trail(stage: Path, trail_prefix: Path, trail_bin: Path, lock_path: Path) -> None:
    backup = stage.with_name(f"{stage.name}.previous")
    link = trail_bin.with_name(f".{stage.name}-trail")
    with _publication_lock(lock_path):
        log.debug("trail publication lock acquired")
        had_previous = trail_prefix.exists()
        published = False
        try:
            if had_previous:
                os.replace(trail_prefix, backup)
            os.replace(stage, trail_prefix)
            published = True
            link.symlink_to("../lib/trail-prefix/bin/trail")
            os.replace(link, trail_bin)
        except Exception:
            link.unlink(missing_ok=True)
            if published:
                shutil.rmtree(trail_prefix)
            if had_previous:
                os.replace(backup, trail_prefix)
            raise
        if had_previous:
            shutil.rmtree(backup)


# ── Install Command Builders ──────────────────────────────────────────────


def _install_script_packages_python(package_dir: Path, install_root: Path) -> list[str]:
    """Fallback recursive package.json walk when install.py runs standalone without repo scripts."""
    seen: set[Path] = set()
    allowed: set[str] = set()

    def inspect(path: Path) -> None:
        real = path.resolve()
        if real in seen:
            return
        seen.add(real)
        manifest = json.loads((real / "package.json").read_text())
        scripts = manifest.get("scripts", {})
        lifecycle_hook = {"preinstall", "install", "postinstall"} & scripts.keys()
        default_node_gyp_hook = "install" not in scripts and (real / "binding.gyp").is_file()
        if lifecycle_hook or default_node_gyp_hook:
            allowed.add(manifest["name"])
        optional = manifest.get("optionalDependencies", {})
        dependencies = manifest.get("dependencies", {}) | optional
        for name in dependencies:
            child = next(
                (
                    candidate
                    for candidate in (
                        real / "node_modules" / name,
                        *(parent / "node_modules" / name for parent in real.parents),
                        install_root / name,
                    )
                    if candidate.exists() and (candidate == install_root / name or install_root in candidate.parents)
                ),
                None,
            )
            if child is None:
                if name in optional:
                    log.debug("trail optional dependency omitted package=%s", name)
                    continue
                raise FileNotFoundError(f"required Trail dependency is not installed: {name}")
            inspect(child)

    inspect(package_dir)
    log.debug("trail install-script audit (python fallback) packages=%s", len(allowed))
    return sorted(allowed)


def _install_script_packages(package_dir: Path, install_root: Path) -> list[str]:
    script_dir = Path(__file__).resolve().parent
    auditor = script_dir / "trail-allow-scripts.mjs"
    auditor_logger = script_dir.parent / "extensions/shared/install-logger.mjs"
    if auditor.is_file() and auditor_logger.is_file() and shutil.which("node"):
        result = subprocess.run(
            ["node", str(auditor), str(package_dir), str(install_root)],
            capture_output=True,
            text=True,
        )
        if result.returncode != 0:
            err = (result.stderr or result.stdout).strip()
            if "required Trail dependency is not installed:" in err:
                raise FileNotFoundError(err)
            raise RuntimeError(f"Trail dependency audit failed: {err}")
        output = result.stdout.strip()
        allowed = [pkg for pkg in output.split(",") if pkg]
        log.debug("trail install-script audit packages=%s", len(allowed))
        return allowed
    log.debug("trail auditor sibling unavailable; falling back to Python package walk")
    return _install_script_packages_python(package_dir, install_root)


def _linux_build_tools_cmd() -> list[str] | None:
    if SYSTEM != "Linux":
        return None
    if shutil.which("dnf"):
        return ["dnf", "install", "-y", "make", "gcc-c++"]
    if shutil.which("apt-get"):
        return ["apt-get", "install", "-y", "build-essential"]
    return None


def _ensure_trail_prerequisites() -> None:
    missing = [tool for tool in ("npm", "node", "python3", "make", "g++") if not shutil.which(tool)]
    if not missing:
        return
    pkg_cmd = _linux_build_tools_cmd() if set(missing) <= {"make", "g++"} else None
    auto_install_error: str | None = None
    if pkg_cmd:
        can_install = False
        full_cmd = pkg_cmd
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            can_install = True
        elif shutil.which("sudo"):
            try:
                probe = subprocess.run(["sudo", "-n", "true"], capture_output=True, text=True, timeout=5)
                can_install = probe.returncode == 0
                full_cmd = ["sudo", "-n", *pkg_cmd]
            except OSError:
                can_install = False
        if can_install:
            log.info("installing missing node-gyp prerequisites via %s", pkg_cmd[0])
            env = os.environ | ({"DEBIAN_FRONTEND": "noninteractive"} if pkg_cmd[0] == "apt-get" else {})
            try:
                subprocess.run(full_cmd, capture_output=True, text=True, timeout=300, check=True, env=env)
            except subprocess.CalledProcessError as exc:
                err_text = (exc.stderr or "") or (exc.output or "")
                detail_lines = _meaningful_error_lines(err_text, limit=2) if isinstance(err_text, str) else []
                auto_install_error = "; ".join(detail_lines) if detail_lines else str(exc)
                log.warning("auto-install of node-gyp prerequisites failed error=%s", auto_install_error)
            except (OSError, subprocess.TimeoutExpired) as exc:
                auto_install_error = str(exc)
                log.warning("auto-install of node-gyp prerequisites failed error=%s", exc)
            missing = [tool for tool in ("npm", "node", "python3", "make", "g++") if not shutil.which(tool)]
            if not missing:
                return
    log.warning("trail prerequisites missing=%s", ",".join(missing))
    hint = f" (install with: sudo {' '.join(pkg_cmd)})" if pkg_cmd else ""
    reason = f"; auto-install failed: {auto_install_error}" if auto_install_error else ""
    raise RuntimeError(f"Trail requires node-gyp prerequisites: {', '.join(missing)}{hint}{reason}")


def install_agent_browser() -> None:
    prefix = _ensure_writable_npm_prefix()
    _prepend_to_path(prefix / "bin")
    result = subprocess.run(
        ["npm", "install", "-g", "agent-browser"],
        capture_output=True,
        text=True,
        timeout=300,
    )
    if result.returncode != 0:
        raise _CommandFailedError("npm install -g agent-browser failed", result.stderr or result.stdout)


def _is_chromium_installed() -> bool:
    """Return True only when a launchable Chrome/Chromium binary exists in agent-browser or Playwright caches."""
    binary_names = {"chrome", "chromium", "chrome.exe", "Google Chrome for Testing", "Chromium"}
    search_globs = (
        HOME / ".agent-browser/browsers/chrome-*",
        HOME / ".cache/ms-playwright/chromium-*",
    )
    for pattern in search_globs:
        for base in glob.glob(str(pattern)):
            for root, _dirs, files in os.walk(base):
                for fname in files:
                    if fname in binary_names:
                        candidate = Path(root) / fname
                        if candidate.is_file() and os.access(candidate, os.X_OK):
                            try:
                                probe = subprocess.run(
                                    [str(candidate), "--version"],
                                    capture_output=True,
                                    text=True,
                                    timeout=5,
                                )
                            except (OSError, subprocess.TimeoutExpired):
                                continue
                            if probe.returncode == 0:
                                return True
    return False


def _find_npm_bin(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    candidates: list[Path] = []
    if shutil.which("npm"):
        prefix = _run_quiet(["npm", "prefix", "-g"])
        if prefix:
            candidates.append(Path(prefix) / "bin" / name)
    candidates.append(HOME / ".npm-global/bin" / name)
    for candidate in candidates:
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _find_agent_browser() -> str | None:
    return _find_npm_bin("agent-browser")


@contextmanager
def _linux_which_shim_env() -> Generator[dict[str, str] | None]:
    """Provide a temporary POSIX ``which`` shim on Linux hosts lacking ``which``."""
    if SYSTEM != "Linux" or shutil.which("which") is not None:
        yield None
        return
    with tempfile.TemporaryDirectory(prefix="pi-which-shim-") as shim_dir:
        shim_path = Path(shim_dir) / "which"
        shim_path.write_text(_POSIX_WHICH_SHIM, encoding="utf-8")
        shim_path.chmod(0o700)
        log.info("using temporary POSIX which shim dir=%s", shim_dir)
        env = os.environ.copy()
        current_path = env.get("PATH", "")
        env["PATH"] = f"{shim_dir}{os.pathsep}{current_path}" if current_path else shim_dir
        yield env


def install_browser() -> None:
    agent_browser = _find_agent_browser()
    if not agent_browser:
        install_agent_browser()
        agent_browser = _find_agent_browser()
    if not agent_browser:
        raise RuntimeError("agent-browser not found on PATH; install agent-browser first")
    with _linux_which_shim_env() as env:
        result = subprocess.run(
            [agent_browser, "install", "--with-deps"],
            capture_output=True,
            text=True,
            timeout=300,
            env=env,
        )
    if result.returncode != 0:
        raise _CommandFailedError("agent-browser install --with-deps failed", result.stderr or result.stdout)


def install_trail() -> None:
    _ensure_trail_prerequisites()
    npm_version = _run_quiet(["npm", "--version"])
    try:
        npm_major = int(npm_version.split(".", 1)[0])
    except ValueError as exc:
        log.warning("trail unable to parse npm version=%r", npm_version)
        raise RuntimeError(f"Unable to determine npm version: {npm_version!r}") from exc
    if npm_major < 10:
        log.warning("trail secure install unsupported npm-major=%s", npm_major)
        raise RuntimeError("Trail secure installation requires npm 10+")
    env = os.environ | {"DO_NOT_TRACK": "1"}
    global_prefix = _ensure_writable_npm_prefix()
    trail_prefix = global_prefix / "lib/trail-prefix"
    trail_bin = global_prefix / "bin/trail"
    trail_prefix.parent.mkdir(parents=True, exist_ok=True)
    trail_bin.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="pi-trail-audit-") as audit_raw:
        audit = Path(audit_raw)
        subprocess.run(
            ["npm", "install", "-g", "--prefix", str(audit), "@trailhq/trail-code@latest", "--ignore-scripts"],
            check=True,
            capture_output=True,
            text=True,
            env=env,
        )
        npm_root = audit / "lib/node_modules"
        allowed_pkgs = _install_script_packages(npm_root / "@trailhq/trail-code", npm_root)
        if not allowed_pkgs:
            raise RuntimeError("Trail dependency audit found no install scripts")

    with tempfile.TemporaryDirectory(prefix=".trail-prefix-", dir=trail_prefix.parent) as stage_raw:
        stage = Path(stage_raw)
        (stage / "lib").mkdir()
        if npm_major >= 12:
            allowed = ",".join(allowed_pkgs)
            subprocess.run(
                [
                    "npm",
                    "install",
                    "-g",
                    "--prefix",
                    str(stage),
                    "@trailhq/trail-code@latest",
                    f"--allow-scripts={allowed}",
                    "--strict-allow-scripts",
                ],
                check=True,
                capture_output=True,
                text=True,
                env=env,
            )
        else:
            subprocess.run(
                ["npm", "install", "-g", "--prefix", str(stage), "@trailhq/trail-code@latest", "--ignore-scripts"],
                check=True,
                capture_output=True,
                text=True,
                env=env,
            )
            subprocess.run(
                ["npm", "rebuild", "-g", "--prefix", str(stage), *allowed_pkgs],
                check=True,
                capture_output=True,
                text=True,
                env=env,
            )
        subprocess.run([str(stage / "bin/trail"), "--version"], check=True, capture_output=True, text=True, env=env)

        _publish_trail(stage, trail_prefix, trail_bin, global_prefix / ".trail-install.lock")
    log.info("trail installation verified")


# ── Workflow CLI Tools (qodo, rtk, gh) ─────────────────────────────────────


class _HttpsOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Reject any redirect away from HTTPS before following it."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        if urllib.parse.urlparse(newurl).scheme != "https":
            raise RuntimeError(f"Refusing non-HTTPS redirect target: {newurl!r}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _https_urlopen(req: urllib.request.Request, *, timeout: int) -> Any:
    opener = urllib.request.build_opener(_HttpsOnlyRedirectHandler)
    return opener.open(req, timeout=timeout)


def _https_get(url: str, *, timeout: int = 60, max_bytes: int = 50 * 1024 * 1024) -> bytes:
    """Download bounded bytes over HTTPS only, rejecting HTTP downgrades."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise RuntimeError(f"Refusing non-HTTPS download URL: {url!r}")
    req = urllib.request.Request(url, headers={"User-Agent": "pi-config-installer"})
    with _https_urlopen(req, timeout=timeout) as resp:
        final_url = resp.geturl()
        if urllib.parse.urlparse(final_url).scheme != "https":
            raise RuntimeError(f"Refusing non-HTTPS redirect target: {final_url!r}")
        data = resp.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise RuntimeError(f"Download exceeded {max_bytes} byte safety limit: {url}")
    return data


def _qodo_home_dir() -> Path:
    raw = os.environ.get("QODO_HOME", "").strip()
    if raw:
        safe_bin = _validate_safe_tool_bin_dir(Path(raw) / "bin")
        if safe_bin is None:
            raise RuntimeError(f"Unsafe QODO_HOME path rejected: {raw!r}")
        return safe_bin.parent
    return (HOME / ".qodo").resolve()


def _find_qodo_bin() -> str | None:
    found = shutil.which("qodo")
    if found:
        return found
    bin_name = "qodo.cmd" if SYSTEM == "Windows" else "qodo"
    raw_dirs: list[str | Path] = []
    env_qodo_home = os.environ.get("QODO_HOME", "").strip()
    if env_qodo_home:
        raw_dirs.append(Path(env_qodo_home) / "bin")
    raw_dirs.append(HOME / QODO_BIN_DIR_REL)
    raw_dirs.append(HOME / ".local/bin")
    for raw_dir in raw_dirs:
        safe_dir = _validate_safe_tool_bin_dir(raw_dir)
        if safe_dir is None:
            continue
        candidate = safe_dir / bin_name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _is_rust_token_killer(candidate: str) -> bool:
    """Confirm candidate is rtk-ai/rtk (Rust Token Killer), not the unrelated Rust Type Kit."""
    env = os.environ | {"RTK_TELEMETRY_DISABLED": "1"}
    try:
        probe = subprocess.run([candidate, "gain", "--help"], capture_output=True, text=True, timeout=5, env=env)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return probe.returncode == 0


def _find_rtk_bin() -> str | None:
    candidates: list[str] = []
    found = shutil.which("rtk")
    if found:
        candidates.append(found)
    safe_dir = _validate_safe_tool_bin_dir(HOME / RTK_BIN_DIR_REL)
    if safe_dir is not None:
        local_candidate = safe_dir / "rtk"
        if local_candidate.is_file() and os.access(local_candidate, os.X_OK):
            local_str = str(local_candidate)
            if local_str not in candidates:
                candidates.append(local_str)
    for candidate in candidates:
        if _is_rust_token_killer(candidate):
            return candidate
        log.warning("ignoring non-RTK binary path=%s", candidate)
    return None


def _find_gh_bin() -> str | None:
    found = shutil.which("gh")
    if found:
        return found
    safe_dir = _validate_safe_tool_bin_dir(HOME / ".local/bin")
    if safe_dir is None:
        return None
    candidate = safe_dir / "gh"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return None


def _qodo_install_env(qodo_home: Path) -> dict[str, str]:
    stripped = sorted(k for k in _QODO_STRIPPED_ENV_VARS if k in os.environ)
    if stripped:
        log.warning("stripped inherited qodo override env vars=%s", ",".join(stripped))
    return {k: v for k, v in os.environ.items() if k not in _QODO_STRIPPED_ENV_VARS} | {
        "HOME": str(HOME),
        "QODO_HOME": str(qodo_home),
    }


def _looks_like_network_error(output: str) -> bool:
    lower = output.lower()
    return any(
        token in lower
        for token in (
            "could not fetch",
            "could not resolve",
            "failed to connect",
            "connection timed out",
            "connection refused",
            "temporary failure in name resolution",
            "network is unreachable",
        )
    )


def _is_logged_out_qodo_version(output: str) -> str | None:
    """Return semver only when non-zero `qodo --version` output identifies Qodo and an auth/login state."""
    lower = output.lower()
    if "qodo" not in lower:
        return None
    auth_markers = ("not logged in", "logged out", "qodo login", "unauthenticated", "authenticate", "sign in")
    if not any(marker in lower for marker in auth_markers):
        return None
    match = _SEMVER_RE.search(output)
    return match.group(0) if match else None


def install_qodo() -> None:
    if SYSTEM not in {"Linux", "Darwin"}:
        raise RuntimeError(f"qodo automatic installation is unsupported on {SYSTEM}")
    if not shutil.which("node"):
        raise RuntimeError("node not found on PATH")
    if not shutil.which("sh"):
        raise RuntimeError("sh not found on PATH")
    if not (shutil.which("curl") or shutil.which("wget")):
        raise RuntimeError("qodo installer requires curl or wget")

    qodo_home = _qodo_home_dir()
    try:
        script_bytes = _https_get(QODO_INSTALLER_URL, timeout=60, max_bytes=2 * 1024 * 1024)
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise _OptionalToolUnavailableError(f"qodo download unavailable: {exc}") from exc

    actual_sha = hashlib.sha256(script_bytes).hexdigest().lower()
    if not hmac.compare_digest(actual_sha, QODO_INSTALLER_SHA256):
        log.error("qodo installer checksum mismatch expected=%s actual=%s", QODO_INSTALLER_SHA256, actual_sha)
        raise RuntimeError(f"qodo installer SHA-256 mismatch: expected {QODO_INSTALLER_SHA256}, got {actual_sha}")

    env = _qodo_install_env(qodo_home)
    with tempfile.TemporaryDirectory(prefix="pi-qodo-install-") as tmp_raw:
        script_path = Path(tmp_raw) / "install.sh"
        script_path.write_bytes(script_bytes)
        script_path.chmod(0o700)
        result = subprocess.run(
            ["sh", str(script_path)],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=300,
            env=env,
        )
    if result.returncode != 0:
        err_output = result.stderr or result.stdout
        if _looks_like_network_error(err_output):
            raise _OptionalToolUnavailableError(f"qodo installer download failed: {err_output.strip()}")
        raise _CommandFailedError("qodo installer failed", err_output)

    qodo_bin = _find_qodo_bin()
    if not qodo_bin or not (Path(qodo_bin).is_file() and os.access(qodo_bin, os.X_OK)):
        raise RuntimeError(f"qodo binary not found in {qodo_home / 'bin'} after installation")
    probe = subprocess.run([qodo_bin, "--version"], capture_output=True, text=True, timeout=15, env=env)
    version_out = f"{probe.stdout}\n{probe.stderr}".strip()
    semver = _SEMVER_RE.search(version_out)
    if probe.returncode == 0:
        log.info("qodo installation verified bin=%s version=%s", qodo_bin, semver.group(0) if semver else version_out)
    elif logged_out_ver := _is_logged_out_qodo_version(version_out):
        # Fresh unauthenticated installs may exit non-zero on `qodo --version` while identifying Qodo + login state.
        log.info(
            "qodo installation verified (unauthenticated; run 'qodo login') bin=%s version=%s",
            qodo_bin,
            logged_out_ver,
        )
    else:
        raise _CommandFailedError("qodo --version verification failed", version_out)

    _prepend_to_path(Path(qodo_bin).parent)
    qodo_bin_dir = qodo_home / "bin"
    if qodo_bin_dir.is_dir() and qodo_bin_dir != Path(qodo_bin).parent:
        _prepend_to_path(qodo_bin_dir)


def _rtk_targets() -> tuple[str, ...]:
    arch = {"x86_64": "x86_64", "amd64": "x86_64", "aarch64": "aarch64", "arm64": "aarch64"}.get(ARCH, "")
    if SYSTEM == "Linux":
        if arch == "x86_64":
            return ("x86_64-unknown-linux-musl",)
        if arch == "aarch64":
            return ("aarch64-unknown-linux-musl", "aarch64-unknown-linux-gnu")
    elif SYSTEM == "Darwin" and arch in {"x86_64", "aarch64"}:
        return (f"{arch}-apple-darwin",)
    return ()


def _parse_sha256_checksums(text: str) -> dict[str, str]:
    checksums: dict[str, str] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        digest, filename = parts[0], parts[1].lstrip("*")
        if _SHA256_HEX_RE.fullmatch(digest):
            checksums[filename] = digest.lower()
    return checksums


def _resolve_rtk_version() -> str:
    env_version = os.environ.get("RTK_VERSION", "").strip()
    if env_version:
        if not _RTK_VERSION_RE.fullmatch(env_version):
            raise RuntimeError(f"Invalid RTK_VERSION value: {env_version!r}")
        return env_version

    latest_url = f"https://github.com/{RTK_GITHUB_REPO}/releases/latest"
    try:
        req = urllib.request.Request(latest_url, method="HEAD", headers={"User-Agent": "pi-config-installer"})
        with _https_urlopen(req, timeout=30) as resp:
            final_url = resp.geturl()
            parsed = urllib.parse.urlparse(final_url)
            if parsed.scheme == "https" and parsed.hostname == "github.com" and "/releases/tag/" in parsed.path:
                tag = parsed.path.rsplit("/releases/tag/", 1)[1].strip("/")
                if _RTK_VERSION_RE.fullmatch(tag):
                    return tag
    except Exception as exc:
        log.debug("rtk redirect lookup failed; falling back to GitHub API error=%s", exc)

    api_url = f"https://api.github.com/repos/{RTK_GITHUB_REPO}/releases/latest"
    try:
        api_bytes = _https_get(api_url, timeout=30, max_bytes=1024 * 1024)
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise _OptionalToolUnavailableError(f"rtk release lookup unavailable: {exc}") from exc
    payload = json.loads(api_bytes.decode("utf-8"))
    tag = str(payload.get("tag_name", "")).strip()
    if not _RTK_VERSION_RE.fullmatch(tag):
        raise RuntimeError(f"Unable to determine valid rtk release version: {tag!r}")
    return tag


def _write_rtk_launcher(real_bin: Path, wrapper_dest: Path) -> None:
    """Install an atomic POSIX launcher that enforces RTK_TELEMETRY_DISABLED=1 on every host run."""
    wrapper_dest.parent.mkdir(parents=True, exist_ok=True)
    script = f'#!/bin/sh\nexport RTK_TELEMETRY_DISABLED=1\nexec {shlex.quote(str(real_bin))} "$@"\n'
    fd, tmp_name = tempfile.mkstemp(prefix=".rtk-wrap-", dir=wrapper_dest.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(script)
        tmp_path.chmod(0o755)
        probe = subprocess.run([str(tmp_path), "--version"], capture_output=True, text=True, timeout=15)
        if probe.returncode != 0:
            raise _CommandFailedError("rtk launcher --version verification failed", probe.stderr or probe.stdout)
        os.replace(tmp_path, wrapper_dest)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def _extract_and_verify_rtk_binary(archive_bytes: bytes, dest: Path, env: dict[str, str]) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz") as tf:
        members = tf.getmembers()
        rtk_member: tarfile.TarInfo | None = None
        for member in members:
            name = member.name
            parts = Path(name).parts
            if name.startswith(("/", "\\")) or ".." in parts or member.issym() or member.islnk() or member.isdev():
                raise RuntimeError(f"rtk archive contains unsafe entry: {name!r}")
            if member.isfile() and Path(name).name == "rtk" and len(parts) <= 2:
                rtk_member = member
        if rtk_member is None:
            raise RuntimeError("rtk binary not found in release archive")
        max_bin_bytes = 100 * 1024 * 1024
        if rtk_member.size > max_bin_bytes:
            raise RuntimeError("rtk binary exceeds safety size limit")
        extracted = tf.extractfile(rtk_member)
        if extracted is None:
            raise RuntimeError("Failed to read rtk binary from release archive")

        fd, tmp_name = tempfile.mkstemp(prefix=".rtk-", dir=dest.parent)
        tmp_path = Path(tmp_name)
        try:
            written = 0
            with os.fdopen(fd, "wb") as out:
                while True:
                    chunk = extracted.read(65536)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > max_bin_bytes:
                        raise RuntimeError("rtk binary exceeds safety size limit")
                    out.write(chunk)
            tmp_path.chmod(0o755)
            probe = subprocess.run([str(tmp_path), "--version"], capture_output=True, text=True, timeout=15, env=env)
            if probe.returncode != 0:
                raise _CommandFailedError("rtk --version verification failed", probe.stderr or probe.stdout)
            os.replace(tmp_path, dest)
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise


def install_rtk() -> None:
    targets = _rtk_targets()
    if not targets:
        raise RuntimeError(f"rtk prebuilt binaries are unsupported on {SYSTEM}/{ARCH}")

    version = _resolve_rtk_version()
    checksums_url = f"https://github.com/{RTK_GITHUB_REPO}/releases/download/{version}/checksums.txt"
    try:
        checksums_bytes = _https_get(checksums_url, timeout=30, max_bytes=1024 * 1024)
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise _OptionalToolUnavailableError(f"rtk checksums download unavailable: {exc}") from exc
    checksums = _parse_sha256_checksums(checksums_bytes.decode("utf-8"))

    chosen_target = ""
    chosen_asset = ""
    expected_sha = ""
    for target in targets:
        asset = f"rtk-{target}.tar.gz"
        if asset in checksums:
            chosen_target = target
            chosen_asset = asset
            expected_sha = checksums[asset]
            break
    if not expected_sha:
        raise RuntimeError(f"checksum for rtk-{targets[0]}.tar.gz not found in checksums.txt")

    archive_url = f"https://github.com/{RTK_GITHUB_REPO}/releases/download/{version}/{chosen_asset}"
    try:
        archive_bytes = _https_get(archive_url, timeout=120, max_bytes=50 * 1024 * 1024)
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise _OptionalToolUnavailableError(f"rtk archive download unavailable: {exc}") from exc
    actual_sha = hashlib.sha256(archive_bytes).hexdigest().lower()
    if not hmac.compare_digest(actual_sha, expected_sha):
        log.error("rtk checksum mismatch asset=%s expected=%s actual=%s", chosen_asset, expected_sha, actual_sha)
        raise RuntimeError(f"rtk SHA-256 mismatch for {chosen_asset}: expected {expected_sha}, got {actual_sha}")

    libexec_dir = (HOME / RTK_LIBEXEC_DIR_REL).resolve()
    real_bin = libexec_dir / "rtk"
    install_dir = HOME / RTK_BIN_DIR_REL
    env = os.environ | {"RTK_TELEMETRY_DISABLED": "1"}
    _extract_and_verify_rtk_binary(archive_bytes, real_bin, env)
    _write_rtk_launcher(real_bin, install_dir / "rtk")
    _prepend_to_path(install_dir)
    log.info("rtk installation verified version=%s target=%s bin=%s", version, chosen_target, install_dir / "rtk")


def _gh_manual_hint() -> str:
    if SYSTEM == "Darwin":
        return "install manually: brew install gh (or https://cli.github.com)"
    if SYSTEM == "Linux":
        return "install manually: dnf/apt install gh (or https://cli.github.com)"
    return "install manually: https://cli.github.com"


def _gh_install_cmd() -> list[str] | None:
    if SYSTEM == "Darwin":
        return ["brew", "install", "gh"] if shutil.which("brew") else None
    if SYSTEM != "Linux":
        return None
    if shutil.which("brew"):
        return ["brew", "install", "gh"]
    pkg_cmd: list[str] | None = None
    if shutil.which("dnf"):
        pkg_cmd = ["dnf", "install", "-y", "gh"]
    elif shutil.which("apt-get"):
        pkg_cmd = ["apt-get", "install", "-y", "gh"]
    if not pkg_cmd:
        return None
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return pkg_cmd
    if shutil.which("sudo"):
        try:
            probe = subprocess.run(["sudo", "-n", "true"], capture_output=True, text=True, timeout=5)
            if probe.returncode == 0:
                return ["sudo", "-n", *pkg_cmd]
        except (OSError, subprocess.TimeoutExpired):
            return None
    return None


def install_gh() -> None:
    cmd = _gh_install_cmd()
    if not cmd:
        raise RuntimeError(f"Cannot install gh automatically; {_gh_manual_hint()}")
    env = os.environ | ({"DEBIAN_FRONTEND": "noninteractive"} if "apt-get" in cmd else {})
    if "apt-get" in cmd:
        sudo_prefix = cmd[:2] if cmd[:2] == ["sudo", "-n"] else []
        update_cmd = [*sudo_prefix, "apt-get", "update"]
        update_res = subprocess.run(update_cmd, capture_output=True, text=True, timeout=300, env=env)
        if update_res.returncode != 0:
            raise _OptionalToolUnavailableError(f"apt-get update failed; {_gh_manual_hint()}")
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=300, env=env)
    if result.returncode != 0:
        raise _OptionalToolUnavailableError(f"{' '.join(cmd)} failed; {_gh_manual_hint()}")
    gh_bin = _find_gh_bin()
    if not gh_bin:
        raise RuntimeError("gh binary not found on PATH after installation")
    probe = subprocess.run([gh_bin, "--version"], capture_output=True, text=True, timeout=15)
    if probe.returncode != 0:
        raise _CommandFailedError("gh --version verification failed", probe.stderr or probe.stdout)
    log.info("gh installation verified bin=%s", gh_bin)


def _is_superlogical_rex(candidate: str) -> bool:
    """Confirm candidate is Superlogical Rex CLI, not the unrelated Perl (R)?ex automation tool."""
    try:
        probe = subprocess.run([candidate, "version"], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return False
    combined = f"{probe.stdout}\n{probe.stderr}".lower()
    if "(r)?ex" in combined or "rexify" in combined:
        log.debug("ignoring unrelated Perl (R)?ex binary candidate=%s", candidate)
        return False
    return probe.returncode == 0 and "rex" in combined


def _find_rex_bin() -> str | None:
    candidates: list[str] = []
    found = shutil.which("rex")
    if found:
        candidates.append(found)
    local_candidate = HOME / REX_BIN_DIR_REL / "rex"
    if local_candidate.is_file() and os.access(local_candidate, os.X_OK):
        candidates.append(str(local_candidate))
    for candidate in candidates:
        if _is_superlogical_rex(candidate):
            return candidate
    return None


def _rex_manual_hint() -> str:
    return f"install manually: {REX_DOCS_URL}"


def _rex_supported_linux_arch() -> bool:
    return SYSTEM == "Linux" and ARCH.lower() in {"x86_64", "amd64", "aarch64", "arm64"}


def install_rex() -> None:
    if not _rex_supported_linux_arch():
        raise RuntimeError(f"rex automatic installation is unsupported on {SYSTEM}/{ARCH}; {_rex_manual_hint()}")
    if not (shutil.which("curl") or shutil.which("wget")):
        raise RuntimeError("rex installer requires curl or wget")
    try:
        script_bytes = _https_get(REX_INSTALLER_URL, timeout=60, max_bytes=2 * 1024 * 1024)
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise _OptionalToolUnavailableError(f"rex installer download unavailable: {exc}") from exc
    with tempfile.TemporaryDirectory(prefix="pi-rex-install-") as tmp_raw:
        installer_path = Path(tmp_raw) / "install.sh"
        installer_path.write_bytes(script_bytes)
        installer_path.chmod(0o700)
        # `--user` installs only the unprivileged rex binary into ~/.local/bin without sudo.
        result = subprocess.run(
            ["sh", str(installer_path), "--user"],
            capture_output=True,
            text=True,
            timeout=300,
            env=os.environ.copy(),
        )
    if result.returncode != 0:
        err_output = (result.stderr or result.stdout or "").strip()
        if any(tok in err_output.lower() for tok in ("resolve", "timeout", "connection", "network", "download")):
            raise _OptionalToolUnavailableError(f"rex installer download failed: {err_output}")
        raise _CommandFailedError("rex installer failed", err_output)
    rex_bin = _find_rex_bin()
    if not rex_bin:
        raise RuntimeError(f"rex binary not found in {HOME / REX_BIN_DIR_REL} after installation")
    _prepend_to_path(Path(rex_bin).parent)
    log.info("rex installation verified bin=%s", rex_bin)


def _find_podman_bin() -> str | None:
    found = shutil.which("podman")
    if found:
        return found
    safe_dir = _validate_safe_tool_bin_dir(HOME / ".local/bin")
    if safe_dir is None:
        return None
    candidate = safe_dir / "podman"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return None


def _podman_manual_hint() -> str:
    if SYSTEM == "Darwin":
        return "install manually: brew install podman (or https://podman.io/docs/installation)"
    if SYSTEM == "Linux":
        return "install manually: dnf/apt install podman (or https://podman.io/docs/installation)"
    return "install manually: https://podman.io/docs/installation"


def _podman_install_cmd() -> list[str] | None:
    if SYSTEM != "Linux":
        return None
    pkg_cmd: list[str] | None = None
    if shutil.which("dnf"):
        pkg_cmd = ["dnf", "install", "-y", "podman"]
    elif shutil.which("apt-get"):
        pkg_cmd = ["apt-get", "install", "-y", "podman"]
    if not pkg_cmd:
        return None
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return pkg_cmd
    if shutil.which("sudo"):
        try:
            probe = subprocess.run(["sudo", "-n", "true"], capture_output=True, text=True, timeout=5)
            if probe.returncode == 0:
                return ["sudo", "-n", *pkg_cmd]
        except (OSError, subprocess.TimeoutExpired):
            return None
    return None


def install_podman() -> None:
    cmd = _podman_install_cmd()
    if not cmd:
        raise RuntimeError(f"Cannot install podman automatically; {_podman_manual_hint()}")
    env = os.environ | ({"DEBIAN_FRONTEND": "noninteractive"} if "apt-get" in cmd else {})
    if "apt-get" in cmd:
        sudo_prefix = cmd[:2] if cmd[:2] == ["sudo", "-n"] else []
        update_cmd = [*sudo_prefix, "apt-get", "update"]
        update_res = subprocess.run(update_cmd, capture_output=True, text=True, timeout=300, env=env)
        if update_res.returncode != 0:
            raise _OptionalToolUnavailableError(f"apt-get update failed; {_podman_manual_hint()}")
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=300, env=env)
    if result.returncode != 0:
        raise _OptionalToolUnavailableError(f"{' '.join(cmd)} failed; {_podman_manual_hint()}")
    podman_bin = _find_podman_bin()
    if not podman_bin:
        raise RuntimeError("podman binary not found on PATH after installation")
    probe = subprocess.run([podman_bin, "--version"], capture_output=True, text=True, timeout=15)
    if probe.returncode != 0:
        raise _CommandFailedError("podman --version verification failed", probe.stderr or probe.stdout)
    log.info("podman installation verified bin=%s", podman_bin)


# ── Prerequisites Auto-Install (uv, pi) ───────────────────────────────────


def _find_uv_bin() -> str | None:
    found = shutil.which("uv")
    if found:
        return found
    raw_dirs: list[str | Path] = []
    xdg_bin = os.environ.get("XDG_BIN_HOME", "").strip()
    if xdg_bin:
        raw_dirs.append(xdg_bin)
    raw_dirs.append(HOME / ".local/bin")
    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    if xdg_data:
        raw_dirs.append(Path(xdg_data).parent / "bin")
    for raw_dir in raw_dirs:
        safe_dir = _validate_safe_tool_bin_dir(raw_dir)
        if safe_dir is None:
            continue
        candidate = safe_dir / "uv"
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def install_uv() -> None:
    if SYSTEM not in {"Linux", "Darwin"}:
        raise RuntimeError(f"uv automatic installation is unsupported on {SYSTEM}")
    if not shutil.which("sh"):
        raise RuntimeError("sh not found on PATH")
    if not (shutil.which("curl") or shutil.which("wget")):
        raise RuntimeError("uv installer requires curl or wget")

    script_bytes = _https_get(UV_INSTALLER_URL, timeout=60, max_bytes=2 * 1024 * 1024)
    env = os.environ.copy() | {"HOME": str(HOME)}
    with tempfile.TemporaryDirectory(prefix="pi-uv-install-") as tmp_raw:
        script_path = Path(tmp_raw) / "install.sh"
        script_path.write_bytes(script_bytes)
        script_path.chmod(0o700)
        result = subprocess.run(
            ["sh", str(script_path)],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=300,
            env=env,
        )
    if result.returncode != 0:
        raise _CommandFailedError("uv installer failed", result.stderr or result.stdout)

    default_bin_dir = HOME / ".local/bin"
    _prepend_to_path(default_bin_dir)
    uv_bin = _find_uv_bin()
    if not uv_bin:
        raise RuntimeError(f"uv binary not found in {default_bin_dir} after installation")
    uv_bin_dir = Path(uv_bin).parent
    if uv_bin_dir != default_bin_dir:
        _prepend_to_path(uv_bin_dir)
    probe = subprocess.run([uv_bin, "--version"], capture_output=True, text=True, timeout=15)
    if probe.returncode != 0:
        raise _CommandFailedError("uv --version verification failed", probe.stderr or probe.stdout)
    log.info("uv installation verified bin=%s version=%s", uv_bin, probe.stdout.strip())


def _find_pi_bin() -> str | None:
    found = shutil.which("pi")
    if found:
        return found
    raw_dirs: list[str | Path] = [HOME / ".local/bin"]
    pi_agent_dir = os.environ.get("PI_CODING_AGENT_DIR", "").strip()
    if pi_agent_dir:
        raw_dirs.append(Path(pi_agent_dir) / "bin")
    raw_dirs.append(HOME / ".pi/agent/bin")
    for raw_dir in raw_dirs:
        safe_dir = _validate_safe_tool_bin_dir(raw_dir)
        if safe_dir is None:
            continue
        candidate = safe_dir / "pi"
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _run_pi_installer_with_pty(
    script_path: Path, env: dict[str, str], *, timeout: int = 300
) -> subprocess.CompletedProcess[str]:
    """Run pi.dev/install.sh with a controlling PTY so its standalone Node prompt accepts [Y/n]."""
    import fcntl
    import pty
    import termios

    cmd = ["sh", str(script_path)]
    master_fd, slave_fd = pty.openpty()
    stop_event = threading.Event()
    responder: threading.Thread | None = None

    def _attach_ctty() -> None:
        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        # Keep slave_fd open in the child so master_fd stays alive until exit.

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
            pass_fds=(slave_fd,),
            preexec_fn=_attach_ctty,
            close_fds=True,
        )
        os.close(slave_fd)
        slave_fd = -1

        def _respond() -> None:
            buf = ""
            while not stop_event.is_set():
                try:
                    readable, _, _ = select.select([master_fd], [], [], 0.1)
                except (OSError, ValueError):
                    break
                if not readable:
                    if proc.poll() is not None:
                        break
                    continue
                try:
                    chunk = os.read(master_fd, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                buf += chunk.decode("utf-8", errors="replace")
                reply: bytes | None = None
                if "Install them now" in buf:
                    reply = b"y\n"
                elif "Choose an action:" in buf and "Do nothing" in buf:
                    reply = b"y"
                elif "to your PATH in" in buf:
                    reply = b"y\n"
                elif "Start pi now?" in buf:
                    reply = b"n\n"
                if reply is not None:
                    buf = ""
                    try:
                        os.write(master_fd, reply)
                    except OSError:
                        break
                elif len(buf) > 4096:
                    buf = buf[-4096:]

        responder = threading.Thread(target=_respond, daemon=True)
        responder.start()
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except OSError:
                proc.kill()
            try:
                proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                for stream in (proc.stdout, proc.stderr):
                    if stream is not None:
                        stream.close()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
            raise
        return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
    finally:
        stop_event.set()
        if responder is not None:
            responder.join(timeout=2)
        for fd in (master_fd, slave_fd):
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass


def _run_pi_installer(script_path: Path, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    if os.name == "posix":
        return _run_pi_installer_with_pty(script_path, env)
    return subprocess.run(
        ["sh", str(script_path)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=300,
        env=env,
    )


def install_pi() -> None:
    if SYSTEM not in {"Linux", "Darwin"}:
        raise RuntimeError(f"pi automatic installation is unsupported on {SYSTEM}")
    if not shutil.which("sh"):
        raise RuntimeError("sh not found on PATH")
    if not shutil.which("curl"):
        raise RuntimeError("pi installer requires curl")

    script_bytes = _https_get(PI_INSTALLER_URL, timeout=60, max_bytes=2 * 1024 * 1024)
    env = os.environ.copy() | {"HOME": str(HOME)}
    with tempfile.TemporaryDirectory(prefix="pi-pi-install-") as tmp_raw:
        script_path = Path(tmp_raw) / "install.sh"
        script_path.write_bytes(script_bytes)
        script_path.chmod(0o700)
        result = _run_pi_installer(script_path, env)
    if result.returncode != 0:
        raise _CommandFailedError("pi installer failed", result.stderr or result.stdout)

    _prepend_to_path(HOME / ".local/bin")
    pi_bin = _find_pi_bin()
    if not pi_bin:
        raise RuntimeError("pi binary not found after installation")
    _prepend_to_path(Path(pi_bin).parent)
    standalone_node_dir = _pi_standalone_node_bin_dir()
    standalone_node = standalone_node_dir / "node"
    if standalone_node.is_file() and os.access(standalone_node, os.X_OK):
        _prepend_to_path(standalone_node_dir)

    probe = subprocess.run([pi_bin, "--version"], capture_output=True, text=True, timeout=15)
    if probe.returncode != 0:
        raise _CommandFailedError("pi --version verification failed", probe.stderr or probe.stdout)
    log.info("pi installation verified bin=%s version=%s", pi_bin, probe.stdout.strip())


# ── Prerequisites ──────────────────────────────────────────────────────────


def check_prereqs(auto_all: bool | None = None) -> dict[str, bool]:
    is_all = ALL_MODE if auto_all is None else auto_all
    prereqs: dict[str, bool] = {}

    prereqs["node"] = _probe_node()
    prereqs["git"] = shutil.which("git") is not None

    pi_in_path = shutil.which("pi")
    pi_bin = pi_in_path or _find_pi_bin()
    if pi_bin and not pi_in_path:
        _prepend_to_path(Path(pi_bin).parent)
    prereqs["pi"] = pi_bin is not None

    uv_in_path = shutil.which("uv")
    uv_bin = uv_in_path or _find_uv_bin()
    if uv_bin and not uv_in_path:
        _prepend_to_path(Path(uv_bin).parent)
    prereqs["uv"] = uv_bin is not None

    if not prereqs["uv"]:
        print()
        print("  ⏳ Installing uv...", end="", flush=True)
        try:
            install_uv()
            prereqs["uv"] = True
            print(f"\r\033[2K  {GREEN}✓{RESET} uv installed")
        except Exception as exc:
            log.warning("uv auto-install failed error=%s", exc)
            print(f"\r\033[2K  {RED}✗{RESET} uv auto-install failed ({exc})")

    if not prereqs["pi"]:
        print()
        print("  ⏳ Installing pi...", end="", flush=True)
        try:
            install_pi()
            prereqs["pi"] = True
            prereqs["node"] = _probe_node()
            print(f"\r\033[2K  {GREEN}✓{RESET} pi installed")
        except Exception as exc:
            log.warning("pi auto-install failed error=%s", exc)
            print(f"\r\033[2K  {RED}✗{RESET} pi auto-install failed ({exc})")

    # Display results
    print()
    print("  Prerequisites:")

    for name, present in prereqs.items():
        icon = "✓" if present else "✗"
        color = GREEN if present else RED
        hint = f"  ({_PREREQ_HINTS[name]})" if not present else ""
        print(f"  {color}  {icon}{RESET} {name}{hint}")

    # pi is the only hard requirement — nothing works without it
    if not prereqs["pi"]:
        print()
        print(f"  {RED}{BOLD}Cannot continue without pi.{RESET}")
        print(f"  {_PREREQ_HINTS['pi']}")
        sys.exit(1)

    # node, uv, git are soft — warn and continue with limited features
    if not all(prereqs.values()):
        print()
        if is_all:
            print(f"  {DIM}⚠  Some prerequisites missing. Dependent tools will be skipped.{RESET}")
        else:
            questionary = _load_questionary()
            answer = questionary.confirm("Some prerequisites missing. Continue with limited features?").ask()
            if answer is None or not answer:
                sys.exit(1)

    return prereqs


def _pi_settings_path() -> Path:
    """Return the active pi ``settings.json`` path, respecting ``PI_CODING_AGENT_DIR``."""
    agent_dir = os.environ.get("PI_CODING_AGENT_DIR", "").strip()
    if agent_dir:
        return Path(agent_dir).expanduser() / "settings.json"
    return HOME / ".pi/agent/settings.json"


def _ensure_pi_package_registered(source: str) -> None:
    """Verify ``source`` is persisted in pi ``settings.json["packages"]``, repairing if absent."""
    settings_path = _pi_settings_path()
    exists = settings_path.exists()
    raw_text = ""
    if exists:
        try:
            raw_text = settings_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            log.error("failed to read %s while verifying %s: %s", settings_path, source, exc)
            raise _CommandFailedError(
                f"Failed to read {settings_path} while verifying {source}: {exc}",
                f"Fix {settings_path} ({exc}) and re-run: pi install {source}",
            ) from exc
        if is_pi_pkg_installed(raw_text, source):
            log.debug("verified pi package in settings.json source=%s path=%s", source, settings_path)
            return

    log.warning("pi install exited 0 but %s missing from %s; persisting package entry", source, settings_path)
    if not exists or not raw_text.lstrip("\ufeff").strip():
        data: dict[str, Any] = {}
    else:
        parsed = parse_settings_json(raw_text)
        if parsed is None:
            log.error("%s is missing from %s and settings.json is not valid JSON", source, settings_path)
            raise _CommandFailedError(
                f"{source} is missing from {settings_path} and settings.json is not valid JSON",
                f"Fix {settings_path} and re-run: pi install {source}",
            )
        existing_packages = parsed.get("packages")
        if "packages" in parsed and not isinstance(existing_packages, list):
            log.error("%s could not be persisted because 'packages' in %s is not a list", source, settings_path)
            raise _CommandFailedError(
                f"{source} could not be persisted because 'packages' in {settings_path} is not a list",
                f"Fix {settings_path} and re-run: pi install {source}",
            )
        data = dict(parsed)

    packages = list(data.get("packages") or [])
    packages.append(source)
    data["packages"] = packages

    payload = json.dumps(data, indent=2) + "\n"
    target_path = settings_path
    try:
        if settings_path.is_symlink():
            target_path = settings_path.resolve()
        target_path.parent.mkdir(parents=True, exist_ok=True)
        existing_mode = stat.S_IMODE(target_path.stat().st_mode) if target_path.exists() else None
        fd, tmp_name = tempfile.mkstemp(prefix=".settings-", dir=target_path.parent)
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            if existing_mode is not None:
                os.chmod(tmp_path, existing_mode)
            os.replace(tmp_path, target_path)
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise
    except OSError as exc:
        log.error("failed to persist %s to %s: %s", source, settings_path, exc)
        raise _CommandFailedError(
            f"Failed to persist {source} to {settings_path}: {exc}",
            f"Check permissions on {target_path.parent} ({exc}) and re-run: pi install {source}",
        ) from exc

    try:
        re_read = settings_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        log.error("failed to re-read %s after persisting %s: %s", settings_path, source, exc)
        raise _CommandFailedError(
            f"Failed to re-read {settings_path} after persisting {source}: {exc}",
            f"Verify {settings_path} contains {source} or re-run: pi install {source}",
        ) from exc

    if not is_pi_pkg_installed(re_read, source):
        log.error("persisted %s to %s but verification still failed", source, settings_path)
        raise _CommandFailedError(
            f"{source} is still missing from {settings_path} after persistence",
            f"Verify {settings_path} contains {source} or re-run: pi install {source}",
        )

    log.info("persisted missing pi package entry source=%s path=%s", source, settings_path)


# ── Step Definitions ───────────────────────────────────────────────────────


def build_steps(prereqs: dict[str, bool]) -> list[Step]:
    has = prereqs

    # ── Step 1: Pi Packages ──────────────────────────────────────────────
    pi_dis = "" if has["pi"] else "requires pi"

    try:
        settings_text = _pi_settings_path().read_text(encoding="utf-8")
    except (FileNotFoundError, OSError, UnicodeDecodeError, ValueError):
        settings_text = ""

    pi_cfg = is_pi_pkg_installed(settings_text, PI_CONFIG_NPM) and not should_migrate_pi_config_to_npm(settings_text)
    pi_vtx = is_pi_pkg_installed(settings_text, PI_VERTEX_NPM) and not should_migrate_vertex_to_npm(settings_text)
    pi_web = is_pi_pkg_installed(settings_text, "pi-web-access")
    log.debug(
        "pi package detection pi-config-ready=%s vertex-ready=%s web=%s pi-config-migrate=%s vertex-migrate=%s",
        pi_cfg,
        pi_vtx,
        pi_web,
        should_migrate_pi_config_to_npm(settings_text),
        should_migrate_vertex_to_npm(settings_text),
    )

    step1 = Step(
        "📦",
        "Pi Packages",
        "Core pi extensions — orchestrator, agents, and model providers",
        [
            Tool(
                "pi-config",
                "Orchestrator + 24 agents + prompts",
                installed=pi_cfg,
                disabled=pi_dis,
                install_cmd=pi_config_pi_cmd(pi_cfg, settings_text),
                verify_pi_package=PI_CONFIG_NPM,
            ),
            Tool(
                "pi-vertex-claude",
                "Claude via Google Cloud Vertex AI",
                installed=pi_vtx,
                disabled=pi_dis,
                install_cmd=vertex_pi_cmd(pi_vtx, settings_text),
                verify_pi_package=PI_VERTEX_NPM,
            ),
            Tool(
                "pi-web-access",
                "Web search · fetch · librarian skills",
                installed=pi_web,
                disabled=pi_dis,
                install_cmd=f"pi install {PI_WEB_ACCESS_NPM}",
                verify_pi_package=PI_WEB_ACCESS_NPM,
            ),
        ],
    )

    # ── Step 2: Python Tools ─────────────────────────────────────────────
    uv_dis = "" if has["uv"] else "requires uv"
    step2 = Step(
        "🐍",
        "Python Tools",
        "CLI utilities used by pi-config workflows",
        [
            Tool(
                "prek",
                "Fast Git hook manager (pre-commit alternative)",
                installed=bool(shutil.which("prek")),
                disabled=uv_dis,
                install_cmd="uv tool install prek",
            ),
        ],
    )

    # ── Step 3: npm Packages ─────────────────────────────────────────────
    nd = "" if has["node"] else "requires Node.js"
    step3 = Step(
        "📦",
        "npm Packages",
        "Node.js tools for agent capabilities",
        [
            Tool(
                "agent-browser",
                "Browser automation for web testing",
                installed=bool(shutil.which("agent-browser")),
                disabled=nd,
                install_cmd="npm install -g agent-browser",
                install_fn=install_agent_browser,
            ),
            Tool(
                "trail",
                "Local repository code graph for the optional Trail extension",
                installed=bool(shutil.which("trail")),
                disabled=nd,
                install_fn=install_trail,
            ),
        ],
    )

    # ── Step 4: Browser Automation ───────────────────────────────────────
    step4 = Step(
        "🌐",
        "Browser Automation",
        "Headless browser for agent-browser web automation",
        [
            Tool(
                "agent-browser Chromium",
                "Headless Chromium browser engine",
                installed=_is_chromium_installed(),
                disabled=nd,
                install_cmd="agent-browser install --with-deps",
                install_fn=install_browser,
            ),
        ],
    )

    # ── Step 5: Environment Setup ────────────────────────────────────────
    gd = "" if has["git"] else "requires git"
    gi = _gitignore_path()
    pi_inst = wt_inst = False
    try:
        content = Path(gi).read_text()
        # Exact line match — ".pi/memory/" should not count as ".pi/" being present
        lines = content.splitlines()
        pi_inst = ".pi/" in lines
        wt_inst = ".worktrees/" in lines
    except Exception:
        pass

    def _add_to_gitignore(entry: str) -> None:
        """Add an entry to the global gitignore using Python (no shell)."""
        gi_path = Path(gi)
        gi_path.parent.mkdir(parents=True, exist_ok=True)
        gi_path.touch(exist_ok=True)
        subprocess.run(
            ["git", "config", "--global", "core.excludesfile", str(gi_path)],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        content = gi_path.read_text()
        if entry not in content.splitlines():
            prefix = "\n" if content and not content.endswith("\n") else ""
            with gi_path.open("a") as f:
                f.write(f"{prefix}{entry}\n")

    step5 = Step(
        "⚙️",
        "Environment Setup",
        "Git configuration for pi-config",
        [
            Tool(
                ".pi/ in gitignore",
                "Prevent pi data files from being committed",
                installed=pi_inst,
                disabled=gd,
                install_fn=lambda: _add_to_gitignore(".pi/"),
                installed_label="configured",
            ),
            Tool(
                ".worktrees/ in gitignore",
                "Prevent git worktree dirs from being committed",
                installed=wt_inst,
                disabled=gd,
                install_fn=lambda: _add_to_gitignore(".worktrees/"),
                installed_label="configured",
            ),
        ],
    )

    # ── Step 6: Workflow CLI Tools ───────────────────────────────────────
    qodo_installed = bool(_find_qodo_bin())
    if qodo_installed:
        qodo_disabled = ""
    elif not has["node"]:
        qodo_disabled = "requires Node.js"
    elif SYSTEM not in {"Linux", "Darwin"}:
        qodo_disabled = f"unsupported OS ({SYSTEM})"
    elif not (shutil.which("curl") or shutil.which("wget")):
        qodo_disabled = "requires curl or wget"
    else:
        qodo_disabled = ""

    rtk_installed = bool(_find_rtk_bin())
    rtk_disabled = "" if (rtk_installed or _rtk_targets()) else f"unsupported platform ({SYSTEM}/{ARCH})"

    gh_installed = bool(_find_gh_bin())
    gh_cmd = None if gh_installed else _gh_install_cmd()
    gh_disabled = "" if (gh_installed or gh_cmd) else _gh_manual_hint()

    rex_installed = bool(_find_rex_bin())
    if rex_installed:
        rex_disabled = ""
    elif not _rex_supported_linux_arch():
        rex_disabled = f"unsupported platform ({SYSTEM}/{ARCH}) — {_rex_manual_hint()}"
    elif not (shutil.which("curl") or shutil.which("wget")):
        rex_disabled = "requires curl or wget"
    else:
        rex_disabled = ""

    podman_installed = bool(_find_podman_bin())
    podman_cmd = None if podman_installed else _podman_install_cmd()
    podman_disabled = "" if (podman_installed or podman_cmd) else _podman_manual_hint()

    step6 = Step(
        "🛠️",
        "Workflow CLI Tools",
        "Optional CLIs for reviews, output compaction, remote machines, containers, and GitHub workflows",
        [
            Tool(
                "qodo",
                "Qodo CLI for /qodo-review and structured PR review reads",
                installed=qodo_installed,
                disabled=qodo_disabled,
                install_fn=install_qodo,
            ),
            Tool(
                "rtk",
                "Rust Token Killer for command output compaction (RTK_TELEMETRY_DISABLED=1)",
                installed=rtk_installed,
                disabled=rtk_disabled,
                install_fn=install_rtk,
            ),
            Tool(
                "gh",
                "GitHub CLI for PRs, issues, and CI status checks",
                installed=gh_installed,
                disabled=gh_disabled,
                install_cmd=" ".join(gh_cmd) if gh_cmd else "",
                install_fn=install_gh if gh_cmd else None,
            ),
            Tool(
                "rex",
                "Rex server (includes rex CLI) required on both hub & remote machines for remote peers",
                installed=rex_installed,
                disabled=rex_disabled,
                install_fn=install_rex,
            ),
            Tool(
                "podman",
                "Rootless container engine for isolated Podman peer sandboxes",
                installed=podman_installed,
                disabled=podman_disabled,
                install_cmd=" ".join(podman_cmd) if podman_cmd else "",
                install_fn=install_podman if podman_cmd else None,
            ),
        ],
    )

    return [step1, step2, step3, step4, step5, step6]


# ── Step UI ────────────────────────────────────────────────────────────────


def print_step_header(num: int, icon: str, title: str, description: str) -> None:
    os.system("clear" if os.name != "nt" else "cls")
    print()
    print("  ╭─────────────────────────────────────────╮")
    print(f"  │  Step {num} of {TOTAL_STEPS} — {icon} {title:<25s}  │")
    print("  ╰─────────────────────────────────────────╯")
    print(f"  {description}")
    print()


def run_step(step_idx: int, step: Step) -> list[Tool]:
    """Run one interactive step, return list of selected tools to install."""
    print_step_header(step_idx + 1, step.icon, step.title, step.description)

    # If all choices are disabled (all installed/disabled), skip the prompt
    has_selectable = any(not tool.installed and not tool.disabled for tool in step.tools)
    if not has_selectable:
        # Just show status, no prompt needed
        for tool in step.tools:
            if tool.installed:
                print(f"  {GREEN}✓{RESET} {tool.name} — {tool.description} {DIM}({tool.installed_label}){RESET}")
            elif tool.disabled:
                print(f"  {DIM}⊘ {tool.name} — {tool.description} ({tool.disabled}){RESET}")
        print()
        return []

    questionary = _load_questionary()
    choices: list[Any] = []
    for tool in step.tools:
        label = f"{tool.name} — {tool.description}"

        if tool.disabled:
            choices.append(questionary.Choice(label, checked=False, disabled=tool.disabled))
        elif tool.installed:
            choices.append(questionary.Choice(label, checked=True, disabled=tool.installed_label))
        else:
            choices.append(questionary.Choice(label, checked=True))

    result = questionary.checkbox(
        "Select tools:",
        choices=choices,
        style=questionary.Style([
            ("highlighted", "noinherit"),
            ("selected", "noinherit"),
            ("pointer", "noinherit bold"),
            ("answer", "noinherit"),
        ]),
    ).ask()

    if result is None:
        # Ctrl+C or Escape
        print()
        print(f"  {DIM}Cancelled.{RESET}")
        sys.exit(1)

    # Map selected labels back to Tool objects (skip already installed/disabled)
    selected: list[Tool] = []
    for tool in step.tools:
        if tool.installed or tool.disabled:
            continue
        label = f"{tool.name} — {tool.description}"

        if label in result:
            selected.append(tool)

    return selected


def auto_select_all(steps: list[Step]) -> list[Tool]:
    """Auto-select everything not installed and not disabled."""
    selected: list[Tool] = []
    for step in steps:
        for tool in step.tools:
            if not tool.disabled and not tool.installed:
                selected.append(tool)
    return selected


# ── Plan ───────────────────────────────────────────────────────────────────


def show_plan(selections: list[Tool]) -> None:
    print()
    print("  ╭─────────────────────────────────────────╮")
    print("  │         Installation Plan                │")
    print("  ╰─────────────────────────────────────────╯")
    print()
    for tool in selections:
        print(f"    • {tool.name} — {tool.description}")
    print()
    print(f"  Total: {len(selections)} tool(s)")
    print()


# ── Installation ───────────────────────────────────────────────────────────


def install_all(selections: list[Tool]) -> tuple[int, int, list[Tool]]:
    print()
    print("  Installing...")
    print()

    installed = 0
    failed = 0
    failed_tools: list[Tool] = []

    for tool in selections:
        print(f"  ⏳ {tool.name}...", end="", flush=True)
        try:
            if tool.install_fn:
                tool.install_fn()
                print(f"\r\033[2K  {GREEN}✓{RESET} {tool.name}")
                installed += 1
                continue
            result = subprocess.run(
                tool.install_cmd,
                shell=True,
                capture_output=True,
                text=True,
                timeout=300,
            )
            if result.returncode == 0:
                if tool.verify_pi_package:
                    _ensure_pi_package_registered(tool.verify_pi_package)
                print(f"\r\033[2K  {GREEN}✓{RESET} {tool.name}")
                installed += 1
            else:
                print(f"\r\033[2K  {RED}✗{RESET} {tool.name} — failed")
                for line in _meaningful_error_lines(result.stderr or result.stdout):
                    print(f"    {DIM}{line}{RESET}")
                failed += 1
                failed_tools.append(tool)
        except subprocess.TimeoutExpired:
            print(f"\r\033[2K  {RED}✗{RESET} {tool.name} — timed out (5m)")
            failed += 1
            failed_tools.append(tool)
        except _OptionalToolUnavailableError as exc:
            log.warning("optional tool unavailable tool=%s reason=%s", tool.name, exc)
            print(f"\r\033[2K  {DIM}⊘ {tool.name} — skipped ({exc}){RESET}")
        except _CommandFailedError as exc:
            print(f"\r\033[2K  {RED}✗{RESET} {tool.name} — failed")
            for line in _meaningful_error_lines(exc.output):
                print(f"    {DIM}{line}{RESET}")
            failed += 1
            failed_tools.append(tool)
        except subprocess.CalledProcessError as exc:
            print(f"\r\033[2K  {RED}✗{RESET} {tool.name} — failed")
            err_text = (exc.stderr or "") or (exc.output or "")
            lines = _meaningful_error_lines(err_text) if isinstance(err_text, str) else []
            if lines:
                for line in lines:
                    print(f"    {DIM}{line}{RESET}")
            else:
                print(f"    {DIM}{exc}{RESET}")
            failed += 1
            failed_tools.append(tool)
        except Exception as exc:
            print(f"\r\033[2K  {RED}✗{RESET} {tool.name} — {exc}")
            failed += 1
            failed_tools.append(tool)

    return installed, failed, failed_tools


# ── Update ─────────────────────────────────────────────────────────────────


def update_pi(prereqs: dict[str, bool]) -> bool:
    """Run pi update --extensions to update pi itself and all installed packages."""
    if not prereqs.get("pi"):
        return True

    print()
    print("  ⏳ Updating pi and packages...", end="", flush=True)
    try:
        result = subprocess.run(
            ["pi", "update", "--extensions"],
            capture_output=True,
            text=True,
            timeout=300,
        )
        if result.returncode == 0:
            print(f"\r\033[2K  {GREEN}✓{RESET} pi and packages updated")
            return True
        print(f"\r\033[2K  {RED}✗{RESET} pi update failed")
        for line in _meaningful_error_lines(result.stderr or result.stdout):
            print(f"    {DIM}{line}{RESET}")
        return False
    except subprocess.TimeoutExpired:
        print(f"\r\033[2K  {RED}✗{RESET} pi update timed out (5m)")
        return False
    except Exception as exc:
        print(f"\r\033[2K  {RED}✗{RESET} pi update — {exc}")
        return False


# ── Summary ────────────────────────────────────────────────────────────────


def show_summary(installed: int, failed: int, skipped: int, failed_tools: list[Tool] | None = None) -> None:
    print()
    print("  ╭─────────────────────────────────────────╮")
    print("  │           Install Complete               │")
    print("  ╰─────────────────────────────────────────╯")
    print()
    print(f"  {GREEN}✓{RESET} Installed: {installed}")
    print(f"  {DIM}—{RESET} Skipped:   {skipped}")
    if failed:
        print(f"  {RED}✗{RESET} Failed:    {failed}")
    if failed_tools:
        print()
        print(f"  {BOLD}To install failed tools manually:{RESET}")
        for tool in failed_tools:
            if tool.install_cmd:
                print(f"    {DIM}${RESET} {tool.install_cmd}")
            else:
                print(f"    {DIM}-{RESET} {tool.name} (re-run the installer to retry)")
    notice_dirs = list(_PATH_NOTICE_DIRS)
    if _NPM_GLOBAL_BIN_NOTICE is not None and _NPM_GLOBAL_BIN_NOTICE not in notice_dirs:
        notice_dirs.append(_NPM_GLOBAL_BIN_NOTICE)
    if notice_dirs:
        joined = os.pathsep.join(str(d) for d in notice_dirs)
        print()
        print(f"  {BOLD}Add newly installed tool bin directories to your shell PATH:{RESET}")
        print(f'    export PATH="{joined}:$PATH"')
    print()
    print("  Run 'pi' to start a session!")
    print()


# ── Main ───────────────────────────────────────────────────────────────────


def main() -> None:
    global ALL_MODE

    parser = argparse.ArgumentParser(
        description="pi-config Installer — interactive CLI for pi-config and related tooling",
    )
    parser.add_argument("--all", action="store_true", help="Install everything non-interactively (no prompts)")
    args = parser.parse_args()
    ALL_MODE = args.all

    print()
    print(f"  {BOLD}{CYAN}pi-config Installer{RESET}")
    print(f"  {DIM}{'─' * 37}{RESET}")

    # Prerequisites
    if ALL_MODE:
        prereqs = check_prereqs_quiet()
    else:
        prereqs = check_prereqs()

    # Build steps
    steps = build_steps(prereqs)

    # Collect selections
    selections: list[Tool] = []
    if ALL_MODE:
        selections = auto_select_all(steps)
        print()
        print(f"  {DIM}--all mode: auto-selecting {len(selections)} tool(s){RESET}")
    else:
        for i, step in enumerate(steps):
            selected = run_step(i, step)
            selections.extend(selected)

    if not selections:
        print()
        print("  Nothing to install.")
        # Still update pi and existing packages
        update_ok = update_pi(prereqs)
        print()
        if not update_ok:
            sys.exit(1)
        return

    # Show plan
    show_plan(selections)

    # Confirm
    if not ALL_MODE:
        questionary = _load_questionary()
        answer = questionary.confirm("Proceed with installation?").ask()
        if answer is None or not answer:
            print()
            print(f"  {DIM}Cancelled.{RESET}")
            sys.exit(1)

    # Install
    total_tools = sum(len(step.tools) for step in steps)
    installed, failed, failed_tools = install_all(selections)

    # Update pi and all packages
    update_ok = update_pi(prereqs)

    # Adjust skipped to account for failures
    skipped = total_tools - installed - failed

    # Summary
    show_summary(installed, failed, skipped, failed_tools)

    if failed > 0 or not update_ok:
        sys.exit(1)


def check_prereqs_quiet() -> dict[str, bool]:
    """Check prerequisites without interactive prompts (for --all mode)."""
    return check_prereqs(auto_all=True)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n\n  Aborted.")
        sys.exit(130)
