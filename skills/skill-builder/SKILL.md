---
name: skill-builder
description: "Create and improve skills. Use when asked to create or save a skill, keep a workflow for later, or improve, optimize, clean up or shorten a SKILL.md ('/create-skill', '/improve-skill')."
builder-version: 1
---

# Build skills

A skill costs money in three places: its description is in **every** request, its text is read again in every request
after it was loaded, and each step it describes costs a model turn. The last one is usually the largest. So:

**What code can do, a script does. What needs judgment stays in the text.**

- **Existing skill** (improve, shorten, correct): read `references/improve.md` in this folder and follow it.
- **New skill**: go on here.

## Create a skill

1. **Name:** `^[a-z][a-z0-9-]*$`, at most 64 characters, says what the skill does. Ask when there is none.
2. **Place:** ask, unless the user said it: **Project** `.pi/skills/<name>/` or **Global** `~/.agents/skills/<name>/`
   (all projects). If the folder exists, improve that skill instead of overwriting it.
3. **Collect from the work just done:** what the task was, the commands that worked, what went wrong and how it was
   solved, how the result was checked. Leave out the detours.
4. **Write `SKILL.md`**, and a script for steps that always go the same way.
5. **Check:** `python3 <this folder>/scripts/skillstat.py <skill folder>` shows the size, missing files and unknown
   programs. Run every command that changes nothing.
6. **Finish:** `skill_adopt(action="improved", name="<name>")` runs this check and records the builder's version in the skill.
7. **Tell the user** the path, and that `/reload` makes the skill available.

```markdown
---
name: <name>
description: "<What it does>. Use when <the words users say, files, situations>."
skill-maintenance: auto
---

# <Title>

## Steps

1. <exact command, and what its result means>
2. <how to check that it worked>

## Pitfalls

- <what goes wrong, and what to do then>
```

## Rules for every skill

- **Description:** one line, at most 200 characters. Pi picks a skill by it alone. Start with `MANDATORY` only when the
  skill must always run. No double quotes inside the quoted value.
- **`skill-maintenance: auto`** lets agents correct the skill when it is wrong. For an existing skill use
  `skill_adopt(action="adopt", name="<name>")` or `/adopt-skill`.
- **`skill-builder: <number>`** is written by `skill_adopt` only. An adopted skill without the current number must be
  improved before it can be changed.
- **At most 80 lines:** exact commands, choices, dangers, checks. No background or history. Put what only some runs need
  into `references/<topic>.md`, and say when to read it.
- **No secrets:** replace keys, tokens and passwords by `$ENV_VAR` or `<API_KEY>`. Skills are plain text.
- **Scripts** do a whole step in one call, print a short result and the details only on failure, can run twice without
  harm, and stop with one clear line instead of guessing. Progress bars only for terminals (`[[ -t 2 ]]`).

Good: ``Run `uv run pytest -q`; for each `FAILED` line run that test again with `-v`.`` Bad: `Run tests and fix issues.`
