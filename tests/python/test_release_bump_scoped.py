"""Tests for `myk-pi-tools release bump-scoped` (issue #965 phase 2)."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
from test_release_plan import (
    build_fixture_repo,
    commit,
    git,
    write_map,
)

from myk_pi_tools.release.bump_scoped import run as bump_scoped_run


@pytest.fixture()
def scoped_repo(tmp_path: Path) -> Path:
    """The release-plan fixture repo, under a non-shadowing name."""
    return build_fixture_repo(tmp_path)


VALID_MAP = """\
[release]
mode = "scoped"
exclude-paths = ["tests/", "packages/*/tests/"]

[[package]]
name = "poc"
registry = "npm"
version-files = ["package.json"]
paths = ["extensions/"]

[[package]]
name = "tools"
registry = "pypi"
version-files = ["pyproject.toml", "myk_pi_tools/__init__.py"]
paths = ["myk_pi_tools/"]

[[package]]
name = "sidecar"
registry = "npm+pypi"
npm-name = "@org/sidecar"
pypi-name = "sidecar-client"
version-files = ["packages/sidecar/package.json"]
paths = ["packages/sidecar/"]

[container]
rebuild-paths = ["Dockerfile"]
"""


def read_version(repo: Path, rel: str) -> str:
    path = repo / rel
    if rel.endswith("package.json"):
        return json.loads(path.read_text(encoding="utf-8"))["version"]
    if rel.endswith("__init__.py"):
        import re

        m = re.search(r'__version__\s*=\s*["\']([^"\']+)', path.read_text(encoding="utf-8"))
        assert m
        return m.group(1)
    import re

    m = re.search(r'version\s*=\s*["\']([^"\']+)', path.read_text(encoding="utf-8"))
    assert m
    return m.group(1)


class TestBumpScoped:
    def test_bumps_only_affected_with_per_package_versions_and_tags(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts")
        (scoped_repo / "myk_pi_tools" / "new2.py").write_text("y = 2\n", encoding="utf-8")
        commit(scoped_repo, "fix: thing", "myk_pi_tools/new2.py")

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lambda *_args: "1.0.0")
        bump_scoped_run(scoped_repo, set_versions={"poc": "1.1.0", "tools": "1.0.1"}, as_json=True)
        payload = json.loads(capsys.readouterr().out)

        # Versions are ALWAYS explicit (--set from the /release decision).
        assert {p["name"]: p["version"] for p in payload["packages"]} == {
            "poc": "1.1.0",
            "tools": "1.0.1",
        }
        # Tags are per-package (name@version) — no global repo tag in scoped mode.
        assert "tag" not in payload
        assert {p["name"]: p["tag"] for p in payload["packages"]} == {
            "poc": "poc@1.1.0",
            "tools": "tools@1.0.1",
        }
        # Only the affected packages' version files were written.
        assert read_version(scoped_repo, "package.json") == "1.1.0"
        assert read_version(scoped_repo, "pyproject.toml") == "1.0.1"
        assert read_version(scoped_repo, "myk_pi_tools/__init__.py") == "1.0.1"

    def test_nothing_affected_is_a_clean_no_op(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        def lookup(registry: str, name: str) -> str:
            return {
                ("npm", "poc"): "1.0.0",
                ("pypi", "tools"): "1.0.0",
                ("npm", "@org/sidecar"): "1.0.0",
                ("pypi", "sidecar-client"): "1.0.0",
            }[(registry, name)]

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lookup)
        bump_scoped_run(scoped_repo, as_json=True)
        payload = json.loads(capsys.readouterr().out)
        assert payload["status"] == "nothing-to-bump"
        assert payload["packages"] == []
        # No file changed.
        assert read_version(scoped_repo, "package.json") == "1.0.0"

    def test_errored_package_aborts_before_any_write(self, scoped_repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts")

        def lookup(registry: str, name: str) -> str:
            # poc published a version that never existed in git → errored.
            return {
                ("npm", "poc"): "9.9.9",
                ("pypi", "tools"): "1.0.0",
                ("npm", "@org/sidecar"): "1.0.0",
                ("pypi", "sidecar-client"): "1.0.0",
            }[(registry, name)]

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lookup)
        with pytest.raises(SystemExit) as excinfo:
            bump_scoped_run(scoped_repo, set_versions={"poc": "1.0.1"})
        assert excinfo.value.code == 1
        # Nothing was written even though poc is affected.
        assert read_version(scoped_repo, "package.json") == "1.0.0"

    def test_version_override_and_set_versions_split_the_decisions(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """--set decides for its package, --version for the rest — the explicit
        decisions always win over the mechanical proposal."""
        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts")
        (scoped_repo / "myk_pi_tools" / "new2.py").write_text("y = 2\n", encoding="utf-8")
        commit(scoped_repo, "fix: thing", "myk_pi_tools/new2.py")

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lambda *_args: "1.0.0")
        bump_scoped_run(
            scoped_repo,
            set_versions={"poc": "1.2.0"},
            version_override="1.0.1",
            as_json=True,
        )
        payload = json.loads(capsys.readouterr().out)
        assert {p["name"]: p["version"] for p in payload["packages"]} == {
            "poc": "1.2.0",
            "tools": "1.0.1",
        }
        assert read_version(scoped_repo, "package.json") == "1.2.0"
        assert read_version(scoped_repo, "pyproject.toml") == "1.0.1"

    def test_unknown_version_file_aborts_before_writes(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        # Point poc at a version file OUTSIDE detection (not a root scanner
        # target, not in any workspace) but WITH git history at 1.0.0, so
        # the plan succeeds and only the pre-write validation catches it.
        legacy = scoped_repo / "packages" / "legacy"
        legacy.mkdir(parents=True, exist_ok=True)
        (legacy / "pyproject.toml").write_text('[project]\nname = "legacy"\nversion = "1.0.0"\n', encoding="utf-8")
        commit(scoped_repo, "chore: add legacy", "packages/legacy/pyproject.toml")
        bad = VALID_MAP.replace(
            'version-files = ["package.json"]\npaths = ["extensions/"]',
            'version-files = ["packages/legacy/pyproject.toml"]\npaths = ["extensions/"]',
        )
        write_map(scoped_repo, bad)
        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts", "release-map.toml")

        def lookup(registry: str, name: str) -> str:
            return {
                ("npm", "poc"): "1.0.0",
                ("pypi", "tools"): "1.0.0",
                ("npm", "@org/sidecar"): "1.0.0",
                ("pypi", "sidecar-client"): "1.0.0",
            }[(registry, name)]

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lookup)
        with pytest.raises(SystemExit) as excinfo:
            bump_scoped_run(scoped_repo, set_versions={"poc": "1.0.1"})
        assert excinfo.value.code == 1
        assert "not detected" in capsys.readouterr().err


class TestBumpScopedSetVersions:
    """--set NAME=VERSION: the /release flow's explicit per-package versions."""

    def test_invalid_or_missing_set_versions_error_before_writes(
        self, scoped_repo: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """--set below/equal to the published version, non-semver, an
        unaffected package, or no --set at all: exit 1, write nothing."""
        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts")

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lambda *_args: "1.0.0")
        for set_versions in (
            {"poc": "0.9.0"},  # downgrade below the registry version
            {"poc": "1.0.0"},  # equal to the published version
            {"poc": "1.2"},  # non-semver
            {"poc": "01.2.3"},  # leading zero
            {"poc": "abc"},
            {"sidecar": "1.0.1"},  # unaffected package
            None,  # no mechanical fallback: without --set/--version there is no version
        ):
            with pytest.raises(SystemExit) as excinfo:
                bump_scoped_run(scoped_repo, set_versions=set_versions)
            assert excinfo.value.code == 1
        assert read_version(scoped_repo, "package.json") == "1.0.0"

    def test_version_below_latest_repo_tag_is_allowed(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """A package versions from ITS OWN registry history — the global repo
        tag sequence must not force jumps (issue #965: a package skipped for
        N releases takes the next version after its own publish, e.g.
        1.0.0 → 1.1.0 even though the repo tag is already v2.0.0)."""
        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts")
        git(scoped_repo, "tag", "v2.0.0")  # repo far ahead — irrelevant now

        def lookup(registry: str, name: str) -> str:
            return {
                ("npm", "poc"): "1.0.0",
                ("pypi", "tools"): "1.0.0",
                ("npm", "@org/sidecar"): "1.0.0",
                ("pypi", "sidecar-client"): "1.0.0",
            }[(registry, name)]

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lookup)
        bump_scoped_run(scoped_repo, set_versions={"poc": "1.1.0"}, as_json=True)
        payload = json.loads(capsys.readouterr().out)
        assert {p["name"]: p["version"] for p in payload["packages"]} == {"poc": "1.1.0"}
        assert read_version(scoped_repo, "package.json") == "1.1.0"


class _UvRecorder:
    """Stand-in for ``_run_uv_lock`` recording the uv invocations."""

    def __init__(self, *, behaviour: str = "ok") -> None:
        self.behaviour = behaviour
        self.calls: list[list[str]] = []

    def __call__(self, repo_root: Path) -> subprocess.CompletedProcess[str]:
        cmd = ["uv", "lock"]
        self.calls.append(cmd)
        if self.behaviour == "missing":
            raise FileNotFoundError("uv")
        if self.behaviour == "fails":
            return subprocess.CompletedProcess(cmd, 1, "", "error: failed to resolve dependencies")
        (repo_root / "uv.lock").write_text("refreshed\n", encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, "", "")


def _affect_poc(repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Mark poc affected and pin every registry at a published 1.0.0."""
    (repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
    commit(repo, "feat: gate", "extensions/b.ts")

    import myk_pi_tools.release.plan as plan_mod

    monkeypatch.setattr(plan_mod, "registry_version", lambda *_args: "1.0.0")


class TestBumpScopedLockfile:
    """uv.lock must follow the version files — a stale lock dirties the tree."""

    def test_uv_lock_refreshed_and_reported(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        import myk_pi_tools.release.bump_scoped as scoped_mod

        _affect_poc(scoped_repo, monkeypatch)
        (scoped_repo / "uv.lock").write_text("stale\n", encoding="utf-8")
        recorder = _UvRecorder()
        monkeypatch.setattr(scoped_mod, "_run_uv_lock", recorder)

        bump_scoped_run(scoped_repo, set_versions={"poc": "1.1.0"}, as_json=True)
        payload = json.loads(capsys.readouterr().out)

        assert recorder.calls == [["uv", "lock"]]
        assert (scoped_repo / "uv.lock").read_text(encoding="utf-8") == "refreshed\n"
        assert payload["lockfile"] == {"path": "uv.lock", "refreshed": True}
        # `updated[]` stays version files only (documented schema).
        assert {u["path"] for u in payload["updated"]} == {"package.json"}
        assert read_version(scoped_repo, "package.json") == "1.1.0"
