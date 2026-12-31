"""Tests for myk_pi_tools.settings.commands."""

from __future__ import annotations

import json
import logging
import os
import subprocess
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
    get_setting,
)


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


def test_settings_precedence_project_env_global_default(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pi_ws_port": 19003}), encoding="utf-8")

    # Global file applies over the default when env is unset.
    assert get_setting("pi_ws_port", cwd=_isolated_settings) == 19003

    # Env overrides global.
    monkeypatch.setenv("PI_WS_PORT", "19002")
    assert get_setting("pi_ws_port", cwd=_isolated_settings) == 19002

    # Invalid env falls through to the global file.
    monkeypatch.setenv("PI_WS_PORT", "not-a-port")
    assert get_setting("pi_ws_port", cwd=_isolated_settings) == 19003

    # Project file overrides env.
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(json.dumps({"pi_ws_port": 19001}), encoding="utf-8")
    monkeypatch.setenv("PI_WS_PORT", "19002")
    assert get_setting("pi_ws_port", cwd=_isolated_settings) == 19001


def test_global_only_env_overrides_global_ignoring_project(
    _isolated_settings: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proj_dir = _isolated_settings / ".pi"
    proj_dir.mkdir(exist_ok=True)
    (proj_dir / "pi-config-settings.json").write_text(json.dumps({"pi_ws_bind": "0.0.0.0"}), encoding="utf-8")
    global_dir = Path.home() / ".pi"
    global_dir.mkdir(parents=True, exist_ok=True)
    (global_dir / "pi-config-settings.json").write_text(json.dumps({"pi_ws_bind": "100.64.1.2"}), encoding="utf-8")
    monkeypatch.setenv("PI_WS_BIND", "127.0.0.2")

    assert get_setting("pi_ws_bind", cwd=_isolated_settings) == "127.0.0.2"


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


# --- Issue #1866: unioned security lists (TS `resolveUnionedSecurityList` parity) ---

_UNIONED_KEYS = tuple(sorted(_UNIONED_SECURITY_LIST_KEYS))
_TRUST_GATED_KEYS = ("dangerous_command_allowlist",)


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


@pytest.mark.parametrize("key", _UNIONED_KEYS)
def test_nested_repo_does_not_inherit_parent_unioned_security_lists(key: str, _nested_settings: Path) -> None:
    parent = _nested_settings / "parent"
    _init_repo(parent)
    _write_project_settings(parent, {key: ["/parent-only"]})
    nested = parent / "services" / "app"
    _init_repo(nested)
    assert get_setting(key, cwd=nested) == []
