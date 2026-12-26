"""``myk-pi-tools conflicts``: what an agent needs to know about a conflict, and the part that needs no judgment."""

from __future__ import annotations

import os
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

import click

from myk_pi_tools.conflicts.blocks import (
    MARKER_SIZE,
    Merge3,
    find_blocks,
    join_additions,
    leftover_markers,
    match_blocks,
    split_merge,
)
from myk_pi_tools.logger import create_logger

logger = create_logger(__name__)

MAX_PART_LINES = 80
# The head that names the other side, the command that goes on, and who "ours" is.
OPERATIONS = {
    "MERGE_HEAD": ("merge", "your branch"),
    "REBASE_HEAD": ("rebase", "the branch you rebase onto (ours and theirs are swapped)"),
    "CHERRY_PICK_HEAD": ("cherry-pick", "your branch"),
    "REVERT_HEAD": ("revert", "your branch"),
}
LOCK_FILES = {
    "uv.lock": "uv lock",
    "package-lock.json": "npm install --package-lock-only",
    "yarn.lock": "yarn install",
    "pnpm-lock.yaml": "pnpm install --lockfile-only",
    "poetry.lock": "poetry lock",
    "Cargo.lock": "cargo generate-lockfile",
    "go.sum": "go mod tidy",
}


def git(*args: str) -> bytes | None:
    """The output of a git command, or None when it fails."""
    result = subprocess.run(["git", *args], capture_output=True, check=False, timeout=60)
    logger.debug("git %s: exit %s", args[0], result.returncode)
    return result.stdout if result.returncode == 0 else None


def git_text(*args: str) -> str:
    """The output of a git command as text, empty when it fails."""
    return (git(*args) or b"").decode(errors="replace")


@dataclass
class ConflictFile:
    """An unmerged path with the blob of each stage: 1 is the base, 2 is ours, 3 is theirs."""

    path: str
    stages: dict[int, str] = field(default_factory=dict)
    is_text: bool = True

    @property
    def problem(self) -> str | None:
        """Why the file has no text conflict to solve, or None."""
        if not self.is_text:
            return "symlink or submodule: decide by hand which target is right"
        name = Path(self.path).name
        if name in LOCK_FILES:
            return f"lock file: resolve the manifest first, then run `{LOCK_FILES[name]}`; never merge it by hand"
        if 2 not in self.stages and 3 not in self.stages:
            return "deleted or renamed on both sides"
        if 3 not in self.stages:
            return "changed by us, deleted by them: find out why it was deleted"
        if 2 not in self.stages:
            return "deleted by us, changed by them: find out why it was deleted"
        return None


def parse_unmerged(output: str) -> list[ConflictFile]:
    """The files of ``git ls-files --unmerged -z``."""
    files: dict[str, ConflictFile] = {}
    for record in output.split("\0"):
        if "\t" in record:
            info, path = record.split("\t", 1)
            mode, blob, stage = info.split()
            file = files.setdefault(path, ConflictFile(path))
            file.stages[int(stage)] = blob
            file.is_text = file.is_text and mode.startswith("100")
    return list(files.values())


def fresh_conflicts(file: ConflictFile) -> list[Merge3]:
    """Merge the three stages again, this time with the base of each conflict."""
    contents = [git("cat-file", "blob", file.stages[n]) if n in file.stages else b"" for n in (2, 1, 3)]
    if any(content is None or b"\0" in content for content in contents):
        return []
    with tempfile.TemporaryDirectory(prefix="conflicts-") as folder:
        paths = [Path(folder) / name for name in ("ours", "base", "theirs")]
        for path, content in zip(paths, contents, strict=True):
            path.write_bytes(content or b"")
        result = subprocess.run(
            ["git", "merge-file", "-p", "--diff3", f"--marker-size={MARKER_SIZE}", *map(str, paths)],
            capture_output=True,
            check=False,
            timeout=60,
        )
    # The exit code is the number of conflicts, or 255 on an error.
    return [] if result.returncode >= 128 else split_merge(result.stdout.decode(errors="surrogateescape"))


def selected_files(paths: tuple[str, ...]) -> list[ConflictFile]:
    """The unmerged files, all or the given ones, named from the current folder."""
    root = git_text("rev-parse", "--show-toplevel").strip()
    if not root:
        raise click.ClickException("not a Git repository")
    here = Path.cwd()
    wanted = {(here / path).resolve() for path in paths}
    files = parse_unmerged(git_text("-C", root, "ls-files", "--unmerged", "-z"))
    chosen = [file for file in files if not wanted or (Path(root) / file.path).resolve() in wanted]
    if wanted and len(chosen) != len(wanted):
        known = ", ".join(file.path for file in files) or "none"
        raise click.ClickException(f"not every given file has a conflict. Files with one: {known}")
    for file in chosen:
        file.path = os.path.relpath(Path(root) / file.path)
    return chosen


def is_plain_file(path: str) -> bool:
    """A file of its own. A link could lead out of the repository."""
    return Path(path).is_file() and not Path(path).is_symlink()


def read_text(path: str) -> str:
    """A file with its line ends and any bytes kept."""
    return Path(path).read_bytes().decode(errors="surrogateescape")


def write_text(path: str, text: str) -> None:
    """Replace the content of a file that exists, never through a link."""
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)), "wb") as file:
        file.write(text.encode(errors="surrogateescape"))


def marker_size(path: str) -> int:
    """How long Git makes the conflict markers of a file, 7 unless an attribute says otherwise."""
    value = git_text("check-attr", "-z", "conflict-marker-size", "--", path).split("\0")
    return int(value[2]) if len(value) > 2 and value[2].isdigit() and int(value[2]) > 0 else 7


def leftovers(file: ConflictFile) -> list[str]:
    """``path:line`` of each conflict marker that was not in one of the versions before."""
    if not is_plain_file(file.path):
        return []
    known: set[str] = set()
    for blob in file.stages.values():
        known.update((git("cat-file", "blob", blob) or b"").decode(errors="surrogateescape").splitlines(keepends=True))
    lines = read_text(file.path).splitlines(keepends=True)
    return [f"{file.path}:{index + 1}" for index in leftover_markers(lines, known, marker_size(file.path))]


def operation() -> tuple[str, str, str] | None:
    """The name of the operation in progress, its other head, and who "ours" is."""
    for head, (name, ours) in OPERATIONS.items():
        if git("rev-parse", "--verify", "--quiet", head) is not None:
            return name, head, ours
    return None


def _shorten(lines: tuple[str, ...] | list[str]) -> str:
    text = "".join(lines[:MAX_PART_LINES])
    if len(lines) > MAX_PART_LINES:
        text += f"[{len(lines) - MAX_PART_LINES} more lines in the file]\n"
    return text if text.endswith("\n") or not text else f"{text}\n"


def render_file(text: str, conflicts: list[Merge3], size: int = 7) -> str:
    """The conflicts of one file, each with its lines in the file and the base that Git leaves out."""
    lines = text.splitlines(keepends=True)
    blocks = find_blocks(lines, size)
    if not blocks:
        return "No conflict markers left.\n"
    parts = []
    for block, found in zip(blocks, match_blocks(lines, blocks, conflicts, size), strict=True):
        note = " — both sides only added lines, `union` can join them" if found and found[0].joinable else ""
        parts.append(f"### Lines {block.start + 1}-{block.end}{note}\n")
        parts.append(_shorten(lines[block.start : block.end]))
        if found is None:
            parts.append(
                "Base: not certain, because this block is no longer as Git wrote it. See `git show :1:./<file>`.\n"
            )
        elif found[0].base:
            parts.append(f"Base:\n{_shorten(found[0].base)}")
    return "".join(parts)


@click.group()
def conflicts() -> None:
    """Show merge conflicts, join plain additions, and check the result."""


@conflicts.command("show")
@click.argument("paths", nargs=-1)
def show(paths: tuple[str, ...]) -> None:
    """Show the operation, the commits of both sides and every conflict with its base."""
    files = selected_files(paths)
    current = operation()
    if current:
        name, head, ours = current
        click.echo(f"Operation: {name}. Ours is HEAD: {ours}. Theirs is {head}.")
    click.echo(f"Files with conflicts: {len(files)}")
    for file in files:
        click.echo(f"\n## {file.path}")
        if current:
            for side, span in (("Ours", f"{current[1]}..HEAD"), ("Theirs", f"HEAD..{current[1]}")):
                log = git_text("log", "--format=%h %s", "--no-merges", "-n", "5", span, "--", file.path).strip()
                click.echo(f"{side}: " + (log.replace("\n", "\n  ") or "no commit"))
        if file.problem:
            click.echo(file.problem[0].upper() + file.problem[1:] + ".")
        elif not is_plain_file(file.path):
            click.echo("No such file in the working tree, or a link.")
        else:
            shown = render_file(read_text(file.path), fresh_conflicts(file), marker_size(file.path))
            click.echo(shown.encode(errors="replace").decode(), nl=False)


@conflicts.command("union")
@click.argument("paths", nargs=-1, required=True)
def union(paths: tuple[str, ...]) -> None:
    """Keep both sides, ours first, where both only added lines. Everything else stays as it is."""
    for file in selected_files(paths):
        if file.problem or not is_plain_file(file.path):
            click.echo(f"{file.path}: skipped ({file.problem or 'no such file, or a link'})")
            continue
        size = marker_size(file.path)
        text, joined = join_additions(read_text(file.path), fresh_conflicts(file), size)
        if joined:
            write_text(file.path, text)
        left = len(find_blocks(text.splitlines(keepends=True), size))
        click.echo(f"{file.path}: {joined} joined, {left} left to resolve")


@conflicts.command("check")
@click.option("--stage", is_flag=True, help="Run `git add` for the resolved files.")
def check(stage: bool) -> None:
    """Fail while a file has conflict markers, else name (or stage) the resolved files."""
    files = selected_files(())
    marked = [place for file in files for place in leftovers(file)]
    if marked:
        raise click.ClickException("conflict markers left:\n" + "\n".join(marked))
    if stage and files and git("add", "--all", "--", *(file.path for file in files)) is None:
        raise click.ClickException("`git add` failed")
    click.echo(
        f"No markers left. {'Staged' if stage else 'Not staged yet'}: "
        + (", ".join(f.path for f in files) or "nothing")
    )
    for file in files:
        if file.problem:
            click.echo(f"Taken as it is in the working tree, make sure that is meant: {file.path} ({file.problem})")
    current = operation()
    if current:
        click.echo(f"The caller goes on with: git {current[0]} --continue")
