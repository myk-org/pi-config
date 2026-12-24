/**
 * Cross-module guard for delegated subagent task text.
 *
 * The mandatory-skills gate registers a guard for the current session; the
 * subagent tool invokes it on each task AFTER chain `{previous}` expansion so
 * a publishing instruction produced by an earlier step cannot bypass the
 * PR-mode read requirement. Uses `globalThis` + `Symbol.for` so the guard
 * survives `ctx.reload()` and crosses module boundaries without a circular
 * import.
 */

import { createLogger } from "./logger.js";

const log = createLogger("delegated-task-guard");

export type DelegatedTaskGuard = (task: string) => string | null;

const GUARD_KEY = Symbol.for("pi-config.delegatedTaskGuard");

/** Register (or clear) the process-wide delegated-task guard. */
export function setDelegatedTaskGuard(guard: DelegatedTaskGuard | null): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (guard) {
    g[GUARD_KEY] = guard;
  } else {
    delete g[GUARD_KEY];
  }
  log.debug("delegated_task_guard_set", { active: guard !== null });
}

/**
 * Return a block reason when the registered guard rejects `task`, or null when
 * no guard is registered or the task is allowed.
 */
export function checkDelegatedTaskGuard(task: string): string | null {
  const g = globalThis as unknown as Record<symbol, unknown>;
  const guard = g[GUARD_KEY];
  if (typeof guard !== "function") return null;
  const reason = (guard as DelegatedTaskGuard)(task);
  if (reason) {
    log.debug("delegated_task_guard_blocked", { taskChars: task.length });
  }
  return reason;
}
