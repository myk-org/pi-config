#!/usr/bin/env node
/**
 * `pi-ws-server` — Dedicated zero-UI control-plane WebSocket & HTTP hub daemon.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BIND_ADDRESS,
  extractHostnameFromHostHeader,
  isAllowedDaemonOrigin,
  isLocalHostClient,
  isLoopbackBindAddress,
  isValidDaemonHostHeader,
  parseBindAddress,
  resolveLocalProbeHost,
} from "../extensions/shared/lan-host.ts";
import { RUNNING_VERSION } from "../extensions/shared/daemon-version.ts";
import { runDailyLogSweep } from "../extensions/shared/log-retention.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import { getSetting } from "../extensions/orchestrator/project-settings.ts";
import { readPidiffLock } from "../extensions/pidiff/lockfile.ts";
import { normalizePeerPlacementPreference, type RemoteMachineRecord } from "../extensions/shared/remote-machines.ts";
import {
  rexCopyToRemote,
  startRexForwardShare,
  type RexDeps,
  type RexForwardHandle,
  type StartRexForwardOptions,
} from "../extensions/shared/rex-remote.ts";
import { WS_HUB_ENDPOINT_OVERRIDE_FILENAME } from "../extensions/shared/ws-hub-client.ts";
import {
  DEFAULT_PI_WS_PORT,
  MAX_WS_HUB_FRAME_BYTES,
  WS_HUB_PROTOCOL_VERSION,
  isValidSessionId,
  type WsHubRole,
  WS_HUB_LOGINS_PATH,
  WS_HUB_MEMORY_PATH,
  isPeerAuthorizedComsHttpRoute,
  isConnectedMachineHttpPath,
} from "../extensions/shared/ws-hub-protocol.ts";
import { WsHubTokenStore, extractBearerToken, isConnectedMachineToken, isPeerOfOtherMachine, type WsHubTokenMetadata } from "./ws-hub/auth.ts";
import {
  createComsHandler,
  createConfirmHandler,
  type ComsDomainHandler,
  type ConfirmDomainHandler,
} from "./ws-hub/coms-handler.ts";
import { pollClaudeUsage, pollCodexUsage } from "./ws-hub/plan-limits.ts";
import { createDiffHandler } from "./ws-hub/diff-handler.ts";
import {
  createWsHub,
  unverifiedMachineLabel,
  type WsHub,
  type WsHubAuthenticatedRemoteMachine,
  type WsHubDomainHandler,
  type WsHubOptions,
} from "./ws-hub/hub.ts";
import {
  createMachinesHandler,
  type MachinesDomainHandler,
  type MachinesHandlerOptions,
} from "./ws-hub/machines-handler.ts";
import { createRuntimeHandler, type RuntimeDomainHandler } from "./ws-hub/runtime-handler.ts";
import {
  createSessionsHandler,
  parseSessionReloadParams,
  type SessionsDomainHandler,
} from "./ws-hub/sessions-handler.ts";
import { createTasksHandler, type TasksDomainHandler } from "./ws-hub/tasks-handler.ts";
import { createUsageHandler, type UsageDomainHandler } from "./ws-hub/usage-handler.ts";
import { createWebServers, type WebServers } from "./ws-hub/web-servers.ts";
import { WEB_SERVERS, WEB_SERVERS_PATH } from "../extensions/shared/web-servers.ts";
import { readGlobalPiWsBind } from "./daemon-shared.ts";

const log = createLogger("pi-ws-server");

const CLIENT_CLOSE_GRACE_MS = 1_000;
/** How often to ask whether the daily log sweep is due. */
const LOG_SWEEP_CHECK_MS = 60 * 60 * 1000;
const _require = createRequire(import.meta.url);
const { WebSocketServer } = _require("ws");

/** Where the other pages of this machine are, for sessions on other machines. */
const advertisedPorts = (hubLock: string | null) => ({
  statuspagePort: Number(getSetting(process.cwd(), "statuspage_port")),
  pidashPort: Number(getSetting(process.cwd(), "pidash_port")),
  pidiffPort: (hubLock ? readPidiffLock(path.join(path.dirname(hubLock), "pidiff-server.lock")) : null)?.port ?? Number(getSetting(process.cwd(), "pidiff_port")),
});

const MAX_JSON_BODY_BYTES = 16 * 1024;
const MAX_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export interface StartPiWsServerOptions {
  port?: number;
  bind?: string;
  lockfilePath?: string | null;
  tokenStorePath?: string | null;
  comsQueuePath?: string | null;
  /** Optional usage DB path override (tests); defaults to PI_WS_USAGE_DB / PI_STATUSPAGE_USAGE_DB or ~/.pi/statuspage/usage.db. */
  usageDbPath?: string | null;
  /** Optional override for COMS offline reply fallback grace window in ms (tests). */
  comsReplyFallbackGraceMs?: number;
  /** Optional overrides for recreating loopback `rex forward share` tunnels on startup (tests). */
  remoteForwardReconnect?: {
    startForward?: (
      machine: RemoteMachineRecord,
      localHubPort: number,
      verifyBearerToken: (rawToken: string) => boolean,
      onExit: (code: number | null) => void,
    ) => Promise<RexForwardHandle>;
    pushEndpointOverride?: (
      machine: RemoteMachineRecord,
      remoteAgentDir: string,
      payload: { wsUrl: string; probeUrl: string; instanceId?: string; updatedAt: string },
    ) => Promise<boolean>;
    /** Optional Rex deps / spawner passed into the real default `startRexForwardShare` + `rexCopyToRemote` paths (tests). */
    rexDeps?: RexDeps;
    spawnForward?: StartRexForwardOptions["spawnForward"];
    /** Base retry delay in ms when startup forward creation/push fails or a forward exits (default 5_000ms). */
    retryDelayMs?: number;
    /** Max consecutive retry attempts per failure cycle (default 5). */
    maxRetries?: number;
  };
  serverId?: string;
  handlers?: WsHubDomainHandler[];
  registerSignalHandlers?: boolean;
  /** Run the daily `~/.pi/logs` sweep (the real daemon only). */
  sweepLogs?: boolean;
  /** Run PiDash, PiDiff and the Status Page (the real daemon only). */
  createWebServers?: (hub: { port: number; bind: string }) => WebServers;
  isLocalClient?: (req: IncomingMessage, bind: string) => boolean;
  /** Optional explicit static hub token override (tests); defaults to global `pi_ws_hub_token`. */
  hubToken?: string;
  /** Optional explicit daemon-internal settings auth secret override (tests). */
  settingsAuthSecret?: Buffer | string;
  machinesOptions?: Omit<
    MachinesHandlerOptions,
    "sessionsHandler" | "getHubBind" | "getHubPort" | "disconnectPeersByMachine" | "revokeTokensByMachine"
  >;
}

export interface PiWsServerHandle {
  readonly port: number;
  readonly bind: string;
  readonly serverId: string;
  readonly lockfilePath: string | null;
  readonly tokenStorePath: string | null;
  readonly hub: WsHub;
  readonly tokenStore: WsHubTokenStore;
  readonly sessionsHandler: SessionsDomainHandler;
  readonly runtimeHandler: RuntimeDomainHandler;
  readonly tasksHandler: TasksDomainHandler;
  readonly comsHandler: ComsDomainHandler;
  readonly confirmHandler: ConfirmDomainHandler;
  readonly machinesHandler: MachinesDomainHandler;
  readonly usageHandler: UsageDomainHandler;
  stop(): Promise<void>;
}

function defaultLockfilePath(): string {
  const envPath = process.env.PI_WS_LOCKFILE?.trim();
  if (envPath) return envPath;
  return path.join(os.homedir(), ".pi", "pi-ws-server.lock");
}

function parsePortValue(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  return fallback;
}

function parseCliOptions(argv: readonly string[]): { port?: number; bind?: string; lockfilePath?: string } {
  const out: { port?: number; bind?: string; lockfilePath?: string } = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && i + 1 < argv.length) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) out.port = p;
    } else if (arg.startsWith("--port=")) {
      const p = Number(arg.slice("--port=".length));
      if (Number.isInteger(p) && p >= 0 && p <= 65535) out.port = p;
    } else if (arg === "--bind" && i + 1 < argv.length) {
      out.bind = argv[++i];
    } else if (arg.startsWith("--bind=")) {
      out.bind = arg.slice("--bind=".length);
    } else if (arg === "--lockfile" && i + 1 < argv.length) {
      out.lockfilePath = argv[++i];
    } else if (arg.startsWith("--lockfile=")) {
      out.lockfilePath = arg.slice("--lockfile=".length);
    }
  }
  return out;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function rejectUpgrade(socket: Duplex, statusCode: number, statusText: string, message: string): void {
  const body = JSON.stringify({ error: message });
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
        "Content-Type: application/json; charset=utf-8\r\n" +
        `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n` +
        "Connection: close\r\n\r\n" +
        body,
    );
  } catch {}
  try {
    socket.destroy();
  } catch {}
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (result: { ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        req.destroy();
        done({ ok: false, status: 413, error: "Request body too large" });
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (total === 0) {
        done({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          done({ ok: false, status: 400, error: "JSON object body required" });
          return;
        }
        done({ ok: true, data: parsed as Record<string, unknown> });
      } catch {
        done({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });

    req.on("error", () => {
      done({ ok: false, status: 400, error: "Request stream error" });
    });
  });
}

function writeLockfileAtomic(
  lockfilePath: string,
  info: { pid: number; port: number; bind: string; startedAt: string; protocolVersion: number },
): void {
  const dir = path.dirname(lockfilePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${lockfilePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(info, null, 2) + "\n";
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, lockfilePath);
}

function cleanupLockfile(lockfilePath: string, expectedPid: number): void {
  try {
    const raw = fs.readFileSync(lockfilePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && Number(parsed.pid) !== expectedPid) {
      return;
    }
  } catch {
    return;
  }
  try {
    fs.unlinkSync(lockfilePath);
  } catch {}
}

/** A Podman peer saves its session here on shutdown when its WebSocket is already closed. */
const SUPERVISION_SESSION_PATH = "/api/coms/supervision/session";

function isContainerHostHeader(hostHeader: string | undefined): boolean {
  return extractHostnameFromHostHeader(hostHeader) === "host.containers.internal";
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  bind: string,
  pathname: string,
  hasBearerAuth = false,
): boolean {
  if (isValidDaemonHostHeader(hostHeader, bind)) return true;
  if (isContainerHostHeader(hostHeader)) {
    if (pathname === "/api/health") return true;
    // Allow rootless Podman peers/clients over `host.containers.internal` only when presenting a Bearer token.
    if (hasBearerAuth && (pathname === "/ws/peer" || pathname === "/api/coms/peers" || pathname === SUPERVISION_SESSION_PATH || pathname === WS_HUB_MEMORY_PATH || pathname === WS_HUB_LOGINS_PATH)) return true;
  }
  // Other machines look here for the hub before they send a token. It needs none on an address either.
  if (pathname === "/api/health" && !isLoopbackBindAddress(bind) && extractHostnameFromHostHeader(hostHeader) !== null) return true;
  // Allow authenticated remote machines/clients addressing the non-loopback hub via a DNS/Tailscale hostname.
  if (
    !isLoopbackBindAddress(bind) &&
    hasBearerAuth &&
    extractHostnameFromHostHeader(hostHeader) !== null &&
    (pathname === "/ws/peer" ||
      pathname === "/ws/client" ||
      pathname === "/api/coms/peers" ||
      pathname === SUPERVISION_SESSION_PATH ||
      pathname === WS_HUB_MEMORY_PATH ||
      pathname === WS_HUB_LOGINS_PATH ||
      pathname === "/api/coms/autostart/acquire" ||
      pathname === "/api/coms/autostart/renew" ||
      pathname === "/api/coms/autostart/release" ||
      pathname === "/api/coms/capacity" ||
      pathname === "/api/machines" ||
      pathname === "/api/machines/sync-image" ||
      pathname === "/api/usage" ||
      (isConnectedMachineHttpPath(pathname) && !isContainerHostHeader(hostHeader)))
  ) {
    return true;
  }
  return false;
}

export async function startPiWsServer(opts: StartPiWsServerOptions = {}): Promise<PiWsServerHandle> {
  const rawBind = opts.bind ?? process.env.PI_WS_BIND ?? readGlobalPiWsBind() ?? DEFAULT_BIND_ADDRESS;
  const parsedBind = parseBindAddress(rawBind);
  if (!parsedBind) {
    throw new Error(`Invalid PI_WS_BIND address: "${rawBind}"`);
  }
  const bind = parsedBind;
  const requestedPort =
    opts.port !== undefined
      ? opts.port
      : parsePortValue(process.env.PI_WS_PORT, DEFAULT_PI_WS_PORT);
  const lockfilePath = opts.lockfilePath === undefined ? defaultLockfilePath() : opts.lockfilePath;
  const tokenStorePath =
    opts.tokenStorePath !== undefined
      ? opts.tokenStorePath
      : process.env.PI_WS_TOKENS_PATH?.trim()
        ? process.env.PI_WS_TOKENS_PATH.trim()
        : lockfilePath !== null
          ? path.join(path.dirname(lockfilePath), "pi-ws-tokens.json")
          : null;
  const checkLocal =
    opts.isLocalClient ??
    ((req: IncomingMessage, listenBind: string) =>
      isLocalHostClient(req.socket.remoteAddress, listenBind, req.socket.localAddress));

  const tokenStore = new WsHubTokenStore({ storePath: tokenStorePath });
  let machinesHandlerRef: MachinesDomainHandler | null = null;
  const resolveStaticHubMachine: NonNullable<WsHubOptions["resolveStaticHubMachine"]> = (info) => {
    const m = machinesHandlerRef?.findMatchingMachine(info) ?? null;
    return m ? { alias: m.alias, host: m.host, backend: m.backend } : null;
  };
  const hub = createWsHub({
    serverId: opts.serverId,
    isRemoteMachinesEnabled: () => machinesHandlerRef?.isEnabled() ?? true,
    resolveStaticHubMachine,
  });
  const sessionsHandler = createSessionsHandler({
    broadcastEvent: (ev) => hub.broadcastEvent(ev),
    callPeerRpc: hub.callPeerRpc,
  });
  const runtimeHandler = createRuntimeHandler({
    broadcastEvent: (ev) => hub.broadcastEvent(ev),
    sendEventToPeer: hub.sendEventToPeer,
    planPolls: { claude: pollClaudeUsage, codex: pollCodexUsage },
    listenBind: bind,
    ...(opts.settingsAuthSecret !== undefined ? { settingsAuthSecret: opts.settingsAuthSecret } : {}),
  });
  let onComsSupervisionChanged: (() => void) | null = null;
  const comsHandler = createComsHandler({
    hub,
    queueStorePath: opts.comsQueuePath !== undefined ? opts.comsQueuePath : lockfilePath === null ? null : undefined,
    ...(opts.comsReplyFallbackGraceMs !== undefined ? { replyFallbackGraceMs: opts.comsReplyFallbackGraceMs } : {}),
    onSupervisionChanged: () => {
      onComsSupervisionChanged?.();
    },
    getPoolConfig: () => {
      let localMax = 5;
      try {
        const rawMax = Number(getSetting(process.cwd(), "coms_max_concurrent_peers"));
        if (Number.isInteger(rawMax) && rawMax >= 0) localMax = rawMax;
      } catch { /* default 5 */ }
      let placementPreference: "local" | "remote" = "local";
      try {
        placementPreference = normalizePeerPlacementPreference(
          getSetting(process.cwd(), "coms_peer_placement_preference"),
        );
      } catch { /* default "local" */ }
      return {
        localMax,
        remoteMachinesEnabled: machinesHandlerRef ? machinesHandlerRef.isEnabled() : false,
        machines: machinesHandlerRef ? machinesHandlerRef.getMachines() : [],
        placementPreference,
      };
    },
  });
  const confirmHandler = createConfirmHandler({ hub });
  let actualPort = requestedPort;
  const explicitHubToken = typeof opts.hubToken === "string" && opts.hubToken.trim() ? opts.hubToken.trim() : null;
  const machinesHandler = createMachinesHandler({
    ...opts.machinesOptions,
    ...(opts.settingsAuthSecret !== undefined && opts.machinesOptions?.settingsAuthSecret === undefined
      ? { settingsAuthSecret: opts.settingsAuthSecret }
      : {}),
    ...(explicitHubToken
      ? {
          loadHubToken: () => explicitHubToken,
          ensureHubToken: () => explicitHubToken,
        }
      : {}),
    sessionsHandler,
    getActivePeersByMachine: () => comsHandler.getActivePeersByMachine(),
    getPoolCapacity: () => comsHandler.getPoolCapacity(),
    getHubBind: () => bind,
    getHubPort: () => actualPort,
    disconnectPeersByMachine: (alias, reason) => hub.disconnectPeersByMachine(alias, reason),
    disconnectAllRemotePeers: (reason) => hub.disconnectAllRemotePeers(reason),
    revokeTokensByMachine: (alias) => tokenStore.revokeByMachine(alias),
    revokeAllRemoteTokens: () => tokenStore.revokeAllRemote(),
  });
  machinesHandlerRef = machinesHandler;
  // Auto-generate static pi_ws_hub_token once on server startup if unset (only when remote machines are enabled or an explicit hubToken is provided).
  if (opts.hubToken !== undefined || machinesHandler.isEnabled()) {
    machinesHandler.ensureHubToken();
  }
  hub.registerHandler(sessionsHandler);
  hub.registerHandler(runtimeHandler);
  const tasksHandler = createTasksHandler({
    callPeerRpc: hub.callPeerRpc,
    broadcastEvent: (ev) => hub.broadcastEvent(ev),
    sendEventToPeer: hub.sendEventToPeer,
    sessionsHandler,
  });
  hub.registerHandler(tasksHandler);
  hub.registerHandler(createDiffHandler({ broadcastEvent: (ev) => hub.broadcastEvent(ev), listenAddress: bind }));
  hub.registerHandler(comsHandler);
  hub.registerHandler(confirmHandler);
  hub.registerHandler(machinesHandler);
  const usageHandler = createUsageHandler({
    dbPath: opts.usageDbPath,
    sendAck: (sessionId, entryIds) => {
      hub.sendEventToPeer(sessionId, {
        domain: "usage",
        event: "usage.ack",
        sessionId,
        payload: { entryIds },
      });
    },
  });
  hub.registerHandler(usageHandler);
  for (const extraHandler of opts.handlers ?? []) {
    hub.registerHandler(extraHandler);
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_HUB_FRAME_BYTES,
  });

  const startedAt = new Date().toISOString();
  // Only enforce loopback-only redaction/restrictions when listenBind itself IS loopback.
  // When explicitly bound non-loopback (0.0.0.0, ::, LAN IP), clients reaching that bind get full data.
  const loopbackOnly = isLoopbackBindAddress(bind);

  type AuthorizeResult =
    | {
        ok: true;
        remoteCaller: boolean;
        isLoopback: boolean;
        token: WsHubTokenMetadata | null;
        remoteMachine: WsHubAuthenticatedRemoteMachine | null;
        staticHubAuth?: boolean;
        confirmOnly?: boolean;
      }
    | { ok: false; status: number; error: string };

  function authorizeRequestSyncOrAsync(
    req: IncomingMessage,
    requiredRole?: WsHubRole,
    allowRemotePeerHttpAuth = false,
  ): AuthorizeResult | Promise<AuthorizeResult> {
    const isLocal = checkLocal(req, bind);
    const isContainerHost = isContainerHostHeader(req.headers.host);
    const hasAuthHeader = typeof req.headers.authorization === "string" && req.headers.authorization.trim().length > 0;
    const rawBearer = extractBearerToken(req);
    const allowPeerMachineAuth = requiredRole === "peer" || allowRemotePeerHttpAuth;

    if (hasAuthHeader) {
      if (!rawBearer) {
        return { ok: false, status: 401, error: "Invalid Authorization header (Bearer token required)" };
      }
      const verified = tokenStore.verify(rawBearer, requiredRole);
      if (verified) {
        if (verified.remote === true && verified.machine) {
          // Remote-machine peer tokens are authorized ONLY for `/ws/peer` and peer-facing COMS HTTP routes
          // (never admin/client/token-minting/shutdown routes or `/ws/client`).
          if (!allowPeerMachineAuth) {
            return {
              ok: false,
              status: 403,
              error: "Remote machine tokens are only authorized for /ws/peer",
            };
          }
          return machinesHandler
            .verifyMachineEnabledAndIp(verified.machine, req.socket.remoteAddress)
            .then((machineCheck): AuthorizeResult => {
              if (!machineCheck.ok) {
                return { ok: false, status: machineCheck.status, error: machineCheck.error };
              }
              return {
                ok: true,
                remoteCaller: true,
                isLoopback: false,
                token: verified,
                remoteMachine: {
                  alias: machineCheck.machine.alias,
                  host: machineCheck.machine.host,
                  backend: machineCheck.machine.backend,
                },
              };
            });
        }
        return {
          ok: true,
          remoteCaller: loopbackOnly && !isLocal,
          isLoopback: isLocal && !isContainerHost,
          token: verified,
          remoteMachine: null,
        };
      }

      // Accept hashed remote-machine bearer tokens AND the static reusable `pi_ws_hub_token`
      // strictly for `/ws/peer` sessions and peer-facing COMS HTTP routes (NEVER admin routes or `/ws/client`).
      if (allowPeerMachineAuth) {
        return machinesHandler
          .verifyBearerToken(rawBearer, req.socket.remoteAddress)
          .then(async (machineAuth): Promise<AuthorizeResult> => {
            if (machineAuth.ok) {
              const machine = machineAuth.machine;
              return {
                ok: true,
                remoteCaller: true,
                isLoopback: false,
                token: {
                  tokenId: `machine:${machine.alias}`,
                  role: "peer",
                  label: `remote-machine:${machine.alias}`,
                  machine: machine.alias,
                  remote: true,
                  createdAt: machine.createdAt,
                },
                remoteMachine: {
                  alias: machine.alias,
                  host: machine.host,
                  backend: machine.backend,
                },
              };
            }
            if (machineAuth.status === 401) {
              const staticAuth = await machinesHandler.verifyStaticHubToken(rawBearer, req.socket.remoteAddress);
              if (staticAuth.ok) {
                const matched = staticAuth.matchedMachine;
                return {
                  ok: true,
                  remoteCaller: true,
                  isLoopback: false,
                  token: {
                    tokenId: "static-hub-token",
                    role: "peer",
                    label: "static-hub-token",
                    ...(matched ? { machine: matched.alias } : {}),
                    remote: true,
                    createdAt: startedAt,
                  },
                  remoteMachine: matched
                    ? { alias: matched.alias, host: matched.host, backend: matched.backend }
                    : null,
                  staticHubAuth: true,
                };
              }
              if (staticAuth.status === 403) {
                return { ok: false, status: 403, error: staticAuth.error };
              }
            }
            return { ok: false, status: machineAuth.status, error: machineAuth.error };
          });
      }

      return { ok: false, status: 401, error: "Invalid or unauthorized bearer token" };
    }

    if (isLocal && !isContainerHost) {
      return { ok: true, remoteCaller: false, isLoopback: true, token: null, remoteMachine: null };
    }

    return { ok: false, status: 401, error: "Bearer token required for non-loopback requests" };
  }

  async function authorizeRequest(
    req: IncomingMessage,
    requiredRole?: WsHubRole,
    allowRemotePeerHttpAuth = false,
  ): Promise<AuthorizeResult> {
    return await authorizeRequestSyncOrAsync(req, requiredRole, allowRemotePeerHttpAuth);
  }

  /**
   * Authorization of an HTTP route. `otherMachine`: a connected machine, which counts as local on its routes.
   * `machineAlias` is its configured name, when its address or token matches one.
   */
  async function authorizeHttpRoute(
    req: IncomingMessage,
    method: string,
    pathname: string,
  ): Promise<AuthorizeResult & { otherMachine?: boolean; machineAlias?: string }> {
    const forPeers = isPeerAuthorizedComsHttpRoute(method, pathname);
    const forMachines = isConnectedMachineHttpPath(pathname);
    const auth = await authorizeRequest(req, undefined, forPeers || forMachines);
    if (!auth.ok || !forMachines) return auth;
    if (isConnectedMachineToken(auth.token)) {
      return {
        ok: true,
        remoteCaller: false,
        isLoopback: true,
        token: null,
        remoteMachine: null,
        otherMachine: true,
        machineAlias: auth.token?.machine,
      };
    }
    const ofOtherMachine = auth.token?.remote === true || isPeerOfOtherMachine(auth.token);
    if (ofOtherMachine && !forPeers) {
      return { ok: false, status: 403, error: "The token of a peer is not authorized for this route" };
    }
    return ofOtherMachine ? { ...auth, remoteCaller: true } : auth;
  }

  let webServers: WebServers | null = null;
  /** The ports of the pages that run now, for the links between them. They all listen on the address of the hub. */
  const runningPages = (): Record<string, number> =>
    Object.fromEntries(Object.entries(webServers?.states() ?? {}).filter(([, server]) => server.state === "running").map(([name, server]) => [name, server.port]));

  const server = http.createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }

    if (!isAllowedHostHeader(req.headers.host, bind, url.pathname, Boolean(extractBearerToken(req)))) {
      log.warn("ws_server_rejected_host_header", {
        host: req.headers.host,
        pathname: url.pathname,
      });
      sendJson(res, 403, { error: "Invalid Host header" });
      return;
    }

    const method = (req.method || "GET").toUpperCase();

    if (method === "GET" && url.pathname === "/api/health") {
      sendJson(res, 200, {
        status: "ok",
        service: "pi-ws-server",
        version: RUNNING_VERSION,
        protocolVersion: WS_HUB_PROTOCOL_VERSION,
        port: actualPort,
        bind,
        pid: process.pid,
        sessions: sessionsHandler.count(),
        peers: hub.getPeerCount(),
        clients: hub.getClientCount(),
        domains: hub.getDomains(),
        uptime: process.uptime(),
        ...advertisedPorts(lockfilePath),
        runningPages: runningPages(),
      });
      return;
    }

    if (method === "GET" && url.pathname === "/api/status") {
      const auth = await authorizeRequest(req);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error });
        return;
      }
      sendJson(res, 200, {
        status: "ok",
        service: "pi-ws-server",
        protocolVersion: WS_HUB_PROTOCOL_VERSION,
        port: actualPort,
        bind,
        pid: process.pid,
        uptime: process.uptime(),
        sessions: sessionsHandler.count(),
        peers: hub.getPeerCount(),
        clients: hub.getClientCount(),
        domains: hub.getDomainSnapshots({ remoteCaller: auth.remoteCaller, isLoopback: auth.isLoopback }),
        ...advertisedPorts(lockfilePath),
      });
      return;
    }

    // Token management: loopback, or a connected machine for the tokens of the peers it starts.
    if (url.pathname === "/api/tokens" || url.pathname.startsWith("/api/tokens/")) {
      const local = checkLocal(req, bind);
      let machineAlias: string | undefined;
      if (!local) {
        const auth = await authorizeHttpRoute(req, method, url.pathname);
        if (!auth.ok || !auth.otherMachine) {
          sendJson(res, 403, { error: "Token management is restricted to loopback clients and connected machines" });
          return;
        }
        machineAlias = auth.machineAlias;
      }

      if (url.pathname === "/api/tokens" && method === "GET") {
        sendJson(res, 200, { tokens: tokenStore.list() });
        return;
      }

      if (url.pathname === "/api/tokens" && method === "POST") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return;
        }
        const body = bodyRes.data;
        const role = body.role;
        if (role !== "peer" && role !== "client") {
          sendJson(res, 400, { error: "role must be \"peer\" or \"client\"" });
          return;
        }
        if (!local && role !== "peer") {
          sendJson(res, 403, { error: "Another machine can only create peer tokens" });
          return;
        }
        if (body.sessionId !== undefined && !isValidSessionId(body.sessionId)) {
          sendJson(res, 400, { error: "Invalid sessionId" });
          return;
        }
        if (body.label !== undefined && typeof body.label !== "string") {
          sendJson(res, 400, { error: "label must be a string" });
          return;
        }
        if (body.machine !== undefined && typeof body.machine !== "string") {
          sendJson(res, 400, { error: "machine must be a string" });
          return;
        }
        if (body.remote !== undefined && typeof body.remote !== "boolean") {
          sendJson(res, 400, { error: "remote must be a boolean" });
          return;
        }
        if (
          body.ttlMs !== undefined &&
          (typeof body.ttlMs !== "number" ||
            !Number.isFinite(body.ttlMs) ||
            body.ttlMs <= 0 ||
            body.ttlMs > MAX_TOKEN_TTL_MS)
        ) {
          sendJson(res, 400, { error: "Invalid ttlMs" });
          return;
        }
        const minted = tokenStore.mint({
          role,
          label: body.label as string | undefined,
          sessionId: body.sessionId as string | undefined,
          machine: body.machine as string | undefined,
          remote: body.remote === true ? true : undefined,
          // The same name that the sessions of that machine have.
          originMachine: local
            ? undefined
            : machineAlias ??
              unverifiedMachineLabel(typeof body.hostname === "string" ? body.hostname : undefined, resolveStaticHubMachine),
          ttlMs: body.ttlMs as number | undefined,
        });
        sendJson(res, 201, minted);
        return;
      }

      if (url.pathname.startsWith("/api/tokens/") && method === "DELETE") {
        let tokenId: string;
        try {
          tokenId = decodeURIComponent(url.pathname.slice("/api/tokens/".length));
        } catch {
          sendJson(res, 400, { error: "Invalid token ID encoding" });
          return;
        }
        if (!tokenId || tokenId.includes("/")) {
          sendJson(res, 400, { error: "Invalid tokenId" });
          return;
        }
        if (!local && tokenStore.list().some((token) => token.tokenId === tokenId && token.role !== "peer")) {
          sendJson(res, 403, { error: "Another machine can only revoke peer tokens" });
          return;
        }
        const revoked = tokenStore.revoke(tokenId);
        if (!revoked) {
          sendJson(res, 404, { error: "Token not found" });
          return;
        }
        sendJson(res, 200, { ok: true, revoked: true, tokenId });
        return;
      }

      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    if (url.pathname === WEB_SERVERS_PATH) {
      const origin = req.headers.origin;
      if (origin && !isAllowedDaemonOrigin(origin, req.headers.host, bind)) {
        sendJson(res, 403, { error: "Forbidden Origin header" });
        return;
      }
      const auth = await authorizeHttpRoute(req, method, url.pathname);
      if (!auth.ok || auth.token || !auth.isLoopback) {
        sendJson(res, 403, { error: "Only sessions of this machine and of connected machines manage the servers" });
        return;
      }
      if (!webServers) {
        sendJson(res, 409, { error: "This hub does not run PiDash, PiDiff and the Status Page" });
        return;
      }
      if (method === "GET") {
        sendJson(res, 200, { servers: webServers.states() });
        return;
      }
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? "").trim())) {
        sendJson(res, 415, { error: "Content-Type must be application/json" });
        return;
      }
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { error: body.error });
        return;
      }
      const { name, action, remember } = body.data;
      const server = WEB_SERVERS.find((entry) => entry.name === name);
      if (!server || (action !== "start" && action !== "stop" && action !== "restart")) {
        sendJson(res, 400, { error: "Unknown server or action" });
        return;
      }
      try {
        await webServers.run(server.name, action, { remember: remember !== false });
        sendJson(res, 200, { servers: webServers.states() });
      } catch (error) {
        log.error("web_server_action_failed", { name, action, error: String(error) });
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    if (url.pathname === "/api/reload") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const origin = req.headers.origin;
      if (origin && !isAllowedDaemonOrigin(origin, req.headers.host, bind)) {
        log.warn("ws_server_rejected_reload_origin", { origin, host: req.headers.host });
        sendJson(res, 403, { error: "Forbidden Origin header" });
        return;
      }
      const auth = await authorizeHttpRoute(req, method, url.pathname);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error });
        return;
      }
      if (auth.token ? auth.token.role !== "client" : !auth.isLoopback) {
        log.warn("ws_server_rejected_reload_role", {
          role: auth.token?.role ?? null,
          tokenId: auth.token?.tokenId ?? null,
          isLoopback: auth.isLoopback,
        });
        sendJson(res, 403, { error: "Reload requires a loopback request or client-role bearer token" });
        return;
      }
      const contentType = String(req.headers["content-type"] ?? "").trim().toLowerCase();
      if (!/^application\/json(?:\s*;|$)/.test(contentType)) {
        sendJson(res, 415, { error: "Content-Type must be application/json" });
        return;
      }
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { error: bodyRes.error });
        return;
      }
      try {
        const result = await sessionsHandler.reloadSessions(parseSessionReloadParams(bodyRes.data));
        sendJson(res, 200, result);
      } catch (err: any) {
        const code = typeof err?.code === "string" ? err.code : "reload_failed";
        const status = code === "invalid_request" ? 400 : 500;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err), code });
      }
      return;
    }

    if (method === "GET" && (url.pathname === "/api/sessions" || url.pathname === "/api/peers")) {
      const auth = await authorizeHttpRoute(req, method, url.pathname);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error });
        return;
      }
      const project = url.searchParams.get("project") ?? undefined;
      if (url.pathname === "/api/sessions") {
        sendJson(res, 200, {
          sessions: sessionsHandler.getSessions({ remoteCaller: auth.remoteCaller, project }),
        });
      } else {
        sendJson(res, 200, {
          peers: sessionsHandler.getPeers({ remoteCaller: auth.remoteCaller, project }),
        });
      }
      return;
    }

    // Delegate remaining routes to registered domain handlers after auth.
    const auth = await authorizeHttpRoute(req, method, url.pathname);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return;
    }
    const handled = await hub.handleHttpRoute(url, req, res, {
      remoteCaller: auth.remoteCaller,
      isLoopback: auth.isLoopback,
      otherMachine: auth.otherMachine,
      token: auth.token,
    });
    if (!handled && !res.writableEnded) {
      sendJson(res, 404, { error: "Not found" });
    }
  });

  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      rejectUpgrade(socket, 400, "Bad Request", "Invalid request URL");
      return;
    }

    if (!isAllowedHostHeader(req.headers.host, bind, url.pathname, Boolean(extractBearerToken(req)))) {
      log.warn("ws_server_rejected_upgrade_host", { host: req.headers.host, pathname: url.pathname });
      rejectUpgrade(socket, 403, "Forbidden", "Invalid Host header");
      return;
    }

    const origin = req.headers.origin;
    if (origin && !isAllowedDaemonOrigin(origin, req.headers.host, bind)) {
      log.warn("ws_server_rejected_upgrade_origin", { origin, host: req.headers.host, pathname: url.pathname });
      rejectUpgrade(socket, 403, "Forbidden", "Forbidden Origin header");
      return;
    }

    let role: WsHubRole | null = null;
    if (url.pathname === "/ws/peer") role = "peer";
    else if (url.pathname === "/ws/client") role = "client";

    if (!role) {
      rejectUpgrade(socket, 404, "Not Found", "Unknown WebSocket endpoint");
      return;
    }

    const completeUpgrade = (auth: AuthorizeResult) => {
      if (socket.destroyed) return;
      if (!auth.ok) {
        const statusText = auth.status === 403 ? "Forbidden" : "Unauthorized";
        rejectUpgrade(socket, auth.status, statusText, auth.error);
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws: any) => {
        const meta = {
          remoteCaller: auth.remoteCaller,
          isLoopback: auth.isLoopback,
          token: auth.token,
          remoteMachine: auth.remoteMachine,
          remoteAddress: req.socket.remoteAddress,
          ...(auth.staticHubAuth ? { staticHubAuth: true } : {}),
          ...(auth.confirmOnly ? { confirmOnly: true } : {}),
        };
        if (role === "peer") {
          hub.attachPeerSocket(ws, meta);
        } else {
          hub.attachClientSocket(ws, meta);
        }
      });
    };

    // A subagent has no other token, and the hub may be on another machine.
    const bearer = role === "client" ? extractBearerToken(req) : null;
    if (bearer && confirmHandler.isActiveToken(bearer)) {
      completeUpgrade({ ok: true, remoteCaller: true, isLoopback: false, token: null, remoteMachine: null, confirmOnly: true });
      return;
    }

    const authOrPromise = authorizeRequestSyncOrAsync(req, role);
    if (authOrPromise instanceof Promise) {
      socket.pause();
      authOrPromise
        .then((auth) => {
          if (!socket.destroyed) socket.resume();
          completeUpgrade(auth);
        })
        .catch((err: unknown) => {
          log.warn("ws_server_upgrade_error", { error: err instanceof Error ? err.message : String(err) });
          rejectUpgrade(socket, 500, "Internal Server Error", "Upgrade authentication failed");
        });
      return;
    }

    completeUpgrade(authOrPromise);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      if (addr && typeof addr === "object") {
        actualPort = addr.port;
      }
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, bind);
  });

  if (lockfilePath) {
    try {
      fs.unlinkSync(`${lockfilePath}.stopped`);
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        log.warn("ws_server_stop_marker_clear_failed", {
          stoppedMarkerPath: `${lockfilePath}.stopped`,
          error: err?.message ?? String(err),
        });
      }
    }
    try {
      writeLockfileAtomic(lockfilePath, {
        pid: process.pid,
        port: actualPort,
        bind,
        startedAt,
        protocolVersion: WS_HUB_PROTOCOL_VERSION,
      });
    } catch (err: any) {
      log.warn("ws_server_lockfile_write_failed", {
        lockfilePath,
        error: err?.message ?? String(err),
      });
    }
  }

  log.info("ws_server_listening", {
    port: actualPort,
    bind,
    pid: process.pid,
    serverId: hub.serverId,
    lockfilePath,
  });

  webServers = opts.createWebServers?.({ port: actualPort, bind }) ?? null;
  void webServers?.startAll();

  interface ActiveStartupForwardEntry {
    handle: RexForwardHandle;
    pushedPeerKeys: Set<string>;
  }
  const startupRemoteForwardsByMachine = new Map<string, ActiveStartupForwardEntry>();
  const forwardRetryTimersByMachine = new Map<string, ReturnType<typeof setTimeout>>();
  const forwardRetryAttemptsByMachine = new Map<string, number>();
  let stopped = false;

  const baseForwardRetryMs =
    typeof opts.remoteForwardReconnect?.retryDelayMs === "number" &&
    Number.isFinite(opts.remoteForwardReconnect.retryDelayMs) &&
    opts.remoteForwardReconnect.retryDelayMs > 0
      ? Math.floor(opts.remoteForwardReconnect.retryDelayMs)
      : 5_000;
  const maxForwardRetries =
    typeof opts.remoteForwardReconnect?.maxRetries === "number" &&
    Number.isInteger(opts.remoteForwardReconnect.maxRetries) &&
    opts.remoteForwardReconnect.maxRetries >= 0
      ? opts.remoteForwardReconnect.maxRetries
      : 5;

  const getActiveForwardRecordsByMachine = () => {
    const activeForwardRecords = comsHandler.getSupervisionRecords().filter(
      (rec) =>
        rec.remote === true &&
        rec.usedRexForward === true &&
        typeof rec.machine === "string" &&
        rec.machine.trim().length > 0 &&
        typeof rec.remoteAgentDir === "string" &&
        rec.remoteAgentDir.trim().length > 0 &&
        !rec.stoppedAt &&
        !rec.exitedAt &&
        !rec.failedAt,
    );
    const byMachine = new Map<string, typeof activeForwardRecords>();
    for (const rec of activeForwardRecords) {
      const alias = rec.machine!.trim();
      const list = byMachine.get(alias) ?? [];
      list.push(rec);
      byMachine.set(alias, list);
    }
    return byMachine;
  };

  const clearMachineRetryTimer = (alias: string): void => {
    const t = forwardRetryTimersByMachine.get(alias);
    if (t) {
      clearTimeout(t);
      forwardRetryTimersByMachine.delete(alias);
    }
  };

  const closeMachineStartupForward = (alias: string, reason: string): void => {
    clearMachineRetryTimer(alias);
    forwardRetryAttemptsByMachine.delete(alias);
    const entry = startupRemoteForwardsByMachine.get(alias);
    if (!entry) return;
    startupRemoteForwardsByMachine.delete(alias);
    try {
      entry.handle.close();
    } catch {
      /* ignore */
    }
    log.info("ws_server_loopback_remote_forward_closed", { machine: alias, reason });
  };

  const pruneUnusedStartupForwards = (): void => {
    if (startupRemoteForwardsByMachine.size === 0 && forwardRetryTimersByMachine.size === 0) return;
    const activeByMachine = getActiveForwardRecordsByMachine();
    for (const alias of Array.from(startupRemoteForwardsByMachine.keys())) {
      if (!activeByMachine.has(alias)) {
        closeMachineStartupForward(alias, "no_active_peers");
      }
    }
    for (const alias of Array.from(forwardRetryTimersByMachine.keys())) {
      if (!activeByMachine.has(alias)) {
        clearMachineRetryTimer(alias);
        forwardRetryAttemptsByMachine.delete(alias);
      }
    }
  };

  onComsSupervisionChanged = () => {
    pruneUnusedStartupForwards();
  };

  const startForwardFn =
    opts.remoteForwardReconnect?.startForward ??
    ((
      machine: RemoteMachineRecord,
      localHubPort: number,
      verifyBearerToken: (rawToken: string) => boolean,
      onExit: (code: number | null) => void,
    ) =>
      startRexForwardShare(
        machine,
        localHubPort,
        {
          bindAddress: "*",
          localHubHost: resolveLocalProbeHost(bind),
          verifyBearerToken,
          onExit,
          ...(opts.remoteForwardReconnect?.spawnForward
            ? { spawnForward: opts.remoteForwardReconnect.spawnForward }
            : {}),
        },
        { logger: log, ...(opts.remoteForwardReconnect?.rexDeps ?? {}) },
      ));

  const pushEndpointFn =
    opts.remoteForwardReconnect?.pushEndpointOverride ??
    (async (
      machine: RemoteMachineRecord,
      remoteAgentDir: string,
      payload: { wsUrl: string; probeUrl: string; instanceId?: string; updatedAt: string },
    ): Promise<boolean> => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ws-ep-"));
      const localFile = path.join(tmpDir, WS_HUB_ENDPOINT_OVERRIDE_FILENAME);
      try {
        fs.writeFileSync(localFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        try { fs.chmodSync(localFile, 0o600); } catch { /* ignore */ }
        const remoteFile = `${remoteAgentDir.replace(/\/+$/, "")}/${WS_HUB_ENDPOINT_OVERRIDE_FILENAME}`;
        const cpRes = await rexCopyToRemote(
          machine,
          [localFile],
          remoteFile,
          {},
          { logger: log, ...(opts.remoteForwardReconnect?.rexDeps ?? {}) },
        );
        return cpRes.ok;
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    });

  const scheduleMachineForwardRetry = (alias: string, reason: string): void => {
    if (stopped || forwardRetryTimersByMachine.has(alias)) return;
    const prevAttempts = forwardRetryAttemptsByMachine.get(alias) ?? 0;
    if (prevAttempts >= maxForwardRetries) {
      log.warn("ws_server_loopback_remote_forward_retry_exhausted", {
        machine: alias,
        attempts: prevAttempts,
        reason,
      });
      return;
    }
    const nextAttempt = prevAttempts + 1;
    forwardRetryAttemptsByMachine.set(alias, nextAttempt);
    const delayMs = Math.min(30_000, baseForwardRetryMs * 2 ** (nextAttempt - 1));
    const timer = setTimeout(() => {
      forwardRetryTimersByMachine.delete(alias);
      void reconcileMachineLoopbackForward(alias);
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    forwardRetryTimersByMachine.set(alias, timer);
  };

  const reconcileMachineLoopbackForward = async (alias: string): Promise<void> => {
    if (stopped || !machinesHandler.isEnabled()) return;
    const activeByMachine = getActiveForwardRecordsByMachine();
    const recs = activeByMachine.get(alias);
    if (!recs || recs.length === 0) {
      closeMachineStartupForward(alias, "no_active_peers");
      return;
    }
    const machine = machinesHandler
      .getMachines()
      .find((m) => m.alias === alias && m.enabled && (m.backend as unknown) === "podman");
    if (!machine) return;

    let entry = startupRemoteForwardsByMachine.get(alias);
    if (!entry) {
      try {
        const fwd = await startForwardFn(
          machine,
          actualPort,
          (rawToken: string) => {
            const verified = tokenStore.verify(rawToken, "peer");
            return Boolean(verified && verified.remote === true && verified.machine === machine.alias);
          },
          (exitCode) => {
            if (stopped) return;
            const current = startupRemoteForwardsByMachine.get(alias);
            if (current?.handle === fwd) {
              startupRemoteForwardsByMachine.delete(alias);
            }
            if (getActiveForwardRecordsByMachine().has(alias)) {
              log.warn("ws_server_loopback_remote_forward_exited_retrying", {
                machine: alias,
                exitCode,
              });
              scheduleMachineForwardRetry(alias, "forward_exited");
            }
          },
        );
        if (stopped || !getActiveForwardRecordsByMachine().has(alias)) {
          fwd.close();
          return;
        }
        entry = { handle: fwd, pushedPeerKeys: new Set<string>() };
        startupRemoteForwardsByMachine.set(alias, entry);
      } catch (err: any) {
        log.warn("ws_server_loopback_remote_forward_reconnect_failed", {
          machine: alias,
          peers: recs.length,
          error: err instanceof Error ? err.message : String(err),
        });
        scheduleMachineForwardRetry(alias, "start_failed");
        return;
      }
    }

    let pushedCount = 0;
    let failedCount = 0;
    for (const rec of recs) {
      if (stopped) break;
      const peerKey = `${rec.project}::${rec.cname}`;
      if (entry.pushedPeerKeys.has(peerKey)) {
        pushedCount++;
        continue;
      }
      const payload = {
        wsUrl: entry.handle.containerWsPeerUrl,
        probeUrl: entry.handle.probeUrl,
        ...(rec.instanceId ? { instanceId: rec.instanceId } : {}),
        updatedAt: new Date().toISOString(),
      };
      try {
        const ok = await pushEndpointFn(machine, rec.remoteAgentDir!, payload);
        if (ok) {
          entry.pushedPeerKeys.add(peerKey);
          pushedCount++;
        } else {
          failedCount++;
        }
      } catch {
        failedCount++;
      }
    }

    if (failedCount > 0) {
      log.warn("ws_server_loopback_remote_forward_push_partial", {
        machine: alias,
        pushed: pushedCount,
        failed: failedCount,
      });
      scheduleMachineForwardRetry(alias, "push_failed");
      return;
    }

    forwardRetryAttemptsByMachine.delete(alias);
    log.info("ws_server_loopback_remote_forward_reconnected", {
      machine: alias,
      peers: recs.length,
      pushed: pushedCount,
      sharedUrl: entry.handle.sharedUrl,
    });
  };

  const reconcileLoopbackRemoteForwards = async (): Promise<void> => {
    if (stopped || !machinesHandler.isEnabled()) return;
    const activeByMachine = getActiveForwardRecordsByMachine();
    for (const alias of activeByMachine.keys()) {
      if (stopped) break;
      await reconcileMachineLoopbackForward(alias);
    }
  };

  void reconcileLoopbackRemoteForwards();

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearInterval(logSweepTimer);
    log.info("ws_server_stopping", { port: actualPort, bind, pid: process.pid });
    const webServersStopped = webServers?.stopAll();
    for (const alias of Array.from(forwardRetryTimersByMachine.keys())) {
      clearMachineRetryTimer(alias);
    }
    for (const alias of Array.from(startupRemoteForwardsByMachine.keys())) {
      closeMachineStartupForward(alias, "hub_stop");
    }
    hub.close();
    // A suspended or hanging client never answers the close; it must not hold the hub.
    const dropClients = setTimeout(() => {
      for (const client of wss.clients) client.terminate();
      server.closeAllConnections();
    }, CLIENT_CLOSE_GRACE_MS);
    await new Promise<void>((resolve) => {
      wss.close(() => {
        server.close(() => resolve());
      });
    });
    clearTimeout(dropClients);
    await webServersStopped;
    if (lockfilePath) {
      cleanupLockfile(lockfilePath, process.pid);
    }
  };

  // Sessions can stay open for weeks, so the daemon keeps the daily log sweep going (#2091).
  let logSweepTimer: ReturnType<typeof setInterval> | undefined;
  if (opts.sweepLogs) {
    void runDailyLogSweep();
    logSweepTimer = setInterval(() => void runDailyLogSweep(), LOG_SWEEP_CHECK_MS);
    logSweepTimer.unref();
  }

  if (opts.registerSignalHandlers) {
    const onSignal = (sig: string) => {
      log.info("ws_server_signal", { signal: sig });
      void stop().finally(() => process.exit(0));
    };
    process.once("SIGTERM", () => onSignal("SIGTERM"));
    process.once("SIGINT", () => onSignal("SIGINT"));
  }

  return {
    port: actualPort,
    bind,
    serverId: hub.serverId,
    lockfilePath,
    tokenStorePath,
    hub,
    tokenStore,
    sessionsHandler,
    runtimeHandler,
    tasksHandler,
    comsHandler,
    confirmHandler,
    machinesHandler,
    usageHandler,
    stop,
  };
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}

function probeExistingPiWsHealth(port: number, bind: string): Promise<{ pid?: number } | null> {
  const host = resolveLocalProbeHost(bind);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: { pid?: number } | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      { hostname: host, port, path: "/api/health", method: "GET", timeout: 1500, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (body.length < 8192) body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (res.statusCode === 200 && parsed?.service === "pi-ws-server" && parsed?.status === "ok") {
              finish({ pid: typeof parsed.pid === "number" ? parsed.pid : undefined });
              return;
            }
          } catch {}
          finish(null);
        });
      },
    );
    req.on("error", () => finish(null));
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.end();
  });
}

if (isDirectExecution()) {
  const cli = parseCliOptions(process.argv);
  // A hub with a lock file of its own is a second one: PiDash, PiDiff and the Status Page belong to the first.
  const isMainHub = path.resolve(cli.lockfilePath ?? defaultLockfilePath()) === path.join(os.homedir(), ".pi", "pi-ws-server.lock");
  void startPiWsServer({
    port: cli.port,
    bind: cli.bind,
    lockfilePath: cli.lockfilePath,
    registerSignalHandlers: true,
    sweepLogs: true,
    ...(isMainHub ? { createWebServers: (hub) => createWebServers(hub) } : {}),
  }).catch(async (err: any) => {
    if (err?.code === "EADDRINUSE") {
      const targetPort = cli.port ?? DEFAULT_PI_WS_PORT;
      const targetBind = cli.bind ?? process.env.PI_WS_BIND ?? readGlobalPiWsBind() ?? DEFAULT_BIND_ADDRESS;
      const existing = await probeExistingPiWsHealth(targetPort, targetBind);
      if (existing) {
        log.info("ws_server_already_running", {
          port: targetPort,
          bind: targetBind,
          existingPid: existing.pid ?? null,
        });
        process.exit(0);
      }
    }
    log.error("ws_server_fatal", { error: err?.message ?? String(err) });
    process.exit(1);
  });
}
