"""Tests for myk_pi_tools.settings.commands."""

from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
from pathlib import Path

import pytest
from click.testing import CliRunner

from myk_pi_tools.cli import cli
from myk_pi_tools.settings import commands as settings_commands
from myk_pi_tools.settings.commands import (
    _UNIONED_SECURITY_LIST_KEYS,
    ENV_BY_KEY,
    LEGACY_MIGRATED_SUFFIX,
    LEGACY_SETTINGS_FILENAME,
    SETTINGS_FILENAMES,
    SETTINGS_KEYS,
    _parse_review_loop_max_cycles,
    get_setting,
    get_settings,
)

_KEYS_FILE = Path(__file__).resolve().parent.parent.parent / "settings-keys.json"


@pytest.fixture
def _isolated_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Isolate settings resolution from real project/global files and env."""
    repo = tmp_path / "repo"
    home = tmp_path / "home"
    repo.mkdir()
    home.mkdir()
    monkeypatch.setattr(
        "myk_pi_tools.settings.commands._resolve_repo_root",
        lambda _cwd=None: repo,
    )
    monkeypatch.setattr(Path, "home", lambda: home)
    for env_name in ENV_BY_KEY.values():
        monkeypatch.delenv(env_name, raising=False)
    for boundary_env in ("PI_CWD_BOUNDARY_MODE", "PI_CWD_BOUNDARY_ROOT"):
        monkeypatch.delenv(boundary_env, raising=False)
    return repo


def test_get_settings_all_keys_return_values(_isolated_settings: Path) -> None:
    result = get_settings(())
    assert set(result.keys()) == set(SETTINGS_KEYS.keys())
    for key, meta in SETTINGS_KEYS.items():
        assert result[key] == meta["default"], f"default mismatch for {key}"


def test_get_settings_specific_keys(_isolated_settings: Path) -> None:
    result = get_settings(("dco", "commit_trailer"))
    assert result == {"dco": False, "commit_trailer": False}


def test_unknown_key_raises(_isolated_settings: Path) -> None:
    with pytest.raises(ValueError, match="Unknown settings key"):
        get_settings(("nonexistent",))
    with pytest.raises(ValueError, match="Unknown settings key"):
        get_setting("nonexistent")


@pytest.mark.parametrize(
    "raw",
    ["01", "1e1", "10.0", "0", "11"],
)
def test_parse_review_loop_max_cycles_rejects(raw: str) -> None:
    assert _parse_review_loop_max_cycles(raw) is None


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (1, 1),
        (3, 3),
        (10, 10),
        ("1", 1),
        ("10", 10),
    ],
)
def test_parse_review_loop_max_cycles_accepts(raw: int | str, expected: int) -> None:
    assert _parse_review_loop_max_cycles(raw) == expected


def test_settings_file_with_comments_still_parses(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        """{
  // project comment
  "internal_operations_model": "https://example.com/model", // trailing
  "coms_max_hops": 7
}
""",
        encoding="utf-8",
    )
    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "https://example.com/model"
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 7


@pytest.mark.parametrize(
    "raw",
    [
        # commentjson/lark UnexpectedToken with token context
        '{"internal_operations_model": "secret-token-value" "bad": 1}',
        # commentjson ValueError('Unable to parse text', text) embedding the whole payload
        "{bad_secret_token_value",
    ],
)
def test_malformed_settings_debug_logs_omit_file_values(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
    raw: str,
) -> None:
    """Parse-failure debug logs must never leak raw file values or tracebacks (Qodo #1766)."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(raw, encoding="utf-8")

    with caplog.at_level(logging.DEBUG, logger="myk_pi_tools.settings.commands"):
        assert get_setting("dco", cwd=_isolated_settings) is False

    assert "settings_file_parse_failed" in caplog.text
    assert "secret-token-value" not in caplog.text
    assert "bad_secret_token_value" not in caplog.text
    failed = [r for r in caplog.records if "settings_file_parse_failed" in r.getMessage()]
    assert failed
    assert all(r.exc_info is None for r in failed)


def test_jsonc_block_comments_parse(_isolated_settings: Path) -> None:
    """`//`, single-line and multi-line `/* */` comments all parse (E2E T02, Qodo #1766)."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        """{
  // line comment
  "dco": true,
  /* single-line block comment */
  /* multi-line
     block comment */
  "coms_max_hops": 9
}
""",
        encoding="utf-8",
    )
    assert get_setting("dco", cwd=_isolated_settings) is True
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 9
    result = CliRunner().invoke(cli, ["settings", "get", "dco", "coms_max_hops"])
    assert result.exit_code == 0
    assert json.loads(result.stdout) == {"dco": True, "coms_max_hops": 9}


def test_jsonc_preserves_hash_in_string_value(_isolated_settings: Path) -> None:
    """A `#` inside a string value survives the comment-stripping JSONC path."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        """{
  // comment forcing the JSONC path
  "internal_operations_model": "https://x/#frag"
}
""",
        encoding="utf-8",
    )
    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "https://x/#frag"


def test_jsonc_preserves_comment_tokens_in_string_value(_isolated_settings: Path) -> None:
    """`//` and `/*` inside a string value are not treated as comments by the JSONC path."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        """{
  /* block comment forcing the JSONC path */
  "internal_operations_model": "https://example.com/a/*b*/c"
}
""",
        encoding="utf-8",
    )
    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "https://example.com/a/*b*/c"


def test_block_comment_does_not_merge_split_tokens(_isolated_settings: Path) -> None:
    """A `/* */` comment is replaced by whitespace, so it cannot splice adjacent tokens into a value."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text('{"dco": tr/**/ue}', encoding="utf-8")
    assert get_setting("dco", cwd=_isolated_settings) is False


@pytest.mark.parametrize(
    "raw",
    [
        # A `#` line comment is not JSONC: the whole file is rejected, never half-parsed.
        '{\n  # exclude src/*.py\n  "dco": true\n}\n',
        # `/*` inside a `#` comment must not open a block comment either — rejection is whole-file.
        '{\n  # glob src/*.py\n  "dco": true,\n  /* real block comment */\n  "coms_max_hops": 8\n}\n',
    ],
)
def test_hash_comment_settings_rejected_matching_ts(_isolated_settings: Path, raw: str) -> None:
    """`#` comments are rejected (TS `project-settings.ts` parity), falling back to defaults."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(raw, encoding="utf-8")
    assert get_setting("dco", cwd=_isolated_settings) is False
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 5


def test_trailing_comma_settings_rejected_matching_ts(_isolated_settings: Path) -> None:
    """Trailing commas are rejected cleanly (TS `project-settings.ts`, `podman-peer-image.mjs`,
    `statuspage.py`, `backup-failover.ts` parity), falling back to defaults without crashing."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        '{\n  "dco": true,\n}\n',
        encoding="utf-8",
    )
    assert get_setting("dco", cwd=_isolated_settings) is False


def test_unterminated_block_comment_falls_back_without_leaking_values(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """An unterminated `/*` rejects the file, falls back to defaults, and never logs file values."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        '{"internal_operations_model": "secret-unterminated-val", /* unterminated',
        encoding="utf-8",
    )
    with caplog.at_level(logging.DEBUG, logger="myk_pi_tools.settings.commands"):
        default = SETTINGS_KEYS["internal_operations_model"]["default"]
        assert get_setting("internal_operations_model", cwd=_isolated_settings) == default
    assert "settings_file_parse_failed" in caplog.text
    assert "secret-unterminated-val" not in caplog.text
    failed = [r for r in caplog.records if "settings_file_parse_failed" in r.getMessage()]
    assert failed
    assert all(r.exc_info is None for r in failed)


def test_legacy_jsonc_settings_file_is_ignored(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.jsonc").write_text(
        json.dumps({"internal_operations_model": "from-jsonc"}),
        encoding="utf-8",
    )
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"internal_operations_model": "from-json"}),
        encoding="utf-8",
    )
    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-json"


def _git_track(repo: Path, *paths: Path) -> None:
    """Create a git repo at `repo` that tracks `paths` (already on disk)."""
    subprocess.run(["git", "init", "-q", "-b", "main", str(repo)], check=True, capture_output=True)
    # -f: a developer's global gitignore commonly ignores `.pi`.
    subprocess.run(
        ["git", "-C", str(repo), "add", "-f", "--", *(str(p) for p in paths)],
        check=True,
        capture_output=True,
    )


def _migrated_path(pi_dir: Path) -> Path:
    return pi_dir / (LEGACY_SETTINGS_FILENAME + LEGACY_MIGRATED_SUFFIX)


def test_legacy_jsonc_migrates_to_json(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    content = (
        '{\n  // legacy comment\n  "internal_operations_model": "from-jsonc", /* inline */\n  "coms_max_hops": 7\n}\n'
    )
    legacy.write_text(content, encoding="utf-8")

    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-jsonc"

    target = pi_dir / SETTINGS_FILENAMES[0]
    assert not legacy.exists()
    assert _migrated_path(pi_dir).exists()
    assert json.loads(target.read_text(encoding="utf-8")) == {
        "internal_operations_model": "from-jsonc",
        "coms_max_hops": 7,
    }
    # A second read resolves the migrated `.json`; the legacy file is gone.
    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-jsonc"
    assert not legacy.exists()


def test_existing_json_wins_and_legacy_is_untouched(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    legacy.write_text(json.dumps({"internal_operations_model": "from-jsonc"}), encoding="utf-8")
    target = pi_dir / SETTINGS_FILENAMES[0]
    target.write_text(json.dumps({"internal_operations_model": "from-json"}), encoding="utf-8")

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-json"

    assert legacy.exists()
    assert not _migrated_path(pi_dir).exists()
    assert json.loads(target.read_text(encoding="utf-8")) == {"internal_operations_model": "from-json"}
    assert "settings_legacy_jsonc_ignored" in caplog.text


def test_corrupt_legacy_is_refused(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    broken = '{"internal_operations_model": "secret-value", '
    legacy.write_text(broken, encoding="utf-8")

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) != "secret-value"

    assert legacy.read_text(encoding="utf-8") == broken
    assert not (pi_dir / SETTINGS_FILENAMES[0]).exists()
    assert not _migrated_path(pi_dir).exists()
    assert "settings_legacy_jsonc_corrupt" in caplog.text
    assert "secret-value" not in caplog.text


@pytest.mark.parametrize(
    "error",
    [ValueError("boom"), RecursionError("deep"), MemoryError("oom")],
)
def test_migrate_legacy_settings_handles_roundtrip_errors_without_commentjson(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
) -> None:
    """A payload round-trip failure of any kind reads as corrupt (#1765), never raises."""
    monkeypatch.setitem(sys.modules, "commentjson", None)
    monkeypatch.setitem(sys.modules, "lark", None)
    monkeypatch.setitem(sys.modules, "lark.exceptions", None)

    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    legacy.write_text(json.dumps({"internal_operations_model": "from-jsonc"}), encoding="utf-8")

    real_loads = json.loads
    calls = {"n": 0}

    def loads_first_call_only(text: str) -> dict[str, object]:
        calls["n"] += 1
        if calls["n"] == 1:
            return real_loads(text)  # _read_legacy_settings parses the legacy file fine
        raise error  # _migrate_legacy_settings payload verification round-trip

    monkeypatch.setattr(settings_commands.json, "loads", loads_first_call_only)

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        settings_commands._migrate_legacy_settings(pi_dir, scope="project")

    assert "settings_legacy_jsonc_corrupt" in caplog.text
    assert legacy.exists()
    assert not (pi_dir / SETTINGS_FILENAMES[0]).exists()
    assert not _migrated_path(pi_dir).exists()


def test_tracked_legacy_refused_in_project_scope(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    legacy.write_text(json.dumps({"internal_operations_model": "from-jsonc"}), encoding="utf-8")
    _git_track(_isolated_settings, legacy)

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) != "from-jsonc"

    assert legacy.exists()
    assert not (pi_dir / SETTINGS_FILENAMES[0]).exists()
    assert not _migrated_path(pi_dir).exists()
    assert "settings_legacy_jsonc_tracked_refused" in caplog.text


def test_tracked_legacy_migrates_in_global_scope(_isolated_settings: Path) -> None:
    home_pi = Path.home() / ".pi"
    home_pi.mkdir()
    legacy = home_pi / LEGACY_SETTINGS_FILENAME
    legacy.write_text(json.dumps({"internal_operations_model": "from-global-jsonc"}), encoding="utf-8")
    _git_track(Path.home(), legacy)

    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-global-jsonc"

    assert not legacy.exists()
    assert _migrated_path(home_pi).exists()
    assert (home_pi / SETTINGS_FILENAMES[0]).exists()


def test_symlinked_legacy_is_refused(
    _isolated_settings: Path,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    outside = tmp_path / "outside-settings"
    outside.write_text(json.dumps({"internal_operations_model": "from-outside"}), encoding="utf-8")
    (pi_dir / LEGACY_SETTINGS_FILENAME).symlink_to(outside)

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) != "from-outside"

    assert (pi_dir / LEGACY_SETTINGS_FILENAME).is_symlink()
    assert not (pi_dir / SETTINGS_FILENAMES[0]).exists()
    assert "settings_legacy_jsonc_symlink_refused" in caplog.text


def test_symlinked_legacy_refused_when_swapped_in_after_the_check(
    _isolated_settings: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The lstat pre-check can be raced; O_NOFOLLOW on the open is what actually refuses."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    outside = tmp_path / "outside-settings"
    outside.write_text(json.dumps({"internal_operations_model": "from-outside"}), encoding="utf-8")
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    legacy.symlink_to(outside)
    # A racing process replaced the file after the pre-check saw a regular file.
    monkeypatch.setattr(Path, "is_symlink", lambda _self: False)

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) != "from-outside"

    assert os.path.islink(legacy)
    assert not (pi_dir / SETTINGS_FILENAMES[0]).exists()
    assert "settings_legacy_jsonc_symlink_refused" in caplog.text


def test_symlinked_pi_dir_refused_in_project_scope(
    _isolated_settings: Path,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    outside_pi = tmp_path / "outside-pi"
    outside_pi.mkdir()
    legacy = outside_pi / LEGACY_SETTINGS_FILENAME
    legacy.write_text(json.dumps({"internal_operations_model": "from-outside"}), encoding="utf-8")
    (Path(_isolated_settings) / ".pi").symlink_to(outside_pi, target_is_directory=True)

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) != "from-outside"

    assert legacy.exists()
    assert not (outside_pi / SETTINGS_FILENAMES[0]).exists()
    assert not _migrated_path(outside_pi).exists()
    assert "settings_legacy_jsonc_dir_symlink_refused" in caplog.text


def test_symlinked_pi_dir_migrates_in_global_scope(
    _isolated_settings: Path,
    tmp_path: Path,
) -> None:
    # A dotfiles-managed `~/.pi` that links into a repo is the intended layout, not an attack.
    dotfiles_pi = tmp_path / "dotfiles-pi"
    dotfiles_pi.mkdir()
    legacy = dotfiles_pi / LEGACY_SETTINGS_FILENAME
    legacy.write_text(json.dumps({"internal_operations_model": "from-global-jsonc"}), encoding="utf-8")
    (Path.home() / ".pi").symlink_to(dotfiles_pi, target_is_directory=True)

    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-global-jsonc"

    assert not legacy.exists()
    assert _migrated_path(dotfiles_pi).exists()
    assert (dotfiles_pi / SETTINGS_FILENAMES[0]).exists()


def test_deeply_nested_legacy_is_refused_not_raised(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    nested = '{"internal_operations_model": ' * 2000 + '"deep"' + "}" * 2000
    legacy.write_text(nested, encoding="utf-8")

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) != "deep"

    assert legacy.exists()
    assert not (pi_dir / SETTINGS_FILENAMES[0]).exists()
    assert "settings_legacy_jsonc_corrupt" in caplog.text


def test_non_finite_number_is_refused_not_published(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """`1e400` parses to inf, which dumps to `Infinity` — output Node cannot parse."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    legacy.write_text('{"internal_operations_model": "from-jsonc", "pidash_port": 1e400}', encoding="utf-8")

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) != "from-jsonc"

    assert legacy.exists()
    assert not (pi_dir / SETTINGS_FILENAMES[0]).exists()
    assert not _migrated_path(pi_dir).exists()
    assert "settings_legacy_jsonc_corrupt" in caplog.text


def test_second_migration_keeps_the_first_backup(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    first = _migrated_path(pi_dir)
    first.write_text('{"internal_operations_model": "first"}', encoding="utf-8")
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    legacy.write_text(json.dumps({"internal_operations_model": "second"}), encoding="utf-8")

    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "second"

    assert first.read_text(encoding="utf-8") == '{"internal_operations_model": "first"}'
    assert legacy.with_name(first.name + ".1").exists()


def test_legacy_changed_during_migration_is_left_in_place(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    legacy = pi_dir / LEGACY_SETTINGS_FILENAME
    legacy.write_text(json.dumps({"internal_operations_model": "first"}), encoding="utf-8")

    real_read = settings_commands._read_legacy_bytes
    calls = {"n": 0}

    def racing_read(path: Path) -> bytes | None:
        calls["n"] += 1
        if calls["n"] == 2:
            # Another process edits the legacy file between our read and the rename.
            path.write_text(json.dumps({"internal_operations_model": "edited"}), encoding="utf-8")
        return real_read(path)

    monkeypatch.setattr(settings_commands, "_read_legacy_bytes", racing_read)

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        get_setting("internal_operations_model", cwd=_isolated_settings)

    assert legacy.exists()
    assert json.loads(legacy.read_text(encoding="utf-8")) == {"internal_operations_model": "edited"}
    assert not _migrated_path(pi_dir).exists()
    assert json.loads((pi_dir / SETTINGS_FILENAMES[0]).read_text(encoding="utf-8")) == {
        "internal_operations_model": "first"
    }
    assert "settings_legacy_jsonc_changed_during_migration" in caplog.text


def test_int_env_strict_parsing(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PI_COMS_MAX_HOPS", "15")
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 15
    monkeypatch.setenv("PI_COMS_MAX_HOPS", "10abc")
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 5


def test_empty_string_stored_for_string_settings(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"enforcement_allowed_commands": ""}),
        encoding="utf-8",
    )
    assert get_setting("enforcement_allowed_commands", cwd=_isolated_settings) == ""


def test_pidash_port_0_falls_through_to_default(_isolated_settings: Path) -> None:
    """pidash_port has min=1; stored 0 is invalid → default 19190."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"pidash_port": 0}),
        encoding="utf-8",
    )
    assert get_setting("pidash_port", cwd=_isolated_settings) == 19190


def _setup_counting_settings_reads(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[Path, Path, dict[str, int], list[Path]]:
    project_file = _isolated_settings / ".pi" / "pi-config-settings.json"
    project_file.parent.mkdir()
    project_file.write_text(json.dumps({"dco": True}), encoding="utf-8")

    global_file = Path.home() / ".pi" / "pi-config-settings.json"
    global_file.parent.mkdir()
    global_file.write_text(json.dumps({"commit_trailer": True}), encoding="utf-8")

    counts = {"root_calls": 0}
    read_paths: list[Path] = []
    real_read_raw = settings_commands._read_settings_raw

    def counting_root(_cwd: Path | None = None) -> Path:
        counts["root_calls"] += 1
        return _isolated_settings

    def counting_read_raw(path: Path) -> dict[str, object] | None:
        read_paths.append(path)
        return real_read_raw(path)

    monkeypatch.setattr(settings_commands, "_resolve_repo_root", counting_root)
    monkeypatch.setattr(settings_commands, "_read_settings_raw", counting_read_raw)
    return project_file, global_file, counts, read_paths


def test_get_settings_resolves_root_and_reads_each_file_once(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project_file, global_file, counts, read_paths = _setup_counting_settings_reads(_isolated_settings, monkeypatch)

    result = get_settings((), cwd=_isolated_settings)

    assert len(result) == len(SETTINGS_KEYS) >= 80
    assert counts["root_calls"] == 1
    assert read_paths == [project_file, global_file]


def test_invalid_utf8_settings_file_falls_back_to_defaults(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_bytes(b"\xff\xfe")

    expected = {key: meta["default"] for key, meta in json.loads(_KEYS_FILE.read_text(encoding="utf-8")).items()}
    assert get_settings(()) == expected


def test_plain_json_settings_do_not_import_commentjson(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"internal_operations_model": "https://example.com/plain", "coms_max_hops": 9}),
        encoding="utf-8",
    )
    monkeypatch.setitem(sys.modules, "commentjson", None)
    monkeypatch.setitem(sys.modules, "lark", None)
    monkeypatch.setitem(sys.modules, "lark.exceptions", None)

    result = get_settings(("internal_operations_model", "coms_max_hops"), cwd=_isolated_settings)
    assert result == {"internal_operations_model": "https://example.com/plain", "coms_max_hops": 9}


def test_malformed_project_settings_falls_back_to_default(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Truncated JSON is skipped (#1765): commentjson's LarkError must not escape resolution."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text('{"desktop_notifications": ', encoding="utf-8")

    with caplog.at_level(logging.DEBUG, logger="myk_pi_tools.settings.commands"):
        assert get_setting("dco", cwd=_isolated_settings) is False
    assert any(
        record.levelno == logging.DEBUG and "settings_file_parse_failed" in record.getMessage()
        for record in caplog.records
    )

    result = CliRunner().invoke(cli, ["settings", "get", "dco"])
    assert result.exit_code == 0, result.output
    assert result.exception is None
    assert json.loads(result.stdout) == {"dco": False}


def test_malformed_project_settings_falls_back_to_global(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text('{"desktop_notifications": ', encoding="utf-8")
    home_pi = Path.home() / ".pi"
    home_pi.mkdir()
    (home_pi / "pi-config-settings.json").write_text(json.dumps({"coms_max_hops": 9}), encoding="utf-8")

    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 9

    result = CliRunner().invoke(cli, ["settings", "get", "coms_max_hops"])
    assert result.exit_code == 0, result.output
    assert result.exception is None
    assert json.loads(result.stdout) == {"coms_max_hops": 9}


def test_malformed_global_settings_falls_back_to_default(_isolated_settings: Path) -> None:
    home_pi = Path.home() / ".pi"
    home_pi.mkdir()
    (home_pi / "pi-config-settings.json").write_text('{"desktop_notifications": ', encoding="utf-8")

    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 5

    result = CliRunner().invoke(cli, ["settings", "get", "coms_max_hops"])
    assert result.exit_code == 0, result.output
    assert result.exception is None
    assert json.loads(result.stdout) == {"coms_max_hops": 5}


def test_commented_json_settings_parse_without_commentjson(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`//` and `/* */` comments parse via the stdlib stripper — commentjson/lark never load."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        """{
  // line comment
  "dco": true,
  /* single-line block comment */
  /* multi-line
     block comment */
  "coms_max_hops": 8
}
""",
        encoding="utf-8",
    )
    monkeypatch.setitem(sys.modules, "commentjson", None)
    monkeypatch.setitem(sys.modules, "lark", None)
    monkeypatch.setitem(sys.modules, "lark.exceptions", None)

    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 8
    assert get_setting("dco", cwd=_isolated_settings) is True


def test_deeply_nested_unknown_key_does_not_drop_known_settings(_isolated_settings: Path) -> None:
    """Qodo 61b22974: a 80-level-deep unknown key must not make the CLI drop valid settings."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    nested = '{"a": ' * 80 + "1" + "}" * 80
    (pi_dir / "pi-config-settings.json").write_text(
        f'{{"dco": true, "coms_max_hops": 9, "extra": {nested}}}',
        encoding="utf-8",
    )

    assert get_setting("dco", cwd=_isolated_settings) is True
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 9


def test_retired_settings_keys_are_ignored_without_error(_isolated_settings: Path) -> None:
    """Retired keys (image_model #1447, lsp_*) in existing files must not break reads."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"image_model": "gemini-3-pro-image", "coms_max_hops": 9, "lsp_enabled": True}),
        encoding="utf-8",
    )
    home_pi = Path.home() / ".pi"
    home_pi.mkdir()
    (home_pi / "pi-config-settings.json").write_text(
        json.dumps({"image_model": "gemini-2.5-flash-image", "pidash_port": 19191}),
        encoding="utf-8",
    )

    assert "image_model" not in SETTINGS_KEYS
    all_settings = get_settings((), cwd=_isolated_settings)
    assert "image_model" not in all_settings
    assert "lsp_enabled" not in all_settings
    assert all_settings["coms_max_hops"] == 9
    assert all_settings["pidash_port"] == 19191
    with pytest.raises(ValueError, match="Unknown settings key"):
        get_setting("lsp_enabled", cwd=_isolated_settings)


def test_tool_permissions_parses_valid_flat_and_nested_maps(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    rules = {
        "mcp__*": "ask",
        "fetch_content": {"*": "Deny", "github.com": "ALLOW", "*.example.com": "allow"},
    }
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"tool_permissions": rules}),
        encoding="utf-8",
    )

    assert get_setting("tool_permissions", cwd=_isolated_settings) == {
        "mcp__*": "ask",
        "fetch_content": {"*": "deny", "github.com": "allow", "*.example.com": "allow"},
    }


def test_tool_permissions_invalid_actions_fail_closed_with_warning(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({
            "tool_permissions": {
                "mcp__*": "blcok",
                "fetch_content": {"*": "forbid", "github.com": "allow"},
            }
        }),
        encoding="utf-8",
    )

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        parsed = get_setting("tool_permissions", cwd=_isolated_settings)

    assert parsed == {
        "mcp__*": "deny",
        "fetch_content": {"*": "deny", "github.com": "allow"},
    }
    assert any("tool_permissions_invalid_action_fail_closed" in rec.message for rec in caplog.records)


def test_tool_permissions_non_dict_falls_back_to_empty_default(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"tool_permissions": ["not", "a", "dict"]}),
        encoding="utf-8",
    )

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("tool_permissions", cwd=_isolated_settings) == {}
    assert any("tool_permissions_invalid_type" in rec.message for rec in caplog.records)


def test_tool_permissions_empty_dict_and_all_empty_selectors_return_default(
    _isolated_settings: Path,
) -> None:
    assert settings_commands._parse_tool_permissions({}) == {}
    assert settings_commands._parse_tool_permissions({"   ": "allow"}) is None
    assert get_setting("tool_permissions", cwd=_isolated_settings) == {}


# Int-valued settings share one validation table:
# (key, env var, default, valid values, invalid file values, invalid env values, file_settable).
_INT_SETTINGS = [
    (
        "auto_compact_threshold_pct",
        "PI_AUTO_COMPACT_THRESHOLD_PCT",
        0,
        (0, 20, 75, 99),
        (-1, 1, 19, 100, 50.5, True, "75"),
        ("-1", "1", "19", "100", "50.5", "abc"),
        True,
    ),
    (
        "auto_afk_minutes",
        "PI_AUTO_AFK_MINUTES",
        0,
        (0, 1, 15, 1440),
        (),
        ("-1", "1441", "2.5", "abc"),
        False,
    ),
    (
        "backup_model_failover_cooldown_minutes",
        "PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES",
        10,
        (0, 5, 10, 1440),
        (-1, 1441, 2.5, "abc"),
        ("-1", "1441", "2.5", "abc"),
        True,
    ),
    (
        "job_first_response_timeout_seconds",
        "PI_JOB_FIRST_RESPONSE_TIMEOUT_SECONDS",
        120,
        (0, 30, 3600),
        (-1, 3601, 2.5, "abc"),
        ("-1", "3601", "2.5", "abc"),
        True,
    ),
    (
        "coms_peer_sandbox_pids_limit",
        "PI_COMS_PEER_SANDBOX_PIDS_LIMIT",
        512,
        (64, 1024, 8192),
        (),
        ("0", "63", "8193", "abc"),
        False,
    ),
    (
        "coms_max_concurrent_peers",
        "PI_COMS_MAX_CONCURRENT_PEERS",
        5,
        (0, 1, 12, 32),
        (),
        ("-1", "33", "abc"),
        False,
    ),
]


def _write_project_setting(repo: Path, key: str, value: object) -> None:
    pi_dir = repo / ".pi"
    pi_dir.mkdir(exist_ok=True)
    (pi_dir / "pi-config-settings.json").write_text(json.dumps({key: value}), encoding="utf-8")


@pytest.mark.parametrize(
    ("key", "env_name", "default", "valid", "invalid_env"),
    [(r[0], r[1], r[2], r[3], r[5]) for r in _INT_SETTINGS],
)
def test_int_settings_defaults_and_env_validation(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    key: str,
    env_name: str,
    default: int,
    valid: tuple[int, ...],
    invalid_env: tuple[str, ...],
) -> None:
    assert get_setting(key, cwd=_isolated_settings) == default
    for value in valid:
        monkeypatch.setenv(env_name, str(value))
        assert get_setting(key, cwd=_isolated_settings) == value, f"env {value!r}"
    for raw in invalid_env:
        monkeypatch.setenv(env_name, raw)
        assert get_setting(key, cwd=_isolated_settings) == default, f"env {raw!r}"


@pytest.mark.parametrize(
    ("key", "default", "valid", "invalid_file"),
    [(r[0], r[2], r[3], r[4]) for r in _INT_SETTINGS if r[6]],
)
def test_int_settings_file_validation(
    _isolated_settings: Path,
    key: str,
    default: int,
    valid: tuple[int, ...],
    invalid_file: tuple[object, ...],
) -> None:
    for value in valid:
        _write_project_setting(_isolated_settings, key, value)
        assert get_setting(key, cwd=_isolated_settings) == value, f"file {value!r}"
    for bad in invalid_file:
        _write_project_setting(_isolated_settings, key, bad)
        assert get_setting(key, cwd=_isolated_settings) == default, f"file {bad!r}"


@pytest.mark.parametrize(
    ("key", "default", "valid"),
    [(r[0], r[2], r[3]) for r in _INT_SETTINGS if not r[6]],
)
def test_global_only_int_settings_ignore_project_file(
    _isolated_settings: Path,
    key: str,
    default: int,
    valid: tuple[int, ...],
) -> None:
    # Project files cannot override global_only settings, even with valid values.
    _write_project_setting(_isolated_settings, key, valid[0])
    assert get_setting(key, cwd=_isolated_settings) == default


@pytest.mark.parametrize(
    ("env_raw", "expected"),
    [("4G", "4g"), ("4gb", "4g"), ("4GiB", "4g"), ("8192M", "8192m"), ("512MiB", "512m"), ("128m", "128m")],
)
def test_coms_peer_sandbox_memory_normalizes_valid_env(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
    expected: str,
) -> None:
    monkeypatch.setenv("PI_COMS_PEER_SANDBOX_MEMORY", env_raw)
    assert get_setting("coms_peer_sandbox_memory", cwd=_isolated_settings) == expected


@pytest.mark.parametrize("env_raw", ["banana", "0g", "-4g", "64m", "1024g"])
def test_coms_peer_sandbox_memory_rejects_invalid_env(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
) -> None:
    monkeypatch.setenv("PI_COMS_PEER_SANDBOX_MEMORY", env_raw)
    assert get_setting("coms_peer_sandbox_memory", cwd=_isolated_settings) == "4g"


@pytest.mark.parametrize(
    ("env_raw", "expected"),
    [
        ("anthropic/claude-sonnet-4-5, openai/gpt-4o", ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"]),
        ('["google/gemini-2.5-pro", " openai/gpt-4o "]', ["google/gemini-2.5-pro", "openai/gpt-4o"]),
        ("invalid-entry, google/gemini-2.5-flash", ["google/gemini-2.5-flash"]),
    ],
)
def test_backup_models_env_override_parses_valid_specs(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
    expected: list[str],
) -> None:
    assert get_setting("backup_model_failover_enabled", cwd=_isolated_settings) is False
    assert get_setting("backup_models", cwd=_isolated_settings) == []
    monkeypatch.setenv("PI_BACKUP_MODELS", env_raw)
    assert get_setting("backup_models", cwd=_isolated_settings) == expected


@pytest.mark.parametrize("env_raw", ["invalid-only", '["bad", "no-slash"]', "   "])
def test_backup_models_env_override_falls_back_when_invalid(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
) -> None:
    monkeypatch.setenv("PI_BACKUP_MODELS", env_raw)
    assert get_setting("backup_models", cwd=_isolated_settings) == []


@pytest.mark.parametrize("env_raw", ["tru", "enabled", "yep", "2"])
def test_untrusted_tool_fencing_mistyped_env_warns_and_keeps_default(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    env_raw: str,
) -> None:
    monkeypatch.setenv("PI_UNTRUSTED_TOOL_FENCING", env_raw)
    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        assert get_setting("untrusted_tool_fencing", cwd=_isolated_settings) is True
    assert any("settings_bool_env_invalid" in rec.message for rec in caplog.records)


@pytest.mark.parametrize(
    ("key", "env_name"),
    [
        ("pidash_bind", "PI_PIDASH_BIND"),
        ("pidiff_bind", "PI_PIDIFF_BIND"),
        ("statuspage_bind", "PI_STATUSPAGE_BIND"),
    ],
)
def test_daemon_bind_settings_defaults_validation_and_global_only(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    key: str,
    env_name: str,
) -> None:
    assert SETTINGS_KEYS[key].get("global_only") is True
    assert get_setting(key, cwd=_isolated_settings) == "127.0.0.1"

    # Project file cannot override global_only bind settings
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(json.dumps({key: "0.0.0.0"}), encoding="utf-8")
    assert get_setting(key, cwd=_isolated_settings) == "127.0.0.1"

    # Valid env override works when global file is absent
    monkeypatch.setenv(env_name, "0.0.0.0")
    assert get_setting(key, cwd=_isolated_settings) == "0.0.0.0"

    # Bracketed IPv6 normalizes cleanly
    monkeypatch.setenv(env_name, " [::] ")
    assert get_setting(key, cwd=_isolated_settings) == "::"

    # Invalid env falls back to default
    monkeypatch.setenv(env_name, "not an ip\n0.0.0.0")
    assert get_setting(key, cwd=_isolated_settings) == "127.0.0.1"

    # Valid env override wins over global file (Env > Global > Default)
    monkeypatch.setenv(env_name, "0.0.0.0")
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({key: "100.64.1.2"}), encoding="utf-8")
    assert get_setting(key, cwd=_isolated_settings) == "0.0.0.0"

    # Global file applies when env is unset
    monkeypatch.delenv(env_name, raising=False)
    assert get_setting(key, cwd=_isolated_settings) == "100.64.1.2"


def test_settings_precedence_project_env_global_default(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_port": 19003}), encoding="utf-8")

    # Global file applies over the default when env is unset.
    assert get_setting("pidash_port", cwd=_isolated_settings) == 19003

    # Env overrides global.
    monkeypatch.setenv("PI_PIDASH_PORT", "19002")
    assert get_setting("pidash_port", cwd=_isolated_settings) == 19002

    # Invalid env falls through to the global file.
    monkeypatch.setenv("PI_PIDASH_PORT", "not-a-port")
    assert get_setting("pidash_port", cwd=_isolated_settings) == 19003

    # Project file overrides env.
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_port": 19001}), encoding="utf-8")
    monkeypatch.setenv("PI_PIDASH_PORT", "19002")
    assert get_setting("pidash_port", cwd=_isolated_settings) == 19001


def test_global_only_env_overrides_global_ignoring_project(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_bind": "0.0.0.0"}), encoding="utf-8")
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_bind": "100.64.1.2"}), encoding="utf-8")
    monkeypatch.setenv("PI_PIDASH_BIND", "127.0.0.2")

    assert get_setting("pidash_bind", cwd=_isolated_settings) == "127.0.0.2"


def test_enforce_agent_routing_validation(_isolated_settings: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    assert SETTINGS_KEYS["enforce_agent_routing"]["enum"] == ["off", "overrides", "all"]
    assert get_setting("enforce_agent_routing", cwd=_isolated_settings) == "overrides"
    for mode in ("off", "overrides", "all"):
        monkeypatch.setenv("PI_ENFORCE_AGENT_ROUTING", mode)
        assert get_setting("enforce_agent_routing", cwd=_isolated_settings) == mode
    monkeypatch.setenv("PI_ENFORCE_AGENT_ROUTING", "invalid")
    assert get_setting("enforce_agent_routing", cwd=_isolated_settings) == "overrides"
    _write_project_setting(_isolated_settings, "enforce_agent_routing", "bogus")
    monkeypatch.delenv("PI_ENFORCE_AGENT_ROUTING", raising=False)
    assert get_setting("enforce_agent_routing", cwd=_isolated_settings) == "overrides"


def test_agent_overrides_accepts_valid_and_null_thinking_levels(_isolated_settings: Path) -> None:
    for level in ("off", "minimal", "low", "medium", "high", "xhigh", "max", None):
        _write_project_setting(_isolated_settings, "agent_overrides", {"worker": {"thinking": level}})
        assert get_setting("agent_overrides", cwd=_isolated_settings) == {"worker": {"thinking": level}}


def test_agent_overrides_drops_invalid_thinking_preserving_siblings(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    # Invalid thinking is dropped while siblings survive; an entry left with
    # nothing but invalid thinking disappears entirely.
    _write_project_setting(
        _isolated_settings,
        "agent_overrides",
        {
            "worker": {"provider": "anthropic", "model": "claude-sonnet-4-5", "thinking": "turbo"},
            "only-bad": {"thinking": 123},
        },
    )
    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        result = get_setting("agent_overrides", cwd=_isolated_settings)
    assert result == {"worker": {"provider": "anthropic", "model": "claude-sonnet-4-5"}}
    assert any("agent_overrides_invalid_thinking_dropped" in rec.message for rec in caplog.records)


def test_agent_overrides_supports_independent_e2e_testing_specialists(_isolated_settings: Path) -> None:
    overrides = {
        "e2e-test-planner": {"provider": "anthropic", "model": "claude-opus-4-6", "thinking": "high"},
        "e2e-test-executor": {"provider": "openai", "model": "gpt-5", "thinking": "low"},
    }
    _write_project_setting(_isolated_settings, "agent_overrides", overrides)
    assert get_setting("agent_overrides", cwd=_isolated_settings) == overrides


def test_outside_cwd_access_uses_most_restrictive_wins_precedence(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("PI_OUTSIDE_CWD_ACCESS", raising=False)
    monkeypatch.delenv("PI_CWD_BOUNDARY_MODE", raising=False)
    monkeypatch.delenv("PI_SUBAGENT_CHILD", raising=False)
    global_pi = Path.home() / ".pi"
    global_pi.mkdir(exist_ok=True)
    global_file = global_pi / "pi-config-settings.json"

    global_file.write_text(json.dumps({"outside_cwd_access": "deny"}), encoding="utf-8")
    _write_project_setting(_isolated_settings, "outside_cwd_access", "allow")
    assert get_setting("outside_cwd_access", cwd=_isolated_settings) == "deny"

    global_file.write_text(json.dumps({"outside_cwd_access": "ask"}), encoding="utf-8")
    _write_project_setting(_isolated_settings, "outside_cwd_access", "allow")
    assert get_setting("outside_cwd_access", cwd=_isolated_settings) == "ask"

    global_file.write_text(json.dumps({"outside_cwd_access": "allow"}), encoding="utf-8")
    _write_project_setting(_isolated_settings, "outside_cwd_access", "deny")
    assert get_setting("outside_cwd_access", cwd=_isolated_settings) == "deny"


def test_statuspage_refresh_interval_minutes_validation(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = "statuspage_refresh_interval_minutes"
    env_name = "PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES"
    assert get_setting(key, cwd=_isolated_settings) == 10

    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({key: 0}), encoding="utf-8")
    assert get_setting(key, cwd=_isolated_settings) == 0

    (global_dir / "pi-config-settings.json").write_text(json.dumps({key: -5}), encoding="utf-8")
    assert get_setting(key, cwd=_isolated_settings) == 10

    (global_dir / "pi-config-settings.json").write_text(json.dumps({key: 15}), encoding="utf-8")
    monkeypatch.setenv(env_name, "0")
    assert get_setting(key, cwd=_isolated_settings) == 0
    monkeypatch.setenv(env_name, "-1")
    assert get_setting(key, cwd=_isolated_settings) == 15


def test_statuspage_refresh_interval_minutes_global_only(_isolated_settings: Path) -> None:
    key = "statuspage_refresh_interval_minutes"
    assert SETTINGS_KEYS[key].get("global_only") is True
    _write_project_setting(_isolated_settings, key, 2)
    assert get_setting(key, cwd=_isolated_settings) == 10


def test_discord_ask_delay_minutes_validation(_isolated_settings: Path) -> None:
    key = "discord_ask_delay_minutes"
    assert SETTINGS_KEYS[key].get("global_only") is None
    assert SETTINGS_KEYS[key]["default"] == 1
    assert SETTINGS_KEYS[key]["min"] == 0
    assert SETTINGS_KEYS[key]["max"] == 60
    assert get_setting(key, cwd=_isolated_settings) == 1

    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    for invalid in (-1, 61, 1.5, "bad"):
        (global_dir / "pi-config-settings.json").write_text(json.dumps({key: invalid}), encoding="utf-8")
        assert get_setting(key, cwd=_isolated_settings) == 1


def test_discord_ask_delay_minutes_precedence(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = "discord_ask_delay_minutes"
    env_name = "PI_DISCORD_ASK_DELAY_MINUTES"

    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({key: 5}), encoding="utf-8")
    assert get_setting(key, cwd=_isolated_settings) == 5

    monkeypatch.setenv(env_name, "3")
    assert get_setting(key, cwd=_isolated_settings) == 3

    _write_project_setting(_isolated_settings, key, 0)
    assert get_setting(key, cwd=_isolated_settings) == 0

    _write_project_setting(_isolated_settings, key, 60)
    assert get_setting(key, cwd=_isolated_settings) == 60


@pytest.fixture
def _nested_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Isolated HOME/env for nested-repo inheritance tests using real git root resolution.

    Unlike `_isolated_settings`, `_resolve_repo_root` stays unpatched so nested git
    repos resolve their own root via find_git_root and the bounded ancestor walk runs.
    """
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(Path, "home", lambda: home)
    for env_name in ENV_BY_KEY.values():
        monkeypatch.delenv(env_name, raising=False)
    for extra in (
        "PI_CWD_BOUNDARY_MODE",
        "PI_CWD_BOUNDARY_ROOT",
        "PI_SUBAGENT_CHILD",
        "PI_COMS_SUPERVISED_PEER",
        "GIT_CEILING_DIRECTORIES",
    ):
        monkeypatch.delenv(extra, raising=False)
    return tmp_path


def _init_repo(repo: Path) -> None:
    """Real `git init` so nested repos resolve their own root instead of the parent's."""
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main", str(repo)], check=True, capture_output=True)


def _write_project_settings(repo: Path, settings: dict[str, object]) -> None:
    pi_dir = repo / ".pi"
    pi_dir.mkdir(parents=True, exist_ok=True)
    (pi_dir / "pi-config-settings.json").write_text(json.dumps(settings), encoding="utf-8")


def test_nested_repo_inherits_multiple_parent_project_settings(
    _nested_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(
        parent,
        {
            "allow_push_to_protected_branches": True,
            "dco": True,
            "use_worktrees": True,
            "commit_trailer": "Co-authored-by",
        },
    )
    nested = parent / "services" / "app"
    _init_repo(nested)

    expected = {
        "allow_push_to_protected_branches": True,
        "dco": True,
        "use_worktrees": True,
        "commit_trailer": "Co-authored-by",
    }
    for key, value in expected.items():
        assert get_setting(key, cwd=nested) == value
    assert get_settings(tuple(expected), cwd=nested) == expected

    monkeypatch.chdir(nested)
    result = CliRunner().invoke(cli, ["settings", "get", *expected])
    assert result.exit_code == 0
    assert json.loads(result.stdout) == expected


def test_nested_repo_precedence_nearest_wins(_nested_settings: Path) -> None:
    grandparent = _nested_settings / "grandparent"
    _init_repo(grandparent)
    _write_project_settings(grandparent, {"dco": True, "use_worktrees": True, "commit_trailer": "GP-Trailer"})

    parent = grandparent / "parent"
    _init_repo(parent)
    _write_project_settings(
        parent,
        {"dco": True, "allow_push_to_protected_branches": True, "commit_trailer": "Parent-Trailer"},
    )

    nested = parent / "nested"
    _init_repo(nested)
    _write_project_settings(nested, {"dco": False})

    # nested beats parent (dco), parent beats grandparent (commit_trailer)
    assert get_setting("dco", cwd=nested) is False
    assert get_setting("commit_trailer", cwd=nested) == "Parent-Trailer"
    assert get_setting("allow_push_to_protected_branches", cwd=nested) is True
    assert get_setting("use_worktrees", cwd=nested) is True


def test_nested_repo_explicit_false_overrides_parent_true(_nested_settings: Path) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {"allow_push_to_protected_branches": True})
    nested = parent / "nested"
    _init_repo(nested)
    _write_project_settings(nested, {"allow_push_to_protected_branches": False})
    assert get_setting("allow_push_to_protected_branches", cwd=nested) is False


def test_nested_repo_outside_cwd_access_most_restrictive_wins(_nested_settings: Path) -> None:
    grandparent = _nested_settings / "grandparent"
    _init_repo(grandparent)
    _write_project_settings(grandparent, {"outside_cwd_access": "deny"})
    parent = grandparent / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {"outside_cwd_access": "ask"})
    nested = parent / "nested"
    _init_repo(nested)
    _write_project_settings(nested, {"outside_cwd_access": "allow"})
    assert get_setting("outside_cwd_access", cwd=nested) == "deny"

    # Global "deny" beats weaker ancestor layers "ask"/"allow"
    global_pi = Path.home() / ".pi"
    global_pi.mkdir(parents=True, exist_ok=True)
    (global_pi / "pi-config-settings.json").write_text(json.dumps({"outside_cwd_access": "deny"}), encoding="utf-8")
    parent2 = _nested_settings / "parent2"
    _init_repo(parent2)
    _write_project_settings(parent2, {"outside_cwd_access": "ask"})
    nested2 = parent2 / "nested"
    _init_repo(nested2)
    _write_project_settings(nested2, {"outside_cwd_access": "allow"})
    assert get_setting("outside_cwd_access", cwd=nested2) == "deny"


def test_nested_repo_ignores_global_only_keys_in_ancestors(_nested_settings: Path) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {"coms_peer_sandbox": "podman", "auto_afk_minutes": 15, "dco": True})
    nested = parent / "nested"
    _init_repo(nested)
    # Ancestor global_only keys are skipped; non-global-only keys still inherit
    assert get_setting("coms_peer_sandbox", cwd=nested) == "off"
    assert get_setting("auto_afk_minutes", cwd=nested) == 0
    assert get_setting("dco", cwd=nested) is True


def test_nested_repo_stops_at_dot_pi_boundary(_nested_settings: Path) -> None:
    enclosing = _nested_settings / "enclosing"
    _init_repo(enclosing)
    _write_project_settings(enclosing, {"allow_push_to_protected_branches": True, "dco": True})

    for nested in (
        enclosing / ".pi" / "tmp" / "run-1" / "subrepo",
        enclosing / ".pi" / "sandboxes" / "peer-1" / "workspace",
    ):
        _init_repo(nested)
        assert get_setting("allow_push_to_protected_branches", cwd=nested) is False
        assert get_setting("dco", cwd=nested) is False


def test_nested_repo_never_treats_home_as_project_layer(
    _nested_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    global_pi = Path.home() / ".pi"
    global_pi.mkdir(parents=True, exist_ok=True)
    (global_pi / "pi-config-settings.json").write_text(json.dumps({"dco": True}), encoding="utf-8")
    repo = Path.home() / "my-repo"
    _init_repo(repo)

    # If $HOME were a project layer, its true would beat env false
    monkeypatch.setenv("PI_DCO", "false")
    assert get_setting("dco", cwd=repo) is False
    # Without env, the global file still applies
    monkeypatch.delenv("PI_DCO")
    assert get_setting("dco", cwd=repo) is True


def test_nested_repo_stops_before_real_os_passwd_home_when_home_overridden(
    _nested_settings: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    try:
        import pwd

        real_home_raw = pwd.getpwuid(os.getuid()).pw_dir
    except (ImportError, AttributeError, KeyError, OSError):
        pytest.skip("OS passwd home lookup unavailable on this platform/container")

    real_home = Path(os.path.realpath(real_home_raw))
    if real_home == real_home.parent:
        pytest.skip("OS passwd home is filesystem root")
    tmp_home = tmp_path / "tmp-home"
    tmp_home.mkdir()
    monkeypatch.setenv("HOME", str(tmp_home))
    monkeypatch.setattr(Path, "home", lambda: tmp_home)

    synthetic_parent = real_home / "pi-issue-1951-nonexistent-parent"
    synthetic_repo = synthetic_parent / "repo"
    roots = settings_commands._resolve_project_settings_roots(cwd=synthetic_repo)
    resolved_strs = [os.path.realpath(r) for r in roots]
    assert str(real_home) not in resolved_strs
    assert resolved_strs == [os.path.realpath(synthetic_repo), os.path.realpath(synthetic_parent)]
    assert settings_commands._resolve_project_settings_roots(cwd=real_home) == []


def test_nested_repo_never_loads_passwd_home_settings_when_home_overridden(
    _nested_settings: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pwd = pytest.importorskip("pwd")
    from types import SimpleNamespace

    fake_real_home = tmp_path / "real-home"
    fake_tmp_home = tmp_path / "tmp-home"
    fake_tmp_home.mkdir()
    _write_project_settings(fake_real_home, {"dco": True, "allow_push_to_protected_branches": True})

    repo = fake_real_home / "git" / "my-repo"
    _init_repo(repo)

    monkeypatch.setenv("HOME", str(fake_tmp_home))
    monkeypatch.setattr(Path, "home", lambda: fake_tmp_home)
    monkeypatch.setattr(pwd, "getpwuid", lambda _uid: SimpleNamespace(pw_dir=str(fake_real_home)))

    roots = settings_commands._resolve_project_settings_roots(cwd=repo)
    assert os.path.realpath(fake_real_home) not in [os.path.realpath(r) for r in roots]
    assert get_setting("dco", cwd=repo) is False
    assert get_setting("allow_push_to_protected_branches", cwd=repo) is False


def test_collect_home_stop_dirs_handles_missing_passwd_entry(
    _nested_settings: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pwd = pytest.importorskip("pwd")
    fake_home = tmp_path / "no-passwd-home"
    fake_home.mkdir()
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setattr(Path, "home", lambda: fake_home)

    def _missing_uid(uid: int) -> object:
        raise KeyError(uid)

    monkeypatch.setattr(pwd, "getpwuid", _missing_uid)
    monkeypatch.setattr(settings_commands, "_PASSWD_HOME_LOOKUP_LOGGED", False)

    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        stops_first = settings_commands._collect_home_stop_dirs()
        stops_second = settings_commands._collect_home_stop_dirs()

    assert os.path.realpath(fake_home) in stops_first
    assert os.path.realpath(fake_home) in stops_second
    assert settings_commands._PASSWD_HOME_LOOKUP_LOGGED is True
    passwd_warnings = [rec for rec in caplog.records if "passwd_home_lookup_failed" in rec.getMessage()]
    assert len(passwd_warnings) == 1
    assert passwd_warnings[0].levelno == logging.WARNING


def test_nested_repo_stops_at_tmpdir_boundary(_nested_settings: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    custom_tmp = _nested_settings / "custom-tmp"
    _write_project_settings(custom_tmp, {"dco": True})
    repo = custom_tmp / "subrepo"
    _init_repo(repo)
    monkeypatch.setenv("TMPDIR", str(custom_tmp))
    assert get_setting("dco", cwd=repo) is False


def test_nested_repo_stops_at_git_ceiling_directories(
    _nested_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {"dco": True, "allow_push_to_protected_branches": True})
    nested = parent / "nested"
    _init_repo(nested)

    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(parent))
    assert get_setting("dco", cwd=nested) is False
    assert get_setting("allow_push_to_protected_branches", cwd=nested) is False


def test_nested_repo_rejects_symlink_escape(_nested_settings: Path) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {"allow_push_to_protected_branches": True, "dco": True})
    external = _nested_settings / "external"
    _init_repo(external)
    link = parent / "escape-link"
    link.symlink_to(external, target_is_directory=True)

    assert get_setting("allow_push_to_protected_branches", cwd=link) is False
    assert get_setting("dco", cwd=link) is False


def test_plain_nested_folders_walk_bottom_to_top(_nested_settings: Path) -> None:
    folder_x = _nested_settings / "X"
    folder_x.mkdir()
    _write_project_settings(
        folder_x,
        {
            "allow_push_to_protected_branches": True,
            "dco": True,
            "commit_trailer": "X-Trailer",
            "advisor_enabled": True,
            "log_coms": "debug",
        },
    )

    folder_y = folder_x / "Y"
    folder_y.mkdir()
    _write_project_settings(
        folder_y,
        {
            "dco": False,
            "commit_trailer": "Y-Trailer",
            "log_coms": "warn",
        },
    )

    folder_z = folder_x / "Z"
    folder_z.mkdir()

    # Running in Y: Y's keys win, unset keys fall back to X.
    assert get_setting("dco", cwd=folder_y) is False
    assert get_setting("commit_trailer", cwd=folder_y) == "Y-Trailer"
    assert get_setting("log_coms", cwd=folder_y) == "warn"
    assert get_setting("allow_push_to_protected_branches", cwd=folder_y) is True
    assert get_setting("advisor_enabled", cwd=folder_y) is True

    # Running in Z (no settings): inherits X's git and non-git settings.
    assert get_setting("allow_push_to_protected_branches", cwd=folder_z) is True
    assert get_setting("dco", cwd=folder_z) is True
    assert get_setting("commit_trailer", cwd=folder_z) == "X-Trailer"
    assert get_setting("advisor_enabled", cwd=folder_z) is True
    assert get_setting("log_coms", cwd=folder_z) == "debug"


def test_out_of_tree_linked_worktree_inherits_main_checkout(_nested_settings: Path) -> None:
    main_repo = _nested_settings / "main-repo"
    worktree = _nested_settings / "linked-wt"
    _init_repo(main_repo)
    _write_project_settings(main_repo, {"dco": True, "advisor_enabled": True})
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "feat/wt", str(worktree)],
        cwd=main_repo,
        check=True,
        capture_output=True,
    )

    wt_sub = worktree / "src"
    wt_sub.mkdir()
    assert get_setting("dco", cwd=wt_sub) is True
    assert get_setting("advisor_enabled", cwd=wt_sub) is True

    _write_project_settings(worktree, {"dco": False})
    assert get_setting("dco", cwd=wt_sub) is False
    assert get_setting("advisor_enabled", cwd=wt_sub) is True


def test_posix_temp_stop_matches_node_os_tmpdir_precedence(
    _nested_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if os.name == "nt":
        pytest.skip("POSIX-only temp precedence parity test")
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {"dco": True})
    nested = parent / "nested"
    _init_repo(nested)

    # Node os.tmpdir() on POSIX checks TMPDIR -> TMP -> TEMP -> /tmp.
    # 1) When TMPDIR is set to outer dir, TEMP pointing at parent does NOT stop walk-up.
    monkeypatch.setenv("TMPDIR", str(_nested_settings))
    monkeypatch.setenv("TEMP", str(parent))
    assert get_setting("dco", cwd=nested) is True

    # 2) When TMPDIR is unset and TMP is set to outer dir, TMP wins over TEMP.
    monkeypatch.delenv("TMPDIR", raising=False)
    monkeypatch.setenv("TMP", str(_nested_settings))
    monkeypatch.setenv("TEMP", str(parent))
    assert get_setting("dco", cwd=nested) is True

    # 3) When both TMPDIR and TMP are unset, TEMP selects the temp root and stops walk-up.
    monkeypatch.delenv("TMP", raising=False)
    monkeypatch.setenv("TEMP", str(parent))
    assert get_setting("dco", cwd=nested) is False


def _setup_submodule_repo(base: Path) -> tuple[Path, Path, Path]:
    git_commit = [
        "git",
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "init",
    ]
    sub_src = base / "sub-src"
    _init_repo(sub_src)
    subprocess.run(git_commit, cwd=sub_src, check=True, capture_output=True)
    super_repo = base / "super"
    _init_repo(super_repo)
    subprocess.run(git_commit, cwd=super_repo, check=True, capture_output=True)
    subprocess.run(
        ["git", "-c", "protocol.file.allow=always", "submodule", "add", "-q", str(sub_src), "vendor/sub"],
        cwd=super_repo,
        check=True,
        capture_output=True,
    )
    sub_checkout = super_repo / "vendor" / "sub"
    sub_common = super_repo / ".git" / "modules" / "vendor" / "sub"
    return super_repo, sub_checkout, sub_common


def test_python_find_git_root_resolves_submodule_checkout(_nested_settings: Path) -> None:
    from myk_pi_tools.utils import find_git_root

    _, sub_checkout, _ = _setup_submodule_repo(_nested_settings)
    assert os.path.realpath(find_git_root(sub_checkout)) == os.path.realpath(sub_checkout)


def test_python_find_git_root_shares_primary_checkout_for_submodule_worktree(_nested_settings: Path) -> None:
    from myk_pi_tools.utils import find_git_root

    _, sub_checkout, _ = _setup_submodule_repo(_nested_settings)
    _write_project_settings(sub_checkout, {"dco": True})
    sub_wt = _nested_settings / "sub-wt"
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "feat/py-subwt", str(sub_wt)],
        cwd=sub_checkout,
        check=True,
        capture_output=True,
    )
    assert os.path.realpath(find_git_root(sub_wt)) == os.path.realpath(sub_checkout)
    assert get_setting("dco", cwd=sub_wt) is True


def test_python_find_git_root_honors_submodule_config_worktree_when_enabled(_nested_settings: Path) -> None:
    from myk_pi_tools.utils import find_git_root

    _, sub_checkout, sub_common = _setup_submodule_repo(_nested_settings)
    current_wt = subprocess.run(
        ["git", "config", "--file", str(sub_common / "config"), "--get", "core.worktree"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    subprocess.run(
        ["git", "config", "--file", str(sub_common / "config"), "extensions.worktreeConfig", "yes"],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "config", "--file", str(sub_common / "config"), "--unset", "core.worktree"],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "config", "--file", str(sub_common / "config.worktree"), "core.worktree", current_wt],
        check=True,
        capture_output=True,
    )
    sub_wt = _nested_settings / "sub-wt-cfg"
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "feat/py-wtcfg", str(sub_wt)],
        cwd=sub_checkout,
        check=True,
        capture_output=True,
    )
    assert os.path.realpath(find_git_root(sub_wt)) == os.path.realpath(sub_checkout)


def test_python_find_git_root_ignores_stale_submodule_config_worktree_when_disabled(_nested_settings: Path) -> None:
    from myk_pi_tools.utils import find_git_root

    _, sub_checkout, sub_common = _setup_submodule_repo(_nested_settings)
    current_wt = subprocess.run(
        ["git", "config", "--file", str(sub_common / "config"), "--get", "core.worktree"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    subprocess.run(
        ["git", "config", "--file", str(sub_common / "config"), "extensions.worktreeConfig", "false"],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "config", "--file", str(sub_common / "config"), "core.worktree", current_wt],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "config", "--file", str(sub_common / "config.worktree"), "core.worktree", "/nonexistent/stale"],
        check=True,
        capture_output=True,
    )
    sub_wt = _nested_settings / "sub-wt-cfg-off"
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "feat/py-wtcfg-off", str(sub_wt)],
        cwd=sub_checkout,
        check=True,
        capture_output=True,
    )
    assert os.path.realpath(find_git_root(sub_wt)) == os.path.realpath(sub_checkout)


def test_python_submodule_primary_checkout_falls_back_to_show_toplevel(_nested_settings: Path) -> None:
    from myk_pi_tools.utils import _resolve_submodule_primary_checkout

    _, sub_checkout, sub_common = _setup_submodule_repo(_nested_settings)
    subprocess.run(
        ["git", "config", "--file", str(sub_common / "config"), "--unset", "core.worktree"],
        check=True,
        capture_output=True,
    )
    fallback_root = _resolve_submodule_primary_checkout(sub_common, str(sub_checkout))
    assert fallback_root is not None
    assert os.path.realpath(fallback_root) == os.path.realpath(sub_checkout)


def test_ordinary_repo_subfolder_migrates_own_repo_legacy_jsonc(_nested_settings: Path) -> None:
    repo = _nested_settings / "repo"
    _init_repo(repo)
    repo_pi = repo / ".pi"
    repo_pi.mkdir()
    (repo_pi / "pi-config-settings.jsonc").write_text('{"dco": true}\n', encoding="utf-8")

    sub = repo / "src" / "pkg"
    sub.mkdir(parents=True)
    assert get_setting("dco", cwd=sub) is True
    assert (repo_pi / "pi-config-settings.json").exists()


def test_ancestor_read_does_not_migrate_parent_legacy_jsonc(_nested_settings: Path) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    parent_pi = parent / ".pi"
    parent_pi.mkdir()
    legacy = parent_pi / "pi-config-settings.jsonc"
    legacy.write_text('{"dco": true}\n', encoding="utf-8")

    nested = parent / "nested"
    _init_repo(nested)

    assert get_setting("dco", cwd=nested) is False
    assert legacy.exists()
    assert not (parent_pi / "pi-config-settings.json").exists()


def test_worktree_inside_dot_pi_sandbox_does_not_inherit_outside_main_checkout(_nested_settings: Path) -> None:
    main_repo = _nested_settings / "main-repo"
    _init_repo(main_repo)
    _write_project_settings(main_repo, {"dco": True, "allow_push_to_protected_branches": True})

    sandbox_wt = _nested_settings / "host" / ".pi" / "sandboxes" / "peer-1" / "wt"
    sandbox_wt.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "feat/sb", str(sandbox_wt)],
        cwd=main_repo,
        check=True,
        capture_output=True,
    )

    assert get_setting("dco", cwd=sandbox_wt) is False
    assert get_setting("allow_push_to_protected_branches", cwd=sandbox_wt) is False


def test_starting_directly_at_tmpdir_or_ceiling_does_not_load_stop_settings(
    _nested_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stop_dir = _nested_settings / "stop-dir"
    _write_project_settings(stop_dir, {"dco": True})

    monkeypatch.setenv("TMPDIR", str(stop_dir))
    assert get_setting("dco", cwd=stop_dir) is False

    monkeypatch.delenv("TMPDIR")
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(stop_dir))
    assert get_setting("dco", cwd=stop_dir) is False


def test_ancestor_inheritance_emits_debug_log(
    _nested_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {"dco": True, "outside_cwd_access": "deny"})
    nested = parent / "nested"
    _init_repo(nested)

    with caplog.at_level(logging.DEBUG, logger="myk_pi_tools.settings.commands"):
        assert get_setting("dco", cwd=nested) is True
        assert get_setting("outside_cwd_access", cwd=nested) == "deny"

    messages = [r.getMessage() for r in caplog.records if r.levelno == logging.DEBUG]
    assert any("setting_inherited_from_ancestor key=dco" in m for m in messages)
    assert any("setting_inherited_from_ancestor key=outside_cwd_access" in m for m in messages)


# --- Issue #1866: unioned security lists (TS `resolveUnionedSecurityList` parity) ---

_UNIONED_KEYS = tuple(sorted(_UNIONED_SECURITY_LIST_KEYS))
_TRUST_GATED_KEYS = (
    "outside_cwd_allowlist",
    "outside_symlinks_cwd_allowlist",
    "dangerous_command_allowlist",
)


def _clean_git_env() -> dict[str, str]:
    """Git env with ambient GIT_* config removed so repo state is fully controlled by the test."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        GIT_CONFIG_GLOBAL="/dev/null",
        GIT_CONFIG_SYSTEM="/dev/null",
        GIT_AUTHOR_NAME="Test",
        GIT_AUTHOR_EMAIL="test@example.com",
        GIT_COMMITTER_NAME="Test",
        GIT_COMMITTER_EMAIL="test@example.com",
    )
    return env


def _git_init_clean(repo: Path) -> None:
    """Real `git init` with a clean git env; the project settings file stays untracked."""
    subprocess.run(
        ["git", "init", "-q", "-b", "main", str(repo)],
        check=True,
        capture_output=True,
        env=_clean_git_env(),
    )


def _write_global_settings(home: Path, settings: dict[str, object]) -> None:
    global_pi = home / ".pi"
    global_pi.mkdir(parents=True, exist_ok=True)
    (global_pi / "pi-config-settings.json").write_text(json.dumps(settings), encoding="utf-8")


@pytest.mark.parametrize("key", _UNIONED_KEYS)
def test_unioned_security_list_unions_global_then_untracked_project(
    key: str,
    _isolated_settings: Path,
    tmp_path: Path,
) -> None:
    """Global entries first, then untracked project entries, deduplicated (Issue #1866)."""
    _git_init_clean(_isolated_settings)
    _write_global_settings(tmp_path / "home", {key: ["/global-first", "/shared"]})
    _write_project_settings(_isolated_settings, {key: ["/project-only", "/shared"]})
    assert get_setting(key, cwd=_isolated_settings) == ["/global-first", "/shared", "/project-only"]


@pytest.mark.parametrize(
    ("key", "expected"),
    [
        ("outside_cwd_allowlist", ["/entry"]),
        ("outside_symlinks_cwd_allowlist", ["/entry"]),
        ("restricted_folders", ["/entry"]),
        # dangerous_command_allowlist preserves raw entries: only truly empty strings are dropped.
        ("dangerous_command_allowlist", ["  /entry  ", "   "]),
    ],
)
def test_unioned_security_list_trims_all_but_dangerous_commands(
    key: str,
    expected: list[str],
    _isolated_settings: Path,
) -> None:
    _git_init_clean(_isolated_settings)
    _write_project_settings(_isolated_settings, {key: ["  /entry  ", "", "   "]})
    assert get_setting(key, cwd=_isolated_settings) == expected


@pytest.mark.parametrize(
    ("key", "expected"),
    [
        ("outside_cwd_allowlist", ["/global-first", "/shared"]),
        ("outside_symlinks_cwd_allowlist", ["/global-first", "/shared"]),
        ("dangerous_command_allowlist", ["/global-first", "/shared"]),
        # restricted_folders unions global + tracked project entries unconditionally.
        ("restricted_folders", ["/global-first", "/shared", "/project-only"]),
    ],
)
def test_unioned_security_list_tracked_project_excluded_except_restricted_folders(
    key: str,
    expected: list[str],
    _isolated_settings: Path,
    tmp_path: Path,
) -> None:
    _git_init_clean(_isolated_settings)
    _write_global_settings(tmp_path / "home", {key: ["/global-first", "/shared"]})
    _write_project_settings(_isolated_settings, {key: ["/project-only", "/shared"]})
    settings_file = _isolated_settings / ".pi" / "pi-config-settings.json"
    subprocess.run(
        ["git", "-C", str(_isolated_settings), "add", "-f", "--", str(settings_file)],
        check=True,
        capture_output=True,
        env=_clean_git_env(),
    )
    assert get_setting(key, cwd=_isolated_settings) == expected


@pytest.mark.parametrize("key", _TRUST_GATED_KEYS)
def test_unioned_security_list_symlinked_pi_dir_fails_closed(
    key: str,
    _isolated_settings: Path,
    tmp_path: Path,
) -> None:
    _write_global_settings(tmp_path / "home", {key: ["/global-first"]})
    outside_pi = tmp_path / "outside-pi"
    outside_pi.mkdir()
    (outside_pi / "pi-config-settings.json").write_text(json.dumps({key: ["/outside"]}), encoding="utf-8")
    (_isolated_settings / ".pi").symlink_to(outside_pi, target_is_directory=True)
    assert get_setting(key, cwd=_isolated_settings) == ["/global-first"]


@pytest.mark.parametrize("key", _TRUST_GATED_KEYS)
def test_unioned_security_list_symlinked_settings_file_fails_closed(
    key: str,
    _isolated_settings: Path,
    tmp_path: Path,
) -> None:
    _write_global_settings(tmp_path / "home", {key: ["/global-first"]})
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    outside = tmp_path / "outside-settings.json"
    outside.write_text(json.dumps({key: ["/outside"]}), encoding="utf-8")
    (pi_dir / "pi-config-settings.json").symlink_to(outside)
    assert get_setting(key, cwd=_isolated_settings) == ["/global-first"]


def test_empty_project_restricted_folders_keeps_global_entries(_isolated_settings: Path, tmp_path: Path) -> None:
    _write_global_settings(tmp_path / "home", {"restricted_folders": ["/global-first"]})
    _write_project_settings(_isolated_settings, {"restricted_folders": []})
    assert get_setting("restricted_folders", cwd=_isolated_settings) == ["/global-first"]


@pytest.mark.parametrize("key", _UNIONED_KEYS)
def test_nested_repo_does_not_inherit_parent_unioned_security_lists(key: str, _nested_settings: Path) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {key: ["/parent-only"]})
    nested = parent / "services" / "app"
    _init_repo(nested)
    assert get_setting(key, cwd=nested) == []
