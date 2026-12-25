"""Release-related CLI commands."""

from pathlib import Path
from typing import Literal

import click

from myk_pi_tools.logger import create_logger

log = create_logger("myk_pi_tools.release.commands")


@click.group()
def release() -> None:
    """GitHub release commands."""
    pass


@release.command("info")
@click.option("--repo", help="Repository in owner/repo format")
@click.option("--target", help="Target branch for release (overrides default branch check)")
@click.option("--tag-match", help="Glob pattern to filter tags (e.g., 'v2.10.*')")
@click.option("--no-commits", is_flag=True, help="Leave the commit list out ('release notes' has the entries)")
def release_info(repo: str | None, target: str | None, tag_match: str | None, *, no_commits: bool) -> None:
    """Fetch release validation info and commits since last tag."""
    from myk_pi_tools.release.info import run as info_run

    info_run(repo, target=target, tag_match=tag_match, with_commits=not no_commits)


@release.command("read-hook")
@click.argument("hook_name", type=click.Choice(["pre", "post"]))
@click.option("--metadata-only", is_flag=True, help="Return hook status, path, size, and SHA-256 without file content")
@click.option(
    "--expected-sha256",
    default=None,
    help="Require the hook file SHA-256 to match this approved digest before returning content",
)
def release_read_hook(
    hook_name: Literal["pre", "post"],
    *,
    metadata_only: bool,
    expected_sha256: str | None,
) -> None:
    """Re-validate and read a repo-local release hook (pre or post) from the git root."""
    log.debug(
        "release read-hook invoked: hook_name=%s metadata_only=%s expected_sha256=%s",
        hook_name,
        metadata_only,
        expected_sha256,
    )
    from myk_pi_tools.release.info import run_read_hook

    run_read_hook(hook_name, metadata_only=metadata_only, expected_sha256=expected_sha256)


@release.command("create")
@click.argument("owner_repo")
@click.argument("tag")
@click.argument("changelog_file")
@click.option("--prerelease", is_flag=True, help="Mark as pre-release")
@click.option("--draft", is_flag=True, help="Create as draft")
@click.option("--target", help="Target branch for the release")
@click.option("--title", help="Release title (defaults to tag name)")
def release_create(
    owner_repo: str,
    tag: str,
    changelog_file: str,
    *,
    prerelease: bool,
    draft: bool,
    target: str | None,
    title: str | None,
) -> None:
    """Create a GitHub release."""
    from myk_pi_tools.release.create import run as create_run

    create_run(
        owner_repo=owner_repo,
        tag=tag,
        changelog_file=changelog_file,
        prerelease=prerelease,
        draft=draft,
        target=target,
        title=title,
    )


@release.command("detect-versions")
def release_detect_versions() -> None:
    """Detect version files in the current repository."""
    from myk_pi_tools.release.detect_versions import run as detect_run

    detect_run()


@release.command("plan")
@click.option(
    "--repo",
    "repo_root",
    type=click.Path(exists=True, file_okay=False),
    default=".",
    help="Repository root (default: current directory)",
)
@click.option(
    "--force-package",
    "force_packages",
    multiple=True,
    help="Include a package even if detection marks it unchanged (repeatable)",
)
@click.option("--json", "as_json", is_flag=True, help="Emit the plan as JSON (for /release and other tooling)")
def release_plan(repo_root: str, force_packages: tuple[str, ...], as_json: bool) -> None:
    """Scoped-release plan: which packages changed since their last publish.

    Read-only. Uses release-map.toml at the repo root; a repo without a
    map stays in lockstep mode (issue #965).
    """
    log.debug(
        "release plan invoked: repo_root=%s force=%s json=%s",
        repo_root,
        list(force_packages),
        as_json,
    )
    try:
        from myk_pi_tools.release.plan import run as plan_run

        plan_run(Path(repo_root), force_packages=force_packages, as_json=as_json)
    except SystemExit:
        raise
    except Exception:
        log.exception("release plan failed for %s", repo_root)
        raise


@release.command("notes")
@click.option("--version", default=None, help="Use this version instead of the one the commits ask for")
@click.option("--tag-match", help="Glob pattern to filter tags (e.g., 'v2.10.*'); ignored with a release-map.toml")
def release_notes(version: str | None, tag_match: str | None) -> None:
    """Draft the release notes as JSON: next version, entries per pull request, and compare link.

    Read-only. One set of notes per changed package with a release-map.toml,
    else one for the repository.
    """
    log.debug("release notes invoked: version=%s tag_match=%s", version, tag_match)
    from myk_pi_tools.release.notes import run as notes_run

    notes_run(version=version, tag_match=tag_match)


@release.command("ship")
@click.option(
    "--release",
    "releases",
    multiple=True,
    required=True,
    metavar="TAG=NOTES_FILE",
    help="A release and the file with its notes; repeat it per package (NAME@VERSION=FILE)",
)
@click.option("--target", default="main", show_default=True, help="Branch to release from")
@click.option("--exclude", multiple=True, help="Version file to leave alone (lockstep, repeatable)")
@click.option(
    "--include", multiple=True, help="File you already changed that belongs to the bump, such as CHANGELOG.md"
)
@click.option("--pr", type=int, help="Continue with this bump pull request")
@click.option("--prerelease", is_flag=True, help="Mark as pre-release")
@click.option("--draft", is_flag=True, help="Create as draft")
def release_ship(
    releases: tuple[str, ...],
    target: str,
    exclude: tuple[str, ...],
    include: tuple[str, ...],
    pr: int | None,
    *,
    prerelease: bool,
    draft: bool,
) -> None:
    """Bump, open the pull request, wait for its checks, merge, and create the releases.

    Run it only after the user approved the versions and notes. It can take as long
    as the checks of the pull request. Prints JSON; a failure says how to continue.
    """
    log.info("release ship invoked: releases=%s target=%s pr=%s", releases, target, pr)
    from myk_pi_tools.release.ship import run as ship_run

    ship_run(releases, target=target, exclude=exclude, include=include, pr=pr, prerelease=prerelease, draft=draft)


@release.command("bump-version")
@click.argument("version")
@click.option("--files", multiple=True, help="Specific files to update (can be repeated)")
def release_bump_version(version: str, files: tuple[str, ...]) -> None:
    """Update version strings in detected version files."""
    from myk_pi_tools.release.bump_version import run as bump_run

    bump_run(version, list(files) if files else None)


@release.command("bump-scoped")
@click.option(
    "--repo",
    "repo_root",
    type=click.Path(exists=True, file_okay=False),
    default=".",
    help="Repository root (default: current directory)",
)
@click.option(
    "--force-package",
    "force_packages",
    multiple=True,
    help="Include a package even if detection marks it unchanged (repeatable)",
)
@click.option(
    "--version",
    "version_override",
    default=None,
    help="Override every affected package's proposed version with this one",
)
@click.option(
    "--set",
    "set_values",
    multiple=True,
    metavar="NAME=VERSION",
    help="Explicit per-package version decided in the /release flow (repeatable)",
)
@click.option("--json", "as_json", is_flag=True, help="Emit the bump result as JSON (for /release and other tooling)")
def release_bump_scoped(
    repo_root: str,
    force_packages: tuple[str, ...],
    version_override: str | None,
    set_values: tuple[str, ...],
    as_json: bool,
) -> None:
    """Bump ONLY the affected packages' version files (scoped releases).

    Consumes the release plan (issue #965): each affected package
    is bumped to its own proposed version; tags are per-package
    (name@version) and each package versions from its own registry
    history. Requires a release-map.toml — repos without one
    keep using bump-version (lockstep).
    """
    log.debug(
        "release bump-scoped invoked: repo_root=%s force=%s override=%s set=%s json=%s",
        repo_root,
        list(force_packages),
        version_override,
        list(set_values),
        as_json,
    )
    try:
        from myk_pi_tools.release.bump_scoped import _parse_set_values
        from myk_pi_tools.release.bump_scoped import run as bump_scoped_run

        bump_scoped_run(
            Path(repo_root),
            force_packages=force_packages,
            version_override=version_override,
            set_versions=_parse_set_values(set_values),
            as_json=as_json,
        )
    except SystemExit:
        raise
    except Exception:
        log.exception("release bump-scoped failed for %s", repo_root)
        raise
