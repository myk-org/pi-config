"""Conflict blocks as text: finding them, and joining those where both sides only added lines."""

from __future__ import annotations

import re
from dataclasses import dataclass

# Longer than any line of marker characters in real text, so a fresh merge can be split without doubt.
MARKER_SIZE = 47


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
        """Both sides only added lines, and nothing but brackets and the like is in both."""
        said = {line.strip() for line in self.ours if re.search(r"\w", line)}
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


def marker(line: str, size: int = 7) -> str:
    """The character of a conflict marker line, or an empty string."""
    match = re.match(r"([<|=>])\1*", line)
    if match is None or len(match[0]) != size or line[size : size + 1] not in {"", " ", "\n", "\r"}:
        return ""
    return match[1]


def find_blocks(lines: list[str], size: int = 7) -> list[Block]:
    """The marked conflicts of a file in the working tree."""
    blocks: list[Block] = []
    start: int | None = None
    for index, line in enumerate(lines):
        mark = marker(line, size)
        if mark == "<":
            start = index
        elif mark == ">" and start is not None:
            blocks.append(Block(start, index + 1))
            start = None
    return blocks


def leftover_markers(lines: list[str], known: set[str], size: int = 7) -> list[int]:
    """The indexes of marker lines, single ones too, that are in none of the merged versions (``known``)."""
    return [index for index, line in enumerate(lines) if marker(line, size) and line not in known]


def _shows(lines: list[str], block: Block, conflict: Merge3, size: int) -> tuple[int, int] | None:
    """The range of lines that shows exactly this conflict, or None."""
    marks = {"|": "|||||||\n", "=": "=======\n"}
    body = tuple(marks.get(marker(line, size), line) for line in lines[block.start + 1 : block.end - 1])
    for start, end in {conflict.common, (0, 0)}:
        ours = conflict.ours[start : len(conflict.ours) - end]
        theirs = conflict.theirs[start : len(conflict.theirs) - end]
        if (
            body in {(*ours, marks["="], *theirs), (*ours, marks["|"], *conflict.base, marks["="], *theirs)}
            and tuple(lines[max(0, block.start - start) : block.start]) == conflict.ours[:start]
            and tuple(lines[block.end : block.end + end]) == conflict.ours[len(conflict.ours) - end :]
        ):
            return block.start - start, block.end + end
    return None


def match_blocks(
    lines: list[str], blocks: list[Block], conflicts: list[Merge3], size: int = 7
) -> list[tuple[Merge3, int, int] | None]:
    """For each marked block the fresh conflict it shows and its range of lines, None when that is not certain.

    While no block is resolved yet, both lists have the same order. After that, a block counts only when a single
    conflict fits, because two conflicts can look the same and differ in the base.
    """
    found: list[tuple[Merge3, int, int] | None] = []
    for index, block in enumerate(blocks):
        candidates = [conflicts[index]] if len(blocks) == len(conflicts) else list(dict.fromkeys(conflicts))
        ranges = [(conflict, _shows(lines, block, conflict, size)) for conflict in candidates]
        fitting = [(conflict, *lines_range) for conflict, lines_range in ranges if lines_range]
        found.append(fitting[0] if len(fitting) == 1 else None)
    return found


def join_additions(text: str, conflicts: list[Merge3], size: int = 7) -> tuple[str, int]:
    """Keep the added lines of both sides, ours first. Returns the new text and the number of joined blocks."""
    lines = text.splitlines(keepends=True)
    joined = 0
    for match in reversed(match_blocks(lines, find_blocks(lines, size), conflicts, size)):
        if match and match[0].joinable:
            conflict, start, end = match
            lines[start:end] = [*conflict.ours, *conflict.theirs]
            joined += 1
    return "".join(lines), joined
