/**
 * Pluggable `"diff"` domain handler for `pi-ws-server` (#1892).
 *
 * Routes `diff.{status,changes,file,worktrees,commits,review}` RPCs to the target
 * Pi session (so diffs execute in the peer's own workspace without host disk access)
 * and broadcasts `diff.changed` invalidation events to `/ws/client` consumers.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as path from "node:path";
import { DEFAULT_BIND_ADDRESS, isLoopbackBindAddress } from "../../extensions/shared/lan-host.ts";
import { createLogger } from "../../extensions/shared/logger.ts";
import {
  isValidSessionId,
  type WsHubEventMessage,
  type WsHubRpcRequestMessage,
  type WsHubSessionPatch,
} from "../../extensions/shared/ws-hub-protocol.ts";
import type {
  WsHubDomainHandler,
  WsHubEventContext,
  WsHubEventInput,
  WsHubRpcContext,
} from "./hub.ts";

const log = createLogger("pi-ws-diff");

const FORWARDED_DIFF_METHODS = new Set([
  "status",
  "changes",
  "file",
  "worktrees",
  "commits",
  "review",
]);

export interface DiffHandlerOptions {
  broadcastEvent?: (ev: WsHubEventInput) => void;
  /** Configured `pi-ws-server` bind address; loopback-only restrictions apply ONLY when this is loopback. */
  listenAddress?: string;
}

export interface DiffDomainHandler extends WsHubDomainHandler {
  readonly domain: "diff";
  notifyChanged(sessionId: string, payload?: Record<string, unknown>): void;
}

function rpcError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function normalizeDiffMethod(raw: string): string {
  return raw.startsWith("diff.") ? raw.slice(5) : raw;
}

function basenameSafe(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  return trimmed ? path.posix.basename(trimmed.replaceAll("\\", "/")) || "." : "";
}

function redactDiffResultForRemote(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const obj = result as Record<string, unknown>;
  const next: Record<string, unknown> = { ...obj };
  if (typeof next.cwd === "string") next.cwd = basenameSafe(next.cwd);
  if (typeof next.canonicalPath === "string") delete next.canonicalPath;
  if (Array.isArray(next.worktrees)) {
    next.worktrees = next.worktrees.map((wt) => {
      if (!wt || typeof wt !== "object" || Array.isArray(wt)) return wt;
      const copy = { ...(wt as Record<string, unknown>) };
      if (typeof copy.path === "string") copy.path = basenameSafe(copy.path);
      if ("canonicalPath" in copy) delete copy.canonicalPath;
      return copy;
    });
  }
  return next;
}

export function createDiffHandler(opts: DiffHandlerOptions = {}): DiffDomainHandler {
  const loopbackOnly = isLoopbackBindAddress(opts.listenAddress ?? DEFAULT_BIND_ADDRESS);
  const lastChangedBySession = new Map<string, string>();
  const emit = (ev: WsHubEventInput) => {
    opts.broadcastEvent?.(ev);
  };

  function notifyChanged(sessionId: string, payload?: Record<string, unknown>): void {
    lastChangedBySession.set(sessionId, new Date().toISOString());
    emit({
      domain: "diff",
      event: "diff.changed",
      sessionId,
      payload: payload ?? {},
    });
  }

  return {
    domain: "diff",
    handlesTargetedRpc: true,

    notifyChanged,

    getStatusSnapshot(): unknown {
      let lastChangedAt: string | null = null;
      for (const ts of lastChangedBySession.values()) {
        if (!lastChangedAt || ts > lastChangedAt) lastChangedAt = ts;
      }
      return {
        trackedSessions: lastChangedBySession.size,
        lastChangedAt,
      };
    },

    onPeerDisconnect(sessionId: string): void {
      lastChangedBySession.delete(sessionId);
    },

    onSessionUpdate(sessionId: string, patch: WsHubSessionPatch): void {
      if (patch.branch !== undefined) {
        log.debug("diff_branch_update_invalidation", { sessionId, branch: patch.branch });
        notifyChanged(sessionId, {
          branch: patch.branch,
          ...(patch.cwd ? { cwd: patch.cwd, worktrees: [patch.cwd] } : {}),
        });
      }
    },

    onEvent(ctx: WsHubEventContext, ev: WsHubEventMessage): void {
      // `hub.ts` automatically fans out peer events to `/ws/client`; only log here
      // to avoid duplicate broadcasts.
      log.debug("diff_peer_event", {
        event: ev.event,
        sessionId: ev.sessionId ?? ctx.callerSessionId,
        callerRole: ctx.callerRole,
      });
    },

    async onRpc(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> {
      const action = normalizeDiffMethod(req.method);

      if (action === "notify") {
        if (ctx.callerRole !== "peer" || !ctx.callerSessionId) {
          log.warn("diff_notify_rejected_non_peer", { callerRole: ctx.callerRole });
          throw rpcError("forbidden", "diff.notify is restricted to authenticated peer sessions");
        }
        notifyChanged(ctx.callerSessionId, req.params ?? {});
        return { ok: true };
      }

      if (!FORWARDED_DIFF_METHODS.has(action)) {
        throw rpcError("method_not_found", `Unknown diff RPC method: ${req.method}`);
      }

      if (action === "review") {
        if (ctx.callerRole !== "client" || ctx.callerSessionId) {
          log.warn("diff_review_rejected_non_client", {
            callerRole: ctx.callerRole,
            callerSessionId: ctx.callerSessionId,
          });
          throw rpcError("forbidden", "diff.review is restricted to /ws/client callers");
        }
        if (loopbackOnly && ctx.remoteCaller) {
          log.warn("diff_review_rejected_remote", { callerRole: ctx.callerRole });
          throw rpcError("forbidden", "Publishing review comments is restricted to loopback callers when bound to loopback");
        }
      }

      const targetSessionId =
        req.targetSessionId ||
        (typeof req.params?.sessionId === "string" && isValidSessionId(req.params.sessionId)
          ? req.params.sessionId
          : undefined);
      if (!targetSessionId) {
        throw rpcError("invalid_params", `targetSessionId is required for diff.${action}`);
      }

      const canonicalMethod = `diff.${action}`;
      log.debug("diff_rpc_forward", {
        method: canonicalMethod,
        targetSessionId,
        callerRole: ctx.callerRole,
        remoteCaller: ctx.remoteCaller,
      });

      const result = await ctx.forwardToPeer(targetSessionId, {
        domain: "diff",
        method: canonicalMethod,
        params: req.params,
        timeoutMs: req.timeoutMs,
      });

      return loopbackOnly && ctx.remoteCaller ? redactDiffResultForRemote(result) : result;
    },
  };
}
