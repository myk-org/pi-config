# Task Tracking (MANDATORY)

## When Tasks Are Required

Required whenever the request — **or work any step sets in motion** — needs **2+ distinct actions**: more than one file to change, code+tests+docs, any workflow
from `05-issue-first-workflow.md` or `20-code-review-loop.md`, multi-item requests, event-conditioned
follow-ups, or when an async result comes back with follow-up work.

**No tasks:** a single-step action, one-file/one-line change, question, explanation, or read-only investigation.

## First Action & Granularity

`Task*` tools live in the `tasks` `codemode` namespace (`await tools.TaskBulkCreate({ ... })`).

- Plan the whole job in **one `TaskBulkCreate` call** listing every step — not one `TaskCreate` per step, and not after the first edit (`TaskCreate` is for a
  single step added later). When `TaskCreate`'s tool description suggests per-step calls, **this rule wins**: one bulk call for the whole job.
- **Before dispatching new work, reconcile the board (MANDATORY):** complete, re-scope, or delete stale tasks.
- One concrete action per task (file + change). For multi-issue work: one task per **stage** per issue (`#<n>: <stage>`).
  Later stages carry `blockedBy` in the bulk create (or wire via `TaskUpdate` `addBlockedBy` after ids exist); file details
  go in the description.

## Lifecycle & Side Questions

- Mark `in_progress` before starting, `completed` immediately after; drop stale tasks with `status: "deleted"`. Status reports come from `TaskList`, not recollection.
- **When an async result arrives, update the board in that same turn:** on success complete the owning task, then plan any follow-up in one `TaskBulkCreate` and
  activate its first stage. A failed agent keeps its task open.
- **Side questions:** answer the question, then resume the next unchecked task.

## Tasks for the User (`assignee: "user"`)

Create one `assignee: "user"` task per owner action (merge, live UI check, approval) instead of writing "you need to do X" in prose:

- Never assign what an agent can do; never start, edit, or complete a `[you]` task on the owner's behalf.
- You **must delete** a still-`pending` obsolete `[you]` task via `TaskUpdate(status: "deleted")` or `TaskBulkDelete` only when created in error or verified done
  externally (e.g. GitHub reports PR `MERGED`) with no close note awaited; never delete `in_progress` or `completed` `[you]` tasks or guess completion.
- When closed, act on the owner's note without re-asking.

## Async Agent taskId (MANDATORY — code-enforced)

Every async call requires `taskId` (omit `taskId` — the call will fail). `"-1"` is only for a single read-only check; any agent editing code, pushing, or
driving a PR must carry a real task id.

**Stage tasks are yours to close:** **NEVER** let a narrow agent task stand in for a stage (auto-complete ends the linked task).
