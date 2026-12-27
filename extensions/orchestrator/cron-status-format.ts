/**
 * Pure cron status display helpers — no TUI deps (unit-testable).
 */
import { createLogger } from "../shared/logger.js";
import type { CronRunOutcome } from "./cron-store.js";

const log = createLogger("cron_status");

export interface CronStatusTaskView {
  /** Unique scope-qualified overlay row id (e.g. "session:<uuid>"). */
  id: string;
  /** Stable UUID within its session or project scope. */
  taskId: string | number;
  description: string;
  task: string;
  intervalMs?: number;
  atHour?: number;
  atMinute?: number;
  /** "provider/model-id" or bare "model-id"; absent means the low tier, see `cron.ts`. */
  model?: string;
  createdAt: number;
  lastRun?: number;
  nextRun?: number;
  /** Paused by the user: kept in the store, never armed (issue #1087). */
  paused?: boolean;
  /** Suppress parent followUp chat delivery when a successful worker replies starting with `[NOOP]`. */
  quiet_on_noop?: boolean;
  /** Shell command that decides whether a run starts the worker. */
  precheck?: string;
  /** Number of completed/executed runs recorded for this cron. */
  runCount?: number;
  /** Outcome of the most recent completed run. */
  lastOutcome?: CronRunOutcome;
  /** Optional scope and leader-state label shown in overlay rows. */
  sessionLabel?: string;
  isLocal?: boolean;
  cronFile?: string;
}

export function formatCronSchedule(
  task: {
    intervalMs?: number;
    atHour?: number;
    atMinute?: number;
  },
  opts?: { preciseIntervals?: boolean; dailyPrefix?: boolean },
): string {
  const precise = opts?.preciseIntervals === true;
  const dailyPrefix = opts?.dailyPrefix !== false;
  if (task.intervalMs) {
    if (precise) {
      const totalSec = Math.floor(task.intervalMs / 1000);
      if (totalSec < 60) return `every ${totalSec}s`;
      const m = Math.floor(totalSec / 60);
      const s = totalSec % 60;
      if (m < 60) return s > 0 ? `every ${m}m${s}s` : `every ${m}m`;
      const h = Math.floor(m / 60);
      const rm = m % 60;
      return rm > 0 ? `every ${h}h${rm}m` : `every ${h}h`;
    }
    if (task.intervalMs < 60000) return `every ${Math.round(task.intervalMs / 1000)}s`;
    if (task.intervalMs < 3600000) {
      return `every ${Math.round(task.intervalMs / 60000)}m`;
    }
    const h = Math.floor(task.intervalMs / 3600000);
    const m = Math.round((task.intervalMs % 3600000) / 60000);
    return m > 0 ? `every ${h}h${m}m` : `every ${h}h`;
  }
  if (task.atHour !== undefined && task.atMinute !== undefined) {
    const time = `${String(task.atHour).padStart(2, "0")}:${String(task.atMinute).padStart(2, "0")}`;
    return dailyPrefix ? `daily at ${time}` : `at ${time}`;
  }
  return "unknown";
}

/** Best-effort next-fire timestamp for display. */
export function resolveNextRunAt(
  task: CronStatusTaskView,
  now = Date.now(),
): number | undefined {
  if (task.nextRun != null) return task.nextRun;
  if (task.intervalMs != null) {
    if (task.lastRun != null) return task.lastRun + task.intervalMs;
    return task.createdAt + task.intervalMs;
  }
  if (task.atHour !== undefined && task.atMinute !== undefined) {
    const target = new Date(now);
    target.setHours(task.atHour, task.atMinute, 0, 0);
    if (target.getTime() <= now) target.setDate(target.getDate() + 1);
    return target.getTime();
  }
  return undefined;
}

export function formatRelativeMs(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < 60000) return `${Math.round(abs / 1000)}s`;
  if (abs < 3600000) return `${Math.round(abs / 60000)}m`;
  const h = Math.floor(abs / 3600000);
  const m = Math.round((abs % 3600000) / 60000);
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

export function formatLastRunLabel(
  task: CronStatusTaskView,
  now = Date.now(),
): string {
  if (task.lastRun == null) return "never";
  const base = `${formatRelativeMs(now - task.lastRun)} ago`;
  return task.lastOutcome === "noop" || task.lastOutcome === "error"
    ? `${base} (${task.lastOutcome})`
    : base;
}

/** Optional quiet-mode badge shown in `/cron` rows when `quiet_on_noop` is enabled. */
export function formatCronQuietBadge(
  task: Pick<CronStatusTaskView, "quiet_on_noop">,
): string | undefined {
  return task.quiet_on_noop ? "quiet" : undefined;
}

export function formatNextRunLabel(
  task: CronStatusTaskView,
  now = Date.now(),
): string {
  const at = resolveNextRunAt(task, now);
  if (at == null) return "—";
  const delta = at - now;
  if (delta <= 0) return "soon";
  return `in ${formatRelativeMs(delta)}`;
}

/** One state word shared by `cron_manage list` and the overlay's paused row. */
export function cronStateLabel(task: { paused?: boolean; leader?: boolean }): string {
  if (task.paused) return "⏸ paused";
  return task.leader === false ? "waiting for leader" : "active";
}

/** Format the TUI status bar cron slot, highlighting paused tasks in warning color. */
export function formatCronStatusSlot(
  tasks: ReadonlyArray<{ paused?: boolean }>,
  theme?: { fg: (color: any, text: string) => string },
): string {
  const fg = (color: string, text: string) => (theme ? theme.fg(color, text) : text);
  const total = tasks.length;
  if (total === 0) return "";
  let pausedCount = 0;
  for (const task of tasks) {
    if (task.paused) pausedCount++;
  }
  const activeCount = total - pausedCount;
  if (pausedCount === 0) return fg("muted", `⏰ ${total} cron${total === 1 ? "" : "s"}`);
  if (activeCount === 0) return fg("warning", `⏸ ${pausedCount} cron${pausedCount === 1 ? "" : "s"} paused`);
  return `${fg("muted", `⏰ ${activeCount} cron${activeCount === 1 ? "" : "s"}, `)}${fg("warning", `${pausedCount} paused`)}`;
}

/** Whether the pause reached the store — the caller must not show a state that was never written. */
export type CronPauseResult =
  | { ok: true; paused: boolean }
  | { ok: false; paused: boolean };

/** Outcome of moving a cron between session and durable project scope. */
export type CronScopeResult =
  | { ok: true; scope: "session" | "project"; id: string }
  | { ok: false; scope: "session" | "project"; error?: string };

/** Filter cycle for `/cron` overlay (`f` key). */
export type CronScopeFilter = "all" | "session" | "persist";

export function nextCronScopeFilter(current: CronScopeFilter): CronScopeFilter {
  if (current === "all") return "session";
  if (current === "session") return "persist";
  return "all";
}

export function isPersistedCronView(task: Pick<CronStatusTaskView, "id" | "isLocal">): boolean {
  if (typeof task.isLocal === "boolean") return !task.isLocal;
  return task.id.startsWith("persist:");
}

export function filterCronTasksByScope(
  tasks: readonly CronStatusTaskView[],
  filter: CronScopeFilter,
): CronStatusTaskView[] {
  if (filter === "all") return [...tasks];
  if (filter === "persist") return tasks.filter((t) => isPersistedCronView(t));
  return tasks.filter((t) => !isPersistedCronView(t));
}

export interface CronScheduleInputSpec {
  interval_seconds?: number;
  at_hour?: number;
  at_minute?: number;
}

/** Parse a concise human schedule string (`30s`, `5m`, `2h`, `1h30m`, `09:30`) for `/cron` TUI add/edit. */
export function parseCronScheduleInput(
  raw: string,
): { ok: true; schedule: CronScheduleInputSpec } | { ok: false; error: string } {
  const cleaned = raw
    .trim()
    .replace(/^(?:daily\s+at|every|at)\s+/i, "")
    .trim();
  if (!cleaned) {
    return { ok: false, error: 'Schedule is required (e.g. "5m", "2h", "30s", or "09:30").' };
  }
  const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(cleaned);
  if (timeMatch) {
    const hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return { ok: false, error: "Time must be between 00:00 and 23:59." };
    }
    return { ok: true, schedule: { at_hour: hour, at_minute: minute } };
  }
  if (/^\d+$/.test(cleaned)) {
    const secs = Number(cleaned);
    if (!Number.isFinite(secs) || secs < 10) {
      return { ok: false, error: "Interval must be at least 10 seconds." };
    }
    return { ok: true, schedule: { interval_seconds: secs } };
  }
  const durMatch = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(cleaned.replace(/\s+/g, ""));
  if (durMatch && (durMatch[1] || durMatch[2] || durMatch[3])) {
    const h = Number(durMatch[1] || 0);
    const m = Number(durMatch[2] || 0);
    const s = Number(durMatch[3] || 0);
    const total = h * 3600 + m * 60 + s;
    if (!Number.isFinite(total) || total < 10) {
      return { ok: false, error: "Interval must be at least 10 seconds." };
    }
    return { ok: true, schedule: { interval_seconds: total } };
  }
  return { ok: false, error: 'Use an interval like "30s", "5m", "2h", or a daily time like "09:30".' };
}

/** Format an existing cron's schedule for prefilling the `/cron` edit dialog. */
export function formatCronScheduleInput(task: {
  intervalMs?: number;
  atHour?: number;
  atMinute?: number;
}): string {
  if (task.atHour !== undefined) {
    return `${String(task.atHour).padStart(2, "0")}:${String(task.atMinute ?? 0).padStart(2, "0")}`;
  }
  if (task.intervalMs !== undefined) {
    const total = Math.max(1, Math.round(task.intervalMs / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const parts: string[] = [];
    if (h > 0) parts.push(`${h}h`);
    if (m > 0) parts.push(`${m}m`);
    if (s > 0 || parts.length === 0) parts.push(`${s}s`);
    return parts.join("");
  }
  return "";
}

/** Detail rows rendered by the cron task overlay, uncolored (label, value). */
export function cronDetailRows(
  task: CronStatusTaskView,
  now = Date.now(),
): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ["Schedule", formatCronSchedule(task)],
    [
      "Last run",
      `${formatLastRunLabel(task, now)}${
        task.lastRun ? ` · ${new Date(task.lastRun).toLocaleString()}` : ""
      }`,
    ],
    ["Next run", formatNextRunLabel(task, now)],
    ["Created", new Date(task.createdAt).toLocaleString()],
  ];
  if (task.sessionLabel) rows.push(["Session", task.sessionLabel]);
  if (task.model) rows.push(["Model", task.model]);
  if (task.quiet_on_noop) rows.push(["Mode", "quiet on noop"]);
  if (task.precheck) rows.push([task.task ? "Pre-check" : "Command", task.precheck]);
  if (task.runCount !== undefined) {
    rows.push(["Runs", `${task.runCount}${task.lastOutcome ? ` (last: ${task.lastOutcome})` : ""}`]);
  } else if (task.lastOutcome) {
    rows.push(["Outcome", task.lastOutcome]);
  }
  log.debug("cron_detail_rows", { id: task.id, rows: rows.length, model: task.model || "inherit", quiet: !!task.quiet_on_noop });
  return rows;
}

/** Map a CronTask-like object into an overlay row view. */
export function toCronStatusTaskView(
  task: {
    id: string | number;
    description: string;
    task: string;
    intervalMs?: number;
    atHour?: number;
    atMinute?: number;
    model?: string;
    createdAt: number;
    lastRun?: number;
    nextRun?: number;
    paused?: boolean;
    quiet_on_noop?: boolean;
    precheck?: string;
    runCount?: number;
    lastOutcome?: CronRunOutcome;
  },
  opts: {
    overlayId: string;
    sessionLabel?: string;
    isLocal?: boolean;
    cronFile?: string;
  },
): CronStatusTaskView {
  return {
    id: opts.overlayId,
    taskId: opts.overlayId,
    description: task.description,
    task: task.task,
    intervalMs: task.intervalMs,
    atHour: task.atHour,
    atMinute: task.atMinute,
    model: task.model,
    createdAt: task.createdAt,
    lastRun: task.lastRun,
    nextRun: task.nextRun,
    paused: task.paused,
    quiet_on_noop: task.quiet_on_noop,
    precheck: task.precheck,
    runCount: task.runCount,
    lastOutcome: task.lastOutcome,
    sessionLabel: opts.sessionLabel,
    isLocal: opts.isLocal,
    cronFile: opts.cronFile,
  };
}
