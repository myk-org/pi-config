# Skill Self-Improvement

A skill is an instruction file a future session reads instead of rediscovering a workflow. It rots when
the code it documents moves: a renamed flag, a deleted script, a step that now fails.

Skill maintenance keeps your adopted skills true while you work, without a background model call or
blocking tool guards:

- Pi's built-in `pi.getCommands()` supplies every skill loaded into the session (project `.pi/skills/` and
  `.agents/skills/`, user-global `~/.pi/agent/skills/` and `~/.agents/skills/`, and symlinked shared skills),
  falling back to `.pi/skills/` only when `pi.getCommands()` is unavailable;
- a skill you maintain carries `skill-maintenance: auto` in its frontmatter;
- while you use an adopted skill, a failed step triggers one mid-turn steer nudge to fix it;
- `write`/`edit`/`multi_edit` skill changes across all scopes (plus direct `.pi/skills/` tree diffs) are
  recorded in `.pi/data/skill-review.jsonl` and summarized in one line at turn end;
- no `write`/`edit` or `bash` calls are ever blocked.

## The Marker

```markdown
---
name: searxng
description: Search with the local SearXNG instance. Use for web search.
skill-maintenance: auto
---
```

`skill-maintenance: auto` is the whole opt-in. It marks a skill as adopted so agents keep it true as they
use it, and enables the mid-turn steer nudge when a step fails. There is no setting to turn on.

Skills are created marked: the `/create-skill` workflow and the dream pass both stamp the marker, and
writing a brand-new `SKILL.md` under `<project>/.pi/skills/<name>/SKILL.md` (in either the main checkout or
a linked worktree) without it automatically stamps `skill-maintenance: auto` and the maintainer instruction
on write.

## `/adopt-skill`

Opens a zero-arg fullscreen TUI overlay listing all adoptable non-package skills loaded into the session (project, user-global, `.agents/skills/`, or symlinked shared skills), showing each skill's `maintained` vs `unmarked` status. Press `Space` to multi-select and `a` or `Enter` to adopt one or more selected skills at once (or use the `skill_adopt` tool programmatically).

```text
/adopt-skill
```

It inserts `skill-maintenance: auto` into the frontmatter (creating frontmatter when the file has none) and
prepends the instruction that tells an agent what adoption asks of it:

> **IMPORTANT — keep this skill true:** this skill is adopted and it is your responsibility to fix or improve
> it whenever it is wrong, incomplete, or misleading while you use it. Pi only loads `name` and `description`
> at startup, so if routing missed, add concrete user trigger phrases/keywords to its `description` (lead with
> `MANDATORY` for always-apply workflows; use single quotes or plain text inside double-quoted YAML), then say
> one line: `Skill updated: <name> — <why>`.

Shipped package skills (`origin === "package"`, paths under `node_modules/.../skills/`, or symlinks pointing
to a registered package skill) are excluded from `/adopt-skill`. Re-running on a maintained skill answers
*already maintained*.

## Mid-Turn Nudge

When an adopted skill was used during the current turn (invoked via `/skill:<name>` or read from its skill
directory across any scope) and a tool call fails, Pi sends one `steer` nudge per adopted skill asking the
agent to fix the skill or note why it still applies. Unmarked skills never trigger a nudge.

## Provenance

Every skill change made via `write`, `edit`, or `multi_edit` across any scope is recorded as it happens in
`.pi/data/skill-review.jsonl`, one JSON line per file:

```json
{"skill":"searxng","action":"patched","file":"SKILL.md","sessionId":"…","turnId":"…:42","at":"2026-01-01T00:00:00.000Z"}
```

`action` is `patched` when the file already existed and `written` when it was created. Attribution comes from
the write call itself, so each line names the session and turn that made the change. Records are appended
(`O_APPEND`), so two sessions writing at once cannot overwrite each other; the file is rotated once it passes
1 MB. Provenance covers `write`/`edit`/`multi_edit` tool changes across all scopes; shell edits to
external, user-global, or symlinked skill paths are not snapshotted.

## The Notice

After the turn (or at the start of the next turn if a turn was aborted), if a skill file changed via
`write`/`edit`/`multi_edit` across any scope or via direct `.pi/skills/` tree diffs, Pi shows one line:

```text
📙 Self-improvement review: Skill 'image-pixel-measurement' patched · Skill 'homeassistant' written (references/voice-pe-ecosystem.md)
```

One line per turn, one entry per skill, and nothing when nothing changed. The content of an edit is
deliberately not reported — the action is the signal, and the provenance record has the file. Shell edits to
external, user-global, or symlinked skill paths are not snapshotted and do not appear in the turn-end notice.
If the provenance write fails, the line says so instead of claiming the change was recorded.

## Post-Task Skill & Overlay Curator (Dreaming Queue)

When a session completes a reusable multi-step workflow (`>= 3` distinct verified completed tasks via `TaskUpdate` / `TaskBulkUpdate`, or an owner-revised workflow detected from task subject/description revisions, reopened tasks, user completion notes, or direct `evaluateProcedureCandidate` evaluation), skill maintenance sanitizes the candidate and quietly appends it to `.pi/memory/procedure-candidates.jsonl` for background Dreaming review — emitting **zero** TUI toast notifications:

- **Sanitized before queueing (fail-closed):** `sanitizeProcedureText` strips personal home paths (`/home/<user>`, `/Users/<user>`, `C:\Users\<user>`, and active `homeDir` → `~`), built-in credentials and inline secret key/value pairs including composite names like `AWS_ACCESS_KEY_ID` (via `extensions/shared/redaction-spans.ts` + `extensions/shared/secret-patterns.mjs`), email addresses (`<email>`), UUIDs (`<id>`), session IDs/ULIDs (`<session-id>`), and ticket/issue references (`<ticket>`) in a single bounded span pass, failing closed to `[REDACTED:TRUNCATED]` if a flood exceeds the span or regex match cap while keeping SSH git remotes, `$ENV_VAR` templates, and standard tokens (`UTF-8`, `SHA-256`, `ISO-8601`) intact.
- **Verified, deduplicated task tracking:** real task subjects are cached from `TaskCreate` / `TaskBulkCreate` / `TaskList` / `TaskGet` / `TaskUpdate` / `TaskBulkUpdate`; refused or missing updates are ignored, completions are deduplicated by `taskId`, and completed steps reset immediately after queueing a candidate so subsequent tasks do not repeat stale entries.
- **Silent bounded Dreaming queue:** `appendProcedureCandidate` writes compact JSONL records (`timestamp`, `kind`, `suggestedName`, `title`, `steps`, `reason`, optional `overlayFor`) to `.pi/memory/procedure-candidates.jsonl` (`0o600`, capped at 100 entries under a shared file lock, fail-soft, no `ctx.ui.notify` toast).
- **Dreaming consolidation (Step 3c):** during background dreaming, Step 3c reads `.pi/memory/procedure-candidates.jsonl` alongside past sessions, discards one-off or task-scoped items (such as closing a single ticket or routine PR steps), and only creates/updates `.pi/skills/<name>/SKILL.md` or records a `skill` candidate in `promotions.md` for genuinely reusable recurring workflows; `onComplete` then drains the processed snapshot entries under the shared queue lock while preserving any concurrent appends.
- **Opt-in decision-model filter & prompt-injection guard (`decision_model_enabled`):** when `decision_model_enabled: true`, `classifyAndQueueProcedureCandidate()` evaluates each procedure candidate with a 3-way `choice` (`create_new_skill` / `update_existing_skill` / `discard_noise`) plus a `prompt_injection` `bool` check against a compact summary of currently loaded skills (`pi.getCommands()` and `.pi/skills/`). Routine noise (`discard_noise`) and injection payloads are discarded immediately without writing to `procedure-candidates.jsonl` (incrementing `filteredNoiseProcedures` / `blockedInjectionWrites` on `/api/decision-model`), `update_existing_skill` records target skill context, and novel workflows (`create_new_skill`) are retained with `[decision-model: <provider>/<model> · <outcome>]` attribution. In addition, `scanSkillTextForPromptInjection()` scans candidate skill text on `tool_call` before auto-writing or patching skill files, blocking injection writes with attribution and tagging allowed writes in the turn-end notice. Any decision error or timeout falls back cleanly to the static queue and write behavior.

## Mandatory Skills (`require-before-work`)

Any loaded skill can opt into a mandatory gate by adding `require-before-work` to its YAML frontmatter.
Two modes are supported:

- `require-before-work: true` (or `work`) — the broad work gate: blocks `edit`, `write`, `subagent`,
  `TaskCreate`, `TaskBulkCreate`, and work-starting `bash` commands until the skill is read.
- `require-before-work: pr` — the PR/issue publishing gate: blocks only `gh`/`glab` issue/PR/MR
  publishing actions and `git push` until the skill is read, while leaving generic edits, writes,
  tasks, branches, and commits alone.

This works across every skill root Pi discovers — project `.pi/skills/`, user `~/.pi/agent/skills/` and
`~/.agents/skills/`, and symlinked skills — with no settings key required and zero system-prompt
auto-injection or token overhead.

```markdown title=".pi/skills/team-workflow/SKILL.md"
---
name: team-workflow
description: Team branch naming, commit checklist, and release steps.
require-before-work: true
---
```

```markdown title=".pi/skills/pr-workflow/SKILL.md"
---
name: pr-workflow
description: PR publishing checklist.
require-before-work: pr
---
```

### How the Gate Works

- **Zero-cost no-op when unused:** if no loaded skill sets `require-before-work`, the gate exits
  immediately without blocking any tool.
- **Blocks work-starting actions until read (`true`/`work`):** once one or more loaded skills opt into
  the broad mode, `edit`, `write`, `subagent`, `TaskCreate`, `TaskBulkCreate`, and positive
  work-starting `bash` commands (GitHub/GitLab issue/PR/MR creation via `gh`/`glab` and git
  branch/worktree creation, commit, or push via `git`) are blocked until every opted-in skill has been
  read in full via `read` in the current session. Unrelated CLIs (such as `rex`, `rg`, `uv`, `podman`,
  `kubectl`) and read-only commands are never blocked.
- **Blocks only PR/issue publishing until read (`pr`):** `pr`-mode skills never block generic `edit`,
  `write`, `TaskCreate`, `TaskBulkCreate`, `git branch`, `git commit`, `git checkout -b`,
  `git worktree add`, or read-only `gh pr view/list/checks`. They hard-block only `gh issue create|new`,
  `gh pr create|new|merge|review|edit|close|reopen|ready|comment`, `glab issue create|new`,
  `glab mr create|new|merge|approve|note|close|reopen|update`, and `git push` until the skill is read.
  `subagent` delegation is blocked only when the delegated task text is PR/issue publishing work
  (including chain steps after `{previous}` expansion); unrelated delegation remains allowed.
- **Symlink-safe, full-read, and failure-safe:** reads are matched against the skill file's canonical
  `realpath` so symlinked paths unlock reliably; partial or truncated `read` calls must cover the
  skill's full instructions (across one or more reads) before unlocking, and failed or errored `read`
  calls never unlock the gate.

### Exemptions

The gate only restricts work-starting tools and leaves exploration, communication, and self-maintenance
unblocked:

- Pure Q&A turns (no tool calls)
- `read`, `trail_*`, `coms_*`, `ask_user`, and all non-work `bash` commands (read-only tools and unrelated CLIs like `rex`)
- `write` calls under `.pi/tmp/`
- `edit` or `write` targeting an opted-in mandatory skill's own `SKILL.md` (prevents self-edit deadlocks)
- Subagent workers running with `PI_SUBAGENT_CHILD=1` (automatically bypassed)
- Supervised COMS peers/agents running with `PI_COMS_SUPERVISED_PEER=1` (automatically bypassed; the
  interactive main session is never skipped)

### Session Lifecycle

Unlocked skill state resets on `session_compact`, `session_start` with `startup`/`new`/`resume`/`fork`,
`session_tree`, and `session_shutdown` (non-`reload`), ensuring compaction or branch switches cannot
drop mandatory skill instructions. Deploy reloads (`session_shutdown`/`session_start` with
`reason: "reload"`) preserve `loadedRealPaths` and partial-read intervals while still refreshing skill
discovery caches, so a deploy reload never forces a re-read.

### PiDash Visibility

PiDash exposes `requireBeforeWork` on `GET /api/skills` (per-skill boolean plus top-level
`requireBeforeWork` list and `requireBeforeWorkCount`) and displays a `require-before-work` badge next to
opted-in skills in the collapsible **Skills** sidebar section.

## Related Pages

- [Background Memory Consolidation (Dreaming)](background-dreaming.html) — the dream pass, which creates
  maintained skills
- [Commands and Tools](commands-and-tools.html) — `/create-skill` and the other workflow commands
- [Memory Architecture](memory-architecture.html) — topic files, scoring, and promotion
