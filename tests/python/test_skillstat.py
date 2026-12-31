"""`skillstat.py --check` fails only for problems of the skill itself (#2386)."""

import importlib.util
import pathlib
import sys
from unittest import mock

import pytest

SCRIPT = pathlib.Path(__file__).parents[2] / "skills/skill-builder/scripts/skillstat.py"
spec = importlib.util.spec_from_file_location("skillstat", SCRIPT)
assert spec and spec.loader
skillstat = importlib.util.module_from_spec(spec)
spec.loader.exec_module(skillstat)


@pytest.mark.parametrize(
    ("options", "problem", "code"),
    [
        (["--check"], "no frontmatter", 1),
        (["--check"], "the name differs from the folder", 1),
        (["--check"], "no description", 1),
        (["--check"], "missing: scripts/run.sh", 1),
        (["--check"], "missing: docs/api.md", 0),
        (["--check"], "missing: ~/.config/tool", 0),
        (["--check"], "no such program: kubectl", 0),
        ([], "no frontmatter", 0),
    ],
)
def test_exit_code(monkeypatch: pytest.MonkeyPatch, options: list[str], problem: str, code: int) -> None:
    folder = mock.MagicMock()
    folder.name = "demo"
    folder.__truediv__.return_value.read_text.return_value = "text"
    folder.rglob.return_value = []
    monkeypatch.setattr(skillstat, "skills", lambda _paths: [folder])
    monkeypatch.setattr(skillstat, "problems", lambda _folder, _text: [problem])
    monkeypatch.setattr(sys, "argv", ["skillstat.py", *options, "demo"])
    assert skillstat.main() == code
