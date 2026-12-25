---
description: Create a GitHub release with automatic changelog generation
argument-hint: "[version] [--auto] [--dry-run] [--prerelease] [--draft]"
---

## Raw Arguments

```text
$ARGUMENTS
```

# GitHub Release Command

Creates a GitHub release with a changelog from conventional commits, and updates version files first when the repository has them.

- `/release` - Propose a version and ask
- `/release 1.17.1` - Use this version, do not ask
- `/release --auto` - Use the version the commits ask for, do not ask
- `/release --dry-run` - Preview only
- `/release --prerelease`, `/release --draft` - Kind of GitHub release
- `--target <branch>`, `--tag-match <pattern>` - Release from another branch, or count from other tags

An explicit version wins over `--auto`. `--dry-run` wins over everything: it never asks, bumps, creates a release, or reads or runs a hook.

Run every command as `uvx myk-pi-tools@latest release ...` (needs `uv` on `PATH`). Exception: when releasing `pi-config` itself with
unreleased changes under `myk_pi_tools/release/`, use `uvx --from . myk-pi-tools`.

Below, **scoped** means that `release-map.toml` exists at the repository root: every changed package gets its own version, tag and
release. Without it the repository is released as one (**lockstep**).

## 1. Validate

```bash
uvx myk-pi-tools@latest release info --no-commits [--target <branch>] [--tag-match <pattern>]
```

On a version branch such as `v2.10` it finds the target and the tags by itself.

- `hooks` is missing or malformed: STOP and tell the user to run `uvx --refresh myk-pi-tools@latest --version`.
- With `--dry-run`: report both hooks now (`status`, and `resolved_path`, `size_bytes`, `sha256` or `reason`), also when a check below fails.
- `validations.all_passed` is not `true`: report what failed and STOP.
- A hook is `"rejected"`: never read that path. On a real release show the `reason` and STOP.

## 2. Pre-release hook

Only when `hooks.pre_release.status` is `"present"` and this is not a dry run. Do not ask for confirmation.

1. Run `uvx myk-pi-tools@latest release read-hook pre`. Any status other than `"present"`: show it and STOP.
2. Follow the returned instructions. Context for them: target branch, `{owner}/{repo}`, and the raw arguments above.
3. The hook fails or aborts: STOP. Nothing was bumped or released yet.

## 3. Notes and version

```bash
uvx myk-pi-tools@latest release notes [--version <explicit version>] [--tag-match <pattern>]
uvx myk-pi-tools@latest release detect-versions   # lockstep only: the version files, `count: 0` means there is nothing to bump
```

The first command does the counting: `packages[]` has per package (lockstep: one without a name) the proposed `version`, the `tag`, and a
`draft` with one entry per pull request in the right section and a compare link that works. `details` has the commit texts behind the entries.

- `errored` is not empty: show it and STOP.
- `unmapped_changes.files` is not empty: always show them. These files changed but belong to no package; the user can map them in `release-map.toml`.
- `packages` is empty: report "nothing to release" and STOP.
- `version` is `null` (no earlier release, or a version that is not X.Y.Z): choose the version from the version files and add the missing tag.

Then write the notes from each `draft`:

- Rewrite every entry for users as `- **Short title** — what changed for them (#42)`. Use `details`, not a second look at the commits.
- Keep the sections, the references and the compare link. An entry for a big internal redesign goes to `### 🏗️ Architecture`. Never name another package in the notes of this one.
- Scoped: start the notes with `` `<name>` — <current> → <version> (<registry>) ``.
- The version follows semver from the commit types; do not change it yourself. If a change looks breaking and no commit says so, say that when
  you ask for approval, and name the version it would be (`versions`). With `--auto`, stop and report it instead of releasing.

## 4. Approve

Show as text: `current → version` per package, the version files, `skipped` packages, and the notes. Then:

- `--dry-run`: STOP here.
- Explicit version or `--auto`: continue without asking.
- Otherwise call `ask_user` with one short line, `Release vX.Y.Z?` (scoped: `Release?`). Options lockstep: `yes`, `major`, `minor`, `patch`,
  `exclude <n>` per version file, `no`. Options scoped: `yes`, `no`, and `<name>: <level>` per package. The numbers for each level are in `versions`.
  After another level, put its version in the title line, the tag and the compare link.

## 5. Release

1. Write the notes of each release to a file in the project temp directory.
2. Only when `pi-orchestrator-config` is released: prepend its notes to `CHANGELOG.md` as `## [<version>] - <YYYY-MM-DD>` plus the entries in
   the style of the entries already there, and add `--include CHANGELOG.md` below. Pi shows this file to users after an update.
3. Run this once with `background_command`, then end your turn; the result wakes you. It bumps the versions and the lock file, opens the
   pull request, waits for its checks, merges, updates the target branch, and creates the releases. Do none of that yourself.

```bash
uvx myk-pi-tools@latest release ship --target <branch> --release <tag>=<notes-file> [--release <tag>=<notes-file>] [--exclude <version-file>] [--prerelease] [--draft]
```

It prints JSON. `status` is `"released"`: remove the notes files and go on. `"failed"`: show `error` and STOP. Never merge with `--admin` and never
finish the steps by hand. When the user solved it (approved or merged the pull request, fixed a check), run what `resume` says.

## 6. Summary and post-release hook

Only after every release was created and the target branch is up to date:

1. FIRST show the release URLs, tags, versions and updated files, so that a failing hook cannot hide them.
2. Run `uvx myk-pi-tools@latest release read-hook post`, without asking. `"absent"`: done. `"rejected"`: show the `reason`.
3. `"present"`: follow the instructions. Context for them: tags, URLs, versions, target branch, and the `--draft` / `--prerelease` flags.
4. The hook fails: report it. Never retry it or roll back a release.
