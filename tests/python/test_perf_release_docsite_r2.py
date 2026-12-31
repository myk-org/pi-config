"""Tests for WT-20 Python release and shared plumbing optimizations.

Covers:
- #1275: Parallel registry lookups, cached repo window, and batched git cat-file in ReleasePlanner
- #1281: Combined gh repo/branch query and single git rev-list --left-right --count in release info
- #1291: Quiet stderr suppression in detect_version_files and silent None members in uv workspace scan
- #1297: Deduplicated TOML section bumping, PY_VERSION_RE, and single root manifest parse
- #1299: Shared release/_common.py plumbing and find_git_root(cwd) across settings/memory
"""

from __future__ import annotations

import io
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from myk_pi_tools.release import bump_version, plan


class TestReleasePlannerPerf1275:
    """#1275: Parallel lookups, cached repo window, and batched git cat-file."""

    def test_iter_file_blobs_detects_truncation_and_timeout(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Capture the real Popen first: plan.subprocess IS the global module,
        # so a later capture would grab the FakeProc patch below.
        real_popen = subprocess.Popen

        # cat-file yielding one valid blob then abruptly closing stdout (EOF)
        # before the second commit must raise rather than hiding older history.
        first_body = b'{"version": "2.0.0"}'
        stream_bytes = (
            f"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa blob {len(first_body)}\n".encode() + first_body + b"\n"
        )

        class FakeProc:
            returncode = 0

            def __init__(self) -> None:
                self.stdin = io.BytesIO()
                self.stdout = io.BytesIO(stream_bytes)

            def wait(self, timeout: float | None = None) -> int:  # noqa: ARG002
                return 0

            def kill(self) -> None:
                pass

        monkeypatch.setattr(plan.subprocess, "Popen", lambda *_a, **_k: FakeProc())
        gen = plan._iter_file_blobs(tmp_path, "package.json", ["sha1", "sha2"])
        assert next(gen) == ("sha1", '{"version": "2.0.0"}')
        with pytest.raises(RuntimeError, match="ended unexpectedly"):
            next(gen)

        # A cat-file that never answers must hit the streaming timeout.
        def sleeping_popen(_cmd: list[str], *args: Any, **kwargs: Any) -> subprocess.Popen[Any]:
            return real_popen([sys.executable, "-c", "import time; time.sleep(30)"], *args, **kwargs)

        monkeypatch.setattr(plan.subprocess, "Popen", sleeping_popen)
        with pytest.raises(RuntimeError, match="timed out"):
            list(plan._iter_file_blobs(tmp_path, "package.json", ["sha1"], timeout=0.05))


class TestDetectVersionsQuietAndSingleParse1291And1297:
    """#1291 & #1297: Quiet stderr, silent None uv members, single root parse, shared bumpers."""

    @pytest.mark.parametrize(
        ("filename", "before", "expected_old"),
        [
            (
                "pyproject.toml",
                '[project]\nname = "a"\nversion = "1.0.0"\n\n'
                '[project.urls]\nHomepage = "x"\n\n[tool.x]\nversion = "9.9.9"\n',
                "1.0.0",
            ),
            (
                "Cargo.toml",
                '[package]\nname = "b"\nversion = "0.2.0"\n\n[dependencies]\nfoo = { version = "0.1.0" }\n',
                "0.2.0",
            ),
        ],
    )
    def test_bump_toml_section_updates_only_the_package_table(
        self, tmp_path: Path, filename: str, before: str, expected_old: str
    ) -> None:
        # The shared bumper must touch the package/project table only, leaving
        # other `version = "..."` keys in unrelated tables alone.
        toml_file = tmp_path / filename
        toml_file.write_text(before, encoding="utf-8")

        if filename == "pyproject.toml":
            assert bump_version._bump_pyproject_toml(toml_file, "1.1.0") == expected_old
            assert 'version = "9.9.9"' in toml_file.read_text(encoding="utf-8")
        else:
            assert bump_version._bump_cargo_toml(toml_file, "0.3.0") == expected_old
            assert 'foo = { version = "0.1.0" }' in toml_file.read_text(encoding="utf-8")
        assert f'version = "{"1.1.0" if filename == "pyproject.toml" else "0.3.0"}"' in toml_file.read_text(
            encoding="utf-8"
        )
