/**
 * pidiff — diff viewer extension (per-project server mode).
 *
 * Thin adapter over `createDaemonClient` (`../shared/daemon-manager.ts`) and
 * `./lockfile.ts`. Each project gets its own server on a dynamically allocated
 * port, tracked via `.pi/run/pidiff.{port,pid,spawning}` lockfiles (with
 * read-only fallback to pre-#1020 `.pi/tmp/` copies).
 * Receives published review comments and injects them into the pi session.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import {
  checkHealth,
  createDaemonClient,
  ensureUiBuilt,
  getGitBranch,
  spawnDaemon,
  subscribeDaemonSettingsChanged,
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
import {
  acquireSpawnLocks,
  evaluateSpawnLock,
  findLiveLockfile,
  findRunningPidiffPort,
  readLockfile,
  releaseSpawnLocks,
  resolveSpawnPort,
  stopPidiffDaemon,
  writeLockfile,
} from "./lockfile.js";

/** Re-exports for callers/tests that import directly from pidiff. */
export { evaluateSpawnLock, findRunningPidiffPort } from "./lockfile.js";

const ICON_DIFF = "";

const log = createLogger("pidiff");
const debugLog = (msg: string) => log.debug(msg);

function isGitRepo(cwd: string): boolean {
  try { execFileSync("git", ["rev-parse", "--git-dir"], { cwd, stdio: "ignore" }); return true; } catch { return false; }
}

/** Resolve host for PiDiff daemon HTTP health checks and WebSocket connections (#1512). */
export function resolvePidiffHost(env: Record<string, string | undefined> = process.env): string {
  const configured = (env.PI_PIDIFF_HOST || "").trim();
  return configured || "127.0.0.1";
}

/** Resolve optional explicit PiDiff port override (used when connecting to an authenticated host daemon). */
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
 * True when `ctx` is eligible to connect to the project's pidiff daemon:
 * - Interactive TUI sessions (`ctx.mode === "tui"`)
 * - Supervised headless COMS RPC peers (`ctx.mode === "rpc"` with `PI_COMS_SUPERVISED_PEER === "1"`)
 *
 * Excludes subagent children (`PI_SUBAGENT_CHILD=1`), unsupervised RPC sessions,
 * `print`/`json` modes, and missing/stale contexts.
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
  };
  const canConnectCtx = (ctx: unknown): boolean => isPidiffConnectableCtx(ctx, registrationEnv);

  const projectCwd = process.cwd();
  const hasExplicitHostEnv = Boolean((registrationEnv.PI_PIDIFF_HOST || "").trim());
  const getPidiffCwd = (ctx?: any): string => (typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : projectCwd);
  const isPidiffEnabled = (ctx?: any): boolean => Boolean(getSetting(getPidiffCwd(ctx), "pidiff_enable"));
  const getPidiffBind = (ctx?: any): string =>
    parseBindAddress(getSetting(getPidiffCwd(ctx), "pidiff_bind")) ?? DEFAULT_BIND_ADDRESS;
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

  let lockDir = ""; // TUI-owned management lock dir (.pi/run); never points to shared repo dir for supervised peers
  let legacyLockDir = ""; // Pre-#1020 read-only fallback (.pi/tmp) for TUI-owned management
  let attachLockDirs: string[] = []; // Read-only lookup dirs used by findRunningPort / getStatusPort
  let isSupervisedPeerSession = false;
  let currentRepoKey = "";
  let activePort = 0;
  let activePortRepoKey = "";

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

  function setStatus(ctx: any): void {
    try {
      if (ctx?.hasUI && activePort) {
        const portSnapshot = activePort;
        const link = hyperlink("pi-diff", getPidiffDisplayUrl(portSnapshot, ctx));
        const label = ICON_DIFF ? `${ICON_DIFF} ${link}` : link;
        ctx.ui.setStatus("8-diff", ctx.ui.theme.fg("accent", label));
        setSlotTooltip("pidiff", (theme, termRows, termCols) => {
          const bind = parseBindAddress(getSetting(ctx.cwd || projectCwd, "pidiff_bind")) ?? DEFAULT_BIND_ADDRESS;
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
      // ctx may be stale if session was replaced during WebSocket connect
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
      env: { PI_PIDIFF_PORT: String(port), PI_PIDIFF_CWD: cwd, PI_PIDIFF_BIND: effectiveBind },
      log: debugLog,
    });
  }

  const pidiffPortOverride = resolvePidiffPortOverride(registrationEnv);
  const probePidiffHealth = opts.probeHealthFn ?? ((port: number) => checkHealth(port, getPidiffHost()));
  const resolvePortForSpawn = opts.resolveSpawnPortFn ?? resolveSpawnPort;
  const spawnPidiffServer = opts.spawnServerFn ?? doSpawn;
  let unsubSettingsWatch: (() => void) | null = null;

  function resolveRepoKeyForCtx(ctx: any): string {
    const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : "";
    if (!cwd) return currentRepoKey;
    if (isSupervisedRpcPeerCtx(ctx, registrationEnv)) {
      return path.resolve(resolveRepoRoot(cwd));
    }
    return path.resolve(cwd);
  }

  const client = createDaemonClient(pi, {
    name: "pidiff",
    settingKey: "pidiff_enable",
    statusKey: "8-diff",
    getHost: (ctx) => getPidiffHost(ctx),
    getBind: (ctx) => getPidiffBind(ctx),
    getDisplayUrl: (port, ctx) => getPidiffDisplayUrl(port, ctx),
    isEnabled: (ctx) => isPidiffEnabled(ctx),
    isRemoteHubMode: (ctx) => isRemoteHubMode(ctx?.cwd || process.cwd()),
    log,
    reconnectPollIntervalMs: opts.reconnectPollIntervalMs,
    restartWaitMs: opts.restartWaitMs,
    probeHealth: probePidiffHealth,
    waitReady: opts.waitReadyFn,
    createWebSocket: opts.createWebSocketFn,
    shouldConnectCtx: (ctx) => !isRemoteHubMode(ctx?.cwd || process.cwd()) && isPidiffEnabled(ctx) && canConnectCtx(ctx),
    // Only interactive TUI sessions targeting the local host auto-spawn pidiff-server;
    // supervised COMS RPC peers attach when a daemon is already running.
    shouldAutoSpawn: (ctx) => {
      if (isRemoteHubMode(ctx?.cwd || process.cwd())) return false;
      if (!isPidiffEnabled(ctx)) return false;
      if (ctx?.mode !== "tui") return false;
      if (!hasExplicitHostEnv) return true;
      const normalized = getPidiffHost(ctx).trim().toLowerCase();
      return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
    },

    canConnect() {
      return Boolean(attachLockDirs.length > 0 || pidiffPortOverride);
    },

    async findRunningPort() {
      const preferred = getScopedActivePort() || pidiffPortOverride || readFirstAttachLockPort() || 0;
      if (preferred && await probePidiffHealth(preferred)) return preferred;
      const skipPorts = preferred ? new Set([preferred]) : undefined;
      return findLiveLockfile(attachLockDirs, skipPorts, probePidiffHealth);
    },

    getStatusPort() {
      return getScopedActivePort() || pidiffPortOverride || readFirstAttachLockPort() || null;
    },

    async acquireSpawnLock(ctx) {
      const myRepoKey = currentRepoKey;
      const myLockDir = lockDir;
      const myLegacyLockDir = legacyLockDir;
      if (!myLockDir) return { acquired: false, port: null };

      // Atomic spawn guard across legacy `.pi/tmp` + `.pi/run` (#1020).
      const { held, contended } = acquireSpawnLocks([myLegacyLockDir, myLockDir]);
      if (contended === null) {
        return { acquired: true, release: () => releaseSpawnLocks(held) };
      }

      const lockDecision = evaluateSpawnLock(contended, getSetting(ctx.cwd, "pidiff_stale_lock_timeout_ms"));
      if (lockDecision.action === "recover" || lockDecision.action === "recover_pid_reuse") {
        log.info("stale_spawn_lock", lockDecision.reason);
        try { fs.unlinkSync(contended); } catch {}
        return { acquired: false, port: null, retryAfterMs: 500 };
      }

      log.debug("another session is spawning pidiff, waiting for lockfile...");
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!isLiveExtensionCtx(ctx) || currentRepoKey !== myRepoKey) return { acquired: false, port: null };
        const lock = readLockfile(myLockDir, myLegacyLockDir);
        if (lock && await probePidiffHealth(lock.port)) {
          return { acquired: false, port: lock.port };
        }
      }

      // Retry quickly (1s) if the sibling spawner is still warming up instead of
      // waiting for the 15s reconnect poller.
      return { acquired: false, port: null, retryAfterMs: 1000 };
    },

    async spawn(ctx, { mode, preferredPort }) {
      const myRepoKey = currentRepoKey;
      const myLockDir = lockDir;
      const myLegacyLockDir = legacyLockDir;
      if (!myLockDir) return 0;
      const preferred = mode === "restart"
        ? (preferredPort || null)
        : (getScopedActivePort() || readLockfile(myLockDir, myLegacyLockDir)?.port || null);
      const effectiveBind = getPidiffBind(ctx);
      const port = await resolvePortForSpawn(preferred, effectiveBind);
      if (currentRepoKey !== myRepoKey) {
        log.info("pidiff_spawn_superseded_on_repo_change", { from: myRepoKey, to: currentRepoKey });
        return 0;
      }
      spawnPidiffServer(port, ctx.cwd, effectiveBind);
      writeLockfile(myLockDir, port, null, debugLog);
      return port;
    },

    onPortResolved(port, ctx) {
      const repoKey = ctx ? resolveRepoKeyForCtx(ctx) : currentRepoKey;
      if (repoKey && repoKey !== currentRepoKey) return;
      activePort = port;
      activePortRepoKey = currentRepoKey;
    },

    getStartupTimeoutSeconds() {
      return getSetting(process.cwd(), "pidiff_daemon_startup_timeout_s");
    },

    onOpen(wsClient, ctx, port) {
      const repoKey = resolveRepoKeyForCtx(ctx);
      if (repoKey && repoKey !== currentRepoKey) {
        log.info("pidiff_open_superseded_on_repo_change", { from: repoKey, to: currentRepoKey });
        try { wsClient.close(); } catch {}
        return;
      }
      activePort = port;
      activePortRepoKey = currentRepoKey;
      setStatus(ctx);
      const remoteMachine = process.env.PI_COMS_REMOTE_MACHINE?.trim() || "";
      wsClient.send(JSON.stringify({
        type: "register",
        pid: process.pid,
        sessionId: `${process.pid}:${ctx.cwd}`,
        cwd: ctx.cwd,
        branch: getGitBranch(ctx.cwd),
        ...(remoteMachine ? { remote: true, machine: remoteMachine } : {}),
      }));
    },

    onBeforeShutdown() {
      if (unsubSettingsWatch) {
        unsubSettingsWatch();
        unsubSettingsWatch = null;
      }
      clearSlotTooltip("pidiff");
    },

    onMessage(data) {
      const parsed = JSON.parse(data.toString());
      if (parsed.type === "publish-review" && parsed.comments?.length > 0) {
        log.debug(`review received: ${parsed.comments.length} comments`);
        const reviewMessage = formatReviewMessage(parsed);
        markHumanRelayedPrompt(reviewMessage, resolveBridgeSessionKey(client.lastCtx));
        pi.sendUserMessage(reviewMessage, { deliverAs: "followUp" });
      }
    },

    beforeCommand(args, ctx) {
      if (isLiveExtensionCtx(ctx)) client.setLastCtx(ctx);
      const action = (args || "").trim().toLowerCase();
      const supervised = isSupervisedRpcPeerCtx(ctx, registrationEnv)
        || (!isLiveExtensionCtx(ctx) && isSupervisedPeerSession);
      if (supervised && (action === "start" || action === "stop" || action === "restart")) {
        log.warn("supervised_rpc_daemon_mutation_blocked", { action, cwd: ctx?.cwd });
        return false;
      }
    },

    prepareRestart() {
      if (!lockDir) return null;
      return getScopedActivePort() || readLockfile(lockDir, legacyLockDir)?.port || null;
    },

    stopDaemon() {
      clearSlotTooltip("pidiff");
      if (opts.stopDaemonFn) {
        opts.stopDaemonFn();
      } else if (lockDir) {
        stopPidiffDaemon(lockDir, legacyLockDir, debugLog);
      }
      activePort = 0;
      activePortRepoKey = "";
    },
  });

  unsubSettingsWatch = subscribeDaemonSettingsChanged(
    pi,
    new Set(["pidiff_bind", "pidiff_enable"]),
    async ({ keys, cwd }) => {
      const ctx = client.lastCtx;
      if (isHeadlessChildSession(registrationEnv) || (ctx != null && !hasInteractiveTui(ctx, registrationEnv))) return;
      clearSettingsCache();
      const effectiveCtx = ctx ?? { cwd, hasUI: false, mode: "tui" };

      if (!isPidiffEnabled(effectiveCtx)) {
        await client.executeAction("stop", effectiveCtx);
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
      const needsRestart = keys.has("pidiff_bind");
      const res = await client.executeAction(needsRestart ? "restart" : "start", effectiveCtx);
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
      isDisposed: () => client.shuttingDown,
      getCtx: () => client.lastCtx,
      env: registrationEnv,
    },
  );

  // Expose handler to pidash for browser command dispatch
  try {
    if ((globalThis as any).__pidiff_pidash_listener) {
      // #951: pi's EventBus exposes only emit/on — no removeListener. This cleanup has
      // always thrown (swallowed by the catch), so the stale listener is never removed;
      // latent bug left as-is, typed to match reality.
      try { (pi.events as { removeListener?: (channel: string, handler: (data: unknown) => void) => void }).removeListener?.("pidash:request-commands", (globalThis as any).__pidiff_pidash_listener); } catch {}
    }
    const registerWithPidash = () => pi.events.emit("pidash:register-command", { name: "pidiff", handler: client.handleCommand });
    (globalThis as any).__pidiff_pidash_listener = registerWithPidash;
    registerWithPidash();
    pi.events.on("pidash:request-commands", registerWithPidash);
  } catch {}

  // Session lifecycle
  pi.on("session_start", async (_event, ctx) => {
    client.setLastCtx(ctx);
    isSupervisedPeerSession = isSupervisedRpcPeerCtx(ctx, registrationEnv);
    const inGitRepo = isGitRepo(ctx.cwd);
    const repoRoot = inGitRepo && isSupervisedPeerSession ? resolveRepoRoot(ctx.cwd) : ctx.cwd;
    const nextRepoKey = inGitRepo ? path.resolve(repoRoot) : "";

    if (currentRepoKey && nextRepoKey !== currentRepoKey) {
      log.info("pidiff_repo_changed", { from: currentRepoKey, to: nextRepoKey });
      clearSlotTooltip("pidiff");
      client.disconnect();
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
      // Supervised peers are strictly attach-only: keep management lockDir empty
      // so start/stop/restart cannot touch or hijack the main repo's pidiff hub.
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
    if (!client.connected && canConnectCtx(ctx)) void client.connect(ctx);
  });

  pi.on("agent_end", (_event, ctx) => {
    client.setLastCtx(ctx);
    if (client.connected) setStatus(ctx);
  });
}
