# Skill Self-Improvement

A skill is an instruction file a future session reads instead of rediscovering a workflow. It rots when
the code it documents moves: a renamed flag, a deleted script, a step that now fails.

Skill maintenance keeps your adopted skills true while you work, without a background model call:

- Pi's built-in `pi.getCommands()` supplies every skill loaded into the session (project `.pi/skills/` and
  `.agents/skills/`, user-global `~/.pi/agent/skills/` and `~/.agents/skills/`, and symlinked shared skills),
  falling back to `.pi/skills/` only when `pi.getCommands()` is unavailable;
- a skill you maintain carries `skill-maintenance: auto` in its frontmatter;
- while you use an adopted skill, a failed step triggers one mid-turn steer nudge to fix it;
- `write`/`edit`/`multi_edit` skill changes across all scopes (plus direct `.pi/skills/` tree diffs) are
  recorded in `.pi/data/skill-review.jsonl` and summarized in one line at turn end;
- a skill that does not follow the current rules for skills is
  [improved before it is changed](#outdated-skills-are-improved-first).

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

## Outdated Skills Are Improved First

The bundled `skill-builder` skill holds the rules for good skills. It has a version, and each skill that was created or
improved with it records that version in its frontmatter:

```markdown
---
name: searxng
description: Search with the local SearXNG instance. Use for web search.
skill-maintenance: auto
skill-builder: 1
---
```

Before an agent changes a file of an adopted skill, Pi compares the two:

| `skill-builder` in the skill | What happens |
| --- | --- |
| Same as the builder, or newer | The change goes on |
| Missing or older | The first change is refused, and the agent gets the builder's instructions. It improves the skill, finishes with `skill_adopt(action="improved", name="<name>")`, and then makes its change |

- **Once per skill:** after the refusal, the skill is open for the rest of the session. The improvement costs time and tokens,
  but only once for each skill and builder version.
- **The version is written by code only:** `skill_adopt(action="improved")` first runs the builder's `skillstat.py --check`,
  which fails for a broken frontmatter, a wrong name, a missing description or a missing file of the skill. A version that an
  agent writes itself is put back, after a background command when that command ends.
- **Unfinished work:** when an agent changed an opened skill and ends without the last step, it gets one message to finish.
- **New skills** are open at once and finish with the same call. A skill that was deleted and written again is a new skill.
- **Subagents,** and so the dream pass, cannot improve a skill. They are refused, carry on with
  their other work, and report it to the main session.
- **Not checked:** skills without `skill-maintenance: auto`, skills of packages, skills that are a single file, and every
  skill when `skill-builder` is not loaded. `/adopt-skill`, removing a skill, and Git commands such as `git pull` stay free.

> [!NOTE]
> Shell commands are checked by their text: redirects, `tee`, `sed -i`, `cp`, `mv` and similar, and inline Python or Node
> code. A script that builds the path itself, or that is already on disk, is not recognized. Neither is a new skill that a
> shell command creates, until Pi has loaded it.

The version of the builder goes up only when its rules for skills change, not with each release. PiDash shows an `outdated`
badge in the **Skills** details, and `GET /api/skills` has `builderVersion`, `outdated` and `outdatedCount`.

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

## Prompt-Injection Scan on Skill Writes

With `decision_model_enabled: true`, `scanSkillTextForPromptInjection()` scans the new skill text before a skill file is written or patched. It blocks injection attempts with attribution and tags allowed writes in the turn-end notice. On any decision error or timeout the write goes ahead as without the decision model.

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

- **Text comes with the refusal:** the first refused call makes the gate send the full skill text (up to
  48,000 bytes) as the next message, so no extra turn is spent on reading the file. The gate opens
  when that message reaches the model. Longer skills must be read with `read`.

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

After a compaction, the text of the skills that were loaded (up to 48,000 bytes) is sent again: in the
same run when the work goes on, or with your next prompt. So the next edit is not refused for it.

### PiDash Visibility

PiDash exposes `requireBeforeWork` on `GET /api/skills` (per-skill boolean plus top-level
`requireBeforeWork` list and `requireBeforeWorkCount`) and displays a `require-before-work` badge next to
opted-in skills in the **Skills** details (sidebar icon and overview page).

## Related Pages

- [Background Memory Consolidation (Dreaming)](background-dreaming.html) — the dream pass, which creates
  maintained skills
- [Commands and Tools](commands-and-tools.html) — `/create-skill`, `/improve-skill` and the other workflow commands
- [Memory Architecture](memory-architecture.html) — topic files and scoring
