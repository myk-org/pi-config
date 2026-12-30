/**
 * Pluggable `runtime` domain handler for `pi-ws-server` (Issue #1893).
 *
 * Owns live Pi session metadata, `SessionViewState` snapshots, streaming
 * transcript deltas, interactive UI prompt tracking, the socket-owned async
 * subagent registry (replacing `/ws/async`), live sync subagent + cron status
 * snapshots, and browser→session command/prompt/steer/abort/UI-response RPCs.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import {
  SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
  authorizeWsHubSettingsMutation,
  mintSettingsRpcAuth,
  buildSettingsRpcTargetBinding,
} from "../../extensions/orchestrator/settings-authority.ts";
import { applyActivityEvent, shouldAcceptActivityEvent } from "../../extensions/pidash/activity-state.ts";
import { PLAN_LIMITS_EVENT, PLAN_LIMITS_REPORT_EVENT } from "../../extensions/shared/plan-limits.ts";
import { isLoopbackBindAddress } from "../../extensions/shared/lan-host.ts";
import { createLogger } from "../../extensions/shared/logger.ts";
import type { SessionInfo } from "../../extensions/shared/types.ts";
import {
  redactRepoStateForRemote,
  type WsHubEventMessage,
  type WsHubRepoState,
  type WsHubRpcRequestMessage,
  type WsHubSessionPatch,
  type WsHubSessionRecord,
} from "../../extensions/shared/ws-hub-protocol.ts";
import {
  applyPiAsyncStatusFrame,
  buildSessionNotification,
  buildSessionSnapshot,
  buildSessionUpdatedBroadcast,
  classifyBrowserBroadcastAccess,
  clearPendingUiRequests,
  createAsyncAgentRegistry,
  disconnectPidashSession,
  dismissAllViewAsks,
  isInteractiveUiRequest,
  processPiPendingUiEvent,
  reconcileActiveAsyncAgents,
  registerPidashSession,
  resolveParentSessionId,
  resetSessionViewState,
  sanitizeSessionForRemoteViewer,
  snapshotPendingUiRequests,
  syncSessionRunningAsyncAgents,
  updatePidashSession,
  type ActiveAsyncAgentInfo,
  type PiClient,
} from "../pidash-session-state.ts";
import { createPlanLimits, type PlanPolls } from "./plan-limits.ts";
import {
  isSamePeerIdentity,
  type WsHubConnectionMeta,
  type WsHubDomainHandler,
  type WsHubEventContext,
  type WsHubEventInput,
  type WsHubHttpContext,
  type WsHubRpcContext,
} from "./hub.ts";

const log = createLogger("pi-ws-runtime");

const INACTIVE_SESSION_TTL_MS = 5 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_CRON_TASKS_PER_SESSION = 2000;

export interface RuntimeCronTaskView {
  id: string;
  scope?: string;
  description?: string;
  schedule?: string;
  lastRun?: number | null;
  nextRun?: number | null;
  leader?: boolean;
  paused?: boolean;
  quiet_on_noop?: boolean;
  has_precheck?: boolean;
  runCount?: number;
  lastOutcome?: string | null;
}

export interface RuntimeCronSnapshot {
  sessionId: string;
  cwd: string;
  count: number;
  tasks: RuntimeCronTaskView[];
  updatedAt: string;
}

export interface SerializedAsyncAgentInfo {
  id: string;
  name?: string;
  agent: string;
  mode?: "async" | "sync";
  task: string;
  cwd: string;
  sessionId?: string;
  piSessionId?: string | null;
  taskId?: string | null;
  startedAt?: number;
  currentTool?: string | null;
  text: string;
}

export interface RuntimeHandlerOptions {
  broadcastEvent?: (ev: WsHubEventInput) => void;
  sendEventToPeer?: (sessionId: string, ev: WsHubEventInput) => boolean;
  /** Read the plan limits of this machine's logins; without them only the values from answers are used. */
  planPolls?: PlanPolls;
  listenBind?: string;
  now?: () => number;
  cleanupIntervalMs?: number;
  /** Optional explicit daemon-internal settings auth secret override (tests). */
  settingsAuthSecret?: Buffer | string;
}

export interface RuntimeDomainHandler extends WsHubDomainHandler {
  readonly domain: "runtime";
  getPiClients(): Map<string, PiClient>;
  getAsyncAgents(): ActiveAsyncAgentInfo[];
  getSyncAgents(sessionId?: string): ActiveAsyncAgentInfo[];
  getCronSnapshots(opts?: { cwd?: string; sessionId?: string; remoteCaller?: boolean }): RuntimeCronSnapshot[];
  getAgentsSnapshot(opts?: { sessionId?: string; remoteCaller?: boolean }): {
    session: string | null;
    count: number;
    agents: Array<Record<string, unknown>>;
    subagentSessions: Array<Record<string, unknown>>;
  };
  getCronsSnapshot(opts?: { cwd?: string; sessionId?: string; remoteCaller?: boolean }): {
    cwd: string | null;
    session: string | null;
    count: number;
    total: number;
    active: number;
    paused: number;
    sessions: RuntimeCronSnapshot[];
    tasks: Array<RuntimeCronTaskView & { sessionId: string; cwd: string }>;
  };
}

interface PeerSocketRef {
  readonly connId: string;
  readonly peerSessionId: string;
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function redactCwdForRemote(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  return trimmed ? path.posix.basename(trimmed.replaceAll("\\", "/")) || "." : "";
}

function redactRuntimeSessionForRemote(session: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeSessionForRemoteViewer(session, "remote");
  const { pid: _pid, sessionFile: _sf, ...rest } = sanitized;
  return {
    ...rest,
    ...(typeof rest.cwd === "string" ? { cwd: redactCwdForRemote(rest.cwd) } : {}),
    ...(typeof rest.projectRoot === "string" ? { projectRoot: redactCwdForRemote(rest.projectRoot) } : {}),
    ...(rest.repo ? { repo: redactRepoStateForRemote(rest.repo as WsHubRepoState) } : {}),
  };
}

function serializeAsyncAgent(info: ActiveAsyncAgentInfo, remoteCaller = false): SerializedAsyncAgentInfo {
  return {
    id: info.id,
    name: info.name,
    agent: info.agent,
    mode: info.mode,
    task: info.task,
    cwd: remoteCaller ? redactCwdForRemote(info.cwd) : info.cwd,
    sessionId: info.sessionId,
    piSessionId: info.piSessionId,
    taskId: info.taskId,
    startedAt: info.startedAt,
    currentTool: info.currentTool,
    text: remoteCaller ? "" : info.text,
  };
}

function isBackgroundDreamSubagent(
  session: Pick<SessionInfo, "subagentAgent" | "subagentName"> & { disablePidash?: boolean },
): boolean {
  if (session.disablePidash === true) return true;
  if (/^dream\b/i.test(String(session.subagentName ?? "").trim())) return true;
  if (/^dream\b/i.test(String(session.subagentAgent ?? "").trim())) return true;
  return false;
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

const DISCORD_PANEL_HOOK_TYPES = new Set([
  "models-list",
  "worktrees-list",
  "worktrees-op-result",
  "snapshot-op-result",
  "new-session-result",
]);

const ACTIVITY_FRAME_TYPES = new Set([
  "agent_start",
  "agent_end",
  "agent_settled",
  "ui_prompt_start",
  "ui_prompt_end",
]);

export function createRuntimeHandler(opts: RuntimeHandlerOptions = {}): RuntimeDomainHandler {
  const now = opts.now ?? Date.now;
  const loopbackOnlyBind = !opts.listenBind || isLoopbackBindAddress(opts.listenBind);
  const piClients = new Map<string, PiClient>();
  const peerSessionToRuntimeId = new Map<string, string>();
  const runtimeIdToPeerSession = new Map<string, string>();
  const peerHelloMeta = new Map<string, { session: WsHubSessionRecord; meta?: WsHubConnectionMeta }>();
  const peerSocketRefs = new Map<string, PeerSocketRef>();
  const sessionRepoRootMap = new Map<string, string>();
  const sessionSyncAgentsMap = new Map<string, ActiveAsyncAgentInfo[]>();
  const sessionCronSnapshots = new Map<string, RuntimeCronSnapshot>();
  const replayBatchSessions = new Set<string>();

  // Socket-owned async worker connection tracking (replaces /ws/async)
  const clientConnTokens = new Map<string, { connId: string }>();
  const clientConnAgents = new Map<string, Set<string>>();
  /** Agents that a Pi reports itself (`reportMovedAgent`), so nobody can take over a worker's entry. */
  const movedAgentIds = new Set<string>();

  /** What a connection reported ends with it. */
  function releaseConnectionAgents(connId: string): void {
    const token = clientConnTokens.get(connId);
    const owned = clientConnAgents.get(connId);
    clientConnTokens.delete(connId);
    clientConnAgents.delete(connId);
    if (!token || !owned) return;
    for (const agentId of owned) {
      asyncRegistry.disconnect(token, agentId);
    }
  }

  function getClientConnToken(connId: string): { connId: string } {
    let token = clientConnTokens.get(connId);
    if (!token) {
      token = { connId };
      clientConnTokens.set(connId, token);
    }
    return token;
  }

  function isProtectedSession(sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    const s = piClients.get(sessionId)?.session;
    return Boolean(s && (s.supervisedPeer === true || s.localhostOnly === true));
  }

  function emitRuntime(
    event: string,
    payload: unknown,
    sessionId?: string,
    filterForClient?: WsHubEventInput["filterForClient"],
  ): void {
    opts.broadcastEvent?.({
      domain: "runtime",
      event,
      ...(sessionId ? { sessionId } : {}),
      payload,
      ...(filterForClient ? { filterForClient } : {}),
    });
  }

  /**
   * Broadcast session lifecycle or async-agent events originating from
   * `pidash-session-state.ts` helpers (`registerPidashSession`,
   * `disconnectPidashSession`, `createAsyncAgentRegistry`, etc.).
   */
  function broadcastFromStateHelper(evObj: object): void {
    const ev = evObj as Record<string, unknown>;
    const type = typeof ev.type === "string" ? ev.type : "";
    if (!type) return;

    const sessionId =
      typeof ev.sessionId === "string"
        ? ev.sessionId
        : typeof (ev.session as Record<string, unknown> | undefined)?.sessionId === "string"
          ? String((ev.session as Record<string, unknown>).sessionId)
          : undefined;

    const filterForClient: WsHubEventInput["filterForClient"] = (meta) => {
      if (!meta.remoteCaller) return "full";
      const decision = classifyBrowserBroadcastAccess({
        event: ev,
        remoteAddress: "remote",
        resolveSession: (sid) => piClients.get(sid)?.session,
      });
      if (decision === "drop") return "drop";
      if (ev.session && typeof ev.session === "object") {
        return {
          payload: {
            ...ev,
            session: redactRuntimeSessionForRemote(ev.session as Record<string, unknown>),
          },
        };
      }
      if (typeof ev.cwd === "string") {
        return { payload: { ...ev, cwd: redactCwdForRemote(ev.cwd) } };
      }
      return "full";
    };

    if (type === "async_agent_start" && typeof ev.id === "string") {
      const info = asyncRegistry.agents.get(ev.id);
      const enriched = info ? { ...ev, info: serializeAsyncAgent(info, false) } : ev;
      emitRuntime(
        `runtime.${type}`,
        enriched,
        sessionId,
        (meta) => {
          if (!meta.remoteCaller) return "full";
          const decision = classifyBrowserBroadcastAccess({
            event: ev,
            remoteAddress: "remote",
            resolveSession: (sid) => piClients.get(sid)?.session,
          });
          if (decision === "drop") return "drop";
          return {
            payload: {
              ...ev,
              ...(typeof ev.cwd === "string" ? { cwd: redactCwdForRemote(ev.cwd) } : {}),
              ...(info ? { info: serializeAsyncAgent(info, true) } : {}),
            },
          };
        },
      );
      return;
    }

    emitRuntime(`runtime.${type}`, ev, sessionId, filterForClient);
  }

  /** Shows the hub's current value in PiDash through the session state. */
  function applyPlanLimits(peerSessionId: string): void {
    const session = piClients.get(peerSessionToRuntimeId.get(peerSessionId) ?? "")?.session;
    if (!session) return;
    const limits = planLimits.get(peerSessionId);
    session.planLimits = limits ?? undefined;
    // An explicit null, because browsers merge the update into what they have.
    broadcastFromStateHelper({ type: "session_updated", session: { ...session, planLimits: limits } });
  }

  const planLimits = createPlanLimits({
    polls: opts.planPolls,
    now,
    publish: (peerSessionId, limits) => {
      opts.sendEventToPeer?.(peerSessionId, { domain: "runtime", event: PLAN_LIMITS_EVENT, payload: { limits } });
      applyPlanLimits(peerSessionId);
    },
  });

  const asyncRegistry = createAsyncAgentRegistry(piClients, broadcastFromStateHelper);

  function emitWatcherFrame(sessionId: string, eventOrRaw: object | string): void {
    let frame: unknown = eventOrRaw;
    if (typeof eventOrRaw === "string") {
      try {
        frame = JSON.parse(eventOrRaw);
      } catch {
        return;
      }
    }
    emitRuntime(
      "runtime.watcher_frame",
      { sessionId, frame, ...(replayBatchSessions.has(sessionId) ? { replaying: true } : {}) },
      sessionId,
      (meta) => {
        if (!meta.remoteCaller) return "full";
        return isProtectedSession(sessionId) ? "drop" : "full";
      },
    );
  }

  function emitAuthorizedSessionBroadcast(session: SessionInfo, eventName: string, payload: Record<string, unknown>): void {
    emitRuntime(eventName, payload, session.sessionId, (meta) => {
      if (!meta.remoteCaller) return "full";
      if (session.supervisedPeer === true || session.localhostOnly === true) return "drop";
      return {
        payload: {
          ...payload,
          ...(typeof payload.cwd === "string" ? { cwd: redactCwdForRemote(payload.cwd) } : {}),
        },
      };
    });
  }

  function resolvePeerSessionId(runtimeSessionId: string): string | null {
    return runtimeIdToPeerSession.get(runtimeSessionId) ?? (piClients.has(runtimeSessionId) ? runtimeSessionId : null);
  }

  function handlePiFrame(ctx: WsHubEventContext, parsed: any): void {
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return;
    const peerSessionId = ctx.callerSessionId;
    const connId = ctx.callerConnId ?? peerSessionId ?? "";
    if (!peerSessionId) {
      log.debug("runtime_frame_ignored_unregistered_peer", { type: parsed.type });
      return;
    }

    const helloInfo = peerHelloMeta.get(peerSessionId);
    const isSupervisedPodmanPeer =
      helloInfo?.session.backend === "podman" && helloInfo?.session.supervised === true;
    const isSupervisedPeerHello = helloInfo?.session.supervised === true;

    if (parsed.type === "register") {
      // The session id is only a claim: a peer with another identity (e.g. a sandboxed peer with its
      // own token) must not take over a session whose peer is still connected.
      const claimedSid = parsed.sessionId || `${parsed.pid}:${parsed.cwd}`;
      const ownerPeerId = runtimeIdToPeerSession.get(claimedSid);
      const ownerMeta = ownerPeerId === undefined ? undefined : peerHelloMeta.get(ownerPeerId)?.meta;
      const ownMeta = helloInfo?.meta;
      const mayTakeOver = ownMeta && ownerMeta &&
        (isSamePeerIdentity(ownerMeta, ownMeta) || (ownerMeta.staticHubAuth === true && ownMeta.staticHubAuth === true));
      if (ownerPeerId !== peerSessionId && ownerMeta && !mayTakeOver) {
        log.warn("runtime_register_rejected_owned_session", { sessionId: claimedSid, peerSessionId, ownerPeerId });
        return;
      }
      const socketRef: PeerSocketRef = { connId, peerSessionId };
      peerSocketRefs.set(peerSessionId, socketRef);

      const helloSubagent = helloInfo?.session.subagentChild === true;
      const mergedSubagentParsed = helloSubagent
        ? {
            ...parsed,
            subagentChild: true,
            ...(!parsed.parentSessionId && helloInfo?.session.parentSessionId
              ? { parentSessionId: helloInfo.session.parentSessionId }
              : {}),
            ...(!parsed.subagentAgent && helloInfo?.session.subagentAgent
              ? { subagentAgent: helloInfo.session.subagentAgent }
              : {}),
            ...(!parsed.subagentName && helloInfo?.session.subagentName
              ? { subagentName: helloInfo.session.subagentName }
              : {}),
          }
        : parsed;

      const helloRemote = helloInfo?.session.remote === true;
      const helloMachine =
        helloRemote && typeof helloInfo?.session.machine === "string" && helloInfo.session.machine.trim()
          ? helloInfo.session.machine.trim()
          : undefined;
      const stampedRemoteParsed = helloInfo
        ? {
            ...mergedSubagentParsed,
            remote: helloRemote ? true : undefined,
            machine: helloRemote ? (helloMachine ?? undefined) : undefined,
          }
        : mergedSubagentParsed;

      const effectiveParsed = isSupervisedPodmanPeer
        ? {
            ...stampedRemoteParsed,
            container: true,
            localhostOnly: true,
            ...(stampedRemoteParsed.subagentChild !== true ? { supervisedPeer: true } : {}),
          }
        : isSupervisedPeerHello
          ? {
              ...stampedRemoteParsed,
              localhostOnly: true,
              ...(stampedRemoteParsed.subagentChild !== true ? { supervisedPeer: true } : {}),
            }
          : stampedRemoteParsed;

      const piClient = registerPidashSession(piClients, socketRef, effectiveParsed, broadcastFromStateHelper);
      if (!piClient) return;
      if (helloInfo?.session.repo) piClient.session.repo = helloInfo.session.repo;

      const runtimeSid = piClient.session.sessionId;
      replayBatchSessions.delete(runtimeSid);
      const prevRuntimeSid = peerSessionToRuntimeId.get(peerSessionId);
      if (prevRuntimeSid && prevRuntimeSid !== runtimeSid && runtimeIdToPeerSession.get(prevRuntimeSid) === peerSessionId) {
        runtimeIdToPeerSession.delete(prevRuntimeSid);
      }
      peerSessionToRuntimeId.set(peerSessionId, runtimeSid);
      runtimeIdToPeerSession.set(runtimeSid, peerSessionId);
      if (planLimits.get(peerSessionId)) applyPlanLimits(peerSessionId);

      log.info("runtime_session_registered", {
        sessionId: runtimeSid,
        peerSessionId,
        cwd: piClient.session.cwd,
        remote: piClient.session.remote === true,
        supervisedPeer: piClient.session.supervisedPeer === true,
        container: piClient.session.container === true,
      });

      if (piClient.session.subagentChild !== true) {
        if (!piClient.replaying) {
          emitRuntime(
            "runtime.session_connected",
            { type: "session_connected", sessionId: runtimeSid, session: piClient.session },
            runtimeSid,
            (meta) =>
              meta.remoteCaller
                ? { payload: { type: "session_connected", sessionId: runtimeSid, session: redactRuntimeSessionForRemote(piClient.session as unknown as Record<string, unknown>) } }
                : "full",
          );
        }
      } else if (piClient.session.parentSessionId && !isBackgroundDreamSubagent(piClient.session as any)) {
        emitRuntime(
          "runtime.subagent_connected",
          { type: "subagent_connected", sessionId: runtimeSid, session: piClient.session },
          runtimeSid,
          (meta) =>
            meta.remoteCaller
              ? isProtectedSession(runtimeSid)
                ? "drop"
                : { payload: { type: "subagent_connected", sessionId: runtimeSid, session: redactRuntimeSessionForRemote(piClient.session as unknown as Record<string, unknown>) } }
              : "full",
        );
      }
      return;
    }

    const runtimeSid = peerSessionToRuntimeId.get(peerSessionId);
    const piClient = runtimeSid ? piClients.get(runtimeSid) : undefined;
    if (!piClient) {
      log.debug("runtime_frame_ignored_unknown_session", { peerSessionId, type: parsed.type });
      return;
    }
    const currentSocketRef = peerSocketRefs.get(peerSessionId);
    if (piClient.ws !== currentSocketRef) {
      log.warn("runtime_stale_peer_frame_ignored", { sessionId: piClient.session.sessionId, type: parsed.type });
      return;
    }

    const sid = piClient.session.sessionId;

    if (parsed.type === "session_info_changed") {
      if (parsed.name !== undefined) piClient.session.name = parsed.name;
      piClient.session.lastActivity = now();
      broadcastFromStateHelper({ type: "session_updated", session: piClient.session });
      return;
    }

    if (parsed.type === "update_info") {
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
        piClient.session.parentSessionId = resolveParentSessionId(piClients, parsed.parentSessionId.trim());
      }
      updatePidashSession(piClient.session, parsed);
      if (parsed.tokens !== undefined) {
        piClient.viewState.tokens = piClient.session.tokens ? { ...piClient.session.tokens } : null;
      }
      broadcastFromStateHelper(buildSessionUpdatedBroadcast(piClient.session, parsed));
      if (
        piClient.session.active &&
        piClient.session.subagentChild !== true &&
        (piClient.session.branch !== prevBranch ||
          piClient.session.comsName !== prevComsName ||
          piClient.session.comsProject !== prevComsProject)
      ) {
        emitRuntime(
          "runtime.session_connected",
          { type: "session_connected", sessionId: sid, session: piClient.session },
          sid,
          (meta) =>
            meta.remoteCaller
              ? { payload: { type: "session_connected", sessionId: sid, session: redactRuntimeSessionForRemote(piClient.session as unknown as Record<string, unknown>) } }
              : "full",
        );
      }
      return;
    }

    if (parsed.type === "session_switch") {
      if (parsed.cwd && !isSupervisedPodmanPeer) piClient.session.cwd = parsed.cwd;
      if (parsed.branch) piClient.session.branch = parsed.branch;
      if (parsed.sessionFile) piClient.session.sessionFile = parsed.sessionFile;
      if (parsed.model !== undefined) piClient.session.model = parsed.model;
      if (parsed.contextWindow !== undefined) piClient.session.contextWindow = parsed.contextWindow;
      if (parsed.thinkingLevel !== undefined) piClient.session.thinkingLevel = parsed.thinkingLevel;
      piClient.session.statuspagePort =
        typeof parsed.statuspagePort === "number" && parsed.statuspagePort > 0 ? parsed.statuspagePort : null;
      piClient.session.statuspageSlug =
        typeof parsed.statuspageSlug === "string" && parsed.statuspageSlug.trim() ? parsed.statuspageSlug.trim() : null;
      piClient.session.sessionCostUsd = undefined;
      piClient.session.sessionUsageTotals = undefined;
      piClient.session.tokens = undefined;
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
      syncSessionRunningAsyncAgents(piClient, asyncRegistry.agents.values());
      sessionRepoRootMap.delete(sid);
      sessionSyncAgentsMap.delete(sid);
      sessionCronSnapshots.delete(sid);
      replayBatchSessions.delete(sid);
      resetSessionViewState(piClient);
      clearPendingUiRequests(piClient);
      broadcastFromStateHelper(
        buildSessionUpdatedBroadcast(piClient.session, {
          ...parsed,
          ...(piClient.session.sessionCostUsd === undefined ? { sessionCostUsd: null } : {}),
          ...(piClient.session.sessionUsageTotals === undefined ? { sessionUsageTotals: null } : {}),
          ...(piClient.session.tokens === undefined ? { tokens: null } : {}),
          ...(piClient.session.decisionModelStats === undefined ? { decisionModelStats: null } : {}),
        }),
      );
      emitRuntime("runtime.sync_agents_updated", { sessionId: sid, agents: [] }, sid);
      return;
    }

    if (parsed.type === "session_shutdown") {
      const reason = parsed.reason || "unknown";
      sessionSyncAgentsMap.delete(sid);
      sessionCronSnapshots.delete(sid);
      dismissAllViewAsks(piClient.viewState);
      clearPendingUiRequests(piClient);
      emitRuntime(
        "runtime.session_shutdown",
        {
          type: "session_shutdown",
          sessionId: sid,
          reason,
          ...(parsed.targetSessionFile ? { targetSessionFile: parsed.targetSessionFile } : {}),
        },
        sid,
        (meta) => (meta.remoteCaller && isProtectedSession(sid) ? "drop" : "full"),
      );
      emitRuntime("runtime.sync_agents_updated", { sessionId: sid, agents: [] }, sid);
      return;
    }

    if (parsed.type === "replay_complete") {
      replayBatchSessions.delete(sid);
      piClient.replaying = false;
      const prevRunningAsync = piClient.session.runningAsyncAgents ?? 0;
      reconcileActiveAsyncAgents(piClient, asyncRegistry.agents.values());
      if ((piClient.session.runningAsyncAgents ?? 0) !== prevRunningAsync) {
        broadcastFromStateHelper({ type: "session_updated", session: piClient.session });
      }
      const snapshot = buildSessionSnapshot(piClient);
      const pendingUiRequests = snapshotPendingUiRequests(piClient);
      log.debug("runtime_replay_complete_snapshot_pushed", {
        sessionId: sid,
        messages: snapshot.messages.length,
        pendingUi: pendingUiRequests.length,
      });
      emitRuntime(
        "runtime.replay_complete",
        {
          type: "replay_complete",
          sessionId: sid,
          snapshot,
          pendingUiRequests,
        },
        sid,
        (meta) => {
          if (!meta.remoteCaller) return "full";
          return isProtectedSession(sid) ? "drop" : "full";
        },
      );
      if (piClient.session.subagentChild !== true) {
        emitRuntime(
          "runtime.session_connected",
          { type: "session_connected", sessionId: sid, session: piClient.session },
          sid,
          (meta) =>
            meta.remoteCaller
              ? { payload: { type: "session_connected", sessionId: sid, session: redactRuntimeSessionForRemote(piClient.session as unknown as Record<string, unknown>) } }
              : "full",
        );
      }
      return;
    }

    if (DIRECT_WATCHER_PANEL_TYPES.has(parsed.type)) {
      if (parsed.type === "worktrees-list" && typeof parsed.repoRoot === "string" && parsed.repoRoot) {
        sessionRepoRootMap.set(sid, parsed.repoRoot);
      }
      emitWatcherFrame(sid, parsed);
      if (piClient.session.subagentChild !== true && DISCORD_PANEL_HOOK_TYPES.has(parsed.type)) {
        emitRuntime(
          "runtime.panel_event",
          { sessionId: sid, frame: parsed },
          sid,
          (meta) => (meta.remoteCaller && isProtectedSession(sid) ? "drop" : "full"),
        );
      }
      return;
    }

    if (parsed.type === "settings-broadcast" && parsed.payload) {
      if (isSupervisedPodmanPeer || isSupervisedPeerHello || ctx.remoteCaller) {
        log.warn("runtime_ignored_settings_broadcast_from_podman_or_remote", { sessionId: sid });
        return;
      }
      emitRuntime("runtime.settings_broadcast", { payload: parsed.payload }, sid);
      return;
    }

    if (parsed.type === "podman-build-status") {
      emitRuntime("runtime.podman_build_status", { payload: parsed }, sid);
      return;
    }

    if (parsed.type === "worktrees-broadcast") {
      const repoRoot =
        typeof parsed.repoRoot === "string" && parsed.repoRoot
          ? parsed.repoRoot
          : sessionRepoRootMap.get(sid);
      if (repoRoot) {
        sessionRepoRootMap.set(sid, repoRoot);
      }
      emitRuntime(
        "runtime.worktrees_changed",
        { sourceSessionId: sid, ...(repoRoot ? { repoRoot } : {}) },
        sid,
        (meta) => (meta.remoteCaller ? { payload: { sourceSessionId: sid } } : "full"),
      );
      return;
    }

    if (parsed.type === "async-status" && Array.isArray(parsed.jobs)) {
      const liveSync = applyPiAsyncStatusFrame(
        piClient,
        parsed.jobs,
        asyncRegistry.agents.values(),
        broadcastFromStateHelper,
      );
      if (liveSync.length > 0) sessionSyncAgentsMap.set(sid, liveSync);
      else sessionSyncAgentsMap.delete(sid);
      emitRuntime(
        "runtime.sync_agents_updated",
        { sessionId: sid, agents: liveSync.map((a) => serializeAsyncAgent(a, false)) },
        sid,
        (meta) => {
          if (!meta.remoteCaller) return "full";
          if (isProtectedSession(sid)) return "drop";
          return {
            payload: { sessionId: sid, agents: liveSync.map((a) => serializeAsyncAgent(a, true)) },
          };
        },
      );
    }

    if (parsed.type === "moved-agent") {
      reportMovedAgent(connId, sid, parsed);
      return;
    }

    if (parsed.type === "cron-status") {
      const rawTasks = Array.isArray(parsed.tasks) ? parsed.tasks.slice(0, MAX_CRON_TASKS_PER_SESSION) : [];
      const tasks: RuntimeCronTaskView[] = rawTasks
        .filter((t: unknown): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
        .map((t: Record<string, unknown>) => ({
          id: typeof t.id === "string" ? t.id : "",
          ...(typeof t.scope === "string" ? { scope: t.scope } : {}),
          ...(typeof t.description === "string" ? { description: t.description } : {}),
          ...(typeof t.schedule === "string" ? { schedule: t.schedule } : {}),
          ...(typeof t.lastRun === "number" || t.lastRun === null ? { lastRun: t.lastRun as number | null } : {}),
          ...(typeof t.nextRun === "number" || t.nextRun === null ? { nextRun: t.nextRun as number | null } : {}),
          ...(typeof t.leader === "boolean" ? { leader: t.leader } : {}),
          paused: t.paused === true,
          quiet_on_noop: t.quiet_on_noop === true,
          has_precheck: t.has_precheck === true,
          ...(typeof t.runCount === "number" ? { runCount: t.runCount } : {}),
          ...(typeof t.lastOutcome === "string" || t.lastOutcome === null
            ? { lastOutcome: t.lastOutcome as string | null }
            : {}),
        }))
        .filter((t: RuntimeCronTaskView) => t.id.length > 0);

      const snapshot: RuntimeCronSnapshot = {
        sessionId: sid,
        cwd: piClient.session.cwd,
        count: tasks.length,
        tasks,
        updatedAt: new Date(now()).toISOString(),
      };
      sessionCronSnapshots.set(sid, snapshot);
      emitRuntime(
        "runtime.cron_status",
        snapshot,
        sid,
        (meta) => {
          if (!meta.remoteCaller) return "full";
          if (isProtectedSession(sid)) return "drop";
          return { payload: { ...snapshot, cwd: redactCwdForRemote(snapshot.cwd) } };
        },
      );
    }

    piClient.session.lastActivity = now();

    if (ACTIVITY_FRAME_TYPES.has(parsed.type)) {
      const event = { type: parsed.type, sequence: Number(parsed.activitySequence) };
      const previous = {
        activity: piClient.session.activity || (piClient.session.working ? "working" : "idle"),
        streaming: piClient.session.streaming || false,
        sequence: piClient.session.activitySequence || 0,
        activityBeforePrompt: piClient.session.activityBeforePrompt,
      } as const;
      if (Number.isSafeInteger(event.sequence) && event.sequence >= 1 && shouldAcceptActivityEvent(previous, event)) {
        const next = applyActivityEvent(previous, event);
        piClient.session.activity = next.activity;
        piClient.session.activitySequence = next.sequence;
        piClient.session.activityBeforePrompt = next.activityBeforePrompt;
        piClient.session.streaming = next.streaming;
        piClient.session.working = next.activity === "working";
        piClient.viewState.streaming = next.streaming;
        broadcastFromStateHelper({ type: "session_updated", session: piClient.session });
      }
    }

    if (parsed.type === "replay_start") {
      replayBatchSessions.add(sid);
      piClient.replaying = true;
    }
    const raw = JSON.stringify(parsed);
    const isReplayFrame =
      piClient.replaying ||
      replayBatchSessions.has(sid) ||
      parsed.type === "replay_start" ||
      parsed.type === "replay_end";
    const prevTokens = piClient.session.tokens;
    // Fold historical replay frames into viewState without streaming per-frame bursts to watching browsers (#1981).
    processPiPendingUiEvent(piClient, parsed, raw, isReplayFrame ? () => {} : emitWatcherFrame);
    if (!isReplayFrame && piClient.session.tokens !== prevTokens) {
      broadcastFromStateHelper({ type: "session_updated", session: piClient.session });
    }
    if (parsed.type === "replay_end") {
      replayBatchSessions.delete(sid);
    }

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
        emitRuntime(
          "runtime.subagent_event",
          { type: "subagent_event", sessionId: sid, session: piClient.session, event: parsed },
          sid,
          (meta) => {
            if (!meta.remoteCaller) return "full";
            if (isProtectedSession(sid)) return "drop";
            return { payload: { type: "subagent_event", sessionId: sid, session: redactRuntimeSessionForRemote(piClient.session as unknown as Record<string, unknown>), event: parsed } };
          },
        );
      }
    } else if (!piClient.replaying) {
      if (parsed.type === "tool_execution_end") {
        emitAuthorizedSessionBroadcast(
          piClient.session,
          "runtime.session_notification",
          buildSessionNotification(sid, piClient.session.cwd, parsed),
        );
      }
      if (parsed.type === "agent_end") {
        emitAuthorizedSessionBroadcast(piClient.session, "runtime.session_turn_complete", {
          type: "session_turn_complete",
          sessionId: sid,
          cwd: piClient.session.cwd,
        });
      }
      if (isInteractiveUiRequest(parsed)) {
        emitAuthorizedSessionBroadcast(piClient.session, "runtime.session_input_needed", {
          type: "session_input_needed",
          sessionId: sid,
          cwd: piClient.session.cwd,
          title: parsed.title || "Input needed",
          method: parsed.method,
        });
      }
    }
  }

  function handleAsyncWorkerAction(
    connId: string | undefined,
    remoteCaller: boolean,
    action: "register" | "event" | "complete",
    payload: Record<string, unknown> | undefined,
  ): { ok: boolean; id?: string } {
    if (!connId || !payload) return { ok: false };
    if (remoteCaller) {
      log.warn("runtime_rejected_remote_async_worker", { action });
      return { ok: false };
    }
    return applyAsyncWorkerAction(connId, action, payload);
  }

  /** An agent that its Pi moved to the background: the Pi itself reports it, for its own session only. */
  function reportMovedAgent(connId: string, sessionId: string, frame: Record<string, unknown>): void {
    const { action } = frame;
    const payload = frame.payload as Record<string, unknown> | undefined;
    if (!connId || typeof payload?.id !== "string") return;
    if (action !== "register" && action !== "event" && action !== "complete") return;
    const known = asyncRegistry.agents.get(payload.id);
    if (!known) movedAgentIds.delete(payload.id);
    else if (known.sessionId !== sessionId || !movedAgentIds.has(payload.id)) {
      log.warn("runtime_rejected_moved_agent", { action, sessionId });
      return;
    }
    const { ok } = applyAsyncWorkerAction(connId, action, { ...payload, mode: "async", sessionId });
    if (ok && action === "register") movedAgentIds.add(payload.id);
    if (ok && action === "complete") movedAgentIds.delete(payload.id);
  }

  function applyAsyncWorkerAction(
    connId: string,
    action: "register" | "event" | "complete",
    payload: Record<string, unknown>,
  ): { ok: boolean; id?: string } {
    const token = getClientConnToken(connId);

    if (action === "register") {
      const info = asyncRegistry.register(token, payload);
      if (!info) return { ok: false };
      let owned = clientConnAgents.get(connId);
      if (!owned) {
        owned = new Set();
        clientConnAgents.set(connId, owned);
      }
      owned.add(info.id);
      return { ok: true, id: info.id };
    }

    if (action === "event") {
      const ok = asyncRegistry.event(token, payload);
      return { ok, id: typeof payload.id === "string" ? payload.id : undefined };
    }

    const id = typeof payload.id === "string" ? payload.id : "";
    const ok = asyncRegistry.complete(token, payload);
    if (ok && id) {
      clientConnAgents.get(connId)?.delete(id);
    }
    return { ok, id: id || undefined };
  }

  function getAgentsSnapshot(queryOpts: { sessionId?: string; remoteCaller?: boolean } = {}) {
    const currentNow = now();
    const sessionFilter = queryOpts.sessionId?.trim() || null;
    const remoteCaller = queryOpts.remoteCaller === true;
    const seen = new Set<string>();
    const agents: Array<Record<string, unknown>> = [];

    const sources: Array<Iterable<ActiveAsyncAgentInfo>> = [
      asyncRegistry.agents.values(),
      Array.from(sessionSyncAgentsMap.values()).flat(),
    ];

    for (const source of sources) {
      for (const info of source) {
        if (!info?.id || seen.has(info.id)) continue;
        if (sessionFilter && info.sessionId !== sessionFilter) continue;
        if (remoteCaller && isProtectedSession(info.sessionId)) continue;
        seen.add(info.id);
        const startedAt = typeof info.startedAt === "number" ? info.startedAt : currentNow;
        agents.push({
          id: info.id,
          name: info.name || info.agent,
          agent: info.agent,
          mode: info.mode === "sync" ? "sync" : "async",
          status: "running",
          elapsedMs: Math.max(0, currentNow - startedAt),
          currentTool: info.currentTool ?? null,
          cwd: remoteCaller ? redactCwdForRemote(info.cwd) : info.cwd,
          taskId: info.taskId ?? null,
          sessionId: info.sessionId ?? null,
        });
      }
    }

    const subagentSessions: Array<Record<string, unknown>> = [];
    for (const client of piClients.values()) {
      const s = client.session;
      if (!s.active || s.subagentChild !== true) continue;
      if (sessionFilter && s.parentSessionId !== sessionFilter && s.sessionId !== sessionFilter) continue;
      if (remoteCaller && (s.supervisedPeer === true || s.localhostOnly === true)) continue;
      subagentSessions.push({
        sessionId: s.sessionId,
        ...(!remoteCaller ? { pid: s.pid } : {}),
        cwd: remoteCaller ? redactCwdForRemote(s.cwd) : s.cwd,
        projectRoot: s.projectRoot ? (remoteCaller ? redactCwdForRemote(s.projectRoot) : s.projectRoot) : null,
        projectSlug: s.projectSlug ?? null,
        model: s.model || "",
        activity: s.activity || "idle",
        streaming: s.streaming === true,
        startedAt: s.startedAt,
        subagentChild: true,
        subagentAgent: s.subagentAgent ?? null,
        subagentName: s.subagentName ?? null,
        parentSessionId: s.parentSessionId ?? null,
      });
    }

    return {
      session: sessionFilter,
      count: agents.length,
      agents,
      subagentSessions,
    };
  }

  function getCronSnapshots(queryOpts: { cwd?: string; sessionId?: string; remoteCaller?: boolean } = {}): RuntimeCronSnapshot[] {
    const cwdFilter = queryOpts.cwd?.trim() ? path.resolve(queryOpts.cwd.trim()) : null;
    const sessionFilter = queryOpts.sessionId?.trim() || null;
    const remoteCaller = queryOpts.remoteCaller === true;
    const out: RuntimeCronSnapshot[] = [];

    for (const snap of sessionCronSnapshots.values()) {
      if (sessionFilter && snap.sessionId !== sessionFilter) continue;
      if (cwdFilter && path.resolve(snap.cwd) !== cwdFilter) continue;
      if (remoteCaller && isProtectedSession(snap.sessionId)) continue;
      out.push({
        ...snap,
        cwd: remoteCaller ? redactCwdForRemote(snap.cwd) : snap.cwd,
        tasks: snap.tasks.map((t) => ({ ...t })),
      });
    }
    return out;
  }

  function getCronsSnapshot(queryOpts: { cwd?: string; sessionId?: string; remoteCaller?: boolean } = {}) {
    const sessions = getCronSnapshots(queryOpts);
    const tasks: Array<RuntimeCronTaskView & { sessionId: string; cwd: string }> = [];
    for (const snap of sessions) {
      for (const task of snap.tasks) {
        tasks.push({ ...task, sessionId: snap.sessionId, cwd: snap.cwd });
      }
    }
    const paused = tasks.filter((t) => t.paused === true).length;
    return {
      cwd: queryOpts.cwd ? (queryOpts.remoteCaller ? redactCwdForRemote(queryOpts.cwd) : queryOpts.cwd) : null,
      session: queryOpts.sessionId ?? null,
      count: tasks.length,
      total: tasks.length,
      active: tasks.length - paused,
      paused,
      sessions,
      tasks,
      crons: tasks,
    };
  }

  async function forwardValidatedMessageToPeer(
    ctx: WsHubRpcContext,
    sessionId: string,
    message: Record<string, unknown>,
    optsCheck: { requireLoopback?: boolean } = {},
  ): Promise<unknown> {
    const piClient = piClients.get(sessionId);
    if (!piClient || !piClient.session.active) {
      throw makeCodedError("peer_offline", `Session "${sessionId}" is offline`);
    }
    if (piClient.session.subagentChild === true) {
      throw makeCodedError("subagent_read_only", "Subagent sessions are read-only.");
    }
    if (loopbackOnlyBind && ctx.remoteCaller && (piClient.session.supervisedPeer === true || piClient.session.localhostOnly === true)) {
      throw makeCodedError("forbidden", "Pi-ws-server is bound to localhost; non-loopback control is forbidden.");
    }
    if (loopbackOnlyBind && optsCheck.requireLoopback && ctx.remoteCaller) {
      throw makeCodedError("forbidden", "This command is restricted to localhost clients when bound to localhost.");
    }
    const peerSessionId = resolvePeerSessionId(sessionId);
    if (!peerSessionId) {
      throw makeCodedError("peer_offline", `Peer transport for session "${sessionId}" is offline`);
    }
    return ctx.forwardToPeer(peerSessionId, {
      domain: "runtime",
      method: "peer.message",
      params: { message },
    });
  }

  const cleanupInterval = setInterval(() => {
    const currentNow = now();
    for (const [sessionId, client] of piClients.entries()) {
      if (!client.session.active && currentNow - client.session.lastActivity > INACTIVE_SESSION_TTL_MS) {
        piClients.delete(sessionId);
        sessionRepoRootMap.delete(sessionId);
        sessionSyncAgentsMap.delete(sessionId);
        sessionCronSnapshots.delete(sessionId);
        runtimeIdToPeerSession.delete(sessionId);
        log.debug("runtime_cleaned_stale_session", { sessionId });
        emitRuntime("runtime.session_removed", { type: "session_removed", sessionId }, sessionId);
      }
    }
  }, opts.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS);
  if (typeof cleanupInterval.unref === "function") cleanupInterval.unref();

  return {
    domain: "runtime",
    handlesTargetedRpc: true,

    getPiClients: () => piClients,
    getAsyncAgents: () => Array.from(asyncRegistry.agents.values()),
    getSyncAgents: (sessionId?: string) =>
      sessionId
        ? [...(sessionSyncAgentsMap.get(sessionId) ?? [])]
        : Array.from(sessionSyncAgentsMap.values()).flat(),
    getCronSnapshots,
    getAgentsSnapshot,
    getCronsSnapshot,

    getStatusSnapshot(ctx: { remoteCaller: boolean }): unknown {
      const sessions = Array.from(piClients.values()).map((c) =>
        ctx.remoteCaller
          ? redactRuntimeSessionForRemote(c.session as unknown as Record<string, unknown>)
          : { ...c.session },
      );
      const asyncAgents = Array.from(asyncRegistry.agents.values())
        .filter((a) => !ctx.remoteCaller || !isProtectedSession(a.sessionId))
        .map((a) => serializeAsyncAgent(a, ctx.remoteCaller));
      const syncAgents: Record<string, SerializedAsyncAgentInfo[]> = {};
      let syncAgentCount = 0;
      for (const [sid, list] of sessionSyncAgentsMap.entries()) {
        if (ctx.remoteCaller && isProtectedSession(sid)) continue;
        syncAgents[sid] = list.map((a) => serializeAsyncAgent(a, ctx.remoteCaller));
        syncAgentCount += list.length;
      }
      const crons = getCronSnapshots({ remoteCaller: ctx.remoteCaller });
      return {
        sessionCount: sessions.length,
        asyncAgentCount: asyncAgents.length,
        syncAgentCount,
        cronCount: crons.reduce((sum, snap) => sum + snap.count, 0),
        sessions,
        asyncAgents,
        syncAgents,
        crons,
      };
    },

    onPeerHello(session: WsHubSessionRecord, meta?: WsHubConnectionMeta): void {
      peerHelloMeta.set(session.sessionId, { session, meta });
      planLimits.forget(session.sessionId);
    },

    onSessionUpdate(peerSessionId: string, patch: WsHubSessionPatch): void {
      const helloInfo = peerHelloMeta.get(peerSessionId);
      if (!patch.repo || !helloInfo) return;
      // `register` can arrive after this patch and reads the state from here.
      helloInfo.session = { ...helloInfo.session, repo: patch.repo };
      const piClient = piClients.get(peerSessionToRuntimeId.get(peerSessionId) ?? "");
      if (!piClient) return;
      piClient.session.repo = patch.repo;
      broadcastFromStateHelper({ type: "session_updated", session: piClient.session });
    },

    onPeerDisconnect(peerSessionId: string): void {
      planLimits.forget(peerSessionId);
      peerHelloMeta.delete(peerSessionId);
      const socketRef = peerSocketRefs.get(peerSessionId);
      peerSocketRefs.delete(peerSessionId);
      if (socketRef) releaseConnectionAgents(socketRef.connId);

      const runtimeSid = peerSessionToRuntimeId.get(peerSessionId);
      peerSessionToRuntimeId.delete(peerSessionId);
      if (!runtimeSid) return;
      if (runtimeIdToPeerSession.get(runtimeSid) === peerSessionId) {
        runtimeIdToPeerSession.delete(runtimeSid);
      }

      const piClient = piClients.get(runtimeSid);
      if (!piClient) return;
      const wasCurrent = piClient.ws === socketRef;
      const isTopLevel = piClient.session.subagentChild !== true;
      if (wasCurrent) {
        sessionSyncAgentsMap.delete(runtimeSid);
        sessionCronSnapshots.delete(runtimeSid);
        replayBatchSessions.delete(runtimeSid);
        emitRuntime("runtime.sync_agents_updated", { sessionId: runtimeSid, agents: [] }, runtimeSid);
      }
      disconnectPidashSession(
        piClient,
        socketRef,
        "close",
        (ev) => {
          if ((ev as { type?: string }).type === "session_removed") {
            sessionRepoRootMap.delete(runtimeSid);
          }
          broadcastFromStateHelper(ev);
        },
        piClients,
      );
      if (wasCurrent && !isTopLevel && !isBackgroundDreamSubagent(piClient.session as any)) {
        emitRuntime(
          "runtime.subagent_removed",
          { type: "subagent_removed", sessionId: runtimeSid, session: piClient.session },
          runtimeSid,
          (meta) => {
            if (!meta.remoteCaller) return "full";
            if (isProtectedSession(runtimeSid)) return "drop";
            return { payload: { type: "subagent_removed", sessionId: runtimeSid, session: redactRuntimeSessionForRemote(piClient.session as unknown as Record<string, unknown>) } };
          },
        );
      }
    },

    onClientDisconnect(connId: string): void {
      releaseConnectionAgents(connId);
    },

    onEvent(ctx: WsHubEventContext, ev: WsHubEventMessage): boolean | void {
      if (ctx.callerRole === "peer" && ev.event === "pi.frame") {
        handlePiFrame(ctx, ev.payload);
        return true;
      }
      if (ctx.callerRole === "peer" && ev.event === PLAN_LIMITS_REPORT_EVENT) {
        if (ctx.callerSessionId) planLimits.report(ctx.callerSessionId, ev.payload);
        return true; // never passed on: it names the account
      }
      // Sessions of older versions send the same data under this name.
      if (ctx.callerRole === "peer" && ev.event === "claude.limits_report") return true;
      if (ctx.callerRole === "client") {
        const payload =
          ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
            ? (ev.payload as Record<string, unknown>)
            : undefined;
        if (ev.event === "async.register") {
          handleAsyncWorkerAction(ctx.callerConnId, ctx.remoteCaller, "register", payload);
          return true;
        }
        if (ev.event === "async.event") {
          handleAsyncWorkerAction(ctx.callerConnId, ctx.remoteCaller, "event", payload);
          return true;
        }
        if (ev.event === "async.complete") {
          handleAsyncWorkerAction(ctx.callerConnId, ctx.remoteCaller, "complete", payload);
          return true;
        }
      }
      return undefined;
    },

    async onRpc(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> {
      const params = req.params ?? {};

      switch (req.method) {
        case "snapshot.all": {
          const sessions = Array.from(piClients.values()).map((c) =>
            ctx.remoteCaller
              ? redactRuntimeSessionForRemote(c.session as unknown as Record<string, unknown>)
              : { ...c.session },
          );
          const asyncAgents = Array.from(asyncRegistry.agents.values())
            .filter((a) => !ctx.remoteCaller || !isProtectedSession(a.sessionId))
            .map((a) => serializeAsyncAgent(a, ctx.remoteCaller));
          const syncAgents: Record<string, SerializedAsyncAgentInfo[]> = {};
          for (const [sid, list] of sessionSyncAgentsMap.entries()) {
            if (ctx.remoteCaller && isProtectedSession(sid)) continue;
            syncAgents[sid] = list.map((a) => serializeAsyncAgent(a, ctx.remoteCaller));
          }
          const crons = getCronSnapshots({ remoteCaller: ctx.remoteCaller });
          const repoRoots: Record<string, string> = {};
          if (!ctx.remoteCaller) {
            for (const [sid, root] of sessionRepoRootMap.entries()) {
              repoRoots[sid] = root;
            }
          }
          return { sessions, asyncAgents, syncAgents, crons, repoRoots };
        }

        case "session.snapshot": {
          const sessionId =
            (typeof params.sessionId === "string" && params.sessionId.trim()) ||
            (typeof req.targetSessionId === "string" ? req.targetSessionId.trim() : "");
          const piClient = sessionId ? piClients.get(sessionId) : undefined;
          if (!piClient) {
            throw makeCodedError("not_found", `Unknown session: ${sessionId}`);
          }
          if (loopbackOnlyBind && ctx.remoteCaller && (piClient.session.supervisedPeer === true || piClient.session.localhostOnly === true)) {
            throw makeCodedError("forbidden", "Pi-ws-server is bound to localhost; non-loopback watch is forbidden.");
          }
          return {
            snapshot: buildSessionSnapshot(piClient),
            pendingUiRequests: snapshotPendingUiRequests(piClient),
          };
        }

        case "agents.list": {
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
          return getAgentsSnapshot({ sessionId, remoteCaller: ctx.remoteCaller });
        }

        case "crons.list": {
          const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
          return getCronsSnapshot({ cwd, sessionId, remoteCaller: ctx.remoteCaller });
        }

        case "prompt": {
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : req.targetSessionId || "";
          if (!sessionId) throw makeCodedError("invalid_params", "sessionId is required");
          const msg: Record<string, unknown> = {
            type: "prompt",
            text: typeof params.text === "string" ? params.text : "",
          };
          if (Array.isArray(params.images) && params.images.length > 0) msg.images = params.images;
          if (params.delivery === "steer" || params.delivery === "followUp") msg.delivery = params.delivery;
          return forwardValidatedMessageToPeer(ctx, sessionId, msg);
        }

        case "abort": {
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : req.targetSessionId || "";
          if (!sessionId) throw makeCodedError("invalid_params", "sessionId is required");
          return forwardValidatedMessageToPeer(ctx, sessionId, {
            type: "pidash-command",
            command: "abort",
            sessionId,
          });
        }

        case "uiResponse": {
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : req.targetSessionId || "";
          const id = typeof params.id === "string" ? params.id : "";
          if (!sessionId || !id) throw makeCodedError("invalid_params", "sessionId and id are required");
          const msg: Record<string, unknown> = { type: "extension_ui_response", id };
          if (params.value !== undefined) msg.value = params.value;
          if (params.confirmed !== undefined) msg.confirmed = params.confirmed;
          if (params.cancelled) msg.cancelled = true;
          return forwardValidatedMessageToPeer(ctx, sessionId, msg);
        }

        case "command": {
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : req.targetSessionId || "";
          const command = typeof params.command === "string" ? params.command : "";
          if (!sessionId || !command) throw makeCodedError("invalid_params", "sessionId and command are required");
          let settingsAuth = params._settingsAuth;
          if (command === "settings-set") {
            const binding = buildSettingsRpcTargetBinding(sessionId, params.scope, params.key);
            const auth = authorizeWsHubSettingsMutation(
              ctx,
              SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
              params._settingsAuth,
              {
                binding,
                allowedChannels: ["pidash_browser_ui"],
                secret: opts.settingsAuthSecret,
                replayScope: "ws-hub-runtime",
              },
            );
            if (!auth.ok) {
              throw makeCodedError("forbidden", auth.error);
            }
            // A session on another machine cannot check a proof made with the key file of this machine.
            const secret = ctx.machineSessionSecret?.(resolvePeerSessionId(sessionId) ?? sessionId);
            if (secret) {
              settingsAuth = mintSettingsRpcAuth(auth.proof, { action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET, binding, secret });
            }
          }
          const msg: Record<string, unknown> = {
            ...params,
            ...(settingsAuth !== undefined ? { _settingsAuth: settingsAuth } : {}),
            type: "pidash-command",
            sessionId,
            command,
          };
          return forwardValidatedMessageToPeer(ctx, sessionId, msg, {
            requireLoopback: command === "settings-set",
          });
        }

        case "async.register":
          return handleAsyncWorkerAction(ctx.callerConnId, ctx.remoteCaller, "register", params);

        case "async.event":
          return handleAsyncWorkerAction(ctx.callerConnId, ctx.remoteCaller, "event", params);

        case "async.complete":
          return handleAsyncWorkerAction(ctx.callerConnId, ctx.remoteCaller, "complete", params);

        default:
          throw makeCodedError("method_not_found", `Unknown runtime RPC method: ${req.method}`);
      }
    },

    onHttpRoute(url: URL, req: IncomingMessage, res: ServerResponse, ctx: WsHubHttpContext): boolean {
      const method = (req.method || "GET").toUpperCase();
      if (method !== "GET") return false;

      if (url.pathname === "/api/agents") {
        const sessionId = url.searchParams.get("session") ?? undefined;
        sendJson(res, 200, getAgentsSnapshot({ sessionId, remoteCaller: ctx.remoteCaller }));
        return true;
      }

      if (url.pathname === "/api/crons") {
        const cwd = url.searchParams.get("cwd") ?? undefined;
        const sessionId = url.searchParams.get("session") ?? undefined;
        sendJson(res, 200, getCronsSnapshot({ cwd, sessionId, remoteCaller: ctx.remoteCaller }));
        return true;
      }

      return false;
    },

    close(): void {
      clearInterval(cleanupInterval);
      planLimits.close();
      piClients.clear();
      peerSessionToRuntimeId.clear();
      runtimeIdToPeerSession.clear();
      peerHelloMeta.clear();
      peerSocketRefs.clear();
      sessionRepoRootMap.clear();
      sessionSyncAgentsMap.clear();
      sessionCronSnapshots.clear();
      replayBatchSessions.clear();
      clientConnTokens.clear();
      clientConnAgents.clear();
      asyncRegistry.agents.clear();
    },
  };
}
