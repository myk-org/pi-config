"""Release what the user approved: bump, pull request, checks, merge, and the GitHub releases.

Every step follows fixed rules, so ``/release`` hands it over after the approval.
A step that fails stops the command and says what was done; ``--pr`` continues
from an open or merged bump pull request, and a release that exists is kept.
"""

from __future__ import annotations

import contextlib
import io
import json
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path

from myk_pi_tools.comment_signature import append_signature, review_model
from myk_pi_tools.logger import create_logger
from myk_pi_tools.release import bump_scoped
from myk_pi_tools.release._common import run_command, run_git, split_names
from myk_pi_tools.release.bump_version import bump_version_files
from myk_pi_tools.release.create import create_release
from myk_pi_tools.release.detect_versions import detect_version_files
from myk_pi_tools.release.info import _get_repo_root
from myk_pi_tools.release.notes import _repo_slug
from myk_pi_tools.release.release_map import find_release_map

log = create_logger("myk_pi_tools.release.ship")

LOCKFILE = "uv.lock"
POLL_SECONDS = 20
MAX_WAIT_SECONDS = 3 * 3600
# How long a pull request may stay blocked with nothing left to wait for, before the user is asked.
BLOCKED_GRACE_SECONDS = 300
# How long a required check may stay failed while others still run. A check that sums up the others, or that asks for
# an approval, fails first and passes later.
FAILED_GRACE_SECONDS = 1800
# After the last of the others finished, such a check needs a moment to run again.
SETTLE_SECONDS = 120
# A new pull request without any check may only be waiting for its first one to start.
FIRST_CHECK_GRACE_SECONDS = 60
COMMIT_TIMEOUT_SECONDS = 3600
FAILED_BUCKETS = ("fail", "cancel")

_TAG_RE = re.compile(r"^(?:(?P<name>[A-Za-z0-9._-]+)@|v)?(?P<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$")


class ShipError(Exception):
    """A step that failed. The text is for the user."""


@dataclass
class Release:
    """One release to create."""

    tag: str
    notes: Path
    version: str
    name: str | None

    @property
    def title(self) -> str:
        return f"{self.name} {self.version}" if self.name else self.tag


def parse_releases(values: tuple[str, ...]) -> list[Release]:
    """Parse ``--release TAG=NOTES_FILE`` values."""
    releases = []
    for value in values:
        tag, sep, notes = value.partition("=")
        match = _TAG_RE.match(tag)
        if not sep or not match:
            raise ShipError(f"--release expects TAG=NOTES_FILE with a version tag, got {value!r}")
        if not Path(notes).is_file():
            raise ShipError(f"notes file not found: {notes}")
        name, version = match.group("name"), match.group("version")
        if name and "-" in version:
            raise ShipError(f"a package version must be X.Y.Z, got {version!r}")
        releases.append(Release(tag, Path(notes), version, name))
    names = {r.name for r in releases}
    if len(names) != len(releases) or (None in names and len(releases) > 1):
        raise ShipError("give either one release for the repository, or one per package (NAME@VERSION)")
    return releases


def _gh(root: Path, *args: str) -> str:
    code, out, err = run_command(["gh", *args], cwd=root, timeout=120)
    if code != 0:
        raise ShipError(f"gh {' '.join(args[:2])} failed: {err or out}")
    return out


def _git(root: Path, *args: str) -> str:
    try:
        return run_git(root, list(args), timeout=600)
    except RuntimeError as exc:
        raise ShipError(str(exc)) from exc


def check_checkout(root: Path, target: str, include: tuple[str, ...]) -> None:
    """The bump must start from the published state of ``target``, with no other change around."""
    branch = _git(root, "branch", "--show-current").strip()
    if branch != target:
        raise ShipError(f"the checkout is on {branch or 'a detached commit'}, not on {target}")
    # Only tracked files matter: the bump commit names its files, so an untracked one never gets into it.
    dirty = [path for path in split_names(_git(root, "diff", "--name-only", "-z", "HEAD")) if path not in include]
    if dirty:
        raise ShipError(f"the checkout has other changes: {', '.join(dirty[:5])}")
    _git(root, "fetch", "--quiet", "origin", target)
    if _git(root, "rev-parse", "HEAD").strip() != _git(root, "rev-parse", f"origin/{target}").strip():
        raise ShipError(f"{target} is not at the same commit as origin/{target}")


def bump_files(root: Path, releases: list[Release], exclude: tuple[str, ...]) -> list[str]:
    """Write the new versions and return the changed files."""
    if releases[0].name is None:
        files = [f.path for f in detect_version_files(root, quiet=True) if f.path not in exclude]
        if not files:
            return []
        result = bump_version_files(new_version=releases[0].version, files=files, root=root, quiet=True)
        if result.status == "failed":
            raise ShipError(f"bump failed: {result.error}")
        if result.skipped:
            raise ShipError(f"bump failed, these version files were skipped: {json.dumps(result.skipped)}")
        updated = [str(u["path"]) for u in result.updated]
        lock = bump_scoped._refresh_lockfile(root)
    else:
        out, err = io.StringIO(), io.StringIO()
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                bump_scoped.run(root, set_versions={str(r.name): r.version for r in releases}, as_json=True)
        except SystemExit as exc:
            raise ShipError(f"bump failed: {err.getvalue().strip()}") from exc
        payload = json.loads(out.getvalue())
        updated = [u["path"] for u in payload.get("updated", [])]
        lock = payload.get("lockfile")
    if lock and not lock["refreshed"]:
        raise ShipError(f"{LOCKFILE} was not refreshed: {lock['error']}")
    return updated + ([LOCKFILE] if lock and _git(root, "ls-files", LOCKFILE) else [])


def undo_bump(root: Path, include: tuple[str, ...]) -> None:
    """Restore what the bump wrote. The checkout was clean before, except for the files of the caller."""
    _git(root, "reset", "--quiet")
    written = [path for path in split_names(_git(root, "diff", "--name-only", "-z")) if path not in include]
    if written:
        _git(root, "checkout", "--quiet", "--", *written)


def bump_subject(releases: list[Release]) -> str:
    """Title of the bump commit and pull request; ``/release`` leaves commits with this prefix out of the notes."""
    return f"chore: bump version to {', '.join(r.tag if r.name else r.version for r in releases)}"


def commit_message(subject: str, trailer: object, model: str) -> str:
    """The commit guard does not see this commit, so the configured trailer is added here."""
    name = next((part.strip() for part in trailer.split(",") if part.strip()), "") if isinstance(trailer, str) else ""
    return f"{subject}\n\n{name}: PI ({model})" if name else subject


def _commit(root: Path, message: str, paths: list[str]) -> None:
    # The first run of the hooks may reformat a file and fail; the second one then passes.
    for attempt in range(2):
        _git(root, "add", "--", *paths)
        code, out, err = run_command(
            ["git", "-C", str(root), "commit", "--signoff", "-m", message], timeout=COMMIT_TIMEOUT_SECONDS
        )
        if code == 0:
            return
        if attempt or not _git(root, "diff", "--name-only", "--", *paths).strip():
            raise ShipError(f"the commit failed: {f'{out}\n{err}'.strip()[-1500:]}")


def open_bump_pr(root: Path, releases: list[Release], target: str, paths: list[str], include: tuple[str, ...]) -> int:
    """Commit the bump on a new branch, push it, and open the pull request."""
    subject = bump_subject(releases)
    slug = re.sub(r"[^A-Za-z0-9.-]+", "-", releases[0].version if len(releases) == 1 else "packages")
    branch = f"chore/bump-version-{slug}-{int(time.time())}"
    _git(root, "switch", "--quiet", "-c", branch)
    try:
        from myk_pi_tools.settings.commands import get_setting

        _commit(root, commit_message(subject, get_setting("commit_trailer", root), review_model()), [*paths, *include])
    except ShipError:
        undo_bump(root, include)
        _git(root, "switch", "--quiet", target)
        _git(root, "branch", "--quiet", "-D", branch)
        raise
    _git(root, "switch", "--quiet", target)
    body = append_signature("Version bump for the release:\n\n" + "\n".join(f"- `{r.tag}`" for r in releases))
    try:
        _git(root, "push", "--quiet", "-u", "origin", branch)
        url = _gh(root, "pr", "create", "--base", target, "--head", branch, "--title", subject, "--body", body)
    except ShipError as exc:
        raise ShipError(
            f"{exc}. The bump is committed on {branch}: open its pull request against {target} with the title "
            f"{subject!r}, then run the same command with --pr and its number"
        ) from exc
    return int(url.strip().rsplit("/", 1)[-1])


def next_step(view: dict[str, object], checks: list[dict[str, str]], *, required: bool) -> str:
    """What to do with a pull request: ``done``, ``merge``, ``update``, ``wait``, ``blocked``, or ``fail: <reason>``.

    ``unsettled: <reason>`` is a failure that may still go away, because other required checks did not finish.

    ``required`` is false when no check is known to be required; ``checks`` then has all of them.
    """
    if view["state"] == "MERGED":
        return "done"
    if view["state"] == "CLOSED":
        return "fail: it was closed"
    status = view["mergeStateStatus"]
    failed = [c["name"] for c in checks if c["bucket"] in FAILED_BUCKETS]
    # Blocked without a required check: the required one did not report yet, so the failed one is optional.
    if failed and (required or status != "BLOCKED"):
        pending = [c["name"] for c in checks if c["bucket"] == "pending"]
        reason = f"checks failed: {', '.join(failed)}"
        if required and pending:
            return f"unsettled: {reason} (not finished: {', '.join(pending)})"
        return f"fail: {reason}"
    if any(c["bucket"] == "pending" for c in checks):
        return "wait"
    if status == "DIRTY":
        return "fail: it has conflicts"
    if status == "BEHIND":
        return "update"
    # UNSTABLE: only checks that are not required are pending or failed.
    if status in ("CLEAN", "UNSTABLE", "HAS_HOOKS"):
        return "merge"
    return "blocked" if status == "BLOCKED" else "wait"


def _checks(root: Path, pr: int) -> tuple[list[dict[str, str]], bool]:
    """The required checks and ``True``, or every check and ``False`` when none is required."""
    for flags in (["--required"], []):
        # gh exits with 8 while checks are pending, and reports "no checks" as an error.
        code, out, err = run_command(["gh", "pr", "checks", str(pr), *flags, "--json", "name,bucket"], cwd=root)
        checks = json.loads(out) if out.startswith("[") else []
        if checks:
            return checks, bool(flags)
        if code != 0 and not re.search(r"no (required )?checks reported", err):
            raise ShipError(f"cannot read the checks of pull request #{pr}: {err or code}")
    return [], False


def wait_and_merge(root: Path, pr: int) -> str:
    """Wait for the required checks, merge, and return the merge commit."""
    started = time.monotonic()
    blocked_since: float | None = None
    failed_since: float | None = None
    # The checks that failed while others still ran, and when the last of the others was seen finished.
    early_failures: set[str] = set()
    settled_at: float | None = None
    updated = False
    while time.monotonic() - started < MAX_WAIT_SECONDS:
        view = json.loads(_gh(root, "pr", "view", str(pr), "--json", "state,mergeStateStatus,mergeCommit"))
        checks, required = _checks(root, pr)
        step = next_step(view, checks, required=required)
        if step == "merge" and not checks and time.monotonic() - started < FIRST_CHECK_GRACE_SECONDS:
            step = "wait"
        log.debug("pull request #%s: %s", pr, step)
        if step == "done":
            return str(view["mergeCommit"]["oid"])
        failed = {c["name"] for c in checks if c["bucket"] in FAILED_BUCKETS}
        if step.startswith("unsettled: "):
            early_failures, settled_at = failed, None
        elif failed and failed <= early_failures:
            settled_at = settled_at or time.monotonic()
            if time.monotonic() - settled_at < SETTLE_SECONDS:
                step = "wait"
        else:
            early_failures = set()
        if step.startswith("fail: "):
            raise ShipError(f"pull request #{pr} was not merged: {step.removeprefix('fail: ')}")
        if not step.startswith("unsettled: "):
            failed_since = None
        elif failed_since is None:
            failed_since = time.monotonic()
            log.warning("pull request #%s: %s; waiting", pr, step.removeprefix("unsettled: "))
        elif time.monotonic() - failed_since >= FAILED_GRACE_SECONDS:
            raise ShipError(f"pull request #{pr} was not merged: {step.removeprefix('unsettled: ')}")
        if step != "blocked":
            blocked_since = None
        elif blocked_since is None:
            blocked_since = time.monotonic()
        elif time.monotonic() - blocked_since >= BLOCKED_GRACE_SECONDS:
            raise ShipError(f"pull request #{pr} is blocked by the rules of the repository; it may need an approval")
        if step == "merge":
            code, out, err = run_command(["gh", "pr", "merge", str(pr), "--merge", "--delete-branch"], cwd=root)
            if code != 0 and "not allowed" in err:
                code, out, err = run_command(["gh", "pr", "merge", str(pr), "--squash", "--delete-branch"], cwd=root)
            if code != 0:
                raise ShipError(f"pull request #{pr} was not merged: {err or out}")
            continue
        if step == "update" and not updated:
            _gh(root, "pr", "update-branch", str(pr))
            updated = True
        time.sleep(POLL_SECONDS)
    raise ShipError(f"pull request #{pr} was not ready after {MAX_WAIT_SECONDS // 3600} hours")


def check_bump_pr(root: Path, pr: int, releases: list[Release], target: str) -> None:
    """Refuse a pull request that is not the bump of these releases."""
    view = json.loads(_gh(root, "pr", "view", str(pr), "--json", "title,baseRefName"))
    expected = {"title": bump_subject(releases), "baseRefName": target}
    if view != expected:
        raise ShipError(f"pull request #{pr} is not the bump of this release: expected {expected}, got {view}")


def pull_target(root: Path, target: str) -> None:
    """Fast-forward the local ``target``, in the checkout that has it if there is one."""
    for block in _git(root, "worktree", "list", "--porcelain").split("\n\n"):
        if f"branch refs/heads/{target}" in block.splitlines():
            checkout = Path(block.splitlines()[0].removeprefix("worktree "))
            _git(checkout, "pull", "--quiet", "--ff-only", "origin", target)
            return
    _git(root, "fetch", "--quiet", "origin", f"{target}:{target}")


def _publish(root: Path, slug: str, release: Release, commit: str, *, prerelease: bool, draft: bool) -> str:
    code, out, err = run_command(["gh", "release", "view", release.tag, "--repo", slug, "--json", "url"], cwd=root)
    if code == 0:
        return str(json.loads(out)["url"])
    if "release not found" not in err:
        raise ShipError(f"cannot tell whether release {release.tag} exists: {err or code}")
    result = create_release(
        slug, release.tag, str(release.notes), prerelease=prerelease, draft=draft, target=commit, title=release.title
    )
    if result.status != "success" or not result.url:
        raise ShipError(f"release {release.tag}: {result.error}")
    return result.url


def ship(
    root: Path,
    releases: list[Release],
    result: dict[str, object],
    *,
    target: str,
    exclude: tuple[str, ...] = (),
    include: tuple[str, ...] = (),
    pr: int | None = None,
    prerelease: bool = False,
    draft: bool = False,
) -> None:
    """Do every step and record in ``result`` what was done."""
    if (releases[0].name is not None) != (find_release_map(root) is not None):
        raise ShipError("a repository with release-map.toml needs NAME@VERSION tags, any other one a plain version tag")
    slug = _repo_slug(root)
    if pr is None:
        check_checkout(root, target, include)
        try:
            paths = bump_files(root, releases, exclude)
        except ShipError:
            undo_bump(root, include)
            raise
        result["updated"] = paths
        if paths or include:
            pr = open_bump_pr(root, releases, target, paths, include)
    else:
        check_bump_pr(root, pr, releases, target)
    if pr is not None:
        result["pr"] = pr
        result["pr_url"] = f"https://github.com/{slug}/pull/{pr}"
        commit = wait_and_merge(root, pr)
        pull_target(root, target)
    else:
        commit = _git(root, "rev-parse", f"origin/{target}").strip()
    published: list[dict[str, str]] = []
    result["releases"] = published
    for release in releases:
        url = _publish(root, slug, release, commit, prerelease=prerelease, draft=draft)
        published.append({"tag": release.tag, "url": url})


def run(
    release: tuple[str, ...],
    *,
    target: str,
    exclude: tuple[str, ...],
    include: tuple[str, ...],
    pr: int | None,
    prerelease: bool,
    draft: bool,
) -> None:
    """CLI entry for ``myk-pi-tools release ship``: print what was done as JSON."""
    result: dict[str, object] = {}
    try:
        root = _get_repo_root()
        if root is None:
            raise ShipError("not inside a git repository")
        releases = parse_releases(release)
        ship(
            root,
            releases,
            result,
            target=target,
            exclude=exclude,
            include=include,
            pr=pr,
            prerelease=prerelease,
            draft=draft,
        )
    except (ShipError, RuntimeError) as exc:
        log.error("release ship stopped: %s", exc)
        resume = "after it is solved, run the same command again"
        if "pr" in result:
            resume += f" with --pr {result['pr']}"
        print(json.dumps({"status": "failed", "error": str(exc), "resume": resume, **result}, ensure_ascii=False))
        sys.exit(1)
    print(json.dumps({"status": "released", **result}, ensure_ascii=False))
