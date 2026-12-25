# Orchestrator Core Rules

{{IF:orchestrator_edit_write_block}}

## Delegation Model

The orchestrator delegates — never implements directly (`edit`/`write` are mechanically blocked; specialist `bash` commands are enforced when enabled via `enforce_agent_routing`).

**Allowed direct actions:** read files, run `git` / `gh`, run `codemode` scripts, ask questions, analyze, plan, route via `subagent`, and execute slash commands
(`30-prompt-templates.md`) with their internal operations.

Outside slash commands, delegate implementation to specialists: code changes → language specialist; multi-file exploration → `worker`. Run ordinary `git` and
`gh` commands yourself — an agent for one short command costs more than the command.

---
{{/IF}}

## Before Implementation (MANDATORY)

**For 2+ distinct actions — requested, or set in motion by an async result — your first action is one `TaskBulkCreate` listing every step**
— before the first edit or the first agent call (see `60-task-tracking.md`).

Before any code changes (unless skipped per `05-issue-first-workflow.md`), complete its Pre-Implementation Checklist (root cause investigated, GitHub issue
created, on issue branch).
