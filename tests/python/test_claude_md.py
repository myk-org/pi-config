"""Tests for myk-pi-tools pr claude-md @file include expansion."""

from pathlib import Path

from myk_pi_tools.pr.claude_md import expand_at_includes


def test_expand_at_includes_inlines_same_dir_file(tmp_path: Path) -> None:
    """@AGENTS.md line is replaced with AGENTS.md contents."""
    (tmp_path / "AGENTS.md").write_text("# Rules\nDo the thing.\n", encoding="utf-8")
    source = tmp_path / "CLAUDE.md"
    source.write_text("@AGENTS.md\n", encoding="utf-8")
    assert expand_at_includes("@AGENTS.md\n", source) == "# Rules\nDo the thing.\n"


def test_expand_at_includes_rejects_parent_traversal(tmp_path: Path) -> None:
    """@../secret.md is not inlined even when the file exists."""
    secret = tmp_path / "secret.md"
    secret.write_text("LEAK\n", encoding="utf-8")
    nested = tmp_path / "nested"
    nested.mkdir()
    source = nested / "CLAUDE.md"
    raw = "@../secret.md\n"
    assert expand_at_includes(raw, source) == raw


def test_expand_at_includes_rejects_absolute_path(tmp_path: Path) -> None:
    """@/abs.md is left literal and is not read."""
    abs_md = tmp_path / "outside.md"
    abs_md.write_text("LEAK\n", encoding="utf-8")
    source = tmp_path / "CLAUDE.md"
    raw = f"@{abs_md.resolve()}\n"
    assert expand_at_includes(raw, source) == raw
