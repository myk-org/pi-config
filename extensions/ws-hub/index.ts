/**
 * WS Hub Extension for pi (`pi-ws-server` lifecycle & peer client).
 *
 * Manages the dedicated `pi-ws-server` control-plane daemon (`/pi-ws [status|start|stop|restart]`
 * and `daemon_manage(name="pi-ws")`) and registers this pi session as a live `/ws/peer`.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getGitBranch,
  killDaemon,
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
import { hasInteractiveTui, isHeadlessChildSession } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import { shouldSkipOneshotRegister } from "../shared/oneshot.js";
import { createWsHubClient, type WsHubClient, type WsHubRpcHandler } from "../shared/ws-hub-client.js";
import {
  DEFAULT_PI_WS_PORT,
  WS_HUB_PROTOCOL_VERSION,
  isValidWsHubDomain,
  type WsHubDomain,
} from "../shared/ws-hub-protocol.js";
import { getSetting } from "../orchestrator/project-settings.js";
import { tryResolveMainCheckoutRoot } from "../orchestrator/utils.js";

const log = createLogger("ws-hub");

const HEALTH_PROBE_TIMEOUT_MS = 1500;
const STARTUP_WAIT_SECONDS = 10;

export interface PiWsLockInfo {
  pid: number;
  port: number;
  bind?: string;
  startedAt?: string;
  protocolVersion?: number;
}

export interface PiWsHealthInfo {
  ok: boolean;
  status: string;
  port: number;
  bind: string;
  pid: number | null;
  sessions: number;
  peers: number;
  clients: number;
  domains: string[];
  protocolVersion: number;
}

function resolveLockfilePath(): string {
  const envPath = process.env.PI_WS_LOCKFILE?.trim();
  if (envPath) return envPath;
  return path.join(os.homedir(), ".pi", "pi-ws-server.lock");
}

function resolveLogFilePath(): string {
  const dir = path.join(os.homedir(), ".pi", "logs", "pi-ws-server");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return path.join(dir, "daemon.log");
}

function readLockfile(lockfilePath: string): PiWsLockInfo | null {
  try {
    const st = fs.lstatSync(lockfilePath);
    if (!st.isFile() || st.size > 4096) return null;
    const raw = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const pid = Number(raw.pid);
    const port = Number(raw.port);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    return {
      pid,
      port,
      bind: typeof raw.bind === "string" && raw.bind ? raw.bind : undefined,
      startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined,
      protocolVersion: typeof raw.protocolVersion === "number" ? raw.protocolVersion : undefined,
    };
  } catch {
    return null;
  }
}

function probePiWsHealth(port: number, host = "127.0.0.1"): Promise<PiWsHealthInfo | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: PiWsHealthInfo | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      { hostname: host, port, path: "/api/health", method: "GET", timeout: HEALTH_PROBE_TIMEOUT_MS },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 16_384) body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (
              res.statusCode === 200 &&
              parsed &&
              typeof parsed === "object" &&
              parsed.service === "pi-ws-server" &&
              parsed.status === "ok"
            ) {
              finish({
                ok: true,
                status: parsed.status,
                port: Number.isInteger(parsed.port) ? parsed.port : port,
                bind: typeof parsed.bind === "string" && parsed.bind ? parsed.bind : DEFAULT_BIND_ADDRESS,
                pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
                sessions: typeof parsed.sessions === "number" ? parsed.sessions : 0,
                peers: typeof parsed.peers === "number" ? parsed.peers : 0,
                clients: typeof parsed.clients === "number" ? parsed.clients : 0,
                domains: Array.isArray(parsed.domains) ? parsed.domains.map(String) : [],
                protocolVersion:
                  typeof parsed.protocolVersion === "number" ? parsed.protocolVersion : WS_HUB_PROTOCOL_VERSION,
              });
              return;
            }
          } catch {}
          finish(null);
        });
      },
    );
    req.on("socket", (sock) => sock.unref?.());
    req.on("error", () => finish(null));
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.end();
  });
}

function resolveConfiguredPort(cwd: string): number {
  const envPort = Number.parseInt((process.env.PI_WS_PORT || "").trim(), 10);
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) {
    return envPort;
  }
  const raw = getSetting(cwd, "pi_ws_port");
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw;
  }
  return DEFAULT_PI_WS_PORT;
}

function resolveConfiguredBind(cwd: string): string {
  const envHost = (process.env.PI_WS_HOST || "").trim();
  if (envHost) return envHost;
  const raw = getSetting(cwd, "pi_ws_bind");
  const parsed = parseBindAddress(raw);
  return parsed ?? DEFAULT_BIND_ADDRESS;
}

function resolvePeerProject(cwd: string): string {
  const repoRoot = tryResolveMainCheckoutRoot(cwd) ?? cwd;
  const base = path.basename(repoRoot) || "pi";
  const peerProject = (process.env.PI_PEER_PROJECT || "").trim();
  if (process.env.PI_COMS_CONTAINER_NAME && peerProject && base === "workspace") {
    const seg = peerProject.split("__").filter(Boolean).pop();
    if (seg) return seg;
  }
  return base;
}

function stopPiWsProcess(lockfilePath: string, healthPid: number | null): void {
  const lock = readLockfile(lockfilePath);
  const targetPid = healthPid ?? lock?.pid ?? null;
  if (targetPid && targetPid > 0) {
    try {
      process.kill(targetPid, "SIGTERM");
      log.info("pi_ws_sent_sigterm", { pid: targetPid });
      return;
    } catch (err: any) {
      if (err?.code !== "ESRCH") {
        log.warn("pi_ws_kill_pid_failed", { pid: targetPid, error: err?.message ?? String(err) });
      }
    }
  }
  killDaemon("scripts/pi-ws-server.ts", (msg) => log.debug("pi_ws_kill_fallback", { msg }));
}

export default function (pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  if (shouldSkipOneshotRegister(log)) return;

  const lockfilePath = resolveLockfilePath();
  let client: WsHubClient | null = null;
  let activeSessionId: string | null = null;
  let lastCtx: any = null;
  let disposed = false;

  const registeredRpcs = new Map<string, { domain: WsHubDomain; method: string; handler: WsHubRpcHandler }>();
  const registeredCapabilities = new Set<WsHubDomain>(["session"]);

  function currentCapabilities(): WsHubDomain[] {
    return Array.from(registeredCapabilities);
  }

  function registerExtensionRpc(domain: WsHubDomain, method: string, handler: WsHubRpcHandler): void {
    const key = `${domain}:${method}`;
    registeredRpcs.set(key, { domain, method, handler });
    const addedCap = !registeredCapabilities.has(domain);
    registeredCapabilities.add(domain);
    if (client) {
      client.handleRpc(domain, method, handler);
      if (addedCap) {
        client.updateSession({ capabilities: currentCapabilities() });
      }
    }
  }

  try {
    pi.events?.on("ws-hub:register-rpc", (data: unknown) => {
      if (!data || typeof data !== "object") return;
      const { domain, method, handler } = data as {
        domain?: unknown;
        method?: unknown;
        handler?: unknown;
      };
      if (!isValidWsHubDomain(domain) || typeof method !== "string" || !method || typeof handler !== "function") {
        return;
      }
      registerExtensionRpc(domain, method, handler as WsHubRpcHandler);
    });

    pi.events?.on("ws-hub:emit-event", (data: unknown) => {
      if (!client?.isConnected() || !data || typeof data !== "object") return;
      const { domain, event, payload } = data as {
        domain?: unknown;
        event?: unknown;
        payload?: unknown;
      };
      if (!isValidWsHubDomain(domain) || typeof event !== "string" || !event) return;
      client.send({
        type: "event",
        domain,
        event,
        ...(activeSessionId ? { sessionId: activeSessionId } : {}),
        ...(payload !== undefined ? { payload } : {}),
        ts: new Date().toISOString(),
      });
    });

    pi.events?.emit("ws-hub:request-handlers", {});
  } catch (err: any) {
    log.debug("pi_ws_event_bus_init_failed", { error: err?.message ?? String(err) });
  }

  function currentCwd(ctx?: any): string {
    return (typeof ctx?.cwd === "string" && ctx.cwd) || process.cwd();
  }

  async function detectRunning(cwd: string): Promise<{ health: PiWsHealthInfo; probeHost: string } | null> {
    const configuredPort = resolveConfiguredPort(cwd);
    const configuredBind = resolveConfiguredBind(cwd);
    const configuredHost = resolveLocalProbeHost(configuredBind);
    const lock = readLockfile(lockfilePath);
    if (lock) {
      const lockHost = resolveLocalProbeHost(lock.bind ?? configuredBind);
      const h = await probePiWsHealth(lock.port, lockHost);
      if (h?.ok) return { health: h, probeHost: lockHost };
    }
    if (!lock || lock.port !== configuredPort) {
      const h = await probePiWsHealth(configuredPort, configuredHost);
      if (h?.ok) return { health: h, probeHost: configuredHost };
    }
    return null;
  }

  function disconnectClient(): void {
    activeSessionId = null;
    if (client) {
      client.close();
      client = null;
    }
  }

  function connectPeer(ctx: any, port: number, bind: string): void {
    if (disposed) return;
    disconnectClient();
    const cwd = currentCwd(ctx);
    const project = resolvePeerProject(cwd);
    const sessionId =
      (typeof ctx?.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : null) ||
      process.env.PI_SESSION_ID ||
      crypto.randomUUID();
    activeSessionId = sessionId;
    const explicitHost = (process.env.PI_WS_HOST || "").trim();
    const probeHost = explicitHost || resolveLocalProbeHost(bind);
    const url = `ws://${formatHostForUrl(probeHost)}:${port}/ws/peer`;
    const modelId = typeof ctx?.model?.id === "string" ? ctx.model.id : undefined;
    const branch = getGitBranch(cwd) || undefined;
    const cname = (process.env.PI_PEER_CNAME || "").trim() || undefined;
    const purpose = (process.env.PI_PEER_PURPOSE || "").trim() || undefined;
    const isPodman = Boolean((process.env.PI_COMS_CONTAINER_NAME || "").trim());
    const isSupervised = process.env.PI_COMS_SUPERVISED_PEER === "1";

    client = createWsHubClient({
      url,
      token: process.env.PI_WS_TOKEN?.trim() || undefined,
      hello: {
        sessionId,
        project,
        cwd,
        ...(cname ? { cname } : {}),
        ...(purpose ? { purpose } : {}),
        machine: os.hostname(),
        backend: isPodman ? "podman" : "native",
        supervised: isSupervised,
        pid: process.pid,
        ...(branch ? { branch } : {}),
        ...(modelId ? { model: modelId } : {}),
        capabilities: currentCapabilities(),
      },
      reconnect: true,
    });
    for (const { domain, method, handler } of registeredRpcs.values()) {
      client.handleRpc(domain, method, handler);
    }
    client.onWelcome((w) => {
      log.info("pi_ws_peer_connected", { serverId: w.serverId, sessionId: w.sessionId, port, bind });
    });
    client.connect();
  }

  async function ensureRunningAndConnect(ctx: any, allowSpawn: boolean): Promise<PiWsHealthInfo | null> {
    const cwd = currentCwd(ctx);
    const detected = await detectRunning(cwd);
    if (detected) {
      connectPeer(ctx, detected.health.port, detected.health.bind);
      return detected.health;
    }
    if (!allowSpawn) {
      // Non-spawning peers (e.g. supervised RPC peers) still arm a reconnecting client
      // so they attach automatically if `pi-ws-server` starts moments later.
      connectPeer(ctx, resolveConfiguredPort(cwd), resolveConfiguredBind(cwd));
      return null;
    }

    const port = resolveConfiguredPort(cwd);
    const bind = resolveConfiguredBind(cwd);
    const probeHost = resolveLocalProbeHost(bind);

    spawnDaemon({
      serverScript: "pi-ws-server.ts",
      logFile: resolveLogFilePath(),
      env: {
        PI_WS_PORT: String(port),
        PI_WS_BIND: bind,
        PI_WS_LOCKFILE: lockfilePath,
      },
      log: (msg) => log.debug("pi_ws_spawn", { msg }),
    });

    const ready = await waitForDaemon(
      port,
      STARTUP_WAIT_SECONDS,
      (msg) => log.debug("pi_ws_wait", { msg }),
      async (p) => Boolean(await probePiWsHealth(p, probeHost)),
    );
    if (!ready) {
      log.warn("pi_ws_start_timeout", { port, bind });
      return null;
    }

    const health = await probePiWsHealth(port, probeHost);
    if (health) {
      connectPeer(ctx, health.port, health.bind);
    }
    return health;
  }

  const executeAction = async (
    action: DaemonAction,
    ctx: any,
    opts?: { notifyProgress?: boolean },
  ): Promise<DaemonActionResult> => {
    const cwd = currentCwd(ctx ?? lastCtx);
    const notify = (text: string, level: "info" | "warning" | "error" = "info") => {
      if (opts?.notifyProgress !== false && ctx?.hasUI) {
        ctx.ui.notify(text, level);
      }
    };

    if (action === "status") {
      const detected = await detectRunning(cwd);
      if (!detected) {
        const port = resolveConfiguredPort(cwd);
        const bind = resolveConfiguredBind(cwd);
        const text = `pi-ws-server is stopped (configured: ${bind}:${port}).`;
        return { ok: true, running: false, connected: false, port: null, text };
      }
      const h = detected.health;
      const url = resolveReachableUrl({ bind: h.bind, port: h.port }).url;
      const text = `pi-ws-server is running at ${url} (bind ${h.bind}, pid ${h.pid ?? "?"}, sessions=${h.sessions}, peers=${h.peers}, clients=${h.clients}, connected=${Boolean(client?.isConnected())}).`;
      return {
        ok: true,
        running: true,
        connected: Boolean(client?.isConnected()),
        port: h.port,
        text,
      };
    }

    if (action === "stop") {
      disconnectClient();
      const detected = await detectRunning(cwd);
      stopPiWsProcess(lockfilePath, detected?.health.pid ?? null);
      const text = "pi-ws-server stopped.";
      notify(text, "info");
      return { ok: true, running: false, connected: false, port: null, text };
    }

    if (action === "restart") {
      disconnectClient();
      const detected = await detectRunning(cwd);
      stopPiWsProcess(lockfilePath, detected?.health.pid ?? null);
      await new Promise((r) => setTimeout(r, 400));
      const health = await ensureRunningAndConnect(ctx ?? lastCtx, true);
      if (!health) {
        const text = "Failed to restart pi-ws-server.";
        notify(text, "error");
        return { ok: false, running: false, connected: false, port: null, text };
      }
      const url = resolveReachableUrl({ bind: health.bind, port: health.port }).url;
      const text = `pi-ws-server restarted at ${url} (bind ${health.bind}, pid ${health.pid ?? "?"}).`;
      notify(text, "info");
      return { ok: true, running: true, connected: Boolean(client?.isConnected()), port: health.port, text };
    }

    // action === "start"
    const health = await ensureRunningAndConnect(ctx ?? lastCtx, true);
    if (!health) {
      const text = "Failed to start pi-ws-server.";
      notify(text, "error");
      return { ok: false, running: false, connected: false, port: null, text };
    }
    const url = resolveReachableUrl({ bind: health.bind, port: health.port }).url;
    const text = `pi-ws-server running at ${url} (bind ${health.bind}, pid ${health.pid ?? "?"}).`;
    notify(text, "info");
    return { ok: true, running: true, connected: Boolean(client?.isConnected()), port: health.port, text };
  };

  registerDaemonCommand(
    pi,
    "pi-ws",
    true,
    "pi_ws_enable",
    async (args, ctx) => {
      const raw = (args || "").trim().toLowerCase();
      const action: DaemonAction =
        raw === "start" || raw === "stop" || raw === "restart" || raw === "status" ? raw : "status";
      const res = await executeAction(action, ctx, { notifyProgress: false });
      if (ctx?.hasUI) {
        ctx.ui.notify(res.text, res.ok ? "info" : "error");
      }
    },
    executeAction,
  );

  const unsubSettings = subscribeDaemonSettingsChanged(
    pi,
    new Set(["pi_ws_port", "pi_ws_bind"]),
    async () => {
      if (disposed || !lastCtx) return;
      await executeAction("restart", lastCtx, { notifyProgress: false });
    },
    { isDisposed: () => disposed, getCtx: () => lastCtx },
  );

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    const canSpawn = !isHeadlessChildSession() && hasInteractiveTui(ctx);
    try {
      await ensureRunningAndConnect(ctx, canSpawn);
    } catch (err: any) {
      log.warn("pi_ws_session_start_failed", { error: err?.message ?? String(err) });
    }
  });

  pi.on("model_select", (event: any, ctx: any) => {
    lastCtx = ctx;
    const modelId = typeof event?.model?.id === "string" ? event.model.id : typeof ctx?.model?.id === "string" ? ctx.model.id : undefined;
    if (modelId && client) {
      client.updateSession({ model: modelId });
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    lastCtx = ctx;
    if (client) {
      const branch = getGitBranch(currentCwd(ctx)) || undefined;
      client.updateSession({ status: "working", ...(branch ? { branch } : {}) });
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    lastCtx = ctx;
    if (client) {
      const branch = getGitBranch(currentCwd(ctx)) || undefined;
      client.updateSession({ status: "idle", ...(branch ? { branch } : {}) });
    }
  });

  pi.on("session_shutdown", () => {
    disposed = true;
    unsubSettings();
    disconnectClient();
  });
}
