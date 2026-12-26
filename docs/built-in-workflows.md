# Built-in Workflow Commands

Built-in workflow commands cover implementation, review, release, memory, glossary, and diagnostic bug-reporting tasks. Text after the command name is passed to the command as its raw arguments.

> **Note:** Commands that invoke `myk-pi-tools` require `uv` (`uvx`) on `PATH` and run `uvx myk-pi-tools@latest` on demand. See [myk_pi_tools CLI Reference](cli-reference.html) for the underlying CLI commands.

## Implementation Commands

### `/implement`

Runs a three-stage workflow: scout the codebase, build an implementation plan, then apply the code changes.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `<task>` | string | (required) | Task description to explore, plan, and implement. |

**Return value / effect:** Produces a scoped code exploration summary, an implementation plan, and the resulting code changes.

```text
/implement Add rate limiting to the login endpoint
```

### `/implement-and-review`

Implements a task, runs parallel review passes, then performs a follow-up fix pass.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `<task>` | string | (required) | Task description for implementation and review. |

| Review pass | Purpose |
| :--- | :--- |
| Quality | Code quality review |
| Guidelines | Project guideline adherence |
| Security | Bug and security review |
| Docs | Documentation review |
| Spec | Specification compliance review |

**Return value / effect:** Applies the requested changes, gathers review feedback from parallel review passes, then fixes the reported issues.

```text
/implement-and-review Refactor the settings loader to support env overrides
```

> **Tip:** For planning without code changes, use `/scout-and-plan <task>` (see Other Built-in Prompts below).

## Review Commands

### `/issue-review`

Reviews a GitHub issue for spec quality, feasibility, and scope, then updates the issue body after user approval.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `[issue number or URL]` | string | auto-detect | Issue number, full GitHub issue URL, or empty to auto-detect. |

| Auto-detect source | Order | Description |
| :--- | :--- | :--- |
| Branch name | 1 | Extracts issue numbers from branch names such as `feat/issue-42-...` or `fix/issue-42-...` |
| Assigned issues | 2 | Uses `gh issue list --assignee @me --state open --limit 1` |
| User input | 3 | Prompts the user if nothing is detected |

**Prerequisites:** GitHub CLI (`gh`) authenticated and repository access available.

**Return value / effect:** Creates a multi-step review plan, gathers issue context, reviews the issue from multiple angles, and edits the issue body with the approved fixes.

```text
/issue-review
/issue-review 42
/issue-review https://github.com/owner/repo/issues/42
```

### `/pr-review`

Reviews a GitHub pull request, presents findings, posts selected inline comments, and stores the posted comments.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `[PR number or URL]` | string | current branch PR | Pull request number, full GitHub PR URL, or empty to auto-detect from the current branch. |

**Prerequisites:** `uv` (`uvx`) and `gh`.

**Return value / effect:** `pr prepare-review` clones the PR, reads all comments and writes one context file (a few seconds, no model). Pi then runs review passes for quality, guidelines, security, docs, and spec, and `pr publish-review` posts the selected findings and stores them for later review cycles. A finding on a line outside the diff goes to the nearest line of the diff, or into a normal PR comment when the file is not in the diff. After the findings table, one question decides the mode: `Post all`, `Skip all`, or `Decide one by one` (a decision per finding — roughly one turn per finding, plus one more when you skip with a reason or stop early).

```text
/pr-review
/pr-review 123
/pr-review https://github.com/owner/repo/pull/123
```

### `/review-local`

Reviews local changes without posting to GitHub.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `[base branch]` | string | staged + unstaged changes | Base branch to diff against. If omitted, reviews local staged and unstaged changes and new files. |

**Return value / effect:** Checks that there is a diff, runs the same five review passes used by `/pr-review`, merges findings, and presents them in the session.

```text
/review-local
/review-local main
/review-local feature/other-branch
```

### `/refine-review`

Fetches the user’s pending GitHub review comments, refines them, and optionally submits the review.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `<PR URL>` | string | (required) | Full GitHub pull request URL containing the pending review. |
| `[instructions]` | string | empty | Optional refinement guidance included in the command arguments. |

**Prerequisites:** `uv` (`uvx`) and an existing pending review on the target PR.

**Return value / effect:** Fetches pending comments, generates refined versions, lets the user accept or edit them, updates them on GitHub, and optionally submits the review with **Request changes**. Submitted comments are stored for later `/pr-review` runs.

```text
/refine-review https://github.com/owner/repo/pull/123
```

See [Automating Code Reviews](automating-code-reviews.html) for automated PR review workflows.

## Release Command

### `/release`

Creates a GitHub release from commit history and optionally updates version files before creating the release.

| Parameter / Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `[version]` | string | auto-detect bump | Explicit version to release. If omitted, `myk-pi-tools release notes` proposes the next version from the commits, and you confirm or change it. |
| `--auto` | flag | off | Auto-decides version bump(s) from conventional commits and skips the approval prompt in both lockstep and scoped modes. Combinable with `--prerelease`, `--draft`, `--target`, and `--tag-match`; `--dry-run` still previews only, and an explicit `[version]` takes precedence if both are passed. |
| `--dry-run` | flag | off | Previews the release workflow without creating the release. |
| `--prerelease` | flag | off | Marks the release as a prerelease. |
| `--draft` | flag | off | Creates the release as a draft. |
| `--target <branch>` | string | current or auto-detected target | Target branch to validate and release from. |
| `--tag-match <pattern>` | string | none | Tag glob used during release info lookup. |

**Prerequisites:** `uv` (`uvx`), a clean working tree, the correct target branch, and a synced remote.

**Return value / effect:** Validates release state, inspects version files, drafts a changelog with one entry per pull request (`myk-pi-tools release notes`; the model only rewrites the texts for users), and after your approval runs `myk-pi-tools release ship` in the background: it bumps the versions, opens the pull request, waits for its checks, merges, and creates the GitHub release. When it stops, for example because the pull request needs an approval, it says how to continue.

```text
/release
/release 1.17.1
/release --auto
/release --dry-run
/release --prerelease
/release --draft
```

#### Release lifecycle hooks

`/release` detects two optional repo-local hooks, `.pi/prompts/pre-release.md` and
`.pi/prompts/post-release.md`. `uvx myk-pi-tools@latest release info` detects them deterministically
as canonical regular files inside the repository root — this works under
`outside_cwd_access="deny"` for both tracked and gitignored files, and rejects escaping,
dangling, or looping symlinks and non-regular files.

- `release info` reports each hook's `resolved_path`, `size_bytes`, and `sha256` (enforcing
  a 32 KiB regular-file UTF-8 limit) without exposing hook bytes to the model.
- A rejected `.pi/prompts/pre-release.md` OR `.pi/prompts/post-release.md` — escaping,
  dangling, or looping symlink, broken `.pi/prompts` parent symlink, non-regular file, or
  unresolvable git root — aborts a real `/release` before version detection, bumping, or
  release creation.
- **`pre-release.md`** runs after validation and before version detection, with
  `target_branch`, the repo slug, and the raw `/release` arguments. A failing or rejected
  hook aborts `/release` before any version bump or release creation.
- **`post-release.md`** runs strictly after GitHub release creation succeeds, in both
  lockstep and scoped (`release-map.toml`) modes — never on abort, failure, or
  nothing-to-release — with release tag(s), URL(s), bumped version(s), `target_branch`,
  and `--draft` / `--prerelease` flags. The release URL(s) and summary are printed BEFORE
  running the hook, so a hook failure never hides them. If it fails or is rejected at that
  point, `/release` does not retry or roll back the published release(s).
- Present hooks are read and executed directly via
  `uvx myk-pi-tools@latest release read-hook <pre|post>` (using `O_NOFOLLOW` from the git root — safe
  from nested subdirectories and across branch syncs) without an extra confirmation
  prompt. `read-hook` also keeps `--metadata-only` and `--expected-sha256 <sha256>` as
  optional flags.
- `--dry-run` skips execution and reads, and reports detection status for both hooks even
  if a validation fails or there is nothing to release.
- Absent hooks leave existing `/release` behavior unchanged.

## Memory And Skill Commands

### `/remember`

Stores a pinned project memory.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `<what to remember>` | string | (required) | Memory content to store. |

| Category | Meaning |
| :--- | :--- |
| `lesson` | Something learned |
| `decision` | Design or architecture choice |
| `mistake` | Something to avoid repeating |
| `pattern` | Recurring convention or approach |
| `done` | Completed task or milestone |
| `preference` | User preference |

**Return value / effect:** Chooses a category, runs the memory add workflow with `--pinned`, and confirms the saved memory.

```text
/remember Prefer uv over pip for all Python installs in this repo
```

See [Curating Project Memory](curating-project-memory.html) for memory storage and organization.

### `/create-skill`

Creates a reusable skill from the current conversation.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `[name]` | string | prompt if empty | Skill name. Must be lowercase, hyphenated, start with a letter, and be at most 64 characters. |
| Scope | choice | ask user | Where to create the skill: **Global** or **Project**. |

| Scope | Location | Effect |
| :--- | :--- | :--- |
| Global | `~/.agents/skills/<name>/SKILL.md` (copied by you — the skill write guard refuses agent writes outside the project) | Skill is available across projects |
| Project | `.pi/skills/<name>/SKILL.md` | Skill is available only in the current project |

Both forms carry `skill-maintenance: auto` in the frontmatter, which is what lets a later agent patch the skill when it drifts (see [Skill Self-Improvement](skill-self-improvement.html)).

**Return value / effect:** Extracts the completed workflow from the current conversation and writes a `SKILL.md` file with frontmatter and step-by-step instructions.

```text
/create-skill debug-container-build
/create-skill
```

See [Managing Custom Agents](managing-custom-agents.html) for related customization patterns.

### `/improve-skill`

Makes an existing skill faster, cheaper and correct, without changing what it is for.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `[name or folder]` | string | measures your skills and asks | The skill to improve. |

**Return value / effect:** Saves a backup, checks every command and path the skill names, moves steps that always go the same way into a script, shortens the text, tests the result, and reports sizes and corrected facts. Safety rules are never dropped silently.

```text
/improve-skill debug-container-build
```

Both commands use the bundled `skill-builder` skill, so asking in plain words works too.

## Glossary Command

### `/domain-model`

Scans code identifiers and drafts or updates a root `CONTEXT.md` glossary.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `[focus area]` | string | full codebase | Optional focus area to narrow the glossary scan. |

**Return value / effect:** Identifies project-specific terms from code, compares them with any existing `CONTEXT.md`, and presents a draft glossary for approval or editing.

```text
/domain-model
/domain-model providers and sessions
```

## Review Database Command

### `/query-db`

Runs review analytics queries through `uvx myk-pi-tools@latest db`.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `<query>` | string | (required for useful output) | Database subcommand and flags after `db`. |

**Prerequisites:** `uv` (`uvx`).

| Example query | Effect |
| :--- | :--- |
| `stats --by-source` | Shows stats grouped by review source |
| `stats --by-reviewer` | Shows stats grouped by reviewer author |
| `patterns --min 2` | Shows recurring dismissed patterns |
| `dismissed --owner X --repo Y` | Lists dismissed comments for a repository |
| `query "SELECT * FROM comments WHERE status='skipped' LIMIT 10"` | Runs a custom SELECT query |

**Return value / effect:** Executes the requested review database query and prints the results using the underlying CLI behavior.

```text
/query-db stats --by-source
/query-db patterns --min 2
/query-db dismissed --owner myk-org --repo pi-config
/query-db query "SELECT * FROM comments WHERE status='skipped' LIMIT 10"
```

## Diagnostic Command

### `/report`

Collects a redacted runtime snapshot and recent session `warn`/`error` log tail, checks documentation and active configuration to rule out expected behavior, searches open and recently closed GitHub issues for duplicates, and asks for confirmation before filing or commenting.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `[issue summary]` | string | prompt if empty | Optional short description of the unexpected behavior or bug. |

**What it collects (`$0` via `scripts/diagnostic-report-collect.mjs`):**

- Runtime versions (`pi`, `pi-orchestrator-config`, `myk-pi-tools`, Node) and OS (`platform`, `release`, `arch`).
- Redacted working directory, active git branch/commit/dirty state, and detected GitHub repository slug.
- Last 40 `warn`/`error` lines across `~/.pi/logs/<logger>/<session-id>/*.log`, flat `<logger>/<session-id>.log` files, and `file-logger` fallback directories, irreversibly stripped of credentials, secret env values, auth/cookie headers, and home-directory usernames.

**Return value / effect:** Displays the diagnostic bundle, docs/config verdict, and duplicate check results, then calls `ask_user` before creating a new GitHub issue or commenting on an existing duplicate. Also available as the bundled `bug-report` skill when asking to report a bug in plain conversation.

```text
/report
/report pidash sidebar fails to update after /reload
```

## Other Built-in Prompts

These are also shipped as prompt templates in `prompts/`, and are registered by Pi itself rather than by an extension.

| Command | Purpose |
| :--- | :--- |
| `/afk [instructions]` | Signals away presence: tells the agent to skip `ask_user`, continue current work under normal project rules and permissions, defer steps requiring interactive user approval, and list any questions or deferred items for when you return. |
| `/scout-and-plan <task>` | Scout pass plus a plan, with no code changes. Use this when you want to review the approach before applying it. |
| `/qodo-review [--autofix] [--fast\|--deep] [--ticket <url>] [path ...]` | Reviews local changes with Qodo before committing or opening a PR. |
| `/review-handler [--autorabbit] [--autoqodo] [--no-wait-rate-limit]` | Processes every outstanding review source (human, Qodo, CodeRabbit) for the current PR. |
| `/review-handler-status` | Shows live status of the `/review-handler` agents. |
| `/coderabbit-rate-limit [PR number]` | Waits out a CodeRabbit rate limit and re-triggers the review. |
| `/create-coms-feature-manager` | Generates a coms feature-manager prompt customized for the current project. |

## Shared Command Behavior

### Argument Handling

| Behavior | Effect |
| :--- | :--- |
| Text after command name | Passed to the command as raw arguments |
| Empty required argument | Command aborts or prompts, depending on the workflow |
| Interactive choice needed | Command asks the user through the Pi UI |

### Side Effects

| Command area | Possible side effect |
| :--- | :--- |
| Implementation | Code changes |
| Issue and PR review | GitHub issue or PR updates |
| Release | Version bumps, changelog generation, GitHub release creation |
| Memory and skill | Memory entries or `SKILL.md` files |
| Glossary | `CONTEXT.md` creation or update |
| Diagnostic | Optional GitHub issue creation or duplicate comment (only after `ask_user` approval) |

> **Warning:** Commands that mutate GitHub state, create releases, or write project files may prompt for confirmation before final actions.

See [Creating Slash Commands](custom-slash-commands.html) for custom prompt commands and [myk_pi_tools CLI Reference](cli-reference.html) for the underlying CLI details.

## Related Pages

- [Creating Slash Commands](custom-slash-commands.html)
- [myk_pi_tools CLI Reference](cli-reference.html)
- [Automating Code Reviews](automating-code-reviews.html)
- [Managing Custom Agents](managing-custom-agents.html)
- [Curating Project Memory](curating-project-memory.html)
