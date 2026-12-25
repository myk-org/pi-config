"""Release notes draft: what ``/release`` needs before it writes a changelog.

Everything here follows fixed rules, so code does it and the LLM only rewrites
the entry texts: commits are grouped by pull request, each group gets the
section of its most important commit, the version bump follows from the groups,
and the compare link starts at a ref that exists.

With a release-map.toml every changed package gets its own notes, from its own
last publish. Without one, the repository gets one set since its last tag.
Read-only.
"""

from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

from myk_pi_tools.logger import create_logger
from myk_pi_tools.release._common import load_and_validate_map, run_git
from myk_pi_tools.release.info import (
    Commit,
    _detect_version_branch,
    _get_last_tag,
    _get_repo_and_default_branch,
    _get_repo_root,
    _is_changelog_noise,
)
from myk_pi_tools.release.plan import PackagePlan, ReleasePlanner
from myk_pi_tools.release.release_map import _path_under_any, find_release_map

log = create_logger("myk_pi_tools.release.notes")

MAX_BODY_CHARS = 700

BREAKING = "⚠️ Breaking Changes"
FEATURES = "✨ Features"
FIXES = "🐛 Bug Fixes"
DOCS = "📚 Documentation"
MAINTENANCE = "🔧 Maintenance"
SECTIONS = (BREAKING, FEATURES, FIXES, DOCS, MAINTENANCE)
_SECTION_OF_TYPE = {"feat": FEATURES, "fix": FIXES, "docs": DOCS}
# The commit that speaks for a pull request: feat > fix > refactor > docs > the rest.
_TYPE_PRIORITY = {"feat": 0, "fix": 1, "perf": 2, "refactor": 2, "docs": 3}
_OTHER_PRIORITY = 4

_CONVENTIONAL_RE = re.compile(r"^(?P<type>[A-Za-z]+)(?:\([^)]*\))?(?P<breaking>!)?:\s*(?P<text>.+)$")
_BREAKING_FOOTER_RE = re.compile(r"^BREAKING[ -]CHANGE:", re.MULTILINE)
_PR_REF_RE = re.compile(r"\(#(\d+)\)")
_MERGE_PR_RE = re.compile(r"^Merge pull request #(\d+)")
_TRAILER_RE = re.compile(
    r"^(?:[A-Z][A-Za-z-]*-[Bb]y: .*|(?:Refs|Closes|Fixes|Resolves):? (?:#|https?:).*|-{3,})$", re.MULTILINE
)
_REVERT_RE = re.compile(r"This reverts commit ([0-9a-f]{7,40})|^Reverts (?:[\w.-]+/[\w.-]+)?#(\d+)", re.MULTILINE)
_GITHUB_REMOTE_RE = re.compile(r"github\.com(?::\d+)?[:/]([\w.-]+/[\w.-]+?)(?:\.git)?/?$")
_FIXUP_RE = re.compile(r"\breview\b|\bfix-?ups?\b", re.IGNORECASE)
_VERSION_RE = re.compile(r"^(?P<prefix>.*?)(?P<core>\d+\.\d+\.\d+)(?P<pre>-[0-9A-Za-z.-]+)?$")


@dataclass
class LogCommit:
    """One commit of the release window."""

    sha: str
    subject: str
    body: str = ""
    parents: list[str] = field(default_factory=list)
    files: list[str] = field(default_factory=list)
    pr: int | None = None


@dataclass
class Entry:
    """One changelog entry: a pull request, or a commit without one."""

    section: str
    pr: int | None
    text: str
    body: str
    commits: list[str]

    @property
    def reference(self) -> str:
        return f"#{self.pr}" if self.pr else self.commits[0][:8]


def parse_log(output: str) -> list[LogCommit]:
    """Parse the ``git log`` output that :func:`read_commits` asks for."""
    commits: list[LogCommit] = []
    for record in output.split("\x00"):
        parts = record.strip("\n").split("\x1f")
        if len(parts) != 5:
            continue
        sha, parents, subject, body, files = parts
        commits.append(
            LogCommit(
                sha=sha.strip(),
                parents=parents.split(),
                subject=subject.strip(),
                body=body.strip(),
                files=[f for f in files.split("\n") if f],
            )
        )
    return commits


def read_commits(repo_root: Path, base: str | None) -> list[LogCommit]:
    """Every commit after ``base`` (or all of them), newest first, with its files and pull request."""
    window = f"{base}..HEAD" if base else "HEAD"
    # The record starts with NUL, because git prints the file names after the format string.
    output = run_git(
        repo_root,
        ["-c", "core.quotePath=off", "log", "--name-only", "--format=%x00%H%x1f%P%x1f%s%x1f%b%x1f", window],
    )
    commits = parse_log(output)
    # A merge commit names the pull request of all commits it brought in. Oldest first: a pull
    # request merged into another one keeps its own commits.
    by_sha = {c.sha: c for c in commits}
    for merge in reversed(commits):
        match = _MERGE_PR_RE.match(merge.subject)
        if not match or len(merge.parents) < 2:
            continue
        for sha in run_git(repo_root, ["rev-list", f"{merge.parents[0]}..{merge.parents[1]}"]).split():
            if sha in by_sha and by_sha[sha].pr is None:
                by_sha[sha].pr = int(match.group(1))
    return commits


def _pull_request(commit: LogCommit) -> int | None:
    """The pull request of a commit. A squash merge adds its number last, after any issue number."""
    if commit.pr is not None:
        return commit.pr
    in_subject = _PR_REF_RE.findall(commit.subject)
    if in_subject:
        return int(in_subject[-1])
    in_body = _PR_REF_RE.findall(commit.body)
    return int(in_body[0]) if in_body else None


def _commit_type(commit: LogCommit) -> str:
    match = _CONVENTIONAL_RE.match(commit.subject)
    return match.group("type").lower() if match else ""


def _is_breaking(commit: LogCommit) -> bool:
    match = _CONVENTIONAL_RE.match(commit.subject)
    return bool(match and match.group("breaking")) or bool(_BREAKING_FOOTER_RE.search(commit.body))


def _entry(pr: int | None, commits: list[LogCommit]) -> Entry:
    # A follow-up commit ("address review") never speaks for the pull request; then the most
    # important type wins, then the longest subject.
    lead = min(
        commits,
        key=lambda c: (
            bool(_FIXUP_RE.search(c.subject)),
            _TYPE_PRIORITY.get(_commit_type(c), _OTHER_PRIORITY),
            -len(c.subject),
        ),
    )
    main_type = min((_commit_type(c) for c in commits), key=lambda t: _TYPE_PRIORITY.get(t, _OTHER_PRIORITY))
    breaking = any(_is_breaking(c) for c in commits)
    section = BREAKING if breaking else _SECTION_OF_TYPE.get(main_type, MAINTENANCE)
    match = _CONVENTIONAL_RE.match(lead.subject)
    text = _PR_REF_RE.sub("", match.group("text") if match else lead.subject).strip()
    # The explanation can be on any commit of the pull request; the lead commit comes first.
    bodies = [_TRAILER_RE.sub("", c.body).strip() for c in [lead, *(c for c in commits if c is not lead)]]
    body = re.sub(r"\n{3,}", "\n\n", "\n\n".join(dict.fromkeys(b for b in bodies if b)))
    if len(body) > MAX_BODY_CHARS:
        body = body[:MAX_BODY_CHARS].rstrip() + "…"
    return Entry(section=section, pr=pr, text=text[:1].upper() + text[1:], body=body, commits=[c.sha for c in commits])


def _without_reverted(commits: list[LogCommit]) -> list[LogCommit]:
    """Drop every commit that a later one reverted, together with its revert. ``commits`` is newest first."""
    dropped: set[str] = set()
    for commit in commits:
        # A revert that was itself reverted changes nothing.
        if commit.sha in dropped:
            continue
        for sha, pr in _REVERT_RE.findall(commit.body):
            targets = {
                c.sha
                for c in commits
                if c is not commit and ((sha and c.sha.startswith(sha)) or (pr and _pull_request(c) == int(pr)))
            }
            if targets:
                dropped |= targets | {commit.sha}
    return [c for c in commits if c.sha not in dropped]


def build_entries(commits: list[LogCommit]) -> list[Entry]:
    """One entry per pull request (or per commit without one), in changelog order."""
    groups: dict[int | str, list[LogCommit]] = {}
    for commit in _without_reverted(commits):
        noise = Commit(hash=commit.sha, short_hash="", subject=commit.subject, body="", author="", date="")
        if _is_changelog_noise(noise):
            continue
        pr = _pull_request(commit)
        groups.setdefault(pr if pr is not None else commit.sha, []).append(commit)
    entries = [_entry(key if isinstance(key, int) else None, group) for key, group in groups.items()]
    return sorted(entries, key=lambda e: SECTIONS.index(e.section))


def bump_level(entries: list[Entry]) -> str:
    sections = {e.section for e in entries}
    if BREAKING in sections:
        return "major"
    return "minor" if FEATURES in sections else "patch"


def next_versions(current: str) -> dict[str, str]:
    """The next version for each level, or nothing when ``current`` is not X.Y.Z[-pre]."""
    match = _VERSION_RE.match(current)
    if not match:
        return {}
    major, minor, patch = (int(p) for p in match.group("core").split("."))
    # The release after 2.0.0-rc.1 is 2.0.0: the prerelease already counted this bump.
    pre = match.group("pre") is not None
    return {
        "major": f"{major if pre and minor == patch == 0 else major + 1}.0.0",
        "minor": f"{major}.{minor if pre and patch == 0 else minor + 1}.0",
        "patch": f"{major}.{minor}.{patch if pre else patch + 1}",
    }


def render(entries: list[Entry], compare_url: str | None) -> str:
    """The notes as Markdown, with commit texts that still need rewriting for users."""
    lines: list[str] = []
    for section in SECTIONS:
        chosen = [e for e in entries if e.section == section]
        if chosen:
            lines += [f"### {section}", "", *(f"- **{e.text}** ({e.reference})" for e in chosen), ""]
    if compare_url:
        lines.append(f"**Full Changelog**: {compare_url}")
    return "\n".join(lines).strip()


def _notes(
    *,
    name: str | None,
    current: str | None,
    base_ref: str | None,
    tag_prefix: str,
    entries: list[Entry],
    explicit: str | None,
    slug: str | None,
) -> dict[str, object]:
    versions = next_versions(current) if current else {}
    level = bump_level(entries)
    version = explicit or versions.get(level)
    tag = f"{tag_prefix}{version}" if version else None
    compare = f"https://github.com/{slug}/compare/{base_ref}...{tag}" if slug and base_ref and tag else None
    return {
        "name": name,
        "current": current,
        "bump": level,
        "version": version,
        "versions": versions,
        "tag": tag,
        "compare_url": compare,
        "draft": render(entries, compare),
        "details": {e.reference: e.body for e in entries if e.body},
    }


def _package_notes(
    planner: ReleasePlanner,
    plan: PackagePlan,
    tags: set[str],
    explicit: str | None,
    slug: str | None,
) -> dict[str, object]:
    package = next(p for p in planner.release_map.packages if p.name == plan.name)
    excludes = planner.release_map.global_excludes
    published = plan.published_version or ""
    commits = [
        c
        for c in read_commits(planner.repo_root, plan.anchor)
        if any(package.affects(f) and not _path_under_any(f, excludes) for f in c.files)
    ]
    base = plan.anchor
    own = {c.sha for c in commits}
    # The tag of the last publish, in either naming scheme, unless it already contains a change listed here.
    for tag in (f"{plan.name}@{published}", f"v{published}"):
        if tag in tags and own.isdisjoint(run_git(planner.repo_root, ["rev-list", f"{plan.anchor}..{tag}"]).split()):
            base = tag
            break
    notes = _notes(
        name=plan.name,
        current=published,
        base_ref=base,
        tag_prefix=f"{plan.name}@",
        entries=build_entries(commits),
        explicit=explicit,
        slug=slug,
    )
    return {**notes, "registry": plan.registry}


def scoped_notes(planner: ReleasePlanner, explicit: str | None, slug: str | None) -> dict[str, object]:
    plans = planner.plan()
    tags = set(run_git(planner.repo_root, ["tag", "--list"]).split())
    return {
        "mode": "scoped",
        "packages": [_package_notes(planner, p, tags, explicit, slug) for p in plans if p.affected and not p.error],
        "skipped": [
            {"name": p.name, "published": p.published_version} for p in plans if not p.affected and not p.error
        ],
        "errored": [{"name": p.name, "error": p.error} for p in plans if p.error],
        "unmapped_changes": planner.unmapped_changes(),
    }


def _last_release_tag(repo_root: Path, tag_match: str | None) -> str | None:
    """The nearest version tag; a tag such as ``experiment-1.0.0`` only counts when there is no other."""
    if tag_match is None:
        try:
            patterns = ["--match", "v[0-9]*.[0-9]*.[0-9]*", "--match", "[0-9]*.[0-9]*.[0-9]*"]
            return run_git(repo_root, ["describe", "--tags", "--abbrev=0", *patterns]).strip()
        except RuntimeError:
            log.debug("no plain version tag, looking for any tag")
    return _get_last_tag(tag_match)


def lockstep_notes(repo_root: Path, tag_match: str | None, explicit: str | None, slug: str | None) -> dict[str, object]:
    last_tag = _last_release_tag(repo_root, tag_match)
    entries = build_entries(read_commits(repo_root, last_tag))
    if not entries:
        return {"mode": "lockstep", "packages": []}
    match = _VERSION_RE.match(last_tag or "")
    notes = _notes(
        name=None,
        current=last_tag[len(match.group("prefix")) :] if last_tag and match else last_tag,
        base_ref=last_tag,
        tag_prefix=match.group("prefix") if match else "v",
        entries=entries,
        explicit=explicit,
        slug=slug,
    )
    return {"mode": "lockstep", "packages": [notes]}


def _repo_slug(repo_root: Path) -> str:
    """``owner/repo`` for the compare links; without it the notes would silently miss them."""
    slug, _ = _get_repo_and_default_branch(None)
    if slug:
        return slug
    match = _GITHUB_REMOTE_RE.search(run_git(repo_root, ["remote", "get-url", "origin"]).strip())
    if not match:
        raise RuntimeError("cannot tell the GitHub repository; check `gh auth status` and the origin remote")
    return match.group(1)


def run(*, version: str | None = None, tag_match: str | None = None) -> None:
    """CLI entry for ``myk-pi-tools release notes``: print the notes as JSON."""
    explicit = version.removeprefix("v") if version else None
    if explicit is not None and not re.match(r"^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$", explicit):
        print(f"error: not a version: {version}", file=sys.stderr)
        raise SystemExit(1)
    repo_root = _get_repo_root()
    if repo_root is None:
        print("error: not inside a git repository", file=sys.stderr)
        raise SystemExit(1)
    try:
        slug = _repo_slug(repo_root)
        if find_release_map(repo_root) is not None:
            planner = ReleasePlanner(repo_root, load_and_validate_map(repo_root))
            result = scoped_notes(planner, explicit, slug)
        else:
            if tag_match is None:
                _, tag_match = _detect_version_branch(run_git(repo_root, ["branch", "--show-current"]))
            result = lockstep_notes(repo_root, tag_match, explicit, slug)
    except RuntimeError as exc:
        log.error("release notes failed: %s", exc)
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
