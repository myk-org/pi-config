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

    def test_quiet_flag_suppresses_per_file_progress_stderr(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """quiet=True silences the banner AND per-file Updated/Skipped stderr
        prints (Qodo PR #970 round 2), both directly and through the scoped
        caller; the default stays loud so lockstep keeps its progress output."""
        from myk_pi_tools.release.bump_version import bump_version_files

        result = bump_version_files(new_version="1.2.0", files=["package.json"], root=scoped_repo, quiet=True)
        assert result.status == "success"
        err = capsys.readouterr().err
        assert "Bumping version to" not in err
        assert "Updated:" not in err

        loud = bump_version_files(new_version="1.3.0", files=["package.json"], root=scoped_repo, quiet=False)
        assert loud.status == "success"
        err = capsys.readouterr().err
        assert "Bumping version to 1.3.0..." in err
        assert "Updated: package.json" in err

        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts")

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lambda *_args: "1.0.0")
        bump_scoped_run(scoped_repo, set_versions={"poc": "1.1.0"})
        err = capsys.readouterr().err
        assert "Bumping version to" not in err
        assert "Updated:" not in err
        assert "Skipped:" not in err

    def test_untouched_package_files_stay_untouched(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts")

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
        # sidecar untouched.
        assert read_version(scoped_repo, "packages/sidecar/package.json") == "1.0.0"
        updated_paths = {u["path"] for u in payload["updated"]}
        assert "packages/sidecar/package.json" not in updated_paths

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

    def test_without_map_refuses_and_exits_one(self, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
        repo = tmp_path / "plain"
        repo.mkdir()
        git(repo, "init", "-b", "main")
        with pytest.raises(SystemExit) as excinfo:
            bump_scoped_run(repo)
        assert excinfo.value.code == 1
        assert "lockstep" in capsys.readouterr().err

    def test_force_package_bumps_unaffected_package(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        # Declare the npm workspace so packages/sidecar/package.json is a
        # DETECTED version file (bump_version_files only writes detected
        # files). This commit also marks poc affected: the anchor is the commit
        # that introduced 1.0.0, so this version-file edit is inside poc's
        # window (issue #983).
        (scoped_repo / "package.json").write_text(
            json.dumps({"name": "poc", "version": "1.0.0", "workspaces": ["packages/*"]}),
            encoding="utf-8",
        )
        commit(scoped_repo, "chore: declare workspaces", "package.json")

        def lookup(registry: str, name: str) -> str:
            return {
                ("npm", "poc"): "1.0.0",
                ("pypi", "tools"): "1.0.0",
                ("npm", "@org/sidecar"): "1.0.0",
                ("pypi", "sidecar-client"): "1.0.0",
            }[(registry, name)]

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lookup)
        bump_scoped_run(
            scoped_repo,
            force_packages=("sidecar",),
            set_versions={"sidecar": "1.0.1", "poc": "1.0.1"},
            as_json=True,
        )
        payload = json.loads(capsys.readouterr().out)
        # sidecar has no changed files of its own — only --force-package can
        # put it here.
        assert {p["name"]: p["version"] for p in payload["packages"]} == {
            "sidecar": "1.0.1",
            "poc": "1.0.1",
        }
        assert read_version(scoped_repo, "packages/sidecar/package.json") == "1.0.1"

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

    def test_set_versions_override_mechanical_proposal(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        # feat commit would mechanically propose 1.1.0; the LLM/user
        # decided 2.0.0 — the explicit decision wins.
        (scoped_repo / "extensions" / "b.ts").write_text("// x\n", encoding="utf-8")
        commit(scoped_repo, "feat: gate", "extensions/b.ts")

        import myk_pi_tools.release.plan as plan_mod

        monkeypatch.setattr(plan_mod, "registry_version", lambda *_args: "1.0.0")
        bump_scoped_run(scoped_repo, set_versions={"poc": "2.0.0"}, as_json=True)
        payload = json.loads(capsys.readouterr().out)
        assert payload["packages"] == [
            {"name": "poc", "version": "2.0.0", "tag": "poc@2.0.0", "files": ["package.json"]}
        ]
        assert read_version(scoped_repo, "package.json") == "2.0.0"

    def test_parse_set_values(self) -> None:
        from myk_pi_tools.release.bump_scoped import _parse_set_values

        assert _parse_set_values(("a=1.0.0", "b=2.0.0")) == {"a": "1.0.0", "b": "2.0.0"}
        with pytest.raises(SystemExit):
            _parse_set_values(("no-equals-sign",))
        with pytest.raises(SystemExit):
            _parse_set_values(("=1.0.0",))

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

    def test_no_uv_lock_means_no_uv_invocation(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        import myk_pi_tools.release.bump_scoped as scoped_mod

        _affect_poc(scoped_repo, monkeypatch)
        recorder = _UvRecorder()
        monkeypatch.setattr(scoped_mod, "_run_uv_lock", recorder)

        bump_scoped_run(scoped_repo, set_versions={"poc": "1.1.0"}, as_json=True)
        payload = json.loads(capsys.readouterr().out)

        assert recorder.calls == []
        assert "lockfile" not in payload
        assert read_version(scoped_repo, "package.json") == "1.1.0"

    @pytest.mark.parametrize("behaviour", ["missing", "fails"])
    def test_uv_unavailable_never_fails_the_bump(
        self,
        scoped_repo: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
        behaviour: str,
    ) -> None:
        import myk_pi_tools.release.bump_scoped as scoped_mod

        _affect_poc(scoped_repo, monkeypatch)
        (scoped_repo / "uv.lock").write_text("stale\n", encoding="utf-8")
        recorder = _UvRecorder(behaviour=behaviour)
        monkeypatch.setattr(scoped_mod, "_run_uv_lock", recorder)

        bump_scoped_run(scoped_repo, set_versions={"poc": "1.1.0"}, as_json=True)
        captured = capsys.readouterr()
        payload = json.loads(captured.out)

        assert recorder.calls == [["uv", "lock"]]
        assert payload["status"] == "success"
        assert payload["lockfile"]["path"] == "uv.lock"
        assert payload["lockfile"]["refreshed"] is False
        assert payload["lockfile"]["error"]
        assert "uv lock" in captured.err
        # Version files were written anyway.
        assert read_version(scoped_repo, "package.json") == "1.1.0"


class TestBumpScopedCli:
    def test_cli_lockstep_and_json_noop(
        self, tmp_path: Path, scoped_repo: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from click.testing import CliRunner

        import myk_pi_tools.release.plan as plan_mod
        from myk_pi_tools.release.commands import release

        runner = CliRunner()
        lockstep = tmp_path / "lockstep"
        lockstep.mkdir()
        assert runner.invoke(release, ["bump-scoped", "--repo", str(lockstep)]).exit_code == 1

        published = {
            ("npm", "poc"): "1.0.0",
            ("pypi", "tools"): "1.0.0",
            ("npm", "@org/sidecar"): "1.0.0",
            ("pypi", "sidecar-client"): "1.0.0",
        }
        monkeypatch.setattr(plan_mod, "registry_version", lambda reg, name: published[(reg, name)])
        result = runner.invoke(release, ["bump-scoped", "--repo", str(scoped_repo), "--json"])
        assert result.exit_code == 0
        assert json.loads(result.output)["status"] == "nothing-to-bump"
