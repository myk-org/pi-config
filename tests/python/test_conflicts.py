"""The text part of ``myk-pi-tools conflicts``. A wrong join would silently change somebody's code."""

from __future__ import annotations

from myk_pi_tools.conflicts.blocks import (
    MARKER_SIZE,
    Merge3,
    find_blocks,
    join_additions,
    leftover_markers,
    split_merge,
)
from myk_pi_tools.conflicts.commands import parse_unmerged, render_file


def marked(ours: str, theirs: str) -> str:
    return f"<<<<<<< HEAD\n{ours}=======\n{theirs}>>>>>>> topic\n"


def test_split_merge_reads_each_side_and_skips_marker_like_text() -> None:
    marks = {char: char * MARKER_SIZE for char in "<|=>"}
    text = (
        f"top\n{marks['<']} ours\na\n=======\n{marks['|']} base\nb\n{marks['=']}\nc\n{marks['>']} theirs\nend\n"
        f"{marks['<']} ours\n{marks['|']} base\n{marks['=']}\nd\n{marks['>']} theirs\n"
    )
    assert split_merge(text) == [
        Merge3(("a\n", "=======\n"), ("b\n",), ("c\n",)),
        Merge3((), (), ("d\n",)),
    ]


def test_join_keeps_added_lines_of_both_sides_ours_first() -> None:
    text = f"top\n{marked('one = 1\n', 'two = 2\n')}end\n"
    joined = join_additions(text, [Merge3(("one = 1\n",), (), ("two = 2\n",))])
    assert joined == ("top\none = 1\ntwo = 2\nend\n", 1)


def test_join_repeats_the_common_end_that_git_moved_out_of_the_markers() -> None:
    # Git shows `});` once, behind the markers. Both added blocks need their own.
    text = f"{marked('it(one\n', 'it(two\n')}}});\n"
    joined = join_additions(text, [Merge3(("it(one\n", "});\n"), (), ("it(two\n", "});\n"))])
    assert joined == ("it(one\n});\nit(two\n});\n", 1)


def test_join_leaves_everything_that_needs_a_decision() -> None:
    cases = {
        "a changed line": (marked("x = 1\n", "x = 2\n"), Merge3(("x = 1\n",), ("x = 0\n",), ("x = 2\n",))),
        "the same line on both sides": (
            marked("import os\none = 1\n", "two = 2\nimport os\n"),
            Merge3(("import os\n", "one = 1\n"), (), ("two = 2\n", "import os\n")),
        ),
        "a short line on both sides": (marked("a\nx\n", "x\nb\n"), Merge3(("a\n", "x\n"), (), ("x\n", "b\n"))),
        "a block somebody edited": (marked("one = 11\n", "two = 2\n"), Merge3(("one = 1\n",), (), ("two = 2\n",))),
    }
    for name, (text, conflict) in cases.items():
        assert join_additions(text, [conflict]) == (text, 0), name


def test_join_tells_two_conflicts_with_the_same_text_apart() -> None:
    added, changed = Merge3(("x = 1\n",), (), ("y = 2\n",)), Merge3(("x = 1\n",), ("x = 0\n",), ("y = 2\n",))
    block = marked("x = 1\n", "y = 2\n")
    assert join_additions(f"{block}mid\n{block}", [added, changed]) == (f"x = 1\ny = 2\nmid\n{block}", 1)
    # One of the two is resolved already, and the text does not tell which.
    assert join_additions(block, [added, changed]) == (block, 0)


def test_leftover_markers_finds_single_ones_but_not_text_that_was_there() -> None:
    lines = ["Title\n", "=======\n", "a\n", ">>>>>>> topic\n", "||||||| base\n", "<<<<<<<<< nine\n"]
    assert leftover_markers(lines, {"=======\n"}) == [3, 4]
    assert leftover_markers(lines, set(), 9) == [5]


def test_find_blocks_ignores_a_heading_underline() -> None:
    assert find_blocks(["Title\n", "=======\n", "<<<<<<<< eight\n", ">>>>>>> quoted\n"]) == []


def test_render_shows_the_base_that_git_leaves_out() -> None:
    shown = render_file(marked("x = 1\n", "x = 2\n"), [Merge3(("x = 1\n",), ("x = 0\n",), ("x = 2\n",))])
    assert "### Lines 1-5\n" in shown
    assert shown.endswith("Base:\nx = 0\n")
    assert "Base: not certain" in render_file(marked("x = 9\n", "x = 2\n"), [])


def test_parse_unmerged_names_what_is_no_text_conflict() -> None:
    files = parse_unmerged(
        "100644 a1 1\tsrc/a b.py\x00100644 a2 2\tsrc/a b.py\x00100644 a3 3\tsrc/a b.py\0"
        "100644 b1 1\tgone.py\x00100644 b2 2\tgone.py\0"
        "120000 d2 2\tlink\x00120000 d3 3\tlink\0"
        "100644 c2 2\tuv.lock\x00100644 c3 3\tuv.lock\0"
    )
    assert [(file.path, file.stages) for file in files][0] == ("src/a b.py", {1: "a1", 2: "a2", 3: "a3"})
    assert files[0].problem is None
    assert "symlink" in (files[2].problem or "")
    assert "deleted by them" in (files[1].problem or "")
    assert "uv lock" in (files[3].problem or "")
