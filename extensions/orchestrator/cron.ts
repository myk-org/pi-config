/** Cron tasks with session and project scopes. Durable project delivery is at-least-once. */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { getProjectTmpDir } from "./utils.js";
import { Type } from "typebox";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import type { TooltipContent } from "../shared/tui-tooltip.js";
import { sendTrackedDelivery } from "../shared/queued-deliveries.js";
import { COMMAND_CRON_LIMITS, runCronPrecheck, type CronPrecheckRunner } from "./cron-precheck.js";
import { formatCronSchedule, formatCronStatusSlot, cronStateLabel, toCronStatusTaskView, type CronPauseResult, type CronScopeResult } from "./cron-status-format.js";
import { parseModelOverride } from "./parse-model-override.js";
import { openCronStatusOverlay } from "./cron-status-ui.js";
import { clearSlot, clearSlotTooltip, setSlot, setSlotTooltip } from "./status-bar.js";
import { hasInteractiveTui, isBrowserDispatch, isHeadlessChildSession } from "../shared/live-ctx.js";
import { acquireLeaderLock, applyCronRunOutcomeUpdate, assertPrecheckSupported, hasCronWork, durableCronSupported, isCronNoopOutput, isLeaderLockCurrent, isPrecheckUnchanged, normalizePrecheck, validatePrecheckFields, type CronPrecheckState, mutateDurableCronStore, readDurableCronStore, readDurableCronStoreOutcome, recordDurableCronRunOutcome, refreshLeaderLock, releaseLeaderLock, setDurableCronPaused, validateDurableCronTask, type CronLockOwner, type CronRunOutcome, type CronScope, type DurableCronTask } from "./cron-store.js";

export { isCronNoopOutput, type CronRunOutcome } from "./cron-store.js";

/** Concise instruction appended to worker prompts when `quiet_on_noop` is enabled. */
export const CRON_QUIET_NOOP_PROMPT_SUFFIX =
  '\n\nIf nothing changed or requires attention since the last run, your whole reply must be one plain line that starts with [NOOP] (optionally followed by a brief reason, e.g. "[NOOP] no changes"). If there is something to report, do not write [NOOP] anywhere.';

/** Longest message of a cron without a task. */
const COMMAND_CRON_MAX_CHARS = 4_000;
const EDITABLE_CRON_FIELDS = ["description", "task", "model", "interval_seconds", "at_hour", "at_minute", "quiet_on_noop", "precheck"] as const;

const log = createLogger("cron");
/** Loaded at startup: an update deletes this build's folder, so importing it when a cron runs would fail. */
const agentsModule = import("./agents.js");
export interface CronTask { id: string; scope: CronScope; cwd: string; description: string; task: string; intervalMs?: number; atHour?: number; atMinute?: number; /** "provider/model-id" or bare "model-id"; undefined inherits the normal resolution chain. */ model?: string; /** Paused by the user: kept, never armed (issue #1087). */ paused?: boolean; /** Suppress parent followUp chat turn when a successful worker replies starting with `[NOOP]`. */ quiet_on_noop?: boolean; precheck?: string; precheckState?: CronPrecheckState; /** Number of completed/executed runs recorded for this cron. */ runCount?: number; /** Outcome of the most recent completed run. */ lastOutcome?: CronRunOutcome; /** Worker run id that last updated `lastOutcome`, used for idempotent/late-result reconciliation. */ lastRunId?: string; /** Start timestamp of the completed run that last updated `lastOutcome`. */ lastOutcomeStartedAt?: number; createdAt: number; lastRun?: number; nextRun?: number; leader?: boolean; }
type Timer = ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>;
const durable = (scope: CronScope) => scope === "project";
let sessionStore = "";
function sessionStoreFor(ctx: any): string {
  let id: unknown;
  try { id = ctx.sessionManager?.getSessionId?.(); } catch { return ""; }
  // A process ID survives /new. Only pi's session ID preserves session scope across /reload.
  return typeof id === "string" && id ? path.join(getProjectTmpDir(ctx.cwd), `cron-${createHash("sha256").update(id).digest("hex")}.json`) : "";
}
function readSessionTasks(file: string): unknown[] {
  try { const value = JSON.parse(fs.readFileSync(file, "utf8")); return Array.isArray(value) ? value : []; } catch { return []; }
}
function validateSessionCronTask(task: unknown): asserts task is CronTask {
  const value = task as CronTask;
  if (!value || typeof value !== "object" || typeof value.id !== "string" || !value.id || typeof value.description !== "string" || typeof value.task !== "string" || !hasCronWork(value) || !Number.isFinite(value.createdAt)) throw new Error("Invalid session cron task");
  validateSchedule({ interval_seconds: value.intervalMs === undefined ? undefined : value.intervalMs / 1000, at_hour: value.atHour, at_minute: value.atMinute });
  if (value.model !== undefined && (typeof value.model !== "string" || !parseModelOverride(value.model))) throw new Error("Invalid session cron model");
  if (value.paused !== undefined && typeof value.paused !== "boolean") throw new Error("Invalid session cron paused flag");
  if (value.quiet_on_noop !== undefined && typeof value.quiet_on_noop !== "boolean") throw new Error("Invalid session cron quiet_on_noop flag");
  validatePrecheckFields(value);
  if (value.runCount !== undefined && (!Number.isInteger(value.runCount) || value.runCount < 0)) throw new Error("Invalid session cron runCount");
  if (value.lastOutcome !== undefined && value.lastOutcome !== "delivered" && value.lastOutcome !== "noop" && value.lastOutcome !== "error") throw new Error("Invalid session cron lastOutcome");
  if (value.lastRunId !== undefined && (typeof value.lastRunId !== "string" || !value.lastRunId)) throw new Error("Invalid session cron lastRunId");
  if (value.lastOutcomeStartedAt !== undefined && !Number.isFinite(value.lastOutcomeStartedAt)) throw new Error("Invalid session cron lastOutcomeStartedAt");
  if ((value.lastRun !== undefined && !Number.isFinite(value.lastRun)) || (value.nextRun !== undefined && !Number.isFinite(value.nextRun))) throw new Error("Invalid session cron timestamp");
}
function writeSessionTasks(file: string, tasks: Iterable<CronTask>) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify([...tasks]), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}
export const qualifyCronId = (task: Pick<CronTask, "scope" | "id">) => `${task.scope === "project" ? "persist" : "session"}:${task.id}`;
function parseQualifiedId(qualified: string): { scope: CronScope; id: string } | null {
  const [kind, id] = qualified.split(":", 2);
  const scope = kind === "persist" ? "project" : kind as CronScope;
  return id && (scope === "session" || scope === "project") ? { scope, id } : null;
}
function syncTaskFields(target: CronTask, source: CronTask): void {
  target.description = source.description;
  target.task = source.task;
  target.intervalMs = source.intervalMs;
  target.atHour = source.atHour;
  target.atMinute = source.atMinute;
  target.model = source.model;
  target.paused = source.paused;
  target.quiet_on_noop = source.quiet_on_noop;
  target.precheck = source.precheck;
  target.precheckState = source.precheckState;
  target.runCount = source.runCount;
  target.lastOutcome = source.lastOutcome;
  target.lastRunId = source.lastRunId;
  target.lastOutcomeStartedAt = source.lastOutcomeStartedAt;
  target.lastRun = source.lastRun;
  target.nextRun = source.nextRun;
  target.leader = source.leader;
}
function sameSchedule(
  a: Pick<CronTask, "intervalMs" | "atHour" | "atMinute">,
  b: Pick<CronTask, "intervalMs" | "atHour" | "atMinute">,
): boolean {
  return a.intervalMs === b.intervalMs && a.atHour === b.atHour && a.atMinute === b.atMinute;
}
function projectStore(cwd: string) { return path.join(cwd, ".pi", "cron", "crons.json"); }
function validateSchedule(details: any) {
  const interval = details.interval_seconds;
  const hour = details.at_hour;
  const minute = details.at_minute;
  if (interval !== undefined && (hour !== undefined || minute !== undefined)) throw new Error("specify either interval_seconds or at_hour/at_minute, not both");
  if (interval !== undefined && (!Number.isFinite(interval) || interval < 10)) throw new Error("interval_seconds must be finite and at least 10 seconds");
  if (hour !== undefined && (!Number.isInteger(hour) || hour < 0 || hour > 23)) throw new Error("at_hour must be an integer from 0 to 23");
  if (minute !== undefined && (!Number.isInteger(minute) || minute < 0 || minute > 59)) throw new Error("at_minute must be an integer from 0 to 59");
  if (minute !== undefined && hour === undefined) throw new Error("at_minute requires at_hour");
}
function applyCronPatch<T extends CronTask | DurableCronTask>(current: T, details: any): { updated: T; scheduleChanged: boolean } {
  const hasEdit = EDITABLE_CRON_FIELDS.some((key) => details[key] !== undefined);
  if (!hasEdit) throw new Error(`at least one field to update is required (${EDITABLE_CRON_FIELDS.join(", ")})`);

  const taskText = details.task !== undefined ? details.task : current.task;
  if (typeof taskText !== "string") throw new Error("task must be a string");

  const description = details.description !== undefined ? details.description : current.description;
  if (typeof description !== "string" || !description.trim()) throw new Error("description must be a non-empty string");

  const model = details.model !== undefined ? normalizeModel(details.model) : current.model;

  if (details.quiet_on_noop !== undefined && typeof details.quiet_on_noop !== "boolean") {
    throw new Error("quiet_on_noop must be a boolean");
  }
  const quiet_on_noop = details.quiet_on_noop !== undefined ? details.quiet_on_noop : current.quiet_on_noop;

  const precheck = details.precheck !== undefined ? normalizePrecheck(details.precheck) : current.precheck;
  assertPrecheckSupported(precheck, taskText);
  if (!hasCronWork({ task: taskText, precheck })) throw new Error("a task or a precheck command is required");
  // A different question or a different task must run once before anything can be skipped.
  const precheckState = precheck === current.precheck && taskText === current.task ? current.precheckState : undefined;

  let intervalMs = current.intervalMs;
  let atHour = current.atHour;
  let atMinute = current.atMinute;
  if (details.interval_seconds !== undefined || details.at_hour !== undefined || details.at_minute !== undefined) {
    if (details.interval_seconds !== undefined && (details.at_hour !== undefined || details.at_minute !== undefined)) {
      throw new Error("specify either interval_seconds or at_hour/at_minute, not both");
    }
    if (details.interval_seconds !== undefined) {
      validateSchedule({ interval_seconds: details.interval_seconds });
      intervalMs = details.interval_seconds * 1000;
      atHour = undefined;
      atMinute = undefined;
    } else if (details.at_hour !== undefined) {
      validateSchedule({ at_hour: details.at_hour, at_minute: details.at_minute });
      intervalMs = undefined;
      atHour = details.at_hour;
      atMinute = details.at_minute ?? 0;
    } else {
      if (current.atHour === undefined) throw new Error("at_minute requires at_hour");
      validateSchedule({ at_hour: current.atHour, at_minute: details.at_minute });
      atMinute = details.at_minute;
    }
  }

  const scheduleChanged = intervalMs !== current.intervalMs || atHour !== current.atHour || atMinute !== current.atMinute;
  const updated: T = {
    ...current,
    description,
    task: taskText,
    intervalMs,
    atHour,
    atMinute,
    model,
    ...(quiet_on_noop !== undefined ? { quiet_on_noop } : {}),
    precheck,
    precheckState,
    nextRun: scheduleChanged ? undefined : current.nextRun,
  };
  return { updated, scheduleChanged };
}
/** Normalize a "provider/model-id" or "model-id" override; undefined means no own model. */
function normalizeModel(spec: unknown): string | undefined {
  if (typeof spec !== "string" || !spec.trim()) { log.debug("cron_model_absent", { reason: typeof spec === "string" ? "blank" : "missing" }); return undefined; }
  const parsed = parseModelOverride(spec);
  if (!parsed) { log.warn("cron_model_rejected", { spec: spec.slice(0, 120) }); throw new Error('model must be "provider/model-id" or "model-id"'); }
  log.debug("cron_model_normalized", { spec: spec.trim().slice(0, 120), provider: parsed.provider, model: parsed.model });
  return parsed.provider ? `${parsed.provider}/${parsed.model}` : parsed.model!;
}
function nextDelay(task: CronTask) { if (task.intervalMs) return task.intervalMs; const target = new Date(); target.setHours(task.atHour!, task.atMinute!, 0, 0); if (+target <= Date.now()) target.setDate(target.getDate() + 1); return +target - Date.now(); }

/** What the scheduler may do with a task right now; a paused task keeps its definition and no timer. */
export function decideCronArm(task: { paused?: boolean; scope: CronScope; leader?: boolean }): "skip" | "arm" {
  if (task.paused) return "skip";
  if (task.scope === "project" && !task.leader) return "skip";
  return "arm";
}

function formatCronCountdown(nextRun: number | undefined, now: number): string {
  if (nextRun === undefined || !Number.isFinite(nextRun)) return "n/a";
  const diffSec = Math.max(0, Math.round((nextRun - now) / 1000));
  if (diffSec < 60) return `in ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) return secs > 0 ? `in ${mins}m ${secs}s` : `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `in ${hours}h ${remMins}m` : `in ${hours}h`;
}

/** Build the footer `crons` slot hover tooltip listing scheduled crons, next run, and last outcome. */
export function buildCronFooterTooltip(
  cronTasks: readonly CronTask[],
  now = Date.now(),
  theme?: Theme,
): TooltipContent {
  const fg = (color: Parameters<Theme["fg"]>[0], text: string): string => {
    if (!theme) return text;
    try { return theme.fg(color, text); } catch { return text; }
  };

  const lines: string[] = [];
  if (cronTasks.length === 0) {
    lines.push(fg("dim", "No scheduled cron tasks."));
  } else {
    for (const task of cronTasks) {
      const state = task.paused ? "paused" : cronStateLabel(task);
      const stateBadge = task.paused
        ? fg("warning", "⏸ paused")
        : state === "active"
          ? fg("success", "● active")
          : fg("muted", `○ ${state}`);
      const schedule = formatCronSchedule(task);
      const nextStr = task.paused ? "" : ` · next ${formatCronCountdown(task.nextRun, now)}`;
      const outcomeStr = task.lastOutcome
        ? ` · last ${fg(
            task.lastOutcome === "error" ? "error" : task.lastOutcome === "delivered" ? "success" : "dim",
            task.lastOutcome,
          )}`
        : "";
      const desc = (task.description || task.id).replace(/\s+/g, " ").trim();
      const shortDesc = desc.length > 36 ? `${desc.slice(0, 35)}…` : desc;
      lines.push(`${stateBadge} ${shortDesc} ${fg("dim", `[${schedule}]`)}${nextStr}${outcomeStr}`);
    }
  }

  let activeCount = 0;
  let waitingCount = 0;
  let pausedCount = 0;
  for (const t of cronTasks) {
    if (t.paused) pausedCount++;
    else if (cronStateLabel(t) === "active") activeCount++;
    else waitingCount++;
  }
  let title = "Scheduled Crons";
  if (cronTasks.length > 0) {
    const summaryParts: string[] = [];
    if (activeCount > 0) summaryParts.push(`${activeCount} active`);
    if (waitingCount > 0) summaryParts.push(`${waitingCount} waiting`);
    if (pausedCount > 0) summaryParts.push(`${pausedCount} paused`);
    title = `Crons (${summaryParts.join(", ")})`;
  }

  return {
    title,
    lines,
    footerHint: "/cron for details",
  };
}

export function registerCron(pi: ExtensionAPI, spawnAsyncAgent: any, options: { runPrecheck?: CronPrecheckRunner; redact?: (text: string, ctx: any) => string } = {}): {
  getCronTasks: () => CronTask[];
  togglePaused: (id: string) => CronPauseResult;
  setScope: (id: string, targetScope: CronScope) => CronScopeResult;
  syncProjectCrons: () => void;
} {
  if (isHeadlessChildSession()) {
    const reason = process.env.PI_COMS_SUPERVISED_PEER === "1"
      ? "Unavailable in supervised COMS peer"
      : "Unavailable in subagent child";
    return {
      getCronTasks: () => [],
      togglePaused: () => ({ ok: false, paused: false }),
      setScope: (_id, scope) => ({ ok: false, scope, error: reason }),
      syncProjectCrons: () => {},
    };
  }
  const tasks = new Map<string, CronTask>(); const timers = new Map<string, Timer>();
  const owned = new Map<string, CronLockOwner>(); const instanceId = randomUUID(); let ctx: any; let watchers: fs.FSWatcher[] = []; let health: ReturnType<typeof setInterval> | undefined;
  function cleanupRuntime(releaseLocks = true) {
    log.debug("cron_cleanup_runtime", { timers: timers.size, watchers: watchers.length, locks: owned.size, releaseLocks });
    if (health) clearInterval(health); health = undefined;
    for (const id of [...timers.keys()]) stop(id);
    for (const watcher of watchers) try { watcher.close(); } catch (error: any) { log.warn("cron_watcher_close_failed", { code: error?.code }); }
    watchers = [];
    if (releaseLocks) for (const [file, owner] of owned) {
      releaseLeaderLock(file, owner);
      owned.delete(file);
    }
    else owned.clear();
  }
  const stores = () => ctx ? [{ scope: "project" as const, file: projectStore(ctx.cwd) }] : [];
  function updateStatus() {
    try {
      const text = ctx?.hasUI ? formatCronStatusSlot([...tasks.values()], ctx.ui.theme) : undefined;
      if (text) setSlot("crons", text, ctx);
      else if (text === "") clearSlot("crons", ctx);
    } catch {}
    pi.events.emit("pidash:cron-status", { count: tasks.size, tasks: [...tasks.values()].map(t => ({ id: qualifyCronId(t), scope: t.scope, description: t.description, schedule: formatCronSchedule(t), lastRun: t.lastRun, nextRun: t.nextRun, leader: t.leader, paused: t.paused === true, quiet_on_noop: t.quiet_on_noop === true, has_precheck: t.precheck !== undefined, runCount: t.runCount, lastOutcome: t.lastOutcome })) });
  }
  setSlotTooltip("crons", (theme) => buildCronFooterTooltip([...tasks.values()], Date.now(), theme));
  /** Persist run timestamps without clobbering peer edits, `paused`, or a changed schedule (#1089, #1381). */
  function persist(task: CronTask, kind: "lastRun" | "nextRun" | "precheckState"): boolean {
    try {
      if (task.scope === "session") { if (sessionStore) writeSessionTasks(sessionStore, [...tasks.values()].filter(t => t.scope === "session")); return true; }
      const file = projectStore(task.cwd);
      const owner = owned.get(file);
      if (!task.leader || !owner || !isLeaderLockCurrent(file, owner)) {
        log.warn("cron_persist_fenced", { id: qualifyCronId(task), kind, reason: "leader_lease_lost" });
        return false;
      }
      let scheduleMismatch = false;
      mutateDurableCronStore(file, old => old.map(t => {
        if (t.id !== task.id) return t;
        if (kind === "precheckState") return { ...t, precheckState: task.precheckState } as DurableCronTask;
        if (kind === "lastRun") return { ...t, lastRun: task.lastRun } as DurableCronTask;
        if (!sameSchedule(t, task)) { scheduleMismatch = true; return t; }
        return { ...t, nextRun: task.nextRun } as DurableCronTask;
      }));
      if (scheduleMismatch) {
        log.info("cron_persist_schedule_mismatch", { id: qualifyCronId(task) });
        syncStore("project", file);
        return false;
      }
      return true;
    } catch (error: any) { log.error("cron_persist_failed", qualifyCronId(task), error?.message || error); return false; }
  }
  interface CronRunCompletionEvent {
    cronTaskId: string;
    cronCwd?: string;
    runId: string;
    startedAt?: number;
    quietOnNoop: boolean;
    text: string;
    isError: boolean;
    isLate?: boolean;
  }
  /**
   * Record completion outcome (`delivered`, `noop`, `error`) and run history by stable cron UUID.
   * Works across scope moves, `/reload`, project switches, late result ingestion, and leader handoffs
   * without mutating dispatch-start `lastRun` or clobbering peer edits.
   */
  function recordCronRunOutcome(event: CronRunCompletionEvent) {
    const suppressed = event.quietOnNoop && !event.isError && isCronNoopOutput(event.text);
    const outcome: CronRunOutcome = event.isError ? "error" : suppressed ? "noop" : "delivered";
    const live = tasks.get(event.cronTaskId);
    if (!live) {
      const fallbackCwd = event.cronCwd || ctx?.cwd;
      if (fallbackCwd) {
        try {
          const res = recordDurableCronRunOutcome(projectStore(fallbackCwd), {
            id: event.cronTaskId,
            runId: event.runId,
            startedAt: event.startedAt,
            outcome,
            isLate: event.isLate === true,
          });
          if (res.found) {
            if (suppressed) {
              log.info("cron_noop_suppressed", { id: `persist:${event.cronTaskId}`, runId: event.runId, runCount: res.runCount, preview: event.text.trim().slice(0, 120) });
            } else {
              log.debug("cron_run_completed", { id: `persist:${event.cronTaskId}`, runId: event.runId, outcome, runCount: res.runCount, isLate: event.isLate === true });
            }
            return;
          }
        } catch (error: any) {
          log.error("cron_run_outcome_persist_failed", { id: event.cronTaskId, runId: event.runId, error: error?.message || String(error) });
        }
      }
      log.debug("cron_run_outcome_skipped_missing", { id: event.cronTaskId, runId: event.runId });
      return;
    }
    if (live.scope === "session") {
      const next = applyCronRunOutcomeUpdate(live, {
        runId: event.runId,
        startedAt: event.startedAt,
        outcome,
        isLate: event.isLate === true,
      });
      live.runCount = next.runCount;
      live.lastOutcome = next.lastOutcome;
      live.lastRunId = next.lastRunId;
      live.lastOutcomeStartedAt = next.lastOutcomeStartedAt;
      if (sessionStore) {
        try { writeSessionTasks(sessionStore, [...tasks.values()].filter(t => t.scope === "session")); }
        catch (error: any) { log.error("cron_run_outcome_session_persist_failed", { id: qualifyCronId(live), error: error?.message || String(error) }); }
      }
    } else {
      try {
        const res = recordDurableCronRunOutcome(projectStore(live.cwd), {
          id: live.id,
          runId: event.runId,
          startedAt: event.startedAt,
          outcome,
          isLate: event.isLate === true,
        });
        if (res.found) {
          live.runCount = res.runCount;
          live.lastOutcome = res.lastOutcome;
          live.lastRunId = res.lastRunId;
          live.lastOutcomeStartedAt = res.lastOutcomeStartedAt;
        }
      } catch (error: any) {
        log.error("cron_run_outcome_durable_persist_failed", { id: qualifyCronId(live), runId: event.runId, error: error?.message || String(error) });
      }
    }
    updateStatus();
    if (suppressed) {
      log.info("cron_noop_suppressed", { id: qualifyCronId(live), runId: event.runId, runCount: live.runCount, preview: event.text.trim().slice(0, 120) });
    } else {
      log.debug("cron_run_completed", { id: qualifyCronId(live), runId: event.runId, outcome, runCount: live.runCount, isLate: event.isLate === true });
    }
  }
  /** Write only the `paused` flag of the stored record; true when it reached the store. */
  function persistPaused(task: CronTask, paused: boolean): boolean {
    try {
      if (durable(task.scope)) return setDurableCronPaused(projectStore(task.cwd), task.id, paused);
      if (sessionStore) writeSessionTasks(sessionStore, [...tasks.values()].filter(t => t.scope === "session").map(t => (t.id === task.id ? { ...t, paused } : t)));
      return true;
    } catch (error: any) { log.error("cron_pause_write_failed", { id: qualifyCronId(task), paused, reason: error?.message || error }); return false; }
  }
  type StoredTaskState = "active" | "paused" | "removed" | "read_error";
  /** Re-read and validate a durable task's record so peer edits, pauses, removals, and read errors stay accurate. */
  function storedTaskState(task: CronTask): StoredTaskState {
    if (!durable(task.scope)) return task.paused === true ? "paused" : "active";
    const file = projectStore(task.cwd);
    const outcome = readDurableCronStoreOutcome(file);
    if (outcome.status === "read_error") {
      log.warn("cron_store_transient_error", { id: qualifyCronId(task), file, reason: outcome.reason });
      return "read_error";
    }
    const stored = outcome.status === "ok" ? outcome.tasks.find(t => t?.id === task.id) : undefined;
    if (!stored) {
      log.debug("cron_record_missing", { id: qualifyCronId(task), file, status: outcome.status });
      return "removed";
    }
    try { validateDurableCronTask(stored); } catch (error: any) {
      log.warn("cron_store_invalid_record", { id: qualifyCronId(task), file, reason: error?.message || error });
      return "read_error";
    }
    syncTaskFields(task, { ...stored, leader: task.leader });
    return task.paused === true ? "paused" : "active";
  }
  function dispatchCronCommand(command: string): void {
    try {
      pi.appendEntry("cron-user-message", { command });
      (pi as any).events?.emit?.("cron:dispatch-command", { command });
    } catch (err: any) {
      log.warn("cron_provenance_record_failed", { error: err?.message || String(err) });
    }
    pi.sendUserMessage(command, { deliverAs: "followUp" });
  }
  /** Run the command of a cron without a task and send the lines that were not sent yet. No LLM. */
  async function runCommandCron(task: CronTask, command: string, startedAt: number, isCurrent: () => boolean): Promise<void> {
    const result = await (options.runPrecheck ?? runCronPrecheck)(command, task.cwd, ctx, COMMAND_CRON_LIMITS);
    if (!isCurrent()) { log.debug("cron_execution_fenced", { id: qualifyCronId(task), reason: "stale_timer" }); return; }
    // The command may have run for minutes: another session can own, pause, change or remove the cron by now.
    const file = projectStore(task.cwd);
    if (durable(task.scope) && !(owned.get(file) && refreshLeaderLock(file, owned.get(file)!))) {
      log.warn("cron_execution_fenced", { id: qualifyCronId(task), reason: "leader_lease_lost_before_dispatch" });
      election(); return;
    }
    const state = storedTaskState(task);
    if (state !== "active" || task.precheck !== command || task.task.trim()) {
      log.debug("cron_execution_fenced", { id: qualifyCronId(task), reason: state === "active" ? "changed_during_run" : state });
      if (state === "removed") { stop(task.id); tasks.delete(task.id); updateStatus(); }
      return;
    }
    const key = (line: string) => createHash("sha256").update(line).digest("hex").slice(0, 16);
    const lines = result.ok
      ? new Map(result.output.split("\n").map((line) => line.trimEnd()).filter(Boolean).map((line) => [key(line), line]))
      : new Map([[key(result.reason), `The command failed: ${result.reason}${result.stderr ? `\n${result.stderr}` : ""}`]]);
    const sent = new Set(task.precheckState?.sent);
    const fresh = [...lines].filter(([hash]) => !sent.has(hash));
    // Send whole lines up to the limit; the others stay unsent and follow with the next run.
    let size = 0;
    const fits = fresh.findIndex(([, line]) => (size += line.length + 1) > COMMAND_CRON_MAX_CHARS);
    const shown = fits < 0 ? fresh : fresh.slice(0, Math.max(1, fits));
    if (shown.length > 0) {
      const all = shown.map(([, line]) => line).join("\n");
      const text = options.redact ? options.redact(all, ctx) : all;
      const notes = [
        ...(text.length > COMMAND_CRON_MAX_CHARS ? [`(this line is cut: ${text.length - COMMAND_CRON_MAX_CHARS} more characters)`] : []),
        ...(shown.length < fresh.length ? [`(${fresh.length - shown.length} more new lines follow with the next run)`] : []),
      ];
      sendTrackedDelivery(pi, {
        customType: "cron-output",
        content: `## Cron: ${task.description}\n\nNew since the last run:\n${[text.slice(0, COMMAND_CRON_MAX_CHARS), ...notes].join("\n")}`,
        display: true,
        details: { cronId: qualifyCronId(task) },
      }, { triggerTurn: true, deliverAs: "followUp" });
    }
    // A failure hides the state, so what was sent stays known. A line that is gone may come back as news.
    const kept = result.ok ? [...lines.keys()].filter((hash) => sent.has(hash)) : [...sent];
    task.precheckState = { hash: result.ok ? result.hash : "", runAt: startedAt, sent: [...new Set([...kept, ...shown.map(([hash]) => hash)])] };
    persist(task, "precheckState");
    const silent = shown.length === 0;
    recordCronRunOutcome({ cronTaskId: task.id, runId: randomUUID(), startedAt, quietOnNoop: silent, text: silent ? "[NOOP] nothing new" : "", isError: !result.ok, isLate: false });
  }
  async function execute(task: CronTask, isCurrent: () => boolean) {
    let dispatched = false;
    let runStartedAt = 0;
    try {
      if (durable(task.scope)) {
        const file = projectStore(task.cwd); const owner = owned.get(file);
        if (!task.leader || !owner || !refreshLeaderLock(file, owner)) {
          log.warn("cron_execution_fenced", { id: qualifyCronId(task), reason: "leader_lease_lost" });
          election(); return;
        }
      }
      runStartedAt = Date.now();
      task.lastRun = runStartedAt; persist(task, "lastRun"); updateStatus(); log.info("cron_execute", qualifyCronId(task));
      dispatched = true;
      if (task.precheck && !task.task.trim()) { await runCommandCron(task, task.precheck, runStartedAt, isCurrent); return; }
      let precheckHash: string | undefined;
      let precheckFailure: string | undefined;
      const checked = { precheck: task.precheck, task: task.task };
      if (checked.precheck && !checked.task.trim().startsWith("/")) {
        const result = await (options.runPrecheck ?? runCronPrecheck)(checked.precheck, task.cwd, ctx);
        if (!isCurrent()) { log.debug("cron_execution_fenced", { id: qualifyCronId(task), reason: "stale_timer" }); return; }
        if (result.ok && isPrecheckUnchanged(task, result.hash)) {
          log.info("cron_precheck_unchanged", { id: qualifyCronId(task) });
          recordCronRunOutcome({
            cronTaskId: task.id,
            runId: randomUUID(),
            startedAt: runStartedAt,
            quietOnNoop: true,
            text: "[NOOP] pre-check output unchanged",
            isError: false,
            isLate: false,
          });
          return;
        }
        if (result.ok) precheckHash = result.hash;
        else {
          precheckFailure = result.reason;
          log.warn("cron_precheck_not_usable", { id: qualifyCronId(task), reason: result.reason.slice(0, 300) });
        }
      }
      /** Remember the output only once the run it caused has really started. */
      const rememberPrecheck = () => {
        // An edit during the run already cleared the state; this hash belongs to the old text.
        if (!task.precheck || task.precheck !== checked.precheck || task.task !== checked.task) return;
        task.precheckState = precheckHash === undefined ? undefined : { hash: precheckHash, runAt: runStartedAt };
        persist(task, "precheckState");
      };
      const cmd = task.task.trim();
      if (cmd.startsWith("/")) {
        if (durable(task.scope) && !refreshLeaderLock(projectStore(task.cwd), owned.get(projectStore(task.cwd))!)) {
          log.warn("cron_execution_fenced", { id: qualifyCronId(task), reason: "leader_lease_lost_before_dispatch" });
          election(); return;
        }
        dispatchCronCommand(cmd);
        recordCronRunOutcome({
          cronTaskId: task.id,
          runId: randomUUID(),
          startedAt: runStartedAt,
          quietOnNoop: false,
          text: "",
          isError: false,
          isLate: false,
        });
        return;
      }
      const { discoverAgents } = await agentsModule;
      if (!isCurrent()) { log.debug("cron_execution_fenced", { id: qualifyCronId(task), reason: "stale_timer" }); return; }
      const stateAfterDiscovery = storedTaskState(task);
      if (stateAfterDiscovery !== "active") {
        if (stateAfterDiscovery === "removed") { stop(task.id); tasks.delete(task.id); updateStatus(); }
        (stateAfterDiscovery === "read_error" ? log.warn : log.debug)("cron_execution_fenced", { id: qualifyCronId(task), reason: stateAfterDiscovery });
        return;
      }
      const liveCmd = task.task.trim();
      if (liveCmd.startsWith("/")) {
        if (durable(task.scope) && !refreshLeaderLock(projectStore(task.cwd), owned.get(projectStore(task.cwd))!)) {
          log.warn("cron_execution_fenced", { id: qualifyCronId(task), reason: "leader_lease_lost_before_dispatch" });
          election(); return;
        }
        dispatchCronCommand(liveCmd);
        recordCronRunOutcome({
          cronTaskId: task.id,
          runId: randomUUID(),
          startedAt: runStartedAt,
          quietOnNoop: false,
          text: "",
          isError: false,
          isLate: false,
        });
        return;
      }
      const liveExplicit = parseModelOverride(task.model);
      const quietOnNoop = task.quiet_on_noop === true;
      log.debug("cron_dispatch", { id: qualifyCronId(task), model: task.model || "inherit", quiet_on_noop: quietOnNoop });
      const { agents } = discoverAgents(task.cwd, "user");
      if (durable(task.scope) && !refreshLeaderLock(projectStore(task.cwd), owned.get(projectStore(task.cwd))!)) {
        log.warn("cron_execution_fenced", { id: qualifyCronId(task), reason: "leader_lease_lost_before_dispatch" });
        election(); return;
      }
      const failureNote = precheckFailure === undefined
        ? ""
        : `\n\nThis cron's pre-check command could not be used (${precheckFailure.slice(0, 300)}). Do the task anyway, and report this problem in your reply.`;
      const workerPrompt = `${liveCmd}${quietOnNoop && !failureNote ? CRON_QUIET_NOOP_PROMPT_SUFFIX : ""}${failureNote}`;
      const spawned = spawnAsyncAgent("background-job", workerPrompt, task.cwd, agents, {
        name: `Cron: ${task.description.slice(0, 40)}`,
        cronTaskId: task.id,
        explicit: liveExplicit ?? { tier: "low" },
        ...(quietOnNoop ? { quietOnNoop: true } : {}),
      });
      if (spawned?.error) {
        log.warn("cron_spawn_failed", { id: qualifyCronId(task), error: spawned.error });
        recordCronRunOutcome({
          cronTaskId: task.id,
          runId: randomUUID(),
          startedAt: runStartedAt,
          quietOnNoop,
          text: String(spawned.error),
          isError: true,
          isLate: false,
        });
      } else rememberPrecheck();
    } catch (error: any) {
      log.error("cron_execute_failed", qualifyCronId(task), error?.message || error);
      if (dispatched) {
        recordCronRunOutcome({
          cronTaskId: task.id,
          runId: randomUUID(),
          startedAt: runStartedAt,
          quietOnNoop: task.quiet_on_noop === true,
          text: String(error?.message || error),
          isError: true,
          isLate: false,
        });
      }
    }
  }
  function stop(id: string) { const timer = timers.get(id); if (timer) { clearTimeout(timer as any); clearInterval(timer as any); timers.delete(id); } }
  function start(task: CronTask) {
    stop(task.id);
    if (decideCronArm(task) === "skip") { log.debug("cron_timer_skipped", { id: qualifyCronId(task), paused: task.paused === true, leader: task.leader !== false }); return; }
    const canRearm = () => !durable(task.scope) || (Boolean(task.leader) && owned.has(projectStore(task.cwd)));
    const schedule = (runAt = task.nextRun ?? Date.now() + nextDelay(task), persistRun = true) => {
      const delay = Math.max(0, runAt - Date.now());
      const armedSchedule = { intervalMs: task.intervalMs, atHour: task.atHour, atMinute: task.atMinute };
      // A pause stored by a peer reaches this replica only through the store, so the CURRENT
      // stored flag is read BEFORE dispatch: a post-run check cannot undo a run (#1087).
      // The tracked handle also fences continuations invalidated while execute() awaits discovery.
      const isCurrent = () => timers.get(task.id) === timer;
      const fire = async () => {
        try {
          if (!isCurrent()) { log.debug("cron_timer_stale", { id: qualifyCronId(task) }); return; }
          const beforeRun = storedTaskState(task);
          if (beforeRun === "removed") { stop(task.id); tasks.delete(task.id); updateStatus(); log.debug("cron_skipped_removed", { id: qualifyCronId(task) }); return; }
          if (beforeRun === "paused") { log.debug("cron_skipped_paused", { id: qualifyCronId(task) }); return; }
          if (beforeRun === "read_error") {
            log.warn("cron_skipped_read_error", { id: qualifyCronId(task), willRearm: canRearm() });
            if (canRearm()) schedule(Date.now() + nextDelay(task), false);
            return;
          }
          if (!sameSchedule(armedSchedule, task)) {
            log.info("cron_rescheduled_before_fire", { id: qualifyCronId(task) });
            if (canRearm()) schedule(task.nextRun ?? Date.now() + nextDelay(task), task.nextRun === undefined);
            else { stop(task.id); updateStatus(); }
            return;
          }
          await execute(task, isCurrent);
          if (!isCurrent()) { log.debug("cron_rearm_skipped", { id: qualifyCronId(task), reason: "stale_timer" }); return; }
          const afterRun = storedTaskState(task);
          if (afterRun === "removed") { stop(task.id); tasks.delete(task.id); updateStatus(); log.debug("cron_rearm_skipped", { id: qualifyCronId(task), reason: "removed_during_run" }); return; }
          if (afterRun === "paused") { log.debug("cron_rearm_skipped", { id: qualifyCronId(task), reason: "paused_during_run" }); return; }
          if (canRearm()) schedule(Date.now() + nextDelay(task), afterRun === "active");
        } catch (error: any) { log.error("cron_timer_failed", qualifyCronId(task), error?.message || error); }
        finally { if (timers.get(task.id) === timer) timers.delete(task.id); }
      };
      const timer = setTimeout(fire, delay);
      task.nextRun = runAt; timer.unref?.(); timers.set(task.id, timer);
      if (persistRun) persist(task, "nextRun");
      updateStatus();
    };
    schedule();
  }
  function syncStore(scope: "project", file: string) {
    const leader = owned.has(file);
    const outcome = readDurableCronStoreOutcome(file);
    if (outcome.status === "read_error") {
      log.warn("cron_sync_skipped_read_error", { scope, file, leader, reason: outcome.reason });
      if (!leader) for (const old of tasks.values()) if (old.scope === scope) { old.leader = false; stop(old.id); }
      return;
    }
    const disk = outcome.status === "ok" ? outcome.tasks : [];
    for (const old of [...tasks.values()]) if (old.scope === scope && !disk.some(t => t?.id === old.id)) { stop(old.id); tasks.delete(old.id); }
    for (const raw of disk) {
      try { validateDurableCronTask(raw); } catch (error: any) { log.error("invalid durable cron ignored", raw && typeof raw === "object" ? (raw as any).id : "unknown", error?.message || error); continue; }
      const task: CronTask = { ...raw, leader }; const existing = tasks.get(task.id);
      if (!existing) { tasks.set(task.id, task); start(task); } else {
        const changed = existing.intervalMs !== task.intervalMs || existing.atHour !== task.atHour || existing.atMinute !== task.atMinute || existing.paused !== task.paused || existing.leader !== leader;
        const resumed = existing.paused === true && task.paused !== true;
        // Explicit assignment clears optional fields removed by a peer edit (JSON omits undefined keys).
        syncTaskFields(existing, task);
        const disarmed = decideCronArm(existing) === "arm" && !timers.has(existing.id);
        if (resumed || (disarmed && existing.lastRun !== undefined && existing.nextRun !== undefined && existing.nextRun <= existing.lastRun)) existing.nextRun = undefined;
        if (!changed && disarmed) log.warn("cron_timer_self_healed", { id: qualifyCronId(existing), file });
        if (changed || disarmed) start(existing);
      }
    }
  }
  function election() {
    for (const { scope, file } of stores()) {
      let owner = owned.get(file);
      // fs.watch also observes our own heartbeat writes; only the health tick
      // renews eagerly. Other elections renew only when the lease is aging.
      if (owner && (Date.now() - Date.parse(owner.heartbeat_at) >= 5_000 || !isLeaderLockCurrent(file, owner))) {
        if (!refreshLeaderLock(file, owner)) { releaseLeaderLock(file, owner); owned.delete(file); owner = undefined; }
      }
      if (!owner) { owner = acquireLeaderLock(file, instanceId) || undefined; if (owner) { owned.set(file, owner); log.info("cron_leader_acquired", scope); } }
      syncStore(scope, file);
    }
    updateStatus();
  }
  const isProjectTrusted = () => typeof ctx?.isProjectTrusted !== "function" || ctx.isProjectTrusted() === true;
  function add(scope: CronScope, details: any) {
    if (scope !== "session" && scope !== "project") throw new Error("scope must be session or project");
    if (durable(scope) && !isProjectTrusted()) {
      log.warn("cron_create_untrusted_refused", { scope });
      throw new Error("Project is not trusted — cannot persist crons here.");
    }
    if (durable(scope) && !durableCronSupported()) throw new Error("Persistent cron scheduling is unavailable on this platform");
    validateSchedule(details);
    if (details.quiet_on_noop !== undefined && typeof details.quiet_on_noop !== "boolean") throw new Error("quiet_on_noop must be a boolean");
    const precheck = normalizePrecheck(details.precheck);
    const taskText = details.task ?? "";
    if (typeof taskText !== "string") throw new Error("task must be a string");
    assertPrecheckSupported(precheck, taskText);
    const task: CronTask = { id: randomUUID(), scope, cwd: ctx?.cwd || process.cwd(), description: details.description || (taskText || precheck || "").slice(0, 60), task: taskText, intervalMs: details.interval_seconds !== undefined ? details.interval_seconds * 1000 : undefined, atHour: details.at_hour, atMinute: details.at_minute ?? (details.at_hour !== undefined ? 0 : undefined), model: normalizeModel(details.model), ...(details.quiet_on_noop !== undefined ? { quiet_on_noop: details.quiet_on_noop } : {}), ...(precheck ? { precheck } : {}), createdAt: Date.now(), leader: scope === "session" };
    if (!hasCronWork(task) || (!task.intervalMs && task.atHour === undefined)) throw new Error("a schedule and a task or a precheck command are required");
    if (durable(scope)) mutateDurableCronStore(projectStore(task.cwd), old => [...old, task as DurableCronTask]);
    tasks.set(task.id, task);
    // We may already own the relevant lock; schedule synchronously rather than waiting for fs.watch.
    if (scope === "session" || (owned.has(projectStore(task.cwd)) && isLeaderLockCurrent(projectStore(task.cwd), owned.get(projectStore(task.cwd))!))) { task.leader = true; start(task); }
    else election();
    if (scope === "session") persist(task, "nextRun");
    updateStatus(); log.info("cron_created", { scope, id: qualifyCronId(task) }); return task;
  }
  function edit(qualified: string, details: any): CronTask | null {
    const parsed = parseQualifiedId(qualified);
    if (!parsed) return null;
    if (parsed.scope === "session") {
      const existing = tasks.get(parsed.id);
      if (!existing || existing.scope !== "session") return null;
      const { updated, scheduleChanged } = applyCronPatch(existing, details);
      validateSessionCronTask(updated);
      // Persist the patched snapshot BEFORE mutating live memory so a failed write leaves state intact.
      if (sessionStore) {
        writeSessionTasks(
          sessionStore,
          [...tasks.values()].filter(t => t.scope === "session").map(t => t.id === existing.id ? updated : t),
        );
      }
      syncTaskFields(existing, updated);
      if (scheduleChanged) start(existing);
      updateStatus();
      log.info("cron_edited", { scope: "session", id: qualifyCronId(existing), scheduleChanged });
      return existing;
    }
    // Fail fast on missing update fields before acquiring the durable flock.
    if (!EDITABLE_CRON_FIELDS.some((key) => details[key] !== undefined)) {
      throw new Error(`at least one field to update is required (${EDITABLE_CRON_FIELDS.join(", ")})`);
    }
    const file = projectStore(ctx?.cwd || process.cwd());
    let updated: DurableCronTask | undefined;
    let scheduleChanged = false;
    mutateDurableCronStore(file, old => old.map(t => {
      if (t.id !== parsed.id) return t;
      const patched = applyCronPatch(t, details);
      updated = patched.updated;
      scheduleChanged = patched.scheduleChanged;
      return updated;
    }));
    if (!updated) return null;
    const leader = owned.has(file) && isLeaderLockCurrent(file, owned.get(file)!);
    const existing = tasks.get(updated.id);
    const nextTask: CronTask = { ...updated, leader };
    if (existing) syncTaskFields(existing, nextTask);
    else tasks.set(updated.id, nextTask);
    const target = tasks.get(updated.id)!;
    if (scheduleChanged || !existing) start(target);
    updateStatus();
    log.info("cron_edited", { scope: "project", id: qualifyCronId(target), scheduleChanged });
    return target;
  }
  function remove(qualified: string) {
    const parsed = parseQualifiedId(qualified); if (!parsed) return false;
    const { scope, id } = parsed;
    const task = tasks.get(id); if (scope === "session") { if (!task) return false; stop(id); tasks.delete(id); if (sessionStore) writeSessionTasks(sessionStore, [...tasks.values()].filter(t => t.scope === "session")); } else { const file = projectStore(ctx.cwd); let found = false; mutateDurableCronStore(file, old => { found = old.some(t => t.id === id); return old.filter(t => t.id !== id); }); if (!found) return false; if (task) { stop(id); tasks.delete(id); } }
    updateStatus(); return true;
  }
  type CronSetPausedResult = CronPauseResult & { already?: boolean; notFound?: boolean };
  /** Set a cron's paused state idempotently: the definition is kept and only the timer changes (#1087, #1381). */
  function setPaused(qualified: string, paused: boolean): CronSetPausedResult {
    const parsed = parseQualifiedId(qualified);
    if (!parsed) { log.warn("cron_pause_missing", { id: qualified }); return { ok: false, paused: false, notFound: true }; }
    let task = tasks.get(parsed.id);
    if (!task && parsed.scope === "project" && ctx) {
      syncStore("project", projectStore(ctx.cwd));
      task = tasks.get(parsed.id);
    }
    if (!task || task.scope !== parsed.scope) { log.warn("cron_pause_missing", { id: qualified }); return { ok: false, paused: false, notFound: true }; }
    let scheduleChanged = false;
    if (durable(task.scope)) {
      const prevSchedule = { intervalMs: task.intervalMs, atHour: task.atHour, atMinute: task.atMinute };
      const state = storedTaskState(task);
      if (state === "removed") { stop(task.id); tasks.delete(task.id); updateStatus(); log.warn("cron_pause_missing", { id: qualified }); return { ok: false, paused: false, notFound: true }; }
      if (state === "read_error") { log.error("cron_pause_unchanged", { id: qualifyCronId(task), paused }); return { ok: false, paused: task.paused === true }; }
      scheduleChanged = !sameSchedule(prevSchedule, task);
    }
    const currentPaused = task.paused === true;
    if (currentPaused === paused) {
      if (paused && timers.has(task.id)) { stop(task.id); updateStatus(); }
      else if (!paused && decideCronArm(task) === "arm" && (!timers.has(task.id) || scheduleChanged)) { task.nextRun = undefined; start(task); updateStatus(); }
      log.debug("cron_pause_noop", { id: qualifyCronId(task), paused });
      return { ok: true, paused, already: true };
    }
    // The in-memory flip is kept off the write: a failed write must leave the row showing the state
    // the store still holds, never one it never accepted.
    if (!persistPaused(task, paused)) { log.error("cron_pause_unchanged", { id: qualifyCronId(task), paused }); return { ok: false, paused: currentPaused }; }
    task.paused = paused;
    // Resuming starts a FRESH interval: occurrences missed while paused are not caught up (#1087).
    if (paused) stop(task.id); else { task.nextRun = undefined; start(task); }
    updateStatus(); log.info("cron_paused", { id: qualifyCronId(task), paused }); return { ok: true, paused };
  }
  /** Pause/resume a cron: the definition is kept and only the timer changes (#1087). */
  function togglePaused(qualified: string): CronPauseResult {
    const parsed = parseQualifiedId(qualified);
    const task = parsed ? tasks.get(parsed.id) : undefined;
    if (!task || !parsed || task.scope !== parsed.scope) { log.warn("cron_pause_missing", { id: qualified }); return { ok: false, paused: false }; }
    const result = setPaused(qualified, !task.paused);
    return { ok: result.ok, paused: result.paused };
  }
  function formatCronListLine(t: CronTask): string {
    const parts = [
      qualifyCronId(t),
      formatCronSchedule(t),
      t.description,
      t.model || "default model",
      cronStateLabel(t),
    ];
    if (t.quiet_on_noop) parts.push("quiet");
    if (t.precheck) parts.push(`pre-check: ${t.precheck.replace(/\s+/g, " ").slice(0, 80)}`);
    if (t.lastOutcome) parts.push(`last: ${t.lastOutcome}`);
    return parts.join(" | ");
  }
  pi.registerTool({ name: "cron_manage", label: "Cron Manage", exposure: "codemode", namespace: TOOL_NAMESPACES.runtime, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, description: "Manage scheduled tasks (add, list, edit, pause, resume, remove). Use edit with id to modify an existing cron in place (preserves ID, history, and paused state; pass only changed fields, or model=\"\" to clear a pinned model). Use pause/resume with id to temporarily stop or re-arm a cron without deleting it (resume starts a fresh interval). Set persist=true on add to keep a task across Pi sessions in this project. Set model to \"provider/model-id\" (or a bare \"model-id\") to pin that cron's model (default: the user's low-tier model). Set quiet_on_noop=true on add/edit for monitoring crons so a successful worker replying with `[NOOP]` records history silently without sending a followUp chat turn (failures and non-`[NOOP]` results always deliver). Set precheck on add/edit to a shell command that prints the monitored state: the worker (or slash command) then runs only when that output changed since the last finished run, so an unchanged check costs nothing. Leave task out when the output of the precheck command is all you need: no model runs, and only lines that the last run did not print are sent to this session (print one line per item, nothing when all is well; 5 minute limit). Each run of a task is a new worker without this conversation: never use a cron to continue your own work.", parameters: Type.Object({ action: Type.Union([Type.Literal("add"), Type.Literal("list"), Type.Literal("edit"), Type.Literal("pause"), Type.Literal("resume"), Type.Literal("remove")]), persist: Type.Optional(Type.Boolean()), description: Type.Optional(Type.String()), task: Type.Optional(Type.String()), model: Type.Optional(Type.String()), interval_seconds: Type.Optional(Type.Number()), at_hour: Type.Optional(Type.Number()), at_minute: Type.Optional(Type.Number()), quiet_on_noop: Type.Optional(Type.Boolean({ description: "When true, instruct the worker to reply starting with [NOOP] when nothing changed, and suppress the parent followUp chat turn on successful [NOOP] replies (default: false). Failures and non-[NOOP] replies always deliver." })), precheck: Type.Optional(Type.String({ description: "Read-only shell command run first, in the project directory (60 second limit, normal bash enforcement, no approval prompts). Print only what matters: no timestamps or counters. Same output as the last finished run: skip and record a noop. A failing command starts the worker and is reported. \"\" on edit removes it." })), id: Type.Optional(Type.String()) }), async execute(_id: string, params: any) {
    const scope: CronScope = params.persist ? "project" : "session";
    try {
      if (params.action === "add" && (ctx?.mode === "print" || ctx?.mode === "json")) return { content: [{ type: "text", text: "Error: Cron scheduling is unavailable in one-shot mode." }] };
      if (params.action === "add") { const task = add(scope, params); return { content: [{ type: "text", text: `Cron ${qualifyCronId(task)} created: ${formatCronSchedule(task)} → ${task.description}${task.model ? ` [${task.model}]` : ""}${task.quiet_on_noop ? " (quiet)" : ""}` }] }; }
      if (params.action === "edit") {
        const task = edit(params.id || "", params);
        if (!task) return { content: [{ type: "text", text: "Task not found." }] };
        return { content: [{ type: "text", text: `Cron ${qualifyCronId(task)} updated: ${formatCronSchedule(task)} → ${task.description}${task.model ? ` [${task.model}]` : ""}${task.quiet_on_noop ? " (quiet)" : ""}${task.paused ? " (paused)" : ""}` }] };
      }
      if (params.action === "pause" || params.action === "resume") {
        const wantPaused = params.action === "pause";
        const id = params.id || "";
        const res = setPaused(id, wantPaused);
        if (res.notFound) return { content: [{ type: "text", text: "Task not found." }] };
        if (!res.ok) return { content: [{ type: "text", text: `Error: Failed to ${params.action} cron.` }] };
        if (res.already) return { content: [{ type: "text", text: `Cron ${id} is already ${wantPaused ? "paused" : "active"}.` }] };
        return { content: [{ type: "text", text: `Cron ${id} ${wantPaused ? "paused" : "resumed"}.` }] };
      }
      if (params.action === "remove") return { content: [{ type: "text", text: remove(params.id || "") ? "Cron removed." : "Task not found." }] };
      const selected = [...tasks.values()].filter(t => !params.persist || t.scope === "project");
      return { content: [{ type: "text", text: selected.length ? selected.map(formatCronListLine).join("\n") : "No scheduled tasks." }] };
    } catch (error: any) { return { content: [{ type: "text", text: `Error: ${error.message}` }] }; }
  }, } as any);
  /** Move a cron safely between session and durable project storage, preserving all task fields. */
  function setScope(qualified: string, targetScope: CronScope): CronScopeResult {
    const parsed = parseQualifiedId(qualified);
    if (!parsed) {
      log.warn("cron_scope_missing", { id: qualified, targetScope });
      return { ok: false, scope: targetScope, error: "Task not found." };
    }
    let task = tasks.get(parsed.id);
    if (!task && parsed.scope === "project" && ctx) {
      syncStore("project", projectStore(ctx.cwd));
      task = tasks.get(parsed.id);
    }
    if (!task || task.scope !== parsed.scope) {
      log.warn("cron_scope_missing", { id: qualified, targetScope });
      return { ok: false, scope: parsed.scope, error: "Task not found." };
    }
    if (task.scope === targetScope) {
      return { ok: true, scope: targetScope, id: qualifyCronId(task) };
    }
    if (targetScope === "project") {
      if (!isProjectTrusted()) {
        log.warn("cron_scope_untrusted", { id: qualified });
        return { ok: false, scope: "session", error: "Project is not trusted — cannot persist crons here." };
      }
      if (!durableCronSupported()) {
        log.warn("cron_scope_durable_unsupported", { id: qualified });
        return { ok: false, scope: "session", error: "Persistent cron scheduling is unavailable on this platform" };
      }
      const { leader: _leader, ...base } = task;
      const durableTask: DurableCronTask = { ...base, scope: "project" };
      const file = projectStore(task.cwd);
      const writtenSnapshot = JSON.stringify(durableTask);
      let wroteDurable = false;
      try {
        validateDurableCronTask(durableTask);
        // Write to destination store FIRST, then atomically replace session store; roll back durable write
        // only if the stored record still matches what this move wrote (so a peer edit is never deleted).
        mutateDurableCronStore(file, old => [...old.filter(t => t.id !== task.id), durableTask]);
        wroteDurable = true;
        if (sessionStore) {
          writeSessionTasks(sessionStore, [...tasks.values()].filter(t => t.scope === "session" && t.id !== task.id));
        }
      } catch (error: any) {
        if (wroteDurable) {
          try {
            let preservedPeerEdit = false;
            mutateDurableCronStore(file, old => old.filter(t => {
              if (t.id !== task.id) return true;
              if (JSON.stringify(t) === writtenSnapshot) return false;
              preservedPeerEdit = true;
              return true;
            }));
            if (preservedPeerEdit) {
              log.warn("cron_scope_persist_rollback_skipped_peer_modified", { id: qualified });
            }
          }
          catch (rollbackErr: any) {
            log.error("cron_scope_persist_rollback_failed", { id: qualified, error: rollbackErr?.message || String(rollbackErr) });
          }
        }
        log.error("cron_scope_persist_failed", { id: qualified, error: error?.message || String(error) });
        return { ok: false, scope: "session", error: error?.message || "Failed to persist cron" };
      }
      task.scope = "project";
      if (owned.has(file) && isLeaderLockCurrent(file, owned.get(file)!)) {
        task.leader = true;
        start(task);
      } else {
        task.leader = false;
        stop(task.id);
        election();
      }
      updateStatus();
      log.info("cron_scope_moved", { id: qualifyCronId(task), from: "session", to: "project" });
      return { ok: true, scope: "project", id: qualifyCronId(task) };
    }

    // Moving project -> session: re-read durable store first so peer edits/pauses are preserved.
    const state = storedTaskState(task);
    if (state === "removed") {
      stop(task.id); tasks.delete(task.id); updateStatus();
      log.warn("cron_scope_missing_durable", { id: qualified });
      return { ok: false, scope: "project", error: "Task no longer exists." };
    }
    if (state === "read_error") {
      log.error("cron_scope_durable_unreadable", { id: qualified });
      return { ok: false, scope: "project", error: "Could not read project cron store." };
    }
    const sessionTask: CronTask = { ...task, scope: "session", leader: true };
    let wroteSession = false;
    try {
      validateSessionCronTask(sessionTask);
      // Write to session store FIRST so a failure preserves the durable record.
      if (sessionStore) {
        writeSessionTasks(sessionStore, [...[...tasks.values()].filter(t => t.scope === "session"), sessionTask]);
        wroteSession = true;
      }
      mutateDurableCronStore(projectStore(task.cwd), old => old.filter(t => t.id !== task.id));
    } catch (error: any) {
      if (wroteSession && sessionStore) {
        try { writeSessionTasks(sessionStore, [...tasks.values()].filter(t => t.scope === "session")); } catch {}
      }
      log.error("cron_scope_to_session_failed", { id: qualified, error: error?.message || String(error) });
      return { ok: false, scope: "project", error: error?.message || "Failed to move cron to session" };
    }
    task.scope = "session";
    task.leader = true;
    start(task);
    updateStatus();
    log.info("cron_scope_moved", { id: qualifyCronId(task), from: "project", to: "session" });
    return { ok: true, scope: "session", id: qualifyCronId(task) };
  }
  function formatCronPlainText(): string {
    const all = [...tasks.values()];
    if (all.length === 0) return "No scheduled tasks.";
    return all.map(formatCronListLine).join("\n");
  }
  pi.registerCommand("cron", {
    description: "Open the cron tasks TUI overlay",
    handler: async (_args, commandCtx) => {
      ctx = commandCtx;
      log.debug("cron_command_open", { hasUI: !!ctx?.hasUI, browser: isBrowserDispatch(ctx), count: tasks.size });
      if (!hasInteractiveTui(ctx) || isBrowserDispatch(ctx)) {
        ctx.ui?.notify(formatCronPlainText(), "info");
        return;
      }
      await openCronStatusOverlay(ctx, {
        title: "Cron tasks",
        listTasks: () =>
          [...tasks.values()].map(t =>
            toCronStatusTaskView(t, {
              overlayId: qualifyCronId(t),
              isLocal: t.scope === "session",
              sessionLabel: t.scope === "project" && t.leader === false ? "persist (waiting for leader)" : t.scope === "project" ? "persist" : "session",
            }),
          ),
        removeTask: remove,
        togglePaused,
        setScope,
        addTask: (input) => {
          try {
            const created = add(input.scope, input);
            return { ok: true, id: qualifyCronId(created) };
          } catch (error: any) {
            return { ok: false, error: error?.message || String(error) };
          }
        },
        editTask: (id, patch) => {
          try {
            const updated = edit(id, patch);
            if (!updated) return { ok: false, error: "Task not found." };
            return { ok: true, id: qualifyCronId(updated) };
          } catch (error: any) {
            return { ok: false, error: error?.message || String(error) };
          }
        },
      });
    },
  });
  pi.events.on("cron:run-completed", (payload: unknown) => {
    if (!payload || typeof payload !== "object") return;
    const ev = payload as Partial<CronRunCompletionEvent>;
    if (typeof ev.cronTaskId !== "string" || !ev.cronTaskId || typeof ev.runId !== "string" || !ev.runId) return;
    recordCronRunOutcome({
      cronTaskId: ev.cronTaskId,
      cronCwd: typeof ev.cronCwd === "string" && ev.cronCwd ? ev.cronCwd : undefined,
      runId: ev.runId,
      startedAt: typeof ev.startedAt === "number" ? ev.startedAt : undefined,
      quietOnNoop: ev.quietOnNoop === true,
      text: typeof ev.text === "string" ? ev.text : "",
      isError: ev.isError === true,
      isLate: ev.isLate === true,
    });
  });
  pi.events.on("pidash:cron-kill", (target: unknown) => {
    if (target !== "all") { if (typeof target === "string") remove(target); return; }
    const byStore = new Map<string, Set<string>>();
    for (const task of tasks.values()) if (durable(task.scope)) {
      const file = projectStore(task.cwd);
      const ids = byStore.get(file) || new Set<string>(); ids.add(task.id); byStore.set(file, ids);
    }
    for (const [file, ids] of byStore) mutateDurableCronStore(file, old => old.filter(task => !ids.has(task.id)));
    for (const id of [...timers.keys()]) stop(id);
    tasks.clear();
    if (sessionStore) writeSessionTasks(sessionStore, []);
    updateStatus();
  });
  pi.on("session_start", (_event, newCtx) => {
    cleanupRuntime(); tasks.clear(); ctx = newCtx; sessionStore = sessionStoreFor(ctx);
    if (ctx.mode === "print" || ctx.mode === "json") return;
    for (const raw of readSessionTasks(sessionStore)) {
      try { validateSessionCronTask(raw); tasks.set(raw.id, { ...raw, scope: "session", cwd: ctx.cwd, leader: true }); }
      catch (error: any) { log.error("invalid session cron ignored", error?.message || error); }
    }
    const projectCronCount = readDurableCronStore(projectStore(ctx.cwd)).tasks.length;
    const trusted = typeof ctx.isProjectTrusted !== "function" || ctx.isProjectTrusted() === true;
    for (const task of [...tasks.values()]) start(task);
    if (trusted) {
      for (const store of stores()) { fs.mkdirSync(path.dirname(store.file), { recursive: true, mode: 0o700 }); try { const w = fs.watch(path.dirname(store.file), () => election()); w.unref?.(); watchers.push(w); } catch (e: any) { log.warn("cron_watch_failed", { code: e?.code }); } }
      election();
      health = setInterval(() => { try { election(); } catch (error: any) { log.error("cron_election_failed", error?.message || error); } }, 10_000); health.unref?.();
    } else syncStore("project", projectStore(ctx.cwd));
    if (projectCronCount > 0 && ctx.hasUI) {
      const leader = trusted && owned.has(projectStore(ctx.cwd));
      ctx.ui.notify(`Loaded ${projectCronCount} project cron${projectCronCount === 1 ? "" : "s"} (${leader ? "executing" : trusted ? "waiting for leader" : "untrusted"}).`, "info");
      log.info("project_crons_loaded", { count: projectCronCount, leader, trusted });
    }
  });
  pi.on("session_shutdown", (event: any) => {
    clearSlotTooltip("crons");
    cleanupRuntime();
    if (["new", "fork", "quit"].includes(event?.reason) && sessionStore) {
      try { fs.unlinkSync(sessionStore); } catch (error: any) { if (error?.code !== "ENOENT") log.warn("cron session cleanup failed", error?.message || error); }
    }
  });
  return { getCronTasks: () => [...tasks.values()], togglePaused, setScope, syncProjectCrons: () => { for (const s of stores()) syncStore(s.scope, s.file); } };
}
