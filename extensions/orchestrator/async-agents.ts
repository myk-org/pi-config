/**
 * Async agent infrastructure — background agent spawning, polling, result watching.
 */

import { sendTrackedDelivery } from "../shared/queued-deliveries.js";
import { createAsyncStreamParser, formatStreamChunkText } from "./async-status-parse.js";
import { isProcessAlive, signalAndReportSurvivors } from "./async-kill-signal.js";
import { createLogger } from "../shared/logger.js";
import { READ_ONLY_LOCAL_ANNOTATIONS, TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";


import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isThinkingLevel, type ThinkingLevel } from "../shared/thinking-levels.js";
import { getAfkState, type SessionAfkState } from "./afk-state.js";
import type { AgentConfig, AgentDiscoveryResult } from "./agents.js";
import { unknownAgentMessage } from "./unknown-agent.js";
import type { ModelOverride } from "./model-tiers.js";
import { resolveAgentModelProvider } from "./resolve-agent-model.js";
import { buildSubagentChildSpec, hasLogin, resolveLiveParentSessionId, type SubagentModelRegistryLike } from "./subagent-child-spec.js";
import type { IssuedConfirmBridgeToken, SubagentConfirmBridgeServer } from "./subagent-confirm-bridge.js";
import { appendModelUsageRecords, normalizeUsage, type ModelUsageSummary } from "./usage-recording.js";
import {
  djb2Hash,
  extractVersionedReleaseInfo,
  getPiInvocation,
  getProjectTmpDir,
  parseProcStartTime,
  readManagedCurrentReleaseDir,
  resolveActivePiOnPath,
} from "./utils.js";
import { addReviewerPending, recordReviewerResult, countFindings, readReviewState, subjectKey } from "./pi-config-review-state.js";
import { resolveReviewSubject } from "./review-subject.js";
import {
  getMainBranch,
} from "./git-helpers.js";
import { COMMAND_JOB_AGENT } from "./background-command.js";
import { waitForResultFiles } from "./async-wait.js";
import { formatAsyncResultOutput, reviewerOutputArchivePath, MAX_OUTPUT_CHARS } from "./async-result-format.js";
import { cleanupReviewerOutputArchives } from "./reviewer-output-archive.js";
const log = createLogger("async_agents");

export { autoCompleteTask, autoMarkInProgress, resolveTaskStorePath } from "./task-lifecycle.js";
import { autoCompleteTask, autoMarkInProgress, resolveTaskStorePath } from "./task-lifecycle.js";
import { openAsyncStatusOverlay } from "./async-status-ui.js";
import type { AsyncStatusJobView, ReviveJobResult } from "./async-status-ui.js";
import {
  abortAllSyncAgentRuns,
  abortSyncAgentRun,
  formatAgentsStatus,
  listSyncAgentRuns,
  listSyncAgentRunsWithFinished,
  onSyncAgentRunsChanged,
  syncAgentRunCount,
} from "./sync-agent-runs.js";
import { reportMovedAgents } from "./moved-agents-report.js";
import { reportWorkerJobs, workersConnectToHub } from "./worker-jobs-report.js";
import { clearSlot, clearSlotTooltip, setSlot, setSlotTooltip } from "./status-bar.js";
import {
  buildPreviewTooltipContent,
  wrapHoverPreview,
  type TooltipContent,
} from "../shared/tui-tooltip.js";
import { getSetting } from "./project-settings.js";
import { emitIfLive, hasInteractiveTui, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { sendSystemNote } from "../shared/system-note.js";
import { formatModelFallbackNote, type ModelFallbackNote } from "../shared/model-fallback.js";
import {
  createCompactOneLineComponent,
  createExpandedCustomBox,
  extractMessageText,
  extractSummaryLine,
  formatExpandHint,
  stripAnsiAndControl,
  type CompactCustomMessage,
  type CompactMessageRenderOptions,
} from "../shared/compact-message-renderer.js";
import { clampTo, tolerantArgs } from "../shared/tool-args.js";
import { isCronNoopOutput } from "./cron-store.js";

// ── Constants ────────────────────────────────────────────────────────────

/** Stands in for the agent file and the child settings of a job that runs a shell command. */
const COMMAND_AGENT = { name: COMMAND_JOB_AGENT, description: "", systemPrompt: "" } as AgentConfig;
const COMMAND_CHILD_SPEC = (): ReturnType<typeof buildSubagentChildSpec> => ({
  effectiveModel: undefined,
  effectiveProvider: undefined,
  fallbackModels: [],
  firstResponseTimeoutMs: 0,
  args: [],
  resolvedPrompt: "",
  env: { ...process.env },
});



// Resolved per-call from settings

// ── Interfaces ───────────────────────────────────────────────────────────

export interface AsyncJob {
  id: string;
  agent: string;
  name?: string;
  task: string;
  /** Full un-truncated task prompt (preserved for `r` revive). */
  fullTask?: string;
  status: "queued" | "running" | "complete" | "failed";
  workerDir: string;
  startedAt: number;
  updatedAt: number;
  output?: string;
  exitCode?: number | null;
  durationMs?: number;
  delivered?: boolean;
  /** Delivered by the phantom-timeout fallback with no findings ingested. The result file may
   *  still land, so it is never unlinked and a late delivery is still owed. */
  deliveredWithoutResult?: boolean;
  /** One-shot: the late result for a `deliveredWithoutResult` job was sent. */
  lateResultSent?: boolean;
  sideEffectsApplied?: boolean;
  /** What `onCommandFinished` returned. Kept, so a repeated delivery does not run it again. */
  commandNotes?: string;
  fireAndForget?: boolean;
  /** Stable cron task UUID when spawned by `registerCron`; persisted across `/reload` for outcome history. */
  cronTaskId?: string;
  /** When true, a successful worker whose trimmed output starts with `[NOOP]` suppresses parent followUp delivery. */
  quietOnNoop?: boolean;
  /** One-shot: fires once with the ingested result text. Used by async chains to feed {previous}. */
  onComplete?: (result: { text: string; isError: boolean }) => void;
  /** Set when the empty timeout fallback withheld this job's chain hook for the late result. */
  pendingChainHook?: boolean;
  /** When `pendingChainHook` was set — bounds how long the chain waits for a result that never comes. */
  pendingChainHookAt?: number;
  groupId?: string;
  /** The parent waits for the whole group: its jobs are delivered in one message (`TOGETHER_LIMIT_MS`). */
  together?: boolean;
  taskId?: string;
  /** The task store file this job's task lives in, recorded at spawn time. The only path a
   *  later lifecycle write may use: after a reload the env no longer knows this job's list. */
  taskStorePath?: string;
  cwd?: string;
  projectCwd?: string;
  sessionId?: string;
  /** Whether the child was spawned with a persisted Pi session (omitting `--no-session`). */
  persistSession?: boolean;
  /** Usage attribution kind for `pi.appendUsage()` ("subagent", "cron", or "dream"). */
  usageKind?: "subagent" | "cron" | "dream";
  /** True once this job's usage has been appended to the parent session (guards against duplicate records). */
  usageRecorded?: boolean;
  model?: string;
  /** Set when the job ran on another model than the configured one (#2107). */
  modelFallback?: ModelFallbackNote;
  restoredPid?: number;
  /** Who killed this job, if it was killed. Drives the attribution suffix in delivery headers. */
  killOrigin?: AsyncKillOrigin;
  /** Revokes this child's interactive parent confirmation bridge token when it finishes or is killed (#1879). */
  revokeConfirmBridge?: () => void;
}

/**
 * Who requested an async-agent kill.
 * - `user` — a human action: the async-status overlay `x`/`a`, or the pidash browser UI
 * - `orchestrator` — the LLM via `subagent(asyncKill=...)`
 * - `task-system` — pitasks TaskExecute via `subagents:rpc:stop`
 * The pidash browser UI is a human clicking, so it is a `user` kill.
 */
export type AsyncKillOrigin = "user" | "orchestrator" | "task-system";

export interface AsyncChainStep {
  agent: string;
  task: string;
  cwd?: string;
  taskId?: string;
}

/** Durable record of an async chain's position, written into each step's workerDir
 *  as chain.json. The step's continuation lives in the onComplete closure, which a
 *  reload destroys — this file is what lets restoration report the chain instead of
 *  dropping it silently. */
export interface AsyncChainState {
  steps: AsyncChainStep[];
  /** Index (0-based) of the step being spawned when this was written. */
  index: number;
  previous: string;
  /** Set once restoration has reported this chain as interrupted. */
  interruptedAt?: number;
}

function readChainState(workerDir: string): AsyncChainState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(workerDir, "chain.json"), "utf-8"));
    return Array.isArray(parsed?.steps) ? parsed as AsyncChainState : null;
  } catch { return null; }
}

/** Human-readable attribution per origin. The single source for every surface. */
export const KILL_ORIGIN_LABELS: Record<AsyncKillOrigin, string> = {
  user: "Killed by user",
  orchestrator: "Killed by orchestrator",
  "task-system": "Killed by task system",
};

/** Get the effective working directory for a job. */
function jobCwd(job: { cwd?: string; projectCwd?: string }): string {
  return job.cwd || job.projectCwd || process.cwd();
}

/** Fire the job's completion hook exactly once, with the already-ingested result.
 *  Clearing it first stops the reconciliation pass from re-firing it (which would
 *  spawn the next async-chain step twice after a failed delivery). */
export function fireOnComplete(job: AsyncJob): void {
  const cb = job.onComplete;
  job.onComplete = undefined;
  if (!cb) return;
  try {
    cb({ text: typeof job.output === "string" ? job.output : "", isError: job.status === "failed" });
  } catch (e: any) { log.error(`onComplete callback failed for ${job.id}: ${e?.message}`); }
}

/** A withheld chain hook has no reader: if its result never lands, the chain stalls silently and
 *  its remaining steps are never spawned. Recover such a job once, past the grace period.
 *  Clearing the flag is what makes it fire at most once. */
export function recoverStalledChainHooks(
  jobs: Iterable<AsyncJob>,
  opts: { graceMs: number; now?: number },
): Array<{ job: AsyncJob; chain: AsyncChainState | null }> {
  const now = opts.now ?? Date.now();
  const recovered: Array<{ job: AsyncJob; chain: AsyncChainState | null }> = [];
  for (const job of jobs) {
    if (!job.pendingChainHook || job.output !== undefined) continue;
    if (now - (job.pendingChainHookAt ?? now) <= opts.graceMs) continue;
    job.pendingChainHook = false;
    job.pendingChainHookAt = undefined;
    // The parent is about to be told the chain STOPPED. A result landing afterwards is still
    // delivered through the late path, and a surviving hook would spawn the next step twice.
    job.onComplete = undefined;
    recovered.push({ job, chain: readChainState(job.workerDir) });
  }
  return recovered;
}

/** What the parent is told when a withheld chain hook was recovered without a result. */
export function chainStoppedNote(job: AsyncJob, chain: AsyncChainState | null): string {
  const step = chain ? `step ${chain.index + 1} of ${chain.steps.length}` : "its current step";
  const remaining = chain ? [...new Set(chain.steps.slice(chain.index + 1).map(s => s?.agent || "unknown"))] : [];
  return `⚠️ Async chain STOPPED at ${step} (job ${job.id}, ${job.agent}) — its result was never written, so the next step was not spawned on empty input.${remaining.length > 0 ? ` Remaining agents: ${remaining.join(", ")}.` : ""} Re-run them with subagent(chain: ...).`;
}

interface AsyncState {
  jobs: Map<string, AsyncJob>;
  poller: ReturnType<typeof setInterval> | null;
  watcher: fs.FSWatcher | null;
  lastCtx: any;
}

// ── Helpers ──────────────────────────────────────────────────────────────

function readAsyncStatus(workerDir: string): any | null {
  try {
    const statusPath = path.join(workerDir, "status.json");
    return JSON.parse(fs.readFileSync(statusPath, "utf-8"));
  } catch { return null; }
}

/** Derive a stable directory name from a session file path. */
function sessionResultsDirName(): string {
  let startTime = "";
  try {
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf-8");
    startTime = parseProcStartTime(stat) || "";
  } catch {}
  return startTime
    ? `async-results-pid-${process.pid}-${startTime}`
    : `async-results-pid-${process.pid}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${m}m${s}s`;
}

// ── Process-lifetime & TTL caches ────────────────────────────────────────

let cachedJitiCliPath: string | undefined;

export interface ResolveJitiCliOptions {
  argv1?: string;
  envPath?: string;
  managedInstallRoot?: string;
}

export function resolveJitiCliPath(
  opts?: ResolveJitiCliOptions,
): { path: string | undefined; probes: string[] } {
  if (cachedJitiCliPath !== undefined) {
    if (fs.existsSync(cachedJitiCliPath)) {
      return { path: cachedJitiCliPath, probes: [] };
    }
    log.warn("jiti_cache_invalidated", { stalePath: cachedJitiCliPath });
    cachedJitiCliPath = undefined;
  }

  const argv1 = opts && "argv1" in opts ? opts.argv1 : process.argv[1];
  const envPath = opts && "envPath" in opts ? opts.envPath : process.env.PATH;
  const managedInstallRoot = opts && "managedInstallRoot" in opts
    ? opts.managedInstallRoot
    : process.env.PI_MANAGED_INSTALL_ROOT;

  let jitiCliPath: string | undefined;
  const jitiProbes: string[] = [];
  const findJitiUnder = (label: string, startDir: string): string | undefined => {
    let dir = startDir;
    while (dir !== path.dirname(dir)) {
      const candidate = path.join(dir, "node_modules/jiti/lib/jiti-cli.mjs");
      const hit = fs.existsSync(candidate);
      jitiProbes.push(`${hit ? "HIT" : "--"} ${candidate}`);
      if (hit) return candidate;
      dir = path.dirname(dir);
    }
    jitiProbes.push(`(exhausted from ${label}: ${startDir})`);
    return undefined;
  };

  // Strategy 1: resolve from pi's own install location (the running binary).
  try {
    if (argv1) {
      const piRoot = path.dirname(fs.realpathSync(argv1));
      jitiCliPath = findJitiUnder("argv-binary", piRoot);
    }
  } catch (e: any) {
    log.debug(`jiti strategy 1 (running binary) failed: ${e?.message || e}`);
  }

  // Strategy 1b: prefer the running managed install's current-version release
  // (or a PATH `pi` verified to belong to the same install) before falling back
  // to any other `pi` on PATH.
  if (!jitiCliPath) {
    try {
      const argvInstallRoot = argv1 ? extractVersionedReleaseInfo(argv1)?.installRoot : undefined;
      const installRoot = argvInstallRoot || managedInstallRoot || undefined;

      if (installRoot) {
        const currentReleaseDir = readManagedCurrentReleaseDir(installRoot);
        if (currentReleaseDir) {
          jitiCliPath = findJitiUnder("managed-current-release", currentReleaseDir);
        }
        if (!jitiCliPath) {
          const matchingPi = resolveActivePiOnPath(envPath, { expectedInstallRoot: installRoot });
          if (matchingPi?.releaseDir) {
            jitiCliPath = findJitiUnder("path-matching-pi-release", matchingPi.releaseDir);
          }
          if (!jitiCliPath && matchingPi?.realPath) {
            jitiCliPath = findJitiUnder("path-matching-pi-binary", path.dirname(matchingPi.realPath));
          }
        }
      }

      if (!jitiCliPath) {
        const activePi = resolveActivePiOnPath(envPath);
        if (activePi?.releaseDir) {
          jitiCliPath = findJitiUnder("path-pi-release", activePi.releaseDir);
        }
        if (!jitiCliPath && activePi?.realPath) {
          jitiCliPath = findJitiUnder("path-pi-binary", path.dirname(activePi.realPath));
        }
      }
    } catch (e: any) {
      log.debug(`jiti strategy 1b (active pi on PATH) failed: ${e?.message || e}`);
    }
  }

  // Strategy 2: resolve the pi SDK package from this module's require context.
  if (!jitiCliPath) {
    try {
      const req = createRequire(fileURLToPath(import.meta.url));
      let sdkPkgJson: string | undefined;
      try {
        sdkPkgJson = req.resolve("@earendil-works/pi-coding-agent/package.json");
      } catch {
        // Newer SDK "exports" maps hide ./package.json — resolve the entry
        // and walk up to the owning package.json instead.
        let dir = path.dirname(req.resolve("@earendil-works/pi-coding-agent"));
        while (dir !== path.dirname(dir)) {
          const pj = path.join(dir, "package.json");
          if (fs.existsSync(pj) && JSON.parse(fs.readFileSync(pj, "utf8"))?.name === "@earendil-works/pi-coding-agent") {
            sdkPkgJson = pj;
            break;
          }
          dir = path.dirname(dir);
        }
      }
      if (sdkPkgJson) jitiCliPath ??= findJitiUnder("sdk-pkg", path.dirname(sdkPkgJson));
    } catch (e: any) {
      log.debug(`jiti strategy 2 (SDK package) failed: ${e?.message || e}`);
    }
  }

  // Strategy 3: this package's own node_modules (Git clones ship jiti).
  if (!jitiCliPath) {
    try {
      jitiCliPath = findJitiUnder("extension-dir", path.dirname(fileURLToPath(import.meta.url)));
    } catch (e: any) {
      log.debug(`jiti strategy 3 (package root) failed: ${e?.message || e}`);
    }
  }

  if (jitiCliPath) {
    cachedJitiCliPath = jitiCliPath;
  }
  return { path: jitiCliPath, probes: jitiProbes };
}

/**
 * A dream starts when Pi quits, so it needs its own process group: when Pi is the terminal's own
 * process (a tmux window), the terminal hangs up on Pi's exit and would kill the dream too.
 */
export function runnerSpawnOptions(
  cwd: string,
  env: NodeJS.ProcessEnv,
  usageKind?: "subagent" | "cron" | "dream",
): { cwd: string; env: NodeJS.ProcessEnv; detached: boolean; stdio: ["ignore", "ignore", "pipe"] } {
  return { cwd, env, detached: usageKind === "dream", stdio: ["ignore", "ignore", "pipe"] };
}

export function resolveAsyncRunnerPath(moduleDir = path.dirname(fileURLToPath(import.meta.url))): string {
  const compiledRunner = path.join(moduleDir, "async-runner.js");
  if (fs.existsSync(compiledRunner)) return compiledRunner;
  const sourceRunner = path.join(moduleDir, "async-runner.ts");
  if (fs.existsSync(sourceRunner)) return sourceRunner;
  return currentBuildFile(moduleDir, "async-runner.js") ?? sourceRunner;
}

/**
 * Find `fileName` in the installed build. An update replaces `extensions-dist/<build>/` while
 * open sessions keep running code from the old one, so their own folder can be gone.
 */
function currentBuildFile(moduleDir: string, fileName: string): string | null {
  const distDir = path.dirname(path.dirname(moduleDir));
  try {
    const { buildId } = JSON.parse(fs.readFileSync(path.join(distDir, "build-id.json"), "utf8")) as { buildId?: unknown };
    if (typeof buildId !== "string" || !/^[\w-]+$/.test(buildId)) return null;
    const file = path.join(distDir, buildId, path.basename(moduleDir), fileName);
    if (!fs.existsSync(file)) return null;
    log.info("using_updated_build", { fileName, buildId });
    return file;
  } catch (e: any) {
    // No file: this is no packaged install. Anything else means the update left a broken one.
    const level = e?.code === "ENOENT" ? "debug" : "warn";
    log[level]("updated_build_unavailable", { fileName, error: e?.message });
    return null;
  }
}

const PR_BASE_TTL_MS = 25_000;
const PR_NO_PR_TTL_MS = 2_000;
const PR_BASE_CACHE_MAX = 50;
const prBaseCache = new Map<string, { at: number; ttlMs: number; baseBranch: string; hasPr: string }>();

export type PrBaseRunner = (cwd: string) => { status: number | null; stdout?: string; stderr?: string };
const defaultPrBaseRunner: PrBaseRunner = (cwd) =>
  spawnSync("gh", ["pr", "view", "--json", "baseRefName", "--jq", ".baseRefName"], {
    cwd,
    timeout: 5000,
    encoding: "utf-8",
  });
let prBaseRunner: PrBaseRunner = defaultPrBaseRunner;

/** Override `gh pr view` base-branch lookup runner (tests). Pass null to restore default. */
export function setPrBaseRunnerForTests(runner: PrBaseRunner | null): void {
  prBaseRunner = runner ?? defaultPrBaseRunner;
  prBaseCache.clear();
}

/** Clear jiti path & PR base-branch caches (tests). */
export function clearAsyncAgentCachesForTests(): void {
  cachedJitiCliPath = undefined;
  prBaseCache.clear();
}

function readFastGitBranch(cwd: string): string {
  try {
    let dir = path.resolve(cwd);
    while (true) {
      const dotGit = path.join(dir, ".git");
      if (fs.existsSync(dotGit)) {
        const st = fs.statSync(dotGit);
        let headPath = "";
        if (st.isDirectory()) {
          headPath = path.join(dotGit, "HEAD");
        } else if (st.isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
          if (m) headPath = path.join(path.resolve(dir, m[1].trim()), "HEAD");
        }
        if (headPath && fs.existsSync(headPath)) {
          return fs.readFileSync(headPath, "utf8").trim();
        }
        return "";
      }
      const parent = path.dirname(dir);
      if (parent === dir) return "";
      dir = parent;
    }
  } catch {
    return "";
  }
}

function resolvePrBaseInfo(cwd: string): { baseBranch: string; hasPr: string } {
  const now = Date.now();
  const branchHead = readFastGitBranch(cwd);
  const cacheKey = `${cwd}\0${branchHead}`;
  const cached = prBaseCache.get(cacheKey);
  if (cached && now - cached.at < cached.ttlMs) {
    prBaseCache.delete(cacheKey);
    prBaseCache.set(cacheKey, cached);
    return { baseBranch: cached.baseBranch, hasPr: cached.hasPr };
  }

  let baseBranch: string;
  let hasPr: string;
  let ttlMs = PR_BASE_TTL_MS;
  try {
    const prBase = prBaseRunner(cwd);
    if (prBase.status === 0 && prBase.stdout?.trim()) {
      baseBranch = prBase.stdout.trim();
      hasPr = "true";
    } else {
      baseBranch = getMainBranch(cwd) || "main";
      // Only set PI_HAS_PR=false if gh confirmed no PR exists.
      // Other failures (timeout, auth, network) default to true to avoid skipping PR checks.
      const noPr = prBase.stderr?.includes("no pull requests found") || false;
      hasPr = noPr ? "false" : "true";
      // Short batch-scoped TTL when no PR was found so a newly created PR is picked up quickly.
      ttlMs = PR_NO_PR_TTL_MS;
    }
  } catch {
    baseBranch = getMainBranch(cwd) || "main";
    // Exception (e.g., gh not found) — default to true to avoid skipping PR checks
    hasPr = "true";
    ttlMs = PR_NO_PR_TTL_MS;
  }

  if (prBaseCache.size >= PR_BASE_CACHE_MAX) {
    const oldest = prBaseCache.keys().next().value;
    if (oldest !== undefined) prBaseCache.delete(oldest);
  }
  prBaseCache.set(cacheKey, { at: now, ttlMs, baseBranch, hasPr });
  return { baseBranch, hasPr };
}

// ── Registration ─────────────────────────────────────────────────────────

/** What the spawn-exit timer may do for a child that just exited.
 *
 *  Recording is independent of the extension instance: after /reload the ctx is gone, and gating the
 *  status write on it made a failed agent vanish from the task list. Delivery needs a live ctx.
 *  Pure so the decision is testable without spawning a process. */
export function shouldSuppressQuietNoop(
  job: Pick<AsyncJob, "quietOnNoop" | "status" | "output" | "killOrigin">,
  noIngestedResult = false,
): boolean {
  return job.quietOnNoop === true
    && job.status === "complete"
    && !job.killOrigin
    && !noIngestedResult
    && isCronNoopOutput(job.output);
}

export function planSpawnExitRecovery(args: { status: string; hasLiveCtx: boolean }): { record: boolean; deliver: boolean } {
  if (args.status === "complete" || args.status === "failed") return { record: false, deliver: false };
  return { record: true, deliver: args.hasLiveCtx };
}

export const DEFAULT_DELIVERY_COALESCE_MS = 1500;
/** How long finished results of a `together` group wait at most for the others. */
export const TOGETHER_LIMIT_MS = 10 * 60_000;

export interface AsyncAgentResultDetails {
  displayName: string;
  agent: string;
  status: "complete" | "failed";
  durationMs: number;
  summaryLine: string;
  killOrigin?: AsyncKillOrigin;
  /** True when the result arrived after the timeout fallback already delivered an empty one. */
  late?: boolean;
  /** Non-empty warning badge text (e.g. task auto-complete failure or unapplied late reviewer). */
  warning?: string;
  /** Number of sibling results combined into this single followUp message when >1. */
  coalescedCount?: number;
}

/**
 * Fallback parser for legacy `async-agent-result` messages persisted before
 * structured `details` were attached.
 */
function parseLegacyAsyncResultFallback(body: string): {
  displayName: string;
  status: "complete" | "failed";
  durationStr: string;
  summaryLine: string;
  late: boolean;
  warning?: string;
} {
  const headerMatch = body.match(/^## Async Agent Result:\s*(.+?)\s+(✅ completed|❌ failed)/m);
  const displayName = headerMatch?.[1]?.trim() || "async-agent";
  const status: "complete" | "failed" = headerMatch?.[2]?.startsWith("❌") ? "failed" : "complete";
  const durMatch = body.match(/^Duration:\s*(.+)$/m);
  const durationStr = durMatch?.[1]?.trim() || "";
  const late = /_\(late result/m.test(body);
  const warnings: string[] = [];
  if (/⚠️ Failed to auto-complete task/.test(body)) warnings.push("task auto-complete failed");
  if (/⚠️ Reviewer .+ produced its result AFTER the delivery timeout/.test(body)) warnings.push("late reviewer unapplied");
  // Drop the `## Async Agent Result:` header + `Task:` + `Duration:` preamble before extracting output summary
  const stripped = body
    .replace(/^## Async Agent Result:[^\n]*\n*/m, "")
    .replace(/^_\(late result[^\n]*\n*/m, "")
    .replace(/^Task:[^\n]*\n*/m, "")
    .replace(/^Duration:[^\n]*\n*/m, "");
  const summaryLine = extractSummaryLine(stripped) || (status === "complete" ? "completed" : "failed");
  return { displayName, status, durationStr, summaryLine, late, warning: warnings.join("; ") || undefined };
}

/** Compact 1-line TUI renderer for `async-agent-result` messages (Ctrl+O expands full output). */
export function renderAsyncAgentResultMessage(
  message: CompactCustomMessage<AsyncAgentResultDetails>,
  options: CompactMessageRenderOptions,
  theme: Theme,
): Component {
  const body = extractMessageText(message.content);
  if (options.expanded) {
    return createExpandedCustomBox("async-agent-result", body, options.outputPad, theme);
  }
  const d = message.details && typeof message.details === "object"
    ? (message.details as Partial<AsyncAgentResultDetails>)
    : undefined;
  const fallback = d?.displayName && d?.status ? null : parseLegacyAsyncResultFallback(body);
  const displayName = stripAnsiAndControl(d?.displayName || d?.agent || fallback?.displayName || "async-agent")
    .replace(/[\r\n]+/g, " ")
    .trim() || "async-agent";
  const status: "complete" | "failed" = d?.status === "failed" || (!d?.status && fallback?.status === "failed")
    ? "failed"
    : "complete";
  const durationStr = typeof d?.durationMs === "number" && Number.isFinite(d.durationMs)
    ? formatDuration(Math.max(0, d.durationMs))
    : (fallback?.durationStr || "");
  const killLabel = d?.killOrigin && Object.hasOwn(KILL_ORIGIN_LABELS, d.killOrigin)
    ? KILL_ORIGIN_LABELS[d.killOrigin]
    : "";
  const rawSummary = typeof d?.summaryLine === "string" && d.summaryLine.trim().length > 0
    ? extractSummaryLine(d.summaryLine)
    : (killLabel || fallback?.summaryLine || (status === "complete" ? "completed" : "failed"));
  const isLate = d?.late === true || (!d && fallback?.late === true);
  const warningText = typeof d?.warning === "string" && d.warning.trim().length > 0
    ? extractSummaryLine(d.warning, 60)
    : (!d && fallback?.warning ? fallback.warning : "");
  const badgeParts: string[] = [];
  if (warningText) badgeParts.push(warningText);
  if (isLate && !warningText.toLowerCase().includes("late")) badgeParts.push("late");
  const warnBadge = badgeParts.length > 0 ? theme.fg("warning", ` ⚠ ${badgeParts.join("; ")}`) : "";
  const ok = status === "complete";
  const icon = theme.fg(ok ? "success" : "error", ok ? "✓" : "✗");
  const namePart = theme.bold(displayName);
  const durPart = durationStr ? theme.fg("dim", ` (${durationStr})`) : "";
  const prefix = `${icon} ${namePart}${durPart}${warnBadge}`;
  const summary = rawSummary ? theme.fg(ok ? "muted" : "error", rawSummary) : "";
  const hint = formatExpandHint(options, theme);
  const compact = createCompactOneLineComponent({
    prefix,
    summary,
    separator: theme.fg("dim", " — "),
    hint,
    outputPad: options.outputPad,
  });
  const previewTitle = durationStr ? `${displayName} (${durationStr})` : displayName;
  return wrapHoverPreview(compact, {
    triggerId: `msg:async-agent-result:${displayName}:${d?.durationMs ?? 0}`,
    expanded: false,
    pinOnClick: true,
    maxLines: 14,
    theme,
    getPreview: () =>
      buildPreviewTooltipContent(previewTitle, body, {
        maxLines: 14,
        footerHint: "ctrl+o to expand",
      }),
  });
}

export interface AsyncTooltipJobInput {
  id: string;
  agent: string;
  name?: string;
  status: string;
  startedAt: number;
  workerDir?: string;
  currentTool?: string;
  mode?: "async" | "sync";
}

/** Build the footer `async` slot hover tooltip summarizing live async + sync agents. */
export function buildAsyncFooterTooltip(
  runningAsync: readonly AsyncTooltipJobInput[],
  runningSync: readonly AsyncTooltipJobInput[],
  formatDur: (ms: number) => string = formatDuration,
  readStatus?: (workerDir: string) => { currentTool?: string } | null,
  now = Date.now(),
  theme?: Theme,
): TooltipContent {
  const fg = (color: Parameters<Theme["fg"]>[0], text: string): string => {
    if (!theme) return text;
    try { return theme.fg(color, text); } catch { return text; }
  };
  const total = runningAsync.length + runningSync.length;
  const lines: string[] = [];

  if (total === 0) {
    lines.push(fg("dim", "No agents currently running."));
    lines.push(fg("dim", "Use /async to inspect recent jobs."));
  } else {
    const formatEntry = (job: AsyncTooltipJobInput, mode: "async" | "sync"): string => {
      const label = job.name || job.agent;
      const agentTag = job.name && job.name !== job.agent ? ` (${job.agent})` : "";
      const modeTag = mode === "sync" ? fg("accent", " [sync]") : "";
      const elapsed = formatDur(Math.max(0, now - job.startedAt));
      const tool =
        job.currentTool ||
        (job.workerDir && readStatus ? readStatus(job.workerDir)?.currentTool : undefined);
      const toolPart = tool ? ` · ${fg("dim", tool)}` : "";
      const statusColor = job.status === "queued" ? "muted" : "warning";
      return `${fg(statusColor, "●")} ${label}${fg("dim", agentTag)}${modeTag} · ${elapsed}${toolPart}`;
    };

    for (const job of runningAsync) {
      lines.push(formatEntry(job, "async"));
    }
    for (const run of runningSync) {
      lines.push(formatEntry(run, "sync"));
    }
  }

  return {
    title: total > 0 ? `Running Agents (${total})` : "Agents",
    lines,
    footerHint: "/async for details",
  };
}

export function registerAsyncAgents(
  pi: ExtensionAPI,
  terminalNotify: (title: string, body: string, cwd?: string) => void,
  runtime: {
    spawnProcess?: typeof spawn;
    /** Passed in by the orchestrator: a late import fails once an update deletes this build's folder. */
    discoverAgents?: (cwd: string, scope: "both") => Pick<AgentDiscoveryResult, "agents">;
    /** Bounded window (ms) to coalesce rapid sibling completions into one followUp turn. Default: 1500ms; 0 disables buffering. */
    coalesceWindowMs?: number;
    /** Parent confirmation bridge for forwarding subagent security prompts to an interactive parent UI (#1879). */
    confirmBridge?: SubagentConfirmBridgeServer;
    /** Runs when a background command ended, also after a reload. Returns text to add to its result. */
    onCommandFinished?: (run: { command: string; cwd: string; sessionId?: string; failed: boolean }, ctx: ExtensionContext) => string;
  } = {},
): {
  spawnAsyncAgent: (agentName: string, task: string, cwd: string, agents: AgentConfig[], options?: { fireAndForget?: boolean; disablePidash?: boolean; cronTaskId?: string; quietOnNoop?: boolean; name?: string; usageKind?: "subagent" | "cron" | "dream"; parentModelId?: string; parentProvider?: string; parentModel?: Model<Api>; modelRegistry?: SubagentModelRegistryLike; parentThinkingLevel?: ThinkingLevel; parentAfkState?: SessionAfkState; groupId?: string; together?: boolean; taskId?: string; projectCwd?: string; sessionId?: string; onComplete?: (result: { text: string; isError: boolean }) => void; persistSession?: boolean; explicit?: ModelOverride; chain?: AsyncChainState; command?: string }) => { id: string; error?: string; model?: string };
  killAsyncAgent: (target: string, origin?: AsyncKillOrigin) => { killed: string[]; errors: string[] };
  reviveAsyncJob: (jobRef: AsyncStatusJobView | string) => Promise<ReviveJobResult>;
  /** The full job record: callers read `taskStorePath` and the delivery flags off it. */
  getAsyncJobs: () => AsyncJob[];
  /** Non-fireAndForget jobs whose results are still owed (running, queued, or terminal-but-undelivered) (#1986). */
  getPendingAsyncJobs: () => AsyncJob[];
} {
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    return {
      spawnAsyncAgent: () => ({ id: "", error: "Async subagents disabled in child process" }),
      killAsyncAgent: () => ({ killed: [], errors: [] }),
      reviveAsyncJob: async () => ({ ok: false, error: "Async subagents disabled in child process" }),
      getAsyncJobs: () => [],
      getPendingAsyncJobs: () => [],
    };
  }

  const coalesceWindowMs =
    typeof runtime.coalesceWindowMs === "number" && Number.isFinite(runtime.coalesceWindowMs)
      ? Math.max(0, runtime.coalesceWindowMs)
      : DEFAULT_DELIVERY_COALESCE_MS;

  let PROJECT_TMP_DIR = path.join(process.cwd(), ".pi", "tmp"); // Computed only; created on session_start
  let ASYNC_RESULTS_DIR = ""; // Set on session_start to project-scoped dir

  pi.registerMessageRenderer<AsyncAgentResultDetails>("async-agent-result", renderAsyncAgentResultMessage);
  log.debug("registered_message_renderer", { customType: "async-agent-result" });

  function persistUsageRecordedToStatus(job: AsyncJob): void {
    if (!job.workerDir) return;
    try {
      const statusPath = path.join(job.workerDir, "status.json");
      if (!fs.existsSync(statusPath)) return;
      const existing = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
      if (existing && typeof existing === "object" && existing.usageRecorded !== true) {
        existing.usageRecorded = true;
        fs.writeFileSync(statusPath, JSON.stringify(existing), { mode: 0o600 });
      }
    } catch (err) {
      log.debug("persist_usage_recorded_failed", { job: job.id, error: String(err) });
    }
  }

  function recordAsyncJobUsage(job: AsyncJob, data: { usageRecords?: ModelUsageSummary[] }): boolean {
    if (job.usageRecorded) return true;
    if (!Array.isArray(data?.usageRecords) || data.usageRecords.length === 0) return true;
    const eligible = data.usageRecords.filter((rec) => rec && normalizeUsage(rec.usage) !== null);
    if (eligible.length === 0) return true;
    const kind = job.usageKind ?? (job.cronTaskId ? "cron" : "subagent");
    const appended = appendModelUsageRecords(pi, eligible, {
      kind,
      note: job.name || job.agent,
    });
    if (appended === eligible.length) {
      job.usageRecorded = true;
      persistUsageRecordedToStatus(job);
      return true;
    }
    log.warn("async_usage_record_incomplete", {
      job: job.id,
      kind,
      appended,
      expected: eligible.length,
    });
    return false;
  }

  /** Remember a model fallback for the result message. Background jobs have none, so notify. */
  function applyModelFallback(job: AsyncJob, data: { modelFallback?: ModelFallbackNote }): void {
    const note = data?.modelFallback;
    if (!note?.from || !note.to) return;
    job.modelFallback = note;
    job.model = note.to;
    log.warn("job_model_fallback", { job: job.id, agent: job.agent, ...note });
    const ctx = getLiveAsyncCtx();
    if (job.fireAndForget && ctx?.hasUI) {
      ctx.ui.notify(`${job.name || job.agent}: ${formatModelFallbackNote(note)}`, "warning");
    }
  }

  function resultOutputPath(job: Pick<AsyncJob, "agent" | "id" | "workerDir">): string {
    const workerOutputPath = path.join(job.workerDir, "output.log");
    const outputPath = job.agent.startsWith("code-reviewer-")
      ? reviewerOutputArchivePath(PROJECT_TMP_DIR, job.id)
      : workerOutputPath;
    log.debug("async_result_output_path", { agent: job.agent, archived: outputPath !== workerOutputPath });
    return outputPath;
  }

  /**
   * Readable text a killed worker had produced, recovered from its output.log.
   *
   * output.log is a JSONL event stream, so it is run through the same
   * parseAsyncOutputLine the async-status overlay uses — reading it raw ships the
   * raw event JSON to the AI instead of the work the agent actually did. Lines the
   * parser does not recognise are dropped, matching overlay behaviour.
   *
   * Capped so a chatty agent cannot push a megabyte into the delivery message and
   * the AI's context. The budget is sized so the composed kill output (label plus
   * this text) still fits inside formatAsyncResultOutput's MAX_OUTPUT_CHARS: that
   * formatter keeps the HEAD of its budget, so a tail kept here and then re-trimmed
   * from the head would hand the AI the OLDEST part of the newest context — exactly
   * the lines immediately before the kill that explain why it was stopped.
   */
  const TRUNCATION_MARKER = "…(earlier output truncated)\n";
  // Only a bounded tail is ever read: the runner appends output with no size cap, so
  // reading the whole log made killing a chatty agent block the orchestrator and cost
  // memory proportional to that log — for a tail we are about to discard anyway.
  const MAX_TAIL_BYTES = 256 * 1024;

  /**
   * Last-resort text recovery from a JSONL record the tail boundary cut in half.
   *
   * The read runs to EOF, so a record larger than the tail keeps its END and loses only its
   * opening — the delta field itself is usually intact. Pulling that field out directly is
   * what lets such an event still contribute its text instead of the delivery carrying only
   * the kill label. The second form covers a record cut mid-delta, whose closing quote never
   * made it into the tail.
   */
  function recoverTruncatedDelta(line: string, firstOfBoundedRead: boolean): string | null {
    // A COMPLETE record that parseAsyncOutputLine deliberately rejects is not truncated
    // output. toolcall_delta carries a `delta` field, and lifting it would ship a killed
    // worker's raw tool arguments into the persisted output and the AI-facing delivery.
    try {
      JSON.parse(line);
      return null;
    } catch {
      /* not a complete record — continue */
    }
    // A truncated record is recognised by what it CONTAINS, not by where it sits. The type
    // markers precede the value, so a record cut mid-write still carries them; stderr never
    // does. Positioning was the previous guard and it was wrong twice over: it discarded a
    // legitimate partial final event — exactly what a worker killed mid-write leaves behind —
    // whenever the log was read whole or the event followed other lines.
    // The INNER event type, not the envelope: toolcall_delta is also a message_update, so
    // matching the envelope would admit every truncated tool-call update as agent text.
    const looksLikeTextEvent = line.includes('"text_delta"');
    if (looksLikeTextEvent) {
      const closed = /"delta"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
      let last: RegExpExecArray | null = null;
      let m: RegExpExecArray | null;
      while ((m = closed.exec(line)) !== null) last = m;
      if (last) {
        try {
          return JSON.parse(`"${last[1]}"`);
        } catch {
          /* fall through to the open-ended form */
        }
      }
      const open = line.match(/"delta"\s*:\s*"((?:[^"\\]|\\.)*)$/);
      if (open) {
        try {
          return JSON.parse(`"${open[1]}"`);
        } catch {
          return null;
        }
      }
    }
    // The record is larger than the whole window, so even its type markers sit before the
    // tail and the fragment is recognisable only by position and shape: it must be the first
    // line of a BOUNDED read and must end in a closing quote followed by closing braces.
    // A diagnostic like `Error: cannot open "/tmp/x"` contains a quote but neither.
    if (!firstOfBoundedRead) return null;
    if (!/"\s*}\s*}\s*$/.test(line)) return null;
    const q = line.lastIndexOf('"');
    if (q <= 0) return null;
    const fragment = line.slice(0, q);
    try {
      return JSON.parse(`"${fragment}"`);
    } catch {
      return fragment;
    }
  }
  function readPartialWorkerOutput(
    job: Pick<AsyncJob, "id" | "workerDir">,
    budget: number,
    opts?: { includeLiveProgress?: boolean },
  ): string {
    const outputPath = path.join(job.workerDir, "output.log");
    try {
      if (!fs.existsSync(outputPath)) {
        log.debug("kill_output_absent", job.id);
        return "";
      }
      const size = fs.statSync(outputPath).size;
      let raw: string;
      const usedTailRead = size > MAX_TAIL_BYTES;
      if (!usedTailRead) {
        raw = fs.readFileSync(outputPath, "utf-8");
      } else {
        const fd = fs.openSync(outputPath, "r");
        try {
          const buf = Buffer.alloc(MAX_TAIL_BYTES);
          const read = fs.readSync(fd, buf, 0, MAX_TAIL_BYTES, size - MAX_TAIL_BYTES);
          raw = buf.toString("utf-8", 0, read);
        } finally {
          fs.closeSync(fd);
        }
        // The tail may start mid-record, but that is NOT a reason to discard anything: the
        // record might be complete, and even a partial one can still yield its text. Blanking
        // the first line unconditionally lost a complete event whenever the offset happened to
        // land on a record boundary. Unparseable lines are recovered leniently below instead.
        log.debug("kill_output_tail_read", { job: job.id, size, read: MAX_TAIL_BYTES });
      }
      // Concatenate each parsed chunk VERBATIM via the stateful stream parser so inline
      // deltas ("Hel" + "lo") stay joined and tool/agent transitions break onto clean lines.
      // Thinking and intermediate tool stdout are excluded by default so killed-worker
      // recoveries delivered to the orchestrator LLM are not displaced by internal progress.
      let text = "";
      const includeLive = opts?.includeLiveProgress === true;
      const streamParser = createAsyncStreamParser({
        includeThinking: includeLive,
        includeToolUpdates: includeLive,
      });
      // Truncated-record recovery runs on any line that fails to parse, but recoverTruncatedDelta
      // decides on what the line CONTAINS: a partial assistant event keeps its type markers,
      // while stderr and complete-but-rejected events never qualify. `usedTailRead && i === 0`
      // is passed separately because an oversized record is recognisable only by position —
      // its markers fall before the window.
      const lines = raw.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        const chunk = streamParser.parseLine(line);
        const parsed = chunk !== null
          ? formatStreamChunkText(chunk, text)
          : recoverTruncatedDelta(line, usedTailRead && i === 0);
        if (parsed === null) continue;
        text += parsed;
      }
      text = text.trim();
      if (!text) {
        log.debug("kill_output_no_readable_events", job.id);
        return "";
      }
      const out = text.length > budget
        ? `${TRUNCATION_MARKER}${text.slice(-budget)}`
        : text;
      log.info("kill_output_recovered", { job: job.id, chars: out.length, truncated: out !== text });
      return out;
    } catch (e: any) {
      // Handled loss: the kill path has no other output to fall back on, so the agent's
      // partial work never reaches the result delivered to the AI.
      log.warn("kill_output_recovery_failed", { job: job.id, error: e?.message || String(e) });
      return "";
    }
  }

  function preserveReviewerOutput(job: Pick<AsyncJob, "agent" | "id">, output: string): void {
    if (!job.agent.startsWith("code-reviewer-")) return;
    const outputPath = reviewerOutputArchivePath(PROJECT_TMP_DIR, job.id);
    try {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(outputPath, output, { mode: 0o600 });
      fs.chmodSync(outputPath, 0o600);
      cleanupReviewerOutputArchives(path.dirname(outputPath));
      log.info("preserved_reviewer_output", { agent: job.agent, bytes: Buffer.byteLength(output, "utf8") });
    } catch (e: any) {
      log.error(`preserve reviewer output failed for ${job.id}: ${e?.message}`);
    }
  }

  /** Record a code-reviewer result safely; returns false only when recording throws. */
  function recordReviewerResultSafe(job: AsyncJob, findings: number, logPrefix = ""): boolean {
    if (!job.agent.startsWith("code-reviewer-")) return true;
    try {
      // -1 from countFindings means invalid JSON output — treat conservatively as having findings.
      recordReviewerResult(jobCwd(job), job.agent, findings < 0 ? 1 : findings, { since: job.startedAt });
      return true;
    } catch (e: any) {
      log.error(`${logPrefix}recordReviewerResult failed for ${job.agent}: ${e?.message}`);
      return false;
    }
  }

  const asyncState: AsyncState = {
    jobs: new Map(),
    poller: null,
    watcher: null,
    lastCtx: null,
  };

  /** Track finished source jobs already claimed/revived to prevent duplicate concurrent replacements. */
  const revivedFromSource = new Map<string, { state: "in-flight" } | { state: "spawned"; replacementId: string }>();

  function revokeJobConfirmBridge(job: Pick<AsyncJob, "revokeConfirmBridge">): void {
    job.revokeConfirmBridge?.();
    job.revokeConfirmBridge = undefined;
  }

  /** Bounded recent finished/killed jobs retained for `/async` inspection, Activity Log, and `r` revive. */
  const RECENT_FINISHED_MAX = 20;
  const recentFinishedJobs = new Map<string, AsyncJob>();
  function archiveFinishedJob(job: AsyncJob): void {
    revokeJobConfirmBridge(job);
    recentFinishedJobs.delete(job.id);
    recentFinishedJobs.set(job.id, { ...job, onComplete: undefined, revokeConfirmBridge: undefined });
    while (recentFinishedJobs.size > RECENT_FINISHED_MAX) {
      const oldest = recentFinishedJobs.keys().next();
      if (oldest.done) break;
      recentFinishedJobs.delete(oldest.value);
    }
  }

  // Track job IDs that have already been delivered in this session (including previous lifecycles).
  // Populated from status.json delivered flags on session_start to prevent re-delivery after reload.
  const deliveredResultIds = new Set<string>();

  /** Check if a job result was already delivered in a previous session lifecycle. */
  function wasAlreadyDelivered(jobId: string): boolean {
    return deliveredResultIds.has(jobId);
  }

  /** Record a job result as delivered so it won't be re-sent after reload. */
  function recordDelivered(jobId: string): void {
    deliveredResultIds.add(jobId);
  }

  let lastWidgetKey = "";
  function getLiveAsyncCtx(): any | null {
    const ctx = asyncState.lastCtx;
    if (!isLiveExtensionCtx(ctx)) {
      log.debug("async_context_stale", { hadContext: ctx !== null });
      asyncState.lastCtx = null;
      return null;
    }
    return ctx;
  }

  /** Emit on the extension's event bus, tolerating a stale instance. After /reload or a session
   *  replacement the captured `pi` is dead and `emit` throws (pi's assertActive); an unguarded
   *  emit from a surviving timer exits the whole process. */
  /** Returns whether the event actually reached the bus, so a caller can react to a lost event. */
  function safeEmit(event: string, data: unknown): boolean {
    // Shared guard: after a reload the captured pi is dead and emit throws (pi's assertActive).
    return emitIfLive(pi, event, data);
  }

  const workerJobs = reportWorkerJobs((report) => safeEmit("pidash:moved-agent", report));

  function updateAsyncWidget() {
    try {
      const ctx = getLiveAsyncCtx();
      if (!ctx) return;
      if (!workersConnectToHub(ctx.cwd)) workerJobs.update(asyncState.jobs.values());
      if (!ctx.hasUI) return;
      const running = Array.from(asyncState.jobs.values()).filter(j => j.status === "running" || j.status === "queued");
      const names = running.map(j => j.name || j.agent).join(", ");
      // Sync agents are real child processes too; count both so nothing running is hidden.
      // A stopped run keeps its row until its child exits, but it is no longer running.
      const syncRuns = listSyncAgentRuns().filter(r => r.status === "running");
      const movedCount = syncRuns.filter(r => r.moved).length;
      const syncNames = syncRuns.map(r => r.agent).join(", ");
      const widgetKey = `${running.length}:${names}:${syncRuns.length}:${movedCount}:${syncNames}`;
      const changed = widgetKey !== lastWidgetKey;
      lastWidgetKey = widgetKey;
      const total = running.length + syncRuns.length;
      const label = formatAgentsStatus(running.length + movedCount, syncRuns.length - movedCount);
      if (total > 0) {
        setSlot("async", ctx.ui.theme.fg("warning", label), ctx);
      } else if (changed) {
        clearSlot("async", ctx);
      }
      // Always emit to pidash — browser may have reconnected and needs fresh state
      safeEmit("pidash:async-status", {
        count: total,
        agents: [names, syncNames].filter(Boolean).join(", "),
        jobs: [
          ...running.map(j => ({
            id: j.id,
            name: j.name || j.agent,
            agent: j.agent,
            task: j.task,
            status: j.status,
            startedAt: j.startedAt,
            cwd: j.cwd ?? "",
            taskId: j.taskId ?? null,
            piSessionId: j.sessionId ?? null,
            mode: "async" as const,
          })),
          ...syncRuns.map(r => ({
            id: r.id,
            name: r.agent,
            agent: r.agent,
            task: r.task,
            status: "running" as const,
            startedAt: r.startedAt,
            cwd: r.cwd,
            taskId: null,
            mode: r.moved ? "async" as const : "sync" as const,
            currentTool: r.currentTool,
          })),
        ],
      });
    } catch { /* stale ctx after session replacement */ }
  }

  // Sync runs share the footer/pidash surface with async jobs, so a change repaints both.
  const unsubscribeSyncRuns = onSyncAgentRunsChanged(() => updateAsyncWidget());
  const movedAgents = reportMovedAgents((report) => safeEmit("pidash:moved-agent", report));

  // Short TTL cache avoids synchronous status.json reads on every footer mouse move event.
  const TOOLTIP_STATUS_CACHE_TTL_MS = 1000;
  const tooltipStatusCache = new Map<string, { at: number; currentTool?: string }>();
  const readCachedAsyncStatus = (workerDir: string): { currentTool?: string } | null => {
    const now = Date.now();
    const cached = tooltipStatusCache.get(workerDir);
    if (cached && now - cached.at < TOOLTIP_STATUS_CACHE_TTL_MS) {
      return cached.currentTool ? { currentTool: cached.currentTool } : null;
    }
    const fresh = readAsyncStatus(workerDir);
    tooltipStatusCache.set(workerDir, { at: now, currentTool: fresh?.currentTool });
    return fresh;
  };

  setSlotTooltip("async", (theme) => {
    const running = Array.from(asyncState.jobs.values()).filter(
      (j) => j.status === "running" || j.status === "queued",
    );
    const activeDirs = new Set(running.map((j) => j.workerDir));
    for (const dir of tooltipStatusCache.keys()) {
      if (!activeDirs.has(dir)) tooltipStatusCache.delete(dir);
    }
    const syncRuns = listSyncAgentRuns().filter((r) => r.status === "running");
    return buildAsyncFooterTooltip(
      running,
      syncRuns.map((r) => ({
        id: r.id,
        agent: r.agent,
        name: r.agent,
        status: r.status,
        startedAt: r.startedAt,
        currentTool: r.currentTool,
        mode: r.moved ? "async" as const : "sync" as const,
      })),
      formatDuration,
      readCachedAsyncStatus,
      Date.now(),
      theme,
    );
  });

  function ensureAsyncPoller() {
    if (asyncState.poller) return;
    asyncState.poller = setInterval(() => {
      const liveCtx = getLiveAsyncCtx();
      if (!liveCtx) {
        // ctx is stale (session ended) — stop polling
        if (asyncState.poller) { clearInterval(asyncState.poller); asyncState.poller = null; }
        return;
      }
      try {
        if (!liveCtx.hasUI) {
          updateAsyncWidget(); // the hub shows the jobs also without a UI here
          return;
        }
      } catch {
        if (asyncState.poller) { clearInterval(asyncState.poller); asyncState.poller = null; }
        return;
      }
      if (asyncState.jobs.size === 0) {
        updateAsyncWidget();
        return;
      }

      for (const job of asyncState.jobs.values()) {
        if (job.status === "complete" || job.status === "failed") continue;
        const status = readAsyncStatus(job.workerDir);
        log.debug("poller_check", job.id, "workerDir exists", fs.existsSync(job.workerDir), "pid", status?.pid);
        if (!status) {
          // No status file — process never started or died before writing status.
          // Check if workerDir still exists; if not, the job is definitely dead.
          if (!fs.existsSync(job.workerDir)) {
            // Worker dir missing (e.g. cleaned across a reload). Do NOT declare
            // death if the worker process is still alive — trust the live PID.
            const restoredPid = job.restoredPid;
            const stillAlive = restoredPid
              ? (() => { try { process.kill(restoredPid, 0); return true; } catch { return false; } })()
              : false;
            if (stillAlive) {
              const elapsed = Date.now() - job.startedAt;
              if (elapsed <= getSetting(jobCwd(job), "async_phantom_timeout_ms")) {
                log.debug(`restored job dir missing but pid ${restoredPid} alive — waiting`, job.id);
                continue;
              }
              // else fall through to failure below (grace window exceeded)
            }
            revokeJobConfirmBridge(job);
            job.status = "failed";
            job.output = "Agent process died without writing status";
            job.durationMs = Date.now() - job.startedAt;
            job.updatedAt = Date.now();
            job.sideEffectsApplied = true;
            log.debug(`phantom: ${job.id} — no status file, worker dir missing`);
            recordReviewerResultSafe(job, 0);
          } else {
            // Worker dir exists but no status file — check timeout
            const elapsed = Date.now() - job.startedAt;
            if (elapsed > getSetting(jobCwd(job), "async_phantom_timeout_ms")) {
              revokeJobConfirmBridge(job);
              job.status = "failed";
              job.output = `Agent process timed out — no status file after ${Math.round(elapsed / 1000)}s`;
              job.durationMs = elapsed;
              job.updatedAt = Date.now();
              job.sideEffectsApplied = true;
              log.debug(`phantom-timeout: ${job.id} — no status file after ${Math.round(elapsed / 1000)}s`);
              recordReviewerResultSafe(job, 0);
              updateAsyncWidget();
            }
          }
          continue;
        }
        {
          job.status = status.state;
          if (job.status === "complete" || job.status === "failed") {
            revokeJobConfirmBridge(job);
          }
          job.updatedAt = status.lastUpdate ?? Date.now();
          if (status.exitCode !== undefined) job.exitCode = status.exitCode;

          // Check if process is actually alive — clean up zombies
          if (job.status === "running" && !status.pid) {
            // Status file exists but no PID — process died before recording PID
            revokeJobConfirmBridge(job);
            job.status = "failed";
            job.output = "Agent process died before recording PID";
            job.durationMs = Date.now() - job.startedAt;
            job.updatedAt = Date.now();
            job.sideEffectsApplied = true;
            log.debug(`phantom: ${job.id} — status file exists but no PID`);
            recordReviewerResultSafe(job, 0);
          } else if (job.status === "running" && status.pid) {
            try { process.kill(status.pid, 0); } catch {
              // Process exited — check if it wrote a result file first
              revokeJobConfirmBridge(job);
              log.debug("poller_zombie", job.id, "pid", status.pid, "checking result file");
              const resultFilePath = path.join(ASYNC_RESULTS_DIR, `${job.id}.json`);
              if (fs.existsSync(resultFilePath)) {
                // Result file exists — ingest it so output/durationMs are populated
                try {
                  const data = JSON.parse(fs.readFileSync(resultFilePath, "utf-8"));
                  job.status = data.success ? "complete" : "failed";
                  job.output = data.output;
                  applyModelFallback(job, data);
                  job.exitCode = data.exitCode;
                  job.durationMs = data.durationMs;
                  job.updatedAt = Date.now();
                  recordAsyncJobUsage(job, data);
                  log.debug("poller_zombie_ingest", job.id, "status", job.status, "output_len", job.output?.length);
                  const zombieSideEffectsOk = job.agent.startsWith("code-reviewer-")
                    ? recordReviewerResultSafe(job, countFindings(typeof data.output === "string" ? data.output : ""))
                    : true;
                  if (zombieSideEffectsOk) job.sideEffectsApplied = true;
                  try { fs.unlinkSync(resultFilePath); } catch {}
                } catch {
                  job.status = "failed";
                  job.output = "Process exited before result could be read";
                  job.durationMs = Date.now() - job.startedAt;
                  job.updatedAt = Date.now();
                  if (recordReviewerResultSafe(job, 0)) job.sideEffectsApplied = true;
                }
              } else {
                job.status = "failed";
                job.output = "Process exited without producing results";
                job.durationMs = Date.now() - job.startedAt;
                job.updatedAt = Date.now();
                log.debug("poller_zombie_no_result", job.id, "agent", job.agent, "pid", status?.pid, "elapsed_ms", Date.now() - job.startedAt);
                // Record killed reviewer as having 0 findings — prevents permanent commit block
                if (recordReviewerResultSafe(job, 0)) job.sideEffectsApplied = true;
              }
              // Delivery happens in the reconciliation sweep at the end of this tick.
            }
          }
        }

      }

      // Fallback: check for result files the watcher may have missed
      if (fs.existsSync(ASYNC_RESULTS_DIR)) {
        try {
          const files = fs.readdirSync(ASYNC_RESULTS_DIR).filter(f => f.endsWith(".json"));
          for (const file of files) {
            try {
              processResultFile(path.join(ASYNC_RESULTS_DIR, file));
            } catch (e: any) { log.error(`processResultFile error for ${file}: ${e?.message}`); }
          }
        } catch (e: any) {
          // ENOENT = directory removed between existsSync and readdirSync — expected race
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            log.error(`result file scan error: ${e?.message}`);
          }
        }
      }

      // Reconciliation sweep — deliver every finished-but-undelivered job, grouped or not,
      // on every tick. This is the safety net for a missed watcher event or a reload, and it
      // is also where poller-detected completions above get delivered. Idempotent: a job an
      // earlier path already delivered has `delivered` set and is skipped here.
      for (const job of asyncState.jobs.values()) {
        if ((job.status !== "complete" && job.status !== "failed") || job.delivered) continue;
        // Side-effects: ensure they fired (only mark applied when ALL succeed)
        if (!job.sideEffectsApplied) {
          const sideEffectsOk = job.agent.startsWith("code-reviewer-")
            ? recordReviewerResultSafe(job, countFindings(typeof job.output === "string" ? job.output : ""), "reconcile: ")
            : true;
          if (sideEffectsOk) job.sideEffectsApplied = true;
        }
        void deliverJobResult(job);
      }
      // A withheld hook whose result never arrives stalls the chain forever: report the stop once
      // instead of hanging, and never spawn the next step on empty input.
      for (const { job, chain } of recoverStalledChainHooks(asyncState.jobs.values(), { graceMs: 2 * getSetting(liveCtx.cwd, "async_phantom_timeout_ms") })) {
        log.warn("chain_hook_recovered_no_result", { job: job.id, agent: job.agent, step: chain ? chain.index + 1 : null, chain_steps: chain?.steps.length ?? null });
        void sendSystemNote(
          pi,
          chainStoppedNote(job, chain),
          { customType: "subagent-chain-error", triggerTurn: true, deliverAs: "followUp", details: { separateTurn: true } },
        ).catch((e: any) => log.error(`chain_recovered note failed: ${e?.message || e}`));
      }
      // Remove completed/failed jobs older than 30s — require delivered before cleanup. A job
      // still owed a late result stays: evicting it would orphan (and so delete) that result.
      // shortcut: an owed late result that never arrives stays in the map for this session.
      for (const [id, job] of asyncState.jobs.entries()) {
        if ((job.status === "complete" || job.status === "failed")
            && Date.now() - job.updatedAt > 30000
            && job.delivered
            && !(job.deliveredWithoutResult && !job.lateResultSent)) {
          archiveFinishedJob(job);
          asyncState.jobs.delete(id);
        }
      }
      updateAsyncWidget();
    }, getSetting(process.cwd(), "async_poll_interval_ms"));
    if (asyncState.poller.unref) asyncState.poller.unref();
  }

  function emitCronRunCompleted(job: AsyncJob, opts: { isError: boolean; isLate: boolean }): boolean {
    if (!job.cronTaskId) return true;
    return safeEmit("cron:run-completed", {
      cronTaskId: job.cronTaskId,
      cronCwd: job.cwd || job.projectCwd,
      runId: job.id,
      startedAt: job.startedAt,
      quietOnNoop: job.quietOnNoop === true,
      text: typeof job.output === "string" ? job.output : "",
      isError: opts.isError,
      isLate: opts.isLate,
    });
  }

  interface CoalescedDeliveryEntry {
    job: AsyncJob;
    content: string;
    details: AsyncAgentResultDetails;
    isLate: boolean;
    noIngestedResult: boolean;
    fireHook: boolean;
    withholdChainHook: boolean;
    quiet: boolean;
  }

  /** Deliver finished job results with bounded sibling-completion coalescing (#1686).
   *  Never gated on `groupId`: a finished agent waits at most `coalesceWindowMs` (1500ms default)
   *  when sibling non-fireAndForget jobs are still active, and delivers with 0ms delay when no
   *  siblings remain (preserving #1110 and single-job latency). Only a `together` group waits for
   *  its last job, at most `TOGETHER_LIMIT_MS`, or until another message goes out. Idempotent (`job.delivered` +
   *  `deliveryInProgress` + `pendingCoalesce`), so watcher, poller sweep, spawn-exit timer and
   *  kill path can all call it safely for the same job. */
  const deliveryInProgress = new Set<string>();
  const pendingCoalesce = new Map<string, CoalescedDeliveryEntry>();
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let coalesceDueAt = 0;

  function clearCoalesceTimer(): void {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
  }

  /** Is another job still busy? With `groupId`, only a job of that group counts. */
  function hasActiveSiblings(excludeJobId?: string, groupId?: string): boolean {
    for (const j of asyncState.jobs.values()) {
      if (j.id === excludeJobId || (groupId !== undefined && j.groupId !== groupId)) continue;
      if (j.fireAndForget) continue;
      if (j.status === "running" || j.status === "queued") return true;
      if (deliveryInProgress.has(j.id)) return true;
      // Terminal siblings already holding an ingested output in the same poller sweep
      // are about to enter deliverJobResult; buffer so both coalesce into one followUp.
      if (
        (j.status === "complete" || j.status === "failed") &&
        !j.delivered &&
        !pendingCoalesce.has(j.id) &&
        j.output !== undefined
      ) {
        return true;
      }
    }
    return false;
  }

  /** A result the parent can do nothing about yet: a finished chain step whose next step starts
   *  by itself, or a job the parent stopped itself. It goes into the session without a turn. */
  function needsNoTurn(entry: Omit<CoalescedDeliveryEntry, "quiet" | "content">): boolean {
    const { job, details } = entry;
    if (entry.isLate || entry.noIngestedResult || details.warning) return false;
    if (job.killOrigin) return job.killOrigin === "orchestrator";
    if (job.status !== "complete" || !entry.fireHook || !job.onComplete) return false;
    const chain = readChainState(job.workerDir);
    return chain !== null && chain.index + 1 < chain.steps.length;
  }

  function buildCombinedAsyncResultDetails(entries: readonly CoalescedDeliveryEntry[]): AsyncAgentResultDetails {
    if (entries.length === 1) return entries[0].details;
    const allComplete = entries.every((e) => e.details.status === "complete");
    const durationMs = Math.max(0, ...entries.map((e) => e.details.durationMs));
    const summaryLine = entries
      .map((e) => {
        const icon = e.details.status === "complete" ? "✓" : "✗";
        const killLabel =
          e.details.killOrigin && Object.hasOwn(KILL_ORIGIN_LABELS, e.details.killOrigin)
            ? ` (${KILL_ORIGIN_LABELS[e.details.killOrigin]})`
            : "";
        return `${icon} ${e.details.displayName}${killLabel}`;
      })
      .join(", ");
    const late = entries.some((e) => e.details.late === true);
    const warnings = [...new Set(entries.map((e) => e.details.warning).filter((w): w is string => Boolean(w)))];
    const warning = warnings.length > 0 ? warnings.join("; ") : undefined;
    return {
      displayName: `${entries.length} async agents`,
      agent: entries.map((e) => e.details.agent).join(", "),
      status: allComplete ? "complete" : "failed",
      durationMs,
      summaryLine,
      coalescedCount: entries.length,
      ...(late ? { late: true } : {}),
      ...(warning ? { warning } : {}),
    };
  }

  function finalizeDeliveredJob(job: AsyncJob, opts: { isLate: boolean; noIngestedResult: boolean }): void {
    const { isLate, noIngestedResult } = opts;
    // A result is consumed only once it actually reached the parent. An empty fallback
    // delivery never consumes it (the findings may still arrive), and a late attempt that
    // failed must keep its file so the poller can retry it.
    const consumed = job.delivered && !noIngestedResult && !(isLate && !job.lateResultSent);
    if (job.delivered && noIngestedResult) {
      // In-memory marker: a result file appearing later is the real result, not a stale one.
      job.deliveredWithoutResult = true;
    }
    if (consumed) {
      // Persist delivered state so restore skips this job
      try {
        const sp = path.join(job.workerDir, "status.json");
        const ex = fs.existsSync(sp) ? JSON.parse(fs.readFileSync(sp, "utf-8")) : {};
        ex.delivered = true;
        delete ex.deliveredWithoutResult;
        if (job.lateResultSent) ex.lateResultSent = true;
        fs.writeFileSync(sp, JSON.stringify(ex), { mode: 0o600 });
      } catch {}
      try { fs.unlinkSync(path.join(ASYNC_RESULTS_DIR, `${job.id}.json`)); } catch (e: any) {
        // ENOENT = already deleted by processResultFile — expected
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.debug(`unlink failed ${job.id}: ${e?.message}`);
      }
    } else if (job.delivered) {
      // Leak-free by design: keep `delivered` unset on disk so a reload reconstructs this job
      // and delivers the late result instead of unlinking it as an orphan.
      try {
        const sp = path.join(job.workerDir, "status.json");
        const ex = fs.existsSync(sp) ? JSON.parse(fs.readFileSync(sp, "utf-8")) : {};
        if (noIngestedResult) {
          delete ex.delivered;
          ex.deliveredWithoutResult = true;
        }
        fs.writeFileSync(sp, JSON.stringify(ex), { mode: 0o600 });
      } catch {}
      log.warn("deliver_kept_result_file", { job: job.id, status: job.status, late_pending: isLate });
    }
  }

  function flushCoalescedDeliveries(reason: "immediate" | "timer" | "last_sibling" | "shutdown"): void {
    clearCoalesceTimer();
    if (pendingCoalesce.size === 0) return;

    const rawBatch = Array.from(pendingCoalesce.values());
    pendingCoalesce.clear();

    if (!getLiveAsyncCtx()) {
      log.debug("deliver_coalesce_deferred_no_live_ctx", {
        reason,
        jobs: rawBatch.map((e) => e.job.id),
      });
      return;
    }

    const batch: CoalescedDeliveryEntry[] = [];
    for (const entry of rawBatch) {
      if (entry.job.delivered && !entry.isLate) continue;
      if (wasAlreadyDelivered(entry.job.id) && !entry.isLate) {
        entry.job.delivered = true;
        finalizeDeliveredJob(entry.job, { isLate: entry.isLate, noIngestedResult: entry.noIngestedResult });
        if (entry.fireHook && !entry.withholdChainHook) fireOnComplete(entry.job);
        continue;
      }
      batch.push(entry);
    }
    if (batch.length === 0) return;

    const content = batch.length === 1
      ? batch[0].content
      : batch.map((e) => e.content).join("\n\n---\n\n");
    const details = buildCombinedAsyncResultDetails(batch);

    try {
      sendTrackedDelivery(pi, {
        customType: "async-agent-result",
        content,
        display: true,
        details,
      }, { triggerTurn: !batch.every((entry) => entry.quiet), deliverAs: "followUp" });
    } catch (e: any) {
      log.error(`deliver: sendMessage failed for ${batch.map((b) => b.job.id).join(", ")}: ${e?.message}`);
      // delivered stays false — the reconciliation sweep retries on the next poll
      return;
    }

    if (batch.length > 1) {
      log.info("deliver_coalesced_ok", {
        reason,
        count: batch.length,
        jobs: batch.map((e) => e.job.id),
      });
    }

    for (const entry of batch) {
      recordDelivered(entry.job.id);
      entry.job.delivered = true;
      if (entry.isLate) {
        entry.job.lateResultSent = true;
        log.info("deliver_late_result", { job: entry.job.id, agent: entry.job.agent });
      }
      emitCronRunCompleted(entry.job, {
        isError: entry.job.status !== "complete" || Boolean(entry.job.killOrigin) || entry.noIngestedResult,
        isLate: entry.isLate,
      });
      log.debug("deliver_ok", entry.job.id);
      finalizeDeliveredJob(entry.job, {
        isLate: entry.isLate,
        noIngestedResult: entry.noIngestedResult,
      });
      if (entry.fireHook && !entry.withholdChainHook) fireOnComplete(entry.job);
    }
  }

  function scheduleCoalesceFlush(windowMs: number): void {
    // Bounded window from first buffered sibling: a later result may only make the wait shorter.
    const dueAt = Date.now() + windowMs;
    if (coalesceTimer && coalesceDueAt <= dueAt) return;
    clearCoalesceTimer();
    coalesceDueAt = dueAt;
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null;
      flushCoalescedDeliveries("timer");
    }, windowMs);
    if (coalesceTimer.unref) coalesceTimer.unref();
  }

  async function deliverJobResult(job: AsyncJob, opts?: { fireHook?: boolean }): Promise<void> {
    const fireHook = opts?.fireHook !== false;
    // A timeout-fallback delivery carries no findings. A result file that lands afterwards
    // re-enters here as a one-shot late delivery, so the guard must let that one through.
    const isLate = job.deliveredWithoutResult === true && !job.lateResultSent;
    const existingBuffered = pendingCoalesce.get(job.id);
    // Allow a real result ingested during the coalesce window to replace a buffered empty fallback
    // so the real output is delivered instead of being lost behind a stale fallback.
    const replacesEmptyFallback = existingBuffered?.noIngestedResult === true && job.output !== undefined;
    if ((job.delivered && !isLate) || deliveryInProgress.has(job.id) || (existingBuffered && !replacesEmptyFallback)) return;
    if (job.status !== "complete" && job.status !== "failed") return;
    revokeJobConfirmBridge(job);
    deliveryInProgress.add(job.id);
    if (replacesEmptyFallback) {
      pendingCoalesce.delete(job.id);
      job.pendingChainHook = undefined;
      job.pendingChainHookAt = undefined;
      log.info("deliver_coalesce_upgraded_empty_fallback", { job: job.id });
    }
    try {
      // A kill/zombie/phantom path can reach delivery before the watcher has read this
      // job's result file — ingest it here so the message carries the agent's real output.
      if (job.output === undefined && !job.fireAndForget) {
        const resultPath = path.join(ASYNC_RESULTS_DIR, `${job.id}.json`);
        if (!fs.existsSync(resultPath)) await waitForResultFiles(ASYNC_RESULTS_DIR, [job.id], 2000);
        // Re-check after the wait: a concurrent ingestion may have filled the output in,
        // and the file it consumed is gone by now.
        if (job.output === undefined) {
          try {
            const data = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
            job.output = data.output;
            applyModelFallback(job, data);
            preserveReviewerOutput(job, typeof data.output === "string" ? data.output : JSON.stringify(data.output ?? ""));
            job.exitCode = data.exitCode;
            job.durationMs = data.durationMs;
            if (data.success !== undefined) job.status = data.success ? "complete" : "failed";
            recordAsyncJobUsage(job, data);
            log.debug(`deliver: late-ingested result for ${job.id}`);
          } catch (e: any) { log.debug(`deliver: no result file to ingest for ${job.id}: ${e?.message}`); }
        }
      }

      // A terminal status is not a final result: async-runner writes it BEFORE its reviewer
      // JSON retries finish. Delivering now would send empty output and delete the findings
      // when they land, so wait until the result was ingested (`job.output` is its marker).
      // Killed/phantom/zombie jobs fill `output` themselves; the phantom timeout bounds the
      // wait so a genuinely missing file cannot strand the job forever.
      let noIngestedResult = false;
      if (job.output === undefined && !job.fireAndForget) {
        const sinceTerminal = Date.now() - (job.updatedAt || job.startedAt);
        const boundMs = getSetting(jobCwd(job), "async_phantom_timeout_ms");
        if (sinceTerminal <= boundMs) {
          log.debug("deliver_deferred_no_result", { job: job.id, status: job.status, since_terminal_ms: sinceTerminal });
          return;
        }
        log.warn("deliver_no_result_file", { job: job.id, status: job.status, since_terminal_ms: sinceTerminal });
        // The retry outlived the bound. Deliver what we have, but keep the result file and
        // stay open to a late one: a retry longer than the timeout still holds the findings.
        noIngestedResult = true;
      }

      let autoCompleteError = "";
      // A chain continuation fired with the empty fallback text would spawn its next step with
      // no {previous}. Withhold it so the late result fires it once with the real text.
      const withholdChainHook = noIngestedResult && !!job.onComplete && readChainState(job.workerDir) !== null;
      if (withholdChainHook) {
        job.pendingChainHook = true;
        job.pendingChainHookAt = Date.now();
        log.warn("chain_hook_withheld_no_result", { job: job.id, agent: job.agent });
      }
      // Auto-complete the linked task even without a live ctx: the poller stops for a stale
      // ctx, so gating this on one left the task open forever after a reload.
      if (!job.fireAndForget && job.taskId && job.taskId !== "-1" && job.status === "complete" && job.cwd) {
        try {
          const completed = await autoCompleteTask(job.taskId, job.projectCwd || job.cwd, job.taskStorePath, undefined, job.sessionId);
          log.info(`auto-completed task #${job.taskId}: ${completed}`);
        } catch (e: any) {
          autoCompleteError = `\n\n⚠️ Failed to auto-complete task #${job.taskId}: ${e?.message}. Run TaskUpdate(taskId="${job.taskId}", status="completed") manually.`;
          log.error(`auto-complete failed for task #${job.taskId}: ${e?.message}`);
        }
      }

      if (job.fireAndForget) {
        if (fireHook && !withholdChainHook) fireOnComplete(job);
        job.delivered = true;
        finalizeDeliveredJob(job, { isLate, noIngestedResult });
      } else if (shouldSuppressQuietNoop(job, noIngestedResult)) {
        if (!getLiveAsyncCtx()) {
          // Stale or absent live context: leave undelivered so the replacement instance can
          // restore and deliver/record this quiet run after /reload.
          log.debug("deliver_quiet_noop_deferred_no_live_ctx", { job: job.id, name: job.name });
        } else if (emitCronRunCompleted(job, { isError: false, isLate })) {
          safeEmit("subagents:completed", { id: job.id, result: job.output || "" });
          recordDelivered(job.id);
          job.delivered = true;
          if (isLate) job.lateResultSent = true;
          log.info("deliver_suppressed_quiet_noop", { job: job.id, name: job.name, isLate });
          finalizeDeliveredJob(job, { isLate, noIngestedResult });
          if (fireHook && !withholdChainHook) fireOnComplete(job);
        } else {
          // Stale event bus after /reload: do not consume the result file so the live instance recovers it.
          log.warn("deliver_quiet_noop_deferred_stale_bus", { job: job.id, name: job.name });
        }
      } else if (getLiveAsyncCtx()) {
        const displayName = job.name || job.agent;
        const resultStatus = job.status === "complete" ? "✅ completed" : "❌ failed";
        const maxOutput = Math.max(MAX_OUTPUT_CHARS - autoCompleteError.length, 500);
        const output = formatAsyncResultOutput(job.agent, job.output || "", resultOutputPath(job), maxOutput);
        const duration = job.durationMs || (job.updatedAt ? job.updatedAt - job.startedAt : 0);
        const killSuffix = job.killOrigin ? ` — ${KILL_ORIGIN_LABELS[job.killOrigin]}` : "";
        const lateNote = isLate ? "\n\n_(late result — it arrived after the timeout fallback already delivered an empty one)_" : "";
        // A late reviewer result is NOT written to review state: it let an older round's findings
        // land on a newer one, and every delivery retry multiplied them. Deliver it and tell the
        // parent the loop has to re-poll instead.
        let lateReviewNote = "";
        if (isLate && job.agent.startsWith("code-reviewer-")) {
          const findings = countFindings(typeof job.output === "string" ? job.output : "");
          log.warn("late_reviewer_result_unapplied", { agent: job.agent, findings });
          lateReviewNote = `\n\n⚠️ Reviewer ${job.agent} produced its result AFTER the delivery timeout. It carried ${findings < 0 ? "an unparsable number of" : findings} finding(s) and the review state was NOT updated automatically — re-poll ${job.agent} to apply them.`;
        }
        const liveCtx = getLiveAsyncCtx();
        if (job.agent === COMMAND_JOB_AGENT && liveCtx && !wasAlreadyDelivered(job.id)) {
          job.commandNotes ??= runtime.onCommandFinished?.(
            { command: job.fullTask ?? job.task, cwd: jobCwd(job), sessionId: job.sessionId, failed: job.status === "failed" },
            liveCtx,
          ) ?? "";
        }
        const modelNote = job.modelFallback ? `\n${formatModelFallbackNote(job.modelFallback)}` : "";
        const content = `## Async Agent Result: ${displayName} ${resultStatus}${killSuffix}${lateNote}\n\nTask: ${job.task}\nDuration: ${formatDuration(duration)}${modelNote}\n\n${output}${job.commandNotes ? `\n${job.commandNotes}` : ""}${autoCompleteError}${lateReviewNote}`;
        if (job.status === "complete") {
          safeEmit("subagents:completed", { id: job.id, result: job.output || "" });
        } else {
          safeEmit("subagents:failed", { id: job.id, error: job.output || "Agent failed", result: job.output || "", status: "failed" });
        }
        if (wasAlreadyDelivered(job.id) && !isLate) {
          job.delivered = true;
          log.debug(`deliver: skipping already-delivered result for ${job.id}`);
          finalizeDeliveredJob(job, { isLate, noIngestedResult });
          if (fireHook && !withholdChainHook) fireOnComplete(job);
        } else {
          const rawSummary = extractSummaryLine(output);
          const summaryLine = rawSummary
            || (job.killOrigin ? KILL_ORIGIN_LABELS[job.killOrigin] : (job.status === "complete" ? "completed" : "failed"));
          const warnings: string[] = [];
          if (autoCompleteError) warnings.push("task auto-complete failed");
          if (lateReviewNote) warnings.push("late reviewer unapplied");
          const warning = warnings.join("; ") || undefined;
          const details: AsyncAgentResultDetails = {
            displayName,
            agent: job.agent,
            status: job.status === "complete" ? "complete" : "failed",
            durationMs: duration,
            summaryLine,
            ...(job.killOrigin ? { killOrigin: job.killOrigin } : {}),
            ...(isLate ? { late: true } : {}),
            ...(warning ? { warning } : {}),
          };
          const entry = { job, details, isLate, noIngestedResult, fireHook, withholdChainHook };
          pendingCoalesce.set(job.id, { ...entry, content, quiet: needsNoTurn(entry) });
          const waitsForGroup = job.together === true && job.groupId !== undefined && hasActiveSiblings(job.id, job.groupId);
          const windowMs = waitsForGroup ? TOGETHER_LIMIT_MS : coalesceWindowMs;
          if (windowMs > 0 && hasActiveSiblings(job.id)) {
            scheduleCoalesceFlush(windowMs);
            log.debug("deliver_coalesce_buffered", {
              job: job.id,
              buffered: pendingCoalesce.size,
              window_ms: windowMs,
            });
          } else {
            flushCoalescedDeliveries(pendingCoalesce.size > 1 ? "last_sibling" : "immediate");
          }
        }
      } else {
        // No live ctx: delivered stays false so the reconciliation sweep retries later.
        log.debug("deliver_deferred_no_live_ctx", { job: job.id, status: job.status });
      }
    } catch (e: any) {
      log.error(`deliverJobResult failed for ${job.id}: ${e?.message}`);
    } finally {
      deliveryInProgress.delete(job.id);
      // If this job exited without coalescing (e.g. quiet-noop, fireAndForget, deferred, or
      // error) and no other active siblings remain, flush any buffered siblings right away.
      if (pendingCoalesce.size > 0 && !hasActiveSiblings()) {
        flushCoalescedDeliveries("last_sibling");
      }
    }
  }

  async function processResultFile(resultPath: string) {
    if (!fs.existsSync(resultPath)) {
      log.debug(`processResultFile: file already deleted: ${path.basename(resultPath)}`);
      return;
    }
    try {
      const data = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
      const job = asyncState.jobs.get(data.id);
      log.debug(`processResultFile: ${path.basename(resultPath)} job=${!!job} delivered=${job?.delivered} hasCtx=${!!getLiveAsyncCtx()} fireAndForget=${job?.fireAndForget} groupId=${job?.groupId}`);
      if (!job) {
        // Orphan result file — job not in current session. Clean up to prevent re-delivery on reload.
        try { fs.unlinkSync(resultPath); } catch (e: any) { log.debug(`orphan cleanup failed: ${resultPath}: ${e?.message}`); }
        return;
      }
      if (job.delivered) {
        // The timeout fallback already sent an empty result while this file was still being
        // written. The findings are the whole point — deliver them as a one-shot late result.
        if (job.deliveredWithoutResult && !job.lateResultSent) {
          revokeJobConfirmBridge(job);
          job.status = data.success ? "complete" : "failed";
          job.output = data.output;
          applyModelFallback(job, data);
          job.exitCode = data.exitCode;
          job.durationMs = data.durationMs;
          recordAsyncJobUsage(job, data);
          preserveReviewerOutput(job, typeof data.output === "string" ? data.output : JSON.stringify(data.output ?? ""));
          log.info("ingest_late_result", { job: job.id, agent: job.agent });
          await deliverJobResult(job);
          return;
        }
        // Already delivered — clean up stale file
        log.debug("processResultFile_skip_delivered", job.id);
        try { fs.unlinkSync(resultPath); } catch (e: any) { log.debug(`stale cleanup failed: ${resultPath}: ${e?.message}`); }
        return;
      }
      // Skip if already ingested — delete file to prevent re-scan every 3s
      if (job.output !== undefined) {
        try { fs.unlinkSync(resultPath); } catch (e: any) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.debug(`re-ingest unlink failed ${resultPath}: ${e?.message}`);
        }
        return;
      }

      // Update job state immediately (before group check)
      revokeJobConfirmBridge(job);
      job.status = data.success ? "complete" : "failed";
      job.output = data.output;
      applyModelFallback(job, data);
      job.exitCode = data.exitCode;
      job.durationMs = data.durationMs;
      job.updatedAt = Date.now();
      recordAsyncJobUsage(job, data);
      preserveReviewerOutput(job, typeof data.output === "string" ? data.output : JSON.stringify(data.output ?? ""));

      // Notify terminal per-agent (lightweight, non-conversational) — skip on quiet [NOOP] runs
      if (!shouldSuppressQuietNoop(job)) {
        const displayName = job.name || data.agent;
        terminalNotify(
          "pi",
          `Async agent ${displayName} ${data.success ? "completed" : "failed"} (${formatDuration(data.durationMs)})`,
          job.cwd ?? job.projectCwd ?? getLiveAsyncCtx()?.cwd,
        );
      }

      // Track reviewer completion for review loop enforcement
      let processResultSideEffectsOk = true;
      if (job.agent.startsWith("code-reviewer-")) {
        const output = typeof data.output === "string" ? data.output : JSON.stringify(data.output ?? "");
        processResultSideEffectsOk = recordReviewerResultSafe(job, countFindings(output));
        // Clear reviewer session if context usage > 80% to prevent overflow on next cycle
        // Use model context window from the agent's effective model.
        // If agent uses a custom model, we pass its context window via the config.
        // Fall back to orchestrator's model context window.
        const contextWindow = data.contextWindow || getLiveAsyncCtx()?.model?.contextWindow || 0;
        if (data.lastUsage?.totalTokens && data.lastUsage.totalTokens > 0 && contextWindow > 0) {
          const pct = (data.lastUsage.totalTokens / contextWindow) * 100;
          if (pct > 80) {
            const sessId = `async-${job.agent}-${djb2Hash(job.agent + ':' + (jobCwd(job)) + ':' + (getLiveAsyncCtx()?.sessionManager?.getSessionId?.() || '')).toString(36)}`;
            try {
              // Find and delete the session file to force fresh on next cycle
              const sessDir = path.join(os.homedir(), '.pi', 'agent', 'sessions');
              const cwdKey = (jobCwd(job)).replace(/\//g, '-').replace(/^-/, '--') + '--';
              const sessPath = path.join(sessDir, cwdKey);
              const files = fs.existsSync(sessPath) ? fs.readdirSync(sessPath) : [];
              for (const f of files) {
                if (f.includes(sessId)) {
                  fs.unlinkSync(path.join(sessPath, f));
                  log.info(`Cleared session for ${job.agent} (context ${Math.round(pct)}%)`);
                  break;
                }
              }
            } catch { /* best-effort */ }
          }
        }
      }

      if (processResultSideEffectsOk) job.sideEffectsApplied = true;

      // Always delete result file after ingestion — data is in memory (job.output).
      // Reconciliation uses in-memory data, not the file. Leaving files on disk
      // causes the poller's readdirSync to re-ingest them every 3s.
      try { fs.unlinkSync(resultPath); } catch (e: any) { log.debug(`unlink failed ${resultPath}: ${e?.message}`); }

      // Persist output summary to status.json so session restore can recover it
      // (result file is now deleted, but output must survive restart)
      try {
        const statusPath = path.join(job.workerDir, "status.json");
        const existing = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
        existing.output = formatAsyncResultOutput(
          job.agent,
          data.output || "",
          resultOutputPath(job),
        );
        existing.state = job.status;
        existing.exitCode = job.exitCode;
        existing.durationMs = job.durationMs;
        if (job.usageRecorded) existing.usageRecorded = true;
        fs.writeFileSync(statusPath, JSON.stringify(existing), { mode: 0o600 });
      } catch (e: any) { log.error(`status.json output persist failed for ${job.id}: ${e?.message}`); }

      // Deliver this job's own result now. A grouped job never waits for its siblings:
      // `groupId` is display-only (issue #1110).
      await deliverJobResult(job);
      updateAsyncWidget();
    } catch (e: any) {
      log.error(`processResultFile ERROR: ${e.message}`);
    }
  }

  let watchedDir: string | null = null;
  function startResultWatcher() {
    // Rebind watcher if results dir changed (session switch)
    if (asyncState.watcher && watchedDir === ASYNC_RESULTS_DIR) return;
    if (asyncState.watcher) { asyncState.watcher.close(); asyncState.watcher = null; }
    watchedDir = ASYNC_RESULTS_DIR;
    try {
      fs.mkdirSync(ASYNC_RESULTS_DIR, { recursive: true, mode: 0o700 });
      const resultsDir = ASYNC_RESULTS_DIR;
      asyncState.watcher = fs.watch(resultsDir, (ev, file) => {
        if (ev !== "rename" || !file) return;
        const fileName = file.toString();
        log.debug("watcher_event", ev, fileName);
        if (!fileName.endsWith(".json")) return;
        const resultPath = path.join(resultsDir, fileName);
        setTimeout(() => processResultFile(resultPath), 100);
      });
      if (asyncState.watcher.unref) asyncState.watcher.unref();
    } catch (e: any) { log.error(`watcher setup failed: ${e?.message || e}`); }
  }

  function spawnAsyncAgent(
    agentName: string,
    task: string,
    cwd: string,
    agents: AgentConfig[],
    options?: { fireAndForget?: boolean; disablePidash?: boolean; cronTaskId?: string; quietOnNoop?: boolean; name?: string; usageKind?: "subagent" | "cron" | "dream"; parentModelId?: string; parentProvider?: string; parentModel?: Model<Api>; modelRegistry?: SubagentModelRegistryLike; parentThinkingLevel?: ThinkingLevel; parentAfkState?: SessionAfkState; groupId?: string; together?: boolean; taskId?: string; projectCwd?: string; sessionId?: string; onComplete?: (result: { text: string; isError: boolean }) => void; persistSession?: boolean; explicit?: ModelOverride; chain?: AsyncChainState; command?: string },
  ): { id: string; error?: string; model?: string } {
    const command = options?.command;
    const agent = command === undefined ? agents.find(a => a.name === agentName) : COMMAND_AGENT;
    if (!agent) return { id: "", error: unknownAgentMessage(agentName, agents) };

    const id = `${agentName}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const workerDir = path.join(PROJECT_TMP_DIR, id);
    const resultPath = path.join(ASYNC_RESULTS_DIR, `${id}.json`);

    fs.mkdirSync(workerDir, { recursive: true });
    fs.mkdirSync(ASYNC_RESULTS_DIR, { recursive: true, mode: 0o700 });

    // Write session marker so restore can match jobs to sessions
    let parentStartTime = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        parentStartTime = parseProcStartTime(fs.readFileSync(`/proc/${process.pid}/stat`, "utf-8")) || "";
        if (parentStartTime) break;
      } catch { /* retry */ }
    }
    if (!parentStartTime) {
      log.warn("async-spawn: could not read /proc/self/stat starttime after 3 attempts");
    }
    const liveCtx = getLiveAsyncCtx();
    const resolvedProjectCwd = options?.projectCwd || liveCtx?.sessionManager?.getCwd?.() || liveCtx?.cwd;
    const resolvedSessionId = options?.sessionId || liveCtx?.sessionManager?.getSessionId?.();
    // Record the task's store file now — the only moment the live owner can say where this
    // job's task lives. A reload cannot re-derive it from an env that may have changed.
    // Resolve from the project dir — the same one the lifecycle call uses — or a worktree
    // agent records the worktree's store and never touches the parent task list.
    const taskStorePath = options?.taskId ? resolveTaskStorePath(resolvedProjectCwd || cwd, resolvedSessionId || undefined) : undefined;

    // Chain position — a reload drops the onComplete continuation, so restore reads
    // this file to report the chain it can no longer resume instead of losing it.
    if (options?.chain) {
      fs.writeFileSync(path.join(workerDir, "chain.json"), JSON.stringify(options.chain), { mode: 0o600 });
    }

    // Track reviewer spawn BEFORE building args — addReviewerPending sets status to
    // in_progress, so all reviewers in the same batch see consistent state.
    if (agentName.startsWith("code-reviewer-")) {
      // The state must record WHAT is reviewed: its PR, or the commit when there is no open PR.
      // A round that cannot name a PR or commit still has to be attributable, or it counts for
      // nothing (the bug this whole change fixes). It is recorded as `other`, never dropped.
      const subject = resolveReviewSubject(cwd, log) ?? { kind: "other" as const, id: `unresolved:${cwd}` };
      if (subject.kind === "other") log.warn("review_subject_unresolved", { cwd, agent: agentName, subject: subjectKey(subject) });
      try { addReviewerPending(cwd, agentName, subject); } catch { /* best-effort */ }
    }

    // Build pi args and child env via shared spec helper
    // Reviewers persist sessions during the review loop (cycle 2+) for cross-cycle context.
    // Fresh session on first cycle (needs_review/none), reuse on subsequent cycles (has_findings).
    let persistSession = options?.persistSession === true;
    if (!persistSession && agentName.startsWith("code-reviewer-")) {
      const reviewState = readReviewState(cwd);
      persistSession = reviewState.status === "has_findings" || reviewState.status === "in_progress";
    }
    // Prefer an explicitly supplied parent session ID (e.g. revival after a context switch)
    // before falling back to the current live context so persisted transcripts resume cleanly.
    const parentSessionId = resolvedSessionId || "";

    const usageKind = options?.usageKind ?? (options?.cronTaskId ? "cron" : "subagent");
    // Persist effective session metadata AFTER reviewer persistence rules resolve so restored
    // jobs retain accurate `persistSession` and `sessionId` for revival.
    fs.writeFileSync(path.join(workerDir, "session.json"), JSON.stringify({
      resultsDir: ASYNC_RESULTS_DIR,
      fireAndForget: options?.fireAndForget || false,
      cronTaskId: options?.cronTaskId || null,
      usageKind,
      quietOnNoop: options?.quietOnNoop === true,
      groupId: options?.groupId || null,
      together: options?.together === true,
      parentPid: process.pid,
      parentStartTime,
      name: options?.name || null,
      fullTask: task,
      persistSession,
      taskId: options?.taskId || null,
      taskStorePath: taskStorePath || null,
      cwd,
      projectCwd: resolvedProjectCwd || null,
      sessionId: resolvedSessionId || null,
    }), { mode: 0o600 });
    const extraEnv: Record<string, string | undefined> = {};
    if (agentName.startsWith("code-reviewer-") || agentName === "test-automator" || agentName === "test-runner") {
      const { baseBranch, hasPr } = resolvePrBaseInfo(cwd);
      extraEnv.PI_REVIEW_BASE_BRANCH = baseBranch;
      extraEnv.PI_HAS_PR = hasPr;
    }
    let resolvedParentThinkingLevel: ThinkingLevel | undefined = options?.parentThinkingLevel;
    if (resolvedParentThinkingLevel === undefined) {
      try {
        const current = pi.getThinkingLevel?.();
        if (isThinkingLevel(current)) resolvedParentThinkingLevel = current;
      } catch (err) {
        log.debug("async_spawn_get_thinking_level_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const modelRegistry = options?.modelRegistry ?? (liveCtx?.modelRegistry as SubagentModelRegistryLike | undefined);
    const resolvedParentModel = options?.parentModel ?? (liveCtx?.model as Model<Api> | undefined);
    // Evaluate model/provider precedence WITHOUT liveCtx.model first so we never attach
    // liveCtx.model.provider to a child whose model came from explicit/override/frontmatter/agent_model,
    // nor liveCtx.model.id to a child whose provider came from a different configured provider (#1770).
    const withoutLiveFallback = resolveAgentModelProvider(
      agentName,
      agent,
      options?.parentModelId,
      options?.parentProvider,
      cwd,
      options?.explicit,
      hasLogin(modelRegistry),
    );
    const inheritsLiveModel =
      !withoutLiveFallback.model &&
      Boolean(resolvedParentModel?.id) &&
      (!withoutLiveFallback.provider || withoutLiveFallback.provider === resolvedParentModel?.provider);
    const resolvedParentModelId =
      options?.parentModelId ?? (inheritsLiveModel ? resolvedParentModel?.id : undefined);
    const resolvedParentProvider =
      options?.parentProvider ??
      (inheritsLiveModel && !withoutLiveFallback.provider
        ? (resolvedParentModel?.provider as string | undefined)
        : undefined);
    const allowConfirmBridge =
      command === undefined &&
      Boolean(runtime.confirmBridge) &&
      hasInteractiveTui(liveCtx) &&
      !options?.fireAndForget &&
      !options?.cronTaskId &&
      usageKind !== "cron" &&
      usageKind !== "dream";
    let issuedConfirmBridge: IssuedConfirmBridgeToken | undefined;
    if (allowConfirmBridge) {
      try {
        issuedConfirmBridge = runtime.confirmBridge!.issueToken({ agentName, mode: "async", cwd });
      } catch (err) {
        log.warn("confirm_bridge_issue_failed", {
          agent: agentName,
          mode: "async",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let spec: ReturnType<typeof buildSubagentChildSpec>;
    let effectiveModel: string | undefined;
    let configPath: string;
    let jitiCliPath: string | null | undefined;
    let jitiProbes: string[] = [];
    let runnerPath: string;
    let startedAt: number;
    const liveParentSessionId = resolveLiveParentSessionId(resolvedSessionId);
    const resolvedParentAfkState =
      options?.parentAfkState ??
      (liveCtx
        ? getAfkState(liveCtx)
        : resolvedSessionId
          ? getAfkState({ sessionManager: { getSessionId: () => resolvedSessionId } })
          : undefined);
    try {
      spec = command !== undefined ? COMMAND_CHILD_SPEC() : buildSubagentChildSpec({
        mode: "async",
        agentName,
        agent,
        task,
        cwd,
        persistSession,
        parentModelId: resolvedParentModelId,
        parentProvider: resolvedParentProvider,
        parentModel: resolvedParentModel,
        modelRegistry,
        parentThinkingLevel: resolvedParentThinkingLevel,
        parentSessionId,
        displayName: options?.name,
        parentPidashSessionId: liveParentSessionId,
        disablePidash: options?.disablePidash === true,
        explicit: options?.explicit,
        extraEnv,
        confirmBridgeEnv: issuedConfirmBridge?.env,
        parentAfkState: resolvedParentAfkState,
        onWarn: (msg) => log.warn("agent conditional evaluation:", msg),
      });
      effectiveModel = spec.effectiveModel;
      const piArgs = spec.args;

      if (spec.resolvedPrompt) {
        const promptPath = path.join(workerDir, "system-prompt.md");
        fs.writeFileSync(promptPath, spec.resolvedPrompt, { mode: 0o600 });
        piArgs.push("--append-system-prompt", promptPath);
      }

      piArgs.push(`Task: ${task}`);

      const inv = getPiInvocation(piArgs);

      startedAt = Date.now();

      // Write config for the runner
      configPath = path.join(PROJECT_TMP_DIR, `async-cfg-${id}.json`);
      fs.writeFileSync(configPath, JSON.stringify({
        id,
        name: options?.name || agentName,
        agent: agentName,
        mode: "async",
        task,
        cwd,
        taskId: options?.taskId ?? null,
        startedAt,
        model: effectiveModel,
        provider: spec.effectiveProvider,
        fallbackModels: spec.fallbackModels,
        firstResponseTimeoutMs: spec.firstResponseTimeoutMs,
        contextWindow: getLiveAsyncCtx()?.model?.contextWindow || 0,
        resultPath,
        reviewerOutputPath: agentName.startsWith("code-reviewer-")
          ? reviewerOutputArchivePath(PROJECT_TMP_DIR, id)
          : undefined,
        workerDir,
        sessionId: liveParentSessionId,
        piSessionId: resolvedSessionId || null,
        piCommand: inv.command,
        piArgs: inv.args,
        ...(command !== undefined ? { command, parentPid: process.pid } : {}),
      }), { mode: 0o600 });

      // Find the runner script
      runnerPath = resolveAsyncRunnerPath();

      if (!runnerPath.endsWith(".js")) {
        const resolvedJiti = resolveJitiCliPath();
        jitiCliPath = resolvedJiti.path;
        jitiProbes = resolvedJiti.probes;
      }
    } catch (err) {
      issuedConfirmBridge?.revoke();
      throw err;
    }

    // Fail fast with a self-explanatory error instead of spawning a child that
    // cannot load TypeScript (bare node dies on ".js"→".ts" specifiers).
    if (!runnerPath.endsWith(".js") && !jitiCliPath && !runtime.spawnProcess) {
      issuedConfirmBridge?.revoke();
      log.error(`async-spawn: ${id} — no jiti-cli.mjs found. Probes:\n  ${(jitiProbes.slice(-14)).join("\n  ")}`);
      // Clean up the artifacts we already created — nothing will consume them.
      try { fs.rmSync(configPath, { force: true }); } catch {}
      try { fs.rmSync(workerDir, { recursive: true, force: true }); } catch {}
      return { id, error: "jiti-cli.mjs not found — cannot execute async agent (see orchestrator logs)" };
    }

    const spawnArgs = jitiCliPath
      ? [jitiCliPath, runnerPath, configPath]
      : [runnerPath, configPath];

    const spawnEnv = spec.env;

    // Register job BEFORE spawn — child can finish and write result file before
    // jobs.set runs; watcher/poller would then treat it as orphan and delete it.
    const job: AsyncJob = {
      id,
      agent: agentName,
      name: options?.name,
      task: task.slice(0, 200),
      fullTask: task,
      status: "queued",
      workerDir,
      startedAt,
      updatedAt: startedAt,
      fireAndForget: options?.fireAndForget,
      cronTaskId: options?.cronTaskId || undefined,
      quietOnNoop: options?.quietOnNoop === true || undefined,
      onComplete: options?.onComplete,
      groupId: options?.groupId,
      together: options?.together,
      taskId: options?.taskId,
      taskStorePath,
      cwd,
      projectCwd: resolvedProjectCwd || undefined,
      sessionId: resolvedSessionId || undefined,
      persistSession,
      usageKind,
      model: effectiveModel,
      revokeConfirmBridge: issuedConfirmBridge?.revoke,
    };
    asyncState.jobs.set(id, job);

    const stderrLogPath = path.join(workerDir, "child-stderr.log");
    const stderrLog = fs.createWriteStream(stderrLogPath, { flags: "w" });
    stderrLog.on("error", () => {}); // never let a log write failure crash the session
    log.debug(`async-spawn: ${job.id} stderr → ${stderrLogPath}`);

    let proc: ReturnType<typeof spawn>;
    try {
      proc = (runtime.spawnProcess ?? spawn)(process.execPath, spawnArgs, runnerSpawnOptions(cwd, spawnEnv, usageKind));
    } catch (err) {
      revokeJobConfirmBridge(job);
      throw err;
    }
    proc.stderr?.pipe(stderrLog);

    proc.once("error", (err) => {
      revokeJobConfirmBridge(job);
      try { stderrLog.destroy(); } catch {}
      log.info(`spawn-error: ${job.id} — ${err.message}`);
      if (job.status === "complete" || job.status === "failed") return;
      job.status = "failed";
      job.output = `Spawn error: ${err.message}`;
      job.durationMs = Date.now() - job.startedAt;
      job.updatedAt = Date.now();
      job.sideEffectsApplied = true;
      recordReviewerResultSafe(job, 0);
      void deliverJobResult(job);
      updateAsyncWidget();
    });

    proc.once("exit", (code, signal) => {
      revokeJobConfirmBridge(job);
      if (job.status === "complete" || job.status === "failed") return;
      if (code !== 0) {
        // Give 2s for result file to be written by async-runner
        setTimeout(() => {
          // This timer outlives /reload. Recording the failure must NOT depend on the instance
          // being alive (a failed agent would vanish); only delivery does.
          const plan = planSpawnExitRecovery({ status: job.status, hasLiveCtx: Boolean(getLiveAsyncCtx()) });
          if (!plan.record) return;
          try {
          log.info(`spawn-exit: ${job.id} — code=${code} signal=${signal}`);
          let stderrTail = "";
          try {
            if (fs.existsSync(stderrLogPath)) {
              // Tail-read only — the log can be arbitrarily large on noisy failures.
              const size = fs.statSync(stderrLogPath).size;
              const start = Math.max(0, size - 4096);
              let raw = "";
              if (size > 0) {
                const fd = fs.openSync(stderrLogPath, "r");
                try {
                  const buf = Buffer.alloc(Math.min(size - start, 4096));
                  fs.readSync(fd, buf, 0, buf.length, start);
                  raw = buf.toString("utf8");
                } finally { fs.closeSync(fd); }
              }
              stderrTail = raw.trim().slice(-1200);
            }
          } catch {}
          log.warn(`async-child failed: ${job.id} code=${code}${stderrTail ? " (see child-stderr.log)" : " (no stderr captured)"}`);
          job.status = "failed";
          job.output = `Process exited with code ${code} signal ${signal}${stderrTail ? `\n--- child stderr (tail) ---\n${stderrTail}` : ""}`;
          job.durationMs = Date.now() - job.startedAt;
          job.updatedAt = Date.now();
          job.sideEffectsApplied = true;
          recordReviewerResultSafe(job, 0);
          if (!plan.deliver) {
            log.warn("spawn_exit_delivery_skipped_stale_ctx", { job: job.id, status: job.status });
            return;
          }
          void deliverJobResult(job);
          updateAsyncWidget();
          } catch (error: any) {
            log.warn("spawn_exit_timer_failed", { job: job.id, error: String(error?.message ?? error).slice(0, 200) });
          }
        }, 2000).unref();
      }
    });

    // addReviewerPending already called above (before piArgs construction)

    updateAsyncWidget();
    ensureAsyncPoller();
    startResultWatcher();

    // Auto-mark linked task as in_progress AFTER successful spawn
    if (options?.taskId && options.taskId !== "-1") {
      autoMarkInProgress(options.taskId, resolvedProjectCwd || cwd, taskStorePath, undefined, resolvedSessionId || undefined)
        .catch(() => {});  // best-effort, don't block spawn
    }

    return { id, model: effectiveModel };
  }

  // Start result watcher on session start
  pi.on("session_start", (_event, ctx) => {
    if (!isLiveExtensionCtx(ctx)) {
      log.warn("session_start received a stale ctx; preserving async results for a live session");
      return;
    }
    clearCoalesceTimer();
    pendingCoalesce.clear();
    asyncState.lastCtx = ctx;
    deliveredResultIds.clear();
    recentFinishedJobs.clear();
    // Retain spawned replacement claims for any source jobs still held in asyncState.jobs
    // across lifecycle transitions so retained finished jobs cannot be revived twice.
    for (const [sourceId, claim] of revivedFromSource.entries()) {
      if (claim.state === "in-flight" || !asyncState.jobs.has(sourceId)) {
        revivedFromSource.delete(sourceId);
      }
    }

    // Set project-scoped dir first (getProjectTmpDir creates it if missing)
    PROJECT_TMP_DIR = getProjectTmpDir(ctx.cwd);
    // Export as env var so prompts/CLI commands can reference it
    process.env.PROJECT_TMP_DIR = PROJECT_TMP_DIR;

    cleanupReviewerOutputArchives(path.join(PROJECT_TMP_DIR, "reviewer-results"));

    // Set results dir — PID-scoped under project dir
    ASYNC_RESULTS_DIR = path.join(PROJECT_TMP_DIR, sessionResultsDirName());
    log.info(`session_start: resultsDir=${path.basename(ASYNC_RESULTS_DIR)}`);

    // Single pass over PROJECT_TMP_DIR: collect delivered job IDs, clean up dead
    // zombies and stale result dirs, and restore live/undelivered jobs for this session.
    try {
      const tmpEntries = fs.readdirSync(PROJECT_TMP_DIR, { withFileTypes: true });
      for (const entry of tmpEntries) {
        const entryPath = path.join(PROJECT_TMP_DIR, entry.name);
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try { isDir = fs.statSync(entryPath).isDirectory(); } catch { continue; }
        }
        if (!isDir) continue;

        if (entry.name.startsWith("async-results-pid-")) {
          if (entryPath === ASYNC_RESULTS_DIR) continue; // skip our own
          try {
            // Format: async-results-pid-{pid}-{starttime} (current) or async-results-pid-{pid} (legacy)
            const match = entry.name.match(/^async-results-pid-(\d+)(?:-(\d+))?$/);
            if (!match) continue;
            const dirPid = parseInt(match[1], 10);
            const dirStartTime = match[2]; // undefined for legacy PID-only format
            let parentAlive = false;
            try {
              const stat = fs.readFileSync(`/proc/${dirPid}/stat`, "utf-8");
              const currentStartTime = parseProcStartTime(stat);
              if (currentStartTime) {
                parentAlive = dirStartTime ? currentStartTime === dirStartTime : true;
              }
            } catch {} // /proc not found = dead
            if (!parentAlive) {
              try { fs.rmSync(entryPath, { recursive: true, force: true }); } catch {}
              log.info(`cleaned stale result dir: ${entry.name}`);
            }
          } catch {}
          continue;
        }

        const jobDir = entryPath;
        const status = readAsyncStatus(jobDir);
        if (status?.delivered && status?.runId) {
          deliveredResultIds.add(status.runId);
        }

        let marker: any;
        try {
          const markerPath = path.join(jobDir, "session.json");
          if (!fs.existsSync(markerPath)) continue;
          marker = JSON.parse(fs.readFileSync(markerPath, "utf-8"));
        } catch {
          continue;
        }

        // Different session: zombie cleanup
        if (marker.resultsDir !== ASYNC_RESULTS_DIR) {
          try {
            const parentPid = marker.parentPid;
            const parentStartTime = marker.parentStartTime;
            if (!parentPid || !parentStartTime) continue;
            try {
              const stat = fs.readFileSync(`/proc/${parentPid}/stat`, "utf-8");
              const currentStartTime = parseProcStartTime(stat);
              if (!currentStartTime) continue;
              if (currentStartTime === parentStartTime) continue;
            } catch {} // /proc not found = dead
            // A dream outlives the session that started it: leave its folder until it is done (#2162).
            if (status?.pid && isProcessAlive(status.pid)) continue;
            try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch {}
          } catch {}
          continue;
        }

        // Same session: restore jobs from status files
        if (entry.name.startsWith("session-") || entry.name.startsWith("pid-")) continue;
        if (!status) continue;
        const id = status.runId;
        if (!id || asyncState.jobs.has(id)) continue;
        const isAlive = status.pid ? (() => { try { process.kill(status.pid, 0); return true; } catch { return false; } })() : false;
        const isComplete = status.state === "complete" || status.state === "failed";
        const alreadySent = status.delivered === true || status.deliveredWithoutResult === true;
        if (isComplete && status.delivered === true) {
          try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch {}
          log.debug(`cleaned delivered worker dir on restore: ${entry.name} (state=${status.state})`);
          continue;
        }
        // Restore running/queued jobs with alive processes, plus terminal-but-undelivered ones.
        log.debug("restore_check", id, "isAlive", isAlive, "state", status.state, "delivered", status.delivered === true, "deliveredWithoutResult", status.deliveredWithoutResult === true);
        if (isAlive || status.state === "running" || isComplete) {
          if (isComplete) {
            log.debug("restore_undelivered_terminal", {
              job: id,
              state: status.state,
              delivered_without_result: status.deliveredWithoutResult === true,
              has_output: typeof status.output === "string",
            });
          }
          const job: AsyncJob = {
            id,
            agent: status.agent || "unknown",
            name: typeof marker.name === "string" && marker.name ? marker.name : undefined,
            task: (status.task || "").slice(0, 200),
            fullTask: typeof marker.fullTask === "string" ? marker.fullTask : undefined,
            status: isComplete ? status.state : "running",
            workerDir: jobDir,
            startedAt: status.startedAt || Date.now(),
            updatedAt: status.lastUpdate || Date.now(),
            exitCode: status.exitCode,
            durationMs: status.endedAt ? status.endedAt - status.startedAt : undefined,
            output: status.output || undefined,
            // Undelivered terminal jobs stay undelivered so the sweep/ingest delivers them;
            // a fallback-delivered one must not be sent twice, but still owes a late result.
            delivered: isComplete && alreadySent,
            deliveredWithoutResult: status.deliveredWithoutResult === true || undefined,
            lateResultSent: status.lateResultSent === true || undefined,
            sideEffectsApplied: isComplete && alreadySent,
            killOrigin: Object.hasOwn(KILL_ORIGIN_LABELS, String(status.killOrigin)) ? status.killOrigin : undefined,
            fireAndForget: marker.fireAndForget || false,
            cronTaskId: typeof marker.cronTaskId === "string" && marker.cronTaskId ? marker.cronTaskId : undefined,
            quietOnNoop: marker.quietOnNoop === true || undefined,
            groupId: typeof marker.groupId === "string" && marker.groupId ? marker.groupId : undefined,
            together: marker.together === true || undefined,
            taskId: marker.taskId || undefined,
            taskStorePath: marker.taskStorePath || undefined,
            cwd: marker.cwd || undefined,
            projectCwd: marker.projectCwd || ctx.cwd || undefined,
            sessionId: marker.sessionId || undefined,
            persistSession: marker.persistSession === true || undefined,
            usageRecorded: status.usageRecorded === true || undefined,
            usageKind:
              marker.usageKind === "subagent" || marker.usageKind === "cron" || marker.usageKind === "dream"
                ? marker.usageKind
                : (typeof marker.cronTaskId === "string" && marker.cronTaskId ? "cron" : undefined),
            model: status.model || marker.model || undefined,
            restoredPid: typeof status.pid === "number" ? status.pid : undefined,
          };
          asyncState.jobs.set(id, job);
          if (typeof status.revivedBy === "string" && status.revivedBy) {
            revivedFromSource.set(id, { state: "spawned", replacementId: status.revivedBy });
          }
          log.info(`restored job: ${id} state=${job.status}`);

          // A chain's continuation lived in the onComplete closure this reload destroyed.
          // chain.json records what was still pending — report it, never drop it silently.
          const chain = readChainState(job.workerDir);
          if (chain && chain.interruptedAt === undefined && chain.index + 1 < chain.steps.length) {
            const unspawned = chain.steps.slice(chain.index + 1);
            const remaining = [...new Set(unspawned.map(s => s?.agent || "unknown"))];
            const hasStepMeta = unspawned.some(
              s => (typeof s?.taskId === "string" && s.taskId.length > 0) || (typeof s?.cwd === "string" && s.cwd.length > 0),
            );
            const stepDetails = hasStepMeta
              ? unspawned.map((s, offset) => {
                  const agentLabel = s?.agent || "unknown";
                  const meta: string[] = [];
                  if (typeof s?.taskId === "string" && s.taskId.length > 0) meta.push(`taskId: ${s.taskId}`);
                  if (typeof s?.cwd === "string" && s.cwd.length > 0) meta.push(`cwd: ${s.cwd}`);
                  return meta.length > 0
                    ? `step ${chain.index + 2 + offset} ${agentLabel} (${meta.join(", ")})`
                    : `step ${chain.index + 2 + offset} ${agentLabel}`;
                }).join("; ")
              : "";
            log.error(`async_chain_interrupted: chain interrupted at step ${chain.index + 1} of ${chain.steps.length} (${job.agent}), remaining agents: ${remaining.join(", ")}${stepDetails ? `, remaining steps: ${stepDetails}` : ""}`);
            void sendSystemNote(
              pi,
              `🚨 Async chain interrupted at step ${chain.index + 1} of ${chain.steps.length} — the extension reloaded, so the chain cannot continue. Step ${chain.index + 1} (${job.agent}) may still be running; steps ${chain.index + 2}-${chain.steps.length} were never spawned. Remaining agents: ${remaining.join(", ")}.${stepDetails ? ` Remaining steps: ${stepDetails}.` : ""} Re-run them with subagent(chain: ...).`,
              { customType: "subagent-chain-error", triggerTurn: true, deliverAs: "followUp", details: { separateTurn: true } },
            ).catch((e: any) => log.error(`chain_interrupted note failed: ${e?.message || e}`));
            // Durable so a second reload does not repeat the note.
            chain.interruptedAt = Date.now();
            try { fs.writeFileSync(path.join(job.workerDir, "chain.json"), JSON.stringify(chain), { mode: 0o600 }); } catch {}
          }
        }
      }
      if (deliveredResultIds.size > 0) {
        log.info(`session_start: found ${deliveredResultIds.size} previously delivered job IDs`);
      }
    } catch (e: any) { log.error(`session_start tmp scan failed: ${e?.message || e}`); }

    // Start poller if we have jobs or unprocessed result files
    let hasResultFiles = false;
    try {
      hasResultFiles = fs.existsSync(ASYNC_RESULTS_DIR) && fs.readdirSync(ASYNC_RESULTS_DIR).some(f => f.endsWith(".json"));
    } catch (e: any) { log.error(`result files check failed: ${e?.message || e}`); }
    if (asyncState.jobs.size > 0 || hasResultFiles) {
      ensureAsyncPoller();
    }
    updateAsyncWidget(); // Always set status (shows "0 async agents" when idle)

    startResultWatcher();
  });

  // Clean up on shutdown
  pi.on("session_shutdown", () => {
    log.info(`shutdown: jobs=${asyncState.jobs.size}`);
    for (const job of asyncState.jobs.values()) {
      revokeJobConfirmBridge(job);
    }
    // Flush any buffered coalesced completions before clearing lastCtx so no result is lost.
    flushCoalescedDeliveries("shutdown");
    asyncState.lastCtx = null;
    recentFinishedJobs.clear();
    // Drop only in-flight claims; keep spawned claims for terminal jobs still in asyncState.jobs.
    for (const [sourceId, claim] of revivedFromSource.entries()) {
      if (claim.state === "in-flight" || !asyncState.jobs.has(sourceId)) {
        revivedFromSource.delete(sourceId);
      }
    }
    if (asyncState.poller) { clearInterval(asyncState.poller); asyncState.poller = null; }
    if (asyncState.watcher) { asyncState.watcher.close(); asyncState.watcher = null; }
    tooltipStatusCache.clear();
    clearSlotTooltip("async");
    unsubscribeSyncRuns();
    // Sync children belong to this process: stop them, then clear, so none outlives the session.
    const stoppedSyncRuns = abortAllSyncAgentRuns();
    movedAgents.stop();
    log.info("shutdown: sync runs stopped", { stoppedSyncRuns });
  });

  function listAllJobs(): AsyncStatusJobView[] {
    // Async first (active + recently archived finished jobs), then sync; newest first inside each group.
    const newestFirst = (a: { startedAt: number }, b: { startedAt: number }) => b.startedAt - a.startedAt;
    const mergedAsync = new Map<string, AsyncJob>();
    for (const [id, job] of recentFinishedJobs.entries()) mergedAsync.set(id, job);
    for (const [id, job] of asyncState.jobs.entries()) mergedAsync.set(id, job);

    const asyncJobs: AsyncStatusJobView[] = Array.from(mergedAsync.values())
      .sort(newestFirst)
      .map(j => {
        const isActive = j.status === "running" || j.status === "queued";
        const live = isActive && j.workerDir ? readAsyncStatus(j.workerDir) : null;
        const currentTool = typeof live?.tool === "string"
          ? live.tool
          : typeof live?.currentTool === "string"
            ? live.currentTool
            : undefined;
        return {
          id: j.id,
          agent: j.agent,
          name: j.name,
          task: j.task,
          fullTask: j.fullTask,
          status: j.status,
          workerDir: j.workerDir,
          startedAt: j.startedAt,
          durationMs: j.durationMs,
          model: j.model,
          cwd: j.cwd || j.projectCwd,
          taskId: j.taskId,
          persistSession: j.persistSession,
          output: j.output,
          currentTool,
          mode: "async" as const,
        };
      });
    const syncJobs: AsyncStatusJobView[] = listSyncAgentRunsWithFinished()
      .sort(newestFirst)
      .map(r => ({
        id: r.id,
        agent: r.agent,
        name: r.agent,
        task: r.task,
        // The real status: a finished run is retained briefly so this row (and the detail
        // header that reads it) cannot claim "running" for a child that already exited.
        status: r.status,
        // The run's own status.json, same layout as an async job's: the detail header
        // reads the live state and killOrigin from it.
        workerDir: r.workerDir,
        startedAt: r.startedAt,
        durationMs: r.endedAt != null ? r.endedAt - r.startedAt : undefined,
        cwd: r.cwd,
        output: r.outputTail,
        currentTool: r.currentTool,
        mode: r.moved ? "async" as const : "sync" as const,
      }));
    return [...asyncJobs, ...syncJobs];
  }

  /**
   * Revive a killed, completed, or failed subagent job (#1417):
   * - Claims the source job ID synchronously so repeated `r` presses cannot start duplicates.
   * - If the prior job used `persistSession`, respawns with `persistSession: true` and the
   *   original parent `sessionId` so Pi resumes the same deterministic session id, while
   *   refusing concurrent revives against an already-active persisted session.
   * - Otherwise keeps the revived job ephemeral (`persistSession: false`) so it cannot hijack
   *   another job's persisted session, recovering bounded prior output from `output.log` / `job.output`.
   */
  async function reviveAsyncJob(jobRef: AsyncStatusJobView | string): Promise<ReviveJobResult> {
    const id = typeof jobRef === "string" ? jobRef : jobRef.id;
    const stored = asyncState.jobs.get(id) ?? recentFinishedJobs.get(id);
    const syncMatch = listSyncAgentRunsWithFinished().find((r) => r.id === id);
    const view = typeof jobRef === "string" ? undefined : jobRef;

    const status = stored?.status ?? syncMatch?.status ?? view?.status;
    if (!status) {
      log.warn("async_revive_not_found", { id });
      return { ok: false, error: `Job "${id}" not found.` };
    }
    if (status === "running" || status === "queued") {
      log.debug("async_revive_refused_active", { id, status });
      return { ok: false, error: "Job is still running — kill it first." };
    }

    if ((stored?.agent ?? syncMatch?.agent ?? view?.agent) === COMMAND_JOB_AGENT) {
      return { ok: false, error: "A background command cannot be revived — run it again." };
    }

    const existingClaim = revivedFromSource.get(id);
    if (existingClaim?.state === "in-flight") {
      log.debug("async_revive_duplicate_in_flight", { id });
      return { ok: false, error: `Revive for "${id.slice(-8)}" is already in progress.` };
    }
    if (existingClaim?.state === "spawned") {
      const replShort = existingClaim.replacementId.slice(-8);
      log.debug("async_revive_duplicate_already_spawned", { id, replacementId: existingClaim.replacementId });
      return { ok: false, error: `Already revived as ${replShort} — revive that job instead if needed.` };
    }

    const agentName = stored?.agent ?? syncMatch?.agent ?? view?.agent ?? "";
    const cwd = stored?.cwd ?? stored?.projectCwd ?? syncMatch?.cwd ?? view?.cwd ?? getLiveAsyncCtx()?.cwd ?? process.cwd();
    const originalTask = stored?.fullTask ?? view?.fullTask ?? stored?.task ?? syncMatch?.task ?? view?.task ?? "";
    const workerDir = stored?.workerDir ?? syncMatch?.workerDir ?? view?.workerDir;
    const hadSession = stored?.persistSession === true || view?.persistSession === true;
    const targetSessionId = stored?.sessionId ?? getLiveAsyncCtx()?.sessionManager?.getSessionId?.();

    // Prevent concurrent writers to the same deterministic persisted session ID.
    if (hadSession) {
      const busySibling = Array.from(asyncState.jobs.values()).find(
        (j) =>
          (j.status === "running" || j.status === "queued") &&
          j.persistSession === true &&
          j.agent === agentName &&
          jobCwd(j) === cwd &&
          (j.sessionId || "") === (targetSessionId || ""),
      );
      if (busySibling) {
        log.warn("async_revive_persisted_session_busy", { id, conflict: busySibling.id, agent: agentName });
        return {
          ok: false,
          error: `Persisted session is already active in job ${busySibling.id.slice(-8)}.`,
        };
      }
    }

    // Claim synchronously BEFORE any await so rapid/concurrent presses cannot duplicate.
    revivedFromSource.set(id, { state: "in-flight" });
    try {
      const discover = runtime.discoverAgents ?? (await import("./agents.js")).discoverAgents;
      const discovery = discover(cwd, "both");
      const agents = discovery.agents;

      let reviveTask: string;
      if (hadSession) {
        reviveTask = `Continue your previous task (revived from job ${id}):\n\n${originalTask}`;
      } else {
        const logContext = workerDir ? readPartialWorkerOutput({ id, workerDir }, 6000) : "";
        const fallbackOutput = stored?.output ?? syncMatch?.outputTail ?? view?.output ?? "";
        const recovered = (logContext || fallbackOutput).trim().slice(-6000);
        reviveTask = recovered
          ? `Continue the following previously stopped/finished task (revived from job ${id}).\n\nOriginal task:\n${originalTask}\n\nPrior output / context before stop:\n${recovered}`
          : originalTask;
      }

      const spawned = spawnAsyncAgent(agentName, reviveTask, cwd, agents, {
        name: stored?.name ?? view?.name ?? agentName,
        taskId: stored?.taskId ?? view?.taskId,
        projectCwd: stored?.projectCwd ?? getLiveAsyncCtx()?.cwd ?? cwd,
        sessionId: targetSessionId,
        persistSession: hadSession,
        usageKind: stored?.usageKind,
        explicit: (stored?.model ?? view?.model) ? { model: stored?.model ?? view?.model } : undefined,
      });

      if (spawned.error) {
        revivedFromSource.delete(id);
        log.error("async_revive_spawn_failed", { from: id, agent: agentName, error: spawned.error });
        return { ok: false, error: spawned.error };
      }

      revivedFromSource.set(id, { state: "spawned", replacementId: spawned.id });
      // Persist replacement linkage onto the source job's status.json so reload/restore preserves the claim.
      if (workerDir) {
        try {
          const sp = path.join(workerDir, "status.json");
          if (fs.existsSync(sp)) {
            const existing = JSON.parse(fs.readFileSync(sp, "utf-8"));
            if (existing && typeof existing === "object" && !Array.isArray(existing)) {
              existing.revivedBy = spawned.id;
              fs.writeFileSync(sp, JSON.stringify(existing), { mode: 0o600 });
            }
          }
        } catch { /* best-effort */ }
      }
      const label = stored?.name ?? view?.name ?? agentName;
      const shortId = spawned.id.length > 8 ? spawned.id.slice(-8) : spawned.id;
      log.info("async_job_revived", { from: id, to: spawned.id, agent: agentName, cwd, resumedSession: hadSession });
      return {
        ok: true,
        id: spawned.id,
        message: `Revived ${label} (${shortId})${hadSession ? " · session resumed" : " · context recovered"}.`,
      };
    } catch (err: unknown) {
      revivedFromSource.delete(id);
      const error = err instanceof Error ? err.message : String(err);
      log.error("async_revive_threw", { from: id, agent: agentName, error });
      return { ok: false, error };
    }
  }

  function formatJobElapsed(job: Pick<AsyncStatusJobView, "status" | "startedAt" | "durationMs">): string {
    const isActive = job.status === "running" || job.status === "queued";
    const ms = job.durationMs != null && !isActive
      ? job.durationMs
      : Math.max(0, Date.now() - job.startedAt);
    return formatDuration(ms);
  }

  // /async — fullscreen overlay list → live output detail + revive + activity log
  async function handleAsyncStatus(ctx: any): Promise<void> {
    log.debug("opening_async_overlay", { hasUI: Boolean(ctx?.hasUI), jobs: asyncState.jobs.size, syncRuns: syncAgentRunCount() });
    await openAsyncStatusOverlay(ctx, {
      listJobs: listAllJobs,
      killJob: (id) => killSyncAgent(id) ?? killAsyncAgent(id, "user"),
      reviveJob: (job) => reviveAsyncJob(job),
      formatDuration,
      readLiveStatus: (workerDir) => readAsyncStatus(workerDir),
      readJobOutput: (id) =>
        listSyncAgentRunsWithFinished().find((r) => r.id === id)?.outputTail
        ?? asyncState.jobs.get(id)?.output
        ?? recentFinishedJobs.get(id)?.output,
    });
  }

  // /async command
  pi.registerCommand("async", {
    description: "Fullscreen overlay: list async agents, live output, revive (r), activity log (1/2), kill (x/X)",
    handler: async (_args, ctx) => handleAsyncStatus(ctx),
  });

  pi.registerTool({
    name: "async_status",
    label: "Async Status",
    exposure: "codemode",
    namespace: TOOL_NAMESPACES.runtime,
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    description:
      "List running and recent async/sync subagent jobs (ID, name, agent, status, elapsed time, current tool), or pass id to inspect a specific job's metadata and recent output tail (equivalent to /async).",
    prepareArguments: tolerantArgs({ values: { max_chars: clampTo(200, 20000) } }),
    parameters: Type.Object({
      id: Type.Optional(Type.String({
        description: "Optional job ID (exact or unique prefix) to inspect a single job's details and output tail.",
      })),
      max_chars: Type.Optional(Type.Integer({
        minimum: 200,
        maximum: 20000,
        description: "Max characters of output tail to return when id is provided (default: 4000).",
      })),
    }),
    async execute(_callId, params): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
      const jobs = listAllJobs();
      const needle = typeof params.id === "string" ? params.id.trim() : "";

      if (needle) {
        const exact = jobs.find((j) => j.id === needle);
        const matches = exact ? [exact] : jobs.filter((j) => j.id.startsWith(needle));
        if (matches.length === 0) {
          log.debug("async_status_tool_not_found", { id: needle });
          return {
            content: [{ type: "text" as const, text: `No async or sync job found matching id "${needle}".` }],
            details: { found: false, id: needle },
          };
        }
        if (matches.length > 1) {
          log.debug("async_status_tool_ambiguous", { id: needle, count: matches.length });
          return {
            content: [{
              type: "text" as const,
              text: `Ambiguous job id prefix "${needle}" matches ${matches.length} jobs: ${matches.map((m) => m.id).join(", ")}.`,
            }],
            details: { found: false, ambiguous: true, ids: matches.map((m) => m.id) },
          };
        }
        const job = matches[0];
        const budget = Math.max(200, Math.min(20000, params.max_chars ?? 4000));
        let tail = job.workerDir
          ? readPartialWorkerOutput({ id: job.id, workerDir: job.workerDir }, budget, { includeLiveProgress: true })
          : "";
        if (!tail) {
          const memOutput = (
            asyncState.jobs.get(job.id)?.output
            ?? listSyncAgentRunsWithFinished().find((r) => r.id === job.id)?.outputTail
            ?? ""
          ).trim();
          if (memOutput) {
            tail = memOutput.length > budget
              ? `${TRUNCATION_MARKER}${memOutput.slice(-budget)}`
              : memOutput;
          }
        }
        const headerLines = [
          `ID: ${job.id}`,
          `Mode: ${job.mode ?? "async"}`,
          `Name: ${job.name || job.agent}${job.name && job.name !== job.agent ? ` (agent: ${job.agent})` : ""}`,
          `Status: ${job.status}`,
          `Elapsed: ${formatJobElapsed(job)}`,
        ];
        if (job.model) headerLines.push(`Model: ${job.model}`);
        if (job.currentTool) headerLines.push(`Current tool: ${job.currentTool}`);
        headerLines.push(`Task: ${job.task}`);
        headerLines.push("", "--- Output tail ---", tail || "(no output yet)");
        log.debug("async_status_tool_detail", { id: job.id, status: job.status, outputChars: tail.length });
        return {
          content: [{ type: "text" as const, text: headerLines.join("\n") }],
          details: { found: true, job, outputChars: tail.length },
        };
      }

      if (jobs.length === 0) {
        log.debug("async_status_tool_list", { total: 0, active: 0 });
        return {
          content: [{ type: "text" as const, text: "No async or sync subagent jobs recorded in this session." }],
          details: { active: 0, total: 0, jobs: [] },
        };
      }

      const active = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
      const lines = [`Subagent jobs: ${active} active, ${jobs.length} total`];
      for (const j of jobs) {
        const label = j.name && j.name !== j.agent ? `${j.name} (${j.agent})` : j.agent;
        const elapsed = formatJobElapsed(j);
        const toolPart = j.currentTool ? ` | tool: ${j.currentTool}` : "";
        const taskClean = j.task.replace(/\s+/g, " ").trim();
        const taskPreview = taskClean.length > 80 ? `${taskClean.slice(0, 80)}…` : taskClean;
        lines.push(`- ${j.id} [${j.mode ?? "async"}] ${label} | ${j.status} | ${elapsed}${toolPart} | ${taskPreview}`);
      }
      log.debug("async_status_tool_list", { total: jobs.length, active });
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { active, total: jobs.length, jobs },
      };
    },
  });

  /** Sync runs live in this process, so a kill is just the spawn's abort handle. Null when
   *  no running sync run has this id — the caller then falls through to the async jobs.
   *  Id only: the overlay passes row ids, and a name match would stop a different run of
   *  the same agent. */
  function killSyncAgent(id: string): { killed: string[]; errors: string[] } | null {
    const match = listSyncAgentRuns().find((r) => r.id === id && r.status === "running");
    if (!match) return null;
    log.info("sync_kill_requested", { id, agent: match.agent });
    return abortSyncAgentRun(match.id)
      ? { killed: [match.agent], errors: [] }
      : { killed: [], errors: [`Could not stop sync agent ${match.agent}.`] };
  }

  // Kill an async agent by name, id prefix, or "all"
  function killAsyncAgent(target: string, origin: AsyncKillOrigin = "user"): { killed: string[]; errors: string[] } {
    // Runtime guard: callers outside the type system still get a safe, non-false label.
    // Object.hasOwn, not a plain lookup — inherited keys such as `toString` would otherwise
    // pass the truthiness check and make the label a function instead of a string.
    const killOrigin: AsyncKillOrigin = Object.hasOwn(KILL_ORIGIN_LABELS, origin) ? origin : "user";
    const killLabel = KILL_ORIGIN_LABELS[killOrigin];
    log.info("async_kill_requested", { target, origin: killOrigin, label: killLabel });
    const killed: string[] = [];
    const errors: string[] = [];
    const running = Array.from(asyncState.jobs.values()).filter(
      (j) => j.status === "running" || j.status === "queued",
    );

    // An agent that the user moved to the background is an async agent too.
    const moved = listSyncAgentRuns().filter((run) => run.moved && run.status === "running");

    if (running.length + moved.length === 0) {
      errors.push("No running async agents.");
      return { killed, errors };
    }

    const targets = target.toLowerCase() === "all"
      ? running
      : running.filter(j =>
          (j.name && j.name.toLowerCase() === target.toLowerCase()) ||
          j.id.startsWith(target) ||
          j.agent.toLowerCase() === target.toLowerCase()
        );
    // Only by the whole id: `sync-x-1` is also the start of `sync-x-10`.
    const movedTargets = moved.filter((run) =>
      target.toLowerCase() === "all" || run.id === target || run.agent.toLowerCase() === target.toLowerCase());
    for (const run of movedTargets) {
      if (abortSyncAgentRun(run.id)) killed.push(run.agent);
      else errors.push(`Could not stop ${run.agent}.`);
    }

    if (targets.length + movedTargets.length === 0) {
      errors.push(`No matching async agent for: ${target}`);
      return { killed, errors };
    }

    // The failed-pid set is per-target: declared outside the loop, a pid that survived one
    // target's failed signal was re-checked for every later target, and a later agent that
    // had been signalled successfully would skip its state and result updates and stay
    // marked running.
    for (const job of targets) {
      const status = readAsyncStatus(job.workerDir);
      const pidsToSignal: number[] = [];
      if (status?.pid) {
        // The command runs in its own process group; this also reaches it when `pstree` is missing.
        if (job.agent === COMMAND_JOB_AGENT && status.childPid) pidsToSignal.push(-status.childPid);
        try {
          const tree = execFileSync("pstree", ["-p", String(status.pid)], { encoding: "utf-8", timeout: 3000 });
          const matches = tree.match(/\((\d+)\)/g);
          pidsToSignal.push(...(matches ? [...new Set(matches.map((m: string) => parseInt(m.slice(1, -1), 10)))] : [status.pid]));
        } catch {
          pidsToSignal.push(status.pid);
          if (status.childPid) pidsToSignal.push(status.childPid);
        }
      }
      const stillAlive = signalAndReportSurvivors(
        [...new Set(pidsToSignal)],
        (pid) => { process.kill(pid, "SIGKILL"); },
        isProcessAlive,
      );
      const label = job.name || job.agent;
      // A swallowed signal failure used to be reported as a successful kill: the job was
      // marked failed and counted as killed while its process kept running. Only claim a
      // kill when nothing we signalled is still alive.
      if (stillAlive.length > 0) {
        errors.push(`Could not stop ${label} (pid ${stillAlive.join(", ")} still running).`);
        log.error("async_kill_signal_failed", { label, pids: stillAlive, target });
        continue;
      }
      killed.push(label);
      revokeJobConfirmBridge(job);
      job.status = "failed";
      job.updatedAt = Date.now();
      job.durationMs = Date.now() - job.startedAt;
      // Re-read status.json ONCE after signaling so any updates written during pstree/SIGKILL
      // are preserved, and leave a corrupt status.json untouched instead of overwriting it.
      const statusPath = path.join(job.workerDir, "status.json");
      let postKillStatus: Record<string, unknown> | null = null;
      let statusFileCorrupt = false;
      if (fs.existsSync(statusPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            postKillStatus = parsed as Record<string, unknown>;
          } else {
            statusFileCorrupt = true;
          }
        } catch (e: any) {
          statusFileCorrupt = true;
          log.warn(`kill: corrupt status.json left untouched for ${job.id}: ${e?.message}`);
        }
      }
      const persistedPriorOutput = typeof postKillStatus?.output === "string" ? postKillStatus.output : "";
      const inMemoryOutput = typeof job.output === "string" ? job.output : "";
      const partialFromLog = inMemoryOutput || persistedPriorOutput ? "" : readPartialWorkerOutput(
        job,
        // Budget the label, the newline joining them, and the truncation marker itself —
        // otherwise the composed string still overruns MAX_OUTPUT_CHARS and
        // formatAsyncResultOutput head-trims it, which drops the newest lines.
        Math.max(0, MAX_OUTPUT_CHARS - killLabel.length - TRUNCATION_MARKER.length - 1),
      );
      if (partialFromLog) {
        log.debug("kill: recovered partial output from output.log", { jobId: job.id, chars: partialFromLog.length });
      }
      const priorOutput = inMemoryOutput || persistedPriorOutput || partialFromLog;
      const composedOutput = priorOutput ? `${killLabel}\n${priorOutput}` : killLabel;
      job.output = composedOutput;
      job.killOrigin = killOrigin;
      // A kill must never advance an async chain, not even when delivery is retried: the
      // delivered flag stays false after a failed send, so clear the continuation itself.
      job.onComplete = undefined;

      // Persist killed state to disk — prevents stale re-delivery on reload (skip if corrupt)
      if (!statusFileCorrupt) {
        try {
          const existing: Record<string, unknown> = postKillStatus ? { ...postKillStatus } : {};
          existing.state = "failed";
          existing.exitCode = -9;
          existing.endedAt = Date.now();
          existing.killOrigin = killOrigin;
          // Same composed text as job.output, so the overlay and pidash read exactly what
          // the AI receives instead of losing the partial output.
          existing.output = composedOutput;
          fs.writeFileSync(statusPath, JSON.stringify(existing), { mode: 0o600 });
        } catch (e: any) { log.error(`kill: status.json update failed for ${job.id}: ${e?.message}`); }
      }
      // Delete result file if it exists — prevent re-ingestion on reload
      try { fs.unlinkSync(path.join(ASYNC_RESULTS_DIR, `${job.id}.json`)); } catch {}
      // Record killed reviewer as having 0 findings — prevents permanent commit block
      if (recordReviewerResultSafe(job, 0)) job.sideEffectsApplied = true;
      // Deliver this job's own result — grouped or not, a finished agent never waits for
      // its siblings. No completion hook: a kill must not advance an async chain.
      void deliverJobResult(job, { fireHook: false });
      // Delay cleanup — only for delivered jobs
      if (job.delivered) {
        setTimeout(() => { archiveFinishedJob(job); asyncState.jobs.delete(job.id); updateAsyncWidget(); }, 5000);
      }
    }

    updateAsyncWidget();
    return { killed, errors };
  }

  // Handle async-kill from pidash browser UI. The browser has no kill button for an agent that the
  // turn waits for, so this never stops one.
  pi.events.on("pidash:async-kill", (target: unknown) => {
    if (typeof target === "string") killAsyncAgent(target, "user");
  });

  // Replay live async + sync subagent snapshot whenever pidash reconnects so running sync
  // children remain visible on /api/agents and /api/status without waiting for a new event.
  pi.events.on("pidash:request-async-status", () => {
    workerJobs.reset();
    updateAsyncWidget();
    movedAgents.resend();
  });

  // ── pi-subagents RPC compatibility bridge ──────────────────────────────
  // Implements the subagents:rpc:* protocol so pitasks' TaskExecute
  // can spawn our agents. Protocol version 2 matches @tintinweb/pi-subagents.

  const RPC_PROTOCOL_VERSION = 2;

  /** Handle an RPC request: parse params, run fn, reply on scoped channel. */
  function handleRpc<P extends { requestId: string }>(
    channel: string,
    fn: (params: P) => unknown | Promise<unknown>,
  ): () => void {
    return pi.events.on(channel, async (raw: unknown) => {
      const params = raw as P;
      try {
        const data = await fn(params);
        const reply: { success: true; data?: unknown } = { success: true };
        if (data !== undefined) reply.data = data;
        safeEmit(`${channel}:reply:${params.requestId}`, reply);
      } catch (err: any) {
        safeEmit(`${channel}:reply:${params.requestId}`, {
          success: false, error: err?.message ?? String(err),
        });
      }
    });
  }

  // Ping — returns protocol version
  handleRpc("subagents:rpc:ping", () => {
    return { version: RPC_PROTOCOL_VERSION };
  });

  // Spawn — create an async agent from pitasks' TaskExecute
  handleRpc<{ requestId: string; type: string; prompt: string; options?: any }>(
    "subagents:rpc:spawn", async ({ type, prompt, options }) => {
      const ctx = getLiveAsyncCtx();
      if (!ctx) throw new Error("No active session");
      if (!type || typeof type !== "string") throw new Error("Missing or invalid 'type' parameter");
      if (!prompt || typeof prompt !== "string") throw new Error("Missing or invalid 'prompt' parameter");

      const cwd = options?.cwd || ctx.cwd;
      log.debug("rpc_spawn_requested", { type, customCwd: Boolean(options?.cwd) });
      const discover = runtime.discoverAgents ?? (await import("./agents.js")).discoverAgents;
      const discovery = discover(cwd, "both");
      const agents = discovery.agents.filter((agent) => !agent.internal);

      const agentName = agents.find(a => a.name.toLowerCase() === type.toLowerCase())?.name ?? type;

      const result = spawnAsyncAgent(agentName, prompt, cwd, agents, {
        name: options?.description || agentName,
        taskId: "-1",  // pitasks manages its own task linkage via agentTaskMap
        fireAndForget: false,
      });

      if (result.error) throw new Error(result.error);
      return { id: result.id };
    },
  );

  // Stop — kill a running async agent
  handleRpc<{ requestId: string; agentId: string }>(
    "subagents:rpc:stop", ({ agentId }) => {
      const { killed, errors } = killAsyncAgent(agentId, "task-system");
      if (killed.length === 0) throw new Error(errors[0] || "Agent not found");
    },
  );

  // Emit subagents:ready so pitasks can discover us
  pi.on("session_start", () => {
    safeEmit("subagents:ready", {});
  });

  return {
    spawnAsyncAgent,
    killAsyncAgent,
    reviveAsyncJob,
    getAsyncJobs: () => Array.from(asyncState.jobs.values()).filter(j => j.status === "running" || j.status === "queued"),
    getPendingAsyncJobs: () => Array.from(asyncState.jobs.values()).filter(
      j => !j.fireAndForget && (j.status === "running" || j.status === "queued" || !j.delivered),
    ),
  };
}
