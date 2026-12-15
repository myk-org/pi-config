"""Contract tests for the repo-local release hook instructions in prompts/release.md.

The release prompt is the executable specification the release agent follows, so these
tests pin each hook contract by section placement and the exact tokens every phase must
consume from ``myk-pi-tools release info``.
"""

from pathlib import Path

_PROMPT = Path(__file__).resolve().parents[2] / "prompts" / "release.md"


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


def _scoped_post_release_bullet(text: str) -> str:
    """Return the scoped-flow Post-release hook bullet (last bullet of Scoped Mode Check)."""
    scoped = _h3_section(text, "Scoped Mode Check")
    return scoped[scoped.index("**Post-release hook:**") :]


def _phase7_post_release_paragraph(text: str) -> str:
    """Return the Phase 7 paragraph carrying the lockstep post-release hook contract."""
    section = _h3_section(text, "Phase 7: Summary")
    return section[section.index("Strictly AFTER Phase 6") :]


def test_pre_release_hook_section_sits_between_phase_1_and_both_flows() -> None:
    """Contract: the hook section runs strictly after Phase 1 and before Scoped Mode / Phase 2."""
    text = _prompt()
    phase1 = text.index("### Phase 1: Validation")
    hook = text.index("### Pre-Release Hook")
    assert phase1 < hook < text.index("### Scoped Mode Check")
    assert phase1 < hook < text.index("### Phase 2: Version Detection")


def test_hook_statuses_come_from_release_info_json() -> None:
    """Contract: hook detection is consumed from `myk-pi-tools release info` output."""
    section = _h3_section(_prompt(), "Pre-Release Hook")
    assert "myk-pi-tools release info" in section
    assert "hooks.pre_release" in section
    assert "hooks.post_release" in section
    for status in ('"present"', '"absent"', '"rejected"'):
        assert status in section


def test_rejected_hooks_are_never_read() -> None:
    """Contract: a rejected hook path is never read — in the pre section and both post flows."""
    text = _prompt()
    assert "NEVER read a rejected hook path" in _h3_section(text, "Pre-Release Hook")
    assert "NEVER read a `rejected` hook" in _scoped_post_release_bullet(text)
    assert "NEVER read a `rejected` hook" in _phase7_post_release_paragraph(text)


def test_either_rejected_hook_aborts_real_release_before_both_flows() -> None:
    """Contract: any rejected hook aborts a real release before the bump phases, with no side effects."""
    section = _h3_section(_prompt(), "Pre-Release Hook")
    assert 'hooks.pre_release.status == "rejected"' in section
    assert 'hooks.post_release.status == "rejected"' in section
    assert "ABORT `/release` immediately — before Phase S2 / Phase 2" in section
    assert "No version bump, no release creation, no post-release hook" in section


def test_rejected_hook_on_dry_run_reports_status_and_reason() -> None:
    """Contract: --dry-run does not execute a rejected hook; the preview reports status + reason."""
    section = _h3_section(_prompt(), "Pre-Release Hook")
    assert "On `--dry-run`: skip execution and report the rejected status and `reason` in the preview." in section


def test_present_pre_release_hook_reads_resolved_path_only_when_present() -> None:
    """Contract: the pre-release hook reads resolved_path, gated on status == "present"."""
    section = _h3_section(_prompt(), "Pre-Release Hook")
    assert 'hooks.pre_release.status == "present"' in section
    assert "hooks.pre_release.resolved_path" in section


def test_pre_release_hook_receives_target_branch_repo_slug_and_arguments() -> None:
    """Contract: the pre-release hook gets target_branch, {owner}/{repo}, and $ARGUMENTS."""
    section = _h3_section(_prompt(), "Pre-Release Hook")
    assert "`target_branch`" in section
    assert "`{owner}/{repo}`" in section
    assert "`$ARGUMENTS`" in section


def test_pre_release_hook_failure_stops_release_without_post_release() -> None:
    """Contract: a failed/aborted pre-release hook stops before Phase S2 / Phase 2 and never runs post-release.md."""
    section = _h3_section(_prompt(), "Pre-Release Hook")
    assert "STOP `/release` immediately — before Phase S2 / Phase 2" in section
    assert "Do NOT bump versions, create releases, or run `post-release.md`." in section


def test_scoped_post_release_hook_runs_strictly_after_all_releases_succeed() -> None:
    """Contract: the scoped post-release hook runs only after every per-package release succeeds."""
    scoped = _h3_section(_prompt(), "Scoped Mode Check")
    assert scoped.index("**Phase S6/S7:**") < scoped.index("**Post-release hook:**")
    bullet = _scoped_post_release_bullet(_prompt())
    assert "strictly AFTER all per-package GitHub releases are successfully created" in bullet
    assert 'never on abort, failure, `--dry-run`, or "nothing to release"' in bullet


def test_scoped_post_release_hook_reads_resolved_path_with_release_context() -> None:
    """Contract: the scoped post-release hook reads resolved_path with tags, URLs, versions, and flags."""
    bullet = _scoped_post_release_bullet(_prompt())
    assert 'hooks.post_release.status == "present"' in bullet
    assert "hooks.post_release.resolved_path" in bullet
    for token in ("tag(s)", "release URL(s)", "version(s)", "`target_branch`", "`--draft` / `--prerelease`"):
        assert token in bullet


def test_lockstep_post_release_hook_runs_strictly_after_phase_6_succeeds() -> None:
    """Contract: the lockstep post-release hook runs only after Phase 6 succeeds."""
    paragraph = _phase7_post_release_paragraph(_prompt())
    assert "Strictly AFTER Phase 6 GitHub release creation succeeds" in paragraph
    assert "never on abort, failure, or `--dry-run`" in paragraph


def test_lockstep_post_release_hook_reads_resolved_path_with_release_context() -> None:
    """Contract: the lockstep post-release hook reads resolved_path with tag, URL, version, and flags."""
    paragraph = _phase7_post_release_paragraph(_prompt())
    assert 'hooks.post_release.status == "present"' in paragraph
    assert "hooks.post_release.resolved_path" in paragraph
    for token in (
        "created release tag",
        "release URL",
        "bumped version",
        "`target_branch`",
        "`--draft` / `--prerelease`",
    ):
        assert token in paragraph


def test_dry_run_skips_pre_release_hook_and_reports_both_prompts() -> None:
    """Contract: --dry-run skips the pre-release hook; the preview reports both prompt files."""
    section = _h3_section(_prompt(), "Pre-Release Hook")
    assert "On `--dry-run`: skip executing the hook" in section
    assert "`.pi/prompts/pre-release.md`" in section
    assert "`.pi/prompts/post-release.md`" in section
    assert "(`present`, `absent`, or `rejected` with `reason`)" in section


def test_dry_run_skips_post_release_hook_in_both_flows() -> None:
    """Contract: --dry-run skips the post-release hook in both flows; the preview reports both prompt files."""
    text = _prompt()
    post_sources = (_scoped_post_release_bullet(text), _phase7_post_release_paragraph(text))
    for source in post_sources:
        assert "On `--dry-run`: skip execution" in source
        assert "`.pi/prompts/pre-release.md`" in source
        assert "`.pi/prompts/post-release.md`" in source
