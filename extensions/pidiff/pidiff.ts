/**
 * pidiff — diff viewer extension (thin UI daemon manager + `pi-ws-server` peer `diff.*` RPCs).
 *
 * Registers `diff.{status,changes,file,worktrees,commits,review}` RPC handlers on the
 * session's shared `pi-ws-server` `/ws/peer` connection (via `ws-hub`) so diffs execute
 * in the peer's own workspace without host disk access or a duplicate `/ws/pi` socket.
 *
 * Also manages the per-project `pidiff-server` browser UI daemon (`.pi/run/pidiff.{port,pid,spawning}`),
 * TUI `8-diff` status bar link + QR tooltip, and `/pidiff [start|stop|restart|status]` command.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import {
  checkHealth,
  ensureUiBuilt,
  getGitBranch,
  registerDaemonCommand,
  spawnDaemon,
  subscribeDaemonSettingsChanged,
  waitForDaemon,
  type DaemonAction,
  type DaemonActionResult,
} from "../shared/daemon-manager.js";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  parseBindAddress,
  resolveLocalProbeHost,
  resolveReachableUrl,
} from "../shared/lan-host.js";
import { createLogger } from "../shared/logger.js";
import { markHumanRelayedPrompt, resolveBridgeSessionKey } from "../shared/session-bridge.js";
import { hasInteractiveTui, isHeadlessChildSession, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { shouldSkipOneshotRegister } from "../shared/oneshot.js";
import { clearSettingsCache, getSetting, isRemoteHubMode } from "../orchestrator/project-settings.js";
import { buildDaemonQrTooltip, clearSlotTooltip, setSlotTooltip } from "../orchestrator/status-bar.js";
import { getProjectLegacyRunDir, getProjectRunDir, resolveRepoRoot } from "../orchestrator/utils.js";
import { createPeerDiffRpcHandlers } from "./diff-ops.js";
import {
  acquireSpawnLocks,
  evaluateSpawnLock,
  findLiveLockfile,
  readLockfile,
  releaseSpawnLocks,
  resolveSpawnPort,
  stopPidiffDaemon,
  writeLockfile,
} from "./lockfile.js";

/** Re-exports for callers/tests that import directly from pidiff. */
export { evaluateSpawnLock, findRunningPidiffPort } from "./lockfile.js";

const ICON_DIFF = "";
const DIFF_NOTIFY_DEBOUNCE_MS = 500;
const MUTATING_DIFF_TOOLS = new Set(["write", "edit", "bash"]);

const log = createLogger("pidiff");
const debugLog = (msg: string) => log.debug(msg);

function isGitRepo(cwd: string): boolean {
  try { execFileSync("git", ["rev-parse", "--git-dir"], { cwd, stdio: "ignore" }); return true; } catch { return false; }
}

/** Resolve host for PiDiff daemon HTTP health checks (#1512). */
export function resolvePidiffHost(env: Record<string, string | undefined> = process.env): string {
  const configured = (env.PI_PIDIFF_HOST || "").trim();
  return configured || "127.0.0.1";
}

/** Resolve optional explicit PiDiff port override. */
export function resolvePidiffPortOverride(env: Record<string, string | undefined> = process.env): number | null {
  const raw = Number.parseInt((env.PI_PIDIFF_PORT || "").trim(), 10);
  return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : null;
}

/**
 * Format a pidiff `publish-review` payload into a compact follow-up message.
 *
 * Hoists `branch` and `worktreePath` once to the top-level object whenever all
 * comments share the same value, omits redundant `source`/`type` metadata
 * already stated by the heading, and serializes compactly (no pretty-printing)
 * to save LLM input tokens.
 */
export function formatReviewMessage(parsed: { comments: any[]; summary?: string }): string {
  const comments = parsed.comments;
  const firstBranch = comments[0]?.branch;
  const sharedBranch = firstBranch && comments.every((c: any) => c.branch === firstBranch) ? firstBranch : undefined;
  const firstWorktree = comments[0]?.worktreePath;
  const sharedWorktreePath = firstWorktree && comments.every((c: any) => c.worktreePath === firstWorktree) ? firstWorktree : undefined;

  const review: Record<string, unknown> = {
    ...(sharedBranch ? { branch: sharedBranch } : {}),
    ...(sharedWorktreePath ? { worktreePath: sharedWorktreePath } : {}),
    comments: comments.map((c: any) => ({
      file: c.file,
      line: c.line,
      side: c.side,
      body: c.body,
      ...(!sharedBranch && c.branch ? { branch: c.branch } : {}),
      ...(!sharedWorktreePath && c.worktreePath ? { worktreePath: c.worktreePath } : {}),
      ...(c.replies?.length ? { replies: c.replies } : {}),
      ...(c.resolved ? { resolved: true } : {}),
    })),
    ...(parsed.summary ? { summary: parsed.summary } : {}),
  };
  return `## pidiff: Code Review Comments\n\n\`\`\`json\n${JSON.stringify(review)}\n\`\`\`\n\nPlease address these review comments.`;
}

/**
 * True when `ctx` is eligible to participate in PiDiff:
 * - Interactive TUI sessions (`ctx.mode === "tui"`)
 * - Supervised headless COMS RPC peers (`ctx.mode === "rpc"` with `PI_COMS_SUPERVISED_PEER === "1"`)
 */
export function isSupervisedRpcPeerCtx(
  ctx: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.PI_SUBAGENT_CHILD === "1") return false;
  if (!isLiveExtensionCtx(ctx)) return false;
  return (ctx as { mode?: unknown }).mode === "rpc" && env.PI_COMS_SUPERVISED_PEER === "1";
}

export function isPidiffConnectableCtx(
  ctx: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.PI_SUBAGENT_CHILD === "1") return false;
  if (!isLiveExtensionCtx(ctx)) return false;
  const mode = (ctx as { mode?: unknown }).mode;
  if (mode === "tui") return true;
  return mode === "rpc" && env.PI_COMS_SUPERVISED_PEER === "1";
}

export interface PidiffRegisterOptions {
  reconnectPollIntervalMs?: number;
  /** Test injection seams for spawn/readiness isolation & live settings restart tests. */
  resolveSpawnPortFn?: (preferred: number | null | undefined, bind?: string) => Promise<number>;
  spawnServerFn?: (port: number, cwd: string, bind?: string) => void;
  stopDaemonFn?: () => void;
  probeHealthFn?: (port: number) => Promise<boolean>;
  waitReadyFn?: (port: number, maxWaitSeconds: number, onLog: (msg: string) => void) => Promise<boolean>;
  /** Kept optional for backwards-compatible test call sites; pidiff no longer opens `/ws/pi`. */
  createWebSocketFn?: (url: string) => any;
  settingsDebounceMs?: number;
  restartWaitMs?: number;
}

export function registerPidiff(pi: ExtensionAPI, opts: PidiffRegisterOptions = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  if (shouldSkipOneshotRegister(log)) return;

  const registrationEnv: NodeJS.ProcessEnv = {
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
    PI_PIDIFF_HOST: process.env.PI_PIDIFF_HOST,
    PI_PIDIFF_PORT: process.env.PI_PIDIFF_PORT,
    PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
    PI_PEER_CNAME: process.env.PI_PEER_CNAME,
    PI_PEER_PROJECT: process.env.PI_PEER_PROJECT,
  };
  const canConnectCtx = (ctx: unknown): boolean => isPidiffConnectableCtx(ctx, registrationEnv);

  const projectCwd = process.cwd();
  const hasExplicitHostEnv = Boolean((registrationEnv.PI_PIDIFF_HOST || "").trim());
  const getPidiffCwd = (ctx?: any): string => (typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : projectCwd);
  const isPidiffEnabled = (ctx?: any): boolean => Boolean(getSetting(getPidiffCwd(ctx), "pidiff_enable"));
  const getPidiffBind = (ctx?: any): string => {
    const envBind = parseBindAddress(process.env.PI_WS_BIND);
    if (envBind) return envBind;
    const cwd = getPidiffCwd(ctx);
    return parseBindAddress(getSetting(cwd, "pi_ws_bind")) ?? DEFAULT_BIND_ADDRESS;
  };
  const getPidiffHost = (ctx?: any): string => {
    if (hasExplicitHostEnv) return resolvePidiffHost(registrationEnv);
    return resolveLocalProbeHost(getPidiffBind(ctx));
  };
  const getPidiffDisplayUrl = (port: number, ctx?: any): string => {
    if (hasExplicitHostEnv) {
      const explicit = resolvePidiffHost(registrationEnv);
      return parseBindAddress(explicit)
        ? resolveReachableUrl({ bind: explicit, port }).url
        : `http://${formatHostForUrl(explicit)}:${port}`;
    }
    return resolveReachableUrl({ bind: getPidiffBind(ctx), port }).url;
  };

  let lastCtx: any = null;
  let shuttingDown = false;
  let userStopped = false;
  let lockDir = "";
  let legacyLockDir = "";
  let attachLockDirs: string[] = [];
  let isSupervisedPeerSession = false;
  let currentRepoKey = "";
  let activePort = 0;
  let activePortRepoKey = "";
  let connectGen = 0;
  let inFlightConnect: Promise<number | null> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let diffNotifyTimer: ReturnType<typeof setTimeout> | null = null;

  const pidiffPortOverride = resolvePidiffPortOverride(registrationEnv);
  const probePidiffHealth = opts.probeHealthFn ?? ((port: number) => checkHealth(port, getPidiffHost(lastCtx)));
  const resolvePortForSpawn = opts.resolveSpawnPortFn ?? resolveSpawnPort;
  const waitReadyFn =
    opts.waitReadyFn ??
    ((port: number, maxWaitSeconds: number, onLog: (msg: string) => void) =>
      waitForDaemon(port, maxWaitSeconds, onLog, probePidiffHealth));
  const pollIntervalMs = opts.reconnectPollIntervalMs ?? 15_000;
  const restartWaitMs = opts.restartWaitMs ?? 500;
  let unsubSettingsWatch: (() => void) | null = null;

  function getScopedActivePort(): number {
    return activePort && activePortRepoKey === currentRepoKey ? activePort : 0;
  }

  function readFirstAttachLockPort(): number | null {
    for (const dir of attachLockDirs) {
      if (!dir) continue;
      const lock = readLockfile(dir);
      if (lock?.port) return lock.port;
    }
    return null;
  }

  function resolveRepoKeyForCtx(ctx: any): string {
    const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : "";
    if (!cwd) return currentRepoKey;
    if (isSupervisedRpcPeerCtx(ctx, registrationEnv)) {
      return path.resolve(resolveRepoRoot(cwd));
    }
    return path.resolve(cwd);
  }

  function clearStatus(ctx?: any): void {
    clearSlotTooltip("pidiff");
    try {
      const target = ctx ?? lastCtx;
      if (target?.hasUI) target.ui.setStatus("8-diff", undefined);
    } catch {}
  }

  function setStatus(ctx: any): void {
    try {
      if (ctx?.hasUI && activePort) {
        const portSnapshot = activePort;
        const link = hyperlink("pi-diff", getPidiffDisplayUrl(portSnapshot, ctx));
        const label = ICON_DIFF ? `${ICON_DIFF} ${link}` : link;
        ctx.ui.setStatus("8-diff", ctx.ui.theme.fg("accent", label));
        setSlotTooltip("pidiff", (theme, termRows, termCols) => {
          const bind = getPidiffBind(ctx);
          return buildDaemonQrTooltip({
            service: "pi-diff",
            settingKey: "pidiff_bind",
            port: portSnapshot,
            bind,
            termRows,
            termCols,
            theme,
          });
        });
      }
    } catch {
      // ctx may be stale if session was replaced
    }
    if (activePort) pi.events?.emit("diff-viewer:port", activePort);
  }

  function doSpawn(port: number, cwd: string, bind?: string): void {
    if (isRemoteHubMode(cwd)) {
      log.info("pidiff_spawn_skipped_remote_hub_mode", { port, cwd });
      return;
    }
    ensureUiBuilt(import.meta.url, "pidiff-ui", debugLog);
    const effectiveBind = bind ?? getPidiffBind({ cwd });
    spawnDaemon({
      serverScript: "pidiff-server.ts",
      logFile: path.join(process.env.HOME || "/tmp", ".pi", "pidiff-server.log"),
      env: { PI_PIDIFF_PORT: String(port), PI_PIDIFF_CWD: cwd, PI_WS_BIND: effectiveBind },
      log: debugLog,
    });
  }

  const spawnPidiffServer = opts.spawnServerFn ?? doSpawn;

  function shouldAutoSpawn(ctx: any): boolean {
    if (isRemoteHubMode(getPidiffCwd(ctx))) return false;
    if (!isPidiffEnabled(ctx)) return false;
    if (ctx?.mode !== "tui") return false;
    if (!hasExplicitHostEnv) return true;
    const normalized = getPidiffHost(ctx).trim().toLowerCase();
    return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
  }

  async function findRunningPort(): Promise<number | null> {
    const preferred = getScopedActivePort() || pidiffPortOverride || readFirstAttachLockPort() || 0;
    if (preferred && await probePidiffHealth(preferred)) return preferred;
    const skipPorts = preferred ? new Set([preferred]) : undefined;
    return findLiveLockfile(attachLockDirs, skipPorts, probePidiffHealth);
  }

  function stopPoll(): void {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPoll(): void {
    if (pollTimer || shuttingDown || pollIntervalMs <= 0) return;
    pollTimer = setInterval(() => {
      if (
        shuttingDown ||
        !lastCtx ||
        isRemoteHubMode(getPidiffCwd(lastCtx)) ||
        !isPidiffEnabled(lastCtx) ||
        !canConnectCtx(lastCtx)
      ) {
        return;
      }
      if (getScopedActivePort()) return;
      void ensureDaemonPort(lastCtx, !userStopped);
    }, pollIntervalMs);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
  }

  async function spawnWithLock(
    ctx: any,
    mode: "start" | "restart",
    preferredPort?: number | null,
    expectedGen?: number,
  ): Promise<number | null> {
    const myRepoKey = currentRepoKey;
    const myLockDir = lockDir;
    const myLegacyLockDir = legacyLockDir;
    const isStale = () => shuttingDown || currentRepoKey !== myRepoKey || (expectedGen !== undefined && connectGen !== expectedGen);
    if (!myLockDir) return null;

    const { held, contended } = acquireSpawnLocks([myLegacyLockDir, myLockDir]);
    if (contended !== null) {
      const lockDecision = evaluateSpawnLock(contended, getSetting(ctx.cwd, "pidiff_stale_lock_timeout_ms"));
      if (lockDecision.action === "recover" || lockDecision.action === "recover_pid_reuse") {
        log.info("stale_spawn_lock", lockDecision.reason);
        try { fs.unlinkSync(contended); } catch {}
        await new Promise((r) => setTimeout(r, 100));
        if (isStale()) return null;
        return spawnWithLock(ctx, mode, preferredPort, expectedGen);
      }

      log.debug("another session is spawning pidiff, waiting for lockfile...");
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (isStale() || !isLiveExtensionCtx(ctx)) return null;
        const lock = readLockfile(myLockDir, myLegacyLockDir);
        if (lock && await probePidiffHealth(lock.port)) {
          return lock.port;
        }
      }
      return null;
    }

    try {
      // Re-check inside the spawn lock so concurrent sessions/reloads never double-spawn.
      if (mode === "start") {
        const alreadyRunning = await findRunningPort();
        if (alreadyRunning) {
          log.debug("pidiff_already_running_under_spawn_lock", { port: alreadyRunning });
          return alreadyRunning;
        }
        if (isStale()) return null;
      }
      const preferred = mode === "restart"
        ? (preferredPort || null)
        : (getScopedActivePort() || readLockfile(myLockDir, myLegacyLockDir)?.port || null);
      const effectiveBind = getPidiffBind(ctx);
      const port = await resolvePortForSpawn(preferred, effectiveBind);
      if (isStale()) {
        log.info("pidiff_spawn_superseded_on_repo_change", { from: myRepoKey, to: currentRepoKey });
        return null;
      }
      spawnPidiffServer(port, ctx.cwd, effectiveBind);
      writeLockfile(myLockDir, port, null, debugLog);
      const timeoutS = getSetting(ctx.cwd || projectCwd, "pidiff_daemon_startup_timeout_s");
      const ready = await waitReadyFn(port, timeoutS, debugLog);
      if (!ready || isStale()) return null;
      return port;
    } finally {
      releaseSpawnLocks(held);
    }
  }

  async function ensureDaemonPort(ctx: any, allowSpawn: boolean): Promise<number | null> {
    if (shuttingDown || !ctx) return null;
    if (isRemoteHubMode(getPidiffCwd(ctx))) return null;
    if (attachLockDirs.length === 0 && !pidiffPortOverride) return null;
    if (inFlightConnect) return inFlightConnect;

    const myRepoKey = resolveRepoKeyForCtx(ctx);
    const myGen = connectGen;
    const run = (async (): Promise<number | null> => {
      try {
        const running = await findRunningPort();
        if (connectGen !== myGen || currentRepoKey !== myRepoKey) return null;
        if (running) {
          activePort = running;
          activePortRepoKey = currentRepoKey;
          stopPoll();
          setStatus(ctx);
          return running;
        }
        if (!allowSpawn || !shouldAutoSpawn(ctx)) {
          startPoll();
          return null;
        }
        const spawned = await spawnWithLock(ctx, "start", null, myGen);
        if (spawned && connectGen === myGen && currentRepoKey === myRepoKey) {
          activePort = spawned;
          activePortRepoKey = currentRepoKey;
          stopPoll();
          setStatus(ctx);
          return spawned;
        }
        if (!shuttingDown && connectGen === myGen) startPoll();
        return null;
      } catch (err: any) {
        log.warn("pidiff_ensure_daemon_port_failed", { error: err?.message ?? String(err) });
        if (!shuttingDown && connectGen === myGen) startPoll();
        return null;
      }
    })();

    const tracked = run.finally(() => {
      if (inFlightConnect === tracked) inFlightConnect = null;
    });
    inFlightConnect = tracked;
    return tracked;
  }

  function stopDaemonProcess(): void {
    clearStatus();
    if (opts.stopDaemonFn) {
      opts.stopDaemonFn();
    } else if (lockDir) {
      stopPidiffDaemon(lockDir, legacyLockDir, debugLog);
    }
    activePort = 0;
    activePortRepoKey = "";
  }

  const executeAction = async (
    action: DaemonAction,
    ctx: any,
    optsAction?: { notifyProgress?: boolean },
  ): Promise<DaemonActionResult> => {
    const effectiveCtx = ctx ?? lastCtx;
    if (isLiveExtensionCtx(effectiveCtx)) lastCtx = effectiveCtx;
    const notify = (text: string, level: "info" | "warning" | "error" = "info") => {
      if (optsAction?.notifyProgress !== false && effectiveCtx?.hasUI) {
        effectiveCtx.ui.notify(text, level);
      }
    };

    const supervised =
      isSupervisedRpcPeerCtx(effectiveCtx, registrationEnv) ||
      (!isLiveExtensionCtx(effectiveCtx) && isSupervisedPeerSession);
    if (supervised && (action === "start" || action === "stop" || action === "restart")) {
      log.warn("supervised_rpc_daemon_mutation_blocked", { action, cwd: effectiveCtx?.cwd });
      return {
        ok: false,
        abortedByGuard: true,
        running: Boolean(getScopedActivePort()),
        connected: Boolean(getScopedActivePort()),
        port: getScopedActivePort() || null,
        text: "Supervised COMS peers cannot start, stop, or restart pidiff.",
      };
    }

    if (isRemoteHubMode(getPidiffCwd(effectiveCtx))) {
      if (action === "stop") {
        userStopped = true;
        connectGen++;
        inFlightConnect = null;
        stopPoll();
        stopDaemonProcess();
        const text = "pidiff stopped (remote_hub_mode).";
        notify(text, "info");
        return { ok: true, running: false, connected: false, port: null, disabled: true, text };
      }
      if (action === "restart") {
        connectGen++;
        inFlightConnect = null;
        stopPoll();
        stopDaemonProcess();
        log.info("pidiff_action_skipped_remote_hub_mode", { action });
        const text =
          'pidiff: stopped any lingering local daemon; "restart" is disabled in remote_hub_mode (connected to remote pi-ws-server hub).';
        notify(text, "info");
        return { ok: false, running: false, connected: false, port: null, disabled: true, text };
      }
      log.info("pidiff_action_skipped_remote_hub_mode", { action });
      if (action === "status") {
        const text =
          "pidiff: disabled (remote_hub_mode — connected to remote pi-ws-server hub; local daemons are not spawned).";
        return { ok: true, running: false, connected: false, port: null, disabled: true, text };
      }
      const text = `pidiff: "${action}" skipped in remote_hub_mode (connected to remote pi-ws-server hub; local daemons are disabled).`;
      notify(text, "info");
      return { ok: false, running: false, connected: false, port: null, disabled: true, text };
    }

    if (action === "status") {
      const running = await findRunningPort();
      if (!running) {
        return { ok: true, running: false, connected: false, port: null, text: "pidiff is stopped." };
      }
      activePort = running;
      activePortRepoKey = currentRepoKey;
      const url = getPidiffDisplayUrl(running, effectiveCtx);
      return {
        ok: true,
        running: true,
        connected: true,
        port: running,
        text: `pidiff is running at ${url}.`,
      };
    }

    if (action === "stop") {
      userStopped = true;
      connectGen++;
      inFlightConnect = null;
      stopPoll();
      stopDaemonProcess();
      const text = "pidiff stopped.";
      notify(text, "info");
      return { ok: true, running: false, connected: false, port: null, text };
    }

    if (action === "restart") {
      userStopped = false;
      const preferredPort = lockDir ? (getScopedActivePort() || readLockfile(lockDir, legacyLockDir)?.port || null) : null;
      connectGen++;
      const restartGen = connectGen;
      inFlightConnect = null;
      stopPoll();
      stopDaemonProcess();
      if (restartWaitMs > 0) await new Promise((r) => setTimeout(r, restartWaitMs));
      const port = await spawnWithLock(effectiveCtx, "restart", preferredPort, restartGen);
      if (!port) {
        const text = "Failed to restart pidiff.";
        notify(text, "error");
        return { ok: false, running: false, connected: false, port: null, text };
      }
      activePort = port;
      activePortRepoKey = currentRepoKey;
      setStatus(effectiveCtx);
      const url = getPidiffDisplayUrl(port, effectiveCtx);
      const text = `pidiff restarted at ${url}.`;
      notify(text, "info");
      return { ok: true, running: true, connected: true, port, text };
    }

    // action === "start"
    userStopped = false;
    const port = await ensureDaemonPort(effectiveCtx, true);
    if (!port) {
      const text = "Failed to start pidiff.";
      notify(text, "error");
      return { ok: false, running: false, connected: false, port: null, text };
    }
    const url = getPidiffDisplayUrl(port, effectiveCtx);
    const text = `pidiff running at ${url}.`;
    notify(text, "info");
    return { ok: true, running: true, connected: true, port, text };
  };

  const handleCommand = async (args: string, ctx: any): Promise<void> => {
    const raw = (args || "").trim().toLowerCase();
    const action: DaemonAction =
      raw === "start" || raw === "stop" || raw === "restart" || raw === "status" ? raw : "status";
    const res = await executeAction(action, ctx, { notifyProgress: false });
    if (ctx?.hasUI) {
      ctx.ui.notify(res.text, res.ok ? "info" : "error");
    }
  };

  registerDaemonCommand(pi, "pidiff", true, "pidiff_enable", handleCommand, executeAction);

  // ── Register peer `diff.*` RPC handlers with `ws-hub` ─────────────

  const peerDiffHandlers = createPeerDiffRpcHandlers(() => {
    const cwd = getPidiffCwd(lastCtx);
    if (!cwd || !isGitRepo(cwd)) return null;
    const containerName = (registrationEnv.PI_COMS_CONTAINER_NAME || "").trim() || undefined;
    const peerName = (registrationEnv.PI_PEER_CNAME || "").trim() || undefined;
    const peerProject = (registrationEnv.PI_PEER_PROJECT || "").trim() || undefined;
    return {
      cwd,
      containerName,
      peerName,
      peerProject,
      onReview: (parsed) => {
        log.info("review_received_via_ws_hub", { comments: parsed.comments.length });
        const reviewMessage = formatReviewMessage(parsed);
        markHumanRelayedPrompt(reviewMessage, resolveBridgeSessionKey(lastCtx));
        pi.sendUserMessage(reviewMessage, { deliverAs: "followUp" });
      },
    };
  });

  const registerDiffRpcsWithWsHub = () => {
    for (const [method, handler] of Object.entries(peerDiffHandlers)) {
      pi.events?.emit("ws-hub:register-rpc", {
        domain: "diff",
        method,
        handler,
      });
    }
  };

  try {
    registerDiffRpcsWithWsHub();
    pi.events?.on("ws-hub:request-handlers", registerDiffRpcsWithWsHub);
  } catch (err: any) {
    log.debug("pidiff_ws_hub_rpc_register_failed", { error: err?.message ?? String(err) });
  }

  function clearDiffNotifyTimer(): void {
    if (diffNotifyTimer) {
      clearTimeout(diffNotifyTimer);
      diffNotifyTimer = null;
    }
  }

  function emitDiffChanged(ctx?: any): void {
    let cwd = "";
    try {
      const targetCtx = ctx ?? lastCtx;
      cwd = typeof targetCtx?.cwd === "string" && targetCtx.cwd ? targetCtx.cwd : projectCwd;
    } catch {
      return;
    }
    if (!cwd || !isGitRepo(cwd)) return;
    const branch = getGitBranch(cwd) || undefined;
    pi.events?.emit("ws-hub:emit-event", {
      domain: "diff",
      event: "diff.changed",
      payload: {
        cwd,
        worktrees: [cwd],
        ...(branch ? { branch } : {}),
      },
    });
  }

  function scheduleDiffChanged(ctx?: any): void {
    if (shuttingDown) return;
    clearDiffNotifyTimer();
    diffNotifyTimer = setTimeout(() => {
      diffNotifyTimer = null;
      if (!shuttingDown) emitDiffChanged(ctx);
    }, DIFF_NOTIFY_DEBOUNCE_MS);
    if (typeof diffNotifyTimer.unref === "function") diffNotifyTimer.unref();
  }

  // ── Live settings watcher ─────────────────────────────────────────

  unsubSettingsWatch = subscribeDaemonSettingsChanged(
    pi,
    new Set(["pi_ws_bind", "pi_ws_port", "pidiff_port", "pidiff_enable"]),
    async ({ keys, cwd }) => {
      const ctx = lastCtx;
      if (isHeadlessChildSession(registrationEnv) || (ctx != null && !hasInteractiveTui(ctx, registrationEnv))) return;
      clearSettingsCache();
      const effectiveCtx = ctx ?? { cwd, hasUI: false, mode: "tui" };
      if (isRemoteHubMode(getPidiffCwd(effectiveCtx))) return;

      if (!isPidiffEnabled(effectiveCtx)) {
        await executeAction("stop", effectiveCtx, { notifyProgress: false });
        if (ctx?.hasUI && isLiveExtensionCtx(ctx)) {
          ctx.ui.notify("pidiff disabled and stopped.", "info");
        }
        return;
      }

      if (!lockDir && effectiveCtx.cwd && isGitRepo(effectiveCtx.cwd)) {
        lockDir = path.join(effectiveCtx.cwd, ".pi", "run");
        legacyLockDir = path.join(effectiveCtx.cwd, ".pi", "tmp");
        attachLockDirs = [lockDir, legacyLockDir];
        currentRepoKey = path.resolve(effectiveCtx.cwd);
      }
      if (!lockDir) return;

      const nextBind = getPidiffBind(effectiveCtx);
      const needsRestart = keys.has("pi_ws_bind") || keys.has("pi_ws_port") || keys.has("pidiff_port");
      const res = await executeAction(needsRestart ? "restart" : "start", effectiveCtx, { notifyProgress: false });
      if (res.ok && res.port) {
        activePort = res.port;
        activePortRepoKey = currentRepoKey;
        setStatus(ctx);
      }
      if (ctx?.hasUI && isLiveExtensionCtx(ctx)) {
        const displayHost = nextBind.includes(":") ? `[${nextBind}]` : nextBind;
        const displayUrl = res.port ? getPidiffDisplayUrl(res.port, effectiveCtx) : "";
        ctx.ui.notify(
          res.ok
            ? (needsRestart
              ? `pidiff rebound to ${displayHost}${res.port ? `:${res.port}` : ""}${displayUrl ? ` (${displayUrl})` : ""}`
              : res.text)
            : res.text,
          res.ok ? "info" : "warning",
        );
      }
    },
    {
      debounceMs: opts.settingsDebounceMs,
      isDisposed: () => shuttingDown,
      getCtx: () => lastCtx,
      env: registrationEnv,
    },
  );

  // Expose handler to pidash for browser command dispatch
  try {
    if ((globalThis as any).__pidiff_pidash_listener) {
      try {
        (pi.events as { removeListener?: (channel: string, handler: (data: unknown) => void) => void }).removeListener?.(
          "pidash:request-commands",
          (globalThis as any).__pidiff_pidash_listener,
        );
      } catch {}
    }
    const registerWithPidash = () => pi.events.emit("pidash:register-command", { name: "pidiff", handler: handleCommand });
    (globalThis as any).__pidiff_pidash_listener = registerWithPidash;
    registerWithPidash();
    pi.events.on("pidash:request-commands", registerWithPidash);
  } catch {}

  // ── Session lifecycle ─────────────────────────────────────────────

  pi.on("session_start", async (_event, ctx) => {
    clearDiffNotifyTimer();
    lastCtx = ctx;
    isSupervisedPeerSession = isSupervisedRpcPeerCtx(ctx, registrationEnv);
    const inGitRepo = isGitRepo(ctx.cwd);
    const repoRoot = inGitRepo && isSupervisedPeerSession ? resolveRepoRoot(ctx.cwd) : ctx.cwd;
    const nextRepoKey = inGitRepo ? path.resolve(repoRoot) : "";

    if (currentRepoKey && nextRepoKey !== currentRepoKey) {
      log.info("pidiff_repo_changed", { from: currentRepoKey, to: nextRepoKey });
      connectGen++;
      stopPoll();
      inFlightConnect = null;
      clearStatus(ctx);
      activePort = 0;
      activePortRepoKey = "";
    }
    currentRepoKey = nextRepoKey;

    if (!inGitRepo) {
      lockDir = "";
      legacyLockDir = "";
      attachLockDirs = [];
      return;
    }
    if (isSupervisedPeerSession) {
      lockDir = "";
      legacyLockDir = "";
      attachLockDirs = [
        path.join(repoRoot, ".pi", "run"),
        path.join(repoRoot, ".pi", "tmp"),
        ...(path.resolve(ctx.cwd) !== path.resolve(repoRoot)
          ? [path.join(ctx.cwd, ".pi", "run"), path.join(ctx.cwd, ".pi", "tmp")]
          : []),
      ];
      log.debug("supervised_rpc_attach_dirs_resolved", { cwd: ctx.cwd, repoRoot, attachLockDirs });
    } else {
      lockDir = getProjectRunDir(ctx.cwd);
      legacyLockDir = getProjectLegacyRunDir(ctx.cwd);
      attachLockDirs = [lockDir, legacyLockDir];
    }

    if (!isRemoteHubMode(ctx.cwd) && isPidiffEnabled(ctx) && canConnectCtx(ctx)) {
      void ensureDaemonPort(ctx, shouldAutoSpawn(ctx));
    }
  });

  pi.on("tool_result", (event: any, ctx) => {
    lastCtx = ctx;
    const toolName = typeof event?.toolName === "string" ? event.toolName.toLowerCase() : "";
    if (MUTATING_DIFF_TOOLS.has(toolName)) {
      scheduleDiffChanged(ctx);
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    lastCtx = ctx;
    if (getScopedActivePort()) setStatus(ctx);
    emitDiffChanged(ctx);
  });

  pi.on("session_shutdown", () => {
    shuttingDown = true;
    stopPoll();
    clearDiffNotifyTimer();
    if (unsubSettingsWatch) {
      unsubSettingsWatch();
      unsubSettingsWatch = null;
    }
    clearStatus();
  });
}
