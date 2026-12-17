---
alwaysApply: false
tools: ["memory_*"]
keywords: ["remember", "dream*", "promotion*", "memory_add", "memory_dream", "memory_consolidate"]
---
# Project Memory — Reference

## When to Write

| Trigger / Event | Category | Notes |
| --- | --- | --- |
| User says "remember" / `/remember` | best fit | Set `pinned: true` |
| User corrects you / "don't do X" / "always do Y" | `lesson` or `preference` | Must pass standing test |
| Something failed or took multiple fix attempts | `mistake` | Include root cause/fix |
| PR merged / decision made / non-obvious pattern found | `done` / `decision` / `pattern` | — |
| One-off permission or task-scoped deliverable/step | — | **NOT a memory** |

## Code-Enforced Memories

For mechanical rules ("when X happens, do/block/warn Y"), pass `trigger`, `action`, and optional `verifier` to `memory_add`:

| Pattern | Enforcement | Example |
| --- | --- | --- |
| Corrects a specific command/tool usage | `trigger` + `block` | "never use git add ." |
| Requires action after a specific change | `trigger` + `run_after <cmd>` | "always deploy after code changes" |
| Wants a warning on a specific pattern | `trigger` + `warn` | "warn when modifying config files" |
| Requires tool A before command B | `verifier` | "always ask_user before gh pr merge" |
| General knowledge / context / facts | **No enforcement** | "buildah chown breaks cache mounts" |

- **Triggers:** `bash_contains <str>`, `bash_regex <pattern>`, `tool_name <name>`, `file_modified <pattern>` (e.g. `*.py`, `Dockerfile`)
- **Actions:** `block` (prevent), `run_after <cmd>` (execute after), `warn` (append warning)
- **Verifier:** `tool_called <tool> before <command>` (checked at `turn_end`, forces retry on violation)

## Dreaming, Skills & Promotions

- **Dreaming (`memory_dream`):** `memory_dream(action="status"|"run"|"auto_on"|"auto_off")` inspects state, triggers consolidation, or toggles auto-dreaming.
- **Skills:** save recurring multi-step workflows (3+ steps, repeated 2+ times, or non-obvious commands) via `/create-skill <name>`.
- **Promotions:** `.pi/memory/promotions.md` graduates recurring lessons (`evidenceCount` ≥ 3 → `skill`/`enforcement`; ≥ 5 → `project_rule`, **propose only —
  NEVER auto-write `rules/` or `.pi/rules/`**).
