#!/usr/bin/env node
/**
 * Pidash server — standalone web UI & `/api/*` daemon that subscribes to
 * `pi-ws-server` (`/ws/client`) as its single live source of truth (Issue #1893).
 *
 * Spawned automatically by the pidash extension on interactive TUI start.
 * Listens on a fixed port (default 19190) for:
 * - Browser WebSocket clients at /ws/browser (viewers watch/interact here)
 * - HTTP requests (web UI at /, read-only JSON API at /api/*)
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  isAllowedDaemonOrigin,
  isLocalHostClient,
  isValidDaemonHostHeader,
  parseBindAddress,
  resolveLocalProbeHost,
} from "../extensions/shared/lan-host.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import { DEFAULT_REX_SYNC_RPC_TIMEOUT_MS } from "../extensions/shared/rex-remote.ts";
import { validateRemoteMachineAlias } from "../extensions/shared/remote-machines.ts";
import type { SessionInfo, SessionSnapshotPayload } from "../extensions/shared/types.ts";
import { clearSettingsCache } from "../extensions/orchestrator/project-settings.ts";
import {
  SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
  authorizePidashServerBrowserRelay,
  buildSettingsRpcTargetBinding,
  mintSettingsRpcAuth,
} from "../extensions/orchestrator/settings-authority.ts";
import { createWsHubClient, resolveWsHubConnection, type WsHubClient } from "../extensions/shared/ws-hub-client.ts";
import {
  DEFAULT_PI_WS_PORT,
  WS_HUB_MACHINES_CHANGED_EVENT,
  WS_HUB_MACHINES_REX_STATUS_UPDATED_EVENT,
  type WsHubEventMessage,
} from "../extensions/shared/ws-hub-protocol.ts";
import type { PeerPoolCapacityBreakdown, RemoteMachineRexStatus } from "../extensions/shared/remote-machines.ts";
import { wsHubPeersToRegistryRows, type RegistryEntry } from "../extensions/coms/coms-registry.ts";
import type { RegistryRow, SpawnSlotReservation, SpawnSlotWaiter, SupervisionRecord } from "../extensions/coms/coms-registry-core.ts";
import { loadMergedDiscordEnv } from "../extensions/pidash/discord-config.ts";
import { resolveVoiceSttConfig } from "../extensions/pidash/discord-voice.ts";
import { createVoiceSessionTokenStore, createVoiceTranscribeRouter } from "../extensions/pidash/voice-route.ts";
import { ensureUiBuilt } from "../extensions/shared/daemon-health.ts";
import { createDaemonServer, parseBindArgFromArgv, resolveUiDir } from "./daemon-shared.ts";
import { collectUsage, createPidashApiRouter, type LiveTaskRecord } from "./pidash-api.ts";
import { setupDiscordBot, type DiscordBotHandle } from "./pidash-discord.ts";
import {
  authorizeSupervisedPeerBrowserAccess,
  classifyBrowserBroadcastAccess,
  createSessionViewState,
  handlePidashBrowserMessage,
  isClientAuthorizedForListenAddress,
  isLoopbackAddress,
  handlePidashBrowserSessionReload,
  sanitizeSessionForRemoteViewer,
  shouldDeliverSupervisedPeerBroadcast,
  shouldNotifyWorktreeChange,
  type ActiveAsyncAgentInfo,
  type PiClient,
} from "./pidash-session-state.ts";
import type { RuntimeCronSnapshot, SerializedAsyncAgentInfo } from "./ws-hub/runtime-handler.ts";
import type { SessionReloadResponse } from "./ws-hub/sessions-handler.ts";

const serverLog = createLogger("pidash-server");

const DEFAULT_PORT = 19190;
const PIDASH_UI_SESSION_COOKIE = "pidash_ui_session";

function hasValidUiSessionCookie(cookieHeader: string | undefined, expectedToken: string): boolean {
  if (!cookieHeader || !expectedToken) return false;
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name !== PIDASH_UI_SESSION_COOKIE) continue;
    const val = part.slice(eq + 1).trim();
    const actualBuf = Buffer.from(val, "utf8");
    if (actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

export function redactMachinesUpdateDataForRemote(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const obj = data as Record<string, unknown>;
  const machine =
    obj.machine && typeof obj.machine === "object" && !Array.isArray(obj.machine)
      ? (() => {
          const { identityFile: _redactedId, ...restMachine } = obj.machine as Record<string, unknown>;
          return restMachine;
        })()
      : obj.machine;
  const sync =
    obj.sync && typeof obj.sync === "object" && !Array.isArray(obj.sync)
      ? (() => {
          const { remoteSettingsPath: _redactedPath, ...restSync } = obj.sync as Record<string, unknown>;
          return restSync;
        })()
      : obj.sync;
  return { ...obj, machine, sync };
}

export function authorizeBrowserMachinesAction(opts: {
  rpcMethod: string;
  params: Record<string, unknown>;
  remoteAddress?: string;
  listenAddress: string;
  uiAuth?: { hasValidOrigin: boolean; hasValidUiSession: boolean };
}):
  | { ok: true; isRemoteBrowser: boolean; relayProof?: ReturnType<typeof authorizePidashServerBrowserRelay> }
  | { ok: false; error: string } {
  if (!isClientAuthorizedForListenAddress(opts.remoteAddress, opts.listenAddress)) {
    return { ok: false, error: "Remote machine actions are restricted to authorized clients for this pi_ws_bind." };
  }
  const isRemoteBrowser = !isLoopbackAddress(opts.remoteAddress);
  if (isRemoteBrowser && opts.rpcMethod === "attach" && opts.params.execute === true) {
    return { ok: false, error: "Executing local Rex attach is only allowed from loopback browsers." };
  }
  if (opts.rpcMethod === "update" || opts.rpcMethod === "import_rex" || opts.rpcMethod === "add" || isRemoteBrowser) {
    const relayAuth = authorizePidashServerBrowserRelay({
      hasValidOrigin: opts.uiAuth?.hasValidOrigin === true,
      hasValidUiSession: opts.uiAuth?.hasValidUiSession === true,
      source:
        opts.rpcMethod === "update"
          ? "pidash-server-machines-update"
          : `pidash-server-machines-${opts.rpcMethod}`,
    });
    if (!relayAuth.ok) {
      return { ok: false, error: relayAuth.error };
    }
    return { ok: true, isRemoteBrowser, relayProof: relayAuth };
  }
  return { ok: true, isRemoteBrowser };
}

export interface StartPidashServerOptions {
  port?: number;
  bind?: string;
  piWsUrl?: string;
  piWsToken?: string;
  piWsLockfilePath?: string;
  uiDir?: string;
  enableDiscord?: boolean;
  registerSignalHandlers?: boolean;
  /** Optional explicit daemon-internal settings auth secret override (tests). */
  settingsAuthSecret?: Buffer | string;
}

export interface PidashServerHandle {
  readonly port: number;
  readonly bind: string;
  readonly piWsUrl: string;
  readonly hubClient: WsHubClient;
  readonly piClients: Map<string, PiClient>;
  waitForHubReady(timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

interface SnapshotAllResult {
  sessions?: SessionInfo[];
  asyncAgents?: SerializedAsyncAgentInfo[];
  syncAgents?: Record<string, SerializedAsyncAgentInfo[]>;
  crons?: RuntimeCronSnapshot[];
  repoRoots?: Record<string, string>;
}

interface SessionSnapshotRpcResult {
  snapshot: SessionSnapshotPayload;
  pendingUiRequests: string[];
}

const DIRECT_WATCHER_PANEL_TYPES = new Set([
  "sessions-list",
  "models-list",
  "qa-list",
  "qa-jump-result",
  "session_tree",
  "worktrees-list",
  "worktrees-detail",
  "worktrees-op-result",
  "snapshot-op-result",
  "new-session-result",
]);

function normalizeExplicitWsClientUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    const isWs = parsed.protocol === "ws:" || parsed.protocol === "wss:";
    if (isHttp || (isWs && (parsed.pathname === "/" || parsed.pathname === ""))) {
      const wsProto = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "wss:" : "ws:";
      const host = formatHostForUrl(parsed.hostname.replace(/^\[|\]$/g, ""));
      const portPart = parsed.port ? `:${parsed.port}` : "";
      return `${wsProto}//${host}${portPart}/ws/client`;
    }
  } catch {
    // preserve raw string if unparseable
  }
  return raw;
}

export function resolvePiWsClientUrl(opts: { piWsUrl?: string; piWsLockfilePath?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const env = opts.env ?? process.env;
  if (opts.piWsUrl?.trim()) return normalizeExplicitWsClientUrl(opts.piWsUrl.trim());
  const explicit = env.PI_WS_URL?.trim();
  if (explicit) return normalizeExplicitWsClientUrl(explicit);

  const envHost = env.PI_WS_HOST?.trim() || "";
  const envPort = Number(env.PI_WS_PORT);
  const envBind = parseBindAddress(env.PI_WS_BIND);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    const host = envHost || resolveLocalProbeHost(envBind ?? DEFAULT_BIND_ADDRESS);
    return `ws://${formatHostForUrl(host)}:${envPort}/ws/client`;
  }

  const lockPath =
    opts.piWsLockfilePath?.trim() ||
    env.PI_WS_LOCKFILE?.trim() ||
    path.join(os.homedir(), ".pi", "pi-ws-server.lock");
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const lockPort = Number(raw?.port);
    if (Number.isInteger(lockPort) && lockPort > 0 && lockPort <= 65535) {
      const host = envHost || resolveLocalProbeHost(parseBindAddress(raw?.bind) ?? DEFAULT_BIND_ADDRESS);
      return `ws://${formatHostForUrl(host)}:${lockPort}/ws/client`;
    }
  } catch { /* fall back to default */ }

  const host = envHost || resolveLocalProbeHost(envBind ?? DEFAULT_BIND_ADDRESS);
  return `ws://${formatHostForUrl(host)}:${DEFAULT_PI_WS_PORT}/ws/client`;
}

export interface RexPeerLogsCacheEntry {
  scrollbackTail: string | null;
  exitStatus: { running: boolean; lastExit: number | null; pid: number | null } | null;
}

export interface CreateRexPeerLogsRefresherDeps {
  isConnected: () => boolean;
  getSupervisionRecords: () => ReadonlyArray<{
    remote?: boolean;
    machine?: string | null;
    rexBlockId?: string | null;
    stoppedAt?: string | null;
    exitedAt?: string | null;
    failedAt?: string | null;
  }>;
  fetchPeerLogs: (
    alias: string,
    blockId: string,
  ) => Promise<{
    capture?: { ok?: boolean; text?: string };
    process?: { ok?: boolean; running?: boolean; lastExit?: number | null; pid?: number | null };
  } | null>;
  cache: Record<string, RexPeerLogsCacheEntry>;
  onError?: (err: unknown, context: { machine?: string; blockId?: string }) => void;
}

export function createRexPeerLogsRefresher(deps: CreateRexPeerLogsRefresherDeps): () => Promise<void> {
  let inFlight = false;
  let pending = false;

  return async function refreshRexPeerLogs(): Promise<void> {
    if (!deps.isConnected()) return;
    if (inFlight) {
      pending = true;
      return;
    }
    inFlight = true;
    try {
      do {
        pending = false;
        const records = deps.getSupervisionRecords().slice();
        for (const rec of records) {
          if (!deps.isConnected()) break;
          if (rec.remote !== true || !rec.machine || !rec.rexBlockId || rec.stoppedAt || rec.exitedAt || rec.failedAt) {
            continue;
          }
          let logRes: Awaited<ReturnType<CreateRexPeerLogsRefresherDeps["fetchPeerLogs"]>> = null;
          try {
            logRes = await deps.fetchPeerLogs(rec.machine, rec.rexBlockId);
          } catch (err) {
            deps.onError?.(err, { machine: rec.machine, blockId: rec.rexBlockId });
            continue;
          }
          if (!deps.isConnected()) break;
          if (!logRes) continue;
          const stillActive = deps
            .getSupervisionRecords()
            .some(
              (r) =>
                r.remote === true &&
                r.machine === rec.machine &&
                r.rexBlockId === rec.rexBlockId &&
                !r.stoppedAt &&
                !r.exitedAt &&
                !r.failedAt,
            );
          if (!stillActive) continue;
          const cacheKey = `${rec.machine}::${rec.rexBlockId}`;
          deps.cache[cacheKey] = {
            scrollbackTail: logRes.capture?.ok ? String(logRes.capture.text ?? "") : null,
            exitStatus: logRes.process?.ok
              ? {
                  running: Boolean(logRes.process.running),
                  lastExit: typeof logRes.process.lastExit === "number" ? logRes.process.lastExit : null,
                  pid: typeof logRes.process.pid === "number" ? logRes.process.pid : null,
                }
              : null,
          };
        }
        if (deps.isConnected()) {
          const currentActiveKeys = new Set<string>();
          for (const r of deps.getSupervisionRecords()) {
            if (r.remote === true && r.machine && r.rexBlockId && !r.stoppedAt && !r.exitedAt && !r.failedAt) {
              currentActiveKeys.add(`${r.machine}::${r.rexBlockId}`);
            }
          }
          for (const existingKey of Object.keys(deps.cache)) {
            if (!currentActiveKeys.has(existingKey)) {
              delete deps.cache[existingKey];
            }
          }
        }
      } while (pending && deps.isConnected());
    } finally {
      inFlight = false;
    }
  };
}

export async function startPidashServer(opts: StartPidashServerOptions = {}): Promise<PidashServerHandle> {
  const requestedPort =
    opts.port !== undefined
      ? opts.port
      : parseInt(process.env.PI_PIDASH_PORT || "", 10) || DEFAULT_PORT;
  const listenAddress =
    opts.bind !== undefined
      ? (parseBindAddress(opts.bind) ?? DEFAULT_BIND_ADDRESS)
      : parseBindArgFromArgv(process.argv, process.env.PI_WS_BIND, DEFAULT_BIND_ADDRESS);
  const piWsUrl = resolvePiWsClientUrl({
    piWsUrl: opts.piWsUrl,
    piWsLockfilePath: opts.piWsLockfilePath,
  });
  const piWsToken = opts.piWsToken ?? (process.env.PI_WS_TOKEN?.trim() || undefined);
  const registerSignalHandlers = opts.registerSignalHandlers ?? true;

  const fetchHubUsage = (
    query: {
      period?: string | null;
      from?: string | null;
      to?: string | null;
      days?: string | null;
      project?: string | null;
      model?: string | null;
      sessionId?: string | null;
      activeDaysProject?: string | null;
      activeDaysSession?: string | null;
    },
  ): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> => {
    return new Promise((resolve) => {
      let url: URL;
      try {
        url = new URL(piWsUrl);
        url.protocol = url.protocol === "wss:" ? "https:" : "http:";
        url.pathname = "/api/usage";
        url.search = "";
        url.hash = "";
        const params: Record<string, string | null | undefined> = {
          period: query.period,
          from: query.from,
          to: query.to,
          days: query.days,
          project: query.project,
          model: query.model,
          session_id: query.sessionId,
          active_days_project: query.activeDaysProject,
          active_days_session: query.activeDaysSession,
        };
        for (const [key, value] of Object.entries(params)) {
          if (typeof value === "string" && value.trim()) url.searchParams.set(key, value.trim());
        }
      } catch (err: any) {
        resolve({ ok: false, status: 500, error: `Invalid pi-ws-server URL: ${err?.message ?? String(err)}` });
        return;
      }
      const transport = url.protocol === "https:" ? https : http;
      const headers: Record<string, string> = {};
      if (piWsToken) headers.Authorization = `Bearer ${piWsToken}`;
      const maxResponseBytes = 64 * 1024 * 1024;
      let settled = false;
      const finish = (result: { ok: true; data: unknown } | { ok: false; status: number; error: string }) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const req = transport.request(url, { method: "GET", headers, timeout: 5_000 }, (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        let tooLarge = false;
        res.on("data", (chunk: Buffer | string) => {
          if (tooLarge || settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          if (bytes > maxResponseBytes) {
            tooLarge = true;
            res.destroy();
            finish({ ok: false, status: 502, error: "pi-ws-server /api/usage response too large" });
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (tooLarge || settled) return;
          const body = Buffer.concat(chunks).toString("utf8");
          let parsed: any = null;
          try {
            parsed = body ? JSON.parse(body) : null;
          } catch {
            parsed = null;
          }
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300 && parsed && typeof parsed === "object") {
            finish({ ok: true, data: parsed });
            return;
          }
          const message =
            parsed && typeof parsed.error === "string"
              ? parsed.error
              : status >= 200 && status < 300
                ? "pi-ws-server /api/usage returned invalid JSON"
                : `pi-ws-server /api/usage returned HTTP ${status || "unknown"}`;
          finish({ ok: false, status: status >= 200 && status < 300 ? 502 : status || 502, error: message });
        });
      });
      req.on("error", (err: any) => {
        finish({ ok: false, status: 502, error: `pi-ws-server /api/usage unavailable: ${err?.message ?? String(err)}` });
      });
      req.on("timeout", () => {
        req.destroy();
        finish({ ok: false, status: 504, error: "pi-ws-server /api/usage timed out" });
      });
      req.end();
    });
  };
  const enableDiscord = opts.enableDiscord ?? true;

  function log(msg: string) {
    serverLog.info(msg);
  }

  // Pluggable event hooks — Discord bot registers here to receive pi events
  const piEventHooks: Array<(sessionId: string, event: any) => void> = [];
  let discordBotHandle: DiscordBotHandle | null = null;

  function emitPiEventHooks(sessionId: string, event: any): void {
    for (const hook of piEventHooks) {
      try {
        hook(sessionId, event);
      } catch (e: any) {
        log(`[discord] hook error: ${e.message}`);
      }
    }
  }

  // Live mirrors hydrated and incrementally updated from pi-ws-server /ws/client
  const activeAsyncAgents = new Map<string, ActiveAsyncAgentInfo>();
  const sessionSyncAgentsMap = new Map<string, ActiveAsyncAgentInfo[]>();
  const sessionCronSnapshots = new Map<string, RuntimeCronSnapshot>();
  const sessionRepoRootMap = new Map<string, string>();
  const liveComsPeers = new Map<string, RegistryRow>();
  let comsSupervisionRecords: SupervisionRecord[] = [];
  let comsSpawnSlots: SpawnSlotReservation[] = [];
  let comsPoolCapacity: PeerPoolCapacityBreakdown | null = null;
  let comsSpawnWaiters: SpawnSlotWaiter[] = [];
  const liveSessionTasks = new Map<string, { project: string | null; cname: string | null; tasks: LiveTaskRecord[] }>();
  let hubHasComs = false;
  let hubHasTask = false;
  const browserRemoteAddrMap = new WeakMap<any, string>();
  const browserUiAuthMap = new WeakMap<any, { hasValidOrigin: boolean; hasValidUiSession: boolean }>();
  const pendingSettingsReplyWs = new Map<string, any>();
  const browserUiSessionToken = crypto.randomBytes(32).toString("hex");

  const hubClient = createWsHubClient({
    url: piWsUrl,
    token: piWsToken,
    reconnect: true,
  });

  function createHubPeerWsProxy(sessionId: string): { readyState: number; send(raw: string): void } {
    const reportUndelivered = (what: string) =>
      sendToWatchers(sessionId, {
        type: "error",
        code: "not_delivered",
        sessionId,
        message: `The session did not confirm the last ${what}, so it may not have received it.`,
      });
    return {
      get readyState() {
        return hubClient.isConnected() ? 1 : 3;
      },
      send(raw: string) {
        let parsed: any;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object") return;

        if (parsed.type === "prompt") {
          void hubClient
            .rpc(
              "runtime",
              "prompt",
              {
                sessionId,
                text: parsed.text ?? "",
                ...(parsed.images ? { images: parsed.images } : {}),
                ...(parsed.delivery ? { delivery: parsed.delivery } : {}),
              },
              { targetSessionId: sessionId },
            )
            .catch((err: any) => {
              serverLog.warn("hub_prompt_rpc_failed", { sessionId, error: err?.message ?? String(err) });
              reportUndelivered("message");
            });
          return;
        }

        if (parsed.type === "extension_ui_response") {
          void hubClient
            .rpc(
              "runtime",
              "uiResponse",
              {
                sessionId,
                id: parsed.id,
                ...(parsed.value !== undefined ? { value: parsed.value } : {}),
                ...(parsed.confirmed !== undefined ? { confirmed: parsed.confirmed } : {}),
                ...(parsed.cancelled ? { cancelled: true } : {}),
              },
              { targetSessionId: sessionId },
            )
            .catch((err: any) => {
              serverLog.warn("hub_ui_response_rpc_failed", { sessionId, error: err?.message ?? String(err) });
              reportUndelivered("answer");
            });
          return;
        }

        if (parsed.type === "pidash-command") {
          const cmdParams: Record<string, unknown> = { ...parsed, sessionId };
          let settingsReplyWs: any = null;
          if (parsed.command === "settings-set") {
            const authToken = typeof parsed._settingsAuth === "string" ? parsed._settingsAuth : "";
            settingsReplyWs = authToken ? pendingSettingsReplyWs.get(authToken) : null;
            if (authToken) pendingSettingsReplyWs.delete(authToken);
            if (!authToken) {
              serverLog.warn("pidash_proxy_settings_set_missing_auth", { sessionId });
              return;
            }
          }
          void hubClient
            .rpc(
              "runtime",
              "command",
              cmdParams,
              { targetSessionId: sessionId },
            )
            .catch((err: any) => {
              const errMsg = err?.message ?? String(err);
              serverLog.warn("hub_command_rpc_failed", {
                sessionId,
                command: parsed.command,
                error: errMsg,
              });
              if (parsed.command === "settings-set" && settingsReplyWs) {
                try {
                  settingsReplyWs.send(
                    JSON.stringify({
                      type: "settings-error",
                      scope: parsed.scope,
                      key: parsed.key,
                      error: errMsg,
                    }),
                  );
                } catch {}
              }
            });
        }
      },
    };
  }

  function upsertMirroredSession(session: SessionInfo): PiClient {
    const existing = piClients.get(session.sessionId);
    const wsProxy = session.active ? createHubPeerWsProxy(session.sessionId) : null;
    if (existing) {
      existing.session = { ...session };
      existing.ws = wsProxy;
      existing.viewState.model = session.model || existing.viewState.model;
      existing.viewState.streaming = session.streaming === true;
      return existing;
    }
    const created: PiClient = {
      ws: wsProxy,
      session: { ...session },
      viewState: createSessionViewState(session),
      pendingUiRequests: new Map(),
      replaying: false,
      connectionGeneration: 1,
    };
    piClients.set(session.sessionId, created);
    return created;
  }

  function sendToWatchers(sessionId: string, eventOrRaw: object | string) {
    const session = piClients.get(sessionId)?.session;
    sendToMatchingBrowsers(
      (browser, watchId) =>
        watchId === sessionId &&
        shouldDeliverSupervisedPeerBroadcast({
          session,
          remoteAddress: browserRemoteAddrMap.get(browser),
          listenAddress,
        }),
      eventOrRaw,
    );
  }

  function broadcastAuthorizedBrowsers(session: SessionInfo | undefined, eventOrRaw: object | string) {
    sendToMatchingBrowsers(
      (browser) =>
        shouldDeliverSupervisedPeerBroadcast({
          session,
          remoteAddress: browserRemoteAddrMap.get(browser),
          listenAddress,
        }),
      eventOrRaw,
    );
  }

  function sendVoiceCapabilities(ws: any, remoteAddress: string | undefined): void {
    const sttConfigured =
      resolveVoiceSttConfig(loadMergedDiscordEnv(process.env, process.env.HOME)).backend !== null;
    const token = sttConfigured ? voiceTokenStore.issue(ws, remoteAddress) : null;
    if (!token) voiceTokenStore.revoke(ws);
    const enabled = Boolean(token && sttConfigured);
    try {
      ws.send(
        JSON.stringify({
          type: "voice_capabilities",
          enabled,
          ...(enabled && token ? { token } : {}),
        }),
      );
    } catch {
      // ignore send failures on closing sockets
    }
  }

  function postWsHubReload(
    payload: Record<string, unknown>,
  ): Promise<SessionReloadResponse | { ok: false; error: string } | null> {
    const target = resolveWsHubConnection({
      wsHubUrl: piWsUrl,
      wsHubToken: piWsToken,
      lockfilePath: opts.piWsLockfilePath,
    });
    if (!target) return Promise.resolve(null);
    return new Promise((resolve) => {
      const body = JSON.stringify(payload);
      const headers: Record<string, string | number> = {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body, "utf8"),
        ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
      };
      const reqFn = target.httpBaseUrl.startsWith("https:") ? https.request : http.request;
      const req = reqFn(
        {
          hostname: target.host,
          port: target.port,
          path: "/api/reload",
          method: "POST",
          headers,
          timeout: 12_000,
          agent: false,
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            if (raw.length < 256_000) raw += chunk;
          });
          res.on("end", () => {
            try {
              const parsed = JSON.parse(raw);
              if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                resolve(parsed as SessionReloadResponse);
                return;
              }
              resolve({ ok: false, error: parsed?.error ?? `HTTP ${res.statusCode}` });
            } catch {
              resolve({ ok: false, error: `HTTP ${res.statusCode ?? 0}` });
            }
          });
        },
      );
      req.on("error", (err) => resolve({ ok: false, error: err?.message ?? String(err) }));
      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, error: "timeout" });
      });
      req.write(body);
      req.end();
    });
  }

  function handleBrowserSessionReload(ws: any, parsed: any): void {
    handlePidashBrowserSessionReload({
      ws,
      parsed,
      listenAddress,
      remoteAddress: browserRemoteAddrMap.get(ws),
      piClients,
      postReload: postWsHubReload,
    });
  }

  const ALLOWED_MACHINES_ACTIONS = new Set([
    "rex_status",
    "peer_logs",
    "attach",
    "probe",
    "sync_rex",
    "update",
    "machines_update",
    "discover_rex",
    "import_rex",
    "add",
  ]);
  const rexStatusCache: {
    local?: {
      ok: boolean;
      version: string | null;
      apiRev?: number | null;
      supportedApiMin?: number | null;
      supportedApiMax?: number | null;
    };
    machines: Record<string, RemoteMachineRexStatus>;
  } = { machines: {} };
  const REX_DISCOVERY_CACHE_TTL_MS = 30_000;
  type RexDiscoveryCacheEntry = {
    ok: boolean;
    hosts: any[];
    importableCount: number;
    usedFallback?: boolean;
    error?: string | null;
  };
  let rexDiscoveryCache: RexDiscoveryCacheEntry | null = null;
  let rexDiscoveryFetchedAt = 0;
  let rexDiscoveryInFlight: Promise<RexDiscoveryCacheEntry | null> | null = null;

  function refreshRexDiscoveryFromHub(): Promise<RexDiscoveryCacheEntry | null> {
    if (!hubClient.isConnected()) return Promise.resolve(rexDiscoveryCache);
    if (rexDiscoveryInFlight) return rexDiscoveryInFlight;
    const task = hubClient
      .rpc<{
        ok?: boolean;
        hosts?: any[];
        importableCount?: number;
        usedFallback?: boolean;
        error?: string;
      }>("machines", "discover_rex", {}, { timeoutMs: 4_000 })
      .then((res) => {
        if (res && typeof res === "object") {
          rexDiscoveryCache = {
            ok: Boolean(res.ok),
            hosts: Array.isArray(res.hosts) ? res.hosts : [],
            importableCount: typeof res.importableCount === "number" ? res.importableCount : 0,
            ...(typeof res.usedFallback === "boolean" ? { usedFallback: res.usedFallback } : {}),
            ...(typeof res.error === "string" ? { error: res.error } : {}),
          };
          rexDiscoveryFetchedAt = Date.now();
        }
        return rexDiscoveryCache;
      })
      .catch(() => rexDiscoveryCache)
      .finally(() => {
        if (rexDiscoveryInFlight === task) rexDiscoveryInFlight = null;
      });
    rexDiscoveryInFlight = task;
    return task;
  }
  const rexPeerLogsCache: Record<string, RexPeerLogsCacheEntry> = {};
  let rexRefreshInFlight = false;

  const refreshRexPeerLogsFromHub = createRexPeerLogsRefresher({
    isConnected: () => hubClient.isConnected(),
    getSupervisionRecords: () => comsSupervisionRecords,
    fetchPeerLogs: (alias, blockId) =>
      hubClient.rpc<{
        capture?: { ok?: boolean; text?: string };
        process?: { ok?: boolean; running?: boolean; lastExit?: number | null; pid?: number | null };
      }>("machines", "peer_logs", { alias, blockId, tailLines: 50 }, { timeoutMs: 10_000 }),
    cache: rexPeerLogsCache,
    onError: (err, ctx) => {
      serverLog.debug("rex_peer_logs_refresh_failed", {
        machine: ctx.machine ?? null,
        blockId: ctx.blockId ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
    },
  });

  async function refreshRexStateFromHub(): Promise<void> {
    if (rexRefreshInFlight || !hubClient.isConnected()) return;
    rexRefreshInFlight = true;
    try {
      const listRes = await hubClient
        .rpc<{ enabled?: boolean; machines?: Array<{ alias?: string; effectiveTransport?: string }> }>("machines", "list", {})
        .catch(() => null);
      if (!listRes || listRes.enabled !== true) return;
      const localRes = await hubClient
        .rpc<{
          local?: {
            ok?: boolean;
            version?: string | null;
            apiRev?: number | null;
            supportedApiMin?: number | null;
            supportedApiMax?: number | null;
          };
        }>("machines", "rex_status", {})
        .catch(() => null);
      if (localRes?.local && typeof localRes.local.ok === "boolean") {
        rexStatusCache.local = {
          ok: localRes.local.ok,
          version: localRes.local.version ?? null,
          ...(localRes.local.apiRev !== undefined ? { apiRev: localRes.local.apiRev } : {}),
          ...(localRes.local.supportedApiMin !== undefined ? { supportedApiMin: localRes.local.supportedApiMin } : {}),
          ...(localRes.local.supportedApiMax !== undefined ? { supportedApiMax: localRes.local.supportedApiMax } : {}),
        };
      }
      const machines = Array.isArray(listRes.machines) ? listRes.machines : [];
      for (const m of machines) {
        if (!m?.alias) continue;
        const st = await hubClient
          .rpc<{ machine?: RemoteMachineRexStatus }>("machines", "rex_status", { alias: m.alias }, { timeoutMs: 12_000 })
          .catch(() => null);
        if (st?.machine) {
          rexStatusCache.machines[m.alias] = st.machine;
        }
      }
      await refreshRexPeerLogsFromHub();
    } finally {
      rexRefreshInFlight = false;
    }
  }

  function handleBrowserMachinesAction(ws: any, parsed: any): void {
    const requestId = typeof parsed?.requestId === "string" ? parsed.requestId : null;
    const action = typeof parsed?.action === "string" ? parsed.action : "";
    const params = parsed?.params && typeof parsed.params === "object" && !Array.isArray(parsed.params) ? parsed.params : {};
    const remoteAddress = browserRemoteAddrMap.get(ws);
    const sendReply = (reply: Record<string, unknown>) => {
      try {
        ws.send(JSON.stringify({ type: "machines-action-result", requestId, action, ...reply }));
      } catch {
        /* closing socket */
      }
    };
    if (!ALLOWED_MACHINES_ACTIONS.has(action)) {
      sendReply({ ok: false, error: `Unsupported machines action: ${action}` });
      return;
    }
    const rpcMethod = action === "machines_update" ? "update" : action;
    const access = authorizeBrowserMachinesAction({
      rpcMethod,
      params,
      remoteAddress,
      listenAddress,
      uiAuth: browserUiAuthMap.get(ws),
    });
    if (!access.ok) {
      serverLog.warn("pidash_browser_machines_action_forbidden", {
        action,
        remoteAddress: remoteAddress ?? "unknown",
        listenAddress,
        error: access.error,
      });
      sendReply({ ok: false, error: access.error });
      return;
    }
    if (!hubClient.isConnected()) {
      sendReply({ ok: false, error: "pi-ws-server hub is not connected." });
      return;
    }
    const { isRemoteBrowser, relayProof } = access;
    let rpcParams: Record<string, unknown> = params;
    if (rpcMethod === "update" || rpcMethod === "add") {
      if (!relayProof || !relayProof.ok) {
        sendReply({ ok: false, error: "Forbidden: missing browser UI authorization proof" });
        return;
      }
      const { _settingsAuth: _stripped, ...cleanParams } = params;
      const aliasCheck = validateRemoteMachineAlias(cleanParams.alias);
      if (!aliasCheck.ok) {
        sendReply({ ok: false, error: aliasCheck.error });
        return;
      }
      const authAction = rpcMethod === "add" ? "machines.add" : "machines.update";
      let settingsAuth: string;
      try {
        settingsAuth = mintSettingsRpcAuth(relayProof.proof, {
          action: authAction,
          binding: buildSettingsRpcTargetBinding("machines", "global", aliasCheck.value),
          secret: opts.settingsAuthSecret,
        });
      } catch (err: any) {
        const errMsg = err instanceof Error ? err.message : String(err);
        serverLog.warn("pidash_browser_machines_auth_mint_failed", {
          action: authAction,
          alias: aliasCheck.value,
          error: errMsg,
        });
        sendReply({ ok: false, error: `Failed to authorize remote machine ${rpcMethod}` });
        return;
      }
      rpcParams = { ...cleanParams, alias: aliasCheck.value, _settingsAuth: settingsAuth };
    } else if (rpcMethod === "import_rex") {
      if (!relayProof || !relayProof.ok) {
        sendReply({ ok: false, error: "Forbidden: missing browser UI authorization proof" });
        return;
      }
      const { _settingsAuth: _stripped, ...cleanParams } = params;
      let settingsAuth: string;
      try {
        settingsAuth = mintSettingsRpcAuth(relayProof.proof, {
          action: "machines.import_rex",
          binding: buildSettingsRpcTargetBinding("machines", "global", "import_rex"),
          secret: opts.settingsAuthSecret,
        });
      } catch (err: any) {
        const errMsg = err instanceof Error ? err.message : String(err);
        serverLog.warn("pidash_browser_machines_import_rex_auth_mint_failed", {
          error: errMsg,
        });
        sendReply({ ok: false, error: "Failed to authorize Rex machine import" });
        return;
      }
      rpcParams = { ...cleanParams, _settingsAuth: settingsAuth };
    }
    const rpcTimeoutMs = rpcMethod === "sync_rex" ? DEFAULT_REX_SYNC_RPC_TIMEOUT_MS : 25_000;
    void hubClient
      .rpc("machines", rpcMethod, rpcParams, { timeoutMs: rpcTimeoutMs })
      .then((data: any) => {
        if (rpcMethod === "update" || rpcMethod === "add" || rpcMethod === "import_rex") {
          clearSettingsCache();
          rexDiscoveryFetchedAt = 0;
        }
        let safeData = data;
        if (isRemoteBrowser && data && typeof data === "object" && !Array.isArray(data)) {
          if (rpcMethod === "update") {
            safeData = redactMachinesUpdateDataForRemote(data);
          } else if (rpcMethod === "add") {
            const { plaintextToken: _pt, hubToken: _ht, ...restAdd } = data as Record<string, unknown>;
            const safeMachine =
              restAdd.machine && typeof restAdd.machine === "object" && !Array.isArray(restAdd.machine)
                ? (() => {
                    const { identityFile: _id, rexId: _rid, rexHostId: _rhid, ...restM } = restAdd.machine as Record<string, unknown>;
                    return restM;
                  })()
                : restAdd.machine;
            const safeProv =
              restAdd.provisioning && typeof restAdd.provisioning === "object" && !Array.isArray(restAdd.provisioning)
                ? (() => {
                    const { remoteSettingsPath: _rp, ...restP } = restAdd.provisioning as Record<string, unknown>;
                    return restP;
                  })()
                : restAdd.provisioning;
            safeData = { ...restAdd, machine: safeMachine, provisioning: safeProv };
          } else if (rpcMethod === "discover_rex" && Array.isArray(data.hosts)) {
            safeData = {
              ...data,
              error: undefined,
              hosts: data.hosts.map((h: any) => ({
                label: h.label,
                alias: h.alias,
                host: h.host,
                port: h.port,
                user: h.user,
                endpoints: [],
                source: null,
                managedBy: h.managedBy ?? null,
                addedFrom: null,
                from: h.from ?? null,
                alreadyConfigured: Boolean(h.alreadyConfigured),
                matchedAlias: h.matchedAlias ?? null,
                importable: Boolean(h.importable),
                reason: h.reason ?? null,
              })),
            };
          } else if (rpcMethod === "import_rex") {
            const redactList = (arr: unknown) =>
              Array.isArray(arr)
                ? arr.map((m: any) => {
                    if (!m || typeof m !== "object") return m;
                    const { identityFile: _id, rexId: _rid, rexHostId: _rhid, ...rest } = m as Record<string, unknown>;
                    return rest;
                  })
                : arr;
            safeData = {
              ...data,
              error: undefined,
              imported: redactList(data.imported),
              machines: redactList(data.machines),
            };
          }
        }
        if (rpcMethod === "discover_rex" && data && typeof data === "object") {
          rexDiscoveryCache = {
            ok: Boolean(data.ok),
            hosts: Array.isArray(data.hosts) ? data.hosts : [],
            importableCount: typeof data.importableCount === "number" ? data.importableCount : 0,
            ...(typeof data.usedFallback === "boolean" ? { usedFallback: data.usedFallback } : {}),
            ...(typeof data.error === "string" ? { error: data.error } : {}),
          };
          rexDiscoveryFetchedAt = Date.now();
        } else if (rpcMethod === "rex_status") {
          if (data?.local && typeof data.local.ok === "boolean") {
            rexStatusCache.local = {
              ok: data.local.ok,
              version: data.local.version ?? null,
              ...(data.local.apiRev !== undefined ? { apiRev: data.local.apiRev } : {}),
              ...(data.local.supportedApiMin !== undefined ? { supportedApiMin: data.local.supportedApiMin } : {}),
              ...(data.local.supportedApiMax !== undefined ? { supportedApiMax: data.local.supportedApiMax } : {}),
            };
          }
          if (data?.machine && typeof params.alias === "string") {
            rexStatusCache.machines[params.alias] = data.machine as RemoteMachineRexStatus;
          }
        } else if (rpcMethod === "sync_rex" && typeof params.alias === "string" && data?.rexStatus) {
          rexStatusCache.machines[params.alias] = data.rexStatus as RemoteMachineRexStatus;
        } else if (rpcMethod === "probe" && typeof params.alias === "string" && data?.rexStatus) {
          rexStatusCache.machines[params.alias] = data.rexStatus as RemoteMachineRexStatus;
        } else if (rpcMethod === "peer_logs" && typeof params.alias === "string" && typeof params.blockId === "string") {
          rexPeerLogsCache[`${params.alias}::${params.blockId}`] = {
            scrollbackTail: data?.capture?.ok ? String(data.capture.text ?? "") : null,
            exitStatus: data?.process?.ok
              ? {
                  running: Boolean(data.process.running),
                  lastExit: typeof data.process.lastExit === "number" ? data.process.lastExit : null,
                  pid: typeof data.process.pid === "number" ? data.process.pid : null,
                }
              : null,
          };
        }
        sendReply({ ok: true, data: safeData });
      })
      .catch((err: any) => {
        const msg = err instanceof Error ? err.message : String(err);
        serverLog.warn("machines_action_rpc_failed", { action, error: msg });
        sendReply({ ok: false, error: msg });
      });
  }

  /** Open questions of one session, for the overview page: the browser gets them without watching it. */
  function handleBrowserPendingPrompts(ws: any, parsed: any): void {
    const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : "";
    const target = piClients.get(sessionId)?.session;
    if (!target) return;
    const auth = authorizeSupervisedPeerBrowserAccess({
      targetSession: target,
      remoteAddress: browserRemoteAddrMap.get(ws),
      listenAddress,
    });
    if (!auth.allowed) {
      serverLog.warn("supervised_peer_prompts_rejected", { sessionId, reason: auth.reason });
      return;
    }
    void hubClient
      .rpc<SessionSnapshotRpcResult>("runtime", "session.snapshot", { sessionId })
      .then((res) => {
        const requests = (res.pendingUiRequests ?? []).map((raw) => JSON.parse(raw));
        serverLog.debug("pending_prompts_sent", { sessionId, count: requests.length });
        ws.send(JSON.stringify({ type: "pending-prompts", sessionId, requests }));
      })
      .catch((err: any) => {
        serverLog.error("pending_prompts_failed", { sessionId, error: err?.stack ?? String(err) });
        ws.send(JSON.stringify({ type: "pending-prompts", sessionId, requests: null }));
      });
  }

  function handleBrowserMessage(ws: any, parsed: any): void {
    if (parsed?.type === "pending-prompts") {
      handleBrowserPendingPrompts(ws, parsed);
      return;
    }
    if (parsed?.type === "voice-capabilities") {
      sendVoiceCapabilities(ws, browserRemoteAddrMap.get(ws));
      return;
    }
    if (parsed?.type === "session-reload") {
      handleBrowserSessionReload(ws, parsed);
      return;
    }
    if (parsed?.type === "machines-action") {
      handleBrowserMachinesAction(ws, parsed);
      return;
    }
    if (parsed?.type === "machines_update") {
      handleBrowserMachinesAction(ws, { ...parsed, action: "machines_update" });
      return;
    }
    if (parsed?.type === "pidash-command" && parsed?.command === "settings-set") {
      const { _settingsAuth: _stripped, ...cleanParsed } = parsed;
      const uiAuth = browserUiAuthMap.get(ws);
      const relayAuth = authorizePidashServerBrowserRelay({
        hasValidOrigin: uiAuth?.hasValidOrigin === true,
        hasValidUiSession: uiAuth?.hasValidUiSession === true,
      });
      if (!relayAuth.ok) {
        serverLog.warn("pidash_browser_settings_set_forbidden", {
          scope: cleanParsed.scope,
          key: cleanParsed.key,
          hasValidOrigin: uiAuth?.hasValidOrigin === true,
          hasValidUiSession: uiAuth?.hasValidUiSession === true,
        });
        try {
          ws.send(
            JSON.stringify({
              type: "settings-error",
              scope: cleanParsed.scope,
              key: cleanParsed.key,
              error: relayAuth.error,
            }),
          );
        } catch {}
        return;
      }
      let settingsAuth: string;
      const targetSessionId =
        (typeof cleanParsed.sessionId === "string" && cleanParsed.sessionId.trim()) ||
        (typeof browserWatchMap.get(ws) === "string" ? String(browserWatchMap.get(ws)).trim() : "");
      try {
        settingsAuth = mintSettingsRpcAuth(relayAuth.proof, {
          action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
          binding: buildSettingsRpcTargetBinding(targetSessionId, cleanParsed.scope, cleanParsed.key),
          secret: opts.settingsAuthSecret,
        });
      } catch (err: any) {
        const errMsg = err instanceof Error ? err.message : String(err);
        serverLog.warn("pidash_browser_settings_auth_mint_failed", {
          scope: cleanParsed.scope,
          key: cleanParsed.key,
          error: errMsg,
        });
        try {
          ws.send(
            JSON.stringify({
              type: "settings-error",
              scope: cleanParsed.scope,
              key: cleanParsed.key,
              error: "Failed to authorize settings change",
            }),
          );
        } catch {}
        return;
      }
      pendingSettingsReplyWs.set(settingsAuth, ws);
      try {
        handlePidashBrowserMessage({
          ws,
          parsed: { ...cleanParsed, _settingsAuth: settingsAuth },
          piClients,
          watchedSessionId: browserWatchMap.get(ws),
          remoteAddress: browserRemoteAddrMap.get(ws),
          listenAddress,
          onLog: log,
        });
      } finally {
        pendingSettingsReplyWs.delete(settingsAuth);
      }
      return;
    }
    handlePidashBrowserMessage({
      ws,
      parsed,
      piClients,
      watchedSessionId: browserWatchMap.get(ws),
      remoteAddress: browserRemoteAddrMap.get(ws),
      listenAddress,
      onLog: log,
    });
  }

  const voiceTokenStore = createVoiceSessionTokenStore({
    getBind: () => listenAddress,
  });

  function resolveSessionTaskMeta(sessionId: string): { project: string | null; cname: string | null } {
    const existing = liveSessionTasks.get(sessionId);
    const client = piClients.get(sessionId)?.session;
    let peerRow: RegistryRow | undefined = liveComsPeers.get(sessionId);
    if (!peerRow) {
      for (const row of liveComsPeers.values()) {
        if (row.piSessionId === sessionId) {
          peerRow = row;
          break;
        }
      }
    }
    const project = client?.comsProject ?? peerRow?.project ?? existing?.project ?? null;
    const cname = client?.comsName ?? peerRow?.name ?? existing?.cname ?? null;
    return { project, cname };
  }

  function getCachedLiveTasks(): LiveTaskRecord[] {
    const out: LiveTaskRecord[] = [];
    for (const [sessionId, entry] of liveSessionTasks.entries()) {
      const meta = resolveSessionTaskMeta(sessionId);
      const project = entry.project ?? meta.project;
      const cname = entry.cname ?? meta.cname;
      for (const task of entry.tasks) {
        out.push({
          ...task,
          sessionId: task.sessionId ?? sessionId,
          ...(project || task.project ? { project: task.project ?? project } : {}),
          ...(cname || task.cname ? { cname: task.cname ?? cname } : {}),
        });
      }
    }
    return out;
  }

  function replaceSessionTasksSnapshot(
    allTasks: LiveTaskRecord[],
    touched?: Set<string> | null,
  ): void {
    const grouped = new Map<string, { project: string | null; cname: string | null; tasks: LiveTaskRecord[] }>();
    for (const raw of allTasks) {
      if (!raw || typeof raw !== "object") continue;
      const sid = typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId.trim() : "";
      if (!sid) continue;
      let bucket = grouped.get(sid);
      if (!bucket) {
        const meta = resolveSessionTaskMeta(sid);
        bucket = {
          project: (typeof raw.project === "string" && raw.project.trim() ? raw.project.trim() : null) ?? meta.project,
          cname: (typeof raw.cname === "string" && raw.cname.trim() ? raw.cname.trim() : null) ?? meta.cname,
          tasks: [],
        };
        grouped.set(sid, bucket);
      }
      bucket.tasks.push(raw);
    }
    for (const [sid, bucket] of grouped.entries()) {
      if (!touched?.has(sid)) {
        liveSessionTasks.set(sid, bucket);
      }
    }
    for (const existingSid of Array.from(liveSessionTasks.keys())) {
      if (!grouped.has(existingSid) && !touched?.has(existingSid)) {
        liveSessionTasks.delete(existingSid);
      }
    }
  }

  const pidashApiDeps = {
    getPort: () => daemon.getPort(),
    getBind: () => listenAddress,
    getPiClients: () => piClients,
    getLivePeers: () => [...liveComsPeers.values()],
    getSupervisionRecords: () => comsSupervisionRecords,
    getSpawnSlots: () => comsSpawnSlots,
    getSpawnWaiters: () => comsSpawnWaiters,
    getPoolCapacity: () => comsPoolCapacity,
    fetchPoolCapacity: async (): Promise<PeerPoolCapacityBreakdown | null> => {
      if (!hubClient.isConnected() || !hubHasComs) return comsPoolCapacity;
      try {
        const cap = await hubClient.rpc<PeerPoolCapacityBreakdown>("coms", "capacity", {});
        if (cap && cap.local && cap.remote && cap.total) {
          comsPoolCapacity = cap;
          return cap;
        }
      } catch { /* fall back to cached hub snapshot */ }
      return comsPoolCapacity;
    },
    getLiveTasks: () => getCachedLiveTasks(),
    fetchLiveTasks: async (query: {
      session: string | null;
      project: string | null;
      assignee: "all" | "user" | "llm";
      remoteCaller: boolean;
    }): Promise<LiveTaskRecord[] | null> => {
      if (!hubClient.isConnected() || !hubHasTask) return null;
      try {
        const res = await hubClient.rpc<{ tasks?: LiveTaskRecord[] }>(
          "task",
          "list",
          {
            ...(query.session ? { session: query.session } : {}),
            ...(query.project ? { project: query.project } : {}),
            assignee: query.assignee,
          },
          { timeoutMs: 3_000 },
        );
        return Array.isArray(res?.tasks) ? res.tasks : [];
      } catch (err: any) {
        serverLog.warn("hub_tasks_fetch_failed", {
          session: query.session,
          project: query.project,
          error: err?.message ?? String(err),
        });
        return null;
      }
    },
    getBrowserCount: () => browserClients.size,
    getAsyncAgents: () => activeAsyncAgents.values(),
    getSyncAgents: () => Array.from(sessionSyncAgentsMap.values()).flat(),
    getLiveCrons: () => sessionCronSnapshots.values(),
    getStartupError: () => getStartupError(),
    fetchUsage: fetchHubUsage,
    getDiscordStatus: (cwd?: string | null) => discordBotHandle?.getStatus(cwd) ?? null,
    getRexStatus: () => (rexStatusCache.local || Object.keys(rexStatusCache.machines).length > 0 ? rexStatusCache : null),
    getRexDiscovery: () => rexDiscoveryCache,
    fetchRexDiscovery: async () => {
      if (!hubClient.isConnected()) return rexDiscoveryCache;
      const age = Date.now() - rexDiscoveryFetchedAt;
      if (rexDiscoveryCache !== null) {
        if (age >= REX_DISCOVERY_CACHE_TTL_MS) {
          void refreshRexDiscoveryFromHub();
        }
        return rexDiscoveryCache;
      }
      return await refreshRexDiscoveryFromHub();
    },
    getRexPeerLogs: () => (Object.keys(rexPeerLogsCache).length > 0 ? rexPeerLogsCache : null),
  };

  const pidashApiRouter = createPidashApiRouter(pidashApiDeps);

  const voiceTranscribeRouter = createVoiceTranscribeRouter({
    getPort: () => daemon.getPort(),
    getBind: () => listenAddress,
    verifyToken: (token, remoteAddress) => voiceTokenStore.verify(token, remoteAddress),
  });

  const handleMachineImageSyncRoute = (
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): boolean => {
    if (url.pathname !== "/api/machines/sync-image") return false;
    const sendJson = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(payload, "utf8"),
      });
      res.end(payload);
    };
    if ((req.method || "GET").toUpperCase() !== "POST") {
      sendJson(405, { ok: false, error: "Method not allowed" });
      return true;
    }
    const origin = req.headers.origin;
    if (origin && !isAllowedDaemonOrigin(origin, req.headers.host, listenAddress)) {
      serverLog.warn("pidash_machine_sync_image_rejected_origin", { origin, host: req.headers.host });
      sendJson(403, { ok: false, error: "Forbidden Origin header" });
      return true;
    }
    if (!isLocalHostClient(req.socket.remoteAddress, listenAddress, req.socket.localAddress)) {
      serverLog.warn("pidash_machine_sync_image_rejected_remote", { remoteAddress: req.socket.remoteAddress ?? null });
      sendJson(403, { ok: false, error: "Remote Podman image sync is restricted to local callers" });
      return true;
    }
    const contentType = String(req.headers["content-type"] ?? "").trim().toLowerCase();
    if (!/^application\/json(?:\s*;|$)/.test(contentType)) {
      sendJson(415, { ok: false, error: "Content-Type must be application/json" });
      return true;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > 16 * 1024) {
        done = true;
        sendJson(413, { ok: false, error: "Request body too large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      let parsed: Record<string, unknown>;
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        const obj = raw ? JSON.parse(raw) : {};
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          sendJson(400, { ok: false, error: "JSON body must be an object" });
          return;
        }
        parsed = obj as Record<string, unknown>;
      } catch {
        sendJson(400, { ok: false, error: "Invalid JSON body" });
        return;
      }
      const aliasCheck = validateRemoteMachineAlias(parsed.alias);
      if (!aliasCheck.ok) {
        sendJson(400, { ok: false, error: aliasCheck.error });
        return;
      }
      if (!hubClient.isConnected()) {
        sendJson(503, { ok: false, error: "pi-ws-server is currently unavailable" });
        return;
      }
      void hubClient
        .rpc<Record<string, unknown>>("machines", "sync_image", { alias: aliasCheck.value }, { timeoutMs: 1_800_000 })
        .then((result) => {
          sendJson(result?.ok ? 200 : 502, result);
        })
        .catch((err: any) => {
          const msg = err instanceof Error ? err.message : String(err);
          serverLog.warn("pidash_machine_sync_image_rpc_failed", { alias: aliasCheck.value, error: msg });
          sendJson(502, { ok: false, error: msg });
        });
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      sendJson(400, { ok: false, error: "Failed to read request body" });
    });
    return true;
  };

  const daemon = createDaemonServer({
    port: requestedPort,
    uiDir:
      opts.uiDir ??
      resolveUiDir(process.argv[1], import.meta.url, "..", "extensions", "pidash", "pidash-ui", "dist"),
    uiName: "pidash-ui",
    log,
    listenAddress,
    disablePiWs: true,
    registerSignalHandlers,

    extraApiRoutes: (url, req, res) => {
      if (
        (req.method || "GET").toUpperCase() === "GET" &&
        (url.pathname === "/" || url.pathname === "/index.html") &&
        (!req.headers.host || isValidDaemonHostHeader(req.headers.host, listenAddress))
      ) {
        res.setHeader(
          "Set-Cookie",
          `${PIDASH_UI_SESSION_COOKIE}=${browserUiSessionToken}; HttpOnly; SameSite=Strict; Path=/`,
        );
      }
      return (
        handleMachineImageSyncRoute(url, req, res) ||
        pidashApiRouter(url, req, res) ||
        voiceTranscribeRouter(url, req, res)
      );
    },

    onPiMessage: () => {},
    onPiClose: () => {},

    onBrowserWatch: (ws, watchId, client) => {
      if (!watchId) return null;
      const remoteAddress = browserRemoteAddrMap.get(ws);
      const auth = authorizeSupervisedPeerBrowserAccess({
        targetSession: client?.session,
        remoteAddress,
        listenAddress,
      });
      if (!auth.allowed) {
        serverLog.warn("supervised_peer_watch_rejected", {
          sessionId: watchId,
          remoteAddress: remoteAddress ?? "unknown",
          reason: auth.reason,
        });
        try {
          ws.send(
            JSON.stringify({
              type: "watch_denied",
              sessionId: watchId,
              reason: auth.reason,
              message: auth.reason,
            }),
          );
        } catch {}
        return null;
      }

      if (hubClient.isConnected()) {
        void hubClient
          .rpc<SessionSnapshotRpcResult>("runtime", "session.snapshot", { sessionId: watchId })
          .then((res) => {
            if (browserWatchMap.get(ws) !== watchId) return;
            if (!browserClients.has(ws)) return;
            try {
              ws.send(JSON.stringify({ ...res.snapshot, type: "session_snapshot" }));
              for (const rawReq of res.pendingUiRequests ?? []) {
                ws.send(rawReq);
              }
            } catch {}
          })
          .catch((err: any) => {
            const detail = err?.message ?? String(err);
            // A tab can keep showing a session after it ended, and asks for it again on each reconnect.
            const ended = err?.code === "not_found";
            if (ended) serverLog.debug("watched_session_ended", { sessionId: watchId });
            else serverLog.warn("hub_session_snapshot_failed", { sessionId: watchId, error: detail });
            if (browserWatchMap.get(ws) === watchId && browserClients.has(ws)) {
              try {
                ws.send(
                  JSON.stringify({
                    type: "error",
                    code: ended ? "session_ended" : "hub_unavailable",
                    sessionId: watchId,
                    message: ended ? "This session is no longer connected." : "Unable to fetch session snapshot from pi-ws-server.",
                    error: detail,
                  }),
                );
              } catch {}
            }
          });
      } else {
        serverLog.warn("hub_session_snapshot_unavailable", { sessionId: watchId });
        try {
          ws.send(
            JSON.stringify({
              type: "error",
              code: "hub_unavailable",
              sessionId: watchId,
              message: "pi-ws-server is currently unavailable.",
            }),
          );
        } catch {}
      }

      return watchId;
    },

    onBrowserConnect: (ws, req) => {
      browserWatchMap.set(ws, null);
      const remoteAddress = req?.socket?.remoteAddress;
      if (remoteAddress) {
        browserRemoteAddrMap.set(ws, remoteAddress);
      }
      const origin = typeof req?.headers?.origin === "string" ? req.headers.origin.trim() : "";
      const hasValidOrigin =
        origin.length > 0 && isAllowedDaemonOrigin(origin, req?.headers?.host, listenAddress);
      const hasValidUiSession = hasValidUiSessionCookie(req?.headers?.cookie, browserUiSessionToken);
      browserUiAuthMap.set(ws, { hasValidOrigin, hasValidUiSession });
      sendVoiceCapabilities(ws, remoteAddress);
      ws.on("close", () => voiceTokenStore.revoke(ws));
      ws.on("error", () => voiceTokenStore.revoke(ws));
    },

    onBrowserMessage: handleBrowserMessage,

    onShutdown: async () => {
      hydrateGeneration++;
      clearHydrateRetry();
      activeComsFetchTouched = null;
      activeTasksFetchTouched = null;
      hubClient.close();
    },
  });

  const {
    piClients,
    browserClients,
    browserWatchMap,
    broadcastToBrowsers,
    sendToMatchingBrowsers,
    getStartupError,
    start,
  } = daemon;

  function broadcastSessionAware(eventOrRaw: object | string): void {
    if (eventOrRaw && typeof eventOrRaw === "object") {
      const ev = eventOrRaw as Record<string, unknown>;
      const hasSession = Boolean(ev.session && typeof ev.session === "object");
      const hasSessionId =
        ev.type !== "session_removed" && typeof ev.sessionId === "string" && ev.sessionId.trim().length > 0;
      if (hasSession || hasSessionId) {
        const resolveSession = (sid: string) => piClients.get(sid)?.session;
        let fullJson: string | null = null;
        let sanitizedJson: string | null = null;
        for (const browser of browserClients) {
          const remoteAddr = browserRemoteAddrMap.get(browser);
          const decision = classifyBrowserBroadcastAccess({
            event: ev,
            remoteAddress: remoteAddr,
            listenAddress,
            resolveSession,
          });
          if (decision === "drop") continue;
          let data: string;
          if (decision === "full") {
            if (fullJson === null) fullJson = JSON.stringify(ev);
            data = fullJson;
          } else {
            if (sanitizedJson === null) {
              sanitizedJson = JSON.stringify({
                ...ev,
                session: sanitizeSessionForRemoteViewer(ev.session as Record<string, unknown>, remoteAddr, listenAddress),
              });
            }
            data = sanitizedJson;
          }
          try {
            browser.send(data);
          } catch {
            browserClients.delete(browser);
          }
        }
        return;
      }
    }
    broadcastToBrowsers(eventOrRaw);
  }

  let hydratedOnce = false;
  const hubReadyWaiters: Array<() => void> = [];
  const MAX_HYDRATE_RETRIES = 5;
  const HYDRATE_RETRY_BASE_MS = 250;
  let hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let comsHydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let tasksHydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeComsFetchTouched: Set<string> | null = null;
  let comsEventVersion = 0;
  let activeTasksFetchTouched: Set<string> | null = null;
  let hydrateGeneration = 0;

  function clearComsHydrateRetry(): void {
    if (comsHydrateRetryTimer) {
      clearTimeout(comsHydrateRetryTimer);
      comsHydrateRetryTimer = null;
    }
  }

  function clearTasksHydrateRetry(): void {
    if (tasksHydrateRetryTimer) {
      clearTimeout(tasksHydrateRetryTimer);
      tasksHydrateRetryTimer = null;
    }
  }

  function clearHydrateRetry(): void {
    if (hydrateRetryTimer) {
      clearTimeout(hydrateRetryTimer);
      hydrateRetryTimer = null;
    }
    clearComsHydrateRetry();
    clearTasksHydrateRetry();
  }

  async function hydrateTasks(gen: number, attempt = 0): Promise<void> {
    if (!hubHasTask) {
      liveSessionTasks.clear();
      return;
    }
    const touched = new Set<string>();
    activeTasksFetchTouched = touched;
    try {
      const taskSnap = await hubClient.rpc<{ tasks?: LiveTaskRecord[] }>("task", "list", { assignee: "all" });
      if (gen !== hydrateGeneration) return;
      clearTasksHydrateRetry();
      replaceSessionTasksSnapshot(Array.isArray(taskSnap?.tasks) ? taskSnap.tasks : [], touched);
    } catch (err: any) {
      const detail = err?.message ?? String(err);
      if (gen !== hydrateGeneration || !hubClient.isConnected()) {
        serverLog.warn("hub_tasks_hydrate_failed", { attempt, error: detail });
        return;
      }
      if (attempt < MAX_HYDRATE_RETRIES) {
        const nextAttempt = attempt + 1;
        const delayMs = HYDRATE_RETRY_BASE_MS * 2 ** attempt;
        serverLog.warn("hub_tasks_hydrate_failed", {
          attempt: nextAttempt,
          maxRetries: MAX_HYDRATE_RETRIES,
          retryInMs: delayMs,
          error: detail,
        });
        clearTasksHydrateRetry();
        tasksHydrateRetryTimer = setTimeout(() => {
          tasksHydrateRetryTimer = null;
          if (gen !== hydrateGeneration || !hubClient.isConnected()) return;
          void hydrateTasks(gen, nextAttempt);
        }, delayMs);
        if (typeof tasksHydrateRetryTimer.unref === "function") tasksHydrateRetryTimer.unref();
      } else {
        serverLog.warn("hub_tasks_hydrate_failed_exhausted", {
          attempts: attempt,
          maxRetries: MAX_HYDRATE_RETRIES,
          error: detail,
        });
      }
    } finally {
      if (activeTasksFetchTouched === touched) activeTasksFetchTouched = null;
    }
  }

  async function hydrateComsPeers(gen: number, attempt = 0): Promise<void> {
    if (!hubHasComs) {
      liveComsPeers.clear();
      comsSupervisionRecords = [];
      comsSpawnSlots = [];
      comsSpawnWaiters = [];
      comsPoolCapacity = null;
      return;
    }
    const touched = new Set<string>();
    activeComsFetchTouched = touched;
    const startComsEventVersion = comsEventVersion;
    try {
      const peerSnap = await hubClient.rpc<{
        peers?: Array<RegistryEntry & { project: string }>;
        supervisionRecords?: SupervisionRecord[];
        spawnSlots?: SpawnSlotReservation[];
        waiters?: SpawnSlotWaiter[];
        poolCapacity?: PeerPoolCapacityBreakdown;
      }>("coms", "peers", {});
      if (gen !== hydrateGeneration) return;
      clearComsHydrateRetry();
      const peerRows = wsHubPeersToRegistryRows(
        (peerSnap?.peers ?? []).filter((p) => p && typeof p.coms_session_id === "string" && typeof p.name === "string"),
      );
      const seenPeerIds = new Set<string>();
      for (const row of peerRows) {
        if (!row.comsSessionId) continue;
        seenPeerIds.add(row.comsSessionId);
        if (!touched.has(row.comsSessionId)) {
          liveComsPeers.set(row.comsSessionId, row);
        }
      }
      for (const existingId of Array.from(liveComsPeers.keys())) {
        if (!seenPeerIds.has(existingId) && !touched.has(existingId)) {
          liveComsPeers.delete(existingId);
        }
      }
      if (comsEventVersion === startComsEventVersion) {
        if (Array.isArray(peerSnap?.supervisionRecords)) {
          comsSupervisionRecords = peerSnap.supervisionRecords;
          if (
            Object.keys(rexPeerLogsCache).length > 0 ||
            comsSupervisionRecords.some((r) => r.remote === true && Boolean(r.machine) && Boolean(r.rexBlockId) && !r.stoppedAt)
          ) {
            void refreshRexPeerLogsFromHub();
          }
        }
        if (Array.isArray(peerSnap?.spawnSlots)) {
          comsSpawnSlots = peerSnap.spawnSlots;
        }
        if (Array.isArray(peerSnap?.waiters)) {
          comsSpawnWaiters = peerSnap.waiters;
        }
        if (peerSnap?.poolCapacity && peerSnap.poolCapacity.local && peerSnap.poolCapacity.remote && peerSnap.poolCapacity.total) {
          comsPoolCapacity = peerSnap.poolCapacity;
        }
      }
    } catch (err: any) {
      const detail = err?.message ?? String(err);
      if (gen !== hydrateGeneration || !hubClient.isConnected() || comsEventVersion !== startComsEventVersion) {
        serverLog.warn("hub_coms_peers_hydrate_failed", { attempt, error: detail });
        return;
      }
      if (attempt < MAX_HYDRATE_RETRIES) {
        const nextAttempt = attempt + 1;
        const delayMs = HYDRATE_RETRY_BASE_MS * 2 ** attempt;
        serverLog.warn("hub_coms_peers_hydrate_failed", {
          attempt: nextAttempt,
          maxRetries: MAX_HYDRATE_RETRIES,
          retryInMs: delayMs,
          error: detail,
        });
        clearComsHydrateRetry();
        comsHydrateRetryTimer = setTimeout(() => {
          comsHydrateRetryTimer = null;
          if (gen !== hydrateGeneration || !hubClient.isConnected() || comsEventVersion !== startComsEventVersion) return;
          void hydrateComsPeers(gen, nextAttempt);
        }, delayMs);
        if (typeof comsHydrateRetryTimer.unref === "function") comsHydrateRetryTimer.unref();
      } else {
        if (comsEventVersion === startComsEventVersion) {
          liveComsPeers.clear();
          comsSupervisionRecords = [];
          comsSpawnSlots = [];
          comsSpawnWaiters = [];
        }
        serverLog.warn("hub_coms_peers_hydrate_failed_exhausted", {
          attempts: attempt,
          maxRetries: MAX_HYDRATE_RETRIES,
          error: detail,
        });
      }
    } finally {
      if (activeComsFetchTouched === touched) activeComsFetchTouched = null;
    }
  }

  async function hydrateFromHub(gen = hydrateGeneration, attempt = 0): Promise<void> {
    try {
      const snap = await hubClient.rpc<SnapshotAllResult>("runtime", "snapshot.all");
      if (gen !== hydrateGeneration) return;
      clearHydrateRetry();
      const incomingSessions = Array.isArray(snap?.sessions) ? snap.sessions : [];
      const seenSessionIds = new Set<string>();

      for (const s of incomingSessions) {
        if (!s?.sessionId) continue;
        seenSessionIds.add(s.sessionId);
        const existed = piClients.has(s.sessionId);
        upsertMirroredSession(s);
        broadcastSessionAware({ type: existed ? "session_updated" : "session_added", session: s });
      }
      for (const existingId of Array.from(piClients.keys())) {
        if (!seenSessionIds.has(existingId)) {
          piClients.delete(existingId);
          sessionSyncAgentsMap.delete(existingId);
          sessionCronSnapshots.delete(existingId);
          sessionRepoRootMap.delete(existingId);
          broadcastToBrowsers({ type: "session_removed", sessionId: existingId });
        }
      }

      activeAsyncAgents.clear();
      for (const a of snap?.asyncAgents ?? []) {
        if (a?.id) activeAsyncAgents.set(a.id, { ...a });
      }

      sessionSyncAgentsMap.clear();
      if (snap?.syncAgents && typeof snap.syncAgents === "object") {
        for (const [sid, list] of Object.entries(snap.syncAgents)) {
          if (Array.isArray(list) && list.length > 0) {
            sessionSyncAgentsMap.set(sid, list.map((a) => ({ ...a })));
          }
        }
      }

      sessionCronSnapshots.clear();
      for (const c of snap?.crons ?? []) {
        if (c?.sessionId) sessionCronSnapshots.set(c.sessionId, c);
      }

      sessionRepoRootMap.clear();
      if (snap?.repoRoots && typeof snap.repoRoots === "object") {
        for (const [sid, root] of Object.entries(snap.repoRoots)) {
          if (typeof root === "string" && root) sessionRepoRootMap.set(sid, root);
        }
      }

      await Promise.all([hydrateComsPeers(gen, 0), hydrateTasks(gen, 0)]);
      if (gen !== hydrateGeneration) return;

      hydratedOnce = true;
      for (const resolve of hubReadyWaiters.splice(0)) resolve();
      serverLog.info("hub_hydrated", {
        sessions: piClients.size,
        asyncAgents: activeAsyncAgents.size,
        crons: sessionCronSnapshots.size,
        peers: liveComsPeers.size,
        taskSessions: liveSessionTasks.size,
      });
    } catch (err: any) {
      const detail = err?.message ?? String(err);
      if (gen !== hydrateGeneration || !hubClient.isConnected()) {
        serverLog.warn("hub_hydrate_failed", { attempt, error: detail });
        return;
      }
      if (attempt < MAX_HYDRATE_RETRIES) {
        const nextAttempt = attempt + 1;
        const delayMs = HYDRATE_RETRY_BASE_MS * 2 ** attempt;
        serverLog.warn("hub_hydrate_failed", {
          attempt: nextAttempt,
          maxRetries: MAX_HYDRATE_RETRIES,
          retryInMs: delayMs,
          error: detail,
        });
        clearHydrateRetry();
        hydrateRetryTimer = setTimeout(() => {
          hydrateRetryTimer = null;
          if (gen !== hydrateGeneration || !hubClient.isConnected()) return;
          void hydrateFromHub(gen, nextAttempt);
        }, delayMs);
        if (typeof hydrateRetryTimer.unref === "function") hydrateRetryTimer.unref();
      } else {
        serverLog.warn("hub_hydrate_failed_exhausted", {
          attempts: attempt,
          maxRetries: MAX_HYDRATE_RETRIES,
          error: detail,
        });
      }
    }
  }

  function handleRuntimeEvent(ev: WsHubEventMessage): void {
    if (ev.domain === "machines" && ev.event === WS_HUB_MACHINES_CHANGED_EVENT) {
      clearSettingsCache();
      const payload = ev.payload as any;
      const alias = typeof payload?.alias === "string" ? payload.alias.trim() : "";
      const nextAlias = typeof payload?.nextAlias === "string" ? payload.nextAlias.trim() : alias;
      if (alias && alias !== nextAlias) {
        delete rexStatusCache.machines[alias];
      }
      sendToMatchingBrowsers(
        (browser) => isClientAuthorizedForListenAddress(browserRemoteAddrMap.get(browser), listenAddress),
        {
          type: "machines-changed",
          action: typeof payload?.action === "string" ? payload.action : "update",
          alias,
          nextAlias,
          ...(payload?.poolCapacity ? { poolCapacity: payload.poolCapacity } : {}),
        },
      );
      return;
    }
    if (ev.domain === "machines" && ev.event === WS_HUB_MACHINES_REX_STATUS_UPDATED_EVENT) {
      const payload = ev.payload as any;
      const alias = typeof payload?.alias === "string" ? payload.alias.trim() : "";
      if (alias && payload?.rexStatus && typeof payload.rexStatus === "object") {
        rexStatusCache.machines[alias] = payload.rexStatus as RemoteMachineRexStatus;
        sendToMatchingBrowsers(
          (browser) => isClientAuthorizedForListenAddress(browserRemoteAddrMap.get(browser), listenAddress),
          {
            type: "machines-rex-updated",
            alias,
            rexStatus: payload.rexStatus,
            ...(payload.syncResult ? { syncResult: payload.syncResult } : {}),
          },
        );
      }
      return;
    }
    if (ev.domain === "task" && ev.event === "task.changed") {
      const payload = ev.payload as any;
      const sid =
        typeof ev.sessionId === "string" && ev.sessionId.trim()
          ? ev.sessionId.trim()
          : typeof payload?.sessionId === "string" && payload.sessionId.trim()
            ? payload.sessionId.trim()
            : "";
      if (!sid) return;
      if (payload?.action === "disconnected") {
        liveSessionTasks.delete(sid);
        activeTasksFetchTouched?.add(sid);
        return;
      }
      if (Array.isArray(payload?.tasks)) {
        const meta = resolveSessionTaskMeta(sid);
        const eventProject =
          typeof payload?.project === "string" && payload.project.trim() ? payload.project.trim() : null;
        const eventCname =
          typeof payload?.cname === "string" && payload.cname.trim() ? payload.cname.trim() : null;
        liveSessionTasks.set(sid, {
          project: eventProject ?? meta.project,
          cname: eventCname ?? meta.cname,
          tasks: payload.tasks as LiveTaskRecord[],
        });
        activeTasksFetchTouched?.add(sid);
      }
      return;
    }
    if (ev.domain === "coms") {
      const payload = ev.payload as any;
      if (ev.event === "coms.peer.joined" || ev.event === "coms.peer.updated") {
        comsEventVersion++;
        const p = payload?.peer;
        if (p && typeof p === "object" && typeof p.coms_session_id === "string" && typeof p.name === "string") {
          const [row] = wsHubPeersToRegistryRows([p as RegistryEntry & { project: string }]);
          if (row?.comsSessionId) {
            liveComsPeers.set(row.comsSessionId, row);
            activeComsFetchTouched?.add(row.comsSessionId);
          }
        }
      } else if (ev.event === "coms.peer.left") {
        comsEventVersion++;
        const leftSid = typeof payload?.sessionId === "string" ? payload.sessionId : ev.sessionId;
        if (leftSid) {
          liveComsPeers.delete(leftSid);
          activeComsFetchTouched?.add(leftSid);
        }
      } else if (
        ev.event === "coms.slot.reserved" ||
        ev.event === "coms.slot.released" ||
        ev.event === "coms.waiter.updated" ||
        ev.event === "coms.supervision.updated"
      ) {
        comsEventVersion++;
        if (ev.event === "coms.supervision.updated" && payload?.record?.cname) {
          const rec = payload.record as SupervisionRecord;
          const proj = rec.project ?? "default";
          const next = comsSupervisionRecords.filter(
            (r) => !(r?.cname === rec.cname && (r?.project ?? "default") === proj),
          );
          next.push(rec);
          comsSupervisionRecords = next;
          if (rec.remote === true && rec.machine && rec.rexBlockId) {
            if (rec.stoppedAt) {
              delete rexPeerLogsCache[`${rec.machine}::${rec.rexBlockId}`];
            } else {
              void refreshRexPeerLogsFromHub();
            }
          }
        }
        if (hubClient.isConnected() && hubHasComs) {
          void hydrateComsPeers(hydrateGeneration);
        }
      }
      return;
    }
    if (ev.domain !== "runtime") return;
    const payload = ev.payload as any;
    const sid = ev.sessionId ?? payload?.sessionId ?? payload?.session?.sessionId;

    switch (ev.event) {
      case "runtime.session_added": {
        if (payload?.session?.sessionId) {
          upsertMirroredSession(payload.session as SessionInfo);
          broadcastSessionAware(payload);
        }
        return;
      }

      case "runtime.session_updated": {
        if (payload?.session?.sessionId) {
          const mirrored = upsertMirroredSession(payload.session as SessionInfo);
          broadcastSessionAware(payload);
          if (mirrored.session.active && mirrored.session.subagentChild !== true) {
            emitPiEventHooks(mirrored.session.sessionId, {
              type: "session_updated",
              session: mirrored.session,
            });
          }
        }
        return;
      }

      case "runtime.session_removed": {
        if (typeof sid === "string" && sid) {
          const prev = piClients.get(sid);
          piClients.delete(sid);
          sessionRepoRootMap.delete(sid);
          sessionSyncAgentsMap.delete(sid);
          sessionCronSnapshots.delete(sid);
          liveSessionTasks.delete(sid);
          broadcastToBrowsers({ type: "session_removed", sessionId: sid });
          if (prev?.session.subagentChild !== true) {
            emitPiEventHooks(sid, { type: "session_removed", sessionId: sid });
          }
        }
        return;
      }

      case "runtime.session_connected": {
        if (payload?.session?.sessionId) {
          const mirrored = upsertMirroredSession(payload.session as SessionInfo);
          emitPiEventHooks(mirrored.session.sessionId, {
            type: "session_connected",
            session: mirrored.session,
          });
        }
        return;
      }

      case "runtime.subagent_connected": {
        if (payload?.session?.sessionId) {
          const mirrored = upsertMirroredSession(payload.session as SessionInfo);
          emitPiEventHooks(mirrored.session.sessionId, {
            type: "subagent_connected",
            session: mirrored.session,
          });
        }
        return;
      }

      case "runtime.subagent_removed": {
        if (typeof sid === "string" && sid) {
          emitPiEventHooks(sid, {
            type: "subagent_removed",
            sessionId: sid,
            session: payload?.session,
          });
        }
        return;
      }

      case "runtime.subagent_event": {
        if (typeof sid === "string" && sid && payload?.event) {
          emitPiEventHooks(sid, {
            type: "subagent_event",
            session: payload.session ?? piClients.get(sid)?.session,
            event: payload.event,
          });
        }
        return;
      }

      case "runtime.session_shutdown": {
        if (typeof sid === "string" && sid) {
          sessionSyncAgentsMap.delete(sid);
          sessionCronSnapshots.delete(sid);
          sendToWatchers(sid, payload);
        }
        return;
      }

      case "runtime.replay_complete": {
        if (typeof sid === "string" && sid && payload?.snapshot) {
          sendToWatchers(sid, { ...payload.snapshot, type: "session_snapshot" });
          if (Array.isArray(payload.pendingUiRequests)) {
            for (const rawReq of payload.pendingUiRequests) {
              sendToWatchers(sid, rawReq);
            }
          }
        }
        return;
      }

      case "runtime.watcher_frame": {
        if (typeof sid === "string" && sid && payload?.frame) {
          if (payload.replaying === true) return;
          const frameType = typeof payload.frame?.type === "string" ? payload.frame.type : "";
          if (
            frameType === "replay_start" ||
            frameType === "replay_end" ||
            frameType === "replay_complete"
          ) {
            return;
          }
          sendToWatchers(sid, payload.frame);
          const session = piClients.get(sid)?.session;
          if (
            session &&
            session.subagentChild !== true &&
            !DIRECT_WATCHER_PANEL_TYPES.has(frameType)
          ) {
            emitPiEventHooks(sid, payload.frame);
          }
        }
        return;
      }

      case "runtime.panel_event": {
        if (typeof sid === "string" && sid && payload?.frame) {
          emitPiEventHooks(sid, payload.frame);
        }
        return;
      }

      case "runtime.session_notification":
      case "runtime.session_turn_complete":
      case "runtime.session_input_needed": {
        if (typeof sid === "string" && sid && payload) {
          broadcastAuthorizedBrowsers(piClients.get(sid)?.session, payload);
        }
        return;
      }

      case "runtime.async_agent_start": {
        if (payload?.id) {
          const info: ActiveAsyncAgentInfo = payload.info
            ? { ...payload.info }
            : {
                id: payload.id,
                agent: payload.agent ?? "agent",
                task: payload.task ?? "",
                cwd: payload.cwd ?? "",
                sessionId: payload.sessionId,
                text: "",
              };
          activeAsyncAgents.set(info.id, info);
          broadcastSessionAware({
            type: "async_agent_start",
            id: payload.id,
            agent: payload.agent,
            task: payload.task,
            cwd: payload.cwd,
            sessionId: payload.sessionId,
          });
        }
        return;
      }

      case "runtime.async_agent_event": {
        if (payload?.id) {
          const existing = activeAsyncAgents.get(payload.id);
          if (existing) {
            if (payload.event?.type === "tool_execution_start" && typeof payload.event.toolName === "string") {
              existing.currentTool = payload.event.toolName;
            } else if (payload.event?.type === "tool_execution_end") {
              existing.currentTool = null;
            }
          }
          broadcastSessionAware(payload);
        }
        return;
      }

      case "runtime.async_agent_complete": {
        if (payload?.id) {
          activeAsyncAgents.delete(payload.id);
          broadcastSessionAware(payload);
        }
        return;
      }

      case "runtime.sync_agents_updated": {
        if (typeof sid === "string" && sid) {
          const list = Array.isArray(payload?.agents) ? payload.agents : [];
          if (list.length > 0) sessionSyncAgentsMap.set(sid, list);
          else sessionSyncAgentsMap.delete(sid);
        }
        return;
      }

      case "runtime.cron_status": {
        if (typeof sid === "string" && sid && payload) {
          sessionCronSnapshots.set(sid, payload as RuntimeCronSnapshot);
        }
        return;
      }

      case "runtime.settings_broadcast": {
        if (payload?.payload) broadcastToBrowsers(payload.payload);
        return;
      }

      case "runtime.podman_build_status": {
        if (payload?.payload) broadcastToBrowsers(payload.payload);
        return;
      }

      case "runtime.worktrees_changed": {
        const sourceSessionId = typeof payload?.sourceSessionId === "string" ? payload.sourceSessionId : sid;
        if (!sourceSessionId) return;
        const repoRoot =
          typeof payload?.repoRoot === "string" && payload.repoRoot
            ? payload.repoRoot
            : sessionRepoRootMap.get(sourceSessionId);
        if (repoRoot) sessionRepoRootMap.set(sourceSessionId, repoRoot);
        sendToMatchingBrowsers((_browser, watchId) => {
          const watchedClient = typeof watchId === "string" ? piClients.get(watchId) : undefined;
          return shouldNotifyWorktreeChange({
            watchId: typeof watchId === "string" ? watchId : null,
            sourceSessionId,
            repoRoot,
            watchedSessionRepoRoot: typeof watchId === "string" ? sessionRepoRootMap.get(watchId) : undefined,
            watchedSessionCwd: watchedClient?.session.cwd,
          });
        }, { type: "worktrees-changed", sourceSessionId });
        return;
      }
    }
  }

  hubClient.onWelcome((welcome) => {
    void refreshRexStateFromHub();
    log(`connected to pi-ws-server (${piWsUrl})`);
    hubHasComs = Array.isArray(welcome?.capabilities) && welcome.capabilities.includes("coms");
    hubHasTask = Array.isArray(welcome?.capabilities) && welcome.capabilities.includes("task");
    hydrateGeneration++;
    clearHydrateRetry();
    void hydrateFromHub(hydrateGeneration, 0);
  });
  hubClient.onEvent(handleRuntimeEvent);
  hubClient.onDisconnect(() => {
    hubHasComs = false;
    hubHasTask = false;
    liveComsPeers.clear();
    comsSupervisionRecords = [];
    comsSpawnSlots = [];
    comsSpawnWaiters = [];
    for (const k of Object.keys(rexPeerLogsCache)) {
      delete rexPeerLogsCache[k];
    }
    hydrateGeneration++;
    clearHydrateRetry();
    activeComsFetchTouched = null;
    activeTasksFetchTouched = null;
    serverLog.debug("pi_ws_hub_disconnected", { piWsUrl });
  });

  await new Promise<void>((resolve) => {
    start(() => {
      hubClient.connect();
      if (enableDiscord) {
        discordBotHandle = setupDiscordBot({
          wsHub: {
            url: piWsUrl,
            token: piWsToken,
          },
          log,
          bind: listenAddress,
          ownerMode: "pidash",
          getUsage: ({ period }) => collectUsage(pidashApiDeps, period),
        });
      }
      resolve();
    });
  });

  return {
    get port() {
      return daemon.getPort();
    },
    bind: listenAddress,
    piWsUrl,
    hubClient,
    piClients,
    waitForHubReady(timeoutMs = 5_000): Promise<void> {
      if (hydratedOnce && hubClient.isConnected()) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const onReady = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          const idx = hubReadyWaiters.indexOf(onReady);
          if (idx !== -1) hubReadyWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for pidash-server to hydrate from ${piWsUrl}`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        hubReadyWaiters.push(onReady);
      });
    },
    async stop(): Promise<void> {
      hydrateGeneration++;
      clearHydrateRetry();
      activeComsFetchTouched = null;
      activeTasksFetchTouched = null;
      discordBotHandle?.stop?.();
      hubClient.close();
      await daemon.stop();
    },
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

if (isDirectExecution()) {
  ensureUiBuilt(import.meta.url, "../extensions/pidash/pidash-ui", (message) => serverLog.info(message));
  void startPidashServer().catch((err: any) => {
    serverLog.error("pidash_server_fatal", { error: err?.message ?? String(err) });
    process.exit(1);
  });
}
