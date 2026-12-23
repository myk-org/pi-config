"""Contract tests for the repo-local release hook instructions in prompts/release.md.

The release prompt is the executable specification the release agent follows, so these
tests pin each hook contract by section placement and the exact tokens every phase must
consume from ``myk-pi-tools release info``.

Every test pins ONE behavior. Shared post-release hook contracts that appear in both
the Scoped Mode bullet and the Lockstep Phase 7 paragraph are parametrized over both
flows.
"""

from pathlib import Path

import pytest

_PROMPT = Path(__file__).resolve().parents[2] / "prompts" / "release.md"

_POST_HOOK_FLOWS = ("scoped", "lockstep")


def _prompt() -> str:
    return _PROMPT.read_text(encoding="utf-8")


def _flatten(text: str) -> str:
    """Collapse wrapped lines so phrase assertions survive the doc's hard line breaks."""
    return " ".join(text.split())


def _frontmatter(text: str) -> str:
    """Return the YAML frontmatter block at the top of the prompt."""
    assert text.startswith("---\n")
    end = text.index("\n---", 4)
    return text[4:end]


def _h2_section(text: str, title: str) -> str:
    """Return one ## section, from its heading up to the next ## heading, flattened."""
    heading = f"## {title}"
    start = text.index(heading)
    end = text.find("\n## ", start)
    return _flatten(text[start : end if end != -1 else len(text)])


def _h3_section(text: str, title: str) -> str:
    """Return one ### section, from its heading up to the next ### heading, flattened."""
    heading = f"### {title}"
    start = text.index(heading)
    end = text.find("\n### ", start)
    return _flatten(text[start : end if end != -1 else len(text)])


def _pre_release_section(text: str) -> str:
    """Return the Pre-Release Hook section, flattened."""
    return _h3_section(text, "Pre-Release Hook")


def _phase_1_section(text: str) -> str:
    """Return the Phase 1: Validation section, flattened."""
    return _h3_section(text, "Phase 1: Validation")


def _phase_3_section(text: str) -> str:
    """Return the Phase 3: Changelog Analysis & Version section, flattened."""
    return _h3_section(text, "Phase 3: Changelog Analysis & Version")


def _phase_4_section(text: str) -> str:
    """Return the Phase 4: User Approval section, flattened."""
    return _h3_section(text, "Phase 4: User Approval")


def _scoped_phase_bullet(text: str, phase_prefix: str) -> str:
    """Return one top-level Phase S* bullet from Scoped Mode Check, flattened."""
    heading = "### Scoped Mode Check"
    start = text.index(heading)
    end = text.find("\n### ", start)
    scoped_raw = text[start : end if end != -1 else len(text)]
    marker = f"\n- **{phase_prefix}"
    bullet_start = scoped_raw.index(marker) + 1
    bullet_end = scoped_raw.find("\n- **", bullet_start)
    return _flatten(scoped_raw[bullet_start : bullet_end if bullet_end != -1 else len(scoped_raw)])


def _scoped_post_release_bullet(text: str) -> str:
    """Return the scoped-flow Post-release hook bullet (last bullet of Scoped Mode Check)."""
    scoped = _h3_section(text, "Scoped Mode Check")
    return scoped[scoped.index("**Post-release hook:**") :]


def _phase7_post_release_paragraph(text: str) -> str:
    """Return the Phase 7 paragraph carrying the lockstep post-release hook contract."""
    section = _h3_section(text, "Phase 7: Summary")
    return section[section.index("Strictly AFTER Phase 6") :]


def _post_hook_contract(text: str, flow: str) -> str:
    """Return the post-release hook contract text for one flow (scoped or lockstep)."""
    if flow == "scoped":
        return _scoped_post_release_bullet(text)
    return _phase7_post_release_paragraph(text)


# --- Phase 1: hooks payload verification ---


def test_phase_1_requires_hooks_payload_with_status_fields() -> None:
    """Contract: Phase 1 verifies hooks.pre_release and hooks.post_release each carry a status."""
    section = _phase_1_section(_prompt())
    assert "must contain `hooks.pre_release` and `hooks.post_release`, each with a `status`" in section


def test_phase_1_stops_when_hooks_payload_missing_or_malformed() -> None:
    """Contract: a missing or malformed hooks payload (stale build) stops /release immediately."""
    section = _phase_1_section(_prompt())
    assert ("If `hooks` is missing or malformed (a stale `myk-pi-tools` build), STOP `/release` immediately") in section
    assert "tell the user to refresh `myk-pi-tools` via `uvx --refresh myk-pi-tools@latest --version`" in section


# --- Phase 1: --dry-run hook preview (reported before any validation stop) ---


def test_phase_1_dry_run_preview_precedes_validation_stop() -> None:
    """Contract: the --dry-run hook preview is printed before the Phase 1 stop rule."""
    section = _phase_1_section(_prompt())
    assert section.index("Dry-run hook preview (before any validation stop)") < section.index("**Stop rule:**")


def test_phase_1_dry_run_preview_never_executes_hooks() -> None:
    """Contract: the --dry-run preview never executes either hook."""
    section = _phase_1_section(_prompt())
    assert "NEVER execute either hook" in section


def test_phase_1_dry_run_preview_never_calls_read_hook() -> None:
    """Contract: the --dry-run preview never calls release read-hook."""
    section = _phase_1_section(_prompt())
    assert "NEVER call `uvx myk-pi-tools@latest release read-hook`" in section


def test_phase_1_dry_run_preview_reports_both_hook_statuses() -> None:
    """Contract: the --dry-run preview reports both hook statuses."""
    section = _phase_1_section(_prompt())
    assert (
        "ALWAYS report the detection status of BOTH `.pi/prompts/pre-release.md` and `.pi/prompts/post-release.md`"
    ) in section


# --- Phase 1: stop rule ---


def test_phase_1_stops_when_validations_not_all_passed() -> None:
    """Contract: Phase 1 stops /release immediately unless validations.all_passed is true."""
    section = _phase_1_section(_prompt())
    assert "if `validations.all_passed` is not `true`, report the failing validations" in section
    assert "STOP `/release` immediately" in section


def test_phase_1_stop_rule_never_runs_hooks() -> None:
    """Contract: the Phase 1 stop rule forbids running hooks, detection, bumps, and releases."""
    section = _phase_1_section(_prompt())
    assert "do NOT run hooks, detect versions, bump, or create releases" in section


def test_pre_release_hook_section_requires_all_passed_true() -> None:
    """Contract: the Pre-Release Hook section is entered only when all_passed is true."""
    section = _pre_release_section(_prompt())
    assert "Only enter this section when `validations.all_passed` is `true`" in section


# --- Pre-Release Hook: hooks payload from release info ---


def test_hook_statuses_come_from_release_info_json() -> None:
    """Contract: hook detection is consumed from `uvx myk-pi-tools@latest release info` output."""
    section = _pre_release_section(_prompt())
    assert "uvx myk-pi-tools@latest release info" in section
    assert "`{ path, status, resolved_path, reason }`" in section
    for hook in ("hooks.pre_release", "hooks.post_release"):
        assert hook in section


# --- Pre-Release Hook: --dry-run rule ---


def test_pre_release_hook_dry_run_statuses_already_reported_in_phase_1() -> None:
    """Contract: on --dry-run the hook statuses were already reported in Phase 1."""
    section = _pre_release_section(_prompt())
    assert "hook statuses were already reported in Phase 1" in section


def test_pre_release_hook_dry_run_skips_executing_both_hooks() -> None:
    """Contract: --dry-run skips executing both hooks."""
    section = _pre_release_section(_prompt())
    assert "skip executing both hooks" in section


def test_pre_release_hook_dry_run_never_calls_read_hook() -> None:
    """Contract: --dry-run never calls release read-hook."""
    section = _pre_release_section(_prompt())
    assert "never call `uvx myk-pi-tools@latest release read-hook`" in section


# --- Pre-Release Hook: rejected hooks ---


def test_rejected_hook_paths_are_never_read() -> None:
    """Contract: a rejected hook path is never read directly."""
    section = _pre_release_section(_prompt())
    assert "NEVER read a rejected hook path" in section


def test_any_rejected_hook_aborts_before_both_flows() -> None:
    """Contract: a rejected pre or post hook aborts a real release before Phase S2 / Phase 2."""
    section = _pre_release_section(_prompt())
    assert 'if `hooks.pre_release.status == "rejected"` OR `hooks.post_release.status == "rejected"`' in section
    assert "ABORT `/release` immediately — before Phase S2 / Phase 2" in section


def test_rejected_hook_abort_displays_reason() -> None:
    """Contract: aborting on a rejected hook displays the rejection reason."""
    section = _pre_release_section(_prompt())
    assert "display the rejection `reason` and ABORT `/release` immediately" in section


def test_rejected_hook_abort_has_no_side_effects() -> None:
    """Contract: aborting on a rejected hook performs no bump, release, or post-release hook."""
    section = _pre_release_section(_prompt())
    assert "No version bump, no release creation, no post-release hook" in section


# --- Pre-Release Hook: present pre-release hook ---


def test_present_pre_release_hook_gates_on_present_status() -> None:
    """Contract: the present-hook instructions apply only when status == "present"."""
    section = _pre_release_section(_prompt())
    assert 'hooks.pre_release.status == "present"' in section


def test_pre_release_hook_runs_read_hook_pre_directly_without_ask_user() -> None:
    """Contract: a present pre-release hook runs read-hook pre directly with no ask_user approval."""
    section = _pre_release_section(_prompt())
    assert "run `uvx myk-pi-tools@latest release read-hook pre` directly without asking for confirmation" in section
    assert "ask_user" not in section
    assert "--expected-sha256" not in section
    assert "--metadata-only" not in section


def test_read_hook_pre_non_present_status_fails_closed_before_both_flows() -> None:
    """Contract: ANY non-present read-hook pre result aborts before Phase S2 / Phase 2."""
    section = _pre_release_section(_prompt())
    assert 'if `read-hook pre` returns ANY `status != "present"`' in section
    assert "ABORT `/release` immediately — before Phase S2 / Phase 2" in section


def test_read_hook_pre_rejected_status_fails_closed() -> None:
    """Contract: a rejected read-hook pre result (symlink swap or invalid file) fails closed."""
    section = _pre_release_section(_prompt())
    assert '`"rejected"` (e.g. symlink swap or invalid file)' in section


def test_read_hook_pre_absent_status_fails_closed() -> None:
    """Contract: an absent read-hook pre result (disappearing hook) fails closed."""
    section = _pre_release_section(_prompt())
    assert '`"absent"` (hook disappeared after Phase 1)' in section


def test_pre_release_hook_follows_instructions_with_context() -> None:
    """Contract: the returned hook instructions are followed with target_branch, repo slug, arguments."""
    section = _pre_release_section(_prompt())
    assert (
        "Follow the returned instructions with this context: `target_branch`, repo slug (`{owner}/{repo}`)"
    ) in section
    assert "the raw `/release` arguments (`$ARGUMENTS`)" in section


def test_pre_release_hook_failure_stops_before_both_flows() -> None:
    """Contract: a failed pre-release hook stops before Phase S2 / Phase 2 without post-release."""
    section = _pre_release_section(_prompt())
    assert "If the pre-release hook fails or aborts, STOP `/release` immediately — before Phase S2 / Phase 2" in section
    assert "Do NOT bump versions, create releases, or run `post-release.md`" in section


def test_absent_pre_release_hook_continues_unchanged() -> None:
    """Contract: an absent pre-release hook continues unchanged."""
    section = _pre_release_section(_prompt())
    assert '`status == "absent"`):** continue unchanged.' in section


# --- Scoped Mode: post-release hook ---


def test_scoped_post_release_hook_runs_strictly_after_all_releases_created() -> None:
    """Contract: the scoped post-release hook runs strictly after all releases and branch sync."""
    bullet = _scoped_post_release_bullet(_prompt())
    assert (
        "strictly AFTER all per-package GitHub releases are successfully created AND the target branch is synced/pulled"
    ) in bullet


def test_scoped_post_release_hook_never_runs_on_abort_failure_dry_run() -> None:
    """Contract: the scoped post-release hook never runs on abort, failure, dry-run, or nothing-to-release."""
    bullet = _scoped_post_release_bullet(_prompt())
    assert '(never on abort, failure, `--dry-run`, or "nothing to release")' in bullet


# --- Lockstep Mode (Phase 7): post-release hook ---


def test_lockstep_post_release_hook_runs_strictly_after_phase_6() -> None:
    """Contract: the lockstep post-release hook runs strictly after Phase 6 and branch sync."""
    paragraph = _phase7_post_release_paragraph(_prompt())
    assert "Strictly AFTER Phase 6 GitHub release creation succeeds and the target branch is synced/pulled" in paragraph


def test_lockstep_post_release_hook_never_runs_on_abort_failure_dry_run() -> None:
    """Contract: the lockstep post-release hook never runs on abort, failure, or dry-run."""
    paragraph = _phase7_post_release_paragraph(_prompt())
    assert "(never on abort, failure, or `--dry-run`)" in paragraph


# --- Post-release hook contracts shared by both flows ---


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_release_hook_displays_summary_before_running_hook(flow: str) -> None:
    """Contract: both flows display the created release summary before running the post-release hook."""
    source = _post_hook_contract(_prompt(), flow)
    assert "FIRST display the created GitHub release URL" in source
    assert "BEFORE running the post-release hook" in source
    assert "a hook failure never hides the already-created release link" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_release_hook_calls_read_hook_post_directly_without_ask_user(flow: str) -> None:
    """Contract: both flows read and run the post hook directly with no ask_user confirmation."""
    source = _post_hook_contract(_prompt(), flow)
    assert "Run `uvx myk-pi-tools@latest release read-hook post` directly (no confirmation prompt)" in source
    assert "ask_user" not in source
    assert "--metadata-only" not in source
    assert "--expected-sha256" not in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_absent_post_hook_finishes_cleanly(flow: str) -> None:
    """Contract: an absent post-release hook finishes cleanly."""
    source = _post_hook_contract(_prompt(), flow)
    assert 'On `status == "absent"`: done.' in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_rejected_post_hook_does_not_retry_or_rollback(flow: str) -> None:
    """Contract: a rejected post-release hook never retries or rolls back created releases."""
    source = _post_hook_contract(_prompt(), flow)
    assert 'On `status == "rejected"`: do NOT retry or roll back the created release' in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_rejected_post_hook_displays_reason(flow: str) -> None:
    """Contract: a rejected post-release hook displays the reason."""
    source = _post_hook_contract(_prompt(), flow)
    assert "display the `reason`" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_hook_failure_does_not_retry_or_rollback(flow: str) -> None:
    """Contract: a failed post-release hook is not retried; created releases stay in place."""
    source = _post_hook_contract(_prompt(), flow)
    assert "If the hook fails during execution, do NOT retry or roll back" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_hook_receives_release_context(flow: str) -> None:
    """Contract: the post hook receives the created release context directly."""
    source = _post_hook_contract(_prompt(), flow)
    assert 'On `status == "present"`: follow the returned instructions directly with: created release tag' in source
    assert "`target_branch`, and `--draft` / `--prerelease` flags" in source


def test_release_prompt_uses_uvx_myk_pi_tools_latest_without_bare_invocations() -> None:
    """Contract: prompts/release.md invokes uvx myk-pi-tools@latest and never bare myk-pi-tools CLI commands."""
    flat = _flatten(_prompt())
    assert "uvx myk-pi-tools@latest --version" in flat
    assert "uvx myk-pi-tools@latest release info" in flat
    assert "uvx --from . myk-pi-tools" in flat
    assert "myk-pi-tools release" not in flat
    assert "myk-pi-tools --version" not in flat


# --- /release --auto: frontmatter & Usage ---


def test_frontmatter_argument_hint_includes_auto() -> None:
    """Contract: frontmatter argument-hint advertises [--auto]."""
    fm = _frontmatter(_prompt())
    hint_lines = [line for line in fm.splitlines() if line.startswith("argument-hint:")]
    assert len(hint_lines) == 1
    assert "[--auto]" in hint_lines[0]


def test_usage_documents_release_auto_flag() -> None:
    """Contract: ## Usage documents /release --auto."""
    section = _h2_section(_prompt(), "Usage")
    assert "`/release --auto` - Auto-decide version(s) from conventional commits and skip approval" in section


def test_usage_documents_auto_flag_combinability() -> None:
    """Contract: ## Usage documents combining --auto with --prerelease, --draft, --target, --tag-match."""
    section = _h2_section(_prompt(), "Usage")
    assert "`--auto` combines with `--prerelease`, `--draft`, `--target`, and `--tag-match`" in section


def test_usage_gives_explicit_version_precedence_over_auto() -> None:
    """Contract: ## Usage gives an explicit version precedence over --auto."""
    section = _h2_section(_prompt(), "Usage")
    assert "If an explicit version is passed alongside `--auto`, the explicit version takes precedence." in section


def test_usage_auto_dry_run_previews_only() -> None:
    """Contract: ## Usage documents that --auto with --dry-run previews only without side effects."""
    section = _h2_section(_prompt(), "Usage")
    assert (
        "Combining `--auto` with `--dry-run` still previews only "
        "(never bumps versions, creates releases, or runs hooks)."
    ) in section


# --- /release --auto: Scoped Mode (Phases S2, S3, S4) ---


def test_scoped_phase_s2_preserves_unmapped_changes_display_on_auto() -> None:
    """Contract: Scoped Phase S2 still displays unmapped_changes when --auto is given."""
    bullet = _scoped_phase_bullet(_prompt(), "Phase S2")
    assert "inspect `unmapped_changes` in the plan JSON" in bullet
    assert "happens even when an explicit version or `--auto` was given" in bullet


def test_scoped_phase_s3_auto_runs_per_package_semver_from_full_git_log() -> None:
    """Contract: Scoped Phase S3 runs per-package semver determination from full git log on --auto."""
    bullet = _scoped_phase_bullet(_prompt(), "Phase S3")
    assert (
        "When `--auto` is passed without an explicit version, still run the full Phase S3 "
        "per-package semver determination from each affected package's own "
        "`git log <anchor>..HEAD` full messages (including `BREAKING CHANGE:` footers)."
    ) in bullet


def test_scoped_phase_s3_gives_explicit_version_precedence_over_auto() -> None:
    """Contract: Scoped Phase S3 gives an explicit version precedence over --auto."""
    bullet = _scoped_phase_bullet(_prompt(), "Phase S3")
    assert (
        "An explicit version argument (`/release X.Y.Z`, taking precedence even if combined with `--auto`) "
        "instead sets EVERY affected package to that version, skipping per-package decisions."
    ) in bullet


def test_scoped_phase_s4_skips_ask_user_on_auto() -> None:
    """Contract: Scoped Phase S4 skips ask_user on --auto and proceeds to Phase S5 bump-scoped --set."""
    bullet = _scoped_phase_bullet(_prompt(), "Phase S4")
    assert "skip `ask_user` entirely if an explicit version OR `--auto` was provided" in bullet
    assert (
        "proceed directly to Phase S5 (`bump-scoped --json --set <name>=<version>...`) without calling `ask_user`"
    ) in bullet


def test_scoped_phase_s4_auto_dry_run_stops_after_preview() -> None:
    """Contract: Scoped Phase S4 stops after preview when --dry-run is combined with --auto."""
    bullet = _scoped_phase_bullet(_prompt(), "Phase S4")
    assert (
        "if `--dry-run` was ALSO passed (with `--auto` or an explicit version), "
        "stop after this preview (never bump versions, create releases, or run hooks)"
    ) in bullet


# --- /release --auto: Lockstep Mode (Phases 3 & 4) ---


def test_lockstep_phase_3_auto_decides_semver_bump_from_commits() -> None:
    """Contract: Lockstep Phase 3 auto-decides semver bump from conventional commits on --auto."""
    section = _phase_3_section(_prompt())
    assert (
        "If `--auto` was provided (without an explicit version), decide the version bump "
        "automatically from the categorized commits (enforcing MINOR minimum on any `feat:` "
        "commit and MAJOR on breaking changes)"
    ) in section


def test_lockstep_phase_3_gives_explicit_version_precedence_over_auto() -> None:
    """Contract: Lockstep Phase 3 gives an explicit version precedence over --auto."""
    section = _phase_3_section(_prompt())
    assert "explicit version takes precedence even if `--auto` is also passed" in section


def test_lockstep_phase_4_skips_ask_user_on_auto() -> None:
    """Contract: Lockstep Phase 4 skips ask_user on --auto after printing release details."""
    section = _phase_4_section(_prompt())
    assert "Skip `ask_user` entirely if an explicit version OR `--auto` was provided in the raw arguments." in section
    assert (
        "With `--auto` (and no explicit version): print the decided version and bump type, "
        "detected version files (`current → new`, if any), and full changelog as text"
    ) in section
    assert (
        "proceed directly to Phase 5 (or Phase 6 if no version files were detected) without calling `ask_user`"
    ) in section


def test_lockstep_phase_4_auto_dry_run_stops_after_preview() -> None:
    """Contract: Lockstep Phase 4 stops after preview when --dry-run is combined with --auto."""
    section = _phase_4_section(_prompt())
    assert (
        "if `--dry-run` was ALSO passed (with `--auto` or an explicit version), "
        "stop after this preview (never bump versions, create a release, or run hooks)"
    ) in section
