---
description: Create a GitHub release with automatic changelog generation
argument-hint: "[version]"
---

## Raw Arguments

```text
$ARGUMENTS
```

# GitHub Release Command

Creates a GitHub release with automatic changelog generation based on conventional commits.
Optionally detects and updates version files before creating the release.

## Usage

- `/release` - Normal release (auto-detect version bump)
- `/release 1.17.1` - Release with explicit version (skip approval)
- `/release --dry-run` - Preview without creating
- `/release --prerelease` - Create prerelease
- `/release --draft` - Create draft release

## Workflow

**`PROJECT_TMP_DIR`** is the project-scoped temp directory from `getProjectTmpDir(cwd)` — all temp files go here.

Every `myk-pi-tools release ...` call below uses the LOCAL build (plain
`myk-pi-tools`, no `uvx ...@latest`), unlike other prompts: the release flow runs
inside this repo and a published build cannot plan its own successor — a fix to
`release plan` must ship from the working tree.

### Phase 0: Local build precheck

```bash
myk-pi-tools --version
```

If this does not run: stop with one line telling the user to install/sync the local
build. The release flow must run the working-tree build, never the published one.

### Phase 1: Validation

If `--target <branch>` was passed to the release command:

```bash
myk-pi-tools release info --target <branch>
```

If `--tag-match <pattern>` was also passed:

```bash
myk-pi-tools release info --target <branch> --tag-match <pattern>
```

Otherwise (auto-detect from current branch):

```bash
myk-pi-tools release info
```

Note: If on a version branch (e.g., `v2.10`), the command auto-detects the target
and filters tags to that version range. No `--target` flag needed.

Check validations:

- Must be on default branch (or target branch if `--target` specified, or auto-detected version branch like `v2.10`)
- Working tree must be clean
- Must be synced with remote

Then verify the hooks payload:

- The JSON must contain `hooks.pre_release` and `hooks.post_release`, each with a `status`
  of `"present"`, `"absent"`, or `"rejected"`, plus `size_bytes` and `sha256` when
  `"present"`. If `hooks` is missing or malformed (a stale local `myk-pi-tools` build),
  STOP `/release` immediately and tell the user to reinstall/sync the local
  `myk-pi-tools` build.

**Dry-run hook preview (before any validation stop):** on `--dry-run`, NEVER execute either
hook and NEVER call `myk-pi-tools release read-hook`, and ALWAYS report the detection
status of BOTH `.pi/prompts/pre-release.md` and `.pi/prompts/post-release.md` (`present`
with `resolved_path`, `size_bytes`, and `sha256`; `absent`; or `rejected` with `reason`) in
the preview — even if Phase 1 validations fail (`validations.all_passed` is not `true`),
even when hooks are absent/rejected, and even when Scoped Phase S2 later stops with
nothing to release.

**Stop rule:** if `validations.all_passed` is not `true`, report the failing validations
(after printing the `--dry-run` hook preview above, if `--dry-run`) and STOP `/release`
immediately — do NOT run hooks, detect versions, bump, or create releases.

### Pre-Release Hook (after Phase 1, before Scoped S2 / Phase 2)

Only enter this section when `validations.all_passed` is `true`. On `--dry-run`, hook
statuses were already reported in Phase 1 — skip executing both hooks and never call
`myk-pi-tools release read-hook`.

Phase 1's `myk-pi-tools release info` JSON output includes `hooks.pre_release` and
`hooks.post_release`, each with `{ path, status, resolved_path, reason }` (plus
`size_bytes` and `sha256` when `status` is `"present"`) where `status` is `"present"`,
`"absent"`, or `"rejected"`.

**Rejected hooks (`status == "rejected"`):** NEVER read a rejected hook path (symlinks
escaping the repo root, dangling symlinks, symlink loops, or non-regular files).

- On a real release: if `hooks.pre_release.status == "rejected"` OR
  `hooks.post_release.status == "rejected"`, display the rejection `reason` and ABORT
  `/release` immediately — before Phase S2 / Phase 2. No version bump, no release
  creation, no post-release hook.

**Present pre-release hook (`hooks.pre_release.status == "present"`):**

1. **Approve BEFORE reading any hook content:** do NOT read the file or call `read-hook`
   yet, so unapproved hook bytes never enter the model context. Tell the operator the
   hook's `resolved_path`, `size_bytes`, and `sha256` (from Phase 1 `release info`) so
   they can inspect the file locally if desired, then call `ask_user` with the question
   `Approve running repo-local hook <resolved_path> (<size_bytes> bytes, sha256:<sha256>)?`
   (options: `yes`, `no`). This confirmation is REQUIRED even when an explicit version
   argument (e.g. `/release 1.17.1`) was passed. If the user chooses `no` (or cancels),
   STOP `/release` immediately — before Phase S2 / Phase 2 (no bump, no release, no
   post-release hook).
2. **Read pinned to approved digest:** ONLY after the user confirms `yes`, run
   `myk-pi-tools release read-hook pre --expected-sha256 <sha256>` — it resolves the git
   checkout root independently of a nested `cwd`, walks the canonical path with
   `O_NOFOLLOW`, enforces the 32 KiB size cap, and verifies the file digest still matches
   `<sha256>`.
3. **Fail closed on ANY non-`present` result:** if `read-hook pre` returns ANY
   `status != "present"` — `"rejected"` (e.g. content changed since approval or symlink
   swap) OR `"absent"` (hook disappeared after Phase 1) — NEVER continue; display the
   `status`/`reason` (or missing-hook error) and ABORT `/release` immediately — before
   Phase S2 / Phase 2.
4. Follow the returned approved instructions with this context: `target_branch`, repo slug
   (`{owner}/{repo}`), and the raw `/release` arguments (`$ARGUMENTS`). If the pre-release
   hook fails or aborts, STOP `/release` immediately — before Phase S2 / Phase 2. Do NOT
   bump versions, create releases, or run `post-release.md`.

**Absent (`status == "absent"`):** continue unchanged; no hook confirmation prompt is shown.

### Scoped Mode Check (after Phase 1)

Check for `release-map.toml` at the repository root (exact filename, repo
root only).

**If ABSENT:** continue with the standard lockstep flow below, unchanged.

**If PRESENT:** run the SCOPED flow instead of Phases 2–5:

- **Phase S2 — Detection:** `myk-pi-tools release plan --json`. If any
  package is errored, show the errors and abort — do not bump. The plan
  only reports WHICH packages changed and their published versions — it
  does NOT decide the next versions. ALSO inspect `unmapped_changes` in
  the plan JSON — ALWAYS, before any other decision: files that changed
  but belong to no package, exclude, or container rebuild-path. If
  non-empty, show them to the user as text IMMEDIATELY (a changed file
  that ships nowhere silently is the broken failure mode) — map the
  path (edit `release-map.toml`) or consciously accept it as
  release-inert. This display is NOT part of Phase S4 approval: it
  happens even when an explicit version was given and even when no
  packages are affected. Then, if no packages are affected, report
  "nothing to release — no package changed since its last publish"
  (plus the unmapped list, if any) and stop.
- **Phase S3 — Changelog + version proposals:** generate the changelog
  with the standard Phase 3 rules, EXCEPT the commit window: scoped
  repos have per-package tags (`name@version`), so do NOT anchor the
  changelog on `release info`'s `last_tag` or its version-branch tag
  filter (`v2.10.*` inference finds no per-package tags and would treat
  the run as a first release) — anchor on each affected package's own
  `anchor` from the plan JSON. Then, for EACH affected package, YOU
  (the LLM) decide the next version. IMPORTANT: a package's history
  reaches back to ITS last publish, which may predate the last repo tag
  — do NOT rely on the changelog alone. For each affected package run
  `git log <anchor>..HEAD --format="%h %s%n%b" -- <its mapped paths>`
  (the plan's JSON carries each package's `anchor` and `changed_files`)
  and apply the standard semver rules to THOSE commits (`feat:` →
  minor, `fix:` → patch, breaking → major). Read FULL messages, not
  just subjects — a `BREAKING CHANGE:` footer lives in the commit body
  and forces major even under a `feat:`/`fix:` subject. The plan does NOT propose versions — you
  do. An explicit version argument (`/release X.Y.Z`) instead sets EVERY
  affected package to that version, skipping per-package decisions.
  Each package versions from ITS OWN registry history only — a package
  skipped for N releases takes the next version after its own last
  publish (e.g. 4.18.0 → 4.19.0), never a jump past the global tag
  sequence.
- **Phase S4 — Approval:** skip the `ask_user` entirely if an explicit
  version was provided in the raw arguments (same contract as lockstep
  Phase 4 — the unmapped-changes display already happened in S2).
  Otherwise: show the changelog, the per-package version
  proposals (`current → proposed`), the plan's skipped-packages list,
  AND any `unmapped_changes` files as text — the human validates the
  detection on every scoped release (a package wrongly skipped is the
  broken failure mode). Then a short `ask_user`: `Release?` with
  options `yes`, `no`, plus one override option per package in the form
  `<name>: <level>` (e.g. `myk-pi-tools: minor`) so the user can adjust
  any package's level before confirming.
- **Phase S5 — Bump:** `myk-pi-tools release bump-scoped --json` with
  one `--set <name>=<version>` per affected package carrying YOUR final
  proposed versions (after any user overrides). Use `--version X.Y.Z`
  instead when the user passed an explicit version. Parse the JSON:
  stage ONLY the files in `updated[]` plus the refreshed lockfile
  (`lockfile.path` when `lockfile.refreshed` is true — `refreshed: false`
  is a warning: run `uv lock` yourself before committing); each entry in `packages[]`
  carries its per-package `tag` (`<name>@<version>`). When
  `pi-orchestrator-config` is among the bumped packages, also prepend its entry
  to `CHANGELOG.md` — `## [<its new version>] - <YYYY-MM-DD>` plus its S3
  changelog entries, newest first — and stage `CHANGELOG.md` with the bump
  files, so the npm tarball carries the notes pi shows under Extension
  Updates. Bump PR, merge,
  and branch sync follow the standard Phase 5 delegation (git-expert /
  github-expert), with the bump PR message `chore: bump version to
  <name1>@<v1>[, <name2>@<v2>...]` (keep the `chore: bump version`
  prefix — it is filtered from changelogs).
- **Phase S6/S7:** release create ONE GitHub RELEASE PER SHIPPED
  PACKAGE, tag `<name>@<version>` from the bump JSON. Each release's
  notes contain ONLY that package's changes: its own version line
  (`<name> — <old> → <new> (<registry>)`), its own changelog entries
  from its S3 per-package window, and a compare link whose base you
  VERIFY before writing it: `git tag -l '<name>@<published>'` first,
  then `git tag -l 'v<published>'` — if neither tag exists (package
  never released under either scheme), use the package's `anchor`
  commit SHA from the plan JSON as the base
  (`compare/<anchor-sha>...<name>@<version>`; GitHub compare accepts
  any ref). NEVER write a compare link with an unverified ref, and
  NEVER list other packages in a
  release's notes — a release that ships only myk-pi-tools must not
  claim pi-orchestrator-config shipped; cut-level context lives in the
  bump PR, not in per-package releases. PASS
  `--title "<name> <version>"` explicitly — without it the release
  title defaults to the raw `name@version` tag. Tags are per-package
  and cannot collide — there is no repo-wide `v<TAG>` in scoped mode.
  Summary lists each release URL and per-package versions.
- **Post-release hook:** strictly AFTER all per-package GitHub releases are successfully
  created AND the target branch is synced/pulled (never on abort, failure, `--dry-run`, or
  "nothing to release"):
  1. FIRST display the created GitHub release URL(s), tag(s), version(s) / updated files,
     and summary — BEFORE any post-release `ask_user` call, so pressing Escape /
     cancelling the hook prompt never hides the already-created release links.
  2. Run `myk-pi-tools release read-hook post --metadata-only` to re-validate the hook
     from the git root post-sync without loading hook content into model context.
  3. On `status == "absent"`: done (no prompt).
  4. On `status == "rejected"`: do NOT retry or roll back the created release(s) — display
     the `reason`.
  5. On `status == "present"`: tell the operator `resolved_path`, `size_bytes`, and
     `sha256`, then call `ask_user` with the question
     `Approve running repo-local hook <resolved_path> (<size_bytes> bytes, sha256:<sha256>)?`
     (options: `yes`, `no`) — REQUIRED even when an explicit version was passed. If the
     user chooses `no` (or cancels), skip the hook without rolling back the created
     release(s).
  6. ONLY after the user confirms `yes`: run
     `myk-pi-tools release read-hook post --expected-sha256 <sha256>`. If
     `status != "present"` (rejected or disappeared/changed), do NOT retry or roll back —
     report the error clearly. Otherwise follow the approved instructions with: created
     release tag(s), release URL(s), bumped version(s), `target_branch`, and `--draft` /
     `--prerelease` flags. If the hook fails during execution, do NOT retry or roll
     back — report the error clearly.

### Phase 2: Version Detection

```bash
myk-pi-tools release detect-versions
```

Parse the JSON output. If version files are found, store them for Phase 4.
If no version files are detected, skip version bumping phases and continue normally.

Store the detect-versions JSON output for use in Phase 4. The key fields are:

- `version_files[].path` -- file path relative to repo root
- `version_files[].current_version` -- current version string
- `count` -- number of detected files (0 means skip version bumping)

### Phase 3: Changelog Analysis & Version

**Group commits by PR number first, then categorize.**

1. Extract the PR number from each commit — check ALL of these locations:
   - Subject suffix: `(#NNN)`
   - Merge commit subject: `Merge pull request #NNN`
   - Commit body: `(#NNN)` pattern (parenthesized only — bare `#NNN` may be an issue reference, not a PR)
2. Group all commits that share the same PR number
3. For each PR group, create ONE changelog entry — use the commit with the
   highest-priority type (`feat:` > `fix:` > `refactor:` > `docs:` > `chore:`)
   as the changelog entry. If multiple commits share the same type, use the one
   with the most descriptive subject. Do NOT use fix-up commits as the entry.
4. Internal fix-up commits within the same PR (e.g., `fix: address review findings (#472)`,
   `fix: review cycle 2 (#472)`) are NOT separate entries — they are implementation
   iterations within the parent PR
5. Only commits WITHOUT a PR reference anywhere (subject or body) get their own entries

Categorize each PR entry by the highest-priority commit type in its group:

- Breaking Changes → MAJOR
- Features (`feat:`) → MINOR
- Bug Fixes (`fix:`), Docs (`docs:`), Maintenance (`chore:`, `refactor:`, `test:`, `ci:`) → PATCH

If a PR group contains both `feat:` and `fix:` commits, categorize as `feat:` (highest priority wins).

**Changelog formatting rules (MANDATORY):**

1. **Use standardized emoji section headers:**
   - `### ⚠️ Breaking Changes`
   - `### ✨ Features`
   - `### 🐛 Bug Fixes`
   - `### 🏗️ Architecture`
   - `### 📚 Documentation`
   - `### 🔧 Maintenance`

2. **Always use PR/issue references, never commit hashes:**
   - ✅ `- **Feature name** — description (#42)`
   - ❌ `- Feature name (c958777)`
   - Extract PR number from merge commit messages or commit body
   - Only fall back to commit hash if absolutely no PR/issue reference exists

3. **Each entry needs a bold title + description:**
   - ✅ `- **Date range filter** — Filter dashboard by date range with URL persistence (#141)`
   - ❌ `- add date range filter to dashboard (#141)`

4. **Semver enforcement:** If ANY `feat:` commit is present, version bump MUST be MINOR minimum, never PATCH.

5. **Always append a compare link at the bottom:**

   ```text
   **Full Changelog**: https://github.com/{owner}/{repo}/compare/{last_tag}...{new_tag}
   ```

Generate changelog from the categorized commits following these rules.

**Version determination:**

1. If the raw arguments contain an explicit version (e.g., `1.17.1`, `2.0.0`), use it directly.
   Skip Phase 4 (User Approval) entirely — the user already told you the version.
2. Otherwise, determine the version bump type from the commit categories and propose a version.

### Phase 4: User Approval

**Skip this phase entirely if an explicit version was provided in the raw arguments.**

Display the proposed release information. If version files were detected in Phase 2,
include them in the approval prompt.

**With version files:**

1. **Display the changelog as regular text first** (NOT inside ask_user):
   - Proposed version and bump type
   - Version files to update (numbered list with current → new version)
   - Full changelog preview

2. **Then call ask_user with a SHORT question only:**
   - Question: `Release vX.Y.Z?` (one line — no changelog, no file list)
   - Options: `yes`, `major`, `minor`, `patch`, `exclude 1`, `exclude 2`, ..., `no`

**IMPORTANT:** The ask_user question MUST be short (one line). All detailed
information (changelog, file list) goes in the text BEFORE the ask_user call.
The user reads the details in the chat, then sees a clean prompt to confirm.

To exclude files, remove them from the list. Pass remaining file paths as
`--files <path>` arguments to `bump-version` in Phase 5.

**Without version files:**

Same pattern -- display changelog as text, then short ask_user question.

### Phase 5: Bump Version (if version files detected)

Skip this phase if no version files were detected in Phase 2.

Run the bump command with the confirmed version and files:

```bash
myk-pi-tools release bump-version <VERSION> --files <file1> --files <file2>
```

Where `<VERSION>` is the version number without `v` prefix (e.g., `1.2.0`, not `v1.2.0`).

Parse the JSON output from bump-version. Only stage the files listed in the
`updated[]` array. If `skipped[]` is non-empty, inform the user which files were
skipped and why before proceeding.

When `pi-orchestrator-config` (the root `package.json`) was bumped, also write
its notes into `CHANGELOG.md`: prepend `## [<VERSION>] - <YYYY-MM-DD>` followed
by that package's changelog entries from Phase 3 (newest first, same bullet
style as the entries already there), and stage `CHANGELOG.md` with the version
files. The npm tarball ships the file and pi shows it under Extension Updates on
the next launch — leave it alone and users keep seeing the previous version's
notes.

**Delegate git and GitHub operations to specialist agents:**

1. **Delegate to `git-expert`:** Create branch, stage files, sync lockfile, commit, push:
   - Create branch: `chore/bump-version-<VERSION>-$(date +%s)` from current HEAD
   - Stage the updated version files
   - If `uv.lock` exists: run `uv lock` then stage `uv.lock`
   - Commit with message: `chore: bump version to <VERSION>`
   - Push the branch
   - **Important:** The branch creation and commit MUST be in separate bash calls
     (enforcement checks branch before execution)

2. **Delegate to `github-expert`:** Create PR and merge:
   - Create PR: title `chore: bump version to <VERSION>`, base `<target_branch>`
   - Merge with `--merge --admin --delete-branch`
   - If admin merge fails (permission denied): ask user to merge manually,
     wait for confirmation, verify PR state is MERGED
   - If other errors: abort the release

3. **Delegate to `git-expert`:** Sync local target branch:
   - Checkout `<target_branch>` and pull from origin

### Phase 6: Create Release

Create a temp file with cleanup, write changelog to it, and create release:

```bash
CHANGELOG_FILE=$(mktemp ${PROJECT_TMP_DIR}/release-XXXXXX.md)
trap "rm -f $CHANGELOG_FILE" EXIT

cat > "$CHANGELOG_FILE" << 'EOF'
<changelog content from Phase 3>
EOF

myk-pi-tools release create {owner}/{repo} {tag} "$CHANGELOG_FILE" [--prerelease] [--draft] [--target {target_branch}]
```

### Phase 7: Summary

Strictly AFTER Phase 6 GitHub release creation succeeds and the target branch is
synced/pulled (never on abort, failure, or `--dry-run`):

1. FIRST display the created GitHub release URL, tag, version / updated files, and
   summary — BEFORE any post-release `ask_user` call, so pressing Escape / cancelling
   the hook prompt never hides the already-created release link. If version files were
   bumped, include the list of updated files in the summary.
2. Run `myk-pi-tools release read-hook post --metadata-only` to re-validate the hook from
   the git root post-sync without loading hook content into model context.
3. On `status == "absent"`: done (no prompt).
4. On `status == "rejected"`: do NOT retry or roll back the created release — display the
   `reason`.
5. On `status == "present"`: tell the operator `resolved_path`, `size_bytes`, and
   `sha256`, then call `ask_user` with the question
   `Approve running repo-local hook <resolved_path> (<size_bytes> bytes, sha256:<sha256>)?`
   (options: `yes`, `no`) — REQUIRED even when an explicit version was passed. If the user
   chooses `no` (or cancels), skip the hook without rolling back the created release.
6. ONLY after the user confirms `yes`: run
   `myk-pi-tools release read-hook post --expected-sha256 <sha256>`. If
   `status != "present"` (rejected or disappeared/changed), do NOT retry or roll back —
   report the error clearly. Otherwise follow the approved instructions with: created
   release tag, release URL, bumped version (if any), `target_branch`, and `--draft` /
   `--prerelease` flags. If the hook fails during execution, do NOT retry or roll back —
   report the error clearly.
