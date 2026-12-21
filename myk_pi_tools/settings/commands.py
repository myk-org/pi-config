"""Settings CLI commands — resolve pi-config settings like TypeScript getSetting."""

from __future__ import annotations

import errno
import ipaddress
import json
import math
import os
import re
import stat
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import click

from myk_pi_tools.logger import create_logger
from myk_pi_tools.utils import find_git_root

log = create_logger(__name__)

SETTINGS_FILENAMES = ("pi-config-settings.json",)

# Legacy settings file, no longer read: migrated away once, then ignored (issue #1086).
LEGACY_SETTINGS_FILENAME = "pi-config-settings.jsonc"

# Suffix the legacy file is moved to — it can never shadow the `.json` again.
LEGACY_MIGRATED_SUFFIX = ".migrated"

# One warning per directory and reason: settings resolution runs on nearly every tool call, so a
# file that stays ignored/refused/corrupt must not re-log on each read. Path only, never values.
_LEGACY_WARNED: set[tuple[str, Path]] = set()


def _warn_legacy_once(reason: str, message: str, path: Path) -> None:
    key = (reason, path.parent)
    if key in _LEGACY_WARNED:
        return
    _LEGACY_WARNED.add(key)
    log.warning("%s path=%s", message, path)


class _LegacySymlinkRefused(Exception):
    """`O_NOFOLLOW` refused the open — the legacy pathname is a symlink."""


def _read_legacy_bytes(legacy: Path) -> bytes | None:
    """Read the legacy file from an fd opened with `O_NOFOLLOW`.

    The open, not a prior lstat, is what refuses a symlink: a process that swaps the file for one
    after the pre-check cannot get its target's contents imported. None means "absent".
    """
    try:
        fd = os.open(legacy, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise _LegacySymlinkRefused from exc
        raise
    with os.fdopen(fd, "rb") as fh:
        return fh.read()


_MAX_SETTINGS_NESTING_DEPTH = 64


def _exceeds_max_depth(obj: Any, max_depth: int = _MAX_SETTINGS_NESTING_DEPTH) -> bool:
    """Iterative nesting-depth guard against deeply nested JSON payloads."""
    stack: list[tuple[Any, int]] = [(obj, 1)]
    while stack:
        current, depth = stack.pop()
        if depth > max_depth:
            return True
        if isinstance(current, dict):
            stack.extend((v, depth + 1) for v in current.values())
        elif isinstance(current, list):
            stack.extend((v, depth + 1) for v in current)
    return False


def _strip_json_comments(text: str) -> str:
    """Drop // and /* */ comments outside strings (matches TS strip-json-comments).

    Replaces /* */ with a space so adjacent tokens cannot merge. Raises ValueError on an
    unterminated block comment.
    """
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            j = i + 1
            while j < n:
                if text[j] == "\\":
                    j += 2
                elif text[j] == '"':
                    j += 1
                    break
                else:
                    j += 1
            out.append(text[i:j])
            i = j
        elif text.startswith("//", i):
            end = text.find("\n", i)
            i = n if end == -1 else end
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            if end == -1:
                raise ValueError("unterminated block comment")
            out.append(" ")
            i = end + 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _read_legacy_settings(legacy: Path) -> tuple[dict[str, Any], bytes] | None:
    """Parse the legacy file; None means "nothing to migrate".

    Returns the bytes that were parsed along with the object, so the caller can re-read and
    compare them before retiring the file. Path only, values never logged.
    """
    try:
        raw_bytes = _read_legacy_bytes(legacy)
    except _LegacySymlinkRefused:
        _warn_legacy_once("symlink", "settings_legacy_jsonc_symlink_refused", legacy)
        return None
    except (OSError, MemoryError):
        _warn_legacy_once("corrupt", "settings_legacy_jsonc_corrupt", legacy)
        return None
    if raw_bytes is None:
        # A racing process already renamed it away: not corruption.
        return None
    try:
        # RecursionError (deeply nested) and MemoryError are corruption of the same kind as a
        # syntax error: refused, never raised out of settings resolution.
        raw = json.loads(_strip_json_comments(raw_bytes.decode("utf-8")))
    except (ValueError, RecursionError, MemoryError):
        _warn_legacy_once("corrupt", "settings_legacy_jsonc_corrupt", legacy)
        return None
    if not isinstance(raw, dict) or _exceeds_max_depth(raw):
        _warn_legacy_once("corrupt", "settings_legacy_jsonc_corrupt", legacy)
        return None
    return raw, raw_bytes


def _free_migrated_path(legacy: Path) -> Path | None:
    """First free `*.migrated[.N]` name, so a second migration never replaces the first backup."""
    base = legacy.with_name(LEGACY_SETTINGS_FILENAME + LEGACY_MIGRATED_SUFFIX)
    for attempt in range(100):
        candidate = base if attempt == 0 else base.with_name(f"{base.name}.{attempt}")
        if not os.path.lexists(candidate):
            return candidate
    return None


def _legacy_tracked(directory: Path, legacy: Path) -> bool:
    """Whether git tracks the legacy file. `unknown` (git failed) counts as tracked."""
    try:
        result = subprocess.run(
            ["git", "ls-files", "--error-unmatch", "--", str(legacy)],
            cwd=str(directory),
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        log.warning("settings_legacy_jsonc_git_check_failed path=%s fallback=not migrated", legacy)
        return True
    if result.returncode == 1:
        return False
    if result.returncode == 128 and "not a git repository" in result.stderr.lower():
        return False
    if result.returncode == 0:
        return bool(result.stdout.strip())
    log.warning("settings_legacy_jsonc_git_check_failed path=%s fallback=not migrated", legacy)
    return True


def _migrate_legacy_settings(settings_dir: Path, scope: str = "project") -> None:
    """One-time migration away from the legacy `.jsonc` settings file (issue #1086).

    - `.json` exists     -> migrate nothing; the legacy file is ignored (logged once per dir).
    - `.json` missing    -> write its parsed content to `.json` (temp file, then atomic publish),
                            then move the legacy file to `*.jsonc.migrated`.
    - legacy unparseable -> refuse: nothing written, nothing renamed.
    - legacy tracked     -> refuse, PROJECT scope only: laundering a clone's tracked file into an
                            untracked `.json` would hand it the trust the project settings root
                            withholds. A dotfiles-managed global `~/.pi` still migrates.
    - legacy a symlink   -> refuse: copying through it would import a file from elsewhere.
    - dir a symlink      -> refuse, PROJECT scope only: a project `.pi` pointing into a directory
                            outside the checkout would have us read, publish and rename there. A
                            dotfiles-managed global `~/.pi` is exactly that layout on purpose.
    """
    if scope == "project" and settings_dir.is_symlink():
        _warn_legacy_once("dir_symlink", "settings_legacy_jsonc_dir_symlink_refused", settings_dir)
        return
    legacy = settings_dir / LEGACY_SETTINGS_FILENAME
    # Early, clear refusal; the binding guarantee against a swap is O_NOFOLLOW inside the read.
    if legacy.is_symlink():
        _warn_legacy_once("symlink", "settings_legacy_jsonc_symlink_refused", legacy)
        return
    if not legacy.exists():
        return
    target = settings_dir / SETTINGS_FILENAMES[0]
    if target.exists():
        _warn_legacy_once("ignored", "settings_legacy_jsonc_ignored", legacy)
        return
    # Parse BEFORE the git check: a corrupt legacy file never migrates, so it must not cost a
    # git exec on every settings resolution.
    parsed = _read_legacy_settings(legacy)
    if parsed is None:
        return
    data, raw_bytes = parsed
    if scope == "project" and _legacy_tracked(settings_dir, legacy):
        _warn_legacy_once("tracked", "settings_legacy_jsonc_tracked_refused", legacy)
        return
    try:
        # `1e400` parses to inf and dumps to `Infinity`, which is not JSON — the Node reader would
        # fall back to an empty object and lose every other setting in the file.
        payload = json.dumps(data, indent=2, allow_nan=False) + "\n"
        # Verify the serialized payload round-trips cleanly through the standard JSON parser.
        json.loads(payload)
    except (ValueError, RecursionError, MemoryError):
        _warn_legacy_once("corrupt", "settings_legacy_jsonc_corrupt", legacy)
        return

    tmp = target.with_name(f".{target.name}.{os.getpid()}.{time.monotonic_ns()}.tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except OSError:
        log.warning("settings_legacy_jsonc_migrate_failed path=%s", legacy)
        return
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        # os.link publishes the full content atomically and never overwrites an existing target:
        # if another process won the race, keep theirs.
        try:
            os.link(tmp, target)
        except FileExistsError:
            pass
        except OSError:
            log.warning("settings_legacy_jsonc_migrate_failed path=%s", legacy)
            return
    except OSError:
        log.warning("settings_legacy_jsonc_migrate_failed path=%s", legacy)
        return
    finally:
        tmp.unlink(missing_ok=True)

    # Re-read before retiring: an edit between the read above and this rename would be moved to a
    # name resolution never reads while `.json` keeps the older snapshot.
    try:
        current: bytes | None = _read_legacy_bytes(legacy)
    except (_LegacySymlinkRefused, OSError, MemoryError):
        current = None
    if current is not None and current != raw_bytes:
        _warn_legacy_once("changed", "settings_legacy_jsonc_changed_during_migration", legacy)
        return

    migrated = _free_migrated_path(legacy)
    if migrated is None:
        log.warning("settings_legacy_jsonc_rename_failed path=%s", legacy)
        return
    try:
        legacy.rename(migrated)
    except FileNotFoundError:
        pass
    except OSError:
        # Content is safe in `.json` and the legacy name is no longer read: cosmetic only.
        log.warning("settings_legacy_jsonc_rename_failed path=%s", legacy)
        return
    log.info("settings_legacy_jsonc_migrated path=%s", legacy)


def _find_settings_file(directory: Path, scope: str = "project", *, migrate: bool = True) -> Path | None:
    """Find the settings file, optionally migrating a legacy `.jsonc` away first. Scope defaults to
    `project`: only the global callers opt into the weaker tracked-file refusal."""
    if migrate:
        _migrate_legacy_settings(directory, scope)
    for name in SETTINGS_FILENAMES:
        p = directory / name
        if p.is_file():
            log.debug("settings_file_found path=%s", p)
            return p
    log.debug("settings_file_not_found dir=%s", directory)
    return None


_KEYS_FILE = Path(__file__).resolve().parent.parent.parent / "settings-keys.json"


def _load_settings_keys() -> dict[str, Any]:
    return json.loads(_KEYS_FILE.read_text(encoding="utf-8"))


SETTINGS_KEYS: dict[str, Any] = _load_settings_keys()
SUPPORTED_KEYS = tuple(SETTINGS_KEYS.keys())
ENV_BY_KEY: dict[str, str] = {k: v["env"] for k, v in SETTINGS_KEYS.items() if isinstance(v.get("env"), str)}

SettingValue = bool | str | int | float | list[str] | dict[str, Any]

BOOL_TRUE = frozenset({"true", "1", "yes", "on"})
BOOL_FALSE = frozenset({"false", "0", "no", "off"})

REVIEW_LOOP_MAX_CYCLES_RE = re.compile(r"^(?:[1-9]|10)$")
PODMAN_MEMORY_RE = re.compile(r"^([1-9]\d*)(k|kb|kib|m|mb|mib|g|gb|gib)$", re.IGNORECASE)
_PODMAN_MEMORY_MULTIPLIERS = {"k": 1024, "m": 1024**2, "g": 1024**3}
_MIN_PODMAN_MEMORY_BYTES = 128 * 1024**2
_MAX_PODMAN_MEMORY_BYTES = 512 * 1024**3


def _parse_provider_model_spec(raw: str) -> str | None:
    """Validate and normalize an explicit ``provider/model-id`` string."""
    trimmed = raw.strip()
    if not trimmed or any(ch.isspace() for ch in trimmed):
        return None
    slash_idx = trimmed.find("/")
    if slash_idx <= 0 or slash_idx == len(trimmed) - 1:
        return None
    provider = trimmed[:slash_idx]
    model = trimmed[slash_idx + 1 :]
    if not provider or not model or model.startswith("/") or model.endswith("/"):
        return None
    return f"{provider}/{model}"


def _parse_string_list_items(key: str, raw_items: list[Any]) -> list[str] | None:
    """Normalize a ``string_list`` sequence (matching TypeScript lenient validation)."""
    if key == "backup_models":
        normalized: list[str] = []
        for entry in raw_items:
            if not isinstance(entry, str):
                continue
            spec = _parse_provider_model_spec(entry)
            if spec is not None:
                normalized.append(spec)
        rejected = len(raw_items) - len(normalized)
        if rejected:
            log.debug("settings: dropped %d invalid backup_models entrie(s)", rejected)
        if raw_items and not normalized:
            return None
        return normalized

    filtered = [e for e in raw_items if isinstance(e, str) and e]
    rejected = len(raw_items) - len(filtered)
    if rejected:
        log.debug("settings: dropped %d invalid string_list entrie(s) for %s", rejected, key)
    if raw_items and not filtered:
        return None
    return filtered


def _parse_podman_memory(raw: Any) -> str | None:
    """Parse Podman --memory size (e.g. '4g', '4gb', '4GiB', '8192m') within [128m, 512g]."""
    if not isinstance(raw, str):
        return None
    match = PODMAN_MEMORY_RE.match(raw.strip())
    if not match:
        return None
    amount = int(match.group(1), 10)
    unit = match.group(2)[0].lower()
    total_bytes = amount * _PODMAN_MEMORY_MULTIPLIERS[unit]
    if not (_MIN_PODMAN_MEMORY_BYTES <= total_bytes <= _MAX_PODMAN_MEMORY_BYTES):
        return None
    return f"{amount}{unit}"


def _default_resolve_repo_root(cwd: Path | None = None) -> Path:
    """Resolve main repo root via git-common-dir (matches TS resolveRepoRoot)."""
    try:
        return find_git_root(cwd)
    except RuntimeError:
        return Path(cwd) if cwd is not None else Path.cwd()


_resolve_repo_root = _default_resolve_repo_root


_PASSWD_HOME_LOOKUP_LOGGED = False


def _collect_home_stop_dirs() -> set[str]:
    """Collect canonical home directories so `~/.pi` is never treated as a project layer."""
    global _PASSWD_HOME_LOOKUP_LOGGED
    homes: set[str] = set()

    def _add(raw: str | os.PathLike[str] | None) -> None:
        if raw is None:
            return
        text = os.fspath(raw).strip()
        if not text:
            return
        homes.add(os.path.realpath(text))

    try:
        _add(Path.home())
    except RuntimeError:
        pass
    _add(os.environ.get("HOME"))
    try:
        import pwd
    except ImportError:
        pass
    else:
        if hasattr(os, "getuid"):
            try:
                _add(pwd.getpwuid(os.getuid()).pw_dir)
            except (KeyError, OSError) as exc:
                if not _PASSWD_HOME_LOOKUP_LOGGED:
                    _PASSWD_HOME_LOOKUP_LOGGED = True
                    log.warning("passwd_home_lookup_failed error=%s", exc)
    return homes


def _collect_ancestor_stop_sets() -> tuple[set[str], set[str]]:
    """Collect canonical (temp_stops, ceiling_stops) matching Node os.tmpdir() + /tmp + GIT_CEILING_DIRECTORIES."""
    temp_stops: set[str] = set()
    ceiling_stops: set[str] = set()

    def _add(target: set[str], raw: str | os.PathLike[str] | None) -> None:
        if raw is None:
            return
        text = os.fspath(raw).strip()
        if not text:
            return
        target.add(os.path.realpath(text))

    # Match Node os.tmpdir() selection exactly:
    # - POSIX: TMPDIR → TMP → TEMP → /tmp
    # - Windows: TEMP → TMP → tempfile.gettempdir()
    if os.name == "nt":
        selected_tmp = os.environ.get("TEMP") or os.environ.get("TMP") or tempfile.gettempdir()
    else:
        selected_tmp = os.environ.get("TMPDIR") or os.environ.get("TMP") or os.environ.get("TEMP") or "/tmp"
    _add(temp_stops, selected_tmp)
    _add(temp_stops, "/tmp")

    raw_ceiling = os.environ.get("GIT_CEILING_DIRECTORIES")
    if raw_ceiling:
        for entry in raw_ceiling.split(os.pathsep):
            trimmed = entry.strip()
            if trimmed and os.path.isabs(trimmed):
                _add(ceiling_stops, trimmed)

    return temp_stops, ceiling_stops


def _is_strict_ancestor_dir(ancestor: Path, descendant: Path) -> bool:
    """True when canonical `ancestor` is a strict parent/ancestor of canonical `descendant`."""
    try:
        rel = os.path.relpath(str(descendant), str(ancestor))
    except ValueError:
        return False
    return rel not in ("", ".") and rel != ".." and not rel.startswith(f"..{os.sep}") and not os.path.isabs(rel)


def _classify_stop_dir(
    directory: Path,
    home_stops: set[str],
    temp_stops: set[str],
    ceiling_stops: set[str],
) -> tuple[str, Path] | None:
    key = str(directory)
    if key in home_stops:
        return ("home", directory)
    if directory.name == ".pi":
        return ("dot_pi", directory)
    if directory.parent == directory:
        return ("fs_root", directory)
    if key in ceiling_stops:
        return ("ceiling", directory)
    if key in temp_stops:
        return ("temp", directory)
    return None


def _walk_bounded_up(
    start_real: Path,
    home_stops: set[str],
    temp_stops: set[str],
    ceiling_stops: set[str],
    visited: set[str],
    roots: list[Path],
    first_entry: Path | None = None,
    *,
    allow_start_at_stop: bool = False,
) -> tuple[str, Path | None]:
    start_stop = _classify_stop_dir(start_real, home_stops, temp_stops, ceiling_stops)
    if start_stop is not None:
        if allow_start_at_stop and start_stop[0] not in ("home", "dot_pi", "fs_root"):
            if str(start_real) not in visited:
                visited.add(str(start_real))
                roots.append(first_entry if first_entry is not None else start_real)
        return start_stop

    if str(start_real) not in visited:
        visited.add(str(start_real))
        roots.append(first_entry if first_entry is not None else start_real)

    current = start_real
    while True:
        parent = current.parent
        if parent == current:
            return ("fs_root", parent)
        parent_stop = _classify_stop_dir(parent, home_stops, temp_stops, ceiling_stops)
        if parent_stop is not None:
            return parent_stop
        if str(parent) not in visited:
            visited.add(str(parent))
            roots.append(parent)
        current = parent


def _enclosing_dot_pi_dir(directory: Path) -> Path | None:
    current = directory
    while True:
        parent = current.parent
        if parent == current:
            return None
        if parent.name == ".pi":
            return parent
        current = parent


def _crosses_enclosing_isolation_boundary(
    real_start: Path,
    real_main: Path,
    temp_stops: set[str],
    ceiling_stops: set[str],
) -> bool:
    dot_pi = _enclosing_dot_pi_dir(real_start)
    if dot_pi is not None and not _is_strict_ancestor_dir(dot_pi, real_main):
        return True
    for ceiling in ceiling_stops:
        c_path = Path(ceiling)
        if _is_strict_ancestor_dir(c_path, real_start) and not _is_strict_ancestor_dir(c_path, real_main):
            return True
    for temp_stop in temp_stops:
        t_path = Path(temp_stop)
        if _is_strict_ancestor_dir(t_path, real_start) and not _is_strict_ancestor_dir(t_path, real_main):
            return True
    return False


def _resolve_project_settings_roots(
    cwd: Path | None = None,
    *,
    repo_root: Path | None = None,
) -> list[Path]:
    """Return ordered directories bottom-to-top from canonical `cwd` itself, with bounded worktree fallback."""
    custom_resolver = _resolve_repo_root is not _default_resolve_repo_root
    if custom_resolver:
        start_dir = repo_root if repo_root is not None else _resolve_repo_root(cwd)
    else:
        start_dir = Path(cwd) if cwd is not None else Path.cwd()
    real_start = Path(os.path.realpath(start_dir))

    home_stops = _collect_home_stop_dirs()
    temp_stops, ceiling_stops = _collect_ancestor_stop_sets()
    roots: list[Path] = []
    visited: set[str] = set()

    _walk_bounded_up(
        real_start,
        home_stops,
        temp_stops,
        ceiling_stops,
        visited,
        roots,
        first_entry=start_dir,
        allow_start_at_stop=custom_resolver,
    )

    if not custom_resolver and roots:
        try:
            main_root = find_git_root(cwd)
        except RuntimeError:
            main_root = None

        if main_root is not None:
            real_main = Path(os.path.realpath(main_root))
            if (
                str(real_main) not in visited
                and not _is_strict_ancestor_dir(real_main, real_start)
                and not _crosses_enclosing_isolation_boundary(real_start, real_main, temp_stops, ceiling_stops)
            ):
                _walk_bounded_up(real_main, home_stops, temp_stops, ceiling_stops, visited, roots)

    return roots


def _is_number(value: Any) -> bool:
    """True for int/float, excluding bool (bool is a subclass of int)."""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _parse_review_loop_max_cycles(raw: Any) -> int | None:
    """Parse review_loop_max_cycles: integer 1-10 or digit string '1'-'10' only."""
    if _is_number(raw):
        if isinstance(raw, float) and not raw.is_integer():
            return None
        n = int(raw)
        return n if 1 <= n <= 10 else None
    if isinstance(raw, str):
        trimmed = raw.strip()
        if not REVIEW_LOOP_MAX_CYCLES_RE.match(trimmed):
            return None
        return int(trimmed)
    return None


_MISSING = object()
THINKING_LEVELS: tuple[str, ...] = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
_THINKING_LEVELS_SET: frozenset[str] = frozenset(THINKING_LEVELS)


def _parse_agent_overrides(raw: Any) -> dict[str, Any] | None:
    """Parse agent_overrides nested object. Invalid → None."""
    if not isinstance(raw, dict):
        return None
    overrides: dict[str, Any] = {}
    for name, val in raw.items():
        if not isinstance(val, dict):
            continue
        entry: dict[str, str | None] = {}
        provider = val.get("provider", _MISSING)
        if provider is None:
            entry["provider"] = None
        elif isinstance(provider, str):
            trimmed = provider.strip()
            if trimmed:
                entry["provider"] = trimmed
        model = val.get("model", _MISSING)
        if model is None:
            entry["model"] = None
        elif isinstance(model, str):
            trimmed = model.strip()
            if trimmed:
                entry["model"] = trimmed
        thinking = val.get("thinking", _MISSING)
        if thinking is None:
            entry["thinking"] = None
        elif isinstance(thinking, str):
            trimmed = thinking.strip()
            if trimmed in _THINKING_LEVELS_SET:
                entry["thinking"] = trimmed
            else:
                log.warning("agent_overrides_invalid_thinking_dropped agent=%s thinking=%r", name, trimmed)
        elif thinking is not _MISSING:
            log.warning("agent_overrides_invalid_thinking_dropped agent=%s type=%s", name, type(thinking).__name__)
        if entry:
            overrides[str(name)] = entry
    return overrides if overrides else None


_TOOL_PERMISSION_ACTIONS = frozenset({"allow", "ask", "deny"})


def _normalize_tool_permission_action(val: Any) -> str | None:
    if not isinstance(val, str):
        return None
    normalized = val.strip().lower()
    return normalized if normalized in _TOOL_PERMISSION_ACTIONS else None


def _parse_tool_permissions(raw: Any) -> dict[str, Any] | None:
    """Parse tool_permissions rule object. Invalid top-level → None; invalid entry actions fail closed to 'deny'."""
    if not isinstance(raw, dict):
        log.warning("tool_permissions_invalid_type type=%s", type(raw).__name__)
        return None
    if not raw:
        return {}
    rules: dict[str, Any] = {}
    for selector, val in raw.items():
        if not isinstance(selector, str) or not selector.strip():
            log.warning("tool_permissions_empty_selector_dropped")
            continue
        sel = selector.strip()
        action = _normalize_tool_permission_action(val)
        if action is not None:
            rules[sel] = action
        elif isinstance(val, dict):
            nested: dict[str, str] = {}
            for pattern_raw, act_raw in val.items():
                if not isinstance(pattern_raw, str) or not pattern_raw.strip():
                    log.warning("tool_permissions_empty_host_pattern_dropped selector=%s", sel)
                    continue
                pattern = pattern_raw.strip()
                nested_action = _normalize_tool_permission_action(act_raw)
                if nested_action is None:
                    log.warning(
                        "tool_permissions_invalid_action_fail_closed selector=%s pattern=%s",
                        sel,
                        pattern,
                    )
                    nested[pattern] = "deny"
                else:
                    nested[pattern] = nested_action
            if nested:
                rules[sel] = nested
        else:
            log.warning("tool_permissions_invalid_action_fail_closed selector=%s", sel)
            rules[sel] = "deny"
    return rules if rules else None


_BIND_ADDRESS_KEYS = frozenset({"pidash_bind", "pidiff_bind", "statuspage_bind"})


def _parse_bind_address(raw: Any) -> str | None:
    """Validate and normalize IPv4/IPv6/wildcard bind address (matches TS parseBindAddress)."""
    if not isinstance(raw, str):
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        return None
    trimmed = raw.strip()
    if not trimmed or any(ch.isspace() for ch in trimmed):
        return None
    if trimmed.startswith("[") or trimmed.endswith("]"):
        if not (trimmed.startswith("[") and trimmed.endswith("]")):
            return None
        inner = trimmed[1:-1]
        if not inner or "%" in inner:
            return None
        try:
            addr = ipaddress.ip_address(inner)
        except ValueError:
            return None
        return inner if addr.version == 6 else None
    if "%" in trimmed:
        return None
    try:
        ipaddress.ip_address(trimmed)
    except ValueError:
        return None
    return trimmed


def _coerce_file_value(key: str, meta: dict[str, Any], raw: dict[str, Any]) -> Any | None:
    """Validate one settings-file value from JSON type metadata. Invalid → None."""
    if key not in raw:
        return None
    value = raw[key]
    typ = meta["type"]

    if typ in ("bool", "bool_enable"):
        return value if isinstance(value, bool) else None
    if typ == "bool_or_string":
        return value if isinstance(value, (bool, str)) else None
    if typ == "int":
        if meta.get("strict_digits"):
            return _parse_review_loop_max_cycles(value)
        if isinstance(value, int) and not isinstance(value, bool):
            if meta.get("allow_zero") and value == 0:
                return 0
            min_val = meta.get("min", 0)
            max_val = meta.get("max", 2**53)
            return value if min_val <= value <= max_val else None
        return None
    if typ == "number":
        if _is_number(value) and math.isfinite(value):
            return value
        return None
    if typ == "port":
        min_port = meta.get("min", 0)
        if isinstance(value, int) and not isinstance(value, bool) and min_port <= value <= 65535:
            return value
        return None
    if typ == "string":
        if isinstance(value, str):
            trimmed = value.strip()
            if key == "coms_peer_sandbox_memory":
                return _parse_podman_memory(trimmed)
            if key in _BIND_ADDRESS_KEYS:
                return _parse_bind_address(trimmed)
            enum_vals = meta.get("enum")
            if isinstance(enum_vals, list) and enum_vals and trimmed not in enum_vals:
                return None
            return trimmed
        return None
    if typ == "agent_overrides":
        return _parse_agent_overrides(value)
    if typ == "tool_permissions":
        return _parse_tool_permissions(value)
    if typ == "string_list":
        if isinstance(value, list):
            return _parse_string_list_items(key, value)
        return None
    return None


def _read_settings_raw(path: Path) -> dict[str, Any] | None:
    """Read and parse a settings file as JSON, falling back to stripping JSONC comments."""
    if not path.is_file():
        return None
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        log.debug("settings_file_read_failed path=%s", path, exc_info=True)
        return None
    try:
        raw = json.loads(text)
    except json.JSONDecodeError:
        try:
            raw = json.loads(_strip_json_comments(text))
        except (ValueError, RecursionError, MemoryError) as exc:
            # Log path and error class only — exception args and tracebacks can contain settings values.
            log.debug("settings_file_parse_failed path=%s error=%s", path, type(exc).__name__)
            return None
    except (ValueError, RecursionError, MemoryError) as exc:
        # Log path and error class only — exception args and tracebacks can contain settings values.
        log.debug("settings_file_parse_failed path=%s error=%s", path, type(exc).__name__)
        return None
    return raw if isinstance(raw, dict) else None


def _coerce_settings_dict(raw: dict[str, Any]) -> dict[str, Any]:
    """Validate and coerce raw JSON dict entries against SETTINGS_KEYS."""
    result: dict[str, Any] = {}
    for key, meta in SETTINGS_KEYS.items():
        coerced = _coerce_file_value(key, meta, raw)
        if coerced is not None:
            result[key] = coerced
    return result


def _load_settings_file(path: Path) -> dict[str, Any]:
    """Load and validate a settings JSON file (matches TS parseSettingsFile). Missing/invalid → {}."""
    raw = _read_settings_raw(path)
    return _coerce_settings_dict(raw) if raw is not None else {}


def _parse_bool_env(name: str, default: bool = False) -> bool | None:
    """Parse bool env: true/1/yes/on → True; false/0/no/off → False; invalid → warn and None."""
    val = os.environ.get(name)
    if val is None or val == "":
        return None
    lower = val.strip().lower()
    if lower in BOOL_TRUE:
        return True
    if lower in BOOL_FALSE:
        return False
    log.warning("settings_bool_env_invalid env=%s value=%r fallback=%s", name, val[:32], default)
    return None


def _parse_enable_env(name: str) -> bool | None:
    """Parse PI_*_ENABLE: false/0/no/off → False; any other set value → True; unset → None."""
    val = os.environ.get(name)
    if val is None or val == "":
        return None
    if val.lower() in BOOL_FALSE:
        return False
    return True


def _parse_commit_trailer_env(name: str = "PI_COMMIT_TRAILER") -> bool | str | None:
    """Parse commit_trailer env: bool strings → bool, else trailer name string."""
    val = os.environ.get(name)
    if val is None or val == "":
        return None
    lower = val.lower()
    if lower in BOOL_TRUE:
        return True
    if lower in BOOL_FALSE:
        return False
    return val


def _parse_num_env(name: str) -> float | None:
    """Parse float env; invalid/unset → None."""
    val = os.environ.get(name)
    if val is None or val == "":
        return None
    try:
        n = float(val)
    except ValueError:
        return None
    return n if math.isfinite(n) else None


def _parse_port_env(name: str, min_port: int = 0) -> int | None:
    """Parse port env min_port-65535; invalid/unset → None."""
    val = os.environ.get(name)
    if val is None or val == "":
        return None
    try:
        trimmed = val.strip()
        if not re.fullmatch(r"\d+", trimmed):
            return None
        port = int(trimmed, 10)
    except ValueError:
        return None
    return port if min_port <= port <= 65535 else None


def _parse_review_loop_max_cycles_env(name: str) -> int | None:
    """Parse PI_REVIEW_LOOP_MAX_CYCLES — digit string '1'-'10' only."""
    val = os.environ.get(name)
    if val is None or val == "":
        return None
    return _parse_review_loop_max_cycles(val)


def _default_value(meta: dict[str, Any]) -> SettingValue:
    """Return a fresh copy of the schema default for one setting."""
    typ = meta["type"]
    default: SettingValue = meta["default"]
    if typ == "string_list":
        return list(default) if isinstance(default, list) else []
    if typ in ("agent_overrides", "tool_permissions"):
        return dict(default) if isinstance(default, dict) else {}
    return default


def _resolve_env(key: str, meta: dict[str, Any]) -> SettingValue | None:
    """Resolve the validated environment-variable value for one key, or None when unset/invalid."""
    typ = meta["type"]
    default: SettingValue = meta["default"]
    env_name: str | None = meta.get("env")

    if typ == "bool_or_string":
        return _parse_commit_trailer_env(env_name or "PI_COMMIT_TRAILER")

    if typ == "bool_enable":
        if env_name is not None:
            return _parse_enable_env(env_name)
        return None

    if typ == "bool":
        if env_name is not None:
            return _parse_bool_env(env_name, default=bool(default))
        return None

    if typ == "int" and meta.get("strict_digits"):
        if env_name is not None:
            return _parse_review_loop_max_cycles_env(env_name)
        return None

    if typ == "int":
        if env_name is not None:
            env_val = os.environ.get(env_name)
            if env_val is not None and env_val != "":
                if not re.fullmatch(r"-?\d+", env_val.strip()):
                    return None
                try:
                    n = int(env_val.strip(), 10)
                except (ValueError, TypeError):
                    return None
                if meta.get("allow_zero") and n == 0:
                    return 0
                min_val = meta.get("min", 0)
                max_val = meta.get("max", 2**53)
                if min_val <= n <= max_val:
                    return n
        return None

    if typ == "number":
        if env_name is not None:
            return _parse_num_env(env_name)
        return None

    if typ == "port":
        if env_name is not None:
            return _parse_port_env(env_name, meta.get("min", 0))
        return None

    if typ == "string":
        if env_name is not None:
            env = os.environ.get(env_name)
            if env is not None and env != "":
                trimmed = env.strip()
                if key == "coms_peer_sandbox_memory":
                    return _parse_podman_memory(trimmed)
                if key in _BIND_ADDRESS_KEYS:
                    return _parse_bind_address(trimmed)
                enum_vals = meta.get("enum")
                if isinstance(enum_vals, list) and enum_vals and trimmed not in enum_vals:
                    return None
                return trimmed
        return None

    if typ == "string_list":
        if env_name is not None:
            env = os.environ.get(env_name)
            if env is not None and env.strip() != "":
                trimmed = env.strip()
                items: list[Any] | None = None
                if trimmed.startswith("["):
                    try:
                        parsed = json.loads(trimmed)
                        if isinstance(parsed, list):
                            items = parsed
                    except json.JSONDecodeError:
                        items = None
                if items is None:
                    items = [part.strip() for part in trimmed.split(",") if part.strip()]
                return _parse_string_list_items(key, items)
        return None

    return None


@dataclass(slots=True)
class _SettingsContext:
    root: Path
    project_path: Path
    project: dict[str, Any]
    global_settings: dict[str, Any]
    project_layers: tuple[tuple[Path, dict[str, Any]], ...]
    repo_root: Path
    repo_project_path: Path
    repo_project: dict[str, Any]
    _repo_project_trusted: bool | None = None


def _load_settings_context(cwd: Path | None = None) -> _SettingsContext:
    """Resolve repo root and load project/global settings (including bounded ancestors) in a single pass."""
    global_path = _find_settings_file(Path.home() / ".pi", scope="global") or (
        Path.home() / ".pi" / SETTINGS_FILENAMES[0]
    )
    global_real = os.path.realpath(global_path)

    repo_root = _resolve_repo_root(cwd)
    repo_root_real = os.path.realpath(repo_root)
    roots = _resolve_project_settings_roots(cwd, repo_root=repo_root)
    root = roots[0] if roots else repo_root
    pi_dir = root / ".pi"
    project_path = _find_settings_file(pi_dir) or (pi_dir / SETTINGS_FILENAMES[0])
    project_raw = _read_settings_raw(project_path) if roots and os.path.realpath(project_path) != global_real else None
    project = _coerce_settings_dict(project_raw) if project_raw is not None else {}

    repo_project_loaded = False
    repo_project_path = repo_root / ".pi" / SETTINGS_FILENAMES[0]
    repo_project: dict[str, Any] = {}

    project_layers: list[tuple[Path, dict[str, Any]]] = []
    if roots:
        own_repo_root_real = (
            repo_root_real if len(roots) > 1 and _resolve_repo_root is _default_resolve_repo_root else ""
        )
        if os.path.realpath(project_path) != global_real:
            project_layers.append((project_path, project))
        if os.path.realpath(root) == repo_root_real:
            repo_project_loaded = True
            repo_project_path = project_path
            repo_project = project
        for anc_root in roots[1:]:
            is_own_repo = os.path.realpath(anc_root) == repo_root_real
            allow_migrate = bool(own_repo_root_real) and is_own_repo
            anc_path = _find_settings_file(anc_root / ".pi", migrate=allow_migrate)
            if anc_path is None:
                if is_own_repo:
                    repo_project_loaded = True
                    repo_project_path = repo_root / ".pi" / SETTINGS_FILENAMES[0]
                    repo_project = {}
                continue
            if os.path.realpath(anc_path) == global_real:
                if is_own_repo:
                    repo_project_loaded = True
                    repo_project_path = anc_path
                    repo_project = {}
                continue
            anc_raw = _read_settings_raw(anc_path)
            anc_dict = _coerce_settings_dict(anc_raw) if anc_raw is not None else {}
            project_layers.append((anc_path, anc_dict))
            if is_own_repo:
                repo_project_loaded = True
                repo_project_path = anc_path
                repo_project = anc_dict
    else:
        repo_project_loaded = True
        repo_project_path = project_path
        if os.path.realpath(project_path) != global_real:
            repo_raw = _read_settings_raw(project_path)
            repo_project = _coerce_settings_dict(repo_raw) if repo_raw is not None else {}

    if not repo_project_loaded:
        repo_pi_dir = repo_root / ".pi"
        if os.path.realpath(repo_pi_dir) != os.path.realpath(global_path.parent):
            repo_project_path = _find_settings_file(repo_pi_dir) or (repo_pi_dir / SETTINGS_FILENAMES[0])
            if os.path.realpath(repo_project_path) != global_real:
                repo_raw = _read_settings_raw(repo_project_path)
                repo_project = _coerce_settings_dict(repo_raw) if repo_raw is not None else {}

    global_settings = _load_settings_file(global_path)
    return _SettingsContext(
        root=root,
        project_path=project_path,
        project=project,
        global_settings=global_settings,
        project_layers=tuple(project_layers),
        repo_root=repo_root,
        repo_project_path=repo_project_path,
        repo_project=repo_project,
    )


def _extract_file_value(source: dict[str, Any], key: str, meta: dict[str, Any]) -> SettingValue | None:
    """Return a validated value for `key` from one parsed settings dict, or None when absent/invalid."""
    if key not in source:
        return None
    typ = meta["type"]
    value = source[key]
    if typ == "port":
        min_port = meta.get("min", 0)
        if isinstance(value, int) and not isinstance(value, bool) and min_port <= value <= 65535:
            return value
        return None
    if typ in ("agent_overrides", "tool_permissions"):
        return value if isinstance(value, dict) else {}
    if typ == "string":
        return value if isinstance(value, str) else ""
    return value


_OUTSIDE_CWD_MODE_RANK: dict[str, int] = {"allow": 0, "ask": 1, "deny": 2}

_TRUST_GATED_UNION_LIST_KEYS: frozenset[str] = frozenset({
    "outside_cwd_allowlist",
    "outside_symlinks_cwd_allowlist",
    "dangerous_command_allowlist",
})
_UNCONDITIONAL_UNION_LIST_KEYS: frozenset[str] = frozenset({"restricted_folders"})
_UNIONED_SECURITY_LIST_KEYS: frozenset[str] = _TRUST_GATED_UNION_LIST_KEYS | _UNCONDITIONAL_UNION_LIST_KEYS


def _extract_string_list_entries(raw: Any, *, trim: bool) -> list[str]:
    """Extract normalized non-empty string entries from a validated string_list setting."""
    if not isinstance(raw, list):
        return []
    entries: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        normalized = item.strip() if trim else item
        if normalized:
            entries.append(normalized)
    return entries


def _is_symlink_lstat(path: Path) -> bool:
    """True when `path` itself is a symlink (checked without following via `os.lstat`)."""
    try:
        return stat.S_ISLNK(os.lstat(path).st_mode)
    except OSError:
        return False


def _is_project_settings_trusted(repo_root: Path, settings_path: Path) -> bool:
    """True only when `settings_path` and its `.pi` dir are non-symlinked and untracked by git.

    Matches TypeScript `projectSettingsTrust(cwd) === "untracked"`: fails closed on symlinks,
    tracked files (exit 0), or any git error other than exit 1 / exit 128 "not a git repository".
    """
    if _is_symlink_lstat(settings_path.parent) or _is_symlink_lstat(settings_path):
        log.warning("settings_project_allowlist_symlink_refused path=%s", settings_path)
        return False

    git_cwd = settings_path.parent if settings_path.parent.is_dir() else repo_root
    if not git_cwd.is_dir():
        log.warning("settings_project_allowlist_git_check_failed path=%s fallback=untrusted", settings_path)
        return False

    try:
        result = subprocess.run(
            ["git", "ls-files", "--error-unmatch", "--", str(settings_path)],
            cwd=str(git_cwd),
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        log.warning("settings_project_allowlist_git_check_failed path=%s fallback=untrusted", settings_path)
        return False

    if result.returncode == 1:
        return True
    if result.returncode == 128 and "not a git repository" in (result.stderr or "").lower():
        return True
    if result.returncode == 0:
        log.warning("settings_project_allowlist_tracked_refused path=%s", settings_path)
        return False
    log.warning(
        "settings_project_allowlist_git_check_failed path=%s returncode=%d fallback=untrusted",
        settings_path,
        result.returncode,
    )
    return False


def _is_repo_project_trusted(ctx: _SettingsContext) -> bool:
    """Lazily compute and memoize the project settings trust verdict for one `_SettingsContext`."""
    if ctx._repo_project_trusted is None:
        ctx._repo_project_trusted = _is_project_settings_trusted(ctx.repo_root, ctx.repo_project_path)
    return ctx._repo_project_trusted


def _resolve_unioned_security_list(key: str, ctx: _SettingsContext) -> list[str]:
    """Resolve one of the 4 unioned security `string_list` keys (matching TS `resolveUnionedSecurityList`)."""
    trim = key != "dangerous_command_allowlist"
    global_entries = _extract_string_list_entries(ctx.global_settings.get(key), trim=trim)
    raw_project_entries = _extract_string_list_entries(ctx.repo_project.get(key), trim=trim)

    if key in _UNCONDITIONAL_UNION_LIST_KEYS:
        project_trusted = True
        project_entries = raw_project_entries
    elif raw_project_entries:
        project_trusted = _is_repo_project_trusted(ctx)
        project_entries = raw_project_entries if project_trusted else []
    else:
        project_trusted = False
        project_entries = []

    seen: set[str] = set()
    combined: list[str] = []
    for entry in (*global_entries, *project_entries):
        if entry in seen:
            continue
        seen.add(entry)
        combined.append(entry)

    log.debug(
        "settings_unioned_security_list key=%s count=%d project_trusted=%s global_count=%d project_count=%d",
        key,
        len(combined),
        project_trusted,
        len(global_entries),
        len(project_entries),
    )
    return combined


def _resolve_outside_cwd_access(ctx: _SettingsContext) -> str:
    """Resolve `outside_cwd_access` using most-restrictive-wins precedence (deny > ask > allow)."""
    meta = SETTINGS_KEYS["outside_cwd_access"]
    env_val = _resolve_env("outside_cwd_access", meta)
    if isinstance(env_val, str) and env_val in _OUTSIDE_CWD_MODE_RANK:
        effective = env_val
    else:
        global_val = _extract_file_value(ctx.global_settings, "outside_cwd_access", meta)
        g_mode = global_val if isinstance(global_val, str) and global_val in _OUTSIDE_CWD_MODE_RANK else "allow"
        p_mode = "allow"
        winning_path: Path | None = None
        winning_idx = -1
        for idx, (layer_path, layer_dict) in enumerate(ctx.project_layers):
            layer_val = _extract_file_value(layer_dict, "outside_cwd_access", meta)
            if not (isinstance(layer_val, str) and layer_val in _OUTSIDE_CWD_MODE_RANK):
                continue
            if winning_idx == -1 or _OUTSIDE_CWD_MODE_RANK[layer_val] > _OUTSIDE_CWD_MODE_RANK[p_mode]:
                p_mode = layer_val
                winning_path = layer_path
                winning_idx = idx
        global_wins = (
            isinstance(global_val, str)
            and global_val in _OUTSIDE_CWD_MODE_RANK
            and global_val != "allow"
            and _OUTSIDE_CWD_MODE_RANK[g_mode] >= _OUTSIDE_CWD_MODE_RANK[p_mode]
        )
        if not global_wins and winning_idx > 0 and winning_path is not None:
            log.debug(
                "setting_inherited_from_ancestor key=outside_cwd_access cwd=%s inherited_from=%s",
                ctx.root,
                winning_path,
            )
        effective = g_mode if _OUTSIDE_CWD_MODE_RANK[g_mode] >= _OUTSIDE_CWD_MODE_RANK[p_mode] else p_mode
    if os.environ.get("PI_SUBAGENT_CHILD") == "1" or os.environ.get("PI_COMS_SUPERVISED_PEER") == "1":
        inherited = (os.environ.get("PI_CWD_BOUNDARY_MODE") or "").strip().lower()
        if (
            inherited in _OUTSIDE_CWD_MODE_RANK
            and _OUTSIDE_CWD_MODE_RANK[inherited] > _OUTSIDE_CWD_MODE_RANK[effective]
        ):
            effective = inherited
    return effective


def _resolve_key(key: str, ctx: _SettingsContext) -> SettingValue:
    """Resolve one setting: project (with bounded ancestors, skipped for global_only) → env → global → default.

    Special cases:
    - `outside_cwd_access` uses most-restrictive-wins (`deny > ask > allow`) so a project
      setting can never weaken a stricter global, ancestor, or env restriction.
    - Unioned security `string_list` keys (`outside_cwd_allowlist`,
      `outside_symlinks_cwd_allowlist`, `dangerous_command_allowlist`, `restricted_folders`)
      union global + immediate repo-root project entries (trust-gated for the 3 allowlists,
      unconditional for `restricted_folders`).
    """
    if key == "outside_cwd_access":
        return _resolve_outside_cwd_access(ctx)
    if key in _UNIONED_SECURITY_LIST_KEYS:
        return _resolve_unioned_security_list(key, ctx)

    meta = SETTINGS_KEYS[key]

    if not meta.get("global_only"):
        for idx, (layer_path, layer_dict) in enumerate(ctx.project_layers):
            project_val = _extract_file_value(layer_dict, key, meta)
            if project_val is not None:
                if idx > 0:
                    log.debug(
                        "setting_inherited_from_ancestor key=%s cwd=%s inherited_from=%s",
                        key,
                        ctx.root,
                        layer_path,
                    )
                return project_val

    env_val = _resolve_env(key, meta)
    if env_val is not None:
        return env_val

    global_val = _extract_file_value(ctx.global_settings, key, meta)
    if global_val is not None:
        return global_val

    return _default_value(meta)


def get_setting(key: str, cwd: Path | None = None) -> SettingValue:
    """Resolve one setting: project → env → global → default."""
    if key not in SETTINGS_KEYS:
        raise ValueError(f"Unknown settings key: {key}")
    ctx = _load_settings_context(cwd)
    return _resolve_key(key, ctx)


def get_settings(
    keys: tuple[str, ...] | list[str],
    cwd: Path | None = None,
) -> dict[str, SettingValue]:
    """Resolve multiple settings keys into a dict. Empty keys → all SUPPORTED_KEYS."""
    selected = list(keys) if keys else list(SUPPORTED_KEYS)
    unknown = [k for k in selected if k not in SETTINGS_KEYS]
    if unknown:
        raise ValueError(f"Unknown settings key(s): {', '.join(unknown)}")
    ctx = _load_settings_context(cwd)
    return {key: _resolve_key(key, ctx) for key in selected}


@click.group()
def settings() -> None:
    """Resolve pi-config project/global settings."""


@settings.command("get")
@click.argument("keys", nargs=-1)
def settings_get(keys: tuple[str, ...]) -> None:
    """Get resolved setting values as compact JSON.

    Resolution order matches TypeScript getSetting:
    project .pi/pi-config-settings.json → env → ~/.pi/pi-config-settings.json → default.

    Examples:

        myk-pi-tools settings get

        myk-pi-tools settings get dco commit_trailer use_worktrees

        myk-pi-tools settings get pidash_port trail_enable
    """
    try:
        result = get_settings(keys)
    except ValueError as exc:
        raise click.UsageError(str(exc)) from exc
    click.echo(json.dumps(result, separators=(",", ":")))
