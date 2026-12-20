/**
 * First pluggable domain handler for `pi-ws-server`: live session & peer registry.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import {
  redactSessionForRemote,
  type WsHubRpcRequestMessage,
  type WsHubSessionPatch,
  type WsHubSessionRecord,
} from "../../extensions/shared/ws-hub-protocol.ts";
import type { WsHubDomainHandler, WsHubEventInput, WsHubRpcContext } from "./hub.ts";

export interface SessionsHandlerOptions {
  broadcastEvent?: (ev: WsHubEventInput) => void;
}

export interface SessionQueryOptions {
  remoteCaller?: boolean;
  project?: string;
}

export interface SessionsDomainHandler extends WsHubDomainHandler {
  readonly domain: "session";
  count(): number;
  getSession(sessionId: string, opts?: { remoteCaller?: boolean }): WsHubSessionRecord | null;
  getSessions(opts?: SessionQueryOptions): WsHubSessionRecord[];
  getPeers(opts?: SessionQueryOptions): WsHubSessionRecord[];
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

  return {
    domain: "session",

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

        default: {
          const err = new Error(`Unknown session RPC method: ${req.method}`) as Error & { code?: string };
          err.code = "method_not_found";
          throw err;
        }
      }
    },
  };
}
