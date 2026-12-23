---
name: skill-creator
description: "Save successful workflows as reusable pi skills. Use when asked to create or save a skill ('create a skill', '/create-skill') or preserve a workflow."
---

# Create Skills from Experience

## When to Use

After completing a task that involved a non-obvious workflow:

- Multi-step debugging process that worked
- Build/deploy procedure that required specific steps
- Integration pattern that took multiple attempts to get right
- Any workflow where you think "I should remember how to do this"

## How to Create a Skill

1. **Identify the workflow** — what steps did you follow? What worked?
2. **Write the SKILL.md** — save to `.pi/skills/<name>/SKILL.md` (the project's own skills dir)
3. **Keep it specific and actionable** — steps, commands, verification

## SKILL.md Format

```markdown
---
name: skill-name
description: "What this skill does. Use when <concrete user phrases, keywords, files, or triggers>."
skill-maintenance: auto
---

# Skill Title

## When to Use

- Trigger condition 1
- Trigger condition 2

## Steps

1. Step one with exact commands
2. Step two
3. Verification step

## Pitfalls

- Common mistake and how to avoid it
```

## Rules

- **name**: lowercase, hyphenated, max 64 chars
- **description**: one line, at most 200 characters (hard cap — shorten before writing) — Pi ONLY injects `name`
  and `description` on every turn (the body stays unloaded until `description` matches), so keep it short and packed
  with concrete `Use when ...` trigger phrases/keywords users actually type (lead with `MANDATORY` for always-apply
  workflows). Never put double quotes (`"`) inside the double-quoted YAML value — use single quotes (`'...'`) or plain
  text instead
- **skill-maintenance**: always `auto` — opts the skill into maintenance so agents keep it true when it drifts
  (omitting it on a brand-new `.pi/skills/<name>/SKILL.md` auto-adopts on write; existing unmarked loaded skills
  — project, user-global, or symlinked shared — can be opted in with `skill_adopt(action="adopt", name="<name>")`
  or the `/adopt-skill` TUI)
- **Lean body (at most 80 lines — hard cap)**: concrete steps, exact commands, pitfalls, and verification — no
  background, motivation, or history. Move any overflow reference tables, schemas, or long examples into companion
  files in the same skill directory before saving (loaded only when needed)
- **Quiet, token-efficient commands & helper scripts**:
  - Prefer quiet/summary flags on noisy CLIs so successful runs print only a short summary
  - In helper scripts, redirect verbose build/test/deploy logs to a temp file, print a short summary on success, and
    dump the full log only on failure
  - TTY-gate progress bars, spinners, and live tickers with `[[ -t 2 ]]` so non-interactive runs stay clean and compact

## Where to Save

```bash
mkdir -p .pi/skills/<skill-name>
# Write SKILL.md there, with skill-maintenance: auto in the frontmatter
```

Project skills under `.pi/skills/` are automatically discovered in this project. Global skills live under
`~/.agents/skills/<skill-name>/SKILL.md` and are available across all projects.

## Good vs Bad Skills

**Good skill:** Specific procedure with exact commands

```text
## Steps
1. Run `uv run pytest tests/ -q` to get baseline
2. Check for `FAILED` in output
3. If failures, run `uv run pytest tests/test_specific.py -v` for details
```

**Bad skill:** Vague advice

```text
## Steps
1. Run tests
2. Check results
3. Fix issues
```
