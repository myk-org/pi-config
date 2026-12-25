/**
 * First pluggable domain handler for `pi-ws-server`: live session & peer registry.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import { createLogger } from "../../extensions/shared/logger.ts";
import {
  redactSessionForRemote,
  type WsHubDomain,
  type WsHubRpcRequestMessage,
  type WsHubSessionPatch,
  type WsHubSessionRecord,
} from "../../extensions/shared/ws-hub-protocol.ts";
import type { WsHubDomainHandler, WsHubEventInput, WsHubRpcContext } from "./hub.ts";

const log = createLogger("pi-ws-sessions");

const DEFAULT_RELOAD_RPC_TIMEOUT_MS = 10_000;
const MAX_RELOAD_RPC_TIMEOUT_MS = 30_000;

export type PeerRpcCaller = <T = unknown>(
  targetSessionId: string,
  domain: WsHubDomain,
  method: string,
  params?: Record<string, unknown>,
  opts?: { timeoutMs?: number },
) => Promise<T>;

export interface SessionsHandlerOptions {
  broadcastEvent?: (ev: WsHubEventInput) => void;
  callPeerRpc?: PeerRpcCaller;
}

export interface SessionQueryOptions {
  remoteCaller?: boolean;
  project?: string;
}

export interface SessionReloadParams {
  target?: string;
  sessionId?: string;
  name?: string;
  project?: string;
  all?: boolean;
  force?: boolean;
  includeSessions?: boolean;
  excludeSessionId?: string;
  includeSessionId?: string;
  continueSessionId?: string;
  continueAfterReload?: boolean;
  timeoutMs?: number;
}

export interface SessionReloadItemResult {
  sessionId: string;
  cname?: string;
  project: string;
  ok: boolean;
  reloaded: boolean;
  queued?: boolean;
  mode?: string;
  reason?: string;
}

export interface SessionReloadResponse {
  ok: boolean;
  results: SessionReloadItemResult[];
}

export interface SessionsDomainHandler extends WsHubDomainHandler {
  readonly domain: "session";
  count(): number;
  getSession(sessionId: string, opts?: { remoteCaller?: boolean }): WsHubSessionRecord | null;
  getSessions(opts?: SessionQueryOptions): WsHubSessionRecord[];
  getPeers(opts?: SessionQueryOptions): WsHubSessionRecord[];
  reloadSessions(params: SessionReloadParams, callPeerRpcOverride?: PeerRpcCaller): Promise<SessionReloadResponse>;
}

function makeRpcError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function cleanStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseSessionReloadParams(raw: Record<string, unknown> | undefined): SessionReloadParams {
  const p = raw ?? {};
  const includeRaw = p.includeSessions !== undefined ? p.includeSessions : p.include_sessions;
  return {
    target: cleanStr(p.target),
    sessionId: cleanStr(p.sessionId),
    name: cleanStr(p.name),
    project: cleanStr(p.project),
    all: p.all === true,
    force: p.force === true,
    ...(typeof includeRaw === "boolean" ? { includeSessions: includeRaw } : {}),
    excludeSessionId: cleanStr(p.excludeSessionId),
    includeSessionId: cleanStr(p.includeSessionId),
    continueSessionId: cleanStr(p.continueSessionId),
    ...(p.continueAfterReload === true ? { continueAfterReload: true } : {}),
    ...(typeof p.timeoutMs === "number" && Number.isFinite(p.timeoutMs) && p.timeoutMs > 0
      ? { timeoutMs: p.timeoutMs }
      : {}),
  };
}

export function createSessionsHandler(opts: SessionsHandlerOptions = {}): SessionsDomainHandler {
  const sessions = new Map<string, WsHubSessionRecord>();
  const emit = (ev: WsHubEventInput) => {
    opts.broadcastEvent?.(ev);
  };

  function formatRecord(record: WsHubSessionRecord, remoteCaller?: boolean): WsHubSessionRecord {
    const copy: WsHubSessionRecord = {
      ...record,
      capabilities: [...record.capabilities],
    };
    return remoteCaller ? redactSessionForRemote(copy) : copy;
  }

  function queryRecords(queryOpts: SessionQueryOptions = {}): WsHubSessionRecord[] {
    const out: WsHubSessionRecord[] = [];
    for (const record of sessions.values()) {
      if (queryOpts.project && queryOpts.project !== "*" && record.project !== queryOpts.project) {
        continue;
      }
      out.push(formatRecord(record, queryOpts.remoteCaller));
    }
    return out;
  }

  async function reloadSessions(
    params: SessionReloadParams,
    callPeerRpcOverride?: PeerRpcCaller,
  ): Promise<SessionReloadResponse> {
    const rpcCaller = callPeerRpcOverride ?? opts.callPeerRpc;
    if (!rpcCaller) {
      throw makeRpcError("unavailable", "Peer RPC dispatcher is not configured on sessions handler");
    }

    const sessionId = cleanStr(params.sessionId);
    const name = cleanStr(params.name);
    const rawTarget = cleanStr(params.target);
    const project = cleanStr(params.project);
    const excludeSessionId = cleanStr(params.excludeSessionId);
    const includeSessionId = cleanStr(params.includeSessionId);
    const continueSessionId =
      cleanStr(params.continueSessionId) ??
      (params.continueAfterReload === true ? (includeSessionId ?? sessionId) : undefined);
    const targetIsAll = rawTarget === "all" || rawTarget === "*";
    const target = targetIsAll ? undefined : rawTarget;
    const all = params.all === true || targetIsAll;
    const force = params.force === true;
    const includeSessions = params.includeSessions;

    if (!sessionId && !name && !target && !all && !project && !includeSessionId) {
      throw makeRpcError(
        "invalid_request",
        "Specify target, sessionId, includeSessionId, name, project, or all: true for session.reload",
      );
    }

    const matchesProject = (record: WsHubSessionRecord): boolean =>
      !project || project === "*" || record.project === project;

    const refuseSubagent = (record: WsHubSessionRecord): SessionReloadResponse => {
      log.warn("session_reload_subagent_refused", {
        sessionId: record.sessionId,
        cname: record.cname ?? null,
        project: record.project,
      });
      return {
        ok: false,
        results: [
          {
            sessionId: record.sessionId,
            ...(record.cname ? { cname: record.cname } : {}),
            project: record.project,
            ok: false,
            reloaded: false,
            reason: "subagent_read_only",
          },
        ],
      };
    };

    const matched: WsHubSessionRecord[] = [];
    let nameMatched = false;
    for (const record of sessions.values()) {
      if (excludeSessionId && record.sessionId === excludeSessionId) continue;
      if (includeSessionId && record.sessionId === includeSessionId) {
        if (record.subagentChild === true) return refuseSubagent(record);
        if (name && record.cname === name && matchesProject(record)) {
          nameMatched = true;
        }
        matched.push(record);
        continue;
      }
      if (sessionId) {
        if (record.sessionId === sessionId && matchesProject(record)) {
          if (record.subagentChild === true) return refuseSubagent(record);
          matched.push(record);
        }
        continue;
      }
      if (record.subagentChild === true) {
        if (target && record.sessionId === target && matchesProject(record)) {
          return refuseSubagent(record);
        }
        continue;
      }
      if (name) {
        if (record.cname === name && matchesProject(record)) {
          nameMatched = true;
          matched.push(record);
        }
        continue;
      }
      if (target) {
        if ((record.sessionId === target || record.cname === target) && matchesProject(record)) {
          matched.push(record);
        }
        continue;
      }
      if (all || project) {
        if (!matchesProject(record)) continue;
        if (includeSessions === false && !record.cname && !record.supervised) continue;
        matched.push(record);
      }
    }

    if (!sessionId && name && !nameMatched) {
      matched.length = 0;
    }

    const timeoutMs =
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
        ? Math.min(Math.max(200, params.timeoutMs), MAX_RELOAD_RPC_TIMEOUT_MS)
        : DEFAULT_RELOAD_RPC_TIMEOUT_MS;

    const dispatchOne = async (record: WsHubSessionRecord): Promise<SessionReloadItemResult> => {
      const base = {
        sessionId: record.sessionId,
        ...(record.cname ? { cname: record.cname } : {}),
        project: record.project,
      };
      try {
        const shouldContinue = Boolean(continueSessionId && record.sessionId === continueSessionId);
        const ack = await rpcCaller<Record<string, unknown> | null | undefined>(
          record.sessionId,
          "session",
          "reload",
          { force, ...(shouldContinue ? { continueAfterReload: true } : {}) },
          { timeoutMs },
        );
        const ok = ack?.ok !== false;
        const reloaded = ack?.reloaded === true;
        const queued = typeof ack?.queued === "boolean" ? ack.queued : undefined;
        const mode = typeof ack?.mode === "string" && ack.mode ? ack.mode : undefined;
        const reason = typeof ack?.reason === "string" && ack.reason ? ack.reason : undefined;
        return {
          ...base,
          ok,
          reloaded,
          ...(queued !== undefined ? { queued } : {}),
          ...(mode ? { mode } : {}),
          ...(reason ? { reason } : {}),
        };
      } catch (err: any) {
        const reason =
          (typeof err?.code === "string" && err.code) ||
          (err instanceof Error ? err.message : String(err)) ||
          "reload_failed";
        log.warn("session_reload_peer_rpc_failed", {
          sessionId: record.sessionId,
          cname: record.cname ?? null,
          project: record.project,
          reason,
        });
        return {
          ...base,
          ok: false,
          reloaded: false,
          reason,
        };
      }
    };

    let results: SessionReloadItemResult[];
    if (includeSessionId) {
      const otherTargets = matched.filter((r) => r.sessionId !== includeSessionId);
      const selfTargets = matched.filter((r) => r.sessionId === includeSessionId);
      const otherResults = await Promise.all(otherTargets.map(dispatchOne));
      const selfResults = await Promise.all(selfTargets.map(dispatchOne));
      results = [...otherResults, ...selfResults];
    } else {
      results = await Promise.all(matched.map(dispatchOne));
    }

    log.info("session_reload_dispatched", {
      matched: matched.length,
      reloaded: results.filter((r) => r.reloaded).length,
      failed: results.filter((r) => !r.ok).length,
      force,
      all,
      project: project ?? null,
      ...(includeSessionId ? { includeSessionId } : {}),
      ...(continueSessionId ? { continueSessionId } : {}),
    });

    return { ok: true, results };
  }

  return {
    domain: "session",
    handlesTargetedRpc: true,

    count(): number {
      return sessions.size;
    },

    getSession(sessionId: string, queryOpts?: { remoteCaller?: boolean }): WsHubSessionRecord | null {
      const record = sessions.get(sessionId);
      return record ? formatRecord(record, queryOpts?.remoteCaller) : null;
    },

    getSessions(queryOpts?: SessionQueryOptions): WsHubSessionRecord[] {
      return queryRecords(queryOpts);
    },

    getPeers(queryOpts?: SessionQueryOptions): WsHubSessionRecord[] {
      return queryRecords(queryOpts);
    },

    reloadSessions,

    getStatusSnapshot(ctx: { remoteCaller: boolean }): unknown {
      const list = queryRecords({ remoteCaller: ctx.remoteCaller });
      return {
        count: list.length,
        sessions: list,
      };
    },

    onPeerHello(session: WsHubSessionRecord): void {
      const stored: WsHubSessionRecord = {
        ...session,
        capabilities: [...session.capabilities],
      };
      sessions.set(stored.sessionId, stored);
      emit({
        domain: "session",
        event: "session.joined",
        sessionId: stored.sessionId,
        payload: { session: formatRecord(stored, false) },
      });
    },

    onSessionUpdate(sessionId: string, patch: WsHubSessionPatch): void {
      const existing = sessions.get(sessionId);
      if (!existing) return;
      const updated: WsHubSessionRecord = {
        ...existing,
        ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
        ...(patch.cname !== undefined ? { cname: patch.cname } : {}),
        ...(patch.purpose !== undefined ? { purpose: patch.purpose } : {}),
        ...(patch.branch !== undefined ? { branch: patch.branch } : {}),
        ...(patch.repo !== undefined ? { repo: patch.repo } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.capabilities !== undefined ? { capabilities: [...patch.capabilities] } : {}),
        lastSeenAt: new Date().toISOString(),
      };
      sessions.set(sessionId, updated);
      emit({
        domain: "session",
        event: "session.updated",
        sessionId,
        payload: { session: formatRecord(updated, false), patch },
      });
    },

    onPeerDisconnect(sessionId: string): void {
      const existed = sessions.delete(sessionId);
      if (!existed) return;
      emit({
        domain: "session",
        event: "session.left",
        sessionId,
        payload: { sessionId },
      });
    },

    async onRpc(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> {
      const project = typeof req.params?.project === "string" ? req.params.project : undefined;
      switch (req.method) {
        case "list":
        case "session.list":
          return {
            sessions: queryRecords({ remoteCaller: ctx.remoteCaller, project }),
          };

        case "peers":
        case "session.peers":
          return {
            peers: queryRecords({ remoteCaller: ctx.remoteCaller, project }),
          };

        case "reload":
        case "session.reload": {
          if (ctx.callerRole === "peer") {
            const callerSession = ctx.callerSessionId ? sessions.get(ctx.callerSessionId) : undefined;
            if (ctx.token || ctx.remoteMachine || callerSession?.supervised === true) {
              log.warn("session_reload_rpc_forbidden", {
                callerSessionId: ctx.callerSessionId ?? null,
                hasToken: Boolean(ctx.token),
                remoteMachine: ctx.remoteMachine?.alias ?? null,
                supervised: callerSession?.supervised === true,
              });
              throw makeRpcError(
                "forbidden",
                "Supervised or token-authenticated peers are not authorized to reload sessions",
              );
            }
          }
          if (typeof req.targetSessionId === "string" && req.targetSessionId.length > 0) {
            if (sessions.get(req.targetSessionId)?.subagentChild === true) {
              return { ok: false, reloaded: false, reason: "subagent_read_only" };
            }
            return await ctx.forwardToPeer(req.targetSessionId, {
              domain: req.domain,
              method: req.method,
              params: req.params,
              timeoutMs: req.timeoutMs,
            });
          }
          const reloadParams = parseSessionReloadParams(req.params);
          return await reloadSessions(reloadParams, ctx.callPeerRpc);
        }

        default: {
          if (typeof req.targetSessionId === "string" && req.targetSessionId.length > 0) {
            return await ctx.forwardToPeer(req.targetSessionId, {
              domain: req.domain,
              method: req.method,
              params: req.params,
              timeoutMs: req.timeoutMs,
            });
          }
          throw makeRpcError("method_not_found", `Unknown session RPC method: ${req.method}`);
        }
      }
    },
  };
}
