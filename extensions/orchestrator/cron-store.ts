/** Durable cron storage and local-filesystem leader locks. Delivery is at-least-once. */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseProcStartTime } from "./utils.js";
import { parseModelOverride } from "./parse-model-override.js";
import { createLogger } from "../shared/logger.js";

export type CronScope = "session" | "project";
export type CronRunOutcome = "delivered" | "noop" | "error";

/**
 * True when a completed quiet_on_noop cron worker output starts with `[NOOP]` (case-insensitive),
 * optionally after Markdown characters. Never matched mid-text: "No [NOOP] - new PR" is a finding.
 */
export function isCronNoopOutput(output: unknown): boolean {
  return typeof output === "string" && /^[\s*_`~>#-]*\[noop\]/i.test(output);
}

export const PRECHECK_MAX_COMMAND_CHARS = 4_000;

/** Output hash of the run that last started a worker, and when that run started. */
export interface CronPrecheckState {
  hash: string;
  runAt: number;
  /** Cron without a task: hashes of the lines that were already sent to the session. */
  sent?: string[];
}

/** A cron without a task sends the new lines of its pre-check command, so it needs one. */
export function hasCronWork(value: { task: string; precheck?: string }): boolean {
  return Boolean(value.task.trim() || value.precheck);
}

/** Normalize the `precheck` tool parameter; `""` clears it. */
export function normalizePrecheck(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("precheck must be a string");
  if (value.length > PRECHECK_MAX_COMMAND_CHARS) throw new Error(`precheck must be at most ${PRECHECK_MAX_COMMAND_CHARS} characters`);
  return value.trim() || undefined;
}

/** Pi cannot see whether a slash command succeeded, so skipping one could hide a failed run. */
export function assertPrecheckSupported(precheck: string | undefined, task: string): void {
  if (precheck && task.trim().startsWith("/")) {
    throw new Error('precheck is not supported when the task is a slash command; pass precheck: "" to remove it');
  }
}

/** Throws when stored pre-check fields are malformed. Disk data is untrusted. */
export function validatePrecheckFields(value: { precheck?: unknown; precheckState?: unknown }): void {
  if (value.precheck !== undefined && (typeof value.precheck !== "string" || !value.precheck.trim() || value.precheck.length > PRECHECK_MAX_COMMAND_CHARS)) {
    throw new Error("Invalid cron precheck");
  }
  const state = value.precheckState as Partial<CronPrecheckState> | undefined;
  if (state !== undefined && (!state || typeof state.hash !== "string" || !Number.isFinite(state.runAt)
    || (state.sent !== undefined && !(Array.isArray(state.sent) && state.sent.every((line) => typeof line === "string"))))) {
    throw new Error("Invalid cron precheckState");
  }
}

/** True when the output matches the last run that started a worker AND that run finished without an error. */
export function isPrecheckUnchanged(
  task: { precheckState?: CronPrecheckState; lastOutcome?: string; lastOutcomeStartedAt?: number },
  hash: string,
): boolean {
  const state = task.precheckState;
  return state !== undefined
    && state.hash === hash
    && task.lastOutcome !== undefined
    && task.lastOutcome !== "error"
    && (task.lastOutcomeStartedAt ?? 0) >= state.runAt;
}

export interface DurableCronTask {
  id: string;
  scope: "project";
  cwd: string;
  description: string;
  task: string;
  intervalMs?: number;
  atHour?: number;
  atMinute?: number;
  /** "provider/model-id" or bare "model-id"; absent means inherit. */
  model?: string;
  createdAt: number;
  lastRun?: number;
  nextRun?: number;
  /** Paused by the user: the definition is kept, no timer is armed (issue #1087). */
  paused?: boolean;
  /** Suppress parent followUp chat delivery when a successful worker replies starting with `[NOOP]`. */
  quiet_on_noop?: boolean;
  /** Shell command run first; the worker starts only when its output changed. */
  precheck?: string;
  precheckState?: CronPrecheckState;
  /** Number of completed/executed runs recorded for this cron. */
  runCount?: number;
  /** Outcome of the most recent completed run. */
  lastOutcome?: CronRunOutcome;
  /** Worker run id that last updated `lastOutcome`, used for idempotent/late-result reconciliation. */
  lastRunId?: string;
  /** Start timestamp of the completed run that last updated `lastOutcome` (separate from dispatch `lastRun`). */
  lastOutcomeStartedAt?: number;
}
export interface CronRunOutcomeUpdate {
  id: string;
  runId: string;
  outcome: CronRunOutcome;
  startedAt?: number;
  isLate?: boolean;
}
/**
 * Pure, idempotent update of cron run history (`runCount`, `lastOutcome`, `lastRunId`, `lastOutcomeStartedAt`).
 * Preserves `lastRun` (dispatch start time) and compares completion order against `lastOutcomeStartedAt`
 * rather than `lastRun` so overlapping dispatches never hide a completed run's outcome.
 */
export function applyCronRunOutcomeUpdate<
  T extends Pick<DurableCronTask, "lastRun" | "runCount" | "lastOutcome" | "lastRunId" | "lastOutcomeStartedAt">,
>(task: T, update: Omit<CronRunOutcomeUpdate, "id">): T {
  if (task.lastRunId === update.runId) {
    return { ...task, lastOutcome: update.outcome };
  }
  if (update.isLate) {
    return task;
  }
  const nextCount = (task.runCount ?? 0) + 1;
  const isOlderThanLatestCompleted =
    update.startedAt !== undefined
    && task.lastOutcomeStartedAt !== undefined
    && update.startedAt < task.lastOutcomeStartedAt;
  if (isOlderThanLatestCompleted) {
    return { ...task, runCount: nextCount };
  }
  return {
    ...task,
    runCount: nextCount,
    lastOutcome: update.outcome,
    lastRunId: update.runId,
    ...(update.startedAt !== undefined ? { lastOutcomeStartedAt: update.startedAt } : {}),
  };
}
export interface DurableCronEnvelope { version: 1; tasks: DurableCronTask[]; }
export type DurableCronReadOutcome =
  | { status: "ok"; tasks: DurableCronTask[] }
  | { status: "missing_file" }
  | { status: "read_error"; reason: string };
export interface CronLockOwner { pid: number; process_start_token: string; instance_id: string; heartbeat_at: string; pid_namespace?: string; fd?: number; }

type StartTokenDeps = { readFileSync: (path: string, encoding: BufferEncoding) => string; execFileSync: (file: string, args: readonly string[], options: { encoding: BufferEncoding; windowsHide: boolean }) => string; platform: NodeJS.Platform };
const startTokenDeps: StartTokenDeps = { readFileSync: fs.readFileSync, execFileSync, platform: process.platform };
const log = createLogger("cron_store");
const STALE_LOCK_MS = 30_000;
const leaderOwners = new Map<string, CronLockOwner>();

/** Return an OS-issued token which changes when a PID is reused, or null when unavailable. */
export function resolveProcessStartToken(pid: number, deps: StartTokenDeps = startTokenDeps): string | null {
  try {
    const procToken = parseProcStartTime(deps.readFileSync(`/proc/${pid}/stat`, "utf8"));
    if (procToken) { log.debug("cron_process_token", { pid, platform: deps.platform, source: "proc" }); return `proc:${procToken}`; }
  } catch (error: any) { log.debug("cron_process_token_proc_failed", { pid, platform: deps.platform, code: error?.code }); }
  if (deps.platform !== "win32") { log.warn("cron_process_token_unavailable", { pid, platform: deps.platform }); return null; }
  try {
    const output = deps.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`], { encoding: "utf8", windowsHide: true }).trim();
    const token = /^\d{17,}$/.test(output) ? `win:${output}` : null;
    log.debug("cron_process_token_windows", { pid, valid: !!token });
    return token;
  } catch (error: any) { log.warn("cron_process_token_windows_failed", { pid, code: error?.code }); return null; }
}
export function processStartToken(pid = process.pid): string { return resolveProcessStartToken(pid) || "unknown"; }
export function durableCronSupported(): boolean { const supported = resolveProcessStartToken(process.pid) !== null; log.debug("durable_cron_supported", { platform: process.platform, supported }); return supported; }
function lockPath(store: string, kind: "mutation" | "leader") { return `${store}.${kind}.lock`; }
function ownerPath(dir: string) { return path.join(dir, "owner.json"); }
/** True only when the OS can prove this record cannot still own the lock. */
function ownerIsProvenDead(owner: CronLockOwner): boolean {
  if (!owner?.pid || !Number.isInteger(owner.pid) || owner.pid < 1) return false;
  // A PID from another namespace (or a legacy record without namespace) is
  // not evidence of death, even when kill(pid, 0) reports ESRCH.
  const namespace = processPidNamespace();
  if (namespace ? !owner.pid_namespace || owner.pid_namespace !== namespace : owner.pid_namespace?.startsWith("pid:[")) {
    log.debug("cron_lock_owner_foreign", { pid: owner.pid, instance_id: owner.instance_id, namespace: owner.pid_namespace });
    return false;
  }
  try {
    process.kill(owner.pid, 0);
  } catch (error: any) {
    // EPERM means the process exists but is not signalable; all other failures
    // are treated conservatively except the OS's definitive "no such process".
    const dead = error?.code === "ESRCH";
    log.debug("cron_lock_owner_pid_check", { pid: owner.pid, instance_id: owner.instance_id, dead, reason: error?.code });
    return dead;
  }
  if (!owner.process_start_token || owner.process_start_token === "unknown") return false;
  const token = resolveProcessStartToken(owner.pid);
  // An unavailable identity source fails closed. A different issued token
  // proves PID reuse, so this record belongs to a dead process.
  const dead = token !== null && token !== owner.process_start_token;
  log.debug("cron_lock_owner_token_check", { pid: owner.pid, instance_id: owner.instance_id, dead });
  return dead;
}
function processPidNamespace(): string | null {
  try { return fs.readlinkSync("/proc/self/ns/pid"); }
  catch (error: any) { log.debug("cron_pid_namespace_unavailable", { pid: process.pid, reason: error?.code || "read_error" }); return null; }
}
function leaseIsExpired(owner: CronLockOwner): boolean {
  const ageMs = Date.now() - Date.parse(owner.heartbeat_at);
  const expired = Number.isFinite(ageMs) && ageMs >= STALE_LOCK_MS;
  log.debug("cron_lock_lease_age", { instance_id: owner.instance_id, age_ms: ageMs, expired });
  return expired;
}
function canReclaim(owner: CronLockOwner): boolean {
  const dead = ownerIsProvenDead(owner);
  const expired = leaseIsExpired(owner);
  log.debug("cron_lock_reclaim_decision", { instance_id: owner.instance_id, dead, expired });
  return dead || expired;
}
function readOwner(dir: string): CronLockOwner | null {
  try {
    const owner = JSON.parse(fs.readFileSync(ownerPath(dir), "utf8"));
    const valid = owner && typeof owner.pid === "number" && typeof owner.process_start_token === "string" && typeof owner.instance_id === "string" && typeof owner.heartbeat_at === "string";
    if (!valid) log.warn("cron_lock_owner_invalid", { dir, reason: "invalid_owner" });
    return valid ? owner : null;
  } catch (error: any) { log.debug("cron_lock_owner_unreadable", { dir, reason: error?.code || "parse_error" }); return null; }
}
function sameOwner(a: CronLockOwner | null, b: CronLockOwner) {
  const same = !!a && a.instance_id === b.instance_id && a.pid === b.pid && a.process_start_token === b.process_start_token && a.pid_namespace === b.pid_namespace;
  log.debug("cron_lock_owner_compare", { instance_id: b.instance_id, current_instance_id: a?.instance_id, same });
  return same;
}
function serializedOwner(owner: CronLockOwner) {
  const { fd: _fd, ...record } = owner;
  return JSON.stringify(record);
}
function claimIsOld(claim: string) {
  try {
    const ageMs = Date.now() - fs.statSync(claim).mtimeMs;
    const file = ownerPath(claim);
    const ownerAgeMs = fs.existsSync(file) ? Date.now() - fs.statSync(file).mtimeMs : ageMs;
    const old = ageMs >= STALE_LOCK_MS && ownerAgeMs >= STALE_LOCK_MS;
    log.debug("cron_lock_claim_age", { claim, age_ms: ageMs, owner_age_ms: ownerAgeMs, old });
    return old;
  } catch (error: any) { log.warn("cron_lock_claim_stat_failed", { claim, reason: error?.code || "stat_error" }); return false; }
}
function restoreClaim(claim: string, dir: string) {
  if (fs.existsSync(dir)) {
    log.warn("cron_lock_claim_restore_failed", { claim, dir, reason: "canonical_lock_exists" });
    return;
  }
  try { fs.renameSync(claim, dir); } catch { log.warn("cron_lock_claim_restore_failed", { claim, dir }); }
}
/** Read the canonical record first; detach and delete only that proven-stale record. */
function reclaimStaleLock(dir: string, instanceId: string): boolean {
  const expected = readOwner(dir);
  if (!(expected ? canReclaim(expected) : claimIsOld(dir))) return false;
  const claim = `${dir}.claim-${randomUUID()}`;
  try { fs.renameSync(dir, claim); } catch { return false; }
  const current = readOwner(claim);
  if (expected ? !sameOwner(current, expected) || !canReclaim(current!) : current || !claimIsOld(claim)) { restoreClaim(claim, dir); return false; }
  try { fs.rmSync(claim, { recursive: true, force: false }); log.info("cron_leader_lock_reclaim", { dir, instance_id: instanceId, outcome: "reclaimed" }); return true; }
  catch (error: any) { log.warn("cron_leader_lock_reclaim", { dir, instance_id: instanceId, outcome: "failed", reason: error?.code || "remove_error" }); restoreClaim(claim, dir); return false; }
}
function safelyRemoveLock(dir: string, expected?: CronLockOwner): boolean {
  if (expected && !sameOwner(readOwner(dir), expected)) { log.debug("cron_lock_remove", { dir, outcome: "not_owner" }); return false; }
  const claim = `${dir}.claim-${randomUUID()}`;
  try { fs.renameSync(dir, claim); } catch (error: any) { log.warn("cron_lock_remove", { dir, outcome: "claim_failed", reason: error?.code || "rename_error" }); return false; }
  if (expected && !sameOwner(readOwner(claim), expected)) { restoreClaim(claim, dir); log.warn("cron_lock_remove", { dir, outcome: "claim_not_owned" }); return false; }
  try { fs.rmSync(claim, { recursive: true, force: false }); log.info("cron_lock_remove", { dir, outcome: "removed" }); return true; }
  catch (error: any) { restoreClaim(claim, dir); log.warn("cron_lock_remove", { dir, outcome: "remove_failed", reason: error?.code || "remove_error" }); return false; }
}
function acquireDirectoryLock(dir: string, instanceId: string, reclaimStale: boolean, deps = startTokenDeps): CronLockOwner | null {
  const token = resolveProcessStartToken(process.pid, deps);
  // Without a PID-reuse-safe token, durable leadership is disabled rather than unsafe.
  if (!token) { log.warn("cron_leader_lock_unavailable", { dir, instance_id: instanceId, reason: "no_process_token" }); return null; }
  const owner: CronLockOwner = { pid: process.pid, process_start_token: token, instance_id: instanceId, heartbeat_at: new Date().toISOString(), pid_namespace: processPidNamespace() || undefined };
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    owner.fd = fs.openSync(ownerPath(dir), "wx", 0o600);
    fs.writeFileSync(owner.fd, serializedOwner(owner));
    const acquired = sameOwner(readOwner(dir), owner);
    log.info("cron_leader_lock_acquire", { dir, instance_id: instanceId, outcome: acquired ? "acquired" : "verification_failed" });
    if (acquired) { leaderOwners.set(dir, owner); return owner; }
    safelyRemoveLock(dir, owner);
    if (owner.fd !== undefined) try { fs.closeSync(owner.fd); } catch {}
    return null;
  } catch (error: any) {
    if (owner.fd !== undefined) try { fs.closeSync(owner.fd); } catch {}
    if (error?.code !== "EEXIST" || !reclaimStale) { (error?.code === "EEXIST" ? log.debug : log.warn)("cron_leader_lock_acquire", { dir, instance_id: instanceId, outcome: "failed", reason: error?.code || "lock_error" }); return null; }
    if (!reclaimStaleLock(dir, instanceId)) return null;
    return acquireDirectoryLock(dir, instanceId, false);
  }
}
export function readDurableCronStoreOutcome(store: string): DurableCronReadOutcome {
  let raw: string;
  try {
    raw = fs.readFileSync(store, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      log.debug("cron_store_missing", { store, status: "missing_file" });
      return { status: "missing_file" };
    }
    const reason = error?.code || "read_error";
    log.warn("cron_store_read_failed", { store, status: "read_error", reason });
    return { status: "read_error", reason };
  }
  try {
    const value = JSON.parse(raw);
    const tasks = value?.version === 1 && Array.isArray(value.tasks) ? value.tasks : Array.isArray(value) ? value : null;
    if (!tasks) {
      log.warn("cron_store_read_failed", { store, status: "read_error", reason: "invalid_envelope" });
      return { status: "read_error", reason: "invalid_envelope" };
    }
    log.debug("cron_store_read", { store, status: "ok", count: tasks.length });
    return { status: "ok", tasks };
  } catch {
    log.warn("cron_store_read_failed", { store, status: "read_error", reason: "parse_error" });
    return { status: "read_error", reason: "parse_error" };
  }
}
export function readDurableCronStore(store: string): DurableCronEnvelope {
  const outcome = readDurableCronStoreOutcome(store);
  return { version: 1, tasks: outcome.status === "ok" ? outcome.tasks : [] };
}
export function validateDurableCronTask(task: unknown): asserts task is DurableCronTask {
  const value = task as DurableCronTask;
  if (!value || typeof value !== "object" || typeof value.id !== "string" || !value.id || typeof value.cwd !== "string" || !value.cwd || typeof value.description !== "string" || typeof value.task !== "string" || !hasCronWork(value) || value.scope !== "project" || !Number.isFinite(value.createdAt)) throw new Error("Invalid durable cron task");
  if (value.intervalMs !== undefined && (!Number.isFinite(value.intervalMs) || value.intervalMs < 10_000)) throw new Error("Invalid durable cron interval");
  if (value.atHour !== undefined && (!Number.isInteger(value.atHour) || value.atHour < 0 || value.atHour > 23)) throw new Error("Invalid durable cron hour");
  if (value.atMinute !== undefined && (!Number.isInteger(value.atMinute) || value.atMinute < 0 || value.atMinute > 59 || value.atHour === undefined)) throw new Error("Invalid durable cron minute");
  if (value.intervalMs === undefined && value.atHour === undefined) throw new Error("Invalid durable cron schedule");
  // Disk data is untrusted: guard the type before parseModelOverride, which assumes a string.
  if (value.model !== undefined && (typeof value.model !== "string" || !parseModelOverride(value.model))) throw new Error("Invalid durable cron model");
  if ((value.lastRun !== undefined && !Number.isFinite(value.lastRun)) || (value.nextRun !== undefined && !Number.isFinite(value.nextRun))) throw new Error("Invalid durable cron timestamp");
  if (value.paused !== undefined && typeof value.paused !== "boolean") throw new Error("Invalid durable cron paused flag");
  if (value.quiet_on_noop !== undefined && typeof value.quiet_on_noop !== "boolean") throw new Error("Invalid durable cron quiet_on_noop flag");
  validatePrecheckFields(value);
  if (value.runCount !== undefined && (!Number.isInteger(value.runCount) || value.runCount < 0)) throw new Error("Invalid durable cron runCount");
  if (value.lastOutcome !== undefined && value.lastOutcome !== "delivered" && value.lastOutcome !== "noop" && value.lastOutcome !== "error") throw new Error("Invalid durable cron lastOutcome");
  if (value.lastRunId !== undefined && (typeof value.lastRunId !== "string" || !value.lastRunId)) throw new Error("Invalid durable cron lastRunId");
  if (value.lastOutcomeStartedAt !== undefined && !Number.isFinite(value.lastOutcomeStartedAt)) throw new Error("Invalid durable cron lastOutcomeStartedAt");
}
function validate(tasks: DurableCronTask[]) { for (const task of tasks) validateDurableCronTask(task); }
function atomicWrite(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, content, { mode: 0o600 });
  fs.renameSync(temp, file);
}
function acquireKernelMutationLock(store: string): number {
  fs.mkdirSync(path.dirname(store), { recursive: true, mode: 0o700 });
  const lock = `${store}.mutation.flock`;
  const fd = fs.openSync(lock, "a", 0o600);
  // flock(1) locks the inherited open file description. The parent keeps its
  // fd open across the whole synchronous transaction; close releases it even
  // after the short-lived flock process exits. Never replace this lock inode.
  const result = spawnSync("flock", ["-x", "-w", "2", "3"], { stdio: ["ignore", "ignore", "pipe", fd], encoding: "utf8" });
  if (result.status !== 0) {
    fs.closeSync(fd);
    log.error("cron_mutation_kernel_lock", { lock, outcome: "failed", reason: result.error?.message || result.stderr });
    throw new Error("Timed out waiting for cron storage lock");
  }
  // A previous pi version may still hold its independent directory lock.
  // Never infer death from an invisible PID or an old heartbeat: only the
  // operator can confirm all legacy writers have stopped and remove it.
  if (fs.existsSync(lockPath(store, "mutation"))) {
    fs.closeSync(fd);
    log.error("cron_mutation_legacy_lock", { store, outcome: "blocked_until_verified_migration" });
    throw new Error("legacy cron storage lock present; stop all old cron writers and verify they cannot resume before removing the stale mutation-lock directory");
  }
  log.debug("cron_mutation_kernel_lock", { lock, outcome: "acquired" });
  return fd;
}
export function mutateDurableCronStore(store: string, change: (tasks: DurableCronTask[]) => DurableCronTask[]): DurableCronEnvelope {
  const kernel = acquireKernelMutationLock(store);
  try {
    const outcome = readDurableCronStoreOutcome(store);
    if (outcome.status === "read_error") {
      log.error("cron_store_mutate_unreadable", { store, reason: outcome.reason });
      throw new Error(`Cannot mutate unreadable cron store: ${outcome.reason}`);
    }
    // Corrupt records must not prevent valid tasks from being updated. Schedulers
    // log each skipped record before calling here.
    const current = (outcome.status === "ok" ? outcome.tasks : []).filter((task) => { try { validateDurableCronTask(task); return true; } catch { return false; } });
    const tasks = change(current); validate(tasks);
    const envelope: DurableCronEnvelope = { version: 1, tasks }; atomicWrite(store, JSON.stringify(envelope)); return envelope;
  }
  finally {
    fs.closeSync(kernel);
    log.debug("cron_mutation_kernel_lock", { store, outcome: "released" });
  }
}
/**
 * Write ONLY the `paused` flag of one stored task, preserving every other field a peer may have
 * written. A rejoining leader persists its whole in-memory record, so a full-record pause write
 * could be clobbered by it; this read-modify-write cannot (#1089).
 */
export function setDurableCronPaused(store: string, id: string, paused: boolean): boolean {
  let found = false;
  mutateDurableCronStore(store, (tasks) => tasks.map((task) => {
    if (task.id !== id) return task;
    found = true;
    return { ...task, paused };
  }));
  log.debug("cron_pause_persisted", { store, id, paused, found });
  return found;
}
/**
 * Atomically record a completed worker's outcome under the kernel mutation flock without
 * requiring the scheduling leader lease, so in-flight runs finishing after a leader handoff
 * are never dropped and peer edits are never clobbered.
 */
export function recordDurableCronRunOutcome(
  store: string,
  update: CronRunOutcomeUpdate,
): { found: boolean; runCount?: number; lastOutcome?: CronRunOutcome; lastRunId?: string; lastOutcomeStartedAt?: number } {
  if (!fs.existsSync(store)) return { found: false };
  let found = false;
  let updated: DurableCronTask | undefined;
  mutateDurableCronStore(store, (tasks) => tasks.map((task) => {
    if (task.id !== update.id) return task;
    found = true;
    updated = applyCronRunOutcomeUpdate(task, update);
    return updated;
  }));
  log.debug("cron_run_outcome_persisted", {
    store,
    id: update.id,
    runId: update.runId,
    outcome: update.outcome,
    isLate: update.isLate === true,
    found,
    runCount: updated?.runCount,
  });
  return {
    found,
    runCount: updated?.runCount,
    lastOutcome: updated?.lastOutcome,
    lastRunId: updated?.lastRunId,
    lastOutcomeStartedAt: updated?.lastOutcomeStartedAt,
  };
}
export function acquireLeaderLock(store: string, instanceId: string, deps: StartTokenDeps = startTokenDeps): CronLockOwner | null { return acquireDirectoryLock(lockPath(store, "leader"), instanceId, true, deps); }
export function isLeaderLockCurrent(store: string, owner: CronLockOwner): boolean {
  const current = readOwner(lockPath(store, "leader"));
  const valid = !!current && sameOwner(current, owner) && !leaseIsExpired(current);
  log.debug("cron_leader_lock_current", { store, instance_id: owner.instance_id, valid });
  return valid;
}
export function refreshLeaderLock(store: string, owner: CronLockOwner): boolean {
  const dir = lockPath(store, "leader");
  if (owner.fd === undefined || !isLeaderLockCurrent(store, owner)) {
    log.warn("cron_leader_lock_refresh", { dir, instance_id: owner.instance_id, outcome: "not_current" });
    return false;
  }
  owner.heartbeat_at = new Date().toISOString();
  try {
    // Write through the exclusively-created inode, never a lock pathname that
    // could have been atomically reclaimed and recreated by another process.
    fs.ftruncateSync(owner.fd, 0); fs.writeSync(owner.fd, serializedOwner(owner), 0, "utf8"); fs.fsyncSync(owner.fd);
    const renewed = sameOwner(readOwner(dir), owner);
    log.debug("cron_leader_lock_refresh", { dir, instance_id: owner.instance_id, renewed });
    return renewed;
  } catch (error: any) { log.warn("cron_leader_lock_refresh", { dir, instance_id: owner.instance_id, reason: error?.code || "write_error" }); return false; }
}
export function releaseLeaderLock(store: string, owner: CronLockOwner) {
  const dir = lockPath(store, "leader");
  const locallyOwned = leaderOwners.get(dir) === owner;
  const released = safelyRemoveLock(dir, owner);
  if (locallyOwned && owner.fd !== undefined) try { fs.closeSync(owner.fd); } catch {}
  if (locallyOwned) leaderOwners.delete(dir);
  (released ? log.info : log.warn)("cron_leader_lock_release", { dir, instance_id: owner.instance_id, outcome: released ? "released" : "path_retained" });
  return released;
}
