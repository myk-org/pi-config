# Project Memory

`memory_*` tools live in the `memory` `codemode` namespace (`session_search` lives in `runtime`; rare admin tools `memory_consolidate`/`memory_dream` are `deferred`,
discoverable via `searchTools`/`describeNamespace`; all callable via `codemode`, batchable via `Promise.allSettled`). Detailed code-enforced triggers, dreaming, and
promotion rules load automatically on `memory_*` calls or memory/dream/promotion keywords.

## Proactive Rules (MANDATORY)

- **`memory_search`** — call first before answering questions about prior sessions, user preferences, or past decisions.
- **`memory_reinforce`** — call whenever an existing memory is relevant to the current task to prevent decay.
- **`memory_add`** — save immediately after any turn worth remembering (do NOT wait for dreaming or shutdown).
  Duplicates auto-reinforce. For mechanical rules ("never/always do X"), pass `trigger` + `action`.
- **`memory_remove` / `memory_edit`** — remove or update outdated, inaccurate, or superseded entries.
- **`memory_topics` / `session_search`** — inspect topic counts or search past conversation summaries.

## Quality, Scope & Standing Test

- **One line (~100 chars max)**, specific and actionable ("do X" / "don't do Y"), preserving tool/project/workflow scope (never over-generalize).
- **Pinned (`pinned: true`):** ONLY when the user explicitly says "remember" / `/remember`.
- **Standing test:** would this apply to a future, unrelated task? If no → NOT memory. **NEVER memorize:** rejected/abandoned ideas, unfinished discussions,
  unimplemented requirements, one-off permissions, or task-scoped steps. Memorize **outcomes**, not **intentions**.
- **Capacity:** Situation report header shows `%` of budget — add freely `<80%`; consolidate before adding `>80%`.

## Conflict Resolution

When `memory_add` reports a contradiction:

1. Call `ask_user` to ask which rule is correct — never decide for the user.
2. If confirmed changed, retry `memory_add` with `overrideConflicts: true` (auto-supersedes non-pinned entries).
3. Pinned entries are never auto-superseded: remove/edit via `memory_remove` / `memory_edit` per explicit user instruction first, then add.
