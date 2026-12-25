---
alwaysApply: false
tools: ["cron_manage"]
keywords: ["cron*", "schedule*"]
---
# Scheduled Tasks (`cron_manage`)

- To modify an existing cron (schedule, prompt, description, model, or `quiet_on_noop`), call `cron_manage(action="edit", id=...)` with only changed fields
  (`model=""` clears a pinned model) — never `remove` + `add`, which loses ID, history, and paused state.
- Use `action="pause"` / `action="resume"` to temporarily stop/restart without deleting (resuming starts a fresh interval without catching up missed runs).
- For monitoring crons that often find nothing to report, set `quiet_on_noop: true` on `add`/`edit`: worker replies starting with `[NOOP]` record `lastOutcome:
  "noop"` without chat follow-ups; failures and non-`[NOOP]` outputs always deliver.
- Every run is a new worker without this conversation. Never create a cron to "continue the work", "keep going" or "check on progress" of your own task:
  each run rebuilds the context from zero and repeats what is done. Continue in this session.
- When a shell command can tell whether something changed, set `precheck`, so an unchanged check runs no model. When its output is all you need, leave `task` out:
  no model runs at all and only new lines reach this session. Print one line per item, nothing when all is well.
  Open pull requests: `statuspage.py --repo-path . --actions` (`scripts/statuspage/`).
