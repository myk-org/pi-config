"""Conflict blocks as text: finding them, and joining those where both sides only added lines."""

from __future__ import annotations

import re
from dataclasses import dataclass

# Longer than any line of marker characters in real text, so a fresh merge can be split without doubt.
MARKER_SIZE = 47
_WORD = re.compile(r"\w{3,}")


@dataclass(frozen=True)
class Merge3:
    """One conflict of a fresh three-way merge, with whole lines including their line ends."""

    ours: tuple[str, ...]
    base: tuple[str, ...]
    theirs: tuple[str, ...]

    @property
    def common(self) -> tuple[int, int]:
        """How many equal lines both sides start and end with. Git keeps those outside of its markers."""
        shortest = min(len(self.ours), len(self.theirs))
        start = 0
        while start < shortest and self.ours[start] == self.theirs[start]:
            start += 1
        end = 0
        while end < shortest - start and self.ours[-1 - end] == self.theirs[-1 - end]:
            end += 1
        return start, end

    @property
    def joinable(self) -> bool:
        """Both sides only added lines, and no line that says something is in both."""
        said = {line.strip() for line in self.ours if _WORD.search(line)}
        return not self.base and not any(line.strip() in said for line in self.theirs)


@dataclass(frozen=True)
class Block:
    """A conflict that is marked in a file: line indexes from the first marker to behind the last one."""

    start: int
    end: int


def split_merge(text: str) -> list[Merge3]:
    """The conflicts in the output of ``git merge-file --diff3 --marker-size=MARKER_SIZE``."""
    conflicts: list[Merge3] = []
    parts: list[list[str]] | None = None
    for line in text.splitlines(keepends=True):
        mark = line[0] if line[:1] in "<|=>" and line[:MARKER_SIZE] == line[:1] * MARKER_SIZE else ""
        if mark == "<":
            parts = [[]]
        elif mark in {"|", "="} and parts is not None:
            parts.append([])
        elif mark == ">" and parts is not None:
            ours, base, theirs = (tuple(part) for part in parts)
            conflicts.append(Merge3(ours, base, theirs))
            parts = None
        elif parts is not None:
            parts[-1].append(line)
    return conflicts


def find_blocks(lines: list[str]) -> list[Block]:
    """The marked conflicts of a file in the working tree."""
    blocks: list[Block] = []
    start: int | None = None
    for index, line in enumerate(lines):
        if re.match(r"<{7}( |$)", line):
            start = index
        elif start is not None and re.match(r">{7}( |$)", line):
            blocks.append(Block(start, index + 1))
            start = None
    return blocks


def _bodies(conflict: Merge3, start: int, end: int) -> list[tuple[str, ...]]:
    ours = conflict.ours[start : len(conflict.ours) - end]
    theirs = conflict.theirs[start : len(conflict.theirs) - end]
    return [(*ours, "=======\n", *theirs), (*ours, "|||||||\n", *conflict.base, "=======\n", *theirs)]


def match_block(lines: list[str], block: Block, conflicts: list[Merge3]) -> tuple[Merge3, int, int] | None:
    """The fresh conflict that a marked block shows, and the range of lines it covers in the file."""
    body = tuple(
        "|||||||\n" if re.match(r"\|{7}( |$)", line) else line for line in lines[block.start + 1 : block.end - 1]
    )
    for conflict in conflicts:
        for start, end in {conflict.common, (0, 0)}:
            before = tuple(lines[max(0, block.start - start) : block.start])
            after = tuple(lines[block.end : block.end + end])
            if (
                body in _bodies(conflict, start, end)
                and before == conflict.ours[:start]
                and after == conflict.ours[len(conflict.ours) - end :]
            ):
                return conflict, block.start - start, block.end + end
    return None


def join_additions(text: str, conflicts: list[Merge3]) -> tuple[str, int]:
    """Keep the added lines of both sides, ours first. Returns the new text and the number of joined blocks."""
    lines = text.splitlines(keepends=True)
    joined = 0
    for block in reversed(find_blocks(lines)):
        found = match_block(lines, block, conflicts)
        if found is None or not found[0].joinable:
            continue
        conflict, start, end = found
        lines[start:end] = [*conflict.ours, *conflict.theirs]
        joined += 1
    return "".join(lines), joined
