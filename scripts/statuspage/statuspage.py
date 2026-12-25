#!/usr/bin/env python3
"""Generate a repo-agnostic PR & work status page: CI, Qodo, Stage, E2E, COMS peers, Open Issues.

Collects live data (GitHub checks, Qodo review status, local check records, git worktrees,
live COMS peers, open issues) and writes ``status.json`` plus a pre-rendered ``index.html``
atomically. Repo-specific settings live in optional ``<repo>/.pi/work-status.json``
(overridable with ``--config PATH``); every setting has a repo-agnostic default.

Usage:
    statuspage.py [--repo-path DIR] [--out DIR] [--config PATH] [--repo OWNER/NAME]
                  [--pr N ...] [--only N ...] [--skip-qodo] [--self-check]

Exit code is 0 even when an upstream source is unavailable: a status page that dies because one
lookup failed is worse than a page with a visible gap.
"""

from __future__ import annotations

import argparse
import fnmatch
import functools
import importlib.util
import json
import logging
import math
import os
import random
import re
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Generator, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from html import escape as html_escape
from pathlib import Path
from typing import Any, NamedTuple

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

log = logging.getLogger("statuspage")

NETWORK_MOUNTS_SCRIPT = Path(__file__).with_name("network_mounts.py")
_NETWORK_MOUNTS_MOD: Any | None = None


def _load_network_mounts_mod() -> Any:
    """Load and cache the sibling ``network_mounts.py`` module."""
    global _NETWORK_MOUNTS_MOD
    if _NETWORK_MOUNTS_MOD is None:
        existing = sys.modules.get("network_mounts") or sys.modules.get("_statuspage_network_mounts")
        if existing is not None and callable(getattr(existing, "find_network_mount", None)):
            _NETWORK_MOUNTS_MOD = existing
        else:
            spec = importlib.util.spec_from_file_location("_statuspage_network_mounts", NETWORK_MOUNTS_SCRIPT)
            if spec is None or spec.loader is None:
                raise ImportError(f"Unable to load network_mounts module from {NETWORK_MOUNTS_SCRIPT}")
            mod = importlib.util.module_from_spec(spec)
            sys.modules["_statuspage_network_mounts"] = mod
            spec.loader.exec_module(mod)
            _NETWORK_MOUNTS_MOD = mod
    return _NETWORK_MOUNTS_MOD


def _unavailable_network_mount(path: Path | str) -> Any | None:
    return _load_network_mounts_mod().find_network_mount(path)


def _safe_resolve_or_lexical(path: Path | str) -> Path:
    if _unavailable_network_mount(path) is not None:
        return Path(_load_network_mounts_mod().safe_lexical_path(path))
    return Path(path).expanduser().resolve()


SHARED_THEME_TOKENS_PATH = Path(__file__).resolve().parents[2] / "extensions" / "shared" / "ui" / "theme-tokens.css"


def load_shared_theme_css() -> str:
    """Load the canonical shared dark theme CSS tokens for inline embedding.

    Fails fast with ``FileNotFoundError`` when the bundled asset is missing or empty,
    matching how ``statuspage.html`` is loaded so the page never silently renders
    with unresolved CSS color variables.
    """
    if not SHARED_THEME_TOKENS_PATH.is_file():
        log.error("shared theme CSS asset missing at %s", SHARED_THEME_TOKENS_PATH)
        raise FileNotFoundError(f"Shared theme CSS not found: {SHARED_THEME_TOKENS_PATH}")
    css = SHARED_THEME_TOKENS_PATH.read_text(encoding="utf-8").strip()
    if not css:
        log.error("shared theme CSS asset is empty at %s", SHARED_THEME_TOKENS_PATH)
        raise ValueError(f"Shared theme CSS is empty: {SHARED_THEME_TOKENS_PATH}")
    log.debug("loaded shared theme CSS from %s (%d bytes)", SHARED_THEME_TOKENS_PATH, len(css))
    return css


STATUSPAGE_TEMPLATE_PATH = Path(__file__).with_name("statuspage.html")
_FAVICON_CONST_RE = re.compile(r"const\s+(STATUSPAGE_FAVICON_(?:BASE_SVG|READY_DOT))\s*=\s*'([^']+)';")


@functools.lru_cache(maxsize=1)
def _load_statuspage_favicon_parts() -> tuple[str, str]:
    """Read canonical SVG favicon markup once from ``statuspage.html`` (single source of truth)."""
    template = STATUSPAGE_TEMPLATE_PATH.read_text(encoding="utf-8")
    found = dict(_FAVICON_CONST_RE.findall(template))
    base_svg = found.get("STATUSPAGE_FAVICON_BASE_SVG", "")
    ready_dot = found.get("STATUSPAGE_FAVICON_READY_DOT", "")
    if not base_svg or not ready_dot:
        log.error("statuspage favicon constants missing from %s", STATUSPAGE_TEMPLATE_PATH)
        raise ValueError(f"Status Page favicon constants missing from {STATUSPAGE_TEMPLATE_PATH}")
    return base_svg, ready_dot


def statuspage_favicon_svg(has_ready: bool = False) -> str:
    """Return the Status Page SVG favicon, with a top-right green ready badge when ``has_ready``."""
    base_svg, ready_dot = _load_statuspage_favicon_parts()
    if not has_ready:
        return base_svg
    return base_svg.replace("</svg>", f"{ready_dot}</svg>")


def statuspage_favicon_data_uri(has_ready: bool = False) -> str:
    """Return an inline ``data:image/svg+xml,...`` URI for the Status Page favicon."""
    return "data:image/svg+xml," + urllib.parse.quote(statuspage_favicon_svg(has_ready), safe="-_.!~*'()")


OPEN = {"pending", "partial_implementation", "not_implemented", "focus_areas_edited"}

AI_REVIEWER_MODES = frozenset({"auto", "qodo", "coderabbit", "both", "off"})
_QODO_NON_EVIDENCE_STATUSES = frozenset({"", "none", "no_review", "no review", "not_found", "not_run"})
_QODO_BOT_LOGINS = frozenset({
    "qodo-code-review",
    "qodo-code-review[bot]",
    "qodo-merge-pro",
    "qodo-merge-pro[bot]",
    "qodo-merge",
    "qodo-merge[bot]",
})
E2E_GATE_MODES = frozenset({"auto", "required", "advisory", "off"})
GITHUB_BLOCKING_REVIEW_DECISIONS = frozenset({"CHANGES_REQUESTED", "REVIEW_REQUIRED"})
GITHUB_ALLOWED_MERGE_STATES = frozenset({"CLEAN", "HAS_HOOKS"})
GITHUB_BLOCKING_MERGE_STATES = frozenset({"BLOCKED", "DIRTY", "UNSTABLE", "UNKNOWN", "DRAFT"})
GITHUB_MERGE_GATE_CHECKS = frozenset({"can-be-merged", "verified"})

DEFAULT_HUMAN_GATED_CHECKS: tuple[str, ...] = ()
HUMAN_GATED_WHY: dict[str, str] = {
    "can-be-merged": "the aggregate gate over the required checks — it also needs the maintainer's approval",
    "verified": "a check only the maintainer can start",
}
HUMAN_GATED_NOTE: dict[str, str] = {
    "can-be-merged": "needs your approval",
    "verified": "only you can start it",
}

DEFAULT_E2E_SURFACE_RULES: dict[str, list[str]] = {
    "runtime_paths": [
        "pyproject.toml",
        "uv.lock",
        "package-lock.json",
        "Dockerfile",
        "entrypoint.sh",
        "docker-compose.yaml",
    ],
    "test_paths": [
        "tests/",
        "test/",
        "**/__tests__/**",
        "**/test/**",
        "*.test.*",
        "*.spec.*",
        "test_*.py",
        "*_test.py",
        "*_test.go",
    ],
    "doc_paths": [
        "docs/",
        "*.md",
        "README*",
        "LICENSE*",
        "*LICENSE*",
        "OWNERS",
        ".gitignore",
        ".dockerignore",
        ".ignore",
    ],
    "non_runtime_paths": [
        ".github/",
        ".pi/",
        "scripts/",
        "skills/",
        "examples/",
        "tox.toml",
        ".flake8",
        ".pre-commit-config.yaml",
        ".gitleaks.toml",
        ".markdownlint.yaml",
        ".coderabbit.yaml",
        ".pr_agent.toml",
        ".release-it.json",
        "renovate.json",
        "config.example.toml",
        ".env.example",
    ],
}

DEFAULT_CONFIG: dict[str, Any] = {
    "repo": "",
    "default_branch": "main",
    "strict_behind_blocks": False,
    "watched_checks": [],
    "required_checks": [],
    "human_gated_checks": list(DEFAULT_HUMAN_GATED_CHECKS),
    "ignored_checks": [],
    "e2e_surface_rules": DEFAULT_E2E_SURFACE_RULES,
    "ai_reviewer": "auto",
    "e2e_gate": "auto",
    "stage_branch": "auto",
    "qodo_enabled": True,
    "stage_enabled": "auto",
    "attention_enabled": "auto",
    "coms_enabled": True,
    "open_issues_enabled": True,
    "dev_server_probe": None,
}

E2E_TOKENS = frozenset({"pass", "fail", "blocked", "not-run", "out-of-scope"})
# Mirrors schemas/e2e-checks.schema.json — keep the two in step.
E2E_NAME_RE = re.compile(r"^[A-Z][0-9]+[a-z]? — .{8,}$")
E2E_OUTSTANDING = (("e2e_failed", "failed"), ("e2e_pending", "pending"), ("e2e_blocked", "blocked"))


def atomic_write_text(path: Path, content: str) -> None:
    """Write text atomically via a sibling temporary file + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as fh:
            tmp_path = Path(fh.name)
            fh.write(content)
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
        raise


DEFAULT_LOCK_TIMEOUT_SECONDS = 120.0
_LOCK_POLL_INTERVAL_SECONDS = 0.05
_MAX_FUTURE_CLOCK_SKEW = timedelta(seconds=5)


def _resolve_lock_timeout(timeout: float | None) -> float:
    """Resolve a finite, non-negative lock timeout from explicit argument or ``PI_STATUSPAGE_LOCK_TIMEOUT``."""
    if timeout is not None:
        parsed_arg = float(timeout)
        if math.isfinite(parsed_arg) and parsed_arg >= 0.0:
            return parsed_arg
        log.warning(
            "ignoring invalid lock timeout argument=%r; using default %.1fs", timeout, DEFAULT_LOCK_TIMEOUT_SECONDS
        )
        return DEFAULT_LOCK_TIMEOUT_SECONDS
    raw = os.environ.get("PI_STATUSPAGE_LOCK_TIMEOUT", "").strip()
    if raw:
        try:
            parsed = float(raw)
        except ValueError:
            log.warning("ignoring invalid PI_STATUSPAGE_LOCK_TIMEOUT=%r", raw)
        else:
            if math.isfinite(parsed) and parsed >= 0.0:
                return parsed
            log.warning("ignoring non-finite or negative PI_STATUSPAGE_LOCK_TIMEOUT=%r", raw)
    return DEFAULT_LOCK_TIMEOUT_SECONDS


@contextmanager
def _statuspage_lock(out_dir: Path, *, timeout: float | None = None) -> Generator[None]:
    """Serialize refreshes across processes for a given ``--out`` directory with bounded wait."""
    out_dir.mkdir(parents=True, exist_ok=True)
    lock_path = out_dir / ".statuspage.lock"
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(lock_path), flags, 0o600)
    effective_timeout = _resolve_lock_timeout(timeout)
    try:
        try:
            if hasattr(os, "fchmod"):
                os.fchmod(fd, 0o600)
            else:
                os.chmod(lock_path, 0o600)
        except OSError as exc:
            log.warning("chmod_statuspage_lock_failed path=%s error=%s", lock_path, exc)
        if fcntl is not None:
            wait_start = time.monotonic()
            logged_wait = False
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    elapsed = time.monotonic() - wait_start
                    if not logged_wait:
                        log.info(
                            "waiting for statuspage lock path=%s timeout=%.1fs",
                            lock_path,
                            effective_timeout,
                        )
                        logged_wait = True
                    if elapsed >= effective_timeout:
                        raise TimeoutError(
                            f"timed out after {effective_timeout:.1f}s waiting for statuspage lock {lock_path}"
                        ) from None
                    time.sleep(min(_LOCK_POLL_INTERVAL_SECONDS, max(0.0, effective_timeout - elapsed)))
            if logged_wait:
                log.info("acquired statuspage lock after %.2fs path=%s", time.monotonic() - wait_start, lock_path)
            else:
                log.debug("acquired statuspage lock path=%s", lock_path)
        try:
            yield
        finally:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_UN)
            log.debug("released statuspage lock path=%s", lock_path)
    finally:
        os.close(fd)


def _utc_now_iso() -> str:
    """Return the current UTC timestamp in microsecond-precision ISO-8601 format."""
    return datetime.now(UTC).isoformat(timespec="microseconds")


def _parse_iso_utc(raw: Any) -> datetime | None:
    """Parse an ISO-8601 timestamp string into a UTC-aware datetime, or None if invalid."""
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = f"{text[:-1]}+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


def _load_previous_status(status_path: Path, *, repo: str = "") -> dict[str, Any] | None:
    """Load the previous ``status.json`` snapshot when present, valid, and matching ``repo``."""
    if not status_path.is_file():
        return None
    try:
        loaded = json.loads(status_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        log.debug("previous status.json unreadable path=%s error=%s", status_path, exc)
        return None
    if not isinstance(loaded, dict):
        return None
    prev_repo = str(loaded.get("repo") or "").strip()
    if repo and prev_repo and prev_repo != repo:
        log.debug("ignoring previous status.json for different repo prev=%s current=%s", prev_repo, repo)
        return None
    return loaded


def _existing_status_timestamp(status_path: Path) -> tuple[datetime | None, str]:
    """Return the newest valid UTC timestamp across ``fetch_started_at`` and ``generated_at``."""
    if not status_path.is_file():
        return None, ""
    try:
        raw = json.loads(status_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return None, ""
    if not isinstance(raw, dict):
        return None, ""
    best_dt: datetime | None = None
    best_raw = ""
    for key in ("fetch_started_at", "generated_at"):
        val = raw.get(key)
        parsed = _parse_iso_utc(val)
        if parsed is not None and (best_dt is None or parsed > best_dt):
            best_dt = parsed
            best_raw = str(val).strip()
    return best_dt, best_raw


def _extract_author_login(raw_author: Any) -> str:
    """Normalize a GitHub PR author field (``{"login": "..."}`` or bare string) into a login."""
    if isinstance(raw_author, dict):
        return str(raw_author.get("login") or "").strip()
    return str(raw_author or "").strip()


def _current_gh_login(
    listed: Sequence[dict[str, Any]],
    fallback_reports: Sequence[dict[str, Any]] = (),
) -> str:
    """Resolve the authenticated GitHub login from ``listed``, ``gh api user``, or prior reports."""
    for item in listed:
        if isinstance(item, dict):
            login = _extract_author_login(item.get("author"))
            if login:
                return login
    user = gh_json(["api", "user"])
    if isinstance(user, dict):
        login = str(user.get("login") or "").strip()
        if login:
            return login
    for item in fallback_reports:
        if isinstance(item, dict):
            login = _extract_author_login(item.get("author"))
            if login:
                return login
    return ""


def _is_report_non_open(report: dict[str, Any]) -> bool:
    """Return True when a PR report explicitly shows a merged or closed state."""
    if str(report.get("merged_at") or "").strip():
        return True
    state = str(report.get("state") or "").strip().upper()
    return bool(state and state != "OPEN")


def _is_report_merged(report: dict[str, Any]) -> bool:
    """Return True when a PR report indicates the PR was merged."""
    if str(report.get("merged_at") or "").strip():
        return True
    return str(report.get("state") or "").strip().upper() == "MERGED"


def _merged_entry_from_report(report: dict[str, Any], repo: str) -> dict[str, Any]:
    """Convert a merged PR report into the schema expected by ``payload['merged']``."""
    number = report["number"]
    return {
        "number": number,
        "title": report.get("title") or "",
        "url": report.get("url") or (f"https://github.com/{repo}/pull/{number}" if repo else ""),
        "mergedAt": str(report.get("merged_at") or ""),
        "mergeCommit": report.get("merge_commit"),
    }


def run(cmd: list[str], timeout: int = 120, stdin: str | None = None, cwd: str | None = None) -> tuple[int, str, str]:
    """Run a command, returning (exit code, stdout, stderr). Never raises.

    stdout and stderr are kept apart on purpose: CLIs print human notices on stderr,
    and merging them turns valid JSON into garbage.
    """
    try:
        proc = subprocess.run(
            cmd,
            input=stdin,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired) as exc:
        return 1, "", f"{type(exc).__name__}: {exc}"
    return proc.returncode, proc.stdout or "", proc.stderr or ""


_GH_MAX_CONCURRENCY = 4
_GH_SEMAPHORE = threading.Semaphore(_GH_MAX_CONCURRENCY)
_GH_MAX_RETRIES = 2
_GH_CALL_TIMEOUT_S = 25
_GH_BACKOFF_BASE_S = 0.5
_GH_BACKOFF_CAP_S = 4.0
_GH_ERROR_MAX_CHARS = 180

_GH_TRANSIENT_RE = re.compile(
    r"(?:"
    r"secondary rate limit|api rate limit|rate limit(?:ed| exceeded)?|abuse detection|"
    r"http\s*403[^\n]*(?:rate|limit|abuse|secondary)|"
    r"(?:http|status)\s*429\b|too many requests|"
    r"(?:http|status)\s*5\d\d\b|bad gateway|service unavailable|"
    r"gateway timeout|internal server error|server error|something went wrong|"
    r"timeoutexpired|timed out|i/o timeout|deadline exceeded|\btimeout\b|"
    r"connection reset|connection refused|unexpected eof|tls handshake|"
    r"temporary failure|broken pipe|econnreset|network is unreachable"
    r")",
    re.IGNORECASE,
)


def _concise_gh_error(code: int, stderr: str, stdout: str = "") -> str:
    """Extract a single-line, bounded error reason from a failed ``gh`` invocation."""
    for stream in (stderr, stdout):
        for raw_line in stream.splitlines():
            line = " ".join(raw_line.split())
            if line:
                if len(line) > _GH_ERROR_MAX_CHARS:
                    return line[: _GH_ERROR_MAX_CHARS - 1] + "…"
                return line
    return f"gh exited with status {code}"


def _is_transient_gh_error(reason: str) -> bool:
    """Return True for transient GitHub/network/rate-limit failures worth retrying."""
    return bool(reason and _GH_TRANSIENT_RE.search(reason))


def _gh_backoff_delay(attempt: int) -> float:
    """Bounded exponential backoff with jitter for retry ``attempt`` (0-indexed)."""
    base = min(_GH_BACKOFF_CAP_S, _GH_BACKOFF_BASE_S * (2**attempt))
    return base + random.uniform(0.0, base * 0.5)


def _gh_json_result(
    args: list[str],
    cwd: str | None = None,
    *,
    max_retries: int = _GH_MAX_RETRIES,
    timeout: int = _GH_CALL_TIMEOUT_S,
) -> tuple[Any | None, str]:
    """Run ``gh <args>`` with bounded concurrency, per-attempt timeout, and transient retries.

    Returns ``(parsed_json, "")`` on success or ``(None, concise_reason)`` on failure.
    """
    attempts = max(1, max_retries + 1)
    cmd_label = " ".join(args[:3])
    reason = "gh command failed"
    for attempt in range(attempts):
        with _GH_SEMAPHORE:
            code, out, err = run(["gh", *args], timeout=timeout, cwd=cwd)
        if code == 0:
            try:
                return json.loads(out), ""
            except json.JSONDecodeError as exc:
                reason = f"invalid JSON from gh: {exc.msg}"
                log.warning("gh_json invalid JSON cmd=%s reason=%s", cmd_label, reason)
                return None, reason
        reason = _concise_gh_error(code, err, out)
        transient = _is_transient_gh_error(reason)
        if transient and attempt < attempts - 1:
            delay = _gh_backoff_delay(attempt)
            log.warning(
                "gh_json transient error cmd=%s attempt=%d/%d retry_in=%.2fs reason=%s",
                cmd_label,
                attempt + 1,
                attempts,
                delay,
                reason,
            )
            time.sleep(delay)
            continue
        log.warning(
            "gh_json failed cmd=%s attempts=%d transient=%s reason=%s",
            cmd_label,
            attempt + 1,
            transient,
            reason,
        )
        return None, reason
    return None, reason


def gh_json(args: list[str], cwd: str | None = None) -> Any | None:
    data, _reason = _gh_json_result(args, cwd=cwd)
    return data


# ``host[:port]/path``. Rejects ``@``, ``?`` and ``#``, so a remote URL that still has credentials never passes.
_REPO_ORIGIN_RE = re.compile(r"[a-z0-9.-]+(?::[0-9]{1,5})?(?:/[^\s/@:?#\\]+)+")


def repo_identity_from_remote_url(remote_url: str) -> str:
    """Repo identity from a Git remote URL: ``host/path``, without scheme, credentials, query, or ``.git``.

    Returns ``""`` for a local-path remote or any form that cannot be reduced safely. Mirrors
    ``repoIdentityFromRemoteUrl`` in ``extensions/orchestrator/git-helpers.ts`` (shared test cases).
    """
    raw = remote_url.strip()
    if "://" not in raw:
        scp = re.fullmatch(r"(?:[^/\s]*@)?([^@:/\s]{2,}):(.+)", raw)
        if not scp:
            return ""
        raw = f"ssh://{scp[1]}/{scp[2].lstrip('/')}"
    try:
        url = urllib.parse.urlsplit(raw)
        host = (url.hostname or "").lower()
        port = url.port
    except ValueError:
        return ""
    if url.scheme not in ("https", "http", "ssh", "git") or not host:
        return ""
    if host == "ssh.github.com":
        host = "github.com"
    # An SSH port says nothing about the repo; an HTTP port can be another server.
    if port is not None and port != {"https": 443, "http": 80}.get(url.scheme, port):
        host = f"{host}:{port}"
    path = re.sub(r"\.git$", "", url.path.strip("/"), flags=re.IGNORECASE)
    identity = f"{host}/{path}"
    return identity if len(identity) <= 512 and _REPO_ORIGIN_RE.fullmatch(identity) else ""


def repo_identity(repo_path: Path | str) -> str:
    """Identity of the ``origin`` remote of a local repo, or ``""``."""
    code, out, _ = run(["git", "-C", str(repo_path), "remote", "get-url", "origin"], timeout=15)
    return repo_identity_from_remote_url(out) if code == 0 else ""


def github_repo_from_identity(identity: str) -> str:
    """``OWNER/NAME`` when ``identity`` is a repo on github.com, else ``""``."""
    host, _, path = identity.partition("/")
    return path if host == "github.com" and path.count("/") == 1 else ""


class RemoteRepo(NamedTuple):
    """A repo on another machine. All of it comes from ``pi-ws-server``; its files are never read."""

    name: str
    machine: str
    origin: str
    session_ids: frozenset[str]
    worktrees: list[dict[str, Any]]

    @classmethod
    def from_json(cls, raw: dict[str, Any]) -> RemoteRepo:
        return cls(
            name=str(raw.get("name") or ""),
            machine=str(raw.get("machine") or ""),
            origin=str(raw.get("origin") or ""),
            session_ids=frozenset(str(s) for s in raw.get("session_ids") or []),
            worktrees=[wt for wt in raw.get("worktrees") or [] if isinstance(wt, dict) and wt.get("path")],
        )

    def worktrees_data(self) -> dict[str, Any]:
        """The worktrees in the shape of PiDash ``/api/worktrees``."""
        return {
            "isGitRepo": True,
            "worktrees": [
                {
                    "path": str(wt["path"]),
                    "name": str(wt["path"]).rstrip("/").rsplit("/", 1)[-1],
                    "branch": str(wt.get("branch") or ""),
                    "changedFiles": _non_neg_int(wt.get("changedFiles")),
                }
                for wt in self.worktrees
            ],
        }


def _repo_from_git_remote(repo_path: str) -> str:
    code, out, _ = run(["git", "-C", repo_path, "remote", "get-url", "origin"], timeout=15)
    if code != 0:
        return ""
    url = out.strip().removesuffix(".git")
    m = re.match(r"^git@[^:]+:(.+)$", url)
    if m:
        return m.group(1)
    m = re.match(r"^https?://[^/]+/(.+)$", url)
    if m:
        return m.group(1)
    return ""


def discover_repo(repo_path: str) -> str:
    """Auto-discover OWNER/NAME via gh repo view, falling back to git remote origin."""
    code, out, _ = run(
        ["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
        timeout=25,
        cwd=repo_path,
    )
    if code == 0 and out.strip() and "/" in out.strip():
        return out.strip()
    return _repo_from_git_remote(repo_path)


def _merge_surface_rules(raw: Any) -> dict[str, list[str]]:
    merged = {k: list(v) for k, v in DEFAULT_E2E_SURFACE_RULES.items()}
    if not isinstance(raw, dict):
        return merged
    for key in ("runtime_paths", "test_paths", "doc_paths", "non_runtime_paths"):
        if key in raw and isinstance(raw[key], list):
            merged[key] = [str(item) for item in raw[key] if str(item).strip()]
    return merged


def _strip_json_comments(text: str) -> str:
    """Drop ``//`` and ``/* */`` comments outside string literals."""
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
                break
            i = end + 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _read_json_object(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        raw = json.loads(_strip_json_comments(path.read_text(encoding="utf-8")))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        log.warning("ignoring invalid json file path=%s error=%s", path, exc)
        return {}


def _apply_statuspage_settings_file(resolved: dict[str, Any], settings_path: Path) -> None:
    raw = _read_json_object(settings_path)
    if not raw:
        return
    ai = _normalize_ai_reviewer_mode(raw.get("statuspage_ai_reviewer"))
    if ai:
        resolved["ai_reviewer"] = ai
    e2e = raw.get("statuspage_e2e_gate")
    if isinstance(e2e, str) and e2e.strip().lower() in E2E_GATE_MODES:
        resolved["e2e_gate"] = e2e.strip().lower()
    stage = raw.get("statuspage_stage_branch")
    if isinstance(stage, str) and stage.strip():
        resolved["stage_branch"] = stage.strip()
    req = raw.get("statuspage_required_checks")
    if isinstance(req, list):
        resolved["required_checks"] = [str(item).strip() for item in req if isinstance(item, str) and item.strip()]


def _load_pi_config_statuspage_settings(repo_path: str | Path) -> dict[str, Any]:
    """Read Layer 2 Status Page settings with precedence Project > Env > Global > Default."""
    resolved: dict[str, Any] = {}

    # Lowest of the three override layers: global ~/.pi/pi-config-settings.json.
    global_file = Path.home() / ".pi" / "pi-config-settings.json"
    _apply_statuspage_settings_file(resolved, global_file)

    # Middle layer: environment variables override global (matches project-settings.ts order: P > E > G > D).
    env_ai = _normalize_ai_reviewer_mode(os.environ.get("PI_STATUSPAGE_AI_REVIEWER"))
    if env_ai:
        resolved["ai_reviewer"] = env_ai
    env_e2e = (os.environ.get("PI_STATUSPAGE_E2E_GATE") or "").strip().lower()
    if env_e2e in E2E_GATE_MODES:
        resolved["e2e_gate"] = env_e2e
    env_stage = (os.environ.get("PI_STATUSPAGE_STAGE_BRANCH") or "").strip()
    if env_stage:
        resolved["stage_branch"] = env_stage

    # Highest layer: project .pi/pi-config-settings.json overrides both env and global.
    project_file = Path(repo_path) / ".pi" / "pi-config-settings.json"
    if _unavailable_network_mount(project_file) is None:
        _apply_statuspage_settings_file(resolved, project_file)

    return resolved


def load_config(repo_path: str | Path, config_path: str | Path | None = None) -> dict[str, Any]:
    """Load Layer 2 config from ``pi-config-settings.json`` and optional ``.pi/work-status.json``."""
    cfg: dict[str, Any] = {
        **DEFAULT_CONFIG,
        "watched_checks": list(DEFAULT_CONFIG["watched_checks"]),
        "required_checks": list(DEFAULT_CONFIG["required_checks"]),
        "human_gated_checks": list(DEFAULT_CONFIG["human_gated_checks"]),
        "ignored_checks": list(DEFAULT_CONFIG["ignored_checks"]),
        "e2e_surface_rules": _merge_surface_rules(None),
    }

    pi_settings = _load_pi_config_statuspage_settings(repo_path)
    cfg.update(pi_settings)

    chosen = Path(config_path) if config_path else (Path(repo_path) / ".pi" / "work-status.json")
    if _unavailable_network_mount(chosen) is not None:
        log.warning("network_mount_unavailable action=skip_config path=%s", chosen)
    elif chosen.is_file():
        try:
            raw = json.loads(chosen.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            log.warning("ignoring invalid config path=%s error=%s", chosen, exc)
            print(f"statuspage: ignoring invalid config {chosen}: {exc}", file=sys.stderr)
            raw = {}
        if isinstance(raw, dict):
            for key in (
                "repo",
                "default_branch",
                "strict_behind_blocks",
                "qodo_enabled",
                "e2e_required",
                "stage_enabled",
                "attention_enabled",
                "coms_enabled",
                "open_issues_enabled",
                "dev_server_probe",
            ):
                if key in raw:
                    cfg[key] = raw[key]
            # Legacy work-status.json flags map cleanly onto Layer 2 settings when not explicitly overridden.
            raw_ai_mode = _normalize_ai_reviewer_mode(raw.get("ai_reviewer"))
            if raw_ai_mode:
                cfg["ai_reviewer"] = raw_ai_mode
            elif "qodo_enabled" in raw and "ai_reviewer" not in pi_settings:
                cfg["ai_reviewer"] = "qodo" if raw["qodo_enabled"] else "off"

            if "e2e_gate" in raw and str(raw["e2e_gate"]).strip().lower() in E2E_GATE_MODES:
                cfg["e2e_gate"] = str(raw["e2e_gate"]).strip().lower()
            elif isinstance(raw.get("e2e_required"), bool) and "e2e_gate" not in pi_settings:
                cfg["e2e_gate"] = "required" if raw["e2e_required"] else "advisory"

            if "stage_branch" in raw and isinstance(raw["stage_branch"], str) and raw["stage_branch"].strip():
                cfg["stage_branch"] = raw["stage_branch"].strip()
            elif "stage_enabled" in raw and "stage_branch" not in pi_settings:
                if raw["stage_enabled"] is False:
                    cfg["stage_branch"] = "off"
                elif raw["stage_enabled"] is True:
                    cfg["stage_branch"] = "stage"
                elif isinstance(raw["stage_enabled"], str) and raw["stage_enabled"].strip():
                    cfg["stage_branch"] = raw["stage_enabled"].strip()

            for list_key in ("watched_checks", "required_checks", "human_gated_checks", "ignored_checks"):
                if list_key in raw and isinstance(raw[list_key], list):
                    cfg[list_key] = [str(item) for item in raw[list_key] if str(item).strip()]
            if "e2e_surface_rules" in raw:
                cfg["e2e_surface_rules"] = _merge_surface_rules(raw["e2e_surface_rules"])
    return cfg


def _normalize_ai_reviewer_mode(raw: Any) -> str | None:
    """Normalize ``statuspage_ai_reviewer`` (``auto|qodo|coderabbit|both|off`` or comma-separated)."""
    if not isinstance(raw, str):
        return None
    val = raw.strip().lower()
    if val in AI_REVIEWER_MODES:
        return val
    if "," in val:
        parts = {part.strip() for part in val.split(",") if part.strip()}
        if parts and parts <= {"qodo", "coderabbit"}:
            return "both" if parts == {"qodo", "coderabbit"} else next(iter(parts))
    return None


def _qodo_state_has_evidence(state: dict[str, Any]) -> bool:
    """Return True when a Qodo review/CLI state dict contains positive Qodo activity."""
    if state.get("approved") or state.get("findings") or state.get("reviewed_sha") or state.get("commit_sha"):
        return True
    status = str(state.get("status") or "").strip().lower()
    if status and status not in _QODO_NON_EVIDENCE_STATUSES:
        return True
    for count_key in ("total", "total_findings", "unresolved", "unresolved_count", "open", "implemented", "dismissed"):
        val = state.get(count_key)
        if isinstance(val, int) and not isinstance(val, bool) and val > 0:
            return True
    return False


def _review_has_qodo_evidence(review: dict[str, Any] | None) -> bool:
    """Return True when a ``qodo_review()`` payload shows Qodo activity on the PR."""
    if not isinstance(review, dict) or not review.get("available"):
        return False
    if _qodo_state_has_evidence(review):
        return True
    cli_state = review.get("qodo_cli_state")
    return isinstance(cli_state, dict) and _qodo_state_has_evidence(cli_state)


def _pr_has_qodo_evidence(
    pr_reviews: Sequence[dict[str, Any]] | None = None,
    pr_comments: Sequence[dict[str, Any]] | None = None,
) -> bool:
    """Return True when PR reviews or comments were authored by a known Qodo bot login."""
    for items in (pr_reviews or (), pr_comments or ()):
        if not isinstance(items, Sequence) or isinstance(items, (str, bytes)):
            continue
        for item in items:
            if not isinstance(item, dict):
                continue
            login = _extract_author_login(item.get("author") or item.get("user")).lower()
            if login in _QODO_BOT_LOGINS:
                return True
    return False


def _preserved_head_qodo_review(previous_card: dict[str, Any] | None, head: str) -> dict[str, Any] | None:
    """Return last-known exact-HEAD Qodo review state from ``previous_card``, or None."""
    if not head or not isinstance(previous_card, dict) or previous_card.get("error"):
        return None
    prev_head = str(previous_card.get("head") or "")
    if prev_head and not sha_matches(prev_head, head):
        return None

    prev_ai = previous_card.get("ai_reviewer")
    prev_ai_qodo = prev_ai.get("qodo") if isinstance(prev_ai, dict) else None
    prev_qodo = previous_card.get("qodo")
    if isinstance(prev_qodo, dict) and prev_qodo.get("provider") == "coderabbit":
        prev_qodo = None

    if isinstance(prev_ai, dict):
        prev_providers = prev_ai.get("providers")
        prev_provider = str(prev_ai.get("provider") or "")
        had_qodo = (
            (isinstance(prev_ai_qodo, dict) and bool(prev_ai_qodo.get("active", True)))
            or (isinstance(prev_providers, list) and "qodo" in prev_providers)
            or prev_provider in ("qodo", "both")
        )
        if not had_qodo:
            return None

    candidate: dict[str, Any] | None = None
    if isinstance(prev_qodo, dict) and prev_qodo.get("available") and _review_has_qodo_evidence(prev_qodo):
        candidate = dict(prev_qodo)
    elif isinstance(prev_ai_qodo, dict) and prev_ai_qodo.get("available") and _review_has_qodo_evidence(prev_ai_qodo):
        candidate = dict(prev_ai_qodo)
    if candidate is None:
        return None
    if not sha_matches(str(candidate.get("reviewed_sha") or ""), head):
        return None
    return candidate


def _review_has_coderabbit_evidence(review: dict[str, Any] | None) -> bool:
    """Return True when a ``qodo_review()`` payload contains CodeRabbit comments/reviews."""
    if not isinstance(review, dict) or not review.get("available"):
        return False
    return bool(review.get("coderabbit_comments") or review.get("coderabbit"))


def ai_provider_label(providers: Sequence[str]) -> str:
    """Summarize ordered active providers as ``both`` | ``qodo`` | ``coderabbit`` | ``off``."""
    active = [p for p in ("qodo", "coderabbit") if p in providers]
    if len(active) == 2:
        return "both"
    return active[0] if active else "off"


def recommended_review_command(providers: Sequence[str]) -> str | None:
    """Return the recommended ``/review-handler`` command for active AI reviewer providers."""
    has_qodo = "qodo" in providers
    has_cr = "coderabbit" in providers
    if has_qodo and has_cr:
        return "/review-handler --autorabbit --autoqodo --no-wait-rate-limit"
    if has_qodo:
        return "/review-handler --autoqodo"
    if has_cr:
        return "/review-handler --autorabbit --no-wait-rate-limit"
    return None


def detect_ai_reviewers(
    repo_path: str,
    checks: list[dict[str, Any]] | None = None,
    mode: str = "auto",
    *,
    skip_qodo: bool = False,
    review_probe: dict[str, Any] | None = None,
    pr_reviews: Sequence[dict[str, Any]] | None = None,
    pr_comments: Sequence[dict[str, Any]] | None = None,
) -> list[str]:
    """Detect ALL active AI reviewer providers independently in canonical order ``["qodo", "coderabbit"]``.

    In ``auto`` mode, detection relies strictly on live PR evidence (check runs, PR reviews/comments,
    and ``review_probe`` session state) — never on repository config files on disk, which may be stale
    leftovers from an uninstalled or disabled bot. Explicit ``mode`` overrides (``qodo``,
    ``coderabbit``, ``both``, ``off``) force the selected provider(s). ``skip_qodo`` only skips
    running the Qodo CLI probe and never suppresses live Qodo PR evidence or explicit ``mode``.
    """
    _ = repo_path, skip_qodo
    normalized = _normalize_ai_reviewer_mode(mode) or "auto"
    if normalized == "off":
        return []
    if normalized == "qodo":
        return ["qodo"]
    if normalized == "coderabbit":
        return ["coderabbit"]
    if normalized == "both":
        return ["qodo", "coderabbit"]

    # "auto": inspect live PR evidence for each provider independently (never mutually exclusive).
    providers: list[str] = []
    check_names = [str(c.get("name") or "").lower() for c in (checks or []) if isinstance(c, dict)]

    if (
        any(tok in name for name in check_names for tok in ("qodo", "pr-agent", "codium"))
        or _review_has_qodo_evidence(review_probe)
        or _pr_has_qodo_evidence(pr_reviews, pr_comments)
    ):
        providers.append("qodo")

    if any("coderabbit" in name for name in check_names) or _review_has_coderabbit_evidence(review_probe):
        providers.append("coderabbit")

    return providers


def detect_ai_reviewer_provider(
    repo_path: str,
    checks: list[dict[str, Any]] | None = None,
    mode: str = "auto",
    *,
    skip_qodo: bool = False,
    review_probe: dict[str, Any] | None = None,
    pr_reviews: Sequence[dict[str, Any]] | None = None,
    pr_comments: Sequence[dict[str, Any]] | None = None,
) -> str:
    """Resolve active AI reviewer summary (``qodo`` | ``coderabbit`` | ``both`` | ``off``)."""
    return ai_provider_label(
        detect_ai_reviewers(
            repo_path,
            checks,
            mode,
            skip_qodo=skip_qodo,
            review_probe=review_probe,
            pr_reviews=pr_reviews,
            pr_comments=pr_comments,
        )
    )


CODERABBIT_CHECK_NAME = "CodeRabbit"
CODERABBIT_APP_SLUG = "coderabbitai"


def _parse_check_run_ts(ts: Any) -> float:
    if not isinstance(ts, str) or not ts.strip():
        return -1.0
    cleaned = ts.strip()
    if cleaned.endswith(("Z", "z")):
        cleaned = f"{cleaned[:-1]}+00:00"
    try:
        dt = datetime.fromisoformat(cleaned)
    except ValueError:
        return -1.0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC).timestamp()


def _check_run_sort_key(run_item: dict[str, Any]) -> tuple[float, float, float, int]:
    """Order check runs newest-first; mirrors myk_pi_tools/coderabbit/utils.py:_check_run_sort_key."""
    completed_ts = _parse_check_run_ts(run_item.get("completed_at"))
    started_ts = _parse_check_run_ts(run_item.get("started_at"))
    effective_ts = completed_ts if completed_ts >= 0.0 else started_ts
    raw_id = run_item.get("id")
    run_id = raw_id if isinstance(raw_id, int) and not isinstance(raw_id, bool) else 0
    return (effective_ts, completed_ts, started_ts, run_id)


def latest_coderabbit_check_run(check_runs: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Return the newest canonical CodeRabbit check run at HEAD, or None.

    Mirrors ``myk_pi_tools/coderabbit/utils.py:find_coderabbit_check_run`` — requires exact
    check name ``CodeRabbit`` and app slug ``coderabbitai``.
    """
    candidates = [
        run_item
        for run_item in check_runs
        if isinstance(run_item, dict)
        and run_item.get("name") == CODERABBIT_CHECK_NAME
        and isinstance(run_item.get("app"), dict)
        and run_item["app"].get("slug") == CODERABBIT_APP_SLUG
    ]
    if not candidates:
        return None
    return max(candidates, key=_check_run_sort_key)


def is_coderabbit_rate_limited(check_runs: list[dict[str, Any]]) -> bool:
    """Return True iff the latest canonical CodeRabbit check-run ended neutral with rate-limit output.

    Mirrors ``myk_pi_tools/coderabbit/rate_limit.py:is_rate_limited_check_run`` exactly
    (neutral conclusion + ``"rate limit"`` in ``output.title`` / ``output.summary``) so the
    status page and CLI agree on rate-limit detection.
    """
    latest = latest_coderabbit_check_run(check_runs)
    if latest is None or latest.get("conclusion") != "neutral":
        return False
    output = latest.get("output")
    if not isinstance(output, dict):
        return False
    title = output.get("title") if isinstance(output.get("title"), str) else ""
    summary = output.get("summary") if isinstance(output.get("summary"), str) else ""
    return "rate limit" in f"{title} {summary}".lower()


def _fetch_commit_check_runs(repo: str, head: str) -> list[dict[str, Any]]:
    """Fetch all check runs for ``head`` across pages (100 per page)."""
    if not head:
        return []
    raw = gh_json(["api", "--paginate", "--slurp", f"repos/{repo}/commits/{head}/check-runs?per_page=100"])
    if isinstance(raw, dict):
        pages: list[Any] = [raw]
    elif isinstance(raw, list):
        pages = raw
    else:
        pages = []
    items: list[dict[str, Any]] = []
    for page in pages:
        if isinstance(page, dict) and isinstance(page.get("check_runs"), list):
            items.extend(r for r in page["check_runs"] if isinstance(r, dict))
    return items


def coderabbit_rate_limit_waiver(
    *,
    check_runs: list[dict[str, Any]],
    qodo_approved: bool,
    qodo_reviewed_sha_kind: str,
    threads_open: int | None,
    merge_state_status: str | None,
    required_checks: list[str] | tuple[str, ...] = (),
) -> dict[str, Any]:
    """Evaluate dual-reviewer CodeRabbit rate-limit waiver state.

    Waived (non-blocking amber pill) only when:
    - the latest canonical CodeRabbit check-run at HEAD is rate-limited,
    - CodeRabbit is not configured in ``required_checks``,
    - Qodo is approved at exact HEAD,
    - ``threads_open == 0``, and
    - GitHub ``merge_state_status`` is not ``BLOCKED``.
    """
    matched_run = latest_coderabbit_check_run(check_runs)
    rate_limited = is_coderabbit_rate_limited([matched_run] if matched_run is not None else [])
    cr_required = any(check_key(n).lower() == CODERABBIT_CHECK_NAME.lower() for n in required_checks)
    merge_state = str(merge_state_status or "").strip().upper()
    waived = (
        rate_limited
        and not cr_required
        and bool(qodo_approved)
        and qodo_reviewed_sha_kind == "at_head"
        and threads_open == 0
        and merge_state != "BLOCKED"
    )
    return {
        "rate_limited": rate_limited,
        "waived": waived,
        "label": "CodeRabbit: rate-limited (Qodo approved)" if waived else "",
        "check_name": str(matched_run.get("name") or "") if waived and matched_run is not None else "",
    }


def coderabbit_review(
    checks: list[dict[str, Any]],
    threads_open: int | None,
    head: str,
    *,
    check_runs: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], bool, str]:
    """Derive CodeRabbit AI review state from PR check runs and unresolved threads."""
    cr_checks = [c for c in checks if isinstance(c, dict) and "coderabbit" in str(c.get("name") or "").lower()]
    if not cr_checks:
        if is_coderabbit_rate_limited(check_runs or []):
            review = {
                "available": True,
                "provider": "coderabbit",
                "approved": False,
                "reviewed_sha": "",
                "reviewed_sha_kind": "",
                "threads_open": threads_open,
                "open": threads_open,
                "status": "rate_limited",
            }
            return review, False, "rate-limited"
        review = {
            "available": False,
            "provider": "coderabbit",
            "approved": False,
            "reviewed_sha": "",
            "reviewed_sha_kind": "",
            "threads_open": threads_open,
            "open": threads_open,
            "status": "not_run",
        }
        return review, False, "CodeRabbit not run"

    buckets = [str(c.get("bucket") or "").lower() for c in cr_checks]
    if any(b in ("fail", "cancel") for b in buckets):
        status, approved, verdict = "changes_requested", False, "changes requested"
    elif is_coderabbit_rate_limited(check_runs or []):
        status, approved, verdict = "rate_limited", False, "rate-limited"
    elif any(b in ("pending", "missing") for b in buckets):
        status, approved, verdict = "pending", False, "review pending"
    elif threads_open is None:
        status, approved, verdict = "threads_unknown", False, "threads unknown"
    elif threads_open > 0:
        status, approved, verdict = "open_threads", False, f"not approved ({threads_open} open)"
    else:
        status, approved, verdict = "approved", True, "approved"

    review = {
        "available": True,
        "provider": "coderabbit",
        "approved": approved,
        "reviewed_sha": head if approved else "",
        "reviewed_sha_kind": "at_head" if approved else "",
        "threads_open": threads_open,
        "open": threads_open,
        "status": status,
    }
    return review, approved, verdict


def check_key(name: str) -> str:
    """Match a check by prefix: ``pre-commit.ci - pr`` and ``pre-commit.ci - push`` are the same check."""
    return (name or "").split(" - ", 1)[0].strip()


PASSING_CHECK_BUCKETS = frozenset({"pass", "skipping"})
PENDING_CHECK_BUCKETS = frozenset({"pending", "missing"})


def classify_checks(
    checks: list[dict[str, Any]],
    *,
    watched_checks: list[str] | tuple[str, ...] = (),
    extra_required_checks: list[str] | tuple[str, ...] = (),
    human_gated_checks: list[str] | tuple[str, ...] = DEFAULT_HUMAN_GATED_CHECKS,
    ignored_checks: list[str] | tuple[str, ...] = (),
) -> dict[str, Any]:
    """Split a head's checks into required (watched), human-gated, and other.

    Layer 1 GitHub merge gate checks (``can-be-merged``, ``verified``) are never carved out of
    ``watched`` when present on a PR so any failing, cancelled, pending, queued, or missing state
    blocks readiness and surfaces in ``watched_failed`` / ``watched_pending``.

    When ``watched_checks`` is non-empty, enforces that exact configured list (plus any
    ``extra_required_checks`` and any present ``can-be-merged``/``verified`` checks) with
    ``bucket: missing`` for any required check that never reported.
    When ``watched_checks`` is empty, dynamically watches every reported check on the PR excluding
    ``ignored_checks`` (and any custom non-gate ``human_gated_checks``), promotes any
    ``extra_required_checks`` directly into ``watched``, and adds ``bucket: missing`` entries for
    any ``extra_required_checks`` that did not report.

    Any required check whose bucket is not ``pass``/``skipping``/``pending``/``missing`` (including
    ``fail`` and ``cancel``) is treated as failed so it blocks readiness.
    """
    human_keys = {check_key(n): n for n in human_gated_checks if check_key(n).lower() not in GITHUB_MERGE_GATE_CHECKS}
    ignored_keys = {check_key(n) for n in ignored_checks if check_key(n).lower() not in GITHUB_MERGE_GATE_CHECKS}
    ignored_exact = {n for n in ignored_checks if check_key(n).lower() not in GITHUB_MERGE_GATE_CHECKS}
    extra_req_keys = {check_key(n) for n in extra_required_checks if check_key(n)}

    if watched_checks:
        combined_watched: list[str] = []
        seen_wk: set[str] = set()
        for name in (*watched_checks, *extra_required_checks):
            k = check_key(name)
            if k and k not in seen_wk:
                seen_wk.add(k)
                combined_watched.append(name)

        by_key: dict[str, dict[str, Any]] = {}
        for check in checks:
            by_key.setdefault(check_key(check.get("name") or ""), check)

        watched = []
        for name in combined_watched:
            found_check = by_key.pop(check_key(name), {})
            watched.append({
                "name": found_check.get("name") or name,
                "state": found_check.get("state") or "MISSING",
                "bucket": str(found_check.get("bucket") or "missing").strip().lower(),
                "link": found_check.get("link") or "",
            })
        for k in list(by_key):
            if k.lower() in GITHUB_MERGE_GATE_CHECKS:
                found_gate = by_key.pop(k)
                watched.append({
                    "name": found_gate.get("name") or k,
                    "state": found_gate.get("state") or "MISSING",
                    "bucket": str(found_gate.get("bucket") or "missing").strip().lower(),
                    "link": found_gate.get("link") or "",
                })
        human_gated = []
        for name in human_gated_checks:
            ckey = check_key(name)
            if ckey in seen_wk or ckey.lower() in GITHUB_MERGE_GATE_CHECKS or ckey not in by_key:
                continue
            found_hg = by_key.pop(ckey)
            human_gated.append({
                "name": found_hg.get("name") or name,
                "state": found_hg.get("state") or "MISSING",
                "bucket": str(found_hg.get("bucket") or "missing").strip().lower(),
                "why": HUMAN_GATED_WHY.get(name, "human-gated check"),
                "note": HUMAN_GATED_NOTE.get(name, "requires maintainer action"),
            })
        other = list(by_key.values())
        return {
            "watched": watched,
            "watched_failed": [
                c["name"] for c in watched if c["bucket"] not in PASSING_CHECK_BUCKETS | PENDING_CHECK_BUCKETS
            ],
            "watched_pending": [c["name"] for c in watched if c["bucket"] in PENDING_CHECK_BUCKETS],
            "watched_total": len(watched),
            "human_gated": human_gated,
            "other": other,
        }

    # Dynamic mode: resolve explicitly configured extra_required_checks and merge-gate checks into watched.
    watched = []
    human_gated = []
    other = []
    seen_names: set[str] = set()
    seen_watched_keys: set[str] = set()
    for check in checks:
        name = str(check.get("name") or "")
        if not name or name in seen_names:
            continue
        seen_names.add(name)
        ckey = check_key(name)
        entry = {
            "name": name,
            "state": check.get("state") or "MISSING",
            "bucket": str(check.get("bucket") or "missing").strip().lower(),
            "link": check.get("link") or "",
        }
        if ckey in extra_req_keys or ckey.lower() in GITHUB_MERGE_GATE_CHECKS:
            watched.append(entry)
            seen_watched_keys.add(ckey)
        elif ckey in human_keys:
            canonical = human_keys[ckey]
            human_gated.append({
                **entry,
                "why": HUMAN_GATED_WHY.get(canonical, "human-gated check"),
                "note": HUMAN_GATED_NOTE.get(canonical, "requires maintainer action"),
            })
        elif ckey in ignored_keys or name in ignored_exact:
            other.append(entry)
        else:
            watched.append(entry)
            seen_watched_keys.add(ckey)

    for req_name in extra_required_checks:
        rkey = check_key(req_name)
        if rkey and rkey not in seen_watched_keys:
            seen_watched_keys.add(rkey)
            watched.append({
                "name": req_name,
                "state": "MISSING",
                "bucket": "missing",
                "link": "",
            })

    return {
        "watched": watched,
        "watched_failed": [
            c["name"] for c in watched if c["bucket"] not in PASSING_CHECK_BUCKETS | PENDING_CHECK_BUCKETS
        ],
        "watched_pending": [c["name"] for c in watched if c["bucket"] in PENDING_CHECK_BUCKETS],
        "watched_total": len(watched),
        "human_gated": human_gated,
        "other": other,
    }


def _matches_pattern(path: str, pattern: str) -> bool:
    """Match a repo-relative path against a prefix, glob, or exact path pattern."""
    norm_path = path.removeprefix("./")
    pat = pattern.strip().removeprefix("./")
    if not pat:
        return False
    if pat.endswith("/"):
        return norm_path.startswith(pat)
    if "**/" in pat:
        inner = pat.replace("**/", "")
        if inner.endswith("/**"):
            segment = inner[:-3].strip("/")
            return f"/{segment}/" in f"/{norm_path}"
        return fnmatch.fnmatch(norm_path, pat) or fnmatch.fnmatch(norm_path, inner)
    if any(ch in pat for ch in "*?["):
        if "/" in pat:
            return fnmatch.fnmatch(norm_path, pat)
        return fnmatch.fnmatch(norm_path, pat) or fnmatch.fnmatch(Path(norm_path).name, pat)
    return norm_path == pat


def is_docs_path(path: str, rules: dict[str, Any] | None = None) -> bool:
    """Return True when ``path`` is prose/documentation."""
    active = rules if rules is not None else DEFAULT_E2E_SURFACE_RULES
    return any(_matches_pattern(path, pat) for pat in active.get("doc_paths") or ())


def is_test_path(path: str, rules: dict[str, Any] | None = None) -> bool:
    """Return True when ``path`` is a test file."""
    active = rules if rules is not None else DEFAULT_E2E_SURFACE_RULES
    return any(_matches_pattern(path, pat) for pat in active.get("test_paths") or ())


def has_runtime_surface(path: str, rules: dict[str, Any] | None = None) -> bool:
    """Does this path change what a running build/deployment does?"""
    active = rules if rules is not None else DEFAULT_E2E_SURFACE_RULES
    if any(_matches_pattern(path, pat) for pat in active.get("runtime_paths") or ()):
        return True
    return not (
        is_docs_path(path, active)
        or is_test_path(path, active)
        or any(_matches_pattern(path, pat) for pat in active.get("non_runtime_paths") or ())
    )


def unresolved_threads(pr_url: str) -> int | None:
    """Count unresolved review threads on GitHub across all pages, or None on lookup failure."""
    m = re.match(r"https://github\.com/([^/]+)/([^/]+)/pull/(\d+)", pr_url or "")
    if not m:
        return None
    owner, name, number = m.groups()
    query = (
        "query($owner:String!,$name:String!,$number:Int!,$after:String){"
        "repository(owner:$owner,name:$name){pullRequest(number:$number){"
        "reviewThreads(first:100,after:$after){nodes{isResolved}pageInfo{hasNextPage endCursor}}}}}"
    )
    total_unresolved = 0
    cursor: str | None = None
    for _ in range(50):
        cmd = [
            "gh",
            "api",
            "graphql",
            "-f",
            f"query={query}",
            "-F",
            f"owner={owner}",
            "-F",
            f"name={name}",
            "-F",
            f"number={number}",
        ]
        if cursor is not None:
            cmd.extend(["-F", f"after={cursor}"])
        code, out, _ = run(cmd, timeout=120)
        if code != 0:
            return None
        try:
            threads_obj = json.loads(out)["data"]["repository"]["pullRequest"]["reviewThreads"]
            nodes = threads_obj["nodes"]
            page_info = threads_obj.get("pageInfo") or {}
        except (json.JSONDecodeError, KeyError, TypeError):
            return None
        total_unresolved += sum(1 for n in nodes if isinstance(n, dict) and not n.get("isResolved"))
        if not page_info.get("hasNextPage"):
            return total_unresolved
        next_cursor = page_info.get("endCursor")
        if not isinstance(next_cursor, str) or not next_cursor:
            return total_unresolved
        cursor = next_cursor
    return total_unresolved


def qodo_review(pr_url: str, *, qodo_dir: Path | None = None) -> dict[str, Any]:
    """Qodo's own verdict, from ``uvx myk-pi-tools@latest reviews fetch``."""
    workdir = qodo_dir if qodo_dir is not None else Path(tempfile.gettempdir()) / "statuspage-qodo"
    workdir.mkdir(parents=True, exist_ok=True)
    cmd = [
        "uvx",
        "myk-pi-tools@latest",
        "reviews",
        "fetch",
        "--include-resolved",
        "--output-dir",
        str(workdir),
        pr_url,
    ]
    code, out, err = run(cmd, timeout=300)
    if code != 0:
        tail = (err or out).strip().splitlines()
        return {"available": False, "error": tail[-1] if tail else f"reviews fetch exited {code}"}
    start = out.find("{")
    if start < 0:
        return {"available": False, "error": "reviews fetch printed no JSON"}
    try:
        data = json.loads(out[start:])
    except json.JSONDecodeError:
        return {"available": False, "error": "unparseable reviews fetch output"}

    state = data.get("qodo_cli_state") or {}
    findings = data.get("qodo") or []
    coderabbit_comments = data.get("coderabbit") or []
    threads_open = unresolved_threads(pr_url)
    return {
        "available": True,
        "approved": bool(data.get("approved")),
        "status": state.get("status"),
        "reason": state.get("reason"),
        "reviewed_sha": state.get("commit_sha") or "",
        "head_sha": state.get("head_sha") or "",
        "unresolved": state.get("unresolved_count"),
        "open": state.get("unresolved_count"),
        "implemented": sum(1 for f in findings if (f.get("attribution_status") or "") == "implemented"),
        "dismissed": sum(1 for f in findings if (f.get("attribution_status") or "") == "dismissed"),
        "total": state.get("total_findings"),
        "threads_total": len(findings),
        "threads_open": threads_open,
        "findings": findings,
        "coderabbit_comments": coderabbit_comments,
    }


def last_completed_run(pr_url: str, findings: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The last run that actually finished reviewing — the sha a skipped run did not re-review."""
    code, out, _ = run(
        ["qodo", "read", "pr-review-session", "findings", "--pr-url", pr_url, "--json", "--extended"],
        timeout=180,
    )
    runs: list[dict[str, Any]] = []
    if code == 0 and out.find("{") >= 0:
        try:
            runs = json.loads(out[out.find("{") :]).get("review_runs") or []
        except json.JSONDecodeError:
            runs = []
    completed = [r for r in runs if r.get("review_complete") and r.get("commit_sha")]
    if completed:
        best = max(completed, key=lambda r: r.get("run_id") or 0)
        return {"sha": best["commit_sha"], "run_id": best.get("run_id")}
    rows = [f for f in findings if f.get("git_sha")]
    if not rows:
        return None
    best_finding = max(rows, key=lambda f: f.get("review_run_id") or 0)
    return {"sha": best_finding["git_sha"], "run_id": best_finding.get("review_run_id")}


def path_on_main(repo_path: str, path: str, head: str, *, default_branch: str = "main") -> bool:
    """Is head's content for this path already what ``origin/<default_branch>`` has?"""

    def blob(rev: str) -> str:
        code, out, _ = run(["git", "-C", repo_path, "rev-parse", "--verify", "--quiet", f"{rev}:{path}"])
        return out.strip() if code == 0 else ""

    return blob(head) == blob(f"origin/{default_branch}")


def diff_paths(repo_path: str, head: str, *, default_branch: str = "main") -> list[str]:
    """Every path in ``git diff origin/<default_branch>...<head>``."""
    if not head:
        return []
    code, out, _ = run([
        "git",
        "-C",
        repo_path,
        "-c",
        "core.quotePath=off",
        "diff",
        "--name-only",
        f"origin/{default_branch}...{head}",
    ])
    if code != 0:
        return []
    return [line.strip() for line in out.splitlines() if line.strip()]


def runtime_surface_paths(repo_path: str, head: str, *, default_branch: str = "main") -> list[str]:
    """Paths in ``git diff origin/<default_branch>...<head>``."""
    return diff_paths(repo_path, head, default_branch=default_branch)


def surface_kind(diff: list[str], rules: dict[str, Any] | None = None) -> str:
    """``docs-only`` / ``tests-only`` / ``tests+docs`` for a diff with no runtime surface, else ""."""
    if not diff or any(has_runtime_surface(p, rules) for p in diff):
        return ""
    docs = any(not is_test_path(p, rules) for p in diff)
    tests = any(is_test_path(p, rules) for p in diff)
    return "tests+docs" if docs and tests else "docs-only" if docs else "tests-only"


def required_blocked_by_diff(
    local: dict[str, Any],
    diff: list[str] | None,
    rules: dict[str, Any] | None = None,
) -> bool:
    """Whether the recorded exemption claims a product-free diff that the diff contradicts."""
    return bool((local.get("e2e_not_required") or "").strip()) and any(
        has_runtime_surface(p, rules) for p in (diff or [])
    )


def dedup_skip(
    review: dict[str, Any],
    head: str,
    repo_path: str,
    *,
    default_branch: str = "main",
) -> dict[str, Any] | None:
    """Evidence that a skip reviewed nothing new, or ``None`` when the skip is unverified."""
    reviewed = (review.get("last_completed") or {}).get("sha") or ""
    if not reviewed or not head or sha_matches(reviewed, head):
        return None
    code, out, _ = run(["git", "-C", repo_path, "-c", "core.quotePath=off", "diff", "--name-only", reviewed, head])
    if code != 0:
        return None
    paths = [line.strip() for line in out.splitlines() if line.strip()]
    if not all(path_on_main(repo_path, path, head, default_branch=default_branch) for path in paths):
        return None
    return {"reviewed_sha": reviewed, "delta_paths": paths}


def skip_verdict(
    review: dict[str, Any],
    head: str,
    repo_path: str,
    *,
    default_branch: str = "main",
) -> tuple[bool, str, dict[str, Any] | None]:
    """A skipped review is approved only as a verified dedup with nothing open; otherwise unreviewed."""
    dedup = dedup_skip(review, head, repo_path, default_branch=default_branch)
    if not dedup:
        return False, "skipped (unverified)", None
    open_findings = review.get("open") or 0
    verdict = f"clean @ {dedup['reviewed_sha'][:8]} (+{len(dedup['delta_paths'])} path delta)"
    if open_findings:
        verdict += f", {open_findings} open"
    return not open_findings, verdict, dedup


def qodo_verdict(review: dict[str, Any], head: str) -> tuple[bool, str]:
    """Approval is Qodo's ``approved`` boolean. Nothing is re-derived from counts."""
    if not review.get("available"):
        if review.get("probe_failed"):
            return False, "Qodo unavailable"
        if review.get("skipped"):
            return False, "Qodo skipped"
        return False, "Qodo unavailable"
    reviewed, head_sha = review.get("reviewed_sha") or "", head or ""
    off_head = bool(reviewed and head_sha) and not sha_matches(reviewed, head_sha)
    if review.get("approved"):
        return True, "approved" if not off_head else f"approved @ {reviewed[:8]} (not head)"
    unresolved = review.get("unresolved")
    if isinstance(unresolved, int) and unresolved > 0:
        label = f"not approved ({unresolved} open)"
    else:
        status = (review.get("status") or "no review").lower()
        reason = review.get("reason") or ""
        detail = f"{status}: {reason}" if reason else status
        label = f"not approved ({detail})"
    if off_head:
        label += f" @ {reviewed[:8]}"
    return False, label


def annotate_reviewed(review: dict[str, Any], dedup: dict[str, Any] | None, head: str) -> dict[str, Any]:
    """Name the reviewed commit and how it was reached (``at_head`` / ``by_content`` / ``""``)."""
    if dedup:
        review["reviewed_sha"] = dedup["reviewed_sha"]
        review["reviewed_sha_kind"] = "by_content"
    elif sha_matches(review.get("reviewed_sha"), head):
        review["reviewed_sha_kind"] = "at_head"
    elif (
        review.get("available")
        and review.get("approved")
        and not review.get("reviewed_sha")
        and not review.get("status")
        and head
    ):
        # GitHub fallback mode (qodo_cli_state is null): myk-pi-tools reviews fetch
        # verified approval against GitHub threads/responses without a CLI commit_sha.
        review["reviewed_sha"] = head
        review["reviewed_sha_kind"] = "at_head"
    else:
        review["reviewed_sha_kind"] = ""
    return review


def sha_matches(sha: str | None, head: str | None) -> bool:
    """Does a run's (short) commit sha name the PR head?"""
    sha, head = sha or "", head or ""
    return bool(sha and head) and (head.startswith(sha) or sha.startswith(head[:12]))


def record_reason(recorded: str, head_short: str, in_lineage: bool | None) -> str:
    """Why a suite record cannot speak for the stage head, or "" when it is a match."""
    if not recorded:
        return f"no recorded sha — head is {head_short}"
    if in_lineage:
        return f"recorded at {recorded[:8]}, head is {head_short}"
    return f"recorded sha {recorded[:8]} is not in stage's history — head is {head_short}"


def local_entry(entry: dict[str, Any]) -> dict[str, Any]:
    """Split a local-verification record into worktree suites and live-server e2e."""
    suites = entry.get("suites") if "suites" in entry else entry.get("checks")
    e2e = [c for c in (entry.get("e2e") or []) if isinstance(c, dict)]

    def count(*statuses: str) -> int:
        return sum(1 for c in e2e if c.get("status") in statuses)

    def out_of_scope(row: dict[str, Any]) -> bool:
        return row.get("status") == "out-of-scope" and "#" in str(row.get("detail") or row.get("tracked_in") or "")

    excluded = [c for c in e2e if out_of_scope(c)]
    total = len(e2e) - len(excluded)
    passed = count("pass")
    return {
        "note": entry.get("note") or "",
        "suites": suites or [],
        "e2e": e2e,
        "e2e_exemption": entry.get("e2e_exemption") or {},
        "e2e_not_required": str(entry.get("e2e_not_required") or ""),
        "e2e_total": total,
        "e2e_out_of_scope": len(excluded),
        "e2e_out_of_scope_refs": sorted({str(c.get("detail") or c.get("tracked_in")) for c in excluded}),
        "e2e_run": count("pass", "fail"),
        "e2e_passed": passed,
        "e2e_failed": count("fail"),
        "e2e_pending": count("pending"),
        "e2e_blocked": count("blocked"),
        "e2e_all_green": total > 0 and passed == total,
        "e2e_shas": sorted({c["sha"] for c in e2e if c.get("status") in {"pass", "fail"} and c.get("sha")}),
    }


def repo_requires_e2e(repo_path: str, cfg: dict[str, Any] | None = None) -> bool:
    """Whether E2E checks are required for this repo.

    Honors explicit boolean ``e2e_required`` in ``.pi/work-status.json``; otherwise
    requires E2E iff ``<repo>/.pi/skills/e2e-tests/SKILL.md`` exists (symlink-safe).
    """
    if isinstance(cfg, dict) and isinstance(cfg.get("e2e_required"), bool):
        return bool(cfg["e2e_required"])
    if not repo_path:
        return True
    return (Path(repo_path) / ".pi" / "skills" / "e2e-tests" / "SKILL.md").is_file()


def e2e_badge(
    local: dict[str, Any],
    stale: bool = False,
    premature: bool = False,
    open_findings: int = 0,
    sha: str = "",
    diff: list[str] | None = None,
    rules: dict[str, Any] | None = None,
    e2e_required: bool = True,
) -> dict[str, str]:
    """Compute e2e badge kind (pill colour) and text from one authoritative rule."""
    total = local.get("e2e_total") or 0
    passed = local.get("e2e_passed") or 0
    not_required = (local.get("e2e_not_required") or "").strip()
    if not total and not e2e_required:
        return {"kind": "yes", "text": "e2e: n/a (no e2e-tests skill)"}
    runtime = [p for p in (diff or []) if has_runtime_surface(p, rules)]
    if not total and not required_blocked_by_diff(local, diff, rules):
        kind = surface_kind(diff or [], rules)
        if kind:
            text = f"e2e: n/a — {kind} (no runtime surface)"
            return {"kind": "yes", "text": f"{text} — {not_required}" if not_required else text}
    if not total and not_required:
        if runtime:
            shown = ", ".join(runtime[:3]) + (" …" if len(runtime) > 3 else "")
            return {
                "kind": "no",
                "text": (
                    f"e2e: exemption void — {len(runtime)} runtime file(s) now in the diff ({shown}); a run is required"
                ),
            }
        return {"kind": "yes", "text": f"e2e: not required — {not_required}"}
    if not total and local.get("e2e_out_of_scope"):
        refs = sorted({m for r in (local.get("e2e_out_of_scope_refs") or []) for m in re.findall(r"#\d+", str(r))})
        return {
            "kind": "warn",
            "text": f"e2e: {local['e2e_out_of_scope']} out-of-scope" + (f" ({', '.join(refs)})" if refs else ""),
        }
    if not total:
        return {"kind": "mute", "text": "e2e: none recorded"}
    figure = f"e2e: {passed}/{total}"
    outstanding = " · ".join(f"{local.get(key) or 0} {label}" for key, label in E2E_OUTSTANDING if local.get(key))
    if local.get("e2e_out_of_scope"):
        outstanding = " · ".join(
            p
            for p in (
                outstanding,
                f"{local['e2e_out_of_scope']} out-of-scope ({', '.join(local.get('e2e_out_of_scope_refs') or [])})",
            )
            if p
        )
    if stale or premature:
        mark = "stale+provisional" if (stale and premature) else ("stale" if stale else "provisional")
        head = (sha or "unknown")[:8]
        chip = f"e2e: {mark} · {passed}/{total}" + (f" @ {head}" if stale else "")
        detail = " · ".join(
            part
            for part in (
                figure,
                outstanding,
                f"premature ({open_findings} open findings)" if premature else "",
                f"ran at {head}" if stale else "",
                "these rows do not describe the current head" if stale else "",
            )
            if part
        )
        return {"kind": "warn", "text": chip, "detail": detail}
    why = " · ".join(
        part
        for part in (
            f"premature ({open_findings} open findings)" if premature else "",
            f"stale (ran at {sha or 'unknown'})" if stale else "",
        )
        if part
    )
    if local.get("e2e_all_green") and passed == total and not why:
        return {"kind": "yes", "text": f"{figure} pass"}
    if local.get("e2e_failed"):
        return {"kind": "no", "text": " · ".join(p for p in (figure, outstanding, why) if p)}
    return {
        "kind": "warn",
        "text": " · ".join(p for p in (figure, outstanding, why) if p) or f"{figure} · {total - passed} not passed",
    }


def is_blocking_merge_state(
    merge_state_status: str | None,
    *,
    strict_behind_blocks: bool = False,
) -> bool:
    """Return True when GitHub's ``mergeStateStatus`` blocks merge readiness.

    ``CLEAN``, ``HAS_HOOKS``, ``BEHIND`` (when ``not strict_behind_blocks``), and empty ``""``
    (for legacy unit fixtures without ``mergeStateStatus``) are allowed; ``BLOCKED``, ``DIRTY``,
    ``UNSTABLE``, ``UNKNOWN``, ``DRAFT``, and any other unrecognized non-empty state fail closed.
    ``UNSTABLE`` stays blocking even if only a check listed in ``ignored_checks`` failed, because
    Layer 1 always enforces GitHub's own merge state as a hard floor.
    """
    state = str(merge_state_status or "").strip().upper()
    if not state:
        return False
    if state == "BEHIND":
        return strict_behind_blocks
    return state not in GITHUB_ALLOWED_MERGE_STATES


def ready_for_user(
    *,
    approved: bool = False,
    reviewed_sha_kind: str = "",
    threads_open: int | None = 0,
    watched_failed: list[str] = (),  # type: ignore[assignment]
    watched_pending: list[str] = (),  # type: ignore[assignment]
    human_gated: list[dict[str, Any]] = (),  # type: ignore[assignment]
    badge_kind: str = "yes",
    mergeable: str | None = None,
    merge_state_status: str | None = None,
    behind_main: int | None = None,
    draft: bool = False,
    strict_behind_blocks: bool = False,
    unpushed: bool = False,
    ai_reviewer_active: bool = True,
    ai_reviewer_states: list[dict[str, Any]] | tuple[dict[str, Any], ...] = (),
    e2e_blocking: bool = True,
    review_decision: str | None = None,
    coderabbit_rate_limit_blocked: bool = False,
) -> bool:
    """Strict 2-layer AND readiness contract: Layer 1 GitHub merge readiness AND Layer 2 active gates.

    Layer 1 (Universal GitHub Floor — ALWAYS required on every repo): open, not draft, not unpushed,
    ``MERGEABLE``, non-blocking ``mergeStateStatus``, zero failing/pending/missing checks (including
    ``can-be-merged`` / ``verified`` and any ``human_gated`` checks), ``0`` known unresolved review
    threads (``None`` fails closed), and GitHub ``reviewDecision`` satisfied (not
    ``CHANGES_REQUESTED`` / ``REVIEW_REQUIRED``).
    Layer 2 (Composable Gates — strictly AND'ed on top whenever active): when ``ai_reviewer_active``
    is True (or ``ai_reviewer_states`` is non-empty), requires EVERY active AI reviewer provider
    approved at HEAD; when ``e2e_blocking`` is True, also requires ``badge_kind == "yes"``.
    """
    if unpushed or draft:
        return False
    if strict_behind_blocks and behind_main:
        return False
    if mergeable != "MERGEABLE":
        return False
    if is_blocking_merge_state(merge_state_status, strict_behind_blocks=strict_behind_blocks):
        return False
    if watched_failed or watched_pending:
        return False
    if coderabbit_rate_limit_blocked:
        return False
    if any(str(c.get("bucket") or "").strip().lower() not in PASSING_CHECK_BUCKETS for c in human_gated):
        return False
    if threads_open is None or threads_open != 0:
        return False
    decision = str(review_decision or "").strip().upper()
    if decision in GITHUB_BLOCKING_REVIEW_DECISIONS:
        return False
    if ai_reviewer_states:
        non_waived = [st for st in ai_reviewer_states if not st.get("waived")]
        if not non_waived or any(
            not (bool(st.get("approved")) and st.get("reviewed_sha_kind") == "at_head") for st in non_waived
        ):
            return False
    elif ai_reviewer_active and not (bool(approved) and reviewed_sha_kind == "at_head"):
        return False
    if e2e_blocking and badge_kind != "yes":
        return False
    return True


def is_merge_ready(ready: bool, human_gated: list[dict[str, Any]]) -> bool:
    """Deprecated alias for ``ready_for_user`` (retained for JSON schema compatibility).

    Because Layer 1 ``ready_for_user`` already requires all reported ``human_gated`` checks to
    pass, ``merge_ready`` in ``status.json`` now always equals ``ready_for_user``.
    """
    if not ready:
        return False
    return all(str(c.get("bucket") or "").lower() in PASSING_CHECK_BUCKETS for c in human_gated)


def number_badge(
    ready: bool,
    e2e_kind: str,
    watched_failed: list[str],
    *,
    e2e_blocking: bool = True,
    review_decision: str | None = None,
    merge_state_status: str | None = None,
) -> str:
    """PR-number pill colour: green only when ready, red only when something broke, else amber."""
    if ready:
        return "yes"
    changes_requested = str(review_decision or "").strip().upper() == "CHANGES_REQUESTED"
    e2e_failed = e2e_blocking and e2e_kind == "no"
    merge_broken = str(merge_state_status or "").strip().upper() in {"DIRTY", "UNSTABLE"}
    return "no" if (e2e_failed or watched_failed or changes_requested or merge_broken) else "warn"


_CODE_DIFF_CACHE: dict[tuple[str, str, str], bool] = {}


def code_delta(
    repo_path: str,
    ran_sha: str,
    head: str,
    rules: dict[str, Any] | None = None,
) -> list[str]:
    """Files with runtime or test surface that changed between a run's sha and the head."""
    code, out, _ = run(
        ["git", "-C", repo_path, "-c", "core.quotePath=off", "diff", "--name-only", f"{ran_sha}..{head}"],
        timeout=60,
    )
    if code != 0:
        return []
    return [
        line.strip()
        for line in (out or "").splitlines()
        if line.strip() and (has_runtime_surface(line.strip(), rules) or is_test_path(line.strip(), rules))
    ]


def code_unchanged_between(
    repo_path: str,
    ran_sha: str,
    head: str,
    rules: dict[str, Any] | None = None,
) -> bool:
    """True when no runtime or test file changed between ``ran_sha`` and ``head``."""
    rules_key = json.dumps(rules, sort_keys=True) if rules is not None else ""
    key = (repo_path, f"{ran_sha}..{head}", rules_key)
    if key in _CODE_DIFF_CACHE:
        return _CODE_DIFF_CACHE[key]
    code, out, _ = run(
        ["git", "-C", repo_path, "-c", "core.quotePath=off", "diff", "--name-only", f"{ran_sha}..{head}"], timeout=60
    )
    if code != 0:
        _CODE_DIFF_CACHE[key] = False
        return False
    changed = [
        line.strip()
        for line in (out or "").splitlines()
        if line.strip() and (has_runtime_surface(line.strip(), rules) or is_test_path(line.strip(), rules))
    ]
    same = not changed
    _CODE_DIFF_CACHE[key] = same
    return same


def exemption_covers(
    local: dict[str, Any],
    repo_path: str,
    ran_sha: str,
    head: str,
    rules: dict[str, Any] | None = None,
) -> bool:
    """Honour an e2e exemption only when it enumerates the exact changed files."""
    exc = local.get("e2e_exemption") or {}
    declared = sorted(str(p) for p in (exc.get("code_delta") or []))
    if not declared or not repo_path or not ran_sha:
        return False
    if str(exc.get("reason") or "").strip() == "":
        return False
    return declared == sorted(code_delta(repo_path, ran_sha, head, rules))


def worktree_state(repo_path: str, branch: str) -> dict[str, Any]:
    """Measure the state of the worktree checking out ``branch`` (if any)."""
    if not repo_path or not branch:
        return {"available": False, "state": "none"}
    code, _, _ = run(["git", "-C", repo_path, "rev-parse", "--verify", "--quiet", branch])
    if code != 0:
        return {"available": False, "state": "none"}
    listing = run(["git", "-C", repo_path, "worktree", "list", "--porcelain"])
    wt_path, current = "", ""
    for line in listing[1].splitlines() if listing[0] == 0 else []:
        if line.startswith("worktree "):
            current = line[len("worktree ") :].strip()
        elif line.startswith("branch ") and line[len("branch ") :].strip() == f"refs/heads/{branch}":
            wt_path = current
    if not wt_path:
        return {"available": False, "state": "none"}
    gitdir = run(["git", "-C", wt_path, "rev-parse", "--path-format=absolute", "--git-dir"])
    gd = gitdir[1].strip() if gitdir[0] == 0 else ""
    merging = bool(gd) and Path(gd, "MERGE_HEAD").exists()
    status = run(["git", "-C", wt_path, "status", "--porcelain", "--untracked-files=all"])
    changed = [ln for ln in status[1].splitlines() if ln.strip()] if status[0] == 0 else []
    return {
        "available": True,
        "path": wt_path,
        "merging": merging,
        "changed_count": len(changed),
        "state": "merging" if merging else ("dirty" if changed else "clean"),
    }


def e2e_stale(
    local: dict[str, Any],
    head: str,
    repo_path: str = "",
    rules: dict[str, Any] | None = None,
    *,
    strict_exact_head: bool = False,
) -> tuple[bool, str]:
    """Return ``(is_stale, joined_shas)`` for executed e2e rows.

    When ``strict_exact_head`` is True (blocking E2E gate), any executed row whose SHA does not
    identify the exact current ``head`` is stale so earlier commits cannot satisfy exact-HEAD proof.
    """
    ran = [c for c in local.get("e2e") or [] if c.get("status") in {"pass", "fail"}]
    shas = local.get("e2e_shas") or []
    stale = False
    for row in ran:
        row_sha = row.get("sha") or ""
        if sha_matches(row_sha, head):
            continue
        if not strict_exact_head:
            if repo_path and row_sha and code_unchanged_between(repo_path, row_sha, head, rules):
                continue
            if repo_path and row_sha and exemption_covers(local, repo_path, row_sha, head, rules):
                continue
        stale = True
        break
    return stale, "/".join(shas)


def merge_status(git: Any, *, default_branch: str = "main", stage_branch: str = "stage") -> dict[str, Any]:
    """Check whether ``stage_branch`` merges cleanly onto ``origin/<default_branch>`` without touching worktree."""
    base_ref = f"origin/{default_branch}"
    code, out_txt, err = git("merge-tree", "--write-tree", base_ref, stage_branch)
    if code not in (0, 1):
        base = git("merge-base", base_ref, stage_branch)[1].strip()
        code, out_txt, err = git("merge-tree", base, base_ref, stage_branch) if base else (2, "", "no merge base")
        conflicts = list(re.findall(r"Merge conflict in (\S+)", out_txt))
        if code == 0 and not conflicts:
            return {"clean": True, "conflicts": [], "error": ""}
        return {"clean": False, "conflicts": conflicts, "error": "" if conflicts else (err or out_txt).strip()[-300:]}

    lines = out_txt.splitlines()
    conflicts = []
    for line in lines[1:]:
        if not line.strip():
            break
        conflicts.append(line.rsplit("\t", 1)[-1].strip())
    if code == 0:
        return {"clean": True, "conflicts": [], "error": ""}
    return {
        "clean": False,
        "conflicts": conflicts,
        "error": "" if conflicts else (err or "merge-tree failed").strip()[-300:],
    }


_HEX_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")


def _default_deployed_stamp_path(repo_path: str, git: Any) -> Path:
    """Resolve ``<main-repo-root>/.pi/tmp/statuspage/deployed.json`` for ``repo_path``."""
    base = Path(repo_path)
    code, common_raw, _ = git("rev-parse", "--git-common-dir")
    if code == 0 and common_raw.strip():
        common = Path(common_raw.strip())
        if not common.is_absolute():
            common = base / common
        try:
            resolved_common = common.resolve()
        except OSError:
            resolved_common = common
        if resolved_common.name == ".git":
            base = resolved_common.parent
    return base / ".pi" / "tmp" / "statuspage" / "deployed.json"


def _read_deployed_stamp(out: Path, git: Any, *, repo_path: str = "") -> dict[str, str]:
    """Read and git-verify ``deployed.json`` from ``out`` (falling back to main checkout default)."""
    empty = {"sha": "", "branch": "", "deployed_at": ""}
    deployed_path = out / "deployed.json"
    if not deployed_path.exists() and repo_path:
        fallback = _default_deployed_stamp_path(repo_path, git)
        if fallback != deployed_path and fallback.is_file():
            deployed_path = fallback
    if not deployed_path.is_file():
        return empty
    try:
        raw = json.loads(deployed_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        log.warning("deployed.json is not valid JSON path=%s error=%s", deployed_path, exc)
        return empty
    if not isinstance(raw, dict):
        log.warning("deployed.json must be a JSON object path=%s", deployed_path)
        return empty
    raw_sha = str(raw.get("sha") or "").strip()
    if not _HEX_SHA_RE.fullmatch(raw_sha):
        log.warning("deployed.json has invalid sha path=%s", deployed_path)
        return empty
    code, out_txt, _ = git("rev-parse", "--verify", "--quiet", f"{raw_sha}^{{commit}}")
    if code != 0:
        log.debug("deployed.json sha does not resolve in git path=%s sha=%s", deployed_path, raw_sha[:12])
        return empty
    return {
        "sha": out_txt.strip(),
        "branch": str(raw.get("branch") or "").strip(),
        "deployed_at": str(raw.get("deployed_at") or "").strip(),
    }


def _local_commit_exists(git: Any, sha: str) -> bool | None:
    """Return True if ``sha`` resolves to a local commit, False if absent, None on git error."""
    rc, _, err = git("rev-parse", "--verify", "--quiet", f"{sha}^{{commit}}")
    if rc == 0:
        return True
    # `run()` returns rc=1 with non-empty stderr on TimeoutExpired/OSError;
    # git's `--quiet` missing-object exit is rc=1 with empty stderr.
    if rc == 1 and not err.strip():
        return False
    return None


def _is_ancestor_of_local(git: Any, pr_head: str, target_sha: str, *, pr_head_local: bool | None) -> bool | None:
    """Return whether ``pr_head`` is an ancestor of already-verified local commit ``target_sha``.

    A valid hex commit absent from the local object DB cannot be an ancestor of a local commit
    (git object-graph closure), so ``pr_head_local is False`` cleanly returns ``False``.
    Returns ``None`` only for invalid/missing SHAs or genuine git execution/timeout errors.
    """
    if pr_head_local is False:
        return False
    if pr_head_local is None:
        return None
    rc, _, err = git("merge-base", "--is-ancestor", pr_head, target_sha)
    if rc == 0:
        return True
    if rc == 1 and not err.strip():
        return False
    return None


_REFLOG_INTEGRATION_PREFIXES = ("merge ", "pull ")


def _target_reflog_subjects(git: Any, ref_names: Sequence[str], target_all_commits: set[str]) -> list[str]:
    """Return reflog subjects for merge/pull moves whose commit is still in ``base_ref..target_sha``."""
    if not target_all_commits:
        return []
    subjects: list[str] = []
    for ref_name in dict.fromkeys(r.strip() for r in ref_names if r and r.strip() and not r.strip().startswith("-")):
        rc, out_txt, _ = git("log", "-g", "--format=%H%x00%gs", ref_name)
        if rc != 0:
            continue
        for line in out_txt.splitlines():
            if "\x00" not in line:
                continue
            sha, subj = line.split("\x00", 1)
            sha = sha.strip()
            subj = subj.strip()
            if not sha or not subj or not subj.lower().startswith(_REFLOG_INTEGRATION_PREFIXES):
                continue
            if sha in target_all_commits:
                subjects.append(subj)
    return subjects


def _target_non_base_commits(git: Any, base_ref: str, target_sha: str) -> tuple[set[str], set[str]]:
    """Return ``(all_non_base_commits, side_branch_commits)`` for ``base_ref..target_sha``.

    ``side_branch_commits`` excludes ``target_sha``'s first-parent spine so unmerged PRs that
    branched from or merged ``target_sha`` are not mistaken for already-integrated PRs.
    """
    if git("rev-parse", "--verify", "--quiet", f"{base_ref}^{{commit}}")[0] != 0:
        return set(), set()
    rc, rev_out, _ = git("rev-list", f"{base_ref}..{target_sha}")
    all_commits = {line.strip() for line in rev_out.splitlines() if line.strip()} if rc == 0 else set()
    if not all_commits:
        return set(), set()
    fp_rc, fp_out, _ = git("rev-list", "--first-parent", f"{base_ref}..{target_sha}")
    first_parents = {line.strip() for line in fp_out.splitlines() if line.strip()} if fp_rc == 0 else set()
    return all_commits, all_commits - first_parents


def _merge_subject_mentions_pr(subject: str, pr_branch: str, pr_number: Any) -> bool:
    """Return True when a merge commit subject clearly names ``pr_branch`` or ``pull request #<N>``."""
    if pr_branch:
        escaped = re.escape(pr_branch)
        if re.search(
            rf"(?:^|[\s'\"`]|(?:remotes/[^/\s]+/|origin/|upstream/|from\s+[^/\s]+/)){escaped}(?:$|[\s'\"`,:;)])",
            subject,
        ):
            return True
    if pr_number is not None and str(pr_number).isdigit():
        if re.search(rf"\bmerge\s+pull\s+request\s+#{re.escape(str(pr_number))}(?!\d)", subject, re.IGNORECASE):
            return True
    return False


def _has_older_pr_commit(
    git: Any,
    base_ref: str,
    target_sha: str,
    pr_head: str,
    pr_branch: str,
    pr_number: Any,
    *,
    default_branch: str = "main",
    pr_head_local: bool | None,
    target_side_commits: set[str],
    target_reflog_subjects: Sequence[str] = (),
) -> bool:
    """Return True if an older commit of this PR is already integrated into ``target_sha``."""
    if target_side_commits:
        candidate_refs: list[str] = []
        if pr_head_local is True and pr_head:
            candidate_refs.append(pr_head)
        if pr_branch and not pr_branch.startswith("-"):
            for ref in (f"refs/heads/{pr_branch}", f"refs/remotes/origin/{pr_branch}"):
                if git("rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")[0] == 0:
                    candidate_refs.append(ref)
        for ref in dict.fromkeys(candidate_refs):
            rc, rev_out, _ = git("rev-list", "--first-parent", f"{base_ref}..{ref}")
            if rc == 0 and any(sha.strip() in target_side_commits for sha in rev_out.splitlines() if sha.strip()):
                return True
    match_branch = pr_branch if (pr_branch and pr_branch != default_branch and not pr_branch.startswith("-")) else ""
    if any(_merge_subject_mentions_pr(subj, match_branch, pr_number) for subj in target_reflog_subjects):
        return True
    needles: list[str] = []
    if match_branch:
        needles.append(match_branch)
    if pr_number is not None and str(pr_number).isdigit():
        needles.append(f"#{pr_number}")
    for needle in needles:
        rc, log_out, _ = git("log", "--merges", "-i", "--fixed-strings", f"--grep={needle}", "--format=%s", target_sha)
        if rc == 0 and any(
            _merge_subject_mentions_pr(subj.strip(), match_branch, pr_number)
            for subj in log_out.splitlines()
            if subj.strip()
        ):
            return True
    return False


def collect_stage(
    repo_path: str,
    out: Path,
    prs: list[dict[str, Any]] | None = None,
    no_pr: list[dict[str, Any]] | None = None,
    *,
    default_branch: str = "main",
    stage_branch: str = "stage",
) -> dict[str, Any]:
    """Read-only git facts about the local integration branch (default ``stage``)."""

    def git(*args: str) -> tuple[int, str, str]:
        return run(["git", "-C", repo_path, *args])

    base_ref = f"origin/{default_branch}"
    code, out_txt, _ = git("rev-parse", "--verify", "--quiet", f"{stage_branch}^{{commit}}")
    if code != 0:
        for pr in prs or []:
            pr["stage_status"] = None
        for wt in no_pr or []:
            wt["stage_status"] = None
        return {
            "available": False,
            "branch": stage_branch,
            "error": f"no {stage_branch} branch in {repo_path}",
            "repo_path": repo_path,
            "prs": [],
            "worktrees": [],
            "checks": {"suites": [], "stale_reason": f"{stage_branch} not found"},
        }
    head = out_txt.strip()
    head_short = head[:8]

    _, head_line, _ = git("log", "-1", "--format=%h %s %cr", stage_branch)
    _, parts, _ = git("log", "-1", "--format=%h%x00%s%x00%cr", stage_branch)
    pieces = (parts.strip().split("\x00") + ["", "", ""])[:3]

    _, base_txt, _ = git("rev-parse", "--short=8", base_ref)
    _, counts, _ = git("rev-list", "--left-right", "--count", f"{base_ref}...{stage_branch}")
    behind, ahead = (counts.split() + ["?", "?"])[:2] if counts.strip() else ("?", "?")

    _, branch, _ = git("rev-parse", "--abbrev-ref", "HEAD")
    branch = branch.strip() or "(detached)"

    deployed_stamp = _read_deployed_stamp(out, git, repo_path=repo_path)
    deployed_sha_full = deployed_stamp["sha"]
    deployed_sha_short = deployed_sha_full[:8] if deployed_sha_full else ""
    deployed_at = deployed_stamp["deployed_at"] if deployed_sha_full else ""
    deployed_branch = deployed_stamp["branch"] if deployed_sha_full else ""
    stage_head_deployed = bool(
        deployed_sha_full
        and (
            sha_matches(deployed_sha_full, head) or git("merge-base", "--is-ancestor", head, deployed_sha_full)[0] == 0
        )
    )
    stage_deployed = {
        "sha": deployed_sha_full,
        "sha_short": deployed_sha_short,
        "branch": deployed_branch,
        "deployed_at": deployed_at,
        "matches_stage_head": stage_head_deployed,
    }

    stage_all_commits: set[str] | None = None
    stage_side_commits: set[str] = set()
    stage_reflog_subjects: list[str] | None = None
    deployed_all_commits: set[str] | None = None
    deployed_side_commits: set[str] = set()
    deployed_reflog_subjects: list[str] | None = None

    def _ensure_stage_history() -> tuple[set[str], list[str]]:
        nonlocal stage_all_commits, stage_side_commits, stage_reflog_subjects
        if stage_all_commits is None:
            stage_all_commits, stage_side_commits = _target_non_base_commits(git, base_ref, head)
            stage_reflog_subjects = _target_reflog_subjects(git, [stage_branch], stage_all_commits)
        return stage_side_commits, stage_reflog_subjects or []

    def _ensure_deployed_history() -> tuple[set[str], list[str]]:
        nonlocal deployed_all_commits, deployed_side_commits, deployed_reflog_subjects
        if not deployed_sha_full:
            return set(), []
        if sha_matches(deployed_sha_full, head):
            return _ensure_stage_history()
        if deployed_all_commits is None:
            deployed_all_commits, deployed_side_commits = _target_non_base_commits(git, base_ref, deployed_sha_full)
            deployed_reflog_subjects = _target_reflog_subjects(
                git, [deployed_branch, stage_branch], deployed_all_commits
            )
        return deployed_side_commits, deployed_reflog_subjects or []

    def _compute_entry_stage_status(
        entry_head: str,
        entry_branch: str,
        pr_number: Any = None,
        *,
        head_local: bool | None = None,
    ) -> dict[str, Any]:
        entry_head_local = (
            head_local
            if head_local is not None
            else (_local_commit_exists(git, entry_head) if _HEX_SHA_RE.fullmatch(entry_head) else None)
        )
        in_stage = _is_ancestor_of_local(git, entry_head, head, pr_head_local=entry_head_local)
        if in_stage is True:
            stage_state = "latest"
        elif in_stage is None:
            stage_state = "unknown"
        else:
            s_side, s_reflog = _ensure_stage_history()
            stage_state = (
                "stale"
                if _has_older_pr_commit(
                    git,
                    base_ref,
                    head,
                    entry_head,
                    entry_branch,
                    pr_number,
                    default_branch=default_branch,
                    pr_head_local=entry_head_local,
                    target_side_commits=s_side,
                    target_reflog_subjects=s_reflog,
                )
                else "absent"
            )

        entry_deployed = (
            False
            if not deployed_sha_full
            else _is_ancestor_of_local(git, entry_head, deployed_sha_full, pr_head_local=entry_head_local)
        )
        if not deployed_sha_full:
            deploy_state = "absent"
        elif entry_deployed is True:
            deploy_state = "latest"
        elif entry_deployed is None:
            deploy_state = "unknown"
        else:
            d_side, d_reflog = _ensure_deployed_history()
            deploy_state = (
                "stale"
                if _has_older_pr_commit(
                    git,
                    base_ref,
                    deployed_sha_full,
                    entry_head,
                    entry_branch,
                    pr_number,
                    default_branch=default_branch,
                    pr_head_local=entry_head_local,
                    target_side_commits=d_side,
                    target_reflog_subjects=d_reflog,
                )
                else "absent"
            )

        return {
            "branch": stage_branch,
            "in_stage": in_stage,
            "stage_state": stage_state,
            "deployed": entry_deployed,
            "deploy_state": deploy_state,
            "deployed_sha": deployed_sha_short,
            "deployed_at": deployed_at,
        }

    inclusion = []
    for pr in prs or []:
        if pr.get("error"):
            pr["stage_status"] = None
            continue
        pr_head = str(pr.get("head") or "").strip()
        pr_branch = str(pr.get("branch") or "").strip()
        pr_number = pr.get("number")
        st = _compute_entry_stage_status(pr_head, pr_branch, pr_number)
        pr["stage_status"] = st
        inclusion.append({
            "number": pr_number,
            "head": pr_head[:8],
            "in_stage": st["in_stage"],
            "stage_state": st["stage_state"],
            "deployed": st["deployed"],
            "deploy_state": st["deploy_state"],
        })

    wt_inclusion = []
    for wt in no_pr or []:
        wt_branch = str(wt.get("branch") or "").strip()
        if wt.get("detached") or not wt_branch:
            wt["stage_status"] = None
            continue
        wt_head = ""
        wt_head_local: bool | None = None
        raw_head = str(wt.get("head") or wt.get("local_sha") or "").strip()
        if _HEX_SHA_RE.fullmatch(raw_head):
            wt_head = raw_head
        elif not wt_branch.startswith("-"):
            rc_wt, out_wt, err_wt = git("rev-parse", "--verify", "--quiet", f"refs/heads/{wt_branch}^{{commit}}")
            if rc_wt == 0 and out_wt.strip():
                wt_head = out_wt.strip()
                wt_head_local = True
            elif rc_wt == 1 and not err_wt.strip():
                raw_short = str(wt.get("head_short") or "").strip()
                if _HEX_SHA_RE.fullmatch(raw_short):
                    wt_head = raw_short
        else:
            raw_short = str(wt.get("head_short") or "").strip()
            if _HEX_SHA_RE.fullmatch(raw_short):
                wt_head = raw_short
        st = _compute_entry_stage_status(wt_head, wt_branch, wt.get("pr"), head_local=wt_head_local)
        wt["stage_status"] = st
        wt_inclusion.append({
            "branch": wt_branch,
            "head": (wt_head or str(wt.get("head_short") or ""))[:8],
            "in_stage": st["in_stage"],
            "stage_state": st["stage_state"],
            "deployed": st["deployed"],
            "deploy_state": st["deploy_state"],
        })

    merge = merge_status(git, default_branch=default_branch, stage_branch=stage_branch)

    checks_path = out / "stage-checks.json"
    record: dict[str, Any] = {}
    reason = ""
    in_lineage: bool | None = None
    if not checks_path.exists():
        reason = f"no stage-checks.json — nothing recorded for {stage_branch} yet"
    else:
        try:
            record = json.loads(checks_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            reason = "stage-checks.json is not valid JSON"
        else:
            recorded = record.get("sha") or ""
            if sha_matches(recorded, head):
                in_lineage = True
            else:
                rc = git("merge-base", "--is-ancestor", recorded, head)[0] if recorded else 128
                in_lineage = rc == 0 if rc in (0, 1) else False
                reason = record_reason(recorded, head_short, in_lineage)

    suites = []
    for suite in record.get("suites") or []:
        row = {
            "name": suite.get("name") or "?",
            "status": suite.get("status") or "pending",
            "detail": suite.get("detail") or "",
        }
        if reason:
            row = {
                **row,
                "status": "stale",
                "detail": f"stale — {reason}" + (f"; recorded {row['detail']}" if row["detail"] else ""),
            }
        suites.append(row)

    log.debug("collect_stage branch=%s prs=%d worktrees=%d", stage_branch, len(inclusion), len(wt_inclusion))
    return {
        "available": True,
        "branch": stage_branch,
        "repo_path": repo_path,
        "head": head,
        "head_short": head_short,
        "head_line": head_line.strip(),
        "subject": pieces[1],
        "age": pieces[2],
        "checked_out": branch,
        "checked_out_stage": branch == stage_branch,
        "base": {"ref": base_ref, "short": base_txt.strip()},
        "position": {"behind": behind, "ahead": ahead, "line": f"{behind}/{ahead}"},
        "deployed": stage_deployed,
        "prs": inclusion,
        "worktrees": wt_inclusion,
        "merge": merge,
        "checks": {
            "sha": (record.get("sha") or "")[:12],
            "head": head_short,
            "recorded_sha_in_lineage": in_lineage,
            "generated_at": record.get("generated_at") or "",
            "stale_reason": reason,
            "suites": suites,
        },
    }


def _resolve_stage_branch(stage_setting: Any, repo_path: str, out: Path) -> str | None:
    """Resolve active integration branch name or ``None`` when disabled/absent."""
    if stage_setting is False:
        return None
    if isinstance(stage_setting, str):
        val = stage_setting.strip()
        if val.lower() == "off":
            return None
        if val.lower() != "auto" and val:
            return val
    elif stage_setting is True:
        return "stage"
    # "auto": track local `stage` branch only when the ref or stage-checks.json exists.
    if (out / "stage-checks.json").exists():
        return "stage"
    code, _, _ = run(["git", "-C", repo_path, "rev-parse", "--verify", "--quiet", "stage^{commit}"], timeout=15)
    return "stage" if code == 0 else None


def _stage_should_run(stage_enabled: Any, repo_path: str, out: Path) -> bool:
    return _resolve_stage_branch(stage_enabled, repo_path, out) is not None


def _attention_should_run(attention_enabled: Any, out: Path) -> bool:
    if attention_enabled is True:
        return True
    if attention_enabled is False:
        return False
    return (out / "attention.json").exists()


def coms_cwd_slugs(repo_path: Path) -> list[str]:
    """Return candidate COMS project directory slugs for ``repo_path`` (deduplicated)."""
    resolved = str(_safe_resolve_or_lexical(repo_path))
    regex_slug = re.sub(r"[^A-Za-z0-9]+", "__", resolved).strip("_")
    slash_slug = resolved.lstrip("/").replace("/", "__")
    slugs: list[str] = []
    for slug in (regex_slug, slash_slug):
        if slug and slug not in slugs:
            slugs.append(slug)
    return slugs


def _is_supervised_peer(raw: dict[str, Any]) -> bool:
    """Return True for supervised COMS peers in a pi-ws-server /api/coms/peers payload."""
    supervised = raw.get("supervised")
    if isinstance(supervised, bool):
        return supervised
    return bool(str(raw.get("container") or "").strip()) or raw.get("remote") is True


DEFAULT_PIDASH_PORT = 19190
DEFAULT_PI_WS_PORT = 19192
_PI_WS_LOCKFILE_MAX_BYTES = 4096
_UNSET: Any = object()
_ACTIVE_AGENT_STATUSES = frozenset({"running", "queued", "pending", "starting"})


def _parse_port(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if 1 <= value <= 65535 else None
    if isinstance(value, str) and value.strip().isdigit():
        port = int(value.strip())
        return port if 1 <= port <= 65535 else None
    return None


def _resolve_local_probe_host(bind: str) -> str:
    """Resolve a daemon bind address into a local HTTP probe host (IPv6 bracketed)."""
    clean = bind.strip()
    if clean.startswith("[") and clean.endswith("]"):
        clean = clean[1:-1].strip()
    lower = clean.lower()
    if lower in ("", "0.0.0.0", "localhost"):
        return "127.0.0.1"
    if lower in ("::", "0:0:0:0:0:0:0:0", "::1", "0:0:0:0:0:0:0:1"):
        return "[::1]"
    if ":" in clean:
        return f"[{clean}]"
    return clean


def _read_pi_ws_settings(repo_path: Path | str | None = None) -> tuple[int | None, str | None]:
    """Read ``pi_ws_port`` (project then global) and global-only ``pi_ws_bind`` from ``pi-config-settings.json(c)``."""
    port: int | None = None
    bind: str | None = None
    if repo_path is not None and str(repo_path).strip():
        repo_dir = Path(repo_path) / ".pi"
        if _unavailable_network_mount(repo_dir) is None:
            for candidate in (repo_dir / "pi-config-settings.json", repo_dir / "pi-config-settings.jsonc"):
                raw = _read_json_object(candidate)
                if not raw:
                    continue
                port = _parse_port(raw.get("pi_ws_port"))
                if port is not None:
                    break
    global_dir = Path.home() / ".pi"
    if _unavailable_network_mount(global_dir) is None:
        for candidate in (global_dir / "pi-config-settings.json", global_dir / "pi-config-settings.jsonc"):
            raw = _read_json_object(candidate)
            if not raw:
                continue
            if port is None:
                port = _parse_port(raw.get("pi_ws_port"))
            if bind is None:
                raw_bind = raw.get("pi_ws_bind")
                if isinstance(raw_bind, str) and raw_bind.strip():
                    bind = raw_bind.strip()
            if port is not None and bind is not None:
                break
    return port, bind


def _read_daemon_lockfile(lock_path: Path) -> tuple[int | None, str | None]:
    """Read ``{port, bind}`` from a daemon lockfile (regular file, no symlink, <= 4096B)."""
    if _unavailable_network_mount(lock_path) is not None:
        return None, None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(lock_path, flags)
    except OSError:
        return None, None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > _PI_WS_LOCKFILE_MAX_BYTES:
            return None, None
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            fd = -1
            raw_text = fh.read(_PI_WS_LOCKFILE_MAX_BYTES + 1)
        if len(raw_text.encode("utf-8")) > _PI_WS_LOCKFILE_MAX_BYTES:
            return None, None
        data = json.loads(raw_text)
    except (OSError, UnicodeDecodeError, ValueError, json.JSONDecodeError):
        return None, None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
    if not isinstance(data, dict):
        return None, None
    port = _parse_port(data.get("port"))
    raw_bind = data.get("bind")
    bind = raw_bind.strip() if isinstance(raw_bind, str) and raw_bind.strip() else None
    return port, bind


def _read_pi_ws_lockfile() -> tuple[int | None, str | None]:
    """Read ``{port, bind}`` from the pi-ws-server lockfile (regular file, no symlink, <= 4096B)."""
    env_lock = (os.environ.get("PI_WS_LOCKFILE") or "").strip()
    lock_path = Path(env_lock).expanduser() if env_lock else (Path.home() / ".pi" / "pi-ws-server.lock")
    return _read_daemon_lockfile(lock_path)


def _read_pidiff_lockfile() -> tuple[int | None, str | None]:
    """Read ``{port, bind}`` from ``~/.pi/pidiff-server.lock`` (regular file, no symlink, <= 4096B)."""
    env_lock = (os.environ.get("PI_PIDIFF_LOCKFILE") or "").strip()
    lock_path = Path(env_lock).expanduser() if env_lock else (Path.home() / ".pi" / "pidiff-server.lock")
    return _read_daemon_lockfile(lock_path)


def _probe_pidiff_health(port: int, bind: str | None = None, *, timeout: float = 1.5) -> dict[str, Any] | None:
    """Probe pidiff-server ``/api/health`` directly; return validated health payload or None."""
    host = _resolve_local_probe_host(bind or "127.0.0.1")
    url = f"http://{host}:{port}/api/health"
    req = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if not (200 <= resp.status < 300):
                return None
            data = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError, TimeoutError):
        return None
    if isinstance(data, dict) and (data.get("status") == "ok" or data.get("ok") is True):
        return data
    return None


def _pi_ws_api_base(repo_path: Path | str | None = None) -> str:
    """Discover pi-ws-server HTTP base URL from PI_WS_URL, lockfile, env, settings, or defaults."""
    raw_url = (os.environ.get("PI_WS_URL") or "").strip()
    if raw_url:
        parsed = urllib.parse.urlsplit(raw_url)
        scheme = parsed.scheme.lower()
        if scheme in ("http", "https", "ws", "wss") and parsed.netloc:
            http_scheme = "https" if scheme in ("https", "wss") else "http"
            trimmed_path = re.sub(r"/ws/(?:client|peer)$", "", parsed.path.rstrip("/"), flags=re.IGNORECASE)
            base_path = "" if trimmed_path == "/" else trimmed_path
            return f"{http_scheme}://{parsed.netloc}{base_path}"

    port, bind = _read_pi_ws_lockfile()
    if port is None:
        port = _parse_port(os.environ.get("PI_WS_PORT"))
    if bind is None:
        env_bind = (os.environ.get("PI_WS_BIND") or "").strip()
        bind = env_bind or None
    if port is None or bind is None:
        cfg_port, cfg_bind = _read_pi_ws_settings(repo_path)
        if port is None:
            port = cfg_port
        if bind is None:
            bind = cfg_bind

    host = _resolve_local_probe_host(bind or "127.0.0.1")
    return f"http://{host}:{port or DEFAULT_PI_WS_PORT}"


def _fetch_pi_ws_json_status(
    path: str, *, timeout: float = 2.0, repo_path: Path | str | None = None
) -> tuple[int | None, Any | None]:
    """GET a pi-ws-server JSON endpoint, returning ``(http_status, data)``."""
    url = f"{_pi_ws_api_base(repo_path)}{path}"
    headers = {"Accept": "application/json"}
    token = (os.environ.get("PI_WS_TOKEN") or "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, method="GET", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            if not (200 <= status < 300):
                return status, None
            return status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, None
    except (urllib.error.URLError, OSError, ValueError, TimeoutError):
        return None, None


def _fetch_pi_ws_json(path: str, *, timeout: float = 2.0, repo_path: Path | str | None = None) -> Any | None:
    """GET a pi-ws-server JSON endpoint; return None quietly on any error."""
    _, data = _fetch_pi_ws_json_status(path, timeout=timeout, repo_path=repo_path)
    return data


def _probe_pi_ws_health(repo_path: Path | str | None = None, *, timeout: float = 1.5) -> dict[str, Any] | None:
    """Probe pi-ws-server ``/api/health`` directly; return validated health payload or None."""
    data = _fetch_pi_ws_json("/api/health", timeout=timeout, repo_path=repo_path)
    if isinstance(data, dict) and data.get("service") == "pi-ws-server" and data.get("status") == "ok":
        return data
    return None


def _normalize_pi_ws_session(raw: dict[str, Any]) -> dict[str, Any]:
    """Normalize a ``WsHubSessionRecord`` for ``_match_pidash_session`` and ``collect_daemons``."""
    record = dict(raw)
    if "active" not in record:
        record["active"] = True
    if not record.get("comsProject") and record.get("project"):
        record["comsProject"] = record["project"]
    if not record.get("comsName") and record.get("cname"):
        record["comsName"] = record["cname"]
    return record


def _fetch_sessions_json(*, repo_path: Path | str | None = None, timeout: float = 2.0) -> list[dict[str, Any]] | None:
    """Fetch live sessions from pi-ws-server ``/api/sessions``."""
    ws_data = _fetch_pi_ws_json("/api/sessions", timeout=timeout, repo_path=repo_path)
    if isinstance(ws_data, dict) and isinstance(ws_data.get("sessions"), list):
        return [_normalize_pi_ws_session(s) for s in ws_data["sessions"] if isinstance(s, dict)]
    return None


def is_remote_interactive_session(session: Any) -> bool:
    """True for a live Pi session that a user runs on another machine (no peer, no subagent)."""
    return (
        isinstance(session, dict)
        and session.get("remote") is True
        and session.get("active") is not False
        and session.get("supervised") is not True
        and session.get("supervisedPeer") is not True
        and session.get("subagentChild") is not True
    )


def session_repo_origin(session: dict[str, Any]) -> str:
    """Repo identity that the session itself reported, or ``""``."""
    repo = session.get("repo")
    return str(repo.get("origin") or "") if isinstance(repo, dict) else ""


def match_remote_interactive_sessions(sessions: list[dict[str, Any]] | None, identity: str) -> dict[str, Any]:
    """Match live remote interactive Pi sessions that work in the repo ``identity``.

    Only the repo identity counts: the same folder name or path on two machines says nothing.
    """
    matched: dict[str, str] = {}
    if identity and isinstance(sessions, list):
        for s in sessions:
            if not is_remote_interactive_session(s) or session_repo_origin(s).lower() != identity.lower():
                continue
            sid = str(s.get("sessionId") or "").strip()
            if sid:
                matched[sid] = str(s.get("machine") or "").strip()
    return {
        "count": len(matched),
        "machines": sorted({m for m in matched.values() if m}),
        "session_ids": sorted(matched),
    }


def _pidash_api_base() -> str:
    """Discover PiDash HTTP base URL from PI_PIDASH_PORT, ~/.pi/pidash.lock, PI_WS_BIND, or pi_ws_bind."""
    env_port = _parse_port(os.environ.get("PI_PIDASH_PORT"))
    port = env_port
    bind: str | None = None
    lock_path = Path.home() / ".pi" / "pidash.lock"
    if _unavailable_network_mount(lock_path) is None:
        try:
            lock_data = json.loads(lock_path.read_text(encoding="utf-8"))
            if isinstance(lock_data, dict):
                lock_port = _parse_port(lock_data.get("port"))
                if port is None:
                    port = lock_port
                if env_port is None or lock_port == env_port:
                    raw_bind = lock_data.get("bind")
                    if isinstance(raw_bind, str) and raw_bind.strip():
                        bind = raw_bind.strip()
        except (OSError, json.JSONDecodeError):
            pass
    if bind is None:
        bind = (os.environ.get("PI_WS_BIND") or "").strip() or _read_pi_ws_settings()[1]
    host = _resolve_local_probe_host(bind or "127.0.0.1")
    return f"http://{host}:{port or DEFAULT_PIDASH_PORT}"


def _fetch_pidash_json(path: str, timeout: float = 2.0) -> Any | None:
    """GET a PiDash loopback JSON endpoint; return None quietly on any error."""
    url = f"{_pidash_api_base()}{path}"
    req = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if not (200 <= resp.status < 300):
                return None
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError, TimeoutError):
        return None


def _has_active_workload_agents(peer: dict[str, Any] | Any) -> bool:
    if not isinstance(peer, dict):
        return False
    workload = peer.get("workload")
    return isinstance(workload, dict) and _non_neg_int(workload.get("agents")) > 0


def _is_peer_busy(peer: dict[str, Any] | Any) -> bool:
    """Return True when a COMS peer is actively busy or running async subagents."""
    if not isinstance(peer, dict):
        return False
    return (
        bool(peer.get("busy"))
        or str(peer.get("status") or "").lower() == "working"
        or _has_active_workload_agents(peer)
    )


def _collect_coms_peers_from_pi_ws(
    slugs: list[str],
    *,
    repo_path: Path | None = None,
) -> list[dict[str, Any]] | None:
    """Query pi-ws-server ``/api/coms/peers``; return None if unreachable."""
    api_reachable = False
    peers: list[dict[str, Any]] = []
    seen_names: set[str] = set()

    for slug in slugs:
        query = urllib.parse.urlencode({"project": slug})
        data = _fetch_pi_ws_json(f"/api/coms/peers?{query}", repo_path=repo_path)
        if not isinstance(data, dict) or not isinstance(data.get("peers"), list):
            continue
        api_reachable = True
        for raw in data["peers"]:
            if not isinstance(raw, dict) or raw.get("alive") is False:
                continue
            if not _is_supervised_peer(raw):
                log.debug(
                    "skipping non-supervised pi-ws-server coms peer %s (project=%s)",
                    raw.get("cname") or raw.get("name") or raw.get("sessionId"),
                    raw.get("project") or slug,
                )
                continue
            name = str(raw.get("cname") or raw.get("name") or raw.get("sessionId") or "")
            if not name or name in seen_names:
                continue
            seen_names.add(name)
            raw_workload = raw.get("workload")
            workload_raw: dict[str, Any] = raw_workload if isinstance(raw_workload, dict) else {}
            ctx_pct = (
                raw.get("contextUsedPct") if raw.get("contextUsedPct") is not None else raw.get("context_used_pct")
            )
            raw_queue = raw.get("queueDepth") if raw.get("queueDepth") is not None else raw.get("queue_depth")
            container = str(raw.get("container") or "").strip()
            if not container and str(raw.get("backend") or "").strip().lower() == "podman":
                machine = str(raw.get("machine") or "").strip()
                if machine.startswith("pi-peer-"):
                    container = machine
            peer: dict[str, Any] = {
                "name": name,
                "project": str(raw.get("project") or slug),
                "session_id": str(raw.get("sessionId") or raw.get("session_id") or ""),
                "model": str(raw.get("model") or ""),
                "cwd": str(raw.get("cwd") or "").rstrip("/"),
                "busy": _is_peer_busy(raw),
                "context_used_pct": (
                    ctx_pct if isinstance(ctx_pct, (int, float)) and not isinstance(ctx_pct, bool) else None
                ),
                "queue_depth": int(raw_queue or 0),
                "purpose": str(raw.get("purpose") or ""),
                "heartbeat_at": str(raw.get("heartbeatAt") or raw.get("heartbeat_at") or raw.get("lastSeenAt") or ""),
                "pr": None,
                "branch": str(raw.get("branch") or ""),
                "workload": {
                    "tasks": _non_neg_int(workload_raw.get("tasks")),
                    "agents": _non_neg_int(workload_raw.get("agents")),
                    "crons": _non_neg_int(workload_raw.get("crons")),
                },
            }
            if container:
                peer["container"] = container
            is_remote = raw.get("remote") is True
            machine = str(raw.get("machine") or "").strip()
            if is_remote:
                peer["remote"] = True
            if machine:
                peer["machine"] = machine
            peers.append(peer)

    if not api_reachable:
        return None
    peers.sort(key=lambda p: (not p["busy"], p["name"].lower()))
    return peers


def collect_coms_peers(repo_path: Path) -> list[dict[str, Any]]:
    """Collect live COMS peers from pi-ws-server (warns with /pi-ws start guidance when unreachable)."""
    slugs = coms_cwd_slugs(repo_path)
    ws_peers = _collect_coms_peers_from_pi_ws(slugs, repo_path=repo_path)
    if ws_peers is None:
        if slugs:
            log.warning(
                "pi-ws-server unreachable at %s while collecting COMS peers for %s — run /pi-ws start",
                _pi_ws_api_base(repo_path),
                repo_path,
            )
        return []
    return ws_peers


def collect_remote_coms_peers(remote: RemoteRepo) -> list[dict[str, Any]]:
    """Live COMS peers in the worktrees of a repo on another machine."""
    slugs: dict[str, None] = {}
    for wt in remote.worktrees:
        path = str(wt["path"]).strip("/")
        slugs[re.sub(r"[^A-Za-z0-9]+", "__", path).strip("_")] = None
        slugs[path.replace("/", "__")] = None
    peers = _collect_coms_peers_from_pi_ws([s for s in slugs if s]) or []
    # The same path can exist on this machine too.
    return [p for p in peers if p.get("machine") == remote.machine]


def _fetch_pidash_worktrees(repo_path: str) -> dict[str, Any] | None:
    """Fetch PiDash /api/worktrees?cwd=... once so callers can share branch and health data."""
    abs_repo = str(Path(repo_path).resolve())
    query = urllib.parse.urlencode({"cwd": abs_repo})
    data = _fetch_pidash_json(f"/api/worktrees?{query}")
    if isinstance(data, dict) and data.get("isGitRepo") and isinstance(data.get("worktrees"), list):
        return data
    return None


def _list_worktree_branches(repo_path: str, *, worktrees_data: Any = _UNSET) -> dict[str, str]:
    """Return ``{resolved_worktree_path: branch}`` via PiDash /api/worktrees, else git worktree list."""
    data = _fetch_pidash_worktrees(repo_path) if worktrees_data is _UNSET else worktrees_data
    if isinstance(data, dict) and data.get("isGitRepo") and isinstance(data.get("worktrees"), list):
        result: dict[str, str] = {}
        for wt in data["worktrees"]:
            if not isinstance(wt, dict) or not wt.get("path"):
                continue
            wt_path = str(_safe_resolve_or_lexical(str(wt["path"])))
            result[wt_path] = str(wt.get("branch") or "")
        return result

    code, out, _ = run(["git", "-C", repo_path, "worktree", "list", "--porcelain"], timeout=20)
    if code != 0:
        return {}
    result = {}
    cur_path, cur_branch = "", ""
    for line in out.splitlines():
        if line.startswith("worktree "):
            cur_path = str(_safe_resolve_or_lexical(line[len("worktree ") :].strip()))
        elif line.startswith("branch "):
            cur_branch = line[len("branch ") :].strip().removeprefix("refs/heads/")
        elif line == "" and cur_path:
            result[cur_path] = cur_branch
            cur_path, cur_branch = "", ""
    if cur_path:
        result[cur_path] = cur_branch
    return result


def collect_worktree_health(repo_path: str, *, worktrees_data: Any = _UNSET) -> dict[str, Any]:
    """Summarize dirty worktrees and ghost dirs from PiDash /api/worktrees."""
    data = _fetch_pidash_worktrees(repo_path) if worktrees_data is _UNSET else worktrees_data
    if not isinstance(data, dict) or not data.get("isGitRepo") or not isinstance(data.get("worktrees"), list):
        return {"available": False, "dirty_count": 0, "ghost_dir_count": 0, "dirty_worktrees": []}
    dirty_worktrees: list[dict[str, Any]] = []
    for wt in data["worktrees"]:
        if not isinstance(wt, dict):
            continue
        changed = int(wt.get("changedFiles") or 0)
        if bool(wt.get("dirty")) or changed > 0:
            wt_path = str(wt.get("path") or "")
            dirty_worktrees.append({
                "name": str(wt.get("name") or (Path(wt_path).name if wt_path else "?")),
                "path": wt_path,
                "branch": str(wt.get("branch") or ""),
                "changed_files": changed,
            })
    return {
        "available": True,
        "dirty_count": len(dirty_worktrees),
        "ghost_dir_count": int(data.get("ghostDirCount") or 0),
        "dirty_worktrees": dirty_worktrees,
    }


_SANDBOX_SOURCE_MAX_BYTES = 65536


def _safe_resolve_path(raw: str) -> Path | None:
    """Resolve an absolute filesystem path, returning None for empty or relative values."""
    cleaned = raw.strip()
    if not cleaned:
        return None
    path = Path(cleaned)
    if not path.is_absolute():
        return None
    if _unavailable_network_mount(cleaned) is not None:
        return Path(os.path.normpath(os.path.abspath(cleaned)))
    try:
        return path.resolve()
    except OSError:
        return Path(os.path.abspath(cleaned))


def _configured_sandbox_bases() -> set[Path]:
    """Return raw and resolved candidate base directories for Podman peer sandboxes."""
    env_dir = (os.environ.get("PI_COMS_SANDBOX_DIR") or "").strip()
    raw_base = Path(env_dir).expanduser() if env_dir else Path.home() / ".pi" / "sandboxes"
    bases = {raw_base, Path(os.path.abspath(str(raw_base)))}
    try:
        bases.add(raw_base.resolve())
    except OSError:
        pass
    return bases


def _sandbox_dir_for_workspace(cwd: Path) -> tuple[Path, str] | None:
    """Return ``(sandbox_dir, container_name)`` when ``cwd`` is inside a Podman peer workspace."""
    configured_bases = _configured_sandbox_bases()
    for candidate in (cwd, *cwd.parents):
        if candidate.name != "workspace":
            continue
        sandbox_dir = candidate.parent
        if not sandbox_dir.name.startswith("pi-peer-"):
            continue
        parent = sandbox_dir.parent
        parent_candidates = {parent}
        try:
            parent_candidates.add(parent.resolve())
        except OSError:
            pass
        if parent_candidates & configured_bases:
            return sandbox_dir, sandbox_dir.name
    return None


def _read_sandbox_source_metadata(sandbox_dir: Path) -> dict[str, Any] | None:
    """Safely read ``<sandbox_dir>/source.json`` without following symlinks or blocking on FIFOs."""
    source_path = sandbox_dir / "source.json"
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(source_path, flags)
    except FileNotFoundError:
        return None
    except OSError as exc:
        log.warning("failed to open sandbox source metadata %s: %s", source_path, exc)
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > _SANDBOX_SOURCE_MAX_BYTES:
            log.warning(
                "ignoring invalid sandbox source metadata %s (mode=%o size=%d)",
                source_path,
                st.st_mode,
                st.st_size,
            )
            return None
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            fd = -1
            raw_text = fh.read(_SANDBOX_SOURCE_MAX_BYTES + 1)
        if len(raw_text.encode("utf-8")) > _SANDBOX_SOURCE_MAX_BYTES:
            log.warning("ignoring oversized sandbox source metadata %s", source_path)
            return None
        parsed = json.loads(raw_text)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        log.warning("failed to read sandbox source metadata %s: %s", source_path, exc)
        return None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
    if not isinstance(parsed, dict):
        log.warning("ignoring non-object sandbox source metadata %s", source_path)
        return None
    return parsed


def _first_str(mapping: dict[str, Any], *keys: str) -> str:
    """Return the first non-empty stripped string value for ``keys`` in ``mapping``."""
    for key in keys:
        val = mapping.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _match_subagent_session(
    sub_sessions: list[Any],
    raw_sid: str,
    target_cwds: set[Path],
) -> dict[str, Any] | None:
    """Find the best matching entry in ``subagentSessions`` for a sandboxed agent."""
    tier2: dict[str, Any] | None = None
    tier3: dict[str, Any] | None = None
    for entry in sub_sessions:
        if not isinstance(entry, dict):
            continue
        if raw_sid and _first_str(entry, "sessionId") == raw_sid:
            return entry
        entry_cwd = _safe_resolve_path(str(entry.get("cwd") or ""))
        if entry_cwd is None or entry_cwd not in target_cwds:
            continue
        if raw_sid and _first_str(entry, "parentSessionId") == raw_sid:
            if tier2 is None:
                tier2 = entry
        elif tier3 is None:
            tier3 = entry
    return tier2 or tier3


def _match_pidash_session(
    sessions: list[Any],
    raw_sid: str,
    target_cwds: set[Path],
) -> dict[str, Any] | None:
    """Find the best matching entry in ``/api/sessions`` for a sandboxed agent."""
    exact_inactive: dict[str, Any] | None = None
    cwd_active: dict[str, Any] | None = None
    cwd_inactive: dict[str, Any] | None = None
    for entry in sessions:
        if not isinstance(entry, dict):
            continue
        is_active = bool(entry.get("active"))
        if raw_sid and _first_str(entry, "sessionId") == raw_sid:
            if is_active:
                return entry
            if exact_inactive is None:
                exact_inactive = entry
            continue
        entry_cwd = _safe_resolve_path(str(entry.get("cwd") or ""))
        if entry_cwd is None or entry_cwd not in target_cwds:
            continue
        if is_active:
            if cwd_active is None:
                cwd_active = entry
        elif cwd_inactive is None:
            cwd_inactive = entry
    return exact_inactive or cwd_active or cwd_inactive


def _running_agent_row(raw: dict[str, Any], status: str) -> dict[str, Any]:
    elapsed_raw = raw.get("elapsedMs")
    elapsed_ms = (
        int(elapsed_raw)
        if isinstance(elapsed_raw, (int, float)) and not isinstance(elapsed_raw, bool) and elapsed_raw >= 0
        else 0
    )
    return {
        "id": str(raw.get("id") or ""),
        "name": str(raw.get("name") or raw.get("agent") or raw.get("id") or "?"),
        "agent": str(raw.get("agent") or ""),
        "mode": str(raw.get("mode") or ""),
        "status": status,
        "elapsed_ms": elapsed_ms,
        "current_tool": str(raw.get("currentTool") or ""),
        "cwd": str(raw.get("cwd") or ""),
    }


def collect_remote_running_agents(remote: RemoteRepo) -> list[dict[str, Any]]:
    """Active agents of the sessions that work in a repo on another machine."""
    data = _fetch_pi_ws_json("/api/agents")
    if not isinstance(data, dict) or not isinstance(data.get("agents"), list):
        return []
    agents = [
        _running_agent_row(raw, status)
        for raw in data["agents"]
        if isinstance(raw, dict)
        and str(raw.get("sessionId") or "") in remote.session_ids
        and (status := str(raw.get("status") or "running").strip().lower()) in _ACTIVE_AGENT_STATUSES
    ]
    agents.sort(key=lambda a: (a["status"] != "running", a["name"].lower()))
    return agents


def collect_running_agents(
    repo_path: Path | str | None = None,
    *,
    worktrees_data: Any = _UNSET,
    sessions_data: Any = _UNSET,
) -> list[dict[str, Any]]:
    """Collect active (running/queued) async/sync agents from pi-ws-server ``/api/agents``.

    When ``repo_path`` is provided, only agents belonging to that repository, its
    linked git worktrees, or its Podman peer sandboxes are included.
    """
    data = _fetch_pi_ws_json("/api/agents", repo_path=repo_path)
    if not isinstance(data, dict) or not isinstance(data.get("agents"), list):
        return []

    target_repo: Path | None = Path(repo_path) if repo_path is not None else None
    repo_resolved: Path | None = None
    repo_slug_set: set[str] = set()
    if target_repo is not None:
        try:
            repo_resolved = target_repo.resolve()
        except OSError:
            repo_resolved = Path(os.path.abspath(str(target_repo)))
        try:
            repo_slug_set = set(coms_cwd_slugs(repo_resolved))
        except OSError:
            repo_slug_set = set()

    sub_sessions: list[Any] = data["subagentSessions"] if isinstance(data.get("subagentSessions"), list) else []
    worktree_roots: list[Path] | None = None
    sessions_loaded = False
    sessions_list: list[Any] = []

    def _get_worktree_roots(repo: Path) -> list[Path]:
        nonlocal worktree_roots
        if worktree_roots is None:
            branches = _list_worktree_branches(str(repo), worktrees_data=worktrees_data)
            worktree_roots = [p for raw_wt in branches if (p := _safe_resolve_path(raw_wt)) is not None]
        return worktree_roots

    def _matches_repo_or_worktree(candidate: Path, repo: Path, resolved: Path) -> bool:
        if candidate.is_relative_to(resolved):
            return True
        return any(candidate.is_relative_to(wt_root) for wt_root in _get_worktree_roots(repo))

    def _matches_slug_or_root(slug: str, root: str, repo: Path, resolved: Path) -> bool:
        if root:
            root_resolved = _safe_resolve_path(root)
            if root_resolved is not None:
                return _matches_repo_or_worktree(root_resolved, repo, resolved)
        return bool(slug and slug in repo_slug_set)

    def _get_sessions() -> list[Any]:
        nonlocal sessions_loaded, sessions_list
        if not sessions_loaded:
            sessions_loaded = True
            fetched = _fetch_sessions_json(repo_path=repo_path) if sessions_data is _UNSET else sessions_data
            sessions_list = fetched if isinstance(fetched, list) else []
        return sessions_list

    def _matches_sandbox_agent(
        raw: dict[str, Any],
        cwd_resolved: Path,
        sandbox_dir: Path,
        container_name: str,
        repo: Path,
        resolved: Path,
    ) -> bool:
        # 1. Authoritative on-disk <sandbox_dir>/source.json (sourceCwd takes precedence over project name).
        meta = _read_sandbox_source_metadata(sandbox_dir)
        if meta is not None:
            meta_project = _first_str(meta, "project")
            meta_source_raw = meta.get("sourceCwd")
            meta_source = _safe_resolve_path(meta_source_raw) if isinstance(meta_source_raw, str) else None
            if meta_source is not None:
                return _sandbox_dir_for_workspace(meta_source) is None and _matches_repo_or_worktree(
                    meta_source, repo, resolved
                )
            if meta_project:
                return meta_project in repo_slug_set

        # 2. Agent payload & subagentSessions metadata from /api/agents.
        raw_sid = _first_str(raw, "sessionId")
        target_cwds = {cwd_resolved, sandbox_dir / "workspace"}
        raw_slug = _first_str(raw, "projectSlug", "project", "comsProject")
        raw_root = _first_str(raw, "projectRoot")
        if not raw_slug and not raw_root:
            sub_entry = _match_subagent_session(sub_sessions, raw_sid, target_cwds)
            if sub_entry is not None:
                raw_slug = _first_str(sub_entry, "projectSlug", "project", "comsProject")
                raw_root = _first_str(sub_entry, "projectRoot")
        if raw_slug or raw_root:
            return _matches_slug_or_root(raw_slug, raw_root, repo, resolved)

        # 3. Lazy /api/sessions lookup when 1 and 2 didn't decide.
        matched_session = _match_pidash_session(_get_sessions(), raw_sid, target_cwds)
        if matched_session is not None:
            sess_slug = _first_str(matched_session, "comsProject", "projectSlug", "project")
            sess_root = _first_str(matched_session, "projectRoot")
            if sess_slug or sess_root:
                return _matches_slug_or_root(sess_slug, sess_root, repo, resolved)

        # 4. Fallback container-name slug match (intentionally refuses truncated 20-char prefixes
        #    because distinct repos under the same parent share identical prefixes like home__user__git).
        container_lower = container_name.lower()
        for slug in repo_slug_set:
            prefix = f"pi-peer-{slug.lower()}"
            if container_lower == prefix or container_lower.startswith(f"{prefix}-"):
                return True
        return False

    def _belongs_to_target_repo(raw: dict[str, Any], repo: Path, resolved: Path) -> bool:
        cwd_resolved = _safe_resolve_path(str(raw.get("cwd") or ""))
        if cwd_resolved is None:
            return False
        if _matches_repo_or_worktree(cwd_resolved, repo, resolved):
            return True
        sandbox_info = _sandbox_dir_for_workspace(cwd_resolved)
        if sandbox_info is not None:
            sandbox_dir, container_name = sandbox_info
            return _matches_sandbox_agent(raw, cwd_resolved, sandbox_dir, container_name, repo, resolved)
        return False

    agents: list[dict[str, Any]] = []
    active_count = 0
    for raw in data["agents"]:
        if not isinstance(raw, dict):
            continue
        status = str(raw.get("status") or "running").strip().lower()
        if status not in _ACTIVE_AGENT_STATUSES:
            continue
        active_count += 1
        if (
            target_repo is not None
            and repo_resolved is not None
            and not _belongs_to_target_repo(raw, target_repo, repo_resolved)
        ):
            continue
        agents.append(_running_agent_row(raw, status))
    agents.sort(key=lambda a: (a["status"] != "running", a["name"].lower()))
    if repo_resolved is not None:
        log.debug("filtered running_agents repo=%s matched=%d active=%d", repo_resolved, len(agents), active_count)
    return agents


def collect_podman_build_status() -> dict[str, Any] | None:
    """Query PiDash /api/podman-build-status; return None when unreachable."""
    data = _fetch_pidash_json("/api/podman-build-status")
    if not isinstance(data, dict) or not data.get("state"):
        return None
    err = data.get("error")
    return {
        "state": str(data.get("state") or ""),
        "target_tag": str(data.get("targetTag") or ""),
        "started_at": str(data.get("startedAt") or ""),
        "finished_at": str(data.get("finishedAt") or ""),
        "error": str(err) if err is not None else "",
        "log_path": str(data.get("logPath") or ""),
    }


def _format_daemon_display_url(port: int, bind: str, *, lan_host: str = "") -> str:
    """Build user-facing daemon URL matching `resolveReachableUrl` (wildcard -> lan_host -> 127.0.0.1)."""
    clean_bind = bind.strip()
    if clean_bind.startswith("[") and clean_bind.endswith("]"):
        clean_bind = clean_bind[1:-1]
    lower = clean_bind.lower()
    if lower in ("0.0.0.0", "::", "0:0:0:0:0:0:0:0"):
        host = lan_host.strip()
        if host:
            fmt = f"[{host}]" if ":" in host and not (host.startswith("[") and host.endswith("]")) else host
            return f"http://{fmt}:{port}"
        return f"http://[::1]:{port}" if ":" in clean_bind else f"http://127.0.0.1:{port}"
    if lower in ("", "127.0.0.1", "localhost"):
        return f"http://127.0.0.1:{port}"
    if lower in ("::1", "0:0:0:0:0:0:0:1"):
        return f"http://[::1]:{port}"
    fmt = f"[{clean_bind}]" if ":" in clean_bind else clean_bind
    return f"http://{fmt}:{port}"


def _non_neg_int(value: Any, default: int = 0) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else default


def collect_daemons(repo_path: str) -> dict[str, Any] | None:
    """Probe pi-ws-server ``/api/health`` directly and supplement with PiDash ``/api/daemons``."""
    abs_repo = str(Path(repo_path).resolve()) if repo_path else ""
    pi_ws_health = _probe_pi_ws_health(repo_path)
    path = f"/api/daemons?{urllib.parse.urlencode({'cwd': abs_repo})}" if abs_repo else "/api/daemons"
    data = _fetch_pidash_json(path)
    lan_host = str(data.get("lanHost") or "").strip() if isinstance(data, dict) else ""
    result: dict[str, Any] = {}

    if isinstance(data, dict):
        for key in ("pidash", "pidiff"):
            raw = data.get(key)
            if not isinstance(raw, dict):
                continue
            running = bool(raw.get("running"))
            port = _parse_port(raw.get("port"))
            bind = str(raw.get("bind") or "")
            raw_url = str(raw.get("url") or "").strip() if running and port else ""
            url = raw_url or (_format_daemon_display_url(port, bind, lan_host=lan_host) if running and port else "")
            result[key] = {
                "running": running,
                "healthy": bool(raw.get("healthy")),
                "port": port,
                "bind": bind,
                "url": url,
            }

    if pi_ws_health is not None:
        ws_port = _parse_port(pi_ws_health.get("port"))
        ws_bind = str(pi_ws_health.get("bind") or "")
        raw_proto = pi_ws_health.get("protocolVersion")
        proto_ver = raw_proto if isinstance(raw_proto, int) and not isinstance(raw_proto, bool) else None
        raw_domains = pi_ws_health.get("domains")
        domains = [d for d in raw_domains if isinstance(d, str)] if isinstance(raw_domains, list) else []
        result["piWs"] = {
            "running": True,
            "healthy": True,
            "port": ws_port,
            "bind": ws_bind,
            "url": _format_daemon_display_url(ws_port, ws_bind, lan_host=lan_host) if ws_port else "",
            "sessions": _non_neg_int(pi_ws_health.get("sessions")),
            "peers": _non_neg_int(pi_ws_health.get("peers")),
            "clients": _non_neg_int(pi_ws_health.get("clients")),
            "domains": domains,
            "protocolVersion": proto_ver,
        }
    elif isinstance(data, dict) and isinstance(data.get("piWs"), dict):
        raw_ws = data["piWs"]
        ws_running = bool(raw_ws.get("running"))
        ws_port = _parse_port(raw_ws.get("port"))
        ws_bind = str(raw_ws.get("bind") or "")
        raw_ws_url = str(raw_ws.get("url") or "").strip() if ws_running and ws_port else ""
        ws_url = raw_ws_url or (
            _format_daemon_display_url(ws_port, ws_bind, lan_host=lan_host) if ws_running and ws_port else ""
        )
        result["piWs"] = {
            "running": ws_running,
            "healthy": bool(raw_ws.get("healthy")),
            "port": ws_port,
            "bind": ws_bind,
            "url": ws_url,
        }

    # When PiDash is unavailable or did not report a running pidiff port, probe
    # ~/.pi/pidiff-server.lock + /api/health directly (never scan nonexistent diffPort on /api/sessions).
    pidiff_info = result.get("pidiff") or {}
    if not (pidiff_info.get("running") and pidiff_info.get("port")):
        lock_port, lock_bind = _read_pidiff_lockfile()
        if lock_port is not None:
            probe_bind = (
                lock_bind
                or str(pidiff_info.get("bind") or "")
                or (os.environ.get("PI_PIDIFF_BIND") or "").strip()
                or (os.environ.get("PI_WS_BIND") or "").strip()
                or _read_pi_ws_settings(repo_path)[1]
                or "127.0.0.1"
            )
            pidiff_health = _probe_pidiff_health(lock_port, probe_bind)
            if pidiff_health is not None:
                effective_port = _parse_port(pidiff_health.get("port")) or lock_port
                pidiff_bind = str(
                    pidiff_info.get("bind")
                    or pidiff_health.get("bind")
                    or lock_bind
                    or (result.get("piWs") or {}).get("bind")
                    or ""
                )
                result["pidiff"] = {
                    "running": True,
                    "healthy": True,
                    "port": effective_port,
                    "bind": pidiff_bind,
                    "url": _format_daemon_display_url(effective_port, pidiff_bind, lan_host=lan_host),
                }
    return result or None


def match_peers_to_prs(
    peers: list[dict[str, Any]],
    reports: list[dict[str, Any]],
    repo_path: str,
    *,
    worktrees_data: Any = _UNSET,
) -> None:
    """Match live COMS peers to worktrees and open PRs in place."""
    if not peers:
        return
    wt_branches: dict[str, str] | None = None
    pr_by_branch = {str(r.get("branch") or ""): r for r in reports if r.get("branch") and r.get("number")}
    pr_by_num = {int(r["number"]): r for r in reports if r.get("number")}
    pr_by_issue: dict[int, dict[str, Any]] = {}
    for r in reports:
        if not r.get("number"):
            continue
        for ref in r.get("issues") or []:
            num_str = str(ref).lstrip("#").strip()
            if num_str.isdigit():
                pr_by_issue.setdefault(int(num_str), r)
        for m in re.finditer(r"(?:issue[-_/]?|#)(\d+)", str(r.get("branch") or ""), re.IGNORECASE):
            pr_by_issue.setdefault(int(m.group(1)), r)

    for peer in peers:
        cwd = str(peer.get("cwd") or "").rstrip("/")
        branch = str(peer.get("branch") or "")
        if not branch and cwd:
            if wt_branches is None:
                wt_branches = (
                    _list_worktree_branches(repo_path)
                    if worktrees_data is _UNSET
                    else _list_worktree_branches(repo_path, worktrees_data=worktrees_data)
                )
            if peer.get("remote") or _unavailable_network_mount(cwd) is not None:
                resolved_cwd = os.path.normpath(os.path.abspath(cwd))
            else:
                resolved_cwd = str(Path(cwd).resolve()) if Path(cwd).exists() else cwd
            branch = wt_branches.get(resolved_cwd) or wt_branches.get(cwd) or ""
        matched_pr = pr_by_branch.get(branch) if branch else None
        purpose = str(peer.get("purpose") or "")
        if matched_pr is None:
            pr_match = re.search(r"PR\s*#?(\d+)", purpose, re.IGNORECASE)
            if pr_match and int(pr_match.group(1)) in pr_by_num:
                matched_pr = pr_by_num[int(pr_match.group(1))]
                branch = branch or str(matched_pr.get("branch") or "")
        if matched_pr is None:
            peer_text = f"{purpose} {peer.get('name') or ''}"
            issue_nums = {int(n) for n in re.findall(r"(?:#|issue[-_])(\d+)", peer_text, re.IGNORECASE)}
            if len(issue_nums) == 1:
                inum = next(iter(issue_nums))
                matched_pr = pr_by_issue.get(inum)
                if matched_pr is None:
                    matched_pr = next(
                        (
                            r
                            for r in reports
                            if r.get("number") and _text_mentions_issue(str(r.get("branch") or ""), inum)
                        ),
                        None,
                    )
                if matched_pr is not None:
                    branch = branch or str(matched_pr.get("branch") or "")
        peer["branch"] = branch
        if matched_pr is not None:
            peer["pr"] = matched_pr["number"]
            matched_pr.setdefault("peers", []).append(peer["name"])
            if not matched_pr.get("peer"):
                matched_pr["peer"] = peer["name"]
                matched_pr["peer_busy"] = _is_peer_busy(peer)
                matched_pr["peer_sandbox"] = bool(peer.get("container"))
                if peer.get("remote") is True:
                    matched_pr["peer_remote"] = True
                if peer.get("machine"):
                    matched_pr["peer_machine"] = str(peer.get("machine"))
                if cwd:
                    matched_pr["peer_cwd"] = cwd
                peer_session_id = str(peer.get("session_id") or "")
                if peer_session_id:
                    matched_pr["peer_session_id"] = peer_session_id


def _text_mentions_issue(text: str, issue_num: int) -> bool:
    if not text:
        return False
    return re.search(rf"(?<![0-9]){issue_num}(?![0-9])", text) is not None


def collect_open_issues(
    repo: str,
    reports: list[dict[str, Any]],
    peers: list[dict[str, Any]],
    *,
    limit: int = 50,
) -> list[dict[str, Any]]:
    """Collect open GitHub issues and cross-reference against open PRs and live peers."""
    if not repo:
        return []
    raw = (
        gh_json([
            "issue",
            "list",
            "--repo",
            repo,
            "--state",
            "open",
            "--limit",
            str(limit),
            "--json",
            "number,title,url,labels,updatedAt",
        ])
        or []
    )
    if not isinstance(raw, list):
        return []

    pr_by_issue: dict[int, dict[str, Any]] = {}
    for pr in reports:
        for ref in pr.get("issues") or []:
            num_str = str(ref).lstrip("#").strip()
            if num_str.isdigit():
                pr_by_issue.setdefault(int(num_str), pr)

    issues: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict) or not item.get("number"):
            continue
        inum = int(item["number"])
        matched_pr = pr_by_issue.get(inum)
        if matched_pr is None:
            for pr in reports:
                if _text_mentions_issue(str(pr.get("branch") or ""), inum):
                    matched_pr = pr
                    break
        matched_peer = next(
            (p for p in peers if _text_mentions_issue(str(p.get("purpose") or ""), inum)),
            None,
        )
        labels = [
            {"name": str(lb.get("name") or ""), "color": str(lb.get("color") or "")}
            for lb in (item.get("labels") or [])
            if isinstance(lb, dict) and lb.get("name")
        ]
        issues.append({
            "number": inum,
            "title": str(item.get("title") or ""),
            "url": str(item.get("url") or ""),
            "updatedAt": str(item.get("updatedAt") or ""),
            "labels": labels,
            "pr": {"number": matched_pr["number"], "url": matched_pr.get("url") or ""} if matched_pr else None,
            "peer": matched_peer["name"] if matched_peer else None,
            "peer_sandbox": bool(matched_peer.get("container")) if matched_peer else False,
            "peer_remote": bool(matched_peer.get("remote")) if matched_peer else False,
            "peer_machine": str(matched_peer.get("machine") or "") if matched_peer else "",
        })
    return issues


LOOPBACK_PROBE_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def _is_loopback_probe_url(raw_url: str) -> bool:
    """Allow dev-server HTTP probes only for explicit loopback http(s) destinations."""
    try:
        parsed = urllib.parse.urlparse(raw_url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").strip().lower()
    return host in LOOPBACK_PROBE_HOSTS


class _LoopbackOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse HTTP redirects that leave loopback destinations."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        if not _is_loopback_probe_url(newurl):
            raise urllib.error.URLError("redirect to non-loopback host blocked")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def dev_server(repo_path: str, branch: str, probe_cfg: dict[str, Any] | None) -> dict[str, Any]:
    """Probe an optional repo-configured dev server (loopback HTTP URL or contained worktree .ports.env)."""
    if not isinstance(probe_cfg, dict):
        return {"available": False, "reason": "none"}

    # Mode 1: Direct URL probe {url, label?} — strictly loopback-only to prevent SSRF from untrusted repos.
    if probe_cfg.get("url"):
        url = str(probe_cfg["url"]).strip()
        if not _is_loopback_probe_url(url):
            log.warning("blocked non-loopback dev_server_probe url=%s", url)
            return {"available": False, "reason": "non-loopback url blocked"}
        label = str(probe_cfg.get("label") or url.replace("http://", "").replace("https://", ""))
        running = False
        try:
            opener = urllib.request.build_opener(_LoopbackOnlyRedirectHandler)
            req = urllib.request.Request(url, method="GET")
            with opener.open(req, timeout=2.0) as resp:
                running = 200 <= resp.status < 500
        except (urllib.error.URLError, OSError, ValueError):
            running = False
        return {
            "available": True,
            "running": running,
            "ui_url": url,
            "label": label,
        }

    # Mode 2: Per-worktree .ports.env + docker container probe (strictly confined inside worktree root).
    ports_rel = str(probe_cfg.get("ports_env") or "").strip()
    if not ports_rel or not branch:
        return {"available": False, "reason": "none"}
    if Path(ports_rel).is_absolute():
        log.warning("blocked absolute ports_env path=%s", ports_rel)
        return {"available": False, "reason": "invalid ports_env path"}

    wt_branches = _list_worktree_branches(repo_path)
    wt_path = next((p for p, b in wt_branches.items() if b == branch), "")
    if not wt_path:
        return {"available": False, "reason": "no worktree"}
    wt_mount = _unavailable_network_mount(wt_path)
    if wt_mount is not None:
        log.warning(
            "network_mount_unavailable action=skip_ports_env path=%s mountpoint=%s fstype=%s source=%s",
            wt_path,
            wt_mount.mountpoint,
            wt_mount.fstype,
            wt_mount.source,
        )
        return {"available": False, "reason": f"network mounts are not read ({wt_mount.mountpoint})"}
    wt_root = Path(wt_path).resolve()
    try:
        ports_file = (wt_root / ports_rel).resolve()
        ports_file.relative_to(wt_root)
    except (OSError, ValueError):
        log.warning("blocked ports_env traversal path=%s worktree=%s", ports_rel, wt_root)
        return {"available": False, "reason": "ports_env outside worktree"}
    if not ports_file.is_file():
        return {"available": False, "reason": f"no {ports_rel}"}

    values: dict[str, str] = {}
    for line in ports_file.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, _, value = line.partition("=")
            values[key.strip()] = value.strip()

    container_var = str(probe_cfg.get("container_var") or "")
    ui_port_var = str(probe_cfg.get("ui_port_var") or "")
    api_port_var = str(probe_cfg.get("api_port_var") or "")
    sidecar_port_var = str(probe_cfg.get("sidecar_port_var") or "")
    name = values.get(container_var, "") if container_var else ""
    code, out, _ = run(["docker", "ps", "--format", "{{.Names}}"], timeout=25)
    running = bool(code == 0 and name and name in out.split())
    ui_port = values.get(ui_port_var) if ui_port_var else ""
    api_port = values.get(api_port_var) if api_port_var else ""
    return {
        "available": True,
        "container": name,
        "running": running,
        "api_url": f"http://localhost:{api_port}" if api_port else "",
        "ui_url": f"http://localhost:{ui_port}" if ui_port else "",
        "sidecar_port": values.get(sidecar_port_var) if sidecar_port_var else None,
    }


def rebase_state(
    repo_path: str,
    branch: str,
    _head: str,
    mergeable: str | None,
    *,
    default_branch: str = "main",
) -> tuple[int | None, bool, str]:
    """Measure how far ``origin/<default_branch>`` is ahead of ``origin/<branch>`` and check conflicts."""
    behind: int | None = None
    if branch:
        code, out, _ = run(
            ["git", "-C", repo_path, "rev-list", "--count", f"origin/{branch}..origin/{default_branch}"],
            timeout=60,
        )
        if code == 0 and out.strip().isdigit():
            behind = int(out.strip())
    conflicts = (mergeable or "").upper() == "CONFLICTING"
    if conflicts:
        hint = f"conflicts with {default_branch}" + (f", {behind} commit(s) behind" if behind else "")
        return behind, True, hint
    if behind is None:
        return None, False, "behind unknown (branch not fetched)"
    if behind > 0:
        return behind, True, f"{behind} commit(s) behind {default_branch}"
    return 0, False, f"up to date with {default_branch}"


def pr_report(
    repo: str,
    number: int,
    local: dict[str, Any],
    repo_path: str,
    *,
    cfg: dict[str, Any] | None = None,
    out: Path | None = None,
    skip_qodo: bool = False,
    unpushed: bool = False,
    worktree_reason: str = "",
    previous_card: dict[str, Any] | None = None,
) -> dict[str, Any]:
    active_cfg = cfg if cfg is not None else DEFAULT_CONFIG
    default_branch = str(active_cfg.get("default_branch") or "main")
    rules = active_cfg.get("e2e_surface_rules") or DEFAULT_E2E_SURFACE_RULES
    strict_behind = bool(active_cfg.get("strict_behind_blocks"))

    pr, pr_err = _gh_json_result([
        "pr",
        "view",
        str(number),
        "--repo",
        repo,
        "--json",
        "number,title,url,headRefName,headRefOid,isDraft,mergeable,mergeStateStatus,reviewDecision,updatedAt,body,state,mergedAt,author,mergeCommit,reviews,comments",
    ])
    if not isinstance(pr, dict) or not pr:
        reason = pr_err or "could not read PR"
        if isinstance(previous_card, dict) and not previous_card.get("error"):
            preserved = dict(previous_card)
            for peer_key in (
                "peer",
                "peer_busy",
                "peer_sandbox",
                "peer_remote",
                "peer_machine",
                "peer_cwd",
                "peer_session_id",
            ):
                preserved.pop(peer_key, None)
            preserved["stale"] = True
            preserved["stale_reason"] = reason
            # Not ready while unknown, but `--actions` must not report a failed read as a change.
            preserved["ready_before_stale"] = bool(
                previous_card.get("ready_for_user") or previous_card.get("ready_before_stale")
            )
            preserved["ready_for_user"] = False
            preserved["merge_ready"] = False
            if preserved.get("number_badge") == "yes":
                preserved["number_badge"] = "warn"
            preserved["unpushed"] = unpushed
            if worktree_reason:
                preserved["worktree_reason"] = worktree_reason
            log.warning("pr_report preserving last-known-good card for PR #%s reason=%s", number, reason)
            return preserved
        log.warning("pr_report failed with no prior snapshot for PR #%s reason=%s", number, reason)
        error_msg = f"could not read PR ({reason})" if reason and reason != "could not read PR" else "could not read PR"
        return {
            "number": number,
            "error": error_msg,
            "stale": True,
            "stale_reason": reason,
            "ai_reviewer": {"active": False},
            "unpushed": unpushed,
            "worktree_reason": worktree_reason,
        }

    head = pr.get("headRefOid") or ""
    pr_url = pr.get("url") or f"https://github.com/{repo}/pull/{number}"
    raw_state = str(pr.get("state") or "").strip().upper()
    merged_at = str(pr.get("mergedAt") or "").strip()
    author_login = _extract_author_login(pr.get("author"))
    effective_state = "MERGED" if merged_at else raw_state
    if merged_at or (raw_state and raw_state != "OPEN"):
        log.debug("pr_report early-exit non-open PR #%s state=%s merged_at=%s", number, effective_state, merged_at)
        return {
            "number": pr["number"],
            "title": pr.get("title") or "",
            "url": pr_url,
            "branch": pr.get("headRefName"),
            "head": head,
            "head_short": head[:8],
            "state": effective_state,
            "merged_at": merged_at,
            "author": author_login,
            "merge_commit": pr.get("mergeCommit"),
            "unpushed": unpushed,
            "worktree_reason": worktree_reason,
        }
    checks = gh_json(["pr", "checks", str(number), "--repo", repo, "--json", "name,state,bucket,link"]) or []
    check_runs = _fetch_commit_check_runs(repo, head)
    gate = next(
        (r for r in check_runs if r.get("name") == "can-be-merged"),
        None,
    )
    gate_text = ((gate or {}).get("output") or {}).get("text") or ""
    gate_conclusion = (gate or {}).get("conclusion") or "missing"

    ai_mode = _normalize_ai_reviewer_mode(active_cfg.get("ai_reviewer")) or "auto"
    if active_cfg.get("qodo_enabled") is False and ai_mode == "auto":
        ai_mode = "off"

    pr_reviews = pr.get("reviews") if isinstance(pr.get("reviews"), list) else []
    pr_comments = pr.get("comments") if isinstance(pr.get("comments"), list) else []

    qodo_probe_desired = ai_mode in ("auto", "qodo", "both")
    raw_review_probe: dict[str, Any] | None = None
    qodo_probe_skipped = False
    qodo_probe_failed = False
    qodo_probe_error = ""
    if qodo_probe_desired:
        if skip_qodo:
            qodo_probe_skipped = True
        else:
            raw_review_probe = qodo_review(
                pr_url,
                qodo_dir=(out / "qodo") if out is not None else None,
            )
            if not (isinstance(raw_review_probe, dict) and raw_review_probe.get("available")):
                qodo_probe_failed = True
                raw_err = str((raw_review_probe or {}).get("error") or "").strip()
                qodo_probe_error = (
                    f"Qodo probe unavailable ({raw_err})"
                    if raw_err and not raw_err.lower().startswith("qodo probe unavailable")
                    else (raw_err or "Qodo probe unavailable")
                )

    preserved_qodo = (
        _preserved_head_qodo_review(previous_card, head) if (qodo_probe_failed or qodo_probe_skipped) else None
    )
    if preserved_qodo is not None:
        effective_review_probe: dict[str, Any] | None = {
            **preserved_qodo,
            "preserved": True,
            **({"skipped": True} if qodo_probe_skipped else {"probe_error": qodo_probe_error}),
        }
    else:
        effective_review_probe = raw_review_probe

    latest_cr_run = latest_coderabbit_check_run(check_runs)
    checks_for_ai = (
        [*checks, latest_cr_run]
        if latest_cr_run is not None
        and not any("coderabbit" in str(c.get("name") or "").lower() for c in checks if isinstance(c, dict))
        else checks
    )
    ai_providers = detect_ai_reviewers(
        repo_path,
        checks_for_ai,
        ai_mode,
        skip_qodo=skip_qodo,
        review_probe=effective_review_probe,
        pr_reviews=pr_reviews,
        pr_comments=pr_comments,
    )
    ai_provider = ai_provider_label(ai_providers)
    qodo_active = "qodo" in ai_providers
    cr_active = "coderabbit" in ai_providers
    ai_active = bool(ai_providers)

    dedup = None
    probe_threads = raw_review_probe.get("threads_open") if isinstance(raw_review_probe, dict) else None
    if isinstance(probe_threads, int):
        threads_open: int | None = probe_threads
    elif isinstance(raw_review_probe, dict) and raw_review_probe.get("available"):
        threads_open = None
    else:
        threads_open = unresolved_threads(pr_url)

    qodo_data: dict[str, Any] | None = None
    qodo_ok = False
    qodo_verdict_str = ""
    if qodo_active:
        if isinstance(effective_review_probe, dict) and effective_review_probe.get("available"):
            qodo_data = dict(effective_review_probe)
            if preserved_qodo is not None:
                qodo_data["threads_open"] = threads_open
        elif qodo_probe_skipped:
            qodo_data = {
                "available": False,
                "skipped": True,
                "probe_failed": False,
                "provider": "qodo",
                "threads_open": threads_open,
                "error": "Qodo probe skipped",
            }
        else:
            qodo_data = {
                "available": False,
                "skipped": False,
                "probe_failed": True,
                "provider": "qodo",
                "threads_open": threads_open,
                "error": qodo_probe_error or "Qodo probe unavailable",
            }
        qodo_ok, qodo_verdict_str = qodo_verdict(qodo_data, head)
        annotate_reviewed(qodo_data, dedup, head)

    cr_data: dict[str, Any] | None = None
    cr_ok = False
    cr_verdict_str = ""
    if cr_active:
        cr_data, cr_ok, cr_verdict_str = coderabbit_review(checks, threads_open, head, check_runs=check_runs)

    if qodo_active and qodo_data is not None:
        review = qodo_data
    elif cr_active and cr_data is not None:
        review = cr_data
    elif qodo_probe_skipped:
        review = {
            "available": False,
            "skipped": True,
            "probe_failed": False,
            "provider": "unknown",
            "threads_open": threads_open,
            "error": "Qodo probe skipped",
        }
    elif qodo_probe_failed:
        review = {
            "available": False,
            "skipped": False,
            "probe_failed": True,
            "provider": "unknown",
            "threads_open": threads_open,
            "error": qodo_probe_error or "Qodo probe unavailable",
        }
    else:
        review = {
            "available": False,
            "skipped": True,
            "provider": "off",
            "threads_open": threads_open,
            "error": "AI reviewer inactive",
        }

    body = pr.get("body") or ""
    issues = sorted(set(re.findall(r"#(\d{2,5})", body)))
    jira = sorted(set(re.findall(r"[A-Z]{2,10}-\d+", body)))

    classified = classify_checks(
        [
            {"name": c.get("name"), "state": c.get("state"), "bucket": c.get("bucket"), "link": c.get("link")}
            for c in checks
        ],
        watched_checks=active_cfg.get("watched_checks") or (),
        extra_required_checks=active_cfg.get("required_checks") or (),
        human_gated_checks=(
            DEFAULT_HUMAN_GATED_CHECKS
            if active_cfg.get("human_gated_checks") is None
            else active_cfg["human_gated_checks"]
        ),
        ignored_checks=active_cfg.get("ignored_checks") or (),
    )

    e2e_gate = str(active_cfg.get("e2e_gate") or "auto").strip().lower()
    if e2e_gate not in E2E_GATE_MODES:
        e2e_gate = "auto"
    if e2e_gate == "required":
        e2e_blocking = True
    elif e2e_gate == "auto":
        e2e_blocking = repo_requires_e2e(repo_path, active_cfg)
    else:
        e2e_blocking = False

    raw_local = local.get(str(number)) or local.get(number) or {"note": "no local verification recorded"}  # type: ignore[call-overload]
    e2e_problems = invalid_e2e_rows(raw_local) if isinstance(raw_local, dict) else []
    local_report = local_entry(raw_local if isinstance(raw_local, dict) else {"note": "no local verification recorded"})
    has_recorded_e2e = bool(local_report["e2e"] or e2e_problems or (local_report.get("e2e_not_required") or "").strip())
    e2e_visible = False if e2e_gate == "off" else (e2e_blocking or has_recorded_e2e)

    if e2e_gate == "off":
        stale, ran_sha = False, ""
        premature = False
        badge: dict[str, str] = {"kind": "yes", "text": ""}
    elif e2e_problems:
        joined = "; ".join(e2e_problems[:5])
        log.warning("pr #%d has %d invalid e2e row(s): %s", number, len(e2e_problems), joined)
        print(
            f"statuspage: #{number} has {len(e2e_problems)} e2e row(s) that violate e2e-checks.schema.json: {joined}",
            file=sys.stderr,
        )
        stale, ran_sha = False, ""
        premature = False
        local_report["e2e_all_green"] = False
        badge = {
            "kind": "no",
            "text": f"e2e: invalid schema ({len(e2e_problems)} row(s))"[:46],
            "note": "; ".join(e2e_problems)[:240],
        }
    elif not e2e_visible:
        stale, ran_sha = False, ""
        premature = False
        badge = {"kind": "yes", "text": ""}
    else:
        stale, ran_sha = e2e_stale(
            local_report,
            head,
            repo_path,
            rules,
            strict_exact_head=e2e_blocking,
        )
        open_count = int((qodo_data or {}).get("open") or 0) if qodo_active else 0
        premature = bool(open_count > 0 and any(c.get("status") == "pass" for c in local_report["e2e"]))
        badge = e2e_badge(
            local_report,
            stale=stale,
            premature=premature,
            open_findings=open_count,
            sha=ran_sha,
            diff=diff_paths(repo_path, head, default_branch=default_branch),
            rules=rules,
            e2e_required=e2e_blocking,
        )
    behind, needs_rebase, rebase_hint = rebase_state(
        repo_path,
        pr.get("headRefName") or "",
        head,
        pr.get("mergeable"),
        default_branch=default_branch,
    )

    mergeable = str(pr.get("mergeable") or "UNKNOWN").upper()
    if mergeable == "UNKNOWN":
        if qodo_active and qodo_ok and qodo_data is not None:
            qodo_verdict_str = (
                f"approved @ {str(qodo_data.get('reviewed_sha') or head)[:8]} — mergeability not yet computed"
            )
            qodo_data["qodo_verdict"] = qodo_verdict_str
        if cr_active and cr_ok and cr_data is not None:
            cr_verdict_str = (
                f"approved @ {str(cr_data.get('reviewed_sha') or head)[:8]} — mergeability not yet computed"
            )
            cr_data["qodo_verdict"] = cr_verdict_str
    elif mergeable != "MERGEABLE":
        why = f"branch {mergeable.lower()}"
        if qodo_active and qodo_ok and qodo_data is not None:
            reviewed_short = str(qodo_data.get("reviewed_sha") or head)[:8]
            qodo_verdict_str = (
                f"not approved — Qodo approved {reviewed_short}, but {why}; "
                "resolving the conflict creates a new head, so it must be re-reviewed"
            )
            qodo_data["qodo_verdict"] = qodo_verdict_str
            qodo_data["approved"] = False
            qodo_ok = False
        if cr_active and cr_ok and cr_data is not None:
            reviewed_short = str(cr_data.get("reviewed_sha") or head)[:8]
            cr_verdict_str = (
                f"not approved — CodeRabbit approved {reviewed_short}, but {why}; "
                "resolving the conflict creates a new head, so it must be re-reviewed"
            )
            cr_data["qodo_verdict"] = cr_verdict_str
            cr_data["approved"] = False
            cr_ok = False

    cr_rate_limit = (
        coderabbit_rate_limit_waiver(
            check_runs=check_runs,
            qodo_approved=qodo_ok if qodo_active else False,
            qodo_reviewed_sha_kind=((qodo_data or {}).get("reviewed_sha_kind") or "") if qodo_active else "",
            threads_open=threads_open,
            merge_state_status=pr.get("mergeStateStatus"),
            required_checks=(
                *(active_cfg.get("watched_checks") or ()),
                *(active_cfg.get("required_checks") or ()),
            ),
        )
        if cr_active
        else {"rate_limited": False, "waived": False, "label": "", "check_name": ""}
    )
    waived_check_name = cr_rate_limit.get("check_name") or ""
    if cr_rate_limit["waived"] and waived_check_name:
        classified["watched_failed"] = [n for n in classified["watched_failed"] if n != waived_check_name]
        classified["watched_pending"] = [n for n in classified["watched_pending"] if n != waived_check_name]

    cr_waived_provider = bool(
        cr_rate_limit["waived"] and cr_active and cr_data is not None and cr_data.get("status") == "rate_limited"
    )
    if cr_waived_provider:
        cr_verdict_str = "rate-limited (Qodo approved)"

    approved = (
        (qodo_ok if qodo_active else True) and ((cr_ok or cr_waived_provider) if cr_active else True)
        if ai_active
        else False
    )
    if qodo_active and cr_active:
        verdict = f"Qodo: {qodo_verdict_str}; CodeRabbit: {cr_verdict_str}"
    elif qodo_active:
        verdict = qodo_verdict_str
    elif cr_active:
        verdict = cr_verdict_str
    else:
        verdict = ""

    ai_provider_states: list[dict[str, Any]] = []
    qodo_state_summary: dict[str, Any] | None = None
    if qodo_active and qodo_data is not None:
        qodo_state_summary = {
            "active": True,
            "available": bool(qodo_data.get("available")),
            "approved": qodo_ok,
            "verdict": qodo_verdict_str,
            "reviewed_sha": qodo_data.get("reviewed_sha") or "",
            "reviewed_sha_kind": qodo_data.get("reviewed_sha_kind") or "",
            "status": qodo_data.get("status") or "",
            "open": qodo_data.get("open"),
            "total": qodo_data.get("total"),
        }
        ai_provider_states.append(qodo_state_summary)
    cr_state_summary: dict[str, Any] | None = None
    if cr_active and cr_data is not None:
        cr_state_summary = {
            "active": True,
            "available": bool(cr_data.get("available")),
            "approved": cr_ok,
            "verdict": cr_verdict_str,
            "reviewed_sha": cr_data.get("reviewed_sha") or "",
            "reviewed_sha_kind": cr_data.get("reviewed_sha_kind") or "",
            "status": cr_data.get("status") or "",
            "open": cr_data.get("open"),
            "waived": cr_waived_provider,
        }
        ai_provider_states.append(cr_state_summary)

    wt = worktree_state(repo_path, pr.get("headRefName") or "")
    if wt.get("available") and wt.get("state") != "clean":
        detail = (
            "merge in progress" if wt.get("state") == "merging" else f"{wt.get('changed_count')} uncommitted file(s)"
        )
        rebase_hint = f"{rebase_hint} · worktree: {detail}" if rebase_hint else f"worktree: {detail}"

    review_decision = pr.get("reviewDecision")
    merge_state_status = pr.get("mergeStateStatus") or ""
    non_waived_states = [st for st in ai_provider_states if not st.get("waived")]
    all_at_head = (
        all(st.get("reviewed_sha_kind") == "at_head" for st in non_waived_states) if non_waived_states else False
    )
    ready = ready_for_user(
        approved=approved,
        reviewed_sha_kind="at_head" if all_at_head else "",
        threads_open=threads_open,
        watched_failed=classified["watched_failed"],
        watched_pending=classified["watched_pending"],
        human_gated=classified["human_gated"],
        badge_kind=badge["kind"],
        mergeable=pr.get("mergeable"),
        merge_state_status=merge_state_status,
        behind_main=behind,
        draft=bool(pr.get("isDraft")),
        strict_behind_blocks=strict_behind,
        unpushed=unpushed,
        ai_reviewer_active=ai_active,
        ai_reviewer_states=ai_provider_states,
        e2e_blocking=e2e_blocking,
        review_decision=review_decision,
        coderabbit_rate_limit_blocked=bool(cr_rate_limit["rate_limited"] and not cr_rate_limit["waived"]),
    )
    merge_ready = is_merge_ready(ready, classified["human_gated"])
    number_kind = number_badge(
        ready,
        badge["kind"],
        classified["watched_failed"],
        e2e_blocking=e2e_blocking,
        review_decision=review_decision,
        merge_state_status=merge_state_status,
    )

    ai_probe_unresolved = not ai_active and (qodo_probe_skipped or qodo_probe_failed)
    ai_reviewer_block: dict[str, Any] = {
        "active": ai_active,
        "provider": "unknown" if ai_probe_unresolved else ai_provider,
        "providers": list(ai_providers),
        "approved": approved if ai_active else None,
        "verdict": str(review.get("error") or "") if ai_probe_unresolved else verdict,
        "recommended_command": recommended_review_command(ai_providers),
        "qodo": qodo_state_summary,
        "coderabbit": cr_state_summary,
    }
    if ai_probe_unresolved:
        ai_reviewer_block["skipped"] = qodo_probe_skipped
        ai_reviewer_block["probe_failed"] = qodo_probe_failed

    report: dict[str, Any] = {
        "number": pr["number"],
        "title": pr["title"],
        "url": pr["url"],
        "branch": pr.get("headRefName"),
        "head": head,
        "head_short": head[:8],
        "state": effective_state,
        "merged_at": merged_at,
        "author": author_login,
        "draft": pr.get("isDraft"),
        "mergeable": pr.get("mergeable"),
        "merge_state_status": pr.get("mergeStateStatus") or "",
        "behind_main": behind,
        "needs_rebase": needs_rebase,
        "rebase_hint": rebase_hint,
        "worktree": wt,
        "e2e_note": " — ".join(
            part
            for part in (
                badge.get("detail") or badge.get("note") or "",
                badge.get("text") or "" if len(badge.get("text") or "") > 46 else "",
            )
            if part
        ),
        "dev": dev_server(repo_path, pr.get("headRefName") or "", active_cfg.get("dev_server_probe")),
        "review_decision": review_decision,
        "updated": pr.get("updatedAt"),
        "issues": [f"#{i}" for i in issues],
        "jira": jira,
        "ai_reviewer": ai_reviewer_block,
        "qodo": review,
        "qodo_approved": qodo_ok if qodo_active else False,
        "qodo_verdict": qodo_verdict_str if qodo_active else verdict,
        "qodo_dedup": dedup,
        "coderabbit_rate_limit": cr_rate_limit,
        **classified,
        "gate": {"conclusion": gate_conclusion, "text": gate_text.strip()},
        "e2e_visible": e2e_visible,
        "e2e_blocking": e2e_blocking,
        "e2e_stale": stale,
        "e2e_premature": premature,
        "e2e_sha": ran_sha,
        "e2e_all_green": local_report["e2e_all_green"],
        "e2e_badge": badge,
        "local": local_report,
        "ready_for_user": ready,
        "merge_ready": merge_ready,
        "threads_open": threads_open,
        "number_badge": number_kind,
        "unpushed": unpushed,
        "worktree_reason": worktree_reason,
    }
    if e2e_problems:
        report["e2e_invalid"] = e2e_problems
    return report


def dedupe_branches(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per branch, keeping the row that carries a worktree."""
    best: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = row.get("branch") or ""
        if key not in best or (not best[key].get("worktree") and row.get("worktree")):
            best[key] = row
    return list(best.values())


def _recently_merged_result(repo: str, limit: int = 8) -> tuple[list[dict[str, Any]] | None, str]:
    """PRs merged in the last day, newest first, paired with any concise error reason."""
    if not repo:
        return [], ""
    out, err = _gh_json_result([
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "merged",
        "--limit",
        str(limit),
        "--search",
        "merged:>=" + (datetime.now(UTC) - timedelta(days=1)).strftime("%Y-%m-%d"),
        "--json",
        "number,title,url,mergedAt,mergeCommit",
    ])
    if out is None:
        return None, err or "gh pr list (merged) failed"
    if not isinstance(out, list):
        return None, "unexpected gh pr list (merged) response"
    return sorted(out, key=lambda pr: str(pr.get("mergedAt") or ""), reverse=True), ""


def recently_merged(repo: str, limit: int = 8) -> list[dict[str, Any]]:
    """PRs merged in the last day, newest first."""
    rows, _err = _recently_merged_result(repo, limit=limit)
    return rows or []


def _local_has_unpushed_commits(repo_path: str, local_sha: str, pr_head: str) -> bool:
    """True only when ``local_sha`` has commits missing from ``pr_head`` (ahead or diverged).

    A stale worktree whose HEAD is an ancestor of the PR head is not unpushed. Missing PR-head
    objects are common in peer clones and must not block readiness, so they return False.
    """
    if not local_sha or not pr_head or local_sha == pr_head:
        return False
    rc, _out, _err = run(["git", "-C", repo_path, "cat-file", "-e", f"{pr_head}^{{commit}}"])
    if rc != 0:
        log.debug("unpushed check skipped: PR head object %s is not available locally", pr_head)
        return False
    rc, _out, _err = run(["git", "-C", repo_path, "merge-base", "--is-ancestor", local_sha, pr_head])
    if rc == 0:
        return False
    if rc == 1:
        shallow_rc, shallow_out, _shallow_err = run(["git", "-C", repo_path, "rev-parse", "--is-shallow-repository"])
        if shallow_rc != 0:
            log.warning(
                "unpushed check inconclusive: could not determine shallow state repo=%s rc=%s",
                repo_path,
                shallow_rc,
            )
            return False
        if shallow_out.strip().lower() == "true":
            reverse_rc, _reverse_out, _reverse_err = run([
                "git",
                "-C",
                repo_path,
                "merge-base",
                "--is-ancestor",
                pr_head,
                local_sha,
            ])
            if reverse_rc == 0:
                return True
            log.warning(
                "unpushed check skipped in shallow repository: local=%s pr_head=%s",
                local_sha,
                pr_head,
            )
            return False
        return True
    log.warning(
        "unpushed check inconclusive: merge-base local=%s pr_head=%s rc=%s",
        local_sha,
        pr_head,
        rc,
    )
    return False


_PR_LIST_LIMIT = 200


def _prs_by_branch(repo: str, branches: Sequence[str] = ()) -> dict[str, dict[str, Any]]:
    """Newest PR of each branch of ``repo``. PRs of ``branches`` are found however old they are."""
    if not repo:
        return {}

    def list_prs(limit: int, *extra: str) -> list[dict[str, Any]]:
        fields = "number,headRefName,state,headRefOid,mergedAt"
        args = ["pr", "list", "--repo", repo, "--state", "all", "--limit", str(limit), "--json", fields, *extra]
        return [p for p in gh_json(args) or [] if isinstance(p, dict) and p.get("headRefName")]

    recent = list_prs(_PR_LIST_LIMIT)
    by_branch: dict[str, dict[str, Any]] = {}
    for p in recent:
        by_branch.setdefault(str(p["headRefName"]), p)
    if len(recent) >= _PR_LIST_LIMIT:
        for branch in branches:
            if branch and branch not in by_branch:
                older = list_prs(1, "--head", branch)
                if older:
                    by_branch[branch] = older[0]
    return by_branch


def _effective_pr_state(pr: dict[str, Any]) -> str:
    return "MERGED" if str(pr.get("mergedAt") or "").strip() else str(pr.get("state") or "").strip().upper()


def remote_stage_members(remote: RemoteRepo, repo: str) -> list[dict[str, Any]]:
    """Worktrees of a repo on another machine, from the state its session reported to ``pi-ws-server``."""
    prs_by_branch = _prs_by_branch(repo, [str(wt.get("branch") or "") for wt in remote.worktrees])
    members: list[dict[str, Any]] = []
    for wt in remote.worktrees:
        if wt.get("isMain") is True:
            continue
        branch = str(wt.get("branch") or "")
        changed_files = _non_neg_int(wt.get("changedFiles"))
        pr = prs_by_branch.get(branch) if branch else None
        head = str(wt.get("head") or "")
        pr_state = _effective_pr_state(pr) if pr else None
        unpushed = bool(
            pr and pr_state == "OPEN" and wt.get("unpushed") is True and head != str(pr.get("headRefOid") or "")
        )
        members.append({
            "worktree": str(wt["path"]),
            "branch": branch,
            "local_sha": head,
            "remote_sha": pr.get("headRefOid") if pr else None,
            "pr": pr["number"] if pr else None,
            "pr_state": pr_state,
            "pr_head": pr.get("headRefOid") if pr else None,
            "unpushed": unpushed,
            "reason": "excluded: no pr for branch"
            if not pr
            else ("excluded: unpushed commits" if unpushed else "active"),
            "dirty": changed_files > 0,
            "changed_files": changed_files,
        })
    return members


def _native_stage_members(repo_path: str, repo: str) -> list[dict[str, Any]]:
    """Built-in git worktree + forge PR classifier (used when no repo active_worktrees.py exists)."""
    code, out, _ = run(["git", "-C", repo_path, "worktree", "list", "--porcelain"], timeout=20)
    if code != 0:
        return []
    worktrees: list[tuple[str, str, str]] = []
    path = branch = sha = ""
    for line in out.splitlines():
        if line.startswith("worktree "):
            path = line.split(" ", 1)[1].strip()
        elif line.startswith("branch "):
            branch = line.split(" ", 1)[1].strip().removeprefix("refs/heads/")
        elif line.startswith("HEAD "):
            sha = line.split(" ", 1)[1].strip()
        elif line == "" and path:
            worktrees.append((path, branch, sha))
            path = branch = sha = ""
    if path:
        worktrees.append((path, branch, sha))

    prs_by_branch = _prs_by_branch(repo)
    repo_root = Path(repo_path).resolve()
    members: list[dict[str, Any]] = []
    for wt_path, wt_branch, wt_sha in worktrees:
        wt_mount = _unavailable_network_mount(wt_path)
        if wt_mount is not None:
            log.warning(
                "network_mount_unavailable action=skip_worktree path=%s mountpoint=%s fstype=%s source=%s",
                wt_path,
                wt_mount.mountpoint,
                wt_mount.fstype,
                wt_mount.source,
            )
            continue
        if Path(wt_path).resolve() == repo_root:
            continue
        st_code, st_out, _ = run(["git", "-C", wt_path, "status", "--porcelain", "--untracked-files=all"], timeout=15)
        changed_lines = [ln for ln in st_out.splitlines() if ln.strip()] if st_code == 0 else []
        dirty = bool(changed_lines)
        changed_files = len(changed_lines)
        if not wt_branch:
            members.append({
                "worktree": wt_path,
                "branch": "",
                "local_sha": wt_sha,
                "remote_sha": None,
                "pr": None,
                "pr_state": None,
                "pr_head": None,
                "unpushed": False,
                "reason": "excluded: detached head",
                "dirty": dirty,
                "changed_files": changed_files,
            })
            continue
        if ".worktrees" not in Path(wt_path).parts:
            members.append({
                "worktree": wt_path,
                "branch": wt_branch,
                "local_sha": wt_sha,
                "remote_sha": None,
                "pr": None,
                "pr_state": None,
                "pr_head": None,
                "unpushed": False,
                "reason": "excluded: not under .worktrees/",
                "dirty": dirty,
                "changed_files": changed_files,
            })
            continue
        rc_rem, rem_out, _ = run(["git", "-C", repo_path, "rev-parse", "--verify", "--quiet", f"origin/{wt_branch}"])
        origin_sha = rem_out.strip() if rc_rem == 0 else None
        pr = prs_by_branch.get(wt_branch)
        pr_head_raw = pr.get("headRefOid") if pr else None
        pr_head = str(pr_head_raw or "").strip()
        pr_effective_state = _effective_pr_state(pr) if pr else None
        # The PR's GitHub head is authoritative; local remote-tracking refs can be stale or absent.
        remote_sha = (pr_head or origin_sha) if pr is not None else None
        branch_on_remote = origin_sha is not None or bool(pr_head)
        unpushed_head = pr_head or (origin_sha or "")
        unpushed = bool(
            pr is not None
            and pr_effective_state not in {"MERGED", "CLOSED"}
            and _local_has_unpushed_commits(repo_path, wt_sha, unpushed_head)
        )
        stale = bool(
            pr is not None
            and pr_effective_state not in {"MERGED", "CLOSED"}
            and unpushed_head
            and wt_sha != unpushed_head
            and not unpushed
        )
        if not branch_on_remote:
            reason = "excluded: branch not on remote"
        elif pr is None:
            reason = "excluded: no pr for branch"
        elif pr_effective_state == "MERGED":
            reason = "excluded: pr merged"
        elif pr_effective_state == "CLOSED":
            reason = "excluded: pr closed"
        elif unpushed:
            reason = "excluded: unpushed commits"
        else:
            reason = "active"
        members.append({
            "worktree": wt_path,
            "branch": wt_branch,
            "local_sha": wt_sha,
            "remote_sha": remote_sha,
            "pr": pr["number"] if pr else None,
            "pr_state": pr_effective_state if pr else None,
            "pr_head": pr_head_raw,
            "unpushed": unpushed,
            "stale": stale,
            "reason": reason,
            "dirty": dirty,
            "changed_files": changed_files,
        })
    return members


def stage_members(repo_path: str, repo: str) -> list[dict[str, Any]]:
    """Collect active/excluded worktrees strictly via native git+gh (never executes repo-supplied scripts)."""
    return _native_stage_members(repo_path, repo)


def invalid_e2e_rows(entry: dict[str, Any]) -> list[str]:
    """Validate ``e2e`` rows against ``schemas/e2e-checks.schema.json``."""
    problems: list[str] = []
    for i, row in enumerate(entry.get("e2e") or []):
        if not isinstance(row, dict):
            problems.append(f"row {i}: not an object")
            continue
        status = str(row.get("status") or "")
        if status not in E2E_TOKENS:
            problems.append(f"row {i}: status {status!r} is not one of {sorted(E2E_TOKENS)}")
        name = str(row.get("name") or "")
        if not E2E_NAME_RE.match(name):
            problems.append(f"row {i}: name {name!r} is not '<ID> — <what it checks>'")
        sha = row.get("sha")
        if sha is not None and not re.fullmatch(r"[0-9a-f]{8}", str(sha)):
            problems.append(f"row {i}: sha {sha!r} is not 8 hex chars")
    return problems


def attention_html(entries: list[dict[str, Any]], *, repo: str = "") -> str:
    """Server-rendered 'Needs your attention' card (issues waiting on a decision)."""
    rows = [e for e in entries if isinstance(e, dict) and str(e.get("needs") or "").strip()]
    if not rows:
        return ""
    items = []
    for e in rows:
        number = e.get("issue")
        title = html_escape(str(e.get("title") or ""))
        why = html_escape(str(e.get("why") or ""))
        needs = html_escape(str(e.get("needs") or ""))
        kind = html_escape(str(e.get("kind") or "decision"))
        if repo and number:
            link = f'<a href="https://github.com/{html_escape(repo)}/issues/{html_escape(str(number))}">#{html_escape(str(number))}</a>'
        else:
            link = f"#{html_escape(str(number))}"
        items.append(
            f'<li style="margin:0 0 10px"><div><b>{link}</b> {title} '
            f'<code style="background:none;border:none;color:#8b949e">[{kind}]</code></div>'
            f'<div style="color:#8b949e;margin:2px 0 0 0">{why}</div>'
            f'<div style="color:#d29922;margin:2px 0 0 0"><b>Needs:</b> {needs}</div></li>'
        )
    return (
        '<details class="card" data-key="attention" open>'
        '<summary class="head" title="click to expand or collapse">'
        '<span class="toggle-zone" aria-hidden="true"></span><div class="head-row">'
        f'<span class="title">Needs your attention — {len(rows)}</span>'
        '<span class="muted">issues waiting on a decision, not on a pull request</span></div></summary>'
        f'<div style="padding:12px 16px"><ul style="margin:0;padding-left:18px">{"".join(items)}</ul></div>'
        "</details>"
    )


def static_cards(script: str) -> dict[str, str]:
    """Pre-render dynamic sections with the page's own JS via ``statuspage.render.mjs``."""
    keys = (
        "page_title",
        "meta",
        "podman_build",
        "stage",
        "attention",
        "prs",
        "running_agents",
        "coms_peers",
        "open_issues",
        "merged",
        "no_pr",
        "favicon",
    )
    empty = {k: "" for k in keys}
    shim = Path(__file__).parent / "statuspage.render.mjs"
    if not shim.exists():
        return empty
    code, out, err = run(["node", str(shim)], timeout=120, stdin=script)
    if code != 0:
        lines = [ln.strip() for ln in (err or out).splitlines() if ln.strip()]
        reason = next((ln for ln in lines if "Error" in ln), lines[0] if lines else "no output")
        print(f"statuspage: static render failed (exit {code}): {reason}", file=sys.stderr)
        return empty
    try:
        rendered = json.loads(out)
    except json.JSONDecodeError:
        print("statuspage: static render returned unparsable JSON", file=sys.stderr)
        return empty
    result = {key: (rendered.get(key) or "") for key in keys}
    if not result["prs"]:
        print("statuspage: static render produced no PR cards", file=sys.stderr)
    return result


def summary_lines(payload: dict[str, Any], *, strict_behind_blocks: bool = False) -> str:
    """Actionable stdout digest for cron / coordinator LLM."""
    prs = payload.get("prs") or []
    total = payload.get("summary") or {}
    attention = payload.get("attention") or []
    default_branch = str(payload.get("default_branch") or "main")

    def _ai_approved(pr: dict[str, Any]) -> bool:
        ai_info = pr.get("ai_reviewer")
        if isinstance(ai_info, dict):
            return bool(ai_info.get("approved"))
        return bool(pr.get("qodo_approved"))

    def reason(pr: dict[str, Any]) -> str:
        if pr.get("error"):
            return str(pr["error"])
        gaps: list[str] = []
        ai_info = pr.get("ai_reviewer")
        ai_active = bool(ai_info.get("active")) if isinstance(ai_info, dict) else True
        ai_provider = str((ai_info or {}).get("provider") or "qodo") if isinstance(ai_info, dict) else "qodo"
        ai_approved = _ai_approved(pr)
        if ai_active:
            if isinstance(ai_info, dict) and (ai_info.get("qodo") or ai_info.get("coderabbit")):
                for pname in ("qodo", "coderabbit"):
                    pstate = ai_info.get(pname)
                    if not isinstance(pstate, dict) or not pstate.get("active") or pstate.get("waived"):
                        continue
                    if not pstate.get("approved"):
                        gaps.append(f"{pname}: {pstate.get('verdict') or 'not approved'}")
                    elif pstate.get("reviewed_sha_kind") != "at_head":
                        gaps.append(f"{pname}: not reviewed at head")
            elif not ai_approved:
                gaps.append(f"{ai_provider}: {pr.get('qodo_verdict')}")
            elif (pr.get("qodo") or {}).get("reviewed_sha_kind") != "at_head":
                gaps.append(f"{ai_provider}: not reviewed at head")
        elif isinstance(ai_info, dict) and (
            ai_info.get("provider") == "unknown" or ai_info.get("skipped") or ai_info.get("probe_failed")
        ):
            probe_msg = str(ai_info.get("verdict") or (pr.get("qodo") or {}).get("error") or "").strip()
            if probe_msg:
                gaps.append(probe_msg)
        decision = str(pr.get("review_decision") or "").strip().upper()
        if decision in GITHUB_BLOCKING_REVIEW_DECISIONS:
            gaps.append(f"review: {decision.lower().replace('_', ' ')}")
        merge_state = str(pr.get("merge_state_status") or "").strip().upper()
        if is_blocking_merge_state(merge_state, strict_behind_blocks=strict_behind_blocks):
            gaps.append(f"merge state: {merge_state}")
        mergeable = str(pr.get("mergeable") or "").strip().upper()
        if mergeable and mergeable != "MERGEABLE":
            gaps.append(f"mergeable: {mergeable}")
        if pr.get("draft"):
            gaps.append("draft PR")
        if pr.get("threads_open") is None:
            gaps.append("unresolved threads unknown")
        elif pr.get("threads_open"):
            gaps.append(f"{pr['threads_open']} open thread(s)")
        e2e_blocking = pr.get("e2e_blocking", True)
        badge = pr.get("e2e_badge") or {}
        if e2e_blocking and badge.get("kind") != "yes":
            text = str(badge.get("text") or "").removeprefix("e2e: ")
            gaps.append(f"e2e: {text}")
        if pr.get("behind_main"):
            gaps.append(f"behind {default_branch} by {pr['behind_main']}")
        failed_checks = list(pr.get("watched_failed") or [])
        pending_checks = list(pr.get("watched_pending") or [])
        for hg in pr.get("human_gated") or []:
            if not isinstance(hg, dict):
                continue
            hg_name = str(hg.get("name") or "")
            hg_bucket = str(hg.get("bucket") or "missing").strip().lower()
            if not hg_name or hg_bucket in PASSING_CHECK_BUCKETS:
                continue
            if hg_bucket in PENDING_CHECK_BUCKETS:
                if hg_name not in pending_checks:
                    pending_checks.append(hg_name)
            elif hg_name not in failed_checks:
                failed_checks.append(hg_name)
        if failed_checks:
            gaps.append("failed check(s): " + ", ".join(failed_checks))
        if pending_checks:
            gaps.append("unfinished check(s): " + ", ".join(pending_checks))
        cr_rl = pr.get("coderabbit_rate_limit") or {}
        cr_already_reported = ai_provider == "coderabbit" or (
            isinstance(ai_info, dict)
            and isinstance(ai_info.get("coderabbit"), dict)
            and bool(ai_info["coderabbit"].get("active"))
        )
        if cr_rl.get("rate_limited") and not cr_rl.get("waived") and not cr_already_reported:
            gaps.append("coderabbit: rate-limited")
        if pr.get("unpushed"):
            gaps.append("unpushed local commits")
        if pr.get("stale"):
            gaps.append(f"stale: {pr.get('stale_reason') or 'GitHub lookup degraded'}")
        return "; ".join(gaps) or "ready"

    gates = payload.get("gates") or {}
    ai_gate_active = bool(gates.get("ai_reviewer") and gates.get("ai_reviewer") != "off") if gates else True

    behind = [pr for pr in prs if pr.get("behind_main")]
    approved_not_ready = (
        [pr for pr in prs if _ai_approved(pr) and not pr.get("ready_for_user")] if ai_gate_active else []
    )
    failing = [pr for pr in prs if pr.get("watched_failed")]
    ready = [pr for pr in prs if pr.get("ready_for_user")]
    no_pr = payload.get("no_pr") or []

    header_parts = [f"open (yours)={total.get('open', 0)}"]
    if ai_gate_active:
        header_parts.append(f"approved={sum(1 for pr in prs if _ai_approved(pr))}")
    header_parts.append(f"ready={total.get('ready_for_user', 0)}")
    header_parts.append(f"failing_check={total.get('failing_check', 0)}")
    lines = [" ".join(header_parts)]
    if payload.get("forge_warning"):
        lines.append(f"forge warning (stale): {payload['forge_warning']}")
    if attention:
        picks = ", ".join(
            f"#{e['issue']} ({e.get('kind') or 'decision'})"
            for e in attention[:6]
            if isinstance(e, dict) and e.get("issue")
        )
        more = "" if len(attention) <= 6 else f" +{len(attention) - 6} more"
        lines.append(f"needs your attention: {len(attention)} — {picks}{more}")
    lines.append("ready: " + (", ".join(f"#{p['number']}" for p in ready) if ready else "none"))
    behind_label = (
        f"behind {default_branch} (blocks merge): "
        if strict_behind_blocks
        else f"behind {default_branch} (does not block: strict is off, CI rebases): "
    )
    lines.append(
        behind_label + (", ".join(f"#{p['number']} ({p['behind_main']})" for p in behind) if behind else "none")
    )
    lines.append(
        "failing required check: "
        + (", ".join(f"#{p['number']} [{', '.join(p['watched_failed'])}]" for p in failing) if failing else "none")
    )
    for pr in approved_not_ready:
        lines.append(f"approved but not ready: #{pr['number']} — {reason(pr)}")
    for pr in prs:
        if ai_gate_active:
            if not _ai_approved(pr):
                lines.append(f"blocked: #{pr['number']} — {reason(pr)}")
        elif not pr.get("ready_for_user"):
            lines.append(f"not ready: #{pr['number']} — {reason(pr)}")
    merged = payload.get("merged") or []
    if merged:
        lines.append(
            "merged in the last day: "
            + ", ".join(f"#{pr['number']}" for pr in merged)
            + " (gone from the open list — see the page's Merged block)"
        )
    for wt in payload.get("scratch") or []:
        lines.append(f"scratch worktree (detached, safe to remove): {wt.get('worktree')} @ {wt.get('head_short')}")
    for wt in no_pr:
        lines.append(f"worktree not in a PR: {wt.get('branch')} — {wt.get('reason')}")

    # Emit idle COMS peers that own an open PR with actionable work remaining.
    pr_by_num = {pr.get("number"): pr for pr in prs if pr.get("number")}
    seen_idle: set[tuple[str, int]] = set()
    for peer in payload.get("coms_peers") or []:
        if not isinstance(peer, dict) or _is_peer_busy(peer):
            continue
        peer_name = str(peer.get("name") or "")
        pr_num = peer.get("pr")
        if not peer_name or not isinstance(pr_num, int) or pr_num not in pr_by_num:
            continue
        key = (peer_name, pr_num)
        if key in seen_idle:
            continue
        seen_idle.add(key)
        pr = pr_by_num[pr_num]
        work_reasons: list[str] = []
        q = pr.get("qodo") or {}
        if not pr.get("qodo_approved"):
            open_n = q.get("open")
            if isinstance(open_n, int) and open_n > 0:
                work_reasons.append(f"{open_n} open Qodo finding(s)")
            elif q.get("available"):
                work_reasons.append(f"qodo: {pr.get('qodo_verdict') or 'not approved'}")
        if pr.get("threads_open"):
            work_reasons.append(f"{pr['threads_open']} open thread(s)")
        if pr.get("watched_failed"):
            work_reasons.append(f"CI failed ({', '.join(pr['watched_failed'])})")
        if str(pr.get("mergeable") or "").upper() == "CONFLICTING":
            work_reasons.append(f"conflicts with {default_branch}")
        elif strict_behind_blocks and pr.get("behind_main"):
            work_reasons.append(f"behind {default_branch} by {pr['behind_main']}")
        if pr.get("unpushed"):
            work_reasons.append("unpushed local commits")
        if work_reasons:
            lines.append(f"idle peer with work: {peer_name} (PR #{pr_num} — {', '.join(work_reasons)})")

    return "\n".join(lines)


def action_lines(payload: dict[str, Any]) -> list[str]:
    """One line for each thing that needs an action, for a cron that reports the lines it did not see before.

    Nothing that changes by itself, like a count or a waiting check, belongs here: every new line wakes a session.
    """
    base = str(payload.get("default_branch") or "main")
    lines: list[str] = []
    for pr in payload.get("prs") or []:
        number = f"#{pr['number']}"
        ai_info = pr.get("ai_reviewer")
        approved = ai_info.get("approved") if isinstance(ai_info, dict) else pr.get("qodo_approved")
        # A card that could not be refreshed prints what it printed before, so a GitHub hiccup is not news.
        if pr.get("ready_for_user") or pr.get("ready_before_stale"):
            lines.append(f"ready to merge: {number}")
        elif approved:
            lines.append(f"approved by the AI reviewer, not ready to merge yet: {number}")
        # The merge gates fail until somebody approves, so they say nothing new.
        failed = [
            name for name in pr.get("watched_failed") or [] if check_key(name).lower() not in GITHUB_MERGE_GATE_CHECKS
        ]
        lines += [f"failing check: {number} {name}" for name in failed]
        if str(pr.get("mergeable") or "").upper() == "CONFLICTING":
            lines.append(f"conflicts with {base}: {number}")
    lines += [f"merged, clean up: #{pr['number']}" for pr in payload.get("merged") or []]
    return lines


def _dedup_fixture(root: Path) -> tuple[str, str]:
    """A throwaway repo shaped like a PR rebased onto main: a reviewed commit, then main's own file."""

    def git(*args: str) -> str:
        return run(["git", "-C", str(root), *args])[1].strip()

    run(["git", "init", "-q", "-b", "main", str(root)])
    run(["git", "-C", str(root), "config", "user.email", "self-check@example.com"])
    run(["git", "-C", str(root), "config", "user.name", "self check"])
    root.joinpath("base.txt").write_text("base\n")
    git("add", "-A")
    git("commit", "-qm", "base")
    root.joinpath("pr.txt").write_text("pr content\n")
    git("add", "-A")
    git("commit", "-qm", "reviewed work")
    reviewed = git("rev-parse", "HEAD")
    git("checkout", "-q", "-b", "mainline")
    root.joinpath("main_side.txt").write_text("landed on main\n")
    git("add", "-A")
    git("commit", "-qm", "main only")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    git("checkout", "-q", reviewed)
    root.joinpath("main_side.txt").write_text("landed on main\n")
    git("add", "-A")
    git("commit", "-qm", "rebase onto main")
    return git("rev-parse", "HEAD"), reviewed


def _plain_head(root: Path) -> str:
    (root / "unreviewed.txt").write_text("nobody reviewed this\n")
    run(["git", "-C", str(root), "add", "-A"])
    run(["git", "-C", str(root), "commit", "-qm", "new work"])
    return run(["git", "-C", str(root), "rev-parse", "HEAD"])[1].strip()


def self_check() -> None:
    """Assert check classification, e2e badge, readiness, and dedup invariants."""
    sample_watched = (
        "build-container",
        "pre-commit.ci - pr",
        "python-module-install",
        "security-committer-identity",
        "security-suspicious-paths",
        "tox",
    )
    pass_six = [
        {"name": n, "state": "SUCCESS", "bucket": "pass"}
        for n in (
            "build-container",
            "pre-commit.ci - PR",
            "python-module-install",
            "security-committer-identity",
            "security-suspicious-paths",
            "tox",
        )
    ]
    gated_fail = [
        {"name": "can-be-merged", "state": "FAILURE", "bucket": "fail"},
        {"name": "verified", "state": "QUEUED", "bucket": "pending"},
    ]
    # Layer 1: can-be-merged and verified are never carved out when present on a PR.
    with_gates = classify_checks(pass_six + gated_fail, watched_checks=sample_watched)
    assert with_gates["watched_total"] == 8
    assert [c["name"] for c in with_gates["watched"]][1] == "pre-commit.ci - PR"
    assert with_gates["watched_failed"] == ["can-be-merged"]
    assert with_gates["watched_pending"] == ["verified"]
    assert with_gates["human_gated"] == []

    green = classify_checks(pass_six, watched_checks=sample_watched)
    assert green["watched_total"] == 6
    assert green["watched_failed"] == [] and green["watched_pending"] == []

    # Dynamic mode (watched_checks=[]): watches all non-ignored checks including can-be-merged/verified.
    dyn = classify_checks(
        [
            {"name": "lint", "state": "SUCCESS", "bucket": "pass"},
            {"name": "unit", "state": "FAILURE", "bucket": "fail"},
            {"name": "codecov/patch", "state": "FAILURE", "bucket": "fail"},
            *gated_fail,
        ],
        watched_checks=[],
        ignored_checks=["codecov/patch"],
    )
    assert dyn["watched_total"] == 4
    assert dyn["watched_failed"] == ["unit", "can-be-merged"]
    assert dyn["watched_pending"] == ["verified"]
    assert [c["name"] for c in dyn["other"]] == ["codecov/patch"]

    assert record_reason("", "22c7e82b", None).startswith("no recorded sha")
    assert "not in stage's history" in record_reason("40cc738c", "22c7e82b", False)
    assert "stale" not in record_reason("40cc738c", "22c7e82b", False)
    assert record_reason("1234abcd", "22c7e82b", True) == "recorded at 1234abcd, head is 22c7e82b"

    red = classify_checks(
        [{**c, "bucket": "fail", "state": "FAILURE"} if c["name"] == "tox" else c for c in pass_six] + gated_fail,
        watched_checks=sample_watched,
    )
    assert red["watched_failed"] == ["tox", "can-be-merged"]
    assert red["watched_pending"] == ["verified"]
    missing = classify_checks(
        pass_six[:5] + [{"name": "a-new-check", "state": "SUCCESS", "bucket": "pass"}],
        watched_checks=sample_watched,
    )
    assert missing["watched_pending"] == ["tox"]
    assert [c["name"] for c in missing["other"]] == ["a-new-check"]
    assert missing["human_gated"] == []

    # Custom surface rules override non-runtime prefixes cleanly.
    custom_rules = _merge_surface_rules({
        "runtime_paths": [*DEFAULT_E2E_SURFACE_RULES["runtime_paths"], "deploy/scripts/"],
        "non_runtime_paths": [*DEFAULT_E2E_SURFACE_RULES["non_runtime_paths"], "deploy/"],
    })
    assert has_runtime_surface("deploy/scripts/health.sh", custom_rules)
    assert not has_runtime_surface("deploy/values.yaml", custom_rules)
    assert not has_runtime_surface("deploy/README.md", custom_rules)
    assert surface_kind(["deploy/scripts/health.sh", "docs/guide.md"], custom_rules) == ""

    def e2e(*statuses: str) -> dict[str, Any]:
        return local_entry({
            "e2e": [{"name": f"c{i}", "status": s, "detail": "", "sha": None} for i, s in enumerate(statuses)]
        })

    def badge(entry: dict[str, Any], **kw: Any) -> dict[str, str]:
        return e2e_badge(entry, **kw)

    full = e2e("pass", "pass", "pass", "pass", "pass", "pass")
    assert (full["e2e_total"], full["e2e_run"], full["e2e_all_green"]) == (6, 6, True)
    scoped = local_entry({
        "e2e": [
            {"name": "a", "status": "pass", "detail": "", "sha": None},
            {"name": "b", "status": "out-of-scope", "detail": "tracked in #440", "sha": None},
        ]
    })
    assert (scoped["e2e_total"], scoped["e2e_passed"], scoped["e2e_out_of_scope"]) == (1, 1, 1)
    assert scoped["e2e_all_green"] is True and scoped["e2e_out_of_scope_refs"] == ["tracked in #440"]
    unnamed = local_entry({"e2e": [{"name": "b", "status": "out-of-scope", "detail": "", "sha": None}]})
    assert unnamed["e2e_out_of_scope"] == 0 and unnamed["e2e_all_green"] is False
    only_scoped = local_entry({
        "e2e": [{"name": "b", "status": "out-of-scope", "detail": "tracking issue #532", "sha": None}]
    })
    assert badge(only_scoped) == {"kind": "warn", "text": "e2e: 1 out-of-scope (#532)"}
    assert badge(full) == {"kind": "yes", "text": "e2e: 6/6 pass"}
    one_pending = e2e("pass", "pass", "pass", "pass", "pass", "pending")
    assert one_pending["e2e_all_green"] is False
    assert badge(one_pending) == {"kind": "warn", "text": "e2e: 5/6 · 1 pending"}
    one_blocked = e2e("pass", "pass", "pass", "blocked")
    assert one_blocked["e2e_all_green"] is False
    assert badge(one_blocked) == {"kind": "warn", "text": "e2e: 3/4 · 1 blocked"}
    one_failed = e2e(*(["pass"] * 7 + ["fail"]))
    assert badge(one_failed) == {"kind": "no", "text": "e2e: 7/8 · 1 failed"}
    assert badge(e2e()) == {"kind": "mute", "text": "e2e: none recorded"}
    assert badge(e2e("pass", "skipped"))["kind"] == "warn"

    def ok(**over: Any) -> bool:
        facts: dict[str, Any] = {
            "approved": True,
            "reviewed_sha_kind": "at_head",
            "threads_open": 0,
            "watched_failed": [],
            "watched_pending": [],
            "badge_kind": "yes",
            "mergeable": "MERGEABLE",
            "behind_main": 0,
            "draft": False,
            "strict_behind_blocks": False,
        }
        facts.update(over)
        return ready_for_user(**facts)

    assert ok() is True
    assert ok(unpushed=True) is False
    assert ok(watched_pending=["build-container"]) is False
    assert ok(watched_pending=["tox"]) is False
    assert ok(badge_kind=badge(one_blocked)["kind"]) is False
    assert ok(badge_kind=badge(one_pending)["kind"]) is False
    assert ok(badge_kind=badge(one_failed)["kind"]) is False
    assert ok(badge_kind=badge(full, stale=True, sha="deadbeef")["kind"]) is False
    assert ok(approved=False) is False
    assert ok(reviewed_sha_kind="") is False
    # GitHub fallback approval (qodo_cli_state null: approved=True, no reviewed_sha, no status) resolves at_head,
    # whereas an explicit off-head SHA or a skipped status without dedup stays unverified.
    gh_fallback = annotate_reviewed(
        {"available": True, "approved": True, "reviewed_sha": "", "status": None}, None, "a" * 40
    )
    assert gh_fallback["reviewed_sha_kind"] == "at_head" and gh_fallback["reviewed_sha"] == "a" * 40
    off_head = annotate_reviewed(
        {"available": True, "approved": True, "reviewed_sha": "b" * 40, "status": "completed"}, None, "a" * 40
    )
    assert off_head["reviewed_sha_kind"] == ""
    skipped_unverified = annotate_reviewed(
        {"available": True, "approved": True, "reviewed_sha": "", "status": "skipped"}, None, "a" * 40
    )
    assert skipped_unverified["reviewed_sha_kind"] == ""
    assert ok(threads_open=15) is False
    assert ok(watched_failed=["tox"]) is False
    assert ok(mergeable="CONFLICTING") is False
    assert ok(mergeable="UNKNOWN") is False
    for bad_state in ("BLOCKED", "DIRTY", "UNSTABLE", "UNKNOWN", "DRAFT"):
        assert ok(merge_state_status=bad_state) is False
    for good_state in ("CLEAN", "HAS_HOOKS", ""):
        assert ok(merge_state_status=good_state) is True
    assert ok(merge_state_status="BEHIND", strict_behind_blocks=False) is True
    assert ok(merge_state_status="BEHIND", strict_behind_blocks=True) is False
    assert ok(human_gated=[{"name": "custom-gate", "bucket": "pending"}]) is False
    assert (
        ok(
            ai_reviewer_states=[
                {"approved": True, "reviewed_sha_kind": "at_head"},
                {"approved": False, "reviewed_sha_kind": ""},
            ]
        )
        is False
    )
    assert (
        ok(
            ai_reviewer_states=[
                {"approved": True, "reviewed_sha_kind": "at_head"},
                {"approved": True, "reviewed_sha_kind": "at_head"},
            ]
        )
        is True
    )
    assert (
        recommended_review_command(["qodo", "coderabbit"])
        == "/review-handler --autorabbit --autoqodo --no-wait-rate-limit"
    )
    assert recommended_review_command(["qodo"]) == "/review-handler --autoqodo"
    assert recommended_review_command(["coderabbit"]) == "/review-handler --autorabbit --no-wait-rate-limit"
    assert recommended_review_command([]) is None
    assert ok(behind_main=3, strict_behind_blocks=False) is True
    assert ok(behind_main=3, strict_behind_blocks=True) is False
    assert ok(draft=True) is False
    assert ok(coderabbit_rate_limit_blocked=True) is False
    assert (
        ok(
            ai_reviewer_states=[
                {"approved": True, "reviewed_sha_kind": "at_head"},
                {"approved": False, "reviewed_sha_kind": "", "waived": True},
            ]
        )
        is True
    )
    assert ok(ai_reviewer_states=[{"approved": False, "reviewed_sha_kind": "", "waived": True}]) is False

    rl_run = [
        {
            "id": 1,
            "name": "CodeRabbit",
            "app": {"slug": "coderabbitai"},
            "conclusion": "neutral",
            "output": {"title": "Review rate limited", "summary": "Rate limit exceeded."},
        }
    ]
    assert is_coderabbit_rate_limited(rl_run) is True
    assert coderabbit_rate_limit_waiver(
        check_runs=rl_run,
        qodo_approved=True,
        qodo_reviewed_sha_kind="at_head",
        threads_open=0,
        merge_state_status="CLEAN",
    ) == {
        "rate_limited": True,
        "waived": True,
        "label": "CodeRabbit: rate-limited (Qodo approved)",
        "check_name": "CodeRabbit",
    }
    assert (
        coderabbit_rate_limit_waiver(
            check_runs=rl_run,
            qodo_approved=True,
            qodo_reviewed_sha_kind="at_head",
            threads_open=0,
            merge_state_status="BLOCKED",
        )["waived"]
        is False
    )
    assert (
        coderabbit_rate_limit_waiver(
            check_runs=rl_run,
            qodo_approved=True,
            qodo_reviewed_sha_kind="at_head",
            threads_open=1,
            merge_state_status="CLEAN",
        )["waived"]
        is False
    )
    assert (
        coderabbit_rate_limit_waiver(
            check_runs=rl_run,
            qodo_approved=False,
            qodo_reviewed_sha_kind="at_head",
            threads_open=0,
            merge_state_status="CLEAN",
        )["waived"]
        is False
    )

    assert number_badge(True, "yes", []) == "yes"
    assert number_badge(False, "no", []) == "no"
    assert number_badge(False, "yes", ["tox"]) == "no"
    for unfinished in ("warn", "mute"):
        assert number_badge(False, unfinished, []) == "warn"
    assert number_badge(False, "yes", []) == "warn"

    stale_badge = badge(full, stale=True, sha="deadbeef")
    assert (stale_badge["kind"], stale_badge["text"]) == ("warn", "e2e: stale · 6/6 @ deadbeef")
    assert "ran at deadbeef" in stale_badge["detail"]
    for shape in (full, e2e("pass", "skipped"), e2e("pass", "pass", "fail")):
        for kw in ({}, {"stale": True}, {"premature": True, "open_findings": 2}):
            painted = badge(shape, **kw)
            if painted["kind"] == "yes":
                got, want = painted["text"].split()[1].split("/")
                assert got == want, f"green with {painted['text']}"
    assert badge(full, premature=True, open_findings=2)["kind"] == "warn"

    approved_head = {"available": True, "approved": True, "reviewed_sha": "a" * 40, "unresolved": 0}
    assert qodo_verdict(approved_head, "a" * 40) == (True, "approved")
    assert qodo_verdict({**approved_head, "approved": False, "unresolved": 6}, "a" * 40) == (
        False,
        "not approved (6 open)",
    )
    assert qodo_verdict({**approved_head, "reviewed_sha": "b" * 40}, "a" * 40)[1].endswith("(not head)")
    assert qodo_verdict({"available": False, "error": "boom"}, "a" * 40) == (False, "Qodo unavailable")
    assert qodo_verdict({"available": False, "skipped": True}, "a" * 40) == (False, "Qodo skipped")
    assert (
        qodo_verdict(
            {**approved_head, "approved": False, "unresolved": 0, "status": "skipped", "reason": "all_resolved"},
            "a" * 40,
        )[0]
        is False
    )
    assert (
        qodo_verdict({**approved_head, "approved": False, "unresolved": 0, "status": "completed"}, "a" * 40)[0] is False
    )

    with tempfile.TemporaryDirectory() as tmp:
        dedup_head, reviewed = _dedup_fixture(Path(tmp))
        zero = {
            "available": True,
            "review_complete": False,
            "status": "skipped",
            "open": 0,
            "last_completed": {"sha": reviewed, "run_id": 1},
        }
        approved_flag, verdict_str, evidence = skip_verdict(zero, dedup_head, tmp)
        assert (approved_flag, verdict_str) == (True, f"clean @ {reviewed[:8]} (+1 path delta)"), verdict_str
        assert evidence and evidence["delta_paths"] == ["main_side.txt"]
        labelled = annotate_reviewed({"reviewed_sha": ""}, evidence, dedup_head)
        assert labelled["reviewed_sha"] == evidence["reviewed_sha"]
        assert labelled["reviewed_sha_kind"] == "by_content"
        assert annotate_reviewed({"reviewed_sha": "a" * 40}, None, "a" * 40)["reviewed_sha_kind"] == "at_head"
        assert annotate_reviewed({"reviewed_sha": "b" * 40}, None, "a" * 40)["reviewed_sha_kind"] == ""
        two_open = {**zero, "open": 2}
        approved_flag, verdict_str, _ = skip_verdict(two_open, dedup_head, tmp)
        assert not approved_flag and verdict_str == f"clean @ {reviewed[:8]} (+1 path delta), 2 open"
        plain_head = _plain_head(Path(tmp))
        assert skip_verdict(zero, plain_head, tmp) == (False, "skipped (unverified)", None)
        assert skip_verdict({**zero, "last_completed": None}, dedup_head, tmp) == (False, "skipped (unverified)", None)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="", help="output directory (default: <repo-path>/.pi/tmp/statuspage)")
    parser.add_argument("--repo", default="", help="GitHub repo OWNER/NAME (auto-discovered if omitted)")
    parser.add_argument(
        "--repo-path",
        "--repo-dir",
        dest="repo_path",
        default=".",
        help="local git repository checkout path (default: .)",
    )
    parser.add_argument("--config", default="", help="optional path to work-status.json config")
    parser.add_argument(
        "--remote-state",
        default="",
        help="JSON file with the pi-ws-server state of a repo on another machine; reads no checkout (needs --out)",
    )
    parser.add_argument(
        "--pr",
        type=int,
        action="append",
        dest="prs",
        help="PR number (repeatable) — ADDS to the open-PR set, never narrows it",
    )
    parser.add_argument(
        "--only",
        type=int,
        action="append",
        dest="only",
        help="restrict to these PRs (deliberate: reports a subset)",
    )
    parser.add_argument(
        "--actions", action="store_true", help="print only what needs an action, one line each (for `cron_manage`)"
    )
    parser.add_argument("--self-check", action="store_true", help="assert classification & badge invariants and exit")
    parser.add_argument("--skip-qodo", action="store_true", help="skip Qodo CLI calls for fast local checks")
    return parser


def _run_refresh(
    args: argparse.Namespace,
    *,
    repo_path: str,
    cfg: dict[str, Any],
    repo: str,
    default_branch: str,
    out: Path,
    remote: RemoteRepo | None = None,
) -> int:
    """Collect live GitHub/worktree state and atomically write ``status.json`` + ``index.html``."""
    fetch_started_at = _utc_now_iso()
    status_path = out / "status.json"
    prev_status = _load_previous_status(status_path, repo=repo)
    prev_prs_by_num: dict[int, dict[str, Any]] = {}
    if prev_status is not None and isinstance(prev_status.get("prs"), list):
        for item in prev_status["prs"]:
            if isinstance(item, dict) and isinstance(item.get("number"), int) and not item.get("error"):
                prev_prs_by_num[item["number"]] = item

    prs = list(args.only) if args.only else []
    no_pr: list[dict[str, Any]] = []
    scratch: list[dict[str, Any]] = []
    members: list[dict[str, Any]] = []
    listed: list[dict[str, Any]] = []
    list_failed = False
    forge_warnings: list[str] = []

    if not args.only:
        members = remote_stage_members(remote, repo) if remote else stage_members(repo_path, repo)

        def row(m: dict[str, Any], reason_text: str) -> dict[str, Any]:
            branch = m.get("branch") or ""
            entry: dict[str, Any] = {
                "branch": branch,
                "detached": not branch,
                "worktree": m.get("worktree") or "",
                "reason": reason_text,
                "head": str(m.get("local_sha") or ""),
                "head_short": (m.get("local_sha") or "")[:8],
                "dirty": bool(m.get("dirty")),
                "changed_files": int(m.get("changed_files") or 0),
            }
            if m.get("pr") is not None:
                entry["pr"] = m.get("pr")
            return entry

        prs = sorted({m["pr"] for m in members if m.get("pr") and (m.get("pr_state") or "").upper() == "OPEN"})
        no_pr = [
            row(
                m,
                "no PR yet" if not m.get("pr") else f"PR #{m['pr']} is {m.get('pr_state')} — worktree due for cleanup",
            )
            for m in members
            if "not under .worktrees" not in str(m.get("reason") or "")
            and (not m.get("pr") or (m.get("pr_state") or "").upper() != "OPEN")
            and (m.get("branch") or "")
        ]
        scratch = [
            row(m, "detached scratch checkout")
            for m in members
            if not (m.get("branch") or "") and "not under .worktrees" not in str(m.get("reason") or "")
        ]
        no_pr = dedupe_branches(no_pr)
        scratch = dedupe_branches(scratch)

        if repo:
            listed_raw, list_err = _gh_json_result([
                "pr",
                "list",
                "--repo",
                repo,
                "--author",
                "@me",
                "--state",
                "open",
                "--json",
                "number,author",
                "--limit",
                "50",
            ])
            if listed_raw is None:
                list_failed = True
                listed = []
                reason = list_err or "gh pr list failed"
                forge_warnings.append(f"open PR list failed: {reason}")
                log.warning(
                    "gh pr list failed for repo=%s; preserving %d prior open PR(s) reason=%s",
                    repo,
                    len(prev_prs_by_num),
                    reason,
                )
            elif isinstance(listed_raw, list):
                listed = listed_raw
            else:
                list_failed = True
                listed = []
                forge_warnings.append("open PR list returned unexpected payload")
                log.warning("gh pr list returned non-list payload for repo=%s", repo)
        listed_numbers = {
            item["number"] for item in listed if isinstance(item, dict) and item.get("number") is not None
        }
        preserved_numbers = set(prev_prs_by_num.keys()) if list_failed else set()
        prs = sorted(set(prs) | listed_numbers | preserved_numbers | set(args.prs or []))

    local_path = out / "local-checks.json"
    local: dict[str, Any] = {}
    if local_path.exists():
        try:
            loaded = json.loads(local_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                local = loaded
        except (OSError, json.JSONDecodeError):
            local = {}

    by_pr = {m["pr"]: m for m in members if m.get("pr")} if not args.only else {}

    def _member_unpushed(member: dict[str, Any] | None) -> bool:
        if not member:
            return False
        if "unpushed" in member:
            return bool(member.get("unpushed"))
        # Backward compatibility for snapshots/fixtures created before the explicit field.
        return bool(
            member.get("local_sha") and member.get("remote_sha") and member["local_sha"] != member["remote_sha"]
        )

    if prs:
        with ThreadPoolExecutor(max_workers=min(6, max(1, len(prs)))) as pool:
            reports = list(
                pool.map(
                    lambda n: pr_report(
                        repo,
                        n,
                        local,
                        repo_path,
                        cfg=cfg,
                        out=out,
                        skip_qodo=args.skip_qodo,
                        unpushed=_member_unpushed(by_pr.get(n)),
                        worktree_reason=(by_pr.get(n) or {}).get("reason") or "",
                        previous_card=prev_prs_by_num.get(n),
                    ),
                    prs,
                )
            )
    else:
        reports = []

    freshly_merged: list[dict[str, Any]] = []
    if args.only:
        kept_reports: list[dict[str, Any]] = []
        for r in reports:
            if _is_report_non_open(r):
                log.info(
                    "excluding non-open PR #%s state=%s merged_at=%s",
                    r.get("number"),
                    r.get("state") or "",
                    r.get("merged_at") or "",
                )
                if _is_report_merged(r):
                    freshly_merged.append(_merged_entry_from_report(r, repo))
                continue
            kept_reports.append(r)
        reports = kept_reports
    else:
        still_open = {
            item["number"] for item in listed if isinstance(item, dict) and item.get("number") is not None
        } | set(args.prs or [])
        current_user: str | None = None
        kept_reports = []
        gone_for_cleanup: list[dict[str, Any]] = []
        unreadable_worktrees: list[dict[str, Any]] = []

        for r in reports:
            num = r.get("number")
            if _is_report_non_open(r):
                log.info(
                    "excluding non-open PR #%s state=%s merged_at=%s",
                    num,
                    r.get("state") or "",
                    r.get("merged_at") or "",
                )
                if _is_report_merged(r):
                    freshly_merged.append(_merged_entry_from_report(r, repo))
                gone_for_cleanup.append(r)
                continue

            if num in still_open:
                kept_reports.append(r)
                continue

            if list_failed and num in prev_prs_by_num:
                # Forge list lookup failed: keep previously vetted user PRs on the board.
                kept_reports.append(r)
                continue

            if r.get("stale") or r.get("error"):
                # Cannot verify PR state when gh pr view failed; preserve prior card or keep worktree visible.
                if num in prev_prs_by_num:
                    kept_reports.append(r)
                else:
                    log.warning(
                        "suppressing worktree cleanup warning for unreadable PR #%s reason=%s",
                        num,
                        r.get("stale_reason") or r.get("error") or "",
                    )
                    unreadable_worktrees.append(r)
                continue

            # Discovered via worktree branch lookup when `gh pr list --author @me` lagged or failed:
            # keep if fresh `pr_report()` confirms state == "OPEN" and matching current author.
            pr_state = str(r.get("state") or "").strip().upper()
            pr_author = str(r.get("author") or "").strip()
            if pr_state == "OPEN" and not r.get("error"):
                if current_user is None:
                    current_user = _current_gh_login(listed, fallback_reports=tuple(prev_prs_by_num.values()))
                if current_user and pr_author and pr_author.lower() == current_user.lower():
                    log.info(
                        "preserving worktree PR #%s absent from gh pr list (state=OPEN, author=%s)",
                        num,
                        pr_author,
                    )
                    kept_reports.append(r)
                    continue
                log.info(
                    "omitting open worktree PR #%s from prs[] and no_pr[] (author=%s current_user=%s)",
                    num,
                    pr_author or "unknown",
                    current_user or "unknown",
                )
                continue

            gone_for_cleanup.append(r)

        reports = kept_reports
        if list_failed and reports:
            kept_branches = {str(r.get("branch") or "") for r in reports if r.get("branch")}
            if kept_branches:
                no_pr = [w for w in no_pr if str(w.get("branch") or "") not in kept_branches]
        if unreadable_worktrees:
            no_pr.extend(
                {
                    "branch": (by_pr.get(r.get("number")) or {}).get("branch") or "",
                    "detached": False,
                    "worktree": (by_pr.get(r.get("number")) or {}).get("worktree") or "",
                    "reason": (
                        f"PR #{r.get('number')} unreadable "
                        f"({r.get('stale_reason') or r.get('error') or 'GitHub lookup failed'}) — status unknown"
                    ),
                    "head": str((by_pr.get(r.get("number")) or {}).get("local_sha") or ""),
                    "head_short": str((by_pr.get(r.get("number")) or {}).get("local_sha") or "")[:8],
                    "dirty": bool((by_pr.get(r.get("number")) or {}).get("dirty")),
                    "changed_files": int((by_pr.get(r.get("number")) or {}).get("changed_files") or 0),
                    **({"pr": r.get("number")} if r.get("number") is not None else {}),
                }
                for r in unreadable_worktrees
                if (by_pr.get(r.get("number")) or {}).get("branch")
            )
            no_pr = dedupe_branches(no_pr)
        if gone_for_cleanup:
            no_pr.extend(
                {
                    "branch": (by_pr.get(r.get("number")) or {}).get("branch") or "",
                    "detached": False,
                    "worktree": (by_pr.get(r.get("number")) or {}).get("worktree") or "",
                    "reason": (
                        f"PR #{r.get('number')} is no longer open "
                        f"({r.get('state') or 'merged or closed'}) — worktree due for cleanup"
                    ),
                    "head": str((by_pr.get(r.get("number")) or {}).get("local_sha") or ""),
                    "head_short": str((by_pr.get(r.get("number")) or {}).get("local_sha") or "")[:8],
                    "dirty": bool((by_pr.get(r.get("number")) or {}).get("dirty")),
                    "changed_files": int((by_pr.get(r.get("number")) or {}).get("changed_files") or 0),
                    **({"pr": r.get("number")} if r.get("number") is not None else {}),
                }
                for r in gone_for_cleanup
                if (by_pr.get(r.get("number")) or {}).get("branch")
            )
            no_pr = dedupe_branches(no_pr)

    reports.sort(key=lambda r: r.get("number") or 0)

    pidash_worktrees = remote.worktrees_data() if remote else _fetch_pidash_worktrees(repo_path)
    worktree_health = collect_worktree_health(repo_path, worktrees_data=pidash_worktrees)
    running_agents = (
        collect_remote_running_agents(remote)
        if remote
        else collect_running_agents(Path(repo_path), worktrees_data=pidash_worktrees)
    )
    podman_build = None if remote else collect_podman_build_status()
    daemons = collect_daemons(repo_path)

    coms_enabled = bool(cfg.get("coms_enabled", True))
    coms_peers: list[dict[str, Any]] = []
    if coms_enabled:
        coms_peers = collect_remote_coms_peers(remote) if remote else collect_coms_peers(Path(repo_path))
    match_peers_to_prs(coms_peers, reports, repo_path, worktrees_data=pidash_worktrees)

    open_issues_enabled = bool(cfg.get("open_issues_enabled", True)) and not bool(args.only)
    open_issues = collect_open_issues(repo, reports, coms_peers) if open_issues_enabled else []

    active_no_pr = no_pr if not args.only else []
    stage_setting = cfg.get("stage_branch", cfg.get("stage_enabled", "auto"))
    resolved_stage_branch = None if remote else _resolve_stage_branch(stage_setting, repo_path, out)
    stage_data = (
        collect_stage(
            repo_path,
            out,
            reports,
            active_no_pr,
            default_branch=default_branch,
            stage_branch=resolved_stage_branch,
        )
        if resolved_stage_branch
        else None
    )
    if not (stage_data and stage_data.get("available")):
        for report in reports:
            report["stage_status"] = None
        for wt in active_no_pr:
            wt["stage_status"] = None

    ai_mode = _normalize_ai_reviewer_mode(cfg.get("ai_reviewer")) or "auto"
    if cfg.get("qodo_enabled") is False and ai_mode == "auto":
        ai_mode = "off"
    active_provider_set: set[str] = set()
    for r in reports:
        ai_info = r.get("ai_reviewer")
        if not isinstance(ai_info, dict) or not ai_info.get("active"):
            continue
        for p in ai_info.get("providers") or ():
            if p in ("qodo", "coderabbit"):
                active_provider_set.add(p)
        if not ai_info.get("providers") and ai_info.get("provider") in ("qodo", "coderabbit"):
            active_provider_set.add(str(ai_info["provider"]))
    resolved_providers = (
        [p for p in ("qodo", "coderabbit") if p in active_provider_set]
        if active_provider_set
        else detect_ai_reviewers(repo_path, None, ai_mode, skip_qodo=args.skip_qodo)
    )
    resolved_ai_provider = ai_provider_label(resolved_providers)
    e2e_mode = str(cfg.get("e2e_gate") or "auto").strip().lower()
    if e2e_mode not in E2E_GATE_MODES:
        e2e_mode = "auto"
    e2e_blocking_effective = (
        True if e2e_mode == "required" else (repo_requires_e2e(repo_path, cfg) if e2e_mode == "auto" else False)
    )

    attention: list[dict[str, Any]] = []
    if _attention_should_run(cfg.get("attention_enabled", "auto"), out):
        attention_path = out / "attention.json"
        if attention_path.exists():
            try:
                loaded_att = json.loads(attention_path.read_text(encoding="utf-8"))
                if isinstance(loaded_att, list):
                    attention = loaded_att
            except (OSError, json.JSONDecodeError) as exc:
                log.warning("attention.json is not valid JSON error=%s", exc)
                print(f"statuspage: attention.json is not valid JSON ({exc}); rendering none", file=sys.stderr)
                attention = []

    attached: set[int] = set()
    for pr in reports:
        for ref in pr.get("issues") or []:
            num = str(ref).lstrip("#").strip()
            if num.isdigit():
                attached.add(int(num))
    dropped = [e for e in attention if isinstance(e, dict) and e.get("issue") in attached]
    if dropped:
        print(
            "statuspage: dropping attention entries that have an attached PR: "
            + ", ".join(f"#{e['issue']}" for e in dropped),
            file=sys.stderr,
        )
    pruned_attention = [e for e in attention if not (isinstance(e, dict) and e.get("issue") in attached)]

    merged_enabled = not bool(args.only)
    merged_rows: list[dict[str, Any]] = []
    if merged_enabled:
        fetched_merged, merged_err = _recently_merged_result(repo)
        if fetched_merged is None:
            reason = merged_err or "recently merged lookup failed"
            prev_merged = prev_status.get("merged") if isinstance(prev_status, dict) else None
            if isinstance(prev_merged, list):
                merged_rows = [item for item in prev_merged if isinstance(item, dict)]
            if not list_failed:
                forge_warnings.append(f"recently merged lookup failed: {reason}")
            log.warning(
                "recently_merged failed for repo=%s; preserving %d prior merged entry(ies) reason=%s",
                repo,
                len(merged_rows),
                reason,
            )
        else:
            merged_rows = fetched_merged
    if freshly_merged and merged_enabled:
        seen_merged = {item.get("number") for item in merged_rows if isinstance(item, dict)}
        for item in freshly_merged:
            if item["number"] not in seen_merged:
                merged_rows.append(item)
                seen_merged.add(item["number"])
        merged_rows.sort(key=lambda pr: str(pr.get("mergedAt") or ""), reverse=True)

    stale_prs = [r for r in reports if r.get("stale")]
    if stale_prs and not forge_warnings:
        nums = ", ".join(f"#{r.get('number')}" for r in stale_prs[:4])
        more = f" (+{len(stale_prs) - 4} more)" if len(stale_prs) > 4 else ""
        first_reason = next(
            (str(r.get("stale_reason") or "").strip() for r in stale_prs if r.get("stale_reason")),
            "GitHub lookup failed",
        )
        forge_warnings.append(f"PR {nums}{more}: {first_reason}")
    forge_warning = "; ".join(dict.fromkeys(w for w in forge_warnings if w))
    is_stale = bool(forge_warning or stale_prs)

    try:
        ws_sessions = _fetch_sessions_json(repo_path=repo_path, timeout=1.0) or []
    except Exception as exc:
        log.debug("remote_sessions fetch failed for repo=%s error=%s", repo, exc)
        ws_sessions = []
    remote_sessions = match_remote_interactive_sessions(
        ws_sessions, remote.origin if remote else repo_identity(repo_path)
    )

    payload: dict[str, Any] = {
        "fetch_started_at": fetch_started_at,
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "repo": repo,
        "default_branch": default_branch,
        **({"remote": {"name": remote.name, "machine": remote.machine}} if remote else {}),
        "gates": {
            "ai_reviewer_mode": ai_mode,
            "ai_reviewer": resolved_ai_provider,
            "ai_reviewers": resolved_providers,
            "recommended_command": recommended_review_command(resolved_providers),
            "e2e_mode": e2e_mode,
            "e2e_blocking": e2e_blocking_effective,
            "stage_branch": resolved_stage_branch or "",
            "stage_active": bool(stage_data and stage_data.get("available")),
            "required_checks": list(cfg.get("required_checks") or []),
            "strict_behind_blocks": bool(cfg.get("strict_behind_blocks")),
            "coms_enabled": coms_enabled,
            "open_issues_enabled": open_issues_enabled,
            "merged_enabled": merged_enabled,
        },
        "prs": reports,
        "no_pr": active_no_pr,
        "scratch": scratch if not args.only else [],
        "merged": merged_rows,
        "coms_peers": coms_peers,
        "running_agents": running_agents,
        "worktree_health": worktree_health,
        "podman_build": podman_build,
        "daemons": daemons,
        "remote_sessions": remote_sessions,
        "open_issues": open_issues,
        "stage": stage_data,
        "attention": pruned_attention,
        "summary": {
            "open": len(reports),
            "qodo_approved": sum(1 for r in reports if r.get("qodo_approved")),
            "failing_check": sum(1 for r in reports if r.get("watched_failed")),
            "ready_for_user": sum(1 for r in reports if r.get("ready_for_user")),
            "prs_with_open_threads": sum(
                1 for r in reports if isinstance(r.get("threads_open"), int) and r["threads_open"] > 0
            ),
            "coms_peers": len(coms_peers),
            "open_issues": len(open_issues),
        },
    }
    if is_stale:
        payload["stale"] = True
    if forge_warning:
        payload["forge_warning"] = forge_warning

    existing_dt, existing_raw = _existing_status_timestamp(status_path)
    current_dt = _parse_iso_utc(fetch_started_at)
    write_now = datetime.now(UTC)
    if existing_dt is not None and current_dt is not None and existing_dt > current_dt:
        if existing_dt > write_now + _MAX_FUTURE_CLOCK_SKEW:
            log.warning(
                "existing status.json timestamp is ahead of wall clock; overriding out=%s existing=%s now=%s",
                out,
                existing_raw,
                write_now.isoformat(timespec="seconds"),
            )
        else:
            log.warning(
                "skipping stale statuspage write out=%s existing=%s fetch_started_at=%s",
                out,
                existing_raw,
                fetch_started_at,
            )
            if args.actions:
                print("\n".join(action_lines(json.loads(status_path.read_text(encoding="utf-8")))))
                return 0
            print(
                f"statuspage: skipping stale write to {status_path} "
                f"(existing={existing_raw} > fetch_started_at={fetch_started_at})"
            )
            return 0

    atomic_write_text(status_path, json.dumps(payload, indent=2) + "\n")

    display_repo = repo or (remote.name if remote else Path(repo_path).name)
    template = (Path(__file__).parent / "statuspage.html").read_text(encoding="utf-8")
    safe_title = html_escape(f"{display_repo} — PR status", quote=True)
    safe_heading = html_escape(f"{display_repo} PR status", quote=True)
    safe_data = json.dumps(payload).replace("</", "<\\/")
    script_template = template.split("<script>", 1)[1].rsplit("</script>", 1)[0]
    script = script_template.replace("__DATA__", safe_data, 1)
    cards = static_cards(script)
    has_ready = int((payload.get("summary") or {}).get("ready_for_user") or 0) >= 1
    replacements = {
        "__TITLE__": safe_title,
        "__FAVICON__": cards["favicon"] or statuspage_favicon_data_uri(has_ready),
        "__SHARED_THEME_CSS__": load_shared_theme_css(),
        "__HEADING__": cards["page_title"] or f"{safe_heading} <span>— CI, reviews</span>",
        "__META__": cards["meta"],
        "__DATA__": safe_data,
        "__PODMAN_BUILD__": cards["podman_build"],
        "__STAGE__": cards["stage"],
        "__ATTENTION__": cards["attention"] or attention_html(pruned_attention, repo=repo),
        "__CARDS__": cards["prs"],
        "__NO_PR__": cards["no_pr"],
        "__RUNNING_AGENTS__": cards["running_agents"],
        "__COMS_PEERS__": cards["coms_peers"],
        "__OPEN_ISSUES__": cards["open_issues"],
        "__MERGED__": cards["merged"],
    }
    placeholder_re = re.compile("|".join(re.escape(k) for k in replacements))
    rendered_html = placeholder_re.sub(lambda m: replacements[m.group(0)], template)
    atomic_write_text(out / "index.html", rendered_html)

    if args.actions:
        print("\n".join(action_lines(payload)))
        return 0
    print(f"wrote {out / 'index.html'} and {status_path} ({len(payload['prs'])} PRs)")
    print(summary_lines(payload, strict_behind_blocks=bool(cfg.get("strict_behind_blocks"))))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        code = exc.code
        return int(code) if isinstance(code, int) else (1 if code else 0)

    if args.self_check:
        self_check()
        print("self-check ok")
        return 0

    remote: RemoteRepo | None = None
    if args.remote_state:
        if not args.out:
            parser.error("--remote-state needs --out")
        remote = RemoteRepo.from_json(json.loads(Path(args.remote_state).read_text(encoding="utf-8")))
        # The output folder stands in for the checkout, and Git must not find a repo above it.
        args.repo_path = args.out
        os.environ["GIT_CEILING_DIRECTORIES"] = str(Path(args.out).resolve().parent)
    repo_mount = _unavailable_network_mount(args.repo_path)
    if repo_mount is not None:
        log.warning(
            "network_mount_unavailable action=abort_generate path=%s mountpoint=%s fstype=%s source=%s",
            args.repo_path,
            repo_mount.mountpoint,
            repo_mount.fstype,
            repo_mount.source,
        )
        print(
            f"statuspage: network mounts are not read: {args.repo_path} "
            f"(mount {repo_mount.mountpoint}, {repo_mount.fstype})",
            file=sys.stderr,
        )
        return 1
    repo_path = str(Path(args.repo_path).resolve())
    if args.config:
        cfg_mount = _unavailable_network_mount(args.config)
        if cfg_mount is not None:
            log.warning(
                "network_mount_unavailable action=abort_generate_config path=%s mountpoint=%s fstype=%s source=%s",
                args.config,
                cfg_mount.mountpoint,
                cfg_mount.fstype,
                cfg_mount.source,
            )
            print(
                f"statuspage: network mounts are not read: {args.config} "
                f"(mount {cfg_mount.mountpoint}, {cfg_mount.fstype})",
                file=sys.stderr,
            )
            return 1
    cfg = load_config(repo_path, config_path=args.config or None)
    if remote is not None:
        repo = github_repo_from_identity(remote.origin)
    else:
        repo = args.repo or str(cfg.get("repo") or "") or discover_repo(repo_path)
    default_branch = str(cfg.get("default_branch") or "main")

    if args.out:
        raw_out = Path(args.out)
        raw_out_abs = raw_out if raw_out.is_absolute() else (Path.cwd() / raw_out)
        out_mount = _unavailable_network_mount(raw_out_abs)
        if out_mount is not None:
            log.warning(
                "network_mount_unavailable action=abort_generate_out path=%s mountpoint=%s fstype=%s source=%s",
                raw_out_abs,
                out_mount.mountpoint,
                out_mount.fstype,
                out_mount.source,
            )
            print(
                f"statuspage: network mounts are not read: {raw_out_abs} "
                f"(mount {out_mount.mountpoint}, {out_mount.fstype})",
                file=sys.stderr,
            )
            return 1
        out = raw_out_abs.resolve()
    else:
        default_out = Path(repo_path) / ".pi" / "tmp" / "statuspage"
        default_out_mount = _unavailable_network_mount(default_out)
        if default_out_mount is not None:
            log.warning(
                "network_mount_unavailable action=abort_generate_default_out path=%s mountpoint=%s fstype=%s source=%s",
                default_out,
                default_out_mount.mountpoint,
                default_out_mount.fstype,
                default_out_mount.source,
            )
            print(
                f"statuspage: network mounts are not read: {default_out} "
                f"(mount {default_out_mount.mountpoint}, {default_out_mount.fstype})",
                file=sys.stderr,
            )
            return 1
        out = default_out.resolve()
    out.mkdir(parents=True, exist_ok=True)

    try:
        with _statuspage_lock(out):
            return _run_refresh(
                args,
                repo_path=repo_path,
                cfg=cfg,
                repo=repo,
                default_branch=default_branch,
                out=out,
                remote=remote,
            )
    except TimeoutError as exc:
        log.warning("statuspage lock contention timeout out=%s error=%s", out, exc)
        print(f"statuspage: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
