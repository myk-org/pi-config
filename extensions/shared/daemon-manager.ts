/**
 * Shared daemon client & lifecycle manager — reusable infrastructure for spawning,
 * health-checking, connecting to, keeping alive, reconnecting, shutting down, and
 * managing `/start|stop|restart|status` commands for long-lived server daemons
 * (pidash, pidiff).
 *
 * Absorbs WebSocket heartbeat/reconnect wiring (formerly `ws-client.ts`) and
 * daemon spawn/health-probe orchestration behind `createDaemonClient`, keeping
 * `pidash.ts` and `pidiff.ts` as thin adapters.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, execSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isOlderVersion, RUNNING_VERSION } from "./daemon-version.js";
import { acquireTokenFileLock } from "./file-lock.js";
import { createLogger, type Logger } from "./logger.js";
import { tolerantArgs } from "./tool-args.js";
import { TOOL_NAMESPACES } from "./tool-namespaces.js";
import { findJitiPath } from "./find-jiti.js";
import { resolvePackageRoot } from "./package-root.js";
import { DEFAULT_BIND_ADDRESS, formatHostForUrl, resolveReachableUrl } from "./lan-host.js";
import { hasInteractiveTui, isHeadlessChildSession, isLiveExtensionCtx } from "./live-ctx.js";
import { startThroughService, stopThroughService, type ServiceName } from "./user-service.js";
import { buildUiDist } from "../../scripts/serve-ui.ts";

const log = createLogger("daemon-manager");

const HEALTH_CHECK_TIMEOUT_MS = 2000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_RECONNECT_DELAY_MS = 5_000;
const DEFAULT_HEARTBEAT_DEAD_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_RESTART_WAIT_MS = 1_000;
const OUTDATED_CHECK_DELAY_MS = 5_000;

let cachedWsCtor: any = null;
function defaultCreateWebSocket(url: string, wsOpts?: Record<string, unknown>): any {
  if (!cachedWsCtor) {
    cachedWsCtor = createRequire(import.meta.url)("ws");
  }
  return wsOpts ? new cachedWsCtor(url, wsOpts) : new cachedWsCtor(url);
}

// ── Health check ────────────────────────────────────────────────────

/** Statuses that mean "a daemon is listening here".
 *
 *  `degraded` is one of them: the server bound its port but a startup hook failed (the Discord bot
 *  could not be created). Treating it as "not running" made callers spawn a SECOND daemon, which
 *  then lost the occupied port and waited on a health check that never passed. */
export const DAEMON_UP_STATUSES = new Set(["ok", "degraded"]);

/** Parse a /api/health body into the daemon's state. */
export function parseHealth(body: string): { running: boolean; degraded: boolean; startupError: string | null } {
  try {
    const data = JSON.parse(body);
    const status = typeof data?.status === "string" ? data.status : "";
    const startupError = typeof data?.startupError === "string" ? data.startupError : null;
    return { running: DAEMON_UP_STATUSES.has(status), degraded: status === "degraded" || Boolean(startupError), startupError };
  } catch {
    return { running: false, degraded: false, startupError: null };
  }
}

/** The version a server on this machine reports. `undefined`: it does not answer. `null`: it reports none. */
async function readServerVersion(port: number): Promise<string | null | undefined> {
  // A server can listen on one address of this machine only.
  const own = Object.values(os.networkInterfaces()).flatMap((list) => list ?? []).map((entry) => entry.address);
  const versions = await Promise.all([...new Set([DEFAULT_BIND_ADDRESS, "::1", ...own])].map((host) => readVersionAt(host, port)));
  return versions.find((version) => version !== undefined);
}

function readVersionAt(hostname: string, port: number): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    const req = http.get({ hostname, port, path: "/api/health", timeout: HEALTH_CHECK_TIMEOUT_MS }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          resolve(parseHealth(body).running ? (JSON.parse(body).version ?? null) : undefined);
        } catch {
          resolve(undefined);
        }
      });
    });
    req.on("error", () => resolve(undefined));
    req.on("timeout", () => { req.destroy(); resolve(undefined); });
  });
}

export function checkHealth(
  port: number,
  host = "127.0.0.1",
  unrefSocket = false,
  secure = false,
): Promise<boolean> {
  return new Promise((resolve) => {
    const transport = secure ? https : http;
    const req = transport.request(
      { hostname: host, port, path: "/api/health", timeout: HEALTH_CHECK_TIMEOUT_MS },
      (res) => {
        let body = "";
        res.on("data", (d) => { body += d; });
        res.on("end", () => resolve(parseHealth(body).running));
      },
    );
    if (unrefSocket) {
      req.on("socket", (sock) => sock.unref());
    }
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.end();
  });
}

// ── UI build ────────────────────────────────────────────────────────

export function resolveUiSourceDir(callerUrl: string, uiDirName: string): string {
  const callerDir = path.dirname(fileURLToPath(callerUrl));
  const sibling = path.resolve(callerDir, uiDirName);
  if (fs.existsSync(sibling)) return sibling;
  const parentName = path.basename(path.dirname(callerDir));
  const grandParentName = path.basename(path.dirname(path.dirname(callerDir)));
  if (parentName === "extensions-dist" || grandParentName === "extensions-dist") {
    return path.resolve(resolvePackageRoot(callerUrl), "extensions", path.basename(callerDir), uiDirName);
  }
  return sibling;
}

export function ensureUiBuilt(callerUrl: string, uiDirName: string, onLog: (msg: string) => void): void {
  const uiDir = resolveUiSourceDir(callerUrl, uiDirName);
  if (fs.existsSync(path.join(uiDir, "dist"))) return;
  buildUiDist(uiDir, uiDirName, onLog);
}

export { findJitiPath, findJitiUnder } from "./find-jiti.js";

// ── Spawn / kill / wait daemon ──────────────────────────────────────

export interface SpawnOptions {
  /** Path to the server .ts file (relative to scripts/) */
  serverScript: string;
  /** Log file path */
  logFile: string;
  /** Extra CLI args for the server */
  extraArgs?: string;
  /** Extra env vars */
  env?: Record<string, string>;
  /** Logger function */
  log: (msg: string) => void;
  /** Override jiti lookup (tests). Default: findJitiPath(). */
  resolveJiti?: () => string | undefined;
  /** Explicit remote-hub mode flag (skips local daemon spawn cleanly). */
  remoteHubMode?: boolean;
  /** Override environment checked for test isolation (tests). */
  testEnv?: NodeJS.ProcessEnv;
  /** Override command runner (tests). */
  exec?: (cmd: string) => void;
}

const SERVICE_BY_SCRIPT: Record<string, ServiceName | undefined> = { "pi-ws-server.ts": "hub", "pidash-server.ts": "pidash" };

function isTestProcessEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.NODE_TEST_CONTEXT) || env.PI_TEST_ISOLATED === "1";
}

export function spawnDaemon(opts: SpawnOptions): void {
  if (opts.remoteHubMode === true || Boolean(process.env.PI_WS_REMOTE_URL?.trim())) {
    log.info("daemon_spawn_skipped_remote_hub_mode", { serverScript: opts.serverScript });
    opts.log(`remote_hub_mode: skipping local daemon spawn (${opts.serverScript})`);
    return;
  }
  const serverPath = path.resolve(resolvePackageRoot(import.meta.url), "scripts", opts.serverScript);

  const jitiPath = (opts.resolveJiti ?? findJitiPath)();
  opts.log(`jiti path: ${jitiPath || "NOT FOUND"}`);
  if (!jitiPath) {
    const msg =
      "jiti-cli.mjs not found — refusing to run .ts under node_modules (Node type-stripping is disabled there)";
    log.error("%s server=%s", msg, serverPath);
    log.debug("spawnDaemon refused — jiti missing server=%s", serverPath);
    opts.log(msg);
    return;
  }

  // A daemon outlives the test that started it and keeps its port, so tests never start a real one.
  if (isTestProcessEnv(opts.testEnv ?? process.env) || (!opts.exec && isTestProcessEnv(process.env))) {
    log.warn("spawn_daemon_skipped_in_test_context", { serverScript: opts.serverScript });
    opts.log(`spawn_daemon_skipped_in_test_context: ${opts.serverScript}`);
    return;
  }

  const service = SERVICE_BY_SCRIPT[opts.serverScript];
  if (service && !opts.exec) {
    const [port, bind] = service === "hub" ? [opts.env?.PI_WS_PORT, opts.env?.PI_WS_BIND] : [opts.env?.PI_PIDASH_PORT, opts.env?.PI_PIDASH_BIND];
    if (startThroughService(service, { port: Number(port), bind: bind ?? "" })) {
      opts.log(`started through the user service: ${service}`);
      return;
    }
  }

  const nodeCmd = process.execPath;
  const serverArgs = `"${jitiPath}" "${serverPath}"${opts.extraArgs ? ` ${opts.extraArgs}` : ""}`;
  const cmd = `exec "${nodeCmd}" ${serverArgs} > "${opts.logFile}" 2>&1`;
  opts.log(`spawning daemon: ${cmd}`);
  log.info("spawning daemon script=%s jiti=%s", opts.serverScript, jitiPath);

  try {
    if (opts.exec) opts.exec(cmd);
    else {
      // Detached: in a session of its own, so that it survives the terminal it was started from. Node undoes `nohup`.
      const child = spawn("/bin/sh", ["-c", cmd], { detached: true, stdio: "ignore", env: { ...process.env, ...(opts.env || {}) } });
      child.on("error", (e) => {
        log.error("spawn error: %s", e.message);
        opts.log(`spawn error: ${e.message}`);
      });
      child.unref();
    }
  } catch (e: any) {
    log.error("spawn error: %s", e.message);
    opts.log(`spawn error: ${e.message}`);
  }
}

export interface KillDaemonOptions {
  /** Override environment checked for test isolation (tests). */
  env?: NodeJS.ProcessEnv;
  /** Override command runner (tests). */
  exec?: (cmd: string) => void;
}

export function killDaemon(
  pattern: string,
  onLog: (msg: string) => void,
  opts?: KillDaemonOptions,
): void {
  const env = opts?.env ?? process.env;
  if (isTestProcessEnv(env) || (!opts?.exec && isTestProcessEnv(process.env))) {
    log.warn("kill_daemon_skipped_in_test_context", { pattern });
    onLog(`kill_daemon_skipped_in_test_context: ${pattern}`);
    return;
  }
  if (!opts?.exec && pattern === "pidash-server") stopThroughService("pidash");
  try {
    const run = opts?.exec ?? ((cmd: string) => execSync(cmd, { stdio: "ignore" }));
    run(`pkill -f "${pattern}"`);
    log.info("killed_daemon_pattern", { pattern });
    onLog(`killed processes matching: ${pattern}`);
  } catch {}
}

const FAST_POLL_INTERVAL_MS = 200;
const FAST_POLL_WINDOW_MS = 2000;
const SLOW_POLL_INTERVAL_MS = 1000;

export async function waitForDaemon(
  port: number,
  maxWaitSeconds: number,
  onLog: (msg: string) => void,
  probe: (port: number) => Promise<boolean> = checkHealth,
): Promise<boolean> {
  const budgetMs = Math.max(0, maxWaitSeconds * 1000);
  const start = Date.now();
  let elapsed = 0;
  while (elapsed < budgetMs) {
    const interval = elapsed < FAST_POLL_WINDOW_MS ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
    const waitMs = Math.min(interval, budgetMs - elapsed);
    if (waitMs <= 0) break;
    await new Promise((r) => setTimeout(r, waitMs));
    if (await probe(port)) {
      onLog(`daemon ready after ${((Date.now() - start) / 1000).toFixed(1)}s`);
      return true;
    }
    elapsed = Date.now() - start;
  }
  onLog(`daemon failed to start after ${maxWaitSeconds}s`);
  return false;
}

// ── Extension helpers ───────────────────────────────────────────────

/** Return the current checked-out git branch for cwd, or "" on error / detached HEAD. */
export function getGitBranch(cwd: string): string {
  try {
    return execFileSync("git", ["branch", "--show-current"], {
      cwd, encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch { return ""; }
}

export type DaemonAction = "status" | "start" | "stop" | "restart";

export interface DaemonActionResult {
  ok: boolean;
  text: string;
  port?: number | null;
  running?: boolean;
  connected?: boolean;
  disabled?: boolean;
  abortedByGuard?: boolean;
  /** The server runs on another machine. */
  remote?: boolean;
}

export type DaemonActionExecutor = (
  action: DaemonAction,
  ctx: any,
  /** `fromSettings`: a changed setting asks for it, not the user's own `stop`. */
  opts?: { notifyProgress?: boolean; fromSettings?: boolean },
) => Promise<DaemonActionResult>;

const DAEMON_REGISTER_EVENT = "daemon:register-handler";
const DAEMON_REQUEST_EVENT = "daemon:request-handlers";

const localDaemonHandlers = new WeakMap<ExtensionAPI, Map<string, DaemonActionExecutor>>();

function recordLocalDaemonHandler(pi: ExtensionAPI, name: string, executor: DaemonActionExecutor): void {
  let map = localDaemonHandlers.get(pi);
  if (!map) {
    map = new Map<string, DaemonActionExecutor>();
    localDaemonHandlers.set(pi, map);
  }
  map.set(name, executor);
}

/** Register `/<name> start|stop|restart|status` for a daemon extension (enabled or disabled)
 *  and publish its action executor for the `daemon_manage` LLM tool. */
/** Event channels emitted when a pi-config setting changes in `/pi-config-settings` or `settings_set`. */
export const SETTINGS_CHANGED_EVENTS = [
  "orchestrator:settings-changed",
  "pi-config:settings-changed",
] as const;

export { isHeadlessChildSession } from "./live-ctx.js";

/**
 * True when running inside a headless/child session (subagent child, supervised COMS peer,
 * or non-interactive RPC/print/json context) that must NEVER auto-start/stop host daemons.
 */
function isHeadlessDaemonContext(
  ctx?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isHeadlessChildSession(env)) {
    return true;
  }
  if (ctx !== undefined && ctx !== null && !hasInteractiveTui(ctx, env)) {
    return true;
  }
  return false;
}

export interface DaemonSettingsWatchOptions {
  /** Debounce delay in ms to coalesce rapid consecutive setting edits (default: 150). */
  debounceMs?: number;
  /** Return true once the extension has shut down. */
  isDisposed?: () => boolean;
  /** Resolve the latest ExtensionContext for headless gating and notifications. */
  getCtx?: () => any;
  /** Injectable process env for testing. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Subscribe to live settings changes (`orchestrator:settings-changed` and `pi-config:settings-changed`)
 * for daemon settings (`*_bind`, `*_port`, `*_enable`, etc.) with:
 * - strict headless/child session gating (`!isHeadlessChildSession`),
 * - debouncing of rapid edits, and
 * - single-flight serialization so overlapping restarts never race on lockfiles or ports.
 */
const SHARED_SETTINGS_CACHE_SYMBOL = Symbol.for("pi-config:settings-layer-cache");

function clearSharedSettingsLayerCache(): void {
  const store = (globalThis as Record<PropertyKey, unknown>)[SHARED_SETTINGS_CACHE_SYMBOL] as
    | { layerCache?: Map<unknown, unknown>; warnedInvalidBoolEnvs?: Set<unknown> }
    | undefined;
  if (store?.layerCache instanceof Map) store.layerCache.clear();
  if (store?.warnedInvalidBoolEnvs instanceof Set) store.warnedInvalidBoolEnvs.clear();
}

export function subscribeDaemonSettingsChanged(
  pi: ExtensionAPI,
  watchedKeys: ReadonlySet<string>,
  onApply: (event: { key: string; keys: ReadonlySet<string>; cwd: string }) => Promise<void> | void,
  opts: DaemonSettingsWatchOptions = {},
): () => void {
  const debounceMs = opts.debounceMs ?? 150;
  const env = opts.env ?? process.env;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let disposed = false;
  const queuedKeys = new Set<string>();
  let latestKey = "";
  let latestCwd = process.cwd();

  const isStopped = () => disposed || opts.isDisposed?.() === true;

  const drain = async (): Promise<void> => {
    if (running || isStopped()) return;
    running = true;
    try {
      while (queuedKeys.size > 0 && !isStopped()) {
        const batchKeys = new Set(queuedKeys);
        const batchLastKey = latestKey;
        const batchCwd = latestCwd;
        queuedKeys.clear();
        const ctx = opts.getCtx?.();
        if (isHeadlessDaemonContext(ctx, env)) {
          log.debug("daemon_settings_change_skipped_headless", { keys: [...batchKeys] });
          continue;
        }
        try {
          // Always invalidate the shared settings layer cache before reading updated daemon settings.
          clearSharedSettingsLayerCache();
          await onApply({ key: batchLastKey, keys: batchKeys, cwd: batchCwd });
        } catch (err: any) {
          log.warn("daemon_settings_change_apply_failed", {
            keys: [...batchKeys],
            error: err?.message ?? String(err),
          });
        }
      }
    } finally {
      running = false;
      if (queuedKeys.size > 0 && !isStopped()) {
        void drain();
      }
    }
  };

  const schedule = (key: string, cwd: string): void => {
    if (isStopped()) return;
    const ctx = opts.getCtx?.();
    if (isHeadlessDaemonContext(ctx, env)) {
      log.debug("daemon_settings_change_skipped_headless", { key });
      return;
    }
    queuedKeys.add(key);
    latestKey = key;
    latestCwd = cwd;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (debounceMs <= 0) {
      void drain();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void drain();
    }, debounceMs);
    if (typeof (timer as any).unref === "function") (timer as any).unref();
  };

  const listener = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const key = typeof (raw as { key?: unknown }).key === "string" ? (raw as { key: string }).key : "";
    if (!key || !watchedKeys.has(key)) return;
    const cwd = typeof (raw as { cwd?: unknown }).cwd === "string" && (raw as { cwd: string }).cwd
      ? (raw as { cwd: string }).cwd
      : process.cwd();
    schedule(key, cwd);
  };

  const unsubs: Array<() => void> = [];
  for (const channel of SETTINGS_CHANGED_EVENTS) {
    try {
      const unsub = pi.events?.on?.(channel, listener);
      if (typeof unsub === "function") unsubs.push(unsub);
    } catch (e: any) {
      log.error("daemon_settings_subscribe_failed", { channel, error: e?.message ?? String(e) });
    }
  }

  return () => {
    disposed = true;
    queuedKeys.clear();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const unsub of unsubs) {
      try { unsub(); } catch {}
    }
  };
}

export function registerDaemonCommand(
  pi: ExtensionAPI,
  name: string,
  enabled: boolean | ((ctx?: any) => boolean),
  settingKey: string,
  handler?: (args: string, ctx: any) => Promise<void> | void,
  actionExecutor?: DaemonActionExecutor,
): void {
  const envKey = `PI_${settingKey.toUpperCase()}`;
  const disabledMessage = `${name} is disabled (${settingKey}=false in pi-config-settings.json or ${envKey}=false).`;
  const isEnabled = (ctx?: any): boolean => (typeof enabled === "function" ? enabled(ctx) : enabled);

  const resolvedExecutor: DaemonActionExecutor = async (action, ctx, opts) => {
    if (!actionExecutor || !isEnabled(ctx)) {
      return { ok: false, disabled: true, text: disabledMessage };
    }
    return actionExecutor(action, ctx, opts);
  };

  recordLocalDaemonHandler(pi, name, resolvedExecutor);
  const publishHandler = () => {
    try {
      pi.events?.emit?.(DAEMON_REGISTER_EVENT, { name, execute: resolvedExecutor });
    } catch (e: any) {
      log.debug("daemon_handler_emit_failed", { name, error: e?.message ?? String(e) });
    }
  };
  publishHandler();
  try {
    pi.events?.on?.(DAEMON_REQUEST_EVENT, publishHandler);
  } catch (e: any) {
    log.debug("daemon_handler_subscribe_failed", { name, error: e?.message ?? String(e) });
  }

  pi.registerCommand(name, {
    description: `Manage ${name} server — /${name} start|stop|restart|status`,
    getArgumentCompletions: (prefix: string) => {
      const items = [
        { value: "start", label: "start", description: `Start ${name} server` },
        { value: "stop", label: "stop", description: `Stop ${name} server` },
        { value: "restart", label: "restart", description: `Restart ${name} server` },
        { value: "status", label: "status", description: `Show ${name} status` },
      ];
      return items.filter((i) => i.value.startsWith(prefix.toLowerCase()));
    },
    handler: async (args, ctx) => {
      if (!handler || !isEnabled(ctx)) {
        if (ctx.hasUI) {
          ctx.ui.notify(disabledMessage, "info");
        }
        return;
      }
      await handler(args, ctx);
    },
  });
}

const MANAGED_DAEMONS = ["pi-ws", "pidash", "statuspage", "pidiff"] as const;

/**
 * Restarts the servers of this machine that still run the code from before an update.
 * A server that is newer than this session is left alone, so two sessions never replace each other's servers.
 */
export async function restartOutdatedDaemons(
  ctx: any,
  executorOf: (name: string) => DaemonActionExecutor | undefined,
  { own = RUNNING_VERSION, readVersion = readServerVersion, lock = lockOutdatedCheck } = {},
): Promise<void> {
  // One session at a time, so that none restarts a server another session has just replaced.
  const release = lock();
  if (!release) return;
  const restarted: string[] = [];
  const failed: string[] = [];
  try {
    for (const name of MANAGED_DAEMONS) {
      const execute = executorOf(name);
      if (!execute || !isLiveExtensionCtx(ctx)) continue;
      const { running, port, disabled, remote } = await execute("status", ctx);
      if (!running || !port || disabled || remote) continue;
      const version = await readVersion(port);
      // The session can end while the server answers.
      if (version === undefined || !isOlderVersion(version, own) || !isLiveExtensionCtx(ctx)) continue;
      const result = await execute("restart", ctx, { notifyProgress: false });
      if (result.ok) log.info("outdated_daemon_restarted", { name, from: version, to: own });
      else log.error("outdated_daemon_restart_failed", { name, from: version, to: own, text: result.text });
      (result.ok ? restarted : failed).push(name);
    }
  } finally {
    release();
  }
  if (!isLiveExtensionCtx(ctx) || !ctx.hasUI) return;
  if (restarted.length > 0) {
    ctx.ui.notify(`pi-config was updated to ${own}, so these servers were restarted: ${restarted.join(", ")}.`, "info");
  }
  if (failed.length > 0) {
    ctx.ui.notify(`pi-config was updated to ${own}, but these servers did not restart: ${failed.join(", ")}. Try ${failed.map((name) => `/${name} restart`).join(", ")}.`, "error");
  }
}

function lockOutdatedCheck(): (() => void) | null {
  const dir = path.join(os.homedir(), ".pi", "run");
  fs.mkdirSync(dir, { recursive: true });
  return acquireTokenFileLock(path.join(dir, "outdated-daemons.lock"));
}

/** Register the `daemon_manage` LLM tool wired to all registered daemon extensions (pidash, pidiff, statuspage, pi-ws). */
export function registerDaemonManageTool(pi: ExtensionAPI): (name: string) => DaemonActionExecutor | undefined {
  if (process.env.PI_SUBAGENT_CHILD === "1") return () => undefined;

  const busHandlers = new Map<string, DaemonActionExecutor>();
  try {
    pi.events?.on?.(DAEMON_REGISTER_EVENT, (data: unknown) => {
      const payload = data as { name?: unknown; execute?: unknown } | null;
      if (typeof payload?.name === "string" && typeof payload?.execute === "function") {
        busHandlers.set(payload.name, payload.execute as DaemonActionExecutor);
        log.debug("daemon_manage_handler_registered", { name: payload.name });
      }
    });
    pi.events?.emit?.(DAEMON_REQUEST_EVENT, undefined);
  } catch (e: any) {
    log.debug("daemon_manage_bus_init_failed", { error: e?.message ?? String(e) });
  }

  const executorOf = (name: string) => busHandlers.get(name) ?? localDaemonHandlers.get(pi)?.get(name);
  if (!isHeadlessChildSession()) {
    let updateTimer: NodeJS.Timeout | undefined;
    pi.on?.("session_start", (_event, ctx) => {
      clearTimeout(updateTimer);
      // A test that loads all extensions must not restart real servers.
      if (isHeadlessDaemonContext(ctx) || process.env.NODE_TEST_CONTEXT !== undefined) return;
      // The extensions connect to their servers first.
      updateTimer = setTimeout(() => {
        restartOutdatedDaemons(ctx, executorOf).catch((e) => log.warn("outdated_daemon_check_failed", { error: String(e) }));
      }, OUTDATED_CHECK_DELAY_MS);
      updateTimer.unref();
    });
    pi.on?.("session_shutdown", () => clearTimeout(updateTimer));
  }

  pi.registerTool({
    name: "daemon_manage",
    label: "Daemon Manage",
    exposure: "codemode",
    namespace: TOOL_NAMESPACES.runtime,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description:
      "Inspect or control local pi-config background daemons (pidash web dashboard, pidiff diff viewer, statuspage PR dashboard, or pi-ws control-plane hub): status, start, stop, or restart (equivalent to /pidash, /pidiff, /statuspage, and /pi-ws).",
    prepareArguments: tolerantArgs({ aliases: { name: ["daemon"] } }),
    parameters: Type.Object({
      name: Type.Union(
        [Type.Literal("pidash"), Type.Literal("pidiff"), Type.Literal("statuspage"), Type.Literal("pi-ws")],
        {
          description:
            "Daemon name: 'pidash' (web dashboard), 'pidiff' (diff viewer), 'statuspage' (PR & work status page), or 'pi-ws' (WebSocket control-plane hub).",
        },
      ),
      action: Type.Union(
        [Type.Literal("status"), Type.Literal("start"), Type.Literal("stop"), Type.Literal("restart")],
        { description: "Operation to perform on the daemon." },
      ),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      if (isHeadlessChildSession() && params.action !== "status") {
        log.warn("daemon_manage_supervised_peer_blocked", { name: params.name, action: params.action });
        return {
          content: [
            {
              type: "text" as const,
              text: `Refused: daemon_manage action "${params.action}" for "${params.name}" is blocked inside supervised COMS peers and subagent children. Only read-only "status" is permitted; ask the host orchestrator to control daemons.`,
            },
          ],
          details: { ok: false, blocked: true, name: params.name, action: params.action },
          isError: true,
        };
      }
      let executor = executorOf(params.name);
      if (!executor) {
        try { pi.events?.emit?.(DAEMON_REQUEST_EVENT, undefined); } catch {}
        executor = executorOf(params.name);
      }
      if (!executor) {
        log.warn("daemon_manage_unregistered", { name: params.name, action: params.action });
        return {
          content: [{ type: "text" as const, text: `Daemon "${params.name}" is not loaded in this session.` }],
          details: { ok: false, name: params.name, action: params.action },
        };
      }
      const res = await executor(params.action, ctx, { notifyProgress: false });
      log.info("daemon_manage_executed", {
        name: params.name,
        action: params.action,
        ok: res.ok,
        disabled: Boolean(res.disabled),
      });
      return {
        content: [{ type: "text" as const, text: res.text }],
        details: { name: params.name, action: params.action, ...res },
      };
    },
  });
  return executorOf;
}

// ── WebSocket heartbeat ─────────────────────────────────────────────

export interface WsHeartbeatOptions {
  /** The WebSocket client instance */
  ws: any;
  /** Interval in ms (default 30000) */
  intervalMs?: number;
  /** Called when connection is detected dead (no pong) */
  onDead: () => void;
  /** Logger function */
  log: (msg: string) => void;
}

/** Set up ping/pong keepalive + dead connection detection on a WebSocket client.
 *  Returns a cleanup function that clears the heartbeat interval. */
export function setupHeartbeat(opts: WsHeartbeatOptions): () => void {
  const { ws, intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS, onDead, log: onLog } = opts;

  ws.on("ping", () => { try { ws.pong(); } catch {} });

  let pongReceived = true;
  ws.on("pong", () => { pongReceived = true; });

  const heartbeat = setInterval(() => {
    if (ws.readyState !== 1) { // Not OPEN
      clearInterval(heartbeat);
      return;
    }
    if (!pongReceived) {
      onLog("heartbeat: no pong received — connection dead, forcing reconnect");
      clearInterval(heartbeat);
      try { ws.terminate(); } catch {}
      onDead();
      return;
    }
    pongReceived = false;
    try { ws.ping(); } catch {}
  }, intervalMs);
  if (typeof (heartbeat as any).unref === "function") (heartbeat as any).unref();

  return () => clearInterval(heartbeat);
}

// ── Deep shared daemon client ───────────────────────────────────────

export type SpawnLockResult =
  | { acquired: true; release: () => void }
  | { acquired: false; port?: number | null; retryAfterMs?: number };

export interface SpawnContext {
  mode: "connect" | "start" | "restart";
  preferredPort?: number | null;
}

export interface DaemonClientAdapter<TConnectData = void> {
  /** Extension/daemon name (e.g. "pidash", "pidiff"). */
  name: string;
  /** Setting key controlling whether the daemon is enabled (e.g. "pidash_enable"). */
  settingKey: string;
  /** Status bar slot key cleared on `/<name> stop` (e.g. "9-pidash", "8-diff"). */
  statusKey: string;
  /** Structured logger (`createLogger(...)`). */
  log: Logger;

  /**
   * Fixed daemon port (e.g. pidash). When provided, `createDaemonClient` uses it
   * for default health probing and `/<name> status` unless overridden by
   * `getPort` / `findRunningPort` / `getStatusPort`.
   */
  port?: number;
  /** Dynamic daemon port getter (evaluated fresh on connect/start/restart/status). */
  getPort?: (ctx?: any) => number;
  /** Daemon host for HTTP health probes and WebSocket connections (default: `"127.0.0.1"`). */
  host?: string;
  /** Dynamic daemon host getter (evaluated fresh on connect/probe/restart). */
  getHost?: (ctx?: any) => string;
  /** Dynamic daemon bind address getter used for resolving user-facing display URLs. */
  getBind?: (ctx?: any) => string;
  /** Optional custom user-facing display URL resolver (defaults to `resolveReachableUrl({ bind, port }).url`). */
  getDisplayUrl?: (port: number, ctx?: any) => string;
  /** Dynamic enable predicate (evaluated fresh on connect, commands, and live settings updates). */
  isEnabled?: (ctx?: any) => boolean;
  /** True when Pi is in remote-hub mode (`pi_ws_remote_url` set) and must never spawn local daemons. */
  isRemoteHubMode?: (ctx?: any) => boolean;
  /**
   * When `true`, allow WebSocket `connect()` in remote-hub mode so hub-backed clients (e.g. `pidash`)
   * can register over the shared `WsHubClient` (`pi-ws-server`), while local daemon spawning
   * remains strictly disabled. Defaults to `false` (skip connecting local daemons like `pidiff`).
   */
  allowRemoteHubConnect?: boolean;
  /** Unref pending and open HTTP/WebSocket sockets so optional attach-only clients never block process exit. */
  unrefSocket?: boolean;
  /** Optional readiness guard before `connect()` runs (e.g. pidiff requires `lockDir`). */
  canConnect?: (ctx: any) => boolean;
  /**
   * Predicate deciding whether `ctx` is eligible for automatic daemon connection
   * (`tool_result` reconnect fallback and periodic `reconnectPoller`).
   * Defaults to `ctx?.mode === "tui"`.
   */
  shouldConnectCtx?: (ctx: any) => boolean;
  /**
   * Predicate deciding whether `connect()` may auto-spawn the daemon when it is
   * not already running. Defaults to `() => true`.
   */
  shouldAutoSpawn?: (ctx: any) => boolean;
  /** Probe for an already-running daemon port. Defaults to probing `adapter.port`. */
  findRunningPort?: (ctx: any) => Promise<number | null>;
  /** Port to probe and display for `/<name> status`. Defaults to `adapter.port ?? null`. */
  getStatusPort?: (ctx: any) => number | null;
  /**
   * Optional cross-process spawn lock acquired during auto-spawn in `connect()`.
   * Return `{ acquired: true, release }` to proceed with spawning, or
   * `{ acquired: false, port, retryAfterMs }` when another session holds the lock.
   */
  acquireSpawnLock?: (ctx: any) => Promise<SpawnLockResult>;
  /** Spawn the daemon process and return the port to wait on. */
  spawn: (ctx: any, opts: SpawnContext) => Promise<number> | number;
  /** Optional hook invoked whenever a live daemon port is resolved (connect/start/restart). */
  onPortResolved?: (port: number, ctx?: any) => void;
  /** Startup health-check wait budget in seconds. */
  getStartupTimeoutSeconds: (ctx: any) => number;

  /** Optional async preparation right before opening the WebSocket (return `{ abort: true }` to cancel). */
  beforeOpen?: (ctx: any, port: number) => Promise<{ abort?: boolean; data?: TConnectData }>;
  /** Called once the WebSocket opens and the client is marked connected. */
  onOpen: (ws: any, ctx: any, port: number, data: TConnectData | undefined) => void;
  /** Called for every inbound WebSocket message. */
  onMessage: (data: Buffer, ws: any) => void | Promise<void>;
  /** Optional hook called whenever the active WebSocket disconnects (close or dead heartbeat). */
  onDisconnect?: () => void;
  /** Optional hook called at the start of `session_shutdown` BEFORE closing the WebSocket. */
  onBeforeShutdown?: (event: any, ws: any | null, connected: boolean) => void;

  /** Optional pre-command guard/hook for `/<name> ...`. Return `false` to abort execution. */
  beforeCommand?: (args: string, ctx: any) => boolean | void;
  /** Optional hook before `stopDaemon` during `/<name> restart` to capture a preferred port. */
  prepareRestart?: (ctx: any) => number | null;
  /** Stop the daemon process (and clean lockfiles if applicable). */
  stopDaemon: (ctx: any) => Promise<void> | void;
  /**
   * Remembers for all sessions that the server was stopped on purpose. While set, no session starts it by itself,
   * but every session still connects once someone starts it. `start` and `restart` clear it.
   */
  stoppedMarker?: StoppedMarker;
  /** Optional hint appended to start/restart failure notifications. */
  startFailureHint?: string;
  /** If true, unknown `/<name> <arg>` shows usage instead of falling through to status. */
  strictCommandUsage?: boolean;

  /** WebSocket endpoint path when connecting (default `"/ws/pi"`). */
  wsPath?: string;
  /** Optional override for the WebSocket target (host/port/path/headers) when separate from the managed UI daemon. */
  getWsTarget?: (
    ctx: any,
    daemonPort: number,
  ) => { url?: string; host?: string; port?: number; path?: string; headers?: Record<string, string> } | null;
  /** Optional outbound serializer applied by `client.send()` before writing to the WebSocket. */
  formatOutbound?: (payload: string | object) => string;

  // ── Tuning & test injection seams ────────────────────────────────
  reconnectDelayMs?: number;
  heartbeatDeadReconnectDelayMs?: number;
  reconnectPollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  restartWaitMs?: number;
  createWebSocket?: (url: string, wsOpts?: Record<string, unknown>) => any;
  probeHealth?: (port: number) => Promise<boolean>;
  waitReady?: (port: number, maxWaitSeconds: number, onLog: (msg: string) => void) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export interface DaemonClient {
  /** Active open WebSocket, or null when disconnected. */
  readonly ws: any;
  /** True while the WebSocket is open and connected. */
  readonly connected: boolean;
  /** True while a connect attempt is in flight. */
  readonly connecting: boolean;
  /** True while this client is spawning and waiting on the daemon. */
  readonly spawning: boolean;
  /** True after `shutdown()` has run. */
  readonly shuttingDown: boolean;
  /** Most recent live ExtensionContext, or null. */
  readonly lastCtx: any;
  /** Update the stored `lastCtx` (e.g. from `session_start`, `agent_end`, event forwarding). */
  setLastCtx: (ctx: any) => void;
  /** Send a raw string or JSON-serializable payload if connected. Returns true if sent. */
  send: (payload: string | object) => boolean;
  /** Ensure the daemon is running and open the `/ws/pi` WebSocket. */
  connect: (ctx: any) => Promise<void>;
  /** Drop any active/in-flight WebSocket and cancel pending reconnect timers (for rebinding). */
  disconnect: () => void;
  /** Handle `/<name> start|stop|restart|status` (already registered on `pi`). */
  handleCommand: (args: string, ctx: any) => Promise<void>;
  /** Programmatically execute a daemon action (shared by `/<name>` and `daemon_manage`). */
  executeAction: DaemonActionExecutor;
  /** Permanently tear down timers, heartbeat, reconnect poller, and WebSocket. */
  shutdown: (event?: any) => void;
}

export interface StoppedMarker {
  isSet: () => boolean;
  /** False when it could not be stored. */
  set: (stopped: boolean) => boolean;
}

export function stoppedMarkerFile(file: string): StoppedMarker {
  return {
    isSet: () => fs.existsSync(file),
    set(stopped) {
      try {
        if (stopped) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, "");
        } else fs.rmSync(file, { force: true });
        return true;
      } catch (error) {
        log.error("daemon_stopped_marker_failed", { file, stopped }, error);
        return false;
      }
    },
  };
}

/**
 * Create a managed daemon client for a pi extension.
 *
 * Owns daemon health probing, spawn/wait deduplication, WebSocket connection state,
 * ping/pong heartbeat, `tool_result` + periodic reconnect, `/<name> start|stop|restart|status`
 * command dispatch, and `session_shutdown` teardown.
 */
export function createDaemonClient<TConnectData = void>(
  pi: ExtensionAPI,
  adapter: DaemonClientAdapter<TConnectData>,
): DaemonClient {
  const debugLog = (msg: string) => adapter.log.debug(msg);
  const reconnectDelayMs = adapter.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  const heartbeatDeadReconnectDelayMs =
    adapter.heartbeatDeadReconnectDelayMs ?? DEFAULT_HEARTBEAT_DEAD_RECONNECT_DELAY_MS;
  const reconnectPollIntervalMs = adapter.reconnectPollIntervalMs ?? DEFAULT_RECONNECT_POLL_INTERVAL_MS;
  const restartWaitMs = adapter.restartWaitMs ?? DEFAULT_RESTART_WAIT_MS;
  const resolveHost = (ctx?: any): string => ((adapter.getHost?.(ctx) ?? adapter.host) || "").trim() || "127.0.0.1";
  const resolveDisplayUrl = (port: number, ctx?: any): string => {
    if (adapter.getDisplayUrl) return adapter.getDisplayUrl(port, ctx);
    const bind = adapter.getBind ? adapter.getBind(ctx) : (adapter.getHost?.(ctx) ?? adapter.host ?? DEFAULT_BIND_ADDRESS);
    return resolveReachableUrl({ bind, port }).url;
  };
  const resolvePort = (ctx?: any): number | undefined => adapter.getPort ? adapter.getPort(ctx) : adapter.port;
  const resolveEnabled = (ctx?: any): boolean => (adapter.isEnabled ? adapter.isEnabled(ctx) : true);
  const resolveRemoteHubMode = (ctx?: any): boolean =>
    Boolean(adapter.isRemoteHubMode?.(ctx) || process.env.PI_WS_REMOTE_URL?.trim());
  const createWs = adapter.createWebSocket ?? defaultCreateWebSocket;
  const unrefSocket = adapter.unrefSocket === true;
  const probeHealth = (port: number, ctx?: any): Promise<boolean> =>
    adapter.probeHealth ? adapter.probeHealth(port) : checkHealth(port, resolveHost(ctx), unrefSocket);
  const waitReady = (port: number, maxWaitSeconds: number, onLog: (msg: string) => void, ctx?: any): Promise<boolean> =>
    adapter.waitReady
      ? adapter.waitReady(port, maxWaitSeconds, onLog)
      : waitForDaemon(port, maxWaitSeconds, onLog, (p) => probeHealth(p, ctx));
  const sleep = adapter.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const shouldConnectCtx = adapter.shouldConnectCtx ?? ((ctx: any) => ctx?.mode === "tui");
  const shouldAutoSpawn = adapter.shouldAutoSpawn ?? (() => true);

  let activeSocket: any = null;
  let ws: any = null;
  let connected = false;
  let connecting = false;
  let spawning = false;
  let inFlightSpawn: Promise<number | null> | null = null;
  let shuttingDown = false;
  let connectGen = 0;
  let lastCtx: any = null;
  let pendingConnectCtx: any = null;
  let cleanupHeartbeat: (() => void) | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function clearHeartbeat(): void {
    if (cleanupHeartbeat) {
      cleanupHeartbeat();
      cleanupHeartbeat = null;
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect(delayMs: number): void {
    if (shuttingDown) return;
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (lastCtx && !shuttingDown) void connect(lastCtx);
    }, delayMs);
    if (typeof (reconnectTimer as any).unref === "function") (reconnectTimer as any).unref();
  }

  /** Intentionally drop any active/pending socket and invalidate in-flight connect/spawn attempts. */
  function disconnect(): void {
    connectGen++;
    pendingConnectCtx = null;
    inFlightSpawn = null;
    spawning = false;
    clearReconnectTimer();
    clearHeartbeat();
    const prev = activeSocket;
    activeSocket = null;
    ws = null;
    connected = false;
    connecting = false;
    if (prev) {
      try {
        if (prev.readyState === 0 && typeof prev.terminate === "function") prev.terminate();
        else prev.close();
      } catch {}
    }
  }

  async function findRunningPort(ctx: any): Promise<number | null> {
    if (adapter.findRunningPort) return adapter.findRunningPort(ctx);
    const configured = resolvePort(ctx);
    if (configured === undefined) return null;
    return (await probeHealth(configured, ctx)) ? configured : null;
  }

  function getStatusPort(ctx: any): number | null {
    if (adapter.getStatusPort) return adapter.getStatusPort(ctx);
    return resolvePort(ctx) ?? null;
  }

  /**
   * Ensure the daemon is running: probe health, deduplicate concurrent in-process spawns,
   * acquire any cross-process spawn lock, spawn, and wait for `/api/health`.
   */
  async function ensureDaemonRunning(
    ctx: any,
    myGen: number,
  ): Promise<{ port: number | null; retryAfterMs?: number }> {
    const isSuperseded = () => shuttingDown || myGen !== connectGen;
    if (adapter.canConnect && !adapter.canConnect(ctx)) {
      adapter.log.debug("connect skipped — adapter precondition not ready");
      return { port: null };
    }

    const livePort = await findRunningPort(ctx);
    if (isSuperseded()) return { port: null };
    adapter.log.debug(`daemon health probe: ${livePort !== null ? `running on ${livePort}` : "not running"}`);
    if (livePort !== null) {
      adapter.onPortResolved?.(livePort, ctx);
      return { port: livePort };
    }

    if (adapter.stoppedMarker?.isSet()) {
      adapter.log.debug("auto-spawn skipped — stopped by the user");
      return { port: null };
    }

    if (resolveRemoteHubMode(ctx) || !shouldAutoSpawn(ctx)) {
      adapter.log.debug("auto-spawn skipped — adapter declined spawn for ctx", { mode: ctx?.mode });
      return { port: null };
    }

    if (inFlightSpawn) {
      adapter.log.debug("daemon already spawning, awaiting in-flight startup...");
      const port = await inFlightSpawn;
      if (isSuperseded()) return { port: null };
      return { port };
    }

    let lock: SpawnLockResult = { acquired: true, release: () => {} };
    if (adapter.acquireSpawnLock) {
      lock = await adapter.acquireSpawnLock(ctx);
      if (isSuperseded()) {
        if (lock.acquired) lock.release();
        return { port: null };
      }
      if (!lock.acquired) {
        if (lock.port) adapter.onPortResolved?.(lock.port, ctx);
        return { port: lock.port ?? null, retryAfterMs: lock.retryAfterMs };
      }
    }

    // Another session can stop the server while this one waits for the lock.
    if (adapter.stoppedMarker?.isSet()) {
      lock.release();
      return { port: null };
    }

    let spawnPromise: Promise<number | null> | null = null;
    spawnPromise = (async (): Promise<number | null> => {
      spawning = true;
      try {
        adapter.log.debug("spawning daemon...");
        const port = await adapter.spawn(ctx, { mode: "connect" });
        if (!port || isSuperseded()) return null;
        const ready = await waitReady(port, adapter.getStartupTimeoutSeconds(ctx), debugLog, ctx);
        if (!ready || isSuperseded()) return null;
        adapter.onPortResolved?.(port, ctx);
        return port;
      } finally {
        if (inFlightSpawn === spawnPromise) {
          spawning = false;
          inFlightSpawn = null;
        }
        lock.release();
      }
    })();

    inFlightSpawn = spawnPromise;
    const port = await spawnPromise;
    if (isSuperseded()) return { port: null };
    return { port };
  }

  function finishAbortedConnect(abortedCtx: any, myGen: number): boolean {
    if (myGen !== connectGen) return false;
    connecting = false;
    const nextCtx = pendingConnectCtx;
    pendingConnectCtx = null;
    if (nextCtx && nextCtx !== abortedCtx && !shuttingDown && !connected && isLiveExtensionCtx(nextCtx)) {
      adapter.log.debug("retrying connect with newer session ctx");
      void connect(nextCtx);
      return true;
    }
    return false;
  }

  function send(payload: string | object): boolean {
    if (!ws || !connected) return false;
    try {
      const raw = adapter.formatOutbound
        ? adapter.formatOutbound(payload)
        : typeof payload === "string"
          ? payload
          : JSON.stringify(payload);
      ws.send(raw);
      return true;
    } catch (e: any) {
      adapter.log.debug("ws_send_error", { error: e?.message ?? String(e) });
      return false;
    }
  }

  async function connect(ctx: any, knownReadyPort?: number): Promise<void> {
    if (resolveRemoteHubMode(ctx) && adapter.allowRemoteHubConnect !== true) {
      adapter.log.info("daemon_connect_skipped_remote_hub_mode", { daemon: adapter.name });
      return;
    }
    if (connected || shuttingDown || !resolveEnabled(ctx)) return;
    if (!isLiveExtensionCtx(ctx)) {
      adapter.log.debug("connect() skipped — stale ctx");
      return;
    }
    lastCtx = ctx;
    if (connecting) {
      // Remember the newest live ctx so if the in-flight connect aborts (e.g. old ctx
      // became stale on session switch during daemon startup), we retry immediately
      // instead of waiting for the 15s reconnect poller.
      pendingConnectCtx = ctx;
      adapter.log.debug("connect() queued newer ctx while connect in flight");
      return;
    }
    adapter.log.debug(
      `connect() called, connected=${connected}, connecting=${connecting}, shuttingDown=${shuttingDown}`,
    );
    connecting = true;
    pendingConnectCtx = null;
    const myGen = ++connectGen;

    try {
      const ensured = knownReadyPort !== undefined
        ? { port: knownReadyPort }
        : await ensureDaemonRunning(ctx, myGen);
      if (shuttingDown || myGen !== connectGen || !isLiveExtensionCtx(ctx)) {
        finishAbortedConnect(ctx, myGen);
        return;
      }
      if (ensured.port === null) {
        const retried = finishAbortedConnect(ctx, myGen);
        if (!retried && ensured.retryAfterMs !== undefined && !shuttingDown) {
          if (!isLiveExtensionCtx(lastCtx) && isLiveExtensionCtx(ctx)) lastCtx = ctx;
          scheduleReconnect(ensured.retryAfterMs);
        }
        return;
      }
      const port = ensured.port;

      let connectData: TConnectData | undefined;
      if (adapter.beforeOpen) {
        const prep = await adapter.beforeOpen(ctx, port);
        if (prep?.abort || shuttingDown || myGen !== connectGen || !isLiveExtensionCtx(ctx)) {
          finishAbortedConnect(ctx, myGen);
          return;
        }
        connectData = prep?.data;
      }

      // If a newer session ctx arrived during startup/prep, switch to it right away
      // instead of opening a socket registered to the superseded ctx.
      if (pendingConnectCtx && pendingConnectCtx !== ctx && isLiveExtensionCtx(pendingConnectCtx)) {
        finishAbortedConnect(ctx, myGen);
        return;
      }

      const activeHost = resolveHost(ctx);
      const customTarget = adapter.getWsTarget?.(ctx, port) ?? null;
      const wsPath = customTarget?.path ?? adapter.wsPath ?? "/ws/pi";
      const wsUrl =
        customTarget?.url ??
        `ws://${formatHostForUrl(customTarget?.host ?? activeHost)}:${customTarget?.port ?? port}${wsPath}`;
      const wsOpts = customTarget?.headers ? { headers: customTarget.headers } : undefined;
      adapter.log.debug(`connecting WebSocket to ${wsUrl}...`);
      const wsClient = wsOpts ? createWs(wsUrl, wsOpts) : createWs(wsUrl);
      if (unrefSocket) {
        // Unref the underlying socket BEFORE TCP handshake completes so a blackholed/stale
        // PI_PIDASH_HOST can never keep a finished json/print subagent alive until connect timeout.
        try { wsClient?._socket?.unref?.(); } catch {}
        try { wsClient?._req?.socket?.unref?.(); } catch {}
        try { wsClient?._req?.on?.("socket", (sock: any) => sock?.unref?.()); } catch {}
      }
      activeSocket = wsClient;

      wsClient.on("open", () => {
        if (unrefSocket) {
          try { wsClient?._socket?.unref?.(); } catch {}
        }
        if (shuttingDown || activeSocket !== wsClient) {
          try { wsClient.close(); } catch {}
          return;
        }
        const supersededByNewCtx =
          Boolean(pendingConnectCtx && pendingConnectCtx !== ctx && isLiveExtensionCtx(pendingConnectCtx));
        if (supersededByNewCtx || !isLiveExtensionCtx(ctx)) {
          adapter.log.debug("WebSocket opened for superseded or stale ctx — closing and retrying");
          activeSocket = null;
          try { wsClient.close(); } catch {}
          finishAbortedConnect(ctx, myGen);
          return;
        }
        adapter.log.debug("WebSocket connected");
        ws = wsClient;
        connected = true;
        connecting = false;
        pendingConnectCtx = null;

        try {
          adapter.onOpen(wsClient, ctx, port, connectData);
        } catch (err: any) {
          adapter.log.debug(`onOpen error (likely stale ctx): ${err?.message ?? err}`);
        }

        clearHeartbeat();
        cleanupHeartbeat = setupHeartbeat({
          ws: wsClient,
          intervalMs: adapter.heartbeatIntervalMs,
          log: debugLog,
          onDead: () => {
            if (activeSocket !== wsClient) return;
            activeSocket = null;
            ws = null;
            connected = false;
            connecting = false;
            clearHeartbeat();
            adapter.onDisconnect?.();
            if (!shuttingDown) {
              scheduleReconnect(heartbeatDeadReconnectDelayMs);
            }
          },
        });
      });

      wsClient.on("message", (data: Buffer) => {
        try {
          const result = adapter.onMessage(data, wsClient);
          if (result && typeof (result as Promise<void>).catch === "function") {
            (result as Promise<void>).catch((e: any) => {
              adapter.log.debug(`message handler error: ${e?.message ?? e}`);
            });
          }
        } catch (e: any) {
          adapter.log.debug(`message handler error: ${e?.message ?? e}`);
        }
      });

      wsClient.on("close", (code?: number, reason?: Buffer) => {
        adapter.log.debug(
          `WebSocket closed: code=${code ?? "none"} reason=${reason?.toString() || "none"}`,
        );
        if (activeSocket !== wsClient) return;
        activeSocket = null;
        ws = null;
        connected = false;
        clearHeartbeat();
        adapter.onDisconnect?.();
        const retried = finishAbortedConnect(ctx, myGen);
        if (!retried && !shuttingDown) {
          scheduleReconnect(reconnectDelayMs);
        }
      });

      wsClient.on("error", (e: Error) => {
        adapter.log.debug(`WebSocket error: ${e?.message ?? e}`);
      });
    } catch (e: any) {
      adapter.log.debug(`connect error: ${e?.message ?? e}`);
      if (myGen === connectGen) {
        activeSocket = null;
        finishAbortedConnect(ctx, myGen);
      }
    }
  }

  async function executeAction(
    action: DaemonAction,
    ctx: any,
    opts?: { notifyProgress?: boolean; fromSettings?: boolean },
  ): Promise<DaemonActionResult> {
    if (adapter.beforeCommand?.(action, ctx) === false) {
      return {
        ok: false,
        abortedByGuard: true,
        text: `${adapter.name} is unavailable in the current mode.`,
      };
    }

    if (resolveRemoteHubMode(ctx)) {
      // Both stop a leftover local daemon. The session stays connected: the hub still needs its data.
      if (action === "stop") {
        await adapter.stopDaemon(ctx);
        return {
          ok: true,
          running: false,
          connected: false,
          disabled: true,
          text: `${adapter.name} server stopped (remote_hub_mode)`,
        };
      }
      if (action === "restart") {
        await adapter.stopDaemon(ctx);
        adapter.log.info("daemon_action_skipped_remote_hub_mode", { daemon: adapter.name, action });
        return {
          ok: false,
          running: false,
          connected: false,
          disabled: true,
          text: `${adapter.name}: stopped any lingering local daemon; "restart" is disabled in remote_hub_mode (connected to remote pi-ws-server hub).`,
        };
      }
      adapter.log.info("daemon_action_skipped_remote_hub_mode", { daemon: adapter.name, action });
      if (action === "status") {
        return {
          ok: true,
          running: false,
          connected: false,
          disabled: true,
          text: `${adapter.name}: disabled (remote_hub_mode — connected to remote pi-ws-server hub; local daemons are not spawned).`,
        };
      }
      return {
        ok: false,
        running: false,
        connected: false,
        disabled: true,
        text: `${adapter.name}: "${action}" skipped in remote_hub_mode (connected to remote pi-ws-server hub; local daemons are disabled).`,
      };
    }

    const hint = adapter.startFailureHint ?? "";
    const notifyProgress = opts?.notifyProgress === true;

    if (opts?.fromSettings && action === "restart" && adapter.stoppedMarker?.isSet()) {
      return { ok: true, running: false, connected: false, text: `${adapter.name} stays stopped. /${adapter.name} start uses the new settings` };
    }
    let staysOff = false;
    if (action === "stop") staysOff = !opts?.fromSettings && adapter.stoppedMarker?.set(true) === true;
    else if (action !== "status") adapter.stoppedMarker?.set(false);

    if (action === "stop") {
      disconnect();
      await adapter.stopDaemon(ctx);
      if (ctx?.hasUI) {
        ctx.ui.setStatus(adapter.statusKey, undefined);
      }
      return { ok: true, running: false, connected: false, text: `${adapter.name} server stopped${staysOff ? `. It stays off until /${adapter.name} start` : ""}` };
    }

    if (action === "start") {
      const livePort = await findRunningPort(ctx);
      if (livePort !== null) {
        adapter.onPortResolved?.(livePort, ctx);
        if (!connected) void connect(ctx, livePort);
        return {
          ok: true,
          port: livePort,
          running: true,
          connected,
          text: `${adapter.name} already running at ${resolveDisplayUrl(livePort, ctx)}`,
        };
      }
      const port = await adapter.spawn(ctx, { mode: "start", preferredPort: null });
      if (notifyProgress && ctx?.hasUI) ctx.ui.notify(`Starting ${adapter.name} server...`, "info");
      if (port && await waitReady(port, adapter.getStartupTimeoutSeconds(ctx), debugLog, ctx)) {
        adapter.onPortResolved?.(port, ctx);
        void connect(ctx, port);
        return {
          ok: true,
          port,
          running: true,
          connected,
          text: `${adapter.name} started at ${resolveDisplayUrl(port, ctx)}`,
        };
      }
      return {
        ok: false,
        port,
        running: false,
        connected,
        text: `${adapter.name} failed to start${hint}`,
      };
    }

    if (action === "restart") {
      disconnect();
      const preferredPort = adapter.prepareRestart?.(ctx) ?? null;
      await adapter.stopDaemon(ctx);
      await sleep(restartWaitMs);
      const port = await adapter.spawn(ctx, { mode: "restart", preferredPort });
      if (notifyProgress && ctx?.hasUI) ctx.ui.notify(`Restarting ${adapter.name} server...`, "info");
      if (port && await waitReady(port, adapter.getStartupTimeoutSeconds(ctx), debugLog, ctx)) {
        adapter.onPortResolved?.(port, ctx);
        void connect(ctx, port);
        return {
          ok: true,
          port,
          running: true,
          connected,
          text: `${adapter.name} restarted at ${resolveDisplayUrl(port, ctx)}`,
        };
      }
      return {
        ok: false,
        port,
        running: false,
        connected,
        text: `${adapter.name} failed to restart${hint}`,
      };
    }

    const statusPort = getStatusPort(ctx);
    const running = statusPort ? await probeHealth(statusPort, ctx) : false;
    let msg = `Server: ${running ? "running" : "stopped"}\nPort: ${statusPort || "(none)"}\n`;
    msg += `Extension: ${connected ? "connected" : "disconnected"}`;
    if (statusPort) msg += `\nURL: ${resolveDisplayUrl(statusPort, ctx)}`;
    return { ok: true, port: statusPort, running, connected, text: msg };
  }

  async function handleCommand(args: string, ctx: any): Promise<void> {
    const cmd = (args || "").trim().toLowerCase();
    const validActions: DaemonAction[] = ["stop", "start", "restart", "status"];
    let action: DaemonAction | null = null;
    if (validActions.includes(cmd as DaemonAction)) {
      action = cmd as DaemonAction;
    } else if (cmd === "" || !adapter.strictCommandUsage) {
      action = "status";
    }

    if (!action) {
      if (adapter.beforeCommand?.(args, ctx) === false) return;
      if (ctx?.hasUI) ctx.ui.notify(`Usage: /${adapter.name} start|stop|restart|status`, "info");
      return;
    }

    const res = await executeAction(action, ctx, { notifyProgress: true });
    if (res.abortedByGuard) return;
    if (ctx?.hasUI) {
      ctx.ui.notify(res.text, res.ok ? "info" : "warning");
    }
  }

  registerDaemonCommand(
    pi,
    adapter.name,
    (ctx) => resolveEnabled(ctx),
    adapter.settingKey,
    handleCommand,
    executeAction,
  );

  // Reconnect fallback on tool_result (/reload recovery)
  pi.on("tool_result", (_event, ctx) => {
    if (!connected && !shuttingDown && isLiveExtensionCtx(ctx) && shouldConnectCtx(ctx)) {
      void connect(ctx);
    }
  });

  // Periodic reconnect poller
  const reconnectPoller = setInterval(() => {
    if (connected || connecting || shuttingDown) return;
    if (!isLiveExtensionCtx(lastCtx)) {
      if (lastCtx) {
        adapter.log.debug("reconnect poller skipped — stale ctx");
        lastCtx = null;
      }
      return;
    }
    if (shouldConnectCtx(lastCtx)) void connect(lastCtx);
  }, reconnectPollIntervalMs);
  if (typeof reconnectPoller.unref === "function") reconnectPoller.unref();

  function shutdown(event?: any): void {
    if (shuttingDown) return;
    try {
      adapter.onBeforeShutdown?.(event, ws, connected);
    } catch (e: any) {
      adapter.log.debug("onBeforeShutdown error", { error: e?.message ?? String(e) });
    }
    shuttingDown = true;
    clearInterval(reconnectPoller);
    disconnect();
  }

  pi.on("session_shutdown", (event) => { shutdown(event); });

  return {
    get ws() { return ws; },
    get connected() { return connected; },
    get connecting() { return connecting; },
    get spawning() { return spawning; },
    get shuttingDown() { return shuttingDown; },
    get lastCtx() { return lastCtx; },
    setLastCtx(ctx: any) { lastCtx = ctx; },
    send,
    connect,
    disconnect,
    handleCommand,
    executeAction,
    shutdown,
  };
}
