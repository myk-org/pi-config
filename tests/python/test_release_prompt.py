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


# --- Phase 1: stop rules and hooks payload verification ---


def test_phase_1_stops_immediately_when_validations_not_all_passed() -> None:
    """Contract: Phase 1 stops /release immediately unless validations.all_passed is true."""
    section = _phase_1_section(_prompt())
    assert (
        "if `validations.all_passed` is not `true`, report the failing validations and STOP `/release` immediately"
        in section
    )


def test_phase_1_stop_rule_never_runs_hooks() -> None:
    """Contract: the Phase 1 stop rule forbids running hooks, detection, bumps, and releases."""
    section = _phase_1_section(_prompt())
    assert "do NOT run hooks, detect versions, bump, or create releases" in section


def test_phase_1_requires_hooks_payload_with_status_fields() -> None:
    """Contract: Phase 1 verifies hooks.pre_release and hooks.post_release each carry a status."""
    section = _phase_1_section(_prompt())
    assert "must contain `hooks.pre_release` and `hooks.post_release`, each with a `status`" in section


def test_phase_1_stops_when_hooks_payload_missing_or_malformed() -> None:
    """Contract: a missing or malformed hooks payload (stale build) stops /release immediately."""
    section = _phase_1_section(_prompt())
    assert (
        "If `hooks` is missing or malformed (a stale local `myk-pi-tools` build), STOP `/release` immediately"
        in section
    )
    assert "tell the user to reinstall/sync the local `myk-pi-tools` build" in section


# --- Pre-Release Hook section placement ---


def test_pre_release_hook_section_sits_after_phase_1() -> None:
    """Contract: the Pre-Release Hook section comes after Phase 1."""
    text = _prompt()
    assert text.index("### Phase 1: Validation") < text.index("### Pre-Release Hook")


def test_pre_release_hook_section_sits_before_scoped_mode_check() -> None:
    """Contract: the Pre-Release Hook section comes before Scoped Mode Check."""
    text = _prompt()
    assert text.index("### Pre-Release Hook") < text.index("### Scoped Mode Check")


def test_pre_release_hook_section_sits_before_phase_2() -> None:
    """Contract: the Pre-Release Hook section comes before Phase 2."""
    text = _prompt()
    assert text.index("### Pre-Release Hook") < text.index("### Phase 2: Version Detection")


def test_pre_release_hook_section_requires_all_passed_true() -> None:
    """Contract: the Pre-Release Hook section is entered only when all_passed is true."""
    section = _pre_release_section(_prompt())
    assert "Only enter this section when `validations.all_passed` is `true`" in section


def test_hook_statuses_come_from_release_info_json() -> None:
    """Contract: hook detection is consumed from `myk-pi-tools release info` output."""
    section = _pre_release_section(_prompt())
    assert "myk-pi-tools release info" in section
    assert "`{ path, status, resolved_path, reason }`" in section
    for hook in ("hooks.pre_release", "hooks.post_release"):
        assert hook in section


# --- Pre-Release Hook: --dry-run rule ---


def test_dry_run_rule_precedes_status_branching() -> None:
    """Contract: the --dry-run rule sits at the top of the section, before rejected/present/absent."""
    section = _pre_release_section(_prompt())
    dry_run = section.index("`--dry-run` (unconditional, before anything below)")
    assert dry_run < section.index("**Rejected hooks")
    assert dry_run < section.index("**Present pre-release hook")
    assert dry_run < section.index("**Absent")


def test_dry_run_skips_executing_both_hooks() -> None:
    """Contract: --dry-run skips executing both hooks."""
    section = _pre_release_section(_prompt())
    assert "skip executing BOTH hooks" in section


def test_dry_run_never_calls_read_hook() -> None:
    """Contract: --dry-run never reads a hook file nor calls release read-hook."""
    section = _pre_release_section(_prompt())
    assert "NEVER read any hook file or call `myk-pi-tools release read-hook`" in section


def test_dry_run_reports_both_hook_statuses_in_preview() -> None:
    """Contract: --dry-run always reports both hook statuses (with reason) in the preview."""
    section = _pre_release_section(_prompt())
    assert (
        "ALWAYS report the detection status of BOTH `.pi/prompts/pre-release.md` and `.pi/prompts/post-release.md`"
    ) in section
    assert "(`present`, `absent`, or `rejected` with `reason`) in the preview" in section


def test_dry_run_reports_statuses_even_when_scoped_s2_stops() -> None:
    """Contract: --dry-run reports both statuses even when Scoped Phase S2 stops with nothing to release."""
    section = _pre_release_section(_prompt())
    assert "even when Scoped Phase S2 later stops with nothing to release" in section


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


def test_present_pre_release_hook_calls_read_hook_pre() -> None:
    """Contract: a present pre-release hook is fetched via `release read-hook pre`."""
    section = _pre_release_section(_prompt())
    assert "Run `myk-pi-tools release read-hook pre`" in section


def test_read_hook_pre_non_present_status_never_executes() -> None:
    """Contract: a non-present read-hook pre result is never executed."""
    section = _pre_release_section(_prompt())
    assert 'If `read-hook pre` returns `status != "present"`' in section
    assert "NEVER execute it" in section


def test_read_hook_pre_rejected_aborts_before_both_flows() -> None:
    """Contract: a rejected read-hook pre result aborts before Phase S2 / Phase 2."""
    section = _pre_release_section(_prompt())
    assert (
        'on `"rejected"`, display the `reason` and ABORT `/release` immediately — before Phase S2 / Phase 2'
    ) in section


def test_present_pre_release_hook_displays_resolved_path_with_content() -> None:
    """Contract: the hook's resolved_path and instructions/content are displayed as text."""
    section = _pre_release_section(_prompt())
    assert "Display the hook's `resolved_path` and its instructions/content as text" in section


def test_present_pre_release_hook_requires_ask_user_confirmation() -> None:
    """Contract: following the hook requires an ask_user yes confirmation first."""
    section = _pre_release_section(_prompt())
    assert "call `ask_user` with the question `Run .pi/prompts/pre-release.md hook?` (options: `yes`, `no`)" in section
    assert "Only after the user confirms `yes`, follow the returned instructions" in section


def test_pre_release_hook_confirmation_required_with_explicit_version() -> None:
    """Contract: the pre-release confirmation is required even with an explicit version."""
    section = _pre_release_section(_prompt())
    assert "REQUIRED even when an explicit version argument" in section


def test_pre_release_confirmation_declined_stops_before_both_flows() -> None:
    """Contract: declining the pre-release hook stops before Phase S2 / Phase 2."""
    section = _pre_release_section(_prompt())
    assert "If the user chooses `no`, STOP `/release` immediately — before Phase S2 / Phase 2" in section


def test_pre_release_hook_receives_target_branch_repo_slug_arguments() -> None:
    """Contract: the pre-release hook gets target_branch, {owner}/{repo}, and $ARGUMENTS."""
    section = _pre_release_section(_prompt())
    assert (
        "follow the returned instructions with this context: `target_branch`, repo slug (`{owner}/{repo}`)" in section
    )
    assert "the raw `/release` arguments (`$ARGUMENTS`)" in section


def test_pre_release_hook_failure_stops_before_both_flows() -> None:
    """Contract: a failed pre-release hook stops before Phase S2 / Phase 2 without post-release."""
    section = _pre_release_section(_prompt())
    assert "If the pre-release hook fails or aborts, STOP `/release` immediately — before Phase S2 / Phase 2" in section
    assert "Do NOT bump versions, create releases, or run `post-release.md`" in section


def test_absent_pre_release_hook_shows_no_confirmation_prompt() -> None:
    """Contract: an absent pre-release hook continues unchanged with no confirmation prompt."""
    section = _pre_release_section(_prompt())
    assert '`status == "absent"`):** continue unchanged; no hook confirmation prompt is shown' in section


# --- Scoped Mode: post-release hook ---


def test_scoped_post_release_hook_follows_phase_s6_s7() -> None:
    """Contract: the scoped post-release hook bullet comes after Phase S6/S7."""
    scoped = _h3_section(_prompt(), "Scoped Mode Check")
    assert scoped.index("**Phase S6/S7:**") < scoped.index("**Post-release hook:**")


def test_scoped_post_release_hook_runs_strictly_after_all_releases_created() -> None:
    """Contract: the scoped post-release hook runs strictly after all releases are created."""
    bullet = _scoped_post_release_bullet(_prompt())
    assert "strictly AFTER all per-package GitHub releases are successfully created" in bullet


def test_scoped_post_release_hook_never_runs_on_abort_failure_dry_run() -> None:
    """Contract: the scoped post-release hook never runs on abort, failure, dry-run, or nothing-to-release."""
    bullet = _scoped_post_release_bullet(_prompt())
    assert '(never on abort, failure, `--dry-run`, or "nothing to release")' in bullet


def test_scoped_post_hook_receives_release_context() -> None:
    """Contract: the scoped post-release hook gets tags, URLs, versions, target_branch, and flags."""
    bullet = _scoped_post_release_bullet(_prompt())
    assert (
        "Follow the instructions with: created release tag(s), release URL(s), bumped version(s), "
        "`target_branch`, and `--draft` / `--prerelease` flags"
    ) in bullet


# --- Lockstep Mode (Phase 7): post-release hook ---


def test_lockstep_post_release_hook_runs_strictly_after_phase_6() -> None:
    """Contract: the lockstep post-release hook runs strictly after Phase 6 succeeds."""
    paragraph = _phase7_post_release_paragraph(_prompt())
    assert "Strictly AFTER Phase 6 GitHub release creation succeeds" in paragraph


def test_lockstep_post_release_hook_never_runs_on_abort_failure_dry_run() -> None:
    """Contract: the lockstep post-release hook never runs on abort, failure, or dry-run."""
    paragraph = _phase7_post_release_paragraph(_prompt())
    assert "(never on abort, failure, or `--dry-run`)" in paragraph


def test_lockstep_post_hook_receives_release_context() -> None:
    """Contract: the lockstep post-release hook gets tag, URL, version, target_branch, and flags."""
    paragraph = _phase7_post_release_paragraph(_prompt())
    assert (
        "Follow the instructions with: created release tag, release URL, bumped version (if any), "
        "`target_branch`, and `--draft` / `--prerelease` flags"
    ) in paragraph


# --- Post-release hook contracts shared by both flows ---


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_release_hook_calls_read_hook_post(flow: str) -> None:
    """Contract: both flows fetch the post-release hook via `release read-hook post`."""
    assert "run `myk-pi-tools release read-hook post`" in _post_hook_contract(_prompt(), flow)


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_rejected_post_hook_does_not_retry_or_rollback(flow: str) -> None:
    """Contract: a rejected post-release hook never retries or rolls back created releases."""
    source = _post_hook_contract(_prompt(), flow)
    assert 'On `status == "rejected"`: do NOT retry or roll back the created release' in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_rejected_post_hook_displays_reason_with_release_summary(flow: str) -> None:
    """Contract: a rejected post-release hook displays the reason alongside the release summary."""
    source = _post_hook_contract(_prompt(), flow)
    assert "display the `reason` alongside the release URL" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_present_post_hook_displays_resolved_path_with_content(flow: str) -> None:
    """Contract: a present post-release hook is displayed with resolved_path and content."""
    source = _post_hook_contract(_prompt(), flow)
    assert (
        'On `status == "present"`: display the hook\'s `resolved_path` and its instructions/content as text' in source
    )


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_hook_requires_ask_user_confirmation(flow: str) -> None:
    """Contract: following the post-release hook requires an ask_user yes confirmation."""
    source = _post_hook_contract(_prompt(), flow)
    assert "call `ask_user` with the question `Run .pi/prompts/post-release.md hook?` (options: `yes`, `no`)" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_hook_confirmation_required_with_explicit_version(flow: str) -> None:
    """Contract: the post-release confirmation is required even with an explicit version."""
    source = _post_hook_contract(_prompt(), flow)
    assert "REQUIRED even when an explicit version was passed" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_hook_declined_skips_hook(flow: str) -> None:
    """Contract: declining the post-release hook skips it and shows the release summary."""
    source = _post_hook_contract(_prompt(), flow)
    assert "If the user chooses `no`, skip the hook and display the release summary normally" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_hook_declined_does_not_rollback(flow: str) -> None:
    """Contract: declining the post-release hook does not roll back created releases."""
    source = _post_hook_contract(_prompt(), flow)
    assert "do NOT roll back the created release" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_post_hook_failure_does_not_retry_or_rollback(flow: str) -> None:
    """Contract: a failed post-release hook is not retried; created releases stay in place."""
    source = _post_hook_contract(_prompt(), flow)
    assert "If the hook fails during execution, do NOT retry or roll back" in source


@pytest.mark.parametrize("flow", _POST_HOOK_FLOWS)
def test_absent_post_hook_shows_no_prompt(flow: str) -> None:
    """Contract: an absent post-release hook shows no prompt."""
    source = _post_hook_contract(_prompt(), flow)
    assert "Absent hooks show no prompt" in source
