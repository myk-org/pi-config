"""Tests for myk_pi_tools.settings.commands."""

from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
from pathlib import Path

import pytest

from myk_pi_tools.settings import commands as settings_commands
from myk_pi_tools.settings.commands import (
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
    return repo


def test_get_settings_all_keys_return_values(_isolated_settings: Path) -> None:
    result = get_settings(())
    assert set(result.keys()) == set(SETTINGS_KEYS.keys())
    assert all(v is not None for v in result.values())


def test_get_settings_specific_keys(_isolated_settings: Path) -> None:
    result = get_settings(("dco", "commit_trailer"))
    assert result == {"dco": False, "commit_trailer": False}


def test_get_settings_unknown_key_raises(_isolated_settings: Path) -> None:
    with pytest.raises(ValueError, match="Unknown settings key"):
        get_settings(("nonexistent",))


def test_get_settings_defaults_match_keys_file(_isolated_settings: Path) -> None:
    expected = json.loads(_KEYS_FILE.read_text(encoding="utf-8"))
    result = get_settings(())
    for key, meta in expected.items():
        assert result[key] == meta["default"], f"default mismatch for {key}"


def test_get_setting_unknown_key_raises(_isolated_settings: Path) -> None:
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


def test_migrated_file_is_resolved_afterwards(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / LEGACY_SETTINGS_FILENAME).write_text(
        json.dumps({"internal_operations_model": "from-jsonc"}), encoding="utf-8"
    )

    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-jsonc"
    # Second read resolves the migrated `.json` (the legacy file is gone).
    assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-jsonc"
    assert not (pi_dir / LEGACY_SETTINGS_FILENAME).exists()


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


def test_successful_migration_is_logged_at_info(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / LEGACY_SETTINGS_FILENAME).write_text(
        json.dumps({"internal_operations_model": "from-jsonc"}), encoding="utf-8"
    )

    with caplog.at_level(logging.INFO, logger="myk_pi_tools.settings.commands"):
        assert get_setting("internal_operations_model", cwd=_isolated_settings) == "from-jsonc"

    records = [r for r in caplog.records if "settings_legacy_jsonc_migrated" in r.getMessage()]
    assert records, caplog.text
    assert all(r.levelno == logging.INFO for r in records)


def test_int_env_strict_parsing_rejects_malformed(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PI_COMS_MAX_HOPS", "10abc")
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 5


def test_int_env_accepts_valid_integer(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PI_COMS_MAX_HOPS", "15")
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 15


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


def test_get_settings_resolves_repo_root_once(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, _, counts, _ = _setup_counting_settings_reads(_isolated_settings, monkeypatch)

    result = get_settings((), cwd=_isolated_settings)

    assert len(result) == len(SETTINGS_KEYS) >= 80
    assert counts["root_calls"] == 1


def test_get_settings_reads_each_file_once(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project_file, global_file, _, read_paths = _setup_counting_settings_reads(_isolated_settings, monkeypatch)

    get_settings((), cwd=_isolated_settings)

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

    result = get_settings(("internal_operations_model", "coms_max_hops"), cwd=_isolated_settings)
    assert result == {"internal_operations_model": "https://example.com/plain", "coms_max_hops": 9}


def test_commented_json_settings_fall_back_to_commentjson(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        '{\n  // comment triggers commentjson fallback\n  "coms_max_hops": 8\n}\n',
        encoding="utf-8",
    )
    monkeypatch.delitem(sys.modules, "commentjson", raising=False)

    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 8
    assert "commentjson" in sys.modules


def test_legacy_image_model_key_is_ignored_without_error(_isolated_settings: Path) -> None:
    """Retired image_model entries in existing settings files must not break reads (#1447)."""
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"image_model": "gemini-3-pro-image", "coms_max_hops": 9}),
        encoding="utf-8",
    )
    home_pi = Path.home() / ".pi"
    home_pi.mkdir()
    (home_pi / "pi-config-settings.json").write_text(
        json.dumps({"image_model": "gemini-2.5-flash-image", "pidash_port": 19191}),
        encoding="utf-8",
    )

    assert "image_model" not in SETTINGS_KEYS
    assert get_setting("coms_max_hops", cwd=_isolated_settings) == 9
    assert get_setting("pidash_port", cwd=_isolated_settings) == 19191
    all_settings = get_settings((), cwd=_isolated_settings)
    assert "image_model" not in all_settings
    assert all_settings["coms_max_hops"] == 9


def test_stale_lsp_settings_keys_are_silently_ignored(
    _isolated_settings: Path,
) -> None:
    global_pi = Path.home() / ".pi"
    global_pi.mkdir(parents=True, exist_ok=True)
    (global_pi / "pi-config-settings.json").write_text(
        json.dumps({
            "coms_max_hops": 7,
            "lsp_enabled": True,
            "lsp_servers": {"rust": {"command": "rust-analyzer", "args": [], "extensions": [".rs"]}},
        }),
        encoding="utf-8",
    )
    project_pi = _isolated_settings / ".pi"
    project_pi.mkdir()
    (project_pi / "pi-config-settings.json").write_text(
        json.dumps({
            "dco": True,
            "lsp_enabled": True,
            "lsp_servers": {"go": {"command": "gopls", "extensions": [".go"]}},
        }),
        encoding="utf-8",
    )

    all_settings = get_settings([], cwd=_isolated_settings)
    assert "lsp_enabled" not in all_settings
    assert "lsp_servers" not in all_settings
    assert all_settings["coms_max_hops"] == 7
    assert all_settings["dco"] is True
    with pytest.raises(ValueError, match="Unknown settings key"):
        get_setting("lsp_enabled", cwd=_isolated_settings)
    with pytest.raises(ValueError, match="Unknown settings key"):
        get_setting("lsp_servers", cwd=_isolated_settings)


def test_tool_permissions_parses_valid_flat_and_nested_maps(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir()
    rules = {
        "mcp__*": "ask",
        "fetch_content": {"*": "Deny", "github.com": "ALLOW", "*.redhat.com": "allow"},
    }
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"tool_permissions": rules}),
        encoding="utf-8",
    )

    assert get_setting("tool_permissions", cwd=_isolated_settings) == {
        "mcp__*": "ask",
        "fetch_content": {"*": "deny", "github.com": "allow", "*.redhat.com": "allow"},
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


def test_auto_compact_threshold_pct_default_is_zero(_isolated_settings: Path) -> None:
    assert get_setting("auto_compact_threshold_pct", cwd=_isolated_settings) == 0


@pytest.mark.parametrize("valid_value", [0, 20, 75, 99])
def test_auto_compact_threshold_pct_accepts_valid_file_values(
    _isolated_settings: Path,
    valid_value: int,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir(exist_ok=True)
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"auto_compact_threshold_pct": valid_value}),
        encoding="utf-8",
    )
    assert get_setting("auto_compact_threshold_pct", cwd=_isolated_settings) == valid_value


@pytest.mark.parametrize("invalid_value", [-1, 1, 19, 100, 50.5, True, "75"])
def test_auto_compact_threshold_pct_rejects_invalid_file_values(
    _isolated_settings: Path,
    invalid_value: object,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir(exist_ok=True)
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"auto_compact_threshold_pct": invalid_value}),
        encoding="utf-8",
    )
    assert get_setting("auto_compact_threshold_pct", cwd=_isolated_settings) == 0


@pytest.mark.parametrize(("env_raw", "expected"), [("0", 0), ("20", 20), ("85", 85), ("99", 99)])
def test_auto_compact_threshold_pct_env_override(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
    expected: int,
) -> None:
    monkeypatch.setenv("PI_AUTO_COMPACT_THRESHOLD_PCT", env_raw)
    assert get_setting("auto_compact_threshold_pct", cwd=_isolated_settings) == expected


@pytest.mark.parametrize("env_raw", ["-1", "1", "19", "100", "50.5", "abc"])
def test_auto_compact_threshold_pct_rejects_invalid_env_values(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
) -> None:
    monkeypatch.setenv("PI_AUTO_COMPACT_THRESHOLD_PCT", env_raw)
    assert get_setting("auto_compact_threshold_pct", cwd=_isolated_settings) == 0


def test_auto_afk_minutes_default_is_zero(_isolated_settings: Path) -> None:
    assert get_setting("auto_afk_minutes", cwd=_isolated_settings) == 0


@pytest.mark.parametrize("valid_value", [0, 1, 15, 1440])
def test_auto_afk_minutes_accepts_valid_file_values(
    _isolated_settings: Path,
    valid_value: int,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir(exist_ok=True)
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"auto_afk_minutes": valid_value}),
        encoding="utf-8",
    )
    assert get_setting("auto_afk_minutes", cwd=_isolated_settings) == valid_value


@pytest.mark.parametrize("invalid_value", [-1, 1441, 2.5, True, "10"])
def test_auto_afk_minutes_rejects_invalid_file_values(
    _isolated_settings: Path,
    invalid_value: object,
) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir(exist_ok=True)
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"auto_afk_minutes": invalid_value}),
        encoding="utf-8",
    )
    assert get_setting("auto_afk_minutes", cwd=_isolated_settings) == 0


@pytest.mark.parametrize(("env_raw", "expected"), [("0", 0), ("5", 5), ("1440", 1440)])
def test_auto_afk_minutes_env_override(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
    expected: int,
) -> None:
    monkeypatch.setenv("PI_AUTO_AFK_MINUTES", env_raw)
    assert get_setting("auto_afk_minutes", cwd=_isolated_settings) == expected


@pytest.mark.parametrize("env_raw", ["-1", "1441", "2.5", "abc"])
def test_auto_afk_minutes_rejects_invalid_env_values(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
) -> None:
    monkeypatch.setenv("PI_AUTO_AFK_MINUTES", env_raw)
    assert get_setting("auto_afk_minutes", cwd=_isolated_settings) == 0


def test_coms_peer_sandbox_pids_limit_defaults_to_512(_isolated_settings: Path) -> None:
    assert get_setting("coms_peer_sandbox_pids_limit", cwd=_isolated_settings) == 512


def test_coms_peer_sandbox_pids_limit_ignores_project_override(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir(exist_ok=True)
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"coms_peer_sandbox_pids_limit": 2048}),
        encoding="utf-8",
    )
    assert get_setting("coms_peer_sandbox_pids_limit", cwd=_isolated_settings) == 512


@pytest.mark.parametrize(("env_raw", "expected"), [("64", 64), ("1024", 1024), ("8192", 8192)])
def test_coms_peer_sandbox_pids_limit_env_override(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
    expected: int,
) -> None:
    monkeypatch.setenv("PI_COMS_PEER_SANDBOX_PIDS_LIMIT", env_raw)
    assert get_setting("coms_peer_sandbox_pids_limit", cwd=_isolated_settings) == expected


@pytest.mark.parametrize("env_raw", ["0", "63", "8193", "abc"])
def test_coms_peer_sandbox_pids_limit_rejects_invalid_env_values(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
) -> None:
    monkeypatch.setenv("PI_COMS_PEER_SANDBOX_PIDS_LIMIT", env_raw)
    assert get_setting("coms_peer_sandbox_pids_limit", cwd=_isolated_settings) == 512


def test_coms_max_concurrent_peers_defaults_to_5(_isolated_settings: Path) -> None:
    assert get_setting("coms_max_concurrent_peers", cwd=_isolated_settings) == 5


def test_coms_max_concurrent_peers_ignores_project_override(_isolated_settings: Path) -> None:
    pi_dir = _isolated_settings / ".pi"
    pi_dir.mkdir(exist_ok=True)
    (pi_dir / "pi-config-settings.json").write_text(
        json.dumps({"coms_max_concurrent_peers": 20}),
        encoding="utf-8",
    )
    assert get_setting("coms_max_concurrent_peers", cwd=_isolated_settings) == 5


@pytest.mark.parametrize(("env_raw", "expected"), [("0", 0), ("1", 1), ("12", 12), ("32", 32)])
def test_coms_max_concurrent_peers_env_override(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
    expected: int,
) -> None:
    monkeypatch.setenv("PI_COMS_MAX_CONCURRENT_PEERS", env_raw)
    assert get_setting("coms_max_concurrent_peers", cwd=_isolated_settings) == expected


@pytest.mark.parametrize("env_raw", ["-1", "33", "abc"])
def test_coms_max_concurrent_peers_rejects_invalid_env_values(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
) -> None:
    monkeypatch.setenv("PI_COMS_MAX_CONCURRENT_PEERS", env_raw)
    assert get_setting("coms_max_concurrent_peers", cwd=_isolated_settings) == 5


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


def test_backup_models_default_is_empty(_isolated_settings: Path) -> None:
    assert get_setting("backup_model_failover_enabled", cwd=_isolated_settings) is False
    assert get_setting("backup_models", cwd=_isolated_settings) == []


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


def test_backup_model_failover_cooldown_minutes_default_is_ten(_isolated_settings: Path) -> None:
    assert get_setting("backup_model_failover_cooldown_minutes", cwd=_isolated_settings) == 10


@pytest.mark.parametrize(("env_raw", "expected"), [("0", 0), ("5", 5), ("10", 10), ("1440", 1440)])
def test_backup_model_failover_cooldown_minutes_env_override(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
    expected: int,
) -> None:
    monkeypatch.setenv("PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES", env_raw)
    assert get_setting("backup_model_failover_cooldown_minutes", cwd=_isolated_settings) == expected


@pytest.mark.parametrize("env_raw", ["-1", "1441", "2.5", "abc"])
def test_backup_model_failover_cooldown_minutes_rejects_invalid_env(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    env_raw: str,
) -> None:
    monkeypatch.setenv("PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES", env_raw)
    assert get_setting("backup_model_failover_cooldown_minutes", cwd=_isolated_settings) == 10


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


def test_project_overrides_env(_isolated_settings: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_port": 19001}), encoding="utf-8")
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_port": 19003}), encoding="utf-8")
    monkeypatch.setenv("PI_PIDASH_PORT", "19002")

    assert get_setting("pidash_port", cwd=_isolated_settings) == 19001


def test_env_overrides_global(_isolated_settings: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_port": 19003}), encoding="utf-8")
    monkeypatch.setenv("PI_PIDASH_PORT", "19002")

    assert get_setting("pidash_port", cwd=_isolated_settings) == 19002


def test_global_overrides_default(_isolated_settings: Path) -> None:
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_port": 19003}), encoding="utf-8")

    assert get_setting("pidash_port", cwd=_isolated_settings) == 19003


def test_invalid_env_falls_through_to_global(_isolated_settings: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pidash_port": 19003}), encoding="utf-8")
    monkeypatch.setenv("PI_PIDASH_PORT", "not-a-port")

    assert get_setting("pidash_port", cwd=_isolated_settings) == 19003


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


def test_enforce_agent_routing_default(_isolated_settings: Path) -> None:
    assert SETTINGS_KEYS["enforce_agent_routing"]["enum"] == ["off", "overrides", "all"]
    assert get_setting("enforce_agent_routing", cwd=_isolated_settings) == "overrides"


@pytest.mark.parametrize("mode", ["off", "overrides", "all"])
def test_enforce_agent_routing_accepts_valid_env_modes(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
) -> None:
    monkeypatch.setenv("PI_ENFORCE_AGENT_ROUTING", mode)
    assert get_setting("enforce_agent_routing", cwd=_isolated_settings) == mode


def test_enforce_agent_routing_rejects_invalid_env_mode(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PI_ENFORCE_AGENT_ROUTING", "invalid")
    assert get_setting("enforce_agent_routing", cwd=_isolated_settings) == "overrides"


def test_enforce_agent_routing_rejects_invalid_project_value(_isolated_settings: Path) -> None:
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(
        json.dumps({"enforce_agent_routing": "bogus"}),
        encoding="utf-8",
    )
    assert get_setting("enforce_agent_routing", cwd=_isolated_settings) == "overrides"


@pytest.mark.parametrize("level", ["off", "minimal", "low", "medium", "high", "xhigh", "max"])
def test_agent_overrides_accepts_valid_thinking_level(
    _isolated_settings: Path,
    level: str,
) -> None:
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(
        json.dumps({"agent_overrides": {"worker": {"thinking": level}}}),
        encoding="utf-8",
    )
    assert get_setting("agent_overrides", cwd=_isolated_settings) == {"worker": {"thinking": level}}


def test_agent_overrides_preserves_null_thinking(_isolated_settings: Path) -> None:
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(
        json.dumps({"agent_overrides": {"worker": {"thinking": None}}}),
        encoding="utf-8",
    )
    assert get_setting("agent_overrides", cwd=_isolated_settings) == {"worker": {"thinking": None}}


def test_agent_overrides_drops_invalid_thinking_preserving_siblings(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(
        json.dumps({
            "agent_overrides": {
                "worker": {"provider": "anthropic", "model": "claude-sonnet-4-5", "thinking": "turbo"},
            }
        }),
        encoding="utf-8",
    )
    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        result = get_setting("agent_overrides", cwd=_isolated_settings)
    assert result == {"worker": {"provider": "anthropic", "model": "claude-sonnet-4-5"}}
    assert any("agent_overrides_invalid_thinking_dropped" in rec.message for rec in caplog.records)


def test_agent_overrides_ignores_entry_with_only_invalid_thinking(
    _isolated_settings: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(
        json.dumps({"agent_overrides": {"worker": {"thinking": 123}}}),
        encoding="utf-8",
    )
    with caplog.at_level(logging.WARNING, logger="myk_pi_tools.settings.commands"):
        result = get_setting("agent_overrides", cwd=_isolated_settings)
    assert result == {}
    assert any("agent_overrides_invalid_thinking_dropped" in rec.message for rec in caplog.records)
