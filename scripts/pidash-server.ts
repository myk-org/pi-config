#!/usr/bin/env node
/**
 * Pidash server — standalone daemon that aggregates all pi sessions.
 *
 * Spawned automatically by the pidash extension on first pi session start.
 * Listens on a fixed port (default 19190) for:
 * - Pi session WebSocket clients at /ws/pi (extensions forward events here)
 * - Browser WebSocket clients at /ws/browser (viewers watch/interact here)
 * - HTTP requests (web UI at /, API at /api/*)
 */

import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { createRequire } from "node:module";
import { createAsyncDebugLogWriter, createDaemonServer, parseBindArgFromArgv, resolveUiDir } from "./daemon-shared.ts";
import { isLocalHostClient, isLoopbackBindAddress } from "../extensions/shared/lan-host.ts";
import { resolveWsHubConnection } from "../extensions/shared/ws-hub-client.ts";
import type { SessionInfo } from "../extensions/shared/types.ts";
import {
  applyPiAsyncStatusFrame,
  buildSessionNotification,
  buildSessionUpdatedBroadcast,
  classifyBrowserBroadcastAccess,
  clearPendingUiRequests,
  createAsyncAgentRegistry,
  decodePidashBridgeIdentity,
  disconnectPidashSession,
  dismissAllViewAsks,
  handlePidashBrowserMessage,
  handlePidashBrowserWatch,
  isCwdWithinBridgeWorkspace,
  isInteractiveUiRequest,
  processPiPendingUiEvent,
  reconcileActiveAsyncAgents,
  registerPidashSession,
  resetSessionViewState,
  sanitizeSessionForRemoteViewer,
  shouldDeliverSupervisedPeerBroadcast,
  shouldNotifyWorktreeChange,
  SUBAGENT_READ_ONLY_REASON,
  syncSessionRunningAsyncAgents,
  updatePidashSession,
  type PiClient,
  type PidashBridgeIdentity,
} from "./pidash-session-state.ts";
import { setupDiscordBot, type DiscordBotHandle } from "./pidash-discord.ts";
import { collectUsage, createPidashApiRouter } from "./pidash-api.ts";
import { loadMergedDiscordEnv } from "../extensions/pidash/discord-config.ts";
import { resolveVoiceSttConfig } from "../extensions/pidash/discord-voice.ts";
import { createVoiceSessionTokenStore, createVoiceTranscribeRouter } from "../extensions/pidash/voice-route.ts";
import { applyActivityEvent, initialActivityState, shouldAcceptActivityEvent } from "../extensions/pidash/activity-state.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import type { SessionReloadResponse } from "./ws-hub/sessions-handler.ts";

const activityLog = createLogger("pidash");
const serverLog = createLogger("pidash-server");

const DEFAULT_PORT = 19190;
const port = parseInt(process.env.PI_PIDASH_PORT || "", 10) || DEFAULT_PORT;
const listenAddress = parseBindArgFromArgv(process.argv, process.env.PI_PIDASH_BIND, "127.0.0.1");

const LOG_PATH = path.join(process.env.HOME || "/tmp", ".pi", "pidash-debug.log");
const debugLogWriter = createAsyncDebugLogWriter(LOG_PATH, (msg, err) => {
  serverLog.warn(msg, err);
});
process.on("beforeExit", () => { void debugLogWriter.flush(); });

function log(msg: string) {
  const line = `${new Date().toISOString()} [srv] ${msg}\n`;
  serverLog.info(msg);
  debugLogWriter.write(line);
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

// ── Session state ───────────────────────────────────────────────────


// Async agent state (managed outside daemon-shared — uses its own WebSocket server)
const _require = createRequire(import.meta.url);
const WebSocket = _require("ws");
const asyncWss = new WebSocket.Server({ noServer: true });
let asyncRegistry: ReturnType<typeof createAsyncAgentRegistry>;
// Per-browser remote address (used to gate destructive worktree mutations to localhost)
const browserRemoteAddrMap = new WeakMap<any, string>();
// Per-Pi-socket host-verified Podman bridge identity (populated on /ws/pi connect)
const piBridgeIdentityMap = new WeakMap<any, PidashBridgeIdentity>();
// Pi sockets rejected during bridge identity verification
const rejectedPiWsSet = new WeakSet<any>();
// Per-session learned git repository root (used to scope minimal worktrees-changed notices)
const sessionRepoRootMap = new Map<string, string>();
// Per-session live running sync subagents (bounded, populated from `async-status` frames)
const sessionSyncAgentsMap = new Map<string, import("./pidash-session-state.ts").ActiveAsyncAgentInfo[]>();

function getActiveSessions(): SessionInfo[] {
  return Array.from(piClients.values())
    .map(c => c.session)
    .filter(s => s.active && s.subagentChild !== true);
}

function sendToWatchers(sessionId: string, eventOrRaw: object | string) {
  const session = piClients.get(sessionId)?.session;
  sendToMatchingBrowsers(
    (browser, watchId) =>
      watchId === sessionId
      && shouldDeliverSupervisedPeerBroadcast({
        session,
        remoteAddress: browserRemoteAddrMap.get(browser),
      }),
    eventOrRaw,
  );
}

function broadcastAuthorizedBrowsers(session: SessionInfo, eventOrRaw: object | string) {
  sendToMatchingBrowsers(
    (browser) =>
      shouldDeliverSupervisedPeerBroadcast({
        session,
        remoteAddress: browserRemoteAddrMap.get(browser),
      }),
    eventOrRaw,
  );
}

function isBackgroundDreamSubagent(session: Pick<SessionInfo, "subagentAgent" | "subagentName"> & { disablePidash?: boolean }): boolean {
  if (session.disablePidash === true) return true;
  if (/^dream\b/i.test(String(session.subagentName ?? "").trim())) return true;
  if (/^dream\b/i.test(String(session.subagentAgent ?? "").trim())) return true;
  return false;
}

function handlePiMessage(ws: any, parsed: any, getPiClient: () => any, setPiClient: (c: any) => void, rawMsg?: string): void {
  if (rejectedPiWsSet.has(ws)) return;
  if (parsed.type === "register") {
    const bridgeIdentity = piBridgeIdentityMap.get(ws) ?? null;
    const piClient = registerPidashSession(piClients, ws, parsed, broadcastSessionAware, { bridgeIdentity });
    if (!piClient) {
      log(`rejected unauthorized /ws/pi register: sessionId=${String(parsed.sessionId || "")} container=${bridgeIdentity?.containerName ?? "none"}`);
      rejectedPiWsSet.add(ws);
      try { ws.close(1008, "unauthorized session registration"); } catch {}
      return;
    }
    setPiClient(piClient);
    log(`session registered: ${piClient.session.sessionId}, cwd: ${parsed.cwd}`);
    if (piClient.session.subagentChild !== true) {
      // Wait for replay_complete to emit session_connected when replaying so Discord backfill sees full history;
      // sessions that don't replay emit immediately.
      if (!piClient.replaying) {
        emitPiEventHooks(piClient.session.sessionId, {
          type: "session_connected",
          session: piClient.session,
        });
      }
    } else if (piClient.session.parentSessionId && !isBackgroundDreamSubagent(piClient.session as any)) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "subagent_connected",
        session: piClient.session,
      });
    }
    // replaying flag cleared when extension sends replay_complete
    return;
  }

  const piClient = getPiClient() as PiClient | null;
  if (piClient && piClient.ws !== ws) {
    activityLog.warn(`stale connection event ignored: session=${piClient.session.sessionId} type=${parsed.type}`);
    return;
  }

  // Forward session name changes to all browsers so sidebar stays current
  if (parsed.type === "session_info_changed" && piClient) {
    if (parsed.name !== undefined) piClient.session.name = parsed.name;
    piClient.session.lastActivity = Date.now();
    broadcastSessionAware({ type: "session_updated", session: piClient.session });
    return;
  }

  if (parsed.type === "update_info" && piClient) {
    const prevBranch = piClient.session.branch;
    const prevComsName = piClient.session.comsName;
    const prevComsProject = piClient.session.comsProject;
    if (parsed.model !== undefined) {
      piClient.session.model = parsed.model;
      piClient.viewState.model = parsed.model;
    }
    if (typeof parsed.reasoning === "boolean") piClient.session.reasoning = parsed.reasoning;
    if (typeof parsed.supportsImages === "boolean") piClient.session.supportsImages = parsed.supportsImages;
    if (parsed.branch !== undefined) piClient.session.branch = parsed.branch;
    if (parsed.gitDirty !== undefined) piClient.session.gitDirty = parsed.gitDirty;
    if (parsed.gitChanges !== undefined) piClient.session.gitChanges = parsed.gitChanges;
    if (parsed.contextWindow !== undefined) piClient.session.contextWindow = parsed.contextWindow;
    if (parsed.diffPort !== undefined) piClient.session.diffPort = parsed.diffPort;
    if (parsed.statuspagePort !== undefined) piClient.session.statuspagePort = parsed.statuspagePort;
    if (parsed.statuspageSlug !== undefined) {
      piClient.session.statuspageSlug =
        typeof parsed.statuspageSlug === "string" && parsed.statuspageSlug.trim()
          ? parsed.statuspageSlug.trim()
          : null;
    }
    if (parsed.thinkingLevel !== undefined) piClient.session.thinkingLevel = parsed.thinkingLevel;
    if (parsed.comsName !== undefined) {
      if (piClient.session.supervisedPeer !== true || parsed.comsName) {
        piClient.session.comsName = parsed.comsName || undefined;
      }
    }
    if (parsed.comsPurpose !== undefined) {
      if (piClient.session.supervisedPeer !== true || parsed.comsPurpose) {
        piClient.session.comsPurpose = parsed.comsPurpose || undefined;
      }
    }
    if (parsed.comsProject !== undefined) {
      if (piClient.session.supervisedPeer !== true || parsed.comsProject) {
        piClient.session.comsProject = parsed.comsProject || undefined;
      }
    }
    if (typeof parsed.parentSessionId === "string" && parsed.parentSessionId.trim()) {
      piClient.session.parentSessionId = parsed.parentSessionId.trim();
    }
    updatePidashSession(piClient.session, parsed);
    broadcastSessionAware(buildSessionUpdatedBroadcast(piClient.session, parsed));
    if (
      piClient.session.active &&
      piClient.session.subagentChild !== true &&
      (piClient.session.branch !== prevBranch ||
        piClient.session.comsName !== prevComsName ||
        piClient.session.comsProject !== prevComsProject)
    ) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "session_connected",
        session: piClient.session,
      });
    } else if (piClient.session.active && piClient.session.subagentChild !== true) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "session_updated",
        session: piClient.session,
      });
    }
    return;
  }

  // Session switch (e.g., /resume) — update session info
  if (parsed.type === "session_switch" && piClient) {
    if (parsed.cwd) {
      if (piClient.bridgeWorkspacePath && !isCwdWithinBridgeWorkspace(parsed.cwd, piClient.bridgeWorkspacePath)) {
        activityLog.warn(`bridged session_switch cwd outside workspace ignored: session=${piClient.session.sessionId} cwd=${parsed.cwd}`);
      } else {
        piClient.session.cwd = parsed.cwd;
      }
    }
    if (parsed.branch) piClient.session.branch = parsed.branch;
    if (parsed.sessionFile) piClient.session.sessionFile = parsed.sessionFile;
    if (parsed.model !== undefined) piClient.session.model = parsed.model;
    if (parsed.contextWindow !== undefined) piClient.session.contextWindow = parsed.contextWindow;
    if (parsed.thinkingLevel !== undefined) piClient.session.thinkingLevel = parsed.thinkingLevel;
    piClient.session.statuspagePort =
      typeof parsed.statuspagePort === "number" && parsed.statuspagePort > 0 ? parsed.statuspagePort : null;
    piClient.session.statuspageSlug =
      typeof parsed.statuspageSlug === "string" && parsed.statuspageSlug.trim() ? parsed.statuspageSlug.trim() : null;
    // Clear prior session's usage and decision-model counters before applying switched session payload so stats never leak across switches.
    piClient.session.sessionCostUsd = undefined;
    piClient.session.sessionUsageTotals = undefined;
    piClient.session.decisionModelStats = undefined;
    updatePidashSession(piClient.session, parsed);
    if (typeof parsed.afkActive !== "boolean") {
      piClient.session.afkActive = false;
      piClient.session.afkReason = undefined;
      piClient.session.afkScope = undefined;
      piClient.session.afkActivatedAt = undefined;
    }
    piClient.session.activity = "idle";
    piClient.session.activitySequence = 0;
    piClient.session.activityBeforePrompt = undefined;
    piClient.session.streaming = false;
    piClient.session.working = false;
    piClient.session.runningAsyncAgents = 0;
    piClient.currentPiSessionId =
      typeof parsed.piSessionId === "string" && parsed.piSessionId.trim() ? parsed.piSessionId.trim() : null;
    piClient.asyncStatusRunningIds = undefined;
    piClient.asyncStatusAnonymousCount = 0;
    syncSessionRunningAsyncAgents(piClient, asyncRegistry ? asyncRegistry.agents.values() : []);
    sessionRepoRootMap.delete(piClient.session.sessionId);
    sessionSyncAgentsMap.delete(piClient.session.sessionId);
    resetSessionViewState(piClient); // Clear viewState to prevent cross-session leakage
    clearPendingUiRequests(piClient);
    broadcastSessionAware(
      buildSessionUpdatedBroadcast(piClient.session, {
        ...parsed,
        ...(piClient.session.sessionCostUsd === undefined ? { sessionCostUsd: null } : {}),
        ...(piClient.session.sessionUsageTotals === undefined ? { sessionUsageTotals: null } : {}),
        ...(piClient.session.decisionModelStats === undefined ? { decisionModelStats: null } : {}),
      }),
    );
    if (piClient.session.active && piClient.session.subagentChild !== true) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "session_updated",
        session: piClient.session,
      });
    }
    log(`session switched: ${piClient.session.sessionId}, cwd: ${parsed.cwd}`);
    return;
  }

  if (parsed.type === "session_shutdown" && piClient) {
    const reason = parsed.reason || "unknown";
    sessionSyncAgentsMap.delete(piClient.session.sessionId);
    dismissAllViewAsks(piClient.viewState);
    clearPendingUiRequests(piClient);
    log(`session shutdown: ${piClient.session.sessionId}, reason: ${reason}`);
    sendToWatchers(piClient.session.sessionId, {
      type: "session_shutdown",
      sessionId: piClient.session.sessionId,
      reason,
      targetSessionFile: parsed.targetSessionFile,
    });
    return;
  }

  if (parsed.type === "replay_complete" && piClient) {
    piClient.replaying = false;
    const prevRunningAsync = piClient.session.runningAsyncAgents ?? 0;
    reconcileActiveAsyncAgents(piClient, asyncRegistry.agents.values());
    if ((piClient.session.runningAsyncAgents ?? 0) !== prevRunningAsync) {
      broadcastSessionAware({ type: "session_updated", session: piClient.session });
    }
    if (piClient.session.subagentChild !== true) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "session_connected",
        session: piClient.session,
      });
    }
    log(`replay complete for ${piClient.session.sessionId}`);
    return;
  }

  // Forward list/panel responses directly to watchers (not buffered into viewState)
  if (
    (parsed.type === "sessions-list" ||
      parsed.type === "models-list" ||
      parsed.type === "qa-list" ||
      parsed.type === "qa-jump-result" ||
      parsed.type === "session_tree" ||
      parsed.type === "worktrees-list" ||
      parsed.type === "worktrees-detail" ||
      parsed.type === "worktrees-op-result" ||
      parsed.type === "snapshot-op-result" ||
      parsed.type === "new-session-result") &&
    piClient
  ) {
    if (parsed.type === "worktrees-list" && typeof parsed.repoRoot === "string" && parsed.repoRoot) {
      sessionRepoRootMap.set(piClient.session.sessionId, parsed.repoRoot);
    }
    sendToWatchers(piClient.session.sessionId, rawMsg ?? parsed);
    if (
      piClient.session.subagentChild !== true &&
      (parsed.type === "models-list" ||
        parsed.type === "worktrees-list" ||
        parsed.type === "worktrees-op-result" ||
        parsed.type === "snapshot-op-result" ||
        parsed.type === "new-session-result")
    ) {
      emitPiEventHooks(piClient.session.sessionId, parsed);
    }
    return;
  }

  // #968: settings files are shared across sessions — a settings write must
  // fan out to EVERY connected browser, not just watchers of the writing
  // session (Qodo R3: shared settings stayed stale across sessions).
  // Bridged containers never have host settings write authority.
  if (parsed.type === "settings-broadcast" && parsed.payload) {
    if (piBridgeIdentityMap.has(ws)) {
      activityLog.warn("ignored settings-broadcast from bridged Podman peer");
      return;
    }
    broadcastToBrowsers(parsed.payload);
    return;
  }

  // #1512: fan out rootless Podman peer image build progress to all connected browsers
  if (parsed.type === "podman-build-status") {
    broadcastToBrowsers(parsed);
    return;
  }

  // #1427: worktree mutations send a minimal invalidation notice ONLY to browsers
  // watching sessions in the same repository (never broadcasting paths/metadata globally).
  if (parsed.type === "worktrees-broadcast" && piClient) {
    const sourceSessionId = piClient.session.sessionId;
    const repoRoot = typeof parsed.repoRoot === "string" && parsed.repoRoot
      ? parsed.repoRoot
      : sessionRepoRootMap.get(sourceSessionId);
    if (repoRoot) {
      sessionRepoRootMap.set(sourceSessionId, repoRoot);
    }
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

  // #1508 / #1509: capture live running sync subagent jobs and merge running async agent count
  if (parsed.type === "async-status" && piClient && Array.isArray(parsed.jobs)) {
    const sid = piClient.session.sessionId;
    const liveSync = applyPiAsyncStatusFrame(
      piClient,
      parsed.jobs,
      asyncRegistry ? asyncRegistry.agents.values() : [],
      broadcastSessionAware,
    );
    if (liveSync.length > 0) sessionSyncAgentsMap.set(sid, liveSync);
    else sessionSyncAgentsMap.delete(sid);
  }

  // Forward pi event to browsers watching this session + buffer
  if (piClient) {
    piClient.session.lastActivity = Date.now();

    // Prompt wait is activity state, independent of streaming and queued prompts.
    if (["agent_start", "agent_end", "agent_settled", "ui_prompt_start", "ui_prompt_end"].includes(parsed.type)) {
      const event = { type: parsed.type, sequence: Number(parsed.activitySequence) };
      const previous = {
        activity: piClient.session.activity || (piClient.session.working ? "working" : "idle"),
        streaming: piClient.session.streaming || false,
        sequence: piClient.session.activitySequence || 0,
        activityBeforePrompt: piClient.session.activityBeforePrompt,
      } as const;
      if (!Number.isSafeInteger(event.sequence) || event.sequence < 1 || !shouldAcceptActivityEvent(previous, event)) {
        activityLog.warn(`stale activity event ignored: session=${piClient.session.sessionId} type=${event.type} sequence=${parsed.activitySequence} current=${previous.sequence}`);
      } else {
        const next = applyActivityEvent(previous, event);
        piClient.session.activity = next.activity;
        piClient.session.activitySequence = next.sequence;
        piClient.session.activityBeforePrompt = next.activityBeforePrompt;
        piClient.session.streaming = next.streaming;
        piClient.session.working = next.activity === "working";
        piClient.viewState.streaming = next.streaming;
        activityLog.info(`activity transition: session=${piClient.session.sessionId} ${previous.activity}->${next.activity} sequence=${next.sequence}`);
        broadcastSessionAware({ type: "session_updated", session: piClient.session });
      }
    }

    const sid = piClient.session.sessionId;
    const raw = rawMsg ?? JSON.stringify(parsed);

    const pendingAction = processPiPendingUiEvent(piClient, parsed, raw, sendToWatchers);
    if (pendingAction === "recorded") {
      log(`pending UI request recorded: ${sid} id=${parsed.id} method=${parsed.method}`);
    } else if (pendingAction === "dismissed") {
      log(`pending UI request dismissed: ${sid} id=${parsed.id}`);
    }

    // Read-only subagent children never forward interactive UI requests or emit global browser notifications (#1610).
    // In guild Discord mode, forward only compact read-only progress frames under dedicated `subagent_event`.
    if (piClient.session.subagentChild === true) {
      if (
        !piClient.replaying &&
        !isBackgroundDreamSubagent(piClient.session as any) &&
        (parsed.type === "tool_execution_start" ||
          parsed.type === "tool_call" ||
          parsed.type === "message_end" ||
          parsed.type === "agent_end" ||
          parsed.type === "agent_settled")
      ) {
        emitPiEventHooks(sid, { type: "subagent_event", session: piClient.session, event: parsed });
      }
    } else {
      // Forward to event hooks (Discord bot, etc.)
      emitPiEventHooks(sid, parsed);

      // Broadcast metadata-only notification frame to authorized browsers (skip during replay;
      // never broadcast raw tool output text to browsers watching other sessions).
      if (parsed.type === "tool_execution_end" && !piClient.replaying) {
        broadcastAuthorizedBrowsers(piClient.session, buildSessionNotification(sid, piClient.session.cwd, parsed));
      }

      // Broadcast AI turn complete to authorized browsers (skip during replay)
      if (parsed.type === "agent_end" && !piClient.replaying) {
        broadcastAuthorizedBrowsers(piClient.session, {
          type: "session_turn_complete",
          sessionId: sid,
          cwd: piClient.session.cwd,
        });
      }

      // Broadcast input-needed events to authorized browsers (skip during replay)
      if (!piClient.replaying && isInteractiveUiRequest(parsed)) {
        broadcastAuthorizedBrowsers(piClient.session, {
          type: "session_input_needed",
          sessionId: sid,
          cwd: piClient.session.cwd,
          title: parsed.title || "Input needed",
          method: parsed.method,
        });
      }
    }
  }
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
  const target = resolveWsHubConnection();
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
  const requestId = typeof parsed?.requestId === "string" ? parsed.requestId : undefined;
  const sessionId = typeof parsed?.sessionId === "string" && parsed.sessionId.trim() ? parsed.sessionId.trim() : undefined;
  const name = typeof parsed?.name === "string" && parsed.name.trim() ? parsed.name.trim() : undefined;
  const project = typeof parsed?.project === "string" && parsed.project.trim() ? parsed.project.trim() : undefined;
  const all = parsed?.all === true;
  const force = parsed?.force === true;
  const includeSessions = typeof parsed?.includeSessions === "boolean" ? parsed.includeSessions : undefined;
  const excludeSessionId =
    typeof parsed?.excludeSessionId === "string" && parsed.excludeSessionId.trim()
      ? parsed.excludeSessionId.trim()
      : undefined;

  const reply = (payload: Record<string, unknown>) => {
    try {
      ws.send(JSON.stringify({ type: "session-reload-result", ...(requestId ? { requestId } : {}), ...payload }));
    } catch {
      // ignore send failures on closing sockets
    }
  };

  const remoteAddress = browserRemoteAddrMap.get(ws);
  if (isLoopbackBindAddress(listenAddress) && !isLocalHostClient(remoteAddress, listenAddress)) {
    serverLog.warn("session_reload_rejected_non_loopback", {
      sessionId: sessionId ?? null,
      name: name ?? null,
      remoteAddress: remoteAddress ?? "unknown",
    });
    reply({
      ok: false,
      sessionId,
      name,
      message: "Reload is restricted to localhost clients when PiDash is bound to localhost.",
    });
    return;
  }

  if (sessionId && piClients.get(sessionId)?.session?.subagentChild === true) {
    reply({ ok: false, sessionId, name, message: SUBAGENT_READ_ONLY_REASON });
    return;
  }

  if (!sessionId && !name && !all && !project) {
    reply({ ok: false, sessionId, name, message: "Specify sessionId, name, project, or all: true." });
    return;
  }

  const rpcParams: Record<string, unknown> = {
    ...(sessionId ? { sessionId } : {}),
    ...(name ? { name } : {}),
    ...(project ? { project } : {}),
    ...(all ? { all: true } : {}),
    ...(force ? { force: true } : {}),
    ...(includeSessions !== undefined ? { includeSessions } : {}),
    ...(excludeSessionId ? { excludeSessionId } : {}),
  };

  void postWsHubReload(rpcParams).then((res) => {
    if (!res) {
      reply({ ok: false, sessionId, name, message: "pi-ws-server is disconnected." });
      return;
    }
    if (!res.ok) {
      serverLog.warn("browser_session_reload_failed", {
        sessionId: sessionId ?? null,
        name: name ?? null,
        error: res.error,
      });
      reply({ ok: false, sessionId, name, message: `Reload failed: ${res.error}` });
      return;
    }
    const results = Array.isArray(res.results) ? res.results : [];
    const okCount = results.filter((r) => r.ok && r.reloaded).length;
    const queuedCount = results.filter((r) => r.ok && r.queued).length;
    const ok = results.length > 0 && okCount > 0;
    let message: string;
    if (results.length === 0) {
      message = name ? `Peer "${name}" is not connected to pi-ws-server.` : "No matching connected session to reload.";
    } else if (results.length === 1) {
      const item = results[0];
      const label = item.cname || name || item.sessionId;
      if (!item.ok) message = `Reload failed for ${label}: ${item.reason ?? "unknown error"}`;
      else if (item.queued) message = `Queued reload for ${label} (will reload when idle)`;
      else message = `Reloading ${label}${item.mode ? ` (${item.mode})` : ""}…`;
    } else {
      message = `Reloading ${okCount}/${results.length} target(s)${queuedCount > 0 ? ` (${queuedCount} queued until idle)` : ""}`;
    }
    serverLog.info("browser_session_reload", {
      sessionId: sessionId ?? null,
      name: name ?? null,
      all,
      matched: results.length,
      okCount,
    });
    reply({ ok, sessionId, name, results, message });
  });
}

function handleBrowserMessage(ws: any, parsed: any): void {
  if (parsed?.type === "voice-capabilities") {
    sendVoiceCapabilities(ws, browserRemoteAddrMap.get(ws));
    return;
  }
  if (parsed?.type === "session-reload") {
    handleBrowserSessionReload(ws, parsed);
    return;
  }
  handlePidashBrowserMessage({
    ws,
    parsed,
    piClients,
    watchedSessionId: browserWatchMap.get(ws),
    remoteAddress: browserRemoteAddrMap.get(ws),
    onLog: log,
  });
}

const voiceTokenStore = createVoiceSessionTokenStore({
  getBind: () => listenAddress,
});

const pidashApiDeps = {
  getPort: () => port,
  getBind: () => listenAddress,
  getPiClients: () => piClients,
  getBrowserCount: () => browserClients.size,
  getAsyncAgents: () => asyncRegistry ? asyncRegistry.agents.values() : [],
  getSyncAgents: () => Array.from(sessionSyncAgentsMap.values()).flat(),
  getStartupError: () => getStartupError(),
  getDiscordStatus: (cwd?: string | null) => discordBotHandle?.getStatus(cwd) ?? null,
};

const pidashApiRouter = createPidashApiRouter(pidashApiDeps);

const voiceTranscribeRouter = createVoiceTranscribeRouter({
  getPort: () => port,
  getBind: () => listenAddress,
  verifyToken: (token, remoteAddress) => voiceTokenStore.verify(token, remoteAddress),
});

const { piClients, browserClients, browserWatchMap, broadcastToBrowsers, sendToMatchingBrowsers, getStartupError, start } = createDaemonServer({
  port,
  uiDir: resolveUiDir(process.argv[1], import.meta.url, "..", "extensions", "pidash", "pidash-ui", "dist"),
  uiName: "pidash-ui",
  log,
  listenAddress,

  extraApiRoutes: (url, req, res) =>
    pidashApiRouter(url, req, res) || voiceTranscribeRouter(url, req, res),

  onPiConnect: (ws, req) => {
    const decoded = decodePidashBridgeIdentity(req, { listenAddress });
    if (!decoded.ok) {
      log(`rejected /ws/pi connection with invalid bridge identity: ${decoded.reason}`);
      rejectedPiWsSet.add(ws);
      try { ws.close(1008, "invalid bridge identity"); } catch {}
      return;
    }
    if (decoded.identity) {
      piBridgeIdentityMap.set(ws, decoded.identity);
    }
  },

  onPiMessage: handlePiMessage,

  onPiClose: (piClient, ws) => {
    const wasCurrent = piClient.ws === ws;
    const isTopLevel = piClient.session.subagentChild !== true;
    if (wasCurrent) sessionSyncAgentsMap.delete(piClient.session.sessionId);
    disconnectPidashSession(piClient, ws, "close", event => {
      if ((event as { type?: string }).type === "session_removed") {
        sessionRepoRootMap.delete(piClient.session.sessionId);
        log(`subagent session disconnected and removed: ${piClient.session.sessionId}`);
      } else {
        log(`session disconnected: ${piClient.session.sessionId} (kept as inactive)`);
      }
      broadcastSessionAware(event);
    }, piClients);
    if (wasCurrent && isTopLevel) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "session_removed",
        sessionId: piClient.session.sessionId,
      });
    } else if (wasCurrent && !isTopLevel && !isBackgroundDreamSubagent(piClient.session as any)) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "subagent_removed",
        sessionId: piClient.session.sessionId,
        session: piClient.session,
      });
    }
  },

  onPiError: (piClient, ws) => {
    const wasCurrent = piClient.ws === ws;
    const isTopLevel = piClient.session.subagentChild !== true;
    if (wasCurrent) sessionSyncAgentsMap.delete(piClient.session.sessionId);
    disconnectPidashSession(piClient, ws, "error", event => {
      if ((event as { type?: string }).type === "session_removed") {
        sessionRepoRootMap.delete(piClient.session.sessionId);
        log(`subagent session errored and removed: ${piClient.session.sessionId}`);
      } else {
        log(`session errored: ${piClient.session.sessionId} (kept as inactive)`);
      }
      broadcastSessionAware(event);
    }, piClients);
    if (wasCurrent && isTopLevel) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "session_removed",
        sessionId: piClient.session.sessionId,
      });
    } else if (wasCurrent && !isTopLevel && !isBackgroundDreamSubagent(piClient.session as any)) {
      emitPiEventHooks(piClient.session.sessionId, {
        type: "subagent_removed",
        sessionId: piClient.session.sessionId,
        session: piClient.session,
      });
    }
  },

  onBrowserWatch: (ws, watchId, client) =>
    handlePidashBrowserWatch({
      ws,
      watchId,
      client,
      remoteAddress: browserRemoteAddrMap.get(ws),
      onLog: log,
    }),

  onBrowserConnect: (ws, req) => {
    browserWatchMap.set(ws, null);
    const remoteAddress = req?.socket?.remoteAddress;
    if (remoteAddress) {
      browserRemoteAddrMap.set(ws, remoteAddress);
    }
    sendVoiceCapabilities(ws, remoteAddress);
    ws.on("close", () => voiceTokenStore.revoke(ws));
    ws.on("error", () => voiceTokenStore.revoke(ws));
  },

  onBrowserMessage: handleBrowserMessage,

  extraUpgrades: (pathname, req, socket, head) => {
    if (pathname === "/ws/async") {
      if (!isLocalHostClient(req.socket?.remoteAddress, listenAddress, req.socket?.localAddress)) {
        log(`rejected non-local /ws/async upgrade from ${req.socket?.remoteAddress || "unknown"}`);
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return true;
      }
      asyncWss.handleUpgrade(req, socket, head, (ws: any) => asyncWss.emit("connection", ws, req));
      return true;
    }
    return false;
  },

  onShutdown: () => debugLogWriter.flush(),
});

/**
 * Broadcast session lifecycle and session-scoped (`async_agent_*`) events to connected
 * browsers while redacting private spend/usage fields on protected (`supervisedPeer` /
 * `localhostOnly`) sessions and dropping session-scoped private payloads (such as
 * `async_agent_event` and `async_agent_complete.error`) for unauthorized remote viewers (#1769, #1865).
 */
function broadcastSessionAware(eventOrRaw: object | string): void {
  if (eventOrRaw && typeof eventOrRaw === "object") {
    const ev = eventOrRaw as Record<string, unknown>;
    const hasSession = Boolean(ev.session && typeof ev.session === "object");
    const hasSessionId = ev.type !== "session_removed" && typeof ev.sessionId === "string" && ev.sessionId.trim().length > 0;
    if (hasSession || hasSessionId) {
      const resolveSession = (sid: string) => piClients.get(sid)?.session;
      let fullJson: string | null = null;
      let sanitizedJson: string | null = null;
      for (const browser of browserClients) {
        const remoteAddr = browserRemoteAddrMap.get(browser);
        const decision = classifyBrowserBroadcastAccess({ event: ev, remoteAddress: remoteAddr, resolveSession });
        if (decision === "drop") continue;
        let data: string;
        if (decision === "full") {
          if (fullJson === null) fullJson = JSON.stringify(ev);
          data = fullJson;
        } else {
          if (sanitizedJson === null) {
            sanitizedJson = JSON.stringify({
              ...ev,
              session: sanitizeSessionForRemoteViewer(ev.session as Record<string, unknown>, remoteAddr),
            });
          }
          data = sanitizedJson;
        }
        try { browser.send(data); } catch { browserClients.delete(browser); }
      }
      return;
    }
  }
  broadcastToBrowsers(eventOrRaw);
}

asyncRegistry = createAsyncAgentRegistry(piClients, broadcastSessionAware);

// Async agent WebSocket handler (loopback-only, validated against active sessions)
function handleAsyncConnection(ws: any) {
  log("async agent WebSocket connected");
  let agentId: string | null = null;

  ws.on("message", (data: Buffer) => {
    try {
      const parsed = JSON.parse(data.toString());

      if (parsed.type === "async_register") {
        if (agentId && agentId !== parsed.id) {
          asyncRegistry.disconnect(ws, agentId);
          agentId = null;
        }
        const info = asyncRegistry.register(ws, parsed);
        if (info) {
          agentId = info.id;
          log(`async agent registered: ${info.id} (${info.agent})`);
        }
        return;
      }

      if (parsed.type === "async_event" && parsed.id) {
        if (asyncRegistry.event(ws, parsed)) {
          log(`async event from ${parsed.id}: ${parsed.event?.type}`);
        }
        return;
      }

      if (parsed.type === "async_complete" && parsed.id) {
        asyncRegistry.complete(ws, parsed);
        return;
      }
    } catch (e: any) { log(`async message error: ${e.message}`); }
  });

  const cleanupAsyncAgent = () => {
    asyncRegistry.disconnect(ws, agentId);
  };

  ws.on("close", cleanupAsyncAgent);
  ws.on("error", cleanupAsyncAgent);
}
asyncWss.on("connection", handleAsyncConnection);

// Clean up stale inactive sessions (disconnected > 5 min ago)
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [sessionId, client] of piClients.entries()) {
    if (!client.session.active && now - client.session.lastActivity > 5 * 60 * 1000) {
      piClients.delete(sessionId);
      sessionRepoRootMap.delete(sessionId);
      sessionSyncAgentsMap.delete(sessionId);
      log(`cleaned up stale session: ${sessionId}`);
      broadcastToBrowsers({ type: "session_removed", sessionId });
      if (client.session.subagentChild !== true) {
        emitPiEventHooks(sessionId, { type: "session_removed", sessionId });
      }
    }
  }
}, 60 * 1000); // Check every minute
if (cleanupInterval.unref) cleanupInterval.unref();

// ── Discord bot ─────────────────────────────────────────────────────

// ── Start ───────────────────────────────────────────────────────────
//
// The Discord bot starts only AFTER the port is ours. A second daemon that loses the port exits
// inside `start()`, and starting the bot at module scope meant it had already connected with the
// same token — two bots answering the same user, duplicate prompts.

start(() => {
  discordBotHandle = setupDiscordBot({
    piClients,
    piEventHooks,
    getActiveSessions,
    log,
    bind: listenAddress,
    getUsage: ({ period }) => collectUsage(pidashApiDeps, period),
  });
});
