/**
 * Pluggable domain handler for `pi-ws-server`: cross-session task CRUD RPCs,
 * `task.changed` event broadcasting, and read-only `GET /api/tasks`.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import { createLogger } from "../../extensions/shared/logger.ts";
import type {
  WsHubEventMessage,
  WsHubRpcRequestMessage,
} from "../../extensions/shared/ws-hub-protocol.ts";
import type {
  WsHub,
  WsHubDomainHandler,
  WsHubEventContext,
  WsHubEventInput,
  WsHubHttpContext,
  WsHubRpcContext,
} from "./hub.ts";
import type { SessionsDomainHandler } from "./sessions-handler.ts";

const log = createLogger("pi-ws-tasks");

const DEFAULT_HTTP_LIST_TIMEOUT_MS = 3_000;
const VALID_ASSIGNEES = new Set(["all", "user", "llm"]);

export interface TasksHandlerOptions {
  callPeerRpc: WsHub["callPeerRpc"];
  broadcastEvent: (ev: WsHubEventInput) => void;
  sendEventToPeer?: WsHub["sendEventToPeer"];
  sessionsHandler: SessionsDomainHandler;
  httpRpcTimeoutMs?: number;
}

export interface TasksDomainHandler extends WsHubDomainHandler {
  readonly domain: "task";
  getCachedTasks(sessionId: string): unknown[];
}

function makeRpcError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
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

function redactHostPath(raw: string): string {
  const trimmed = raw.replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  return path.posix.basename(trimmed.replaceAll("\\", "/")) || ".";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Strip host filesystem paths and local Unix socket endpoints from a task record
 * before sending it to a remote caller.
 */
export function redactTaskForRemote<T>(task: T): T {
  if (!isPlainObject(task)) return task;
  const next: Record<string, unknown> = { ...task };
  delete next.storePath;
  delete next.filePath;

  if (isPlainObject(next.createdBy)) {
    const createdBy = { ...next.createdBy };
    if (typeof createdBy.project === "string" && createdBy.project.length > 0) {
      createdBy.project = redactHostPath(createdBy.project);
    }
    next.createdBy = createdBy;
  }

  if (isPlainObject(next.metadata)) {
    const meta: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(next.metadata)) {
      if (k === "sender_endpoint" || k === "storePath" || k === "filePath") continue;
      meta[k] = v;
    }
    next.metadata = meta;
  }

  return next as T;
}

function redactTaskPayload(payload: unknown): unknown {
  if (Array.isArray(payload)) {
    return payload.map((item) => redactTaskForRemote(item));
  }
  if (!isPlainObject(payload)) return payload;
  const next: Record<string, unknown> = { ...payload };
  delete next.storePath;
  delete next.filePath;
  if (typeof next.project === "string" && next.project.length > 0 && (next.project.includes("/") || next.project.includes("\\"))) {
    next.project = redactHostPath(next.project);
  }
  if (isPlainObject(next.task)) next.task = redactTaskForRemote(next.task);
  if (Array.isArray(next.tasks)) next.tasks = next.tasks.map((t) => redactTaskForRemote(t));
  if (Array.isArray(next.created)) next.created = next.created.map((t) => redactTaskForRemote(t));
  return next;
}

function extractTaskArray(res: unknown): unknown[] | null {
  if (Array.isArray(res)) return res;
  if (isPlainObject(res) && Array.isArray(res.tasks)) return res.tasks;
  return null;
}

function normalizeMethod(method: string): string {
  return method.startsWith("task.") ? method.slice("task.".length) : method;
}

export function createTasksHandler(opts: TasksHandlerOptions): TasksDomainHandler {
  const httpRpcTimeoutMs = opts.httpRpcTimeoutMs ?? DEFAULT_HTTP_LIST_TIMEOUT_MS;
  const sessionTasks = new Map<string, unknown[]>();

  function notifySameProjectPeers(sessionId: string, ev: WsHubEventInput): void {
    if (!opts.sendEventToPeer) return;
    const sourceSession = opts.sessionsHandler.getSession(sessionId);
    if (!sourceSession?.project) return;
    for (const peer of opts.sessionsHandler.getSessions({ project: sourceSession.project })) {
      if (peer.sessionId === sessionId) continue;
      opts.sendEventToPeer(peer.sessionId, ev);
    }
  }

  function sessionTaskMeta(sessionId: string): { project?: string; cname?: string } {
    const sourceSession = opts.sessionsHandler.getSession(sessionId);
    if (!sourceSession) return {};
    return {
      ...(sourceSession.project ? { project: sourceSession.project } : {}),
      ...(sourceSession.cname ? { cname: sourceSession.cname } : {}),
    };
  }

  async function fetchSessionTasks(sessionId: string, timeoutMs: number): Promise<unknown[]> {
    try {
      const res = await opts.callPeerRpc(sessionId, "task", "list", {}, { timeoutMs });
      const tasks = extractTaskArray(res);
      if (tasks) {
        sessionTasks.set(sessionId, tasks);
        return tasks;
      }
    } catch (err: any) {
      // Sessions without the task tools (headless ones, some peers) have no tasks to list.
      const level = err?.code === "method_not_found" ? "debug" : "warn";
      log[level]("ws_tasks_live_fetch_fallback", {
        sessionId,
        code: err?.code,
        error: err?.message ?? String(err),
      });
    }
    return sessionTasks.get(sessionId) ?? [];
  }

  async function collectAllTasks(query: {
    session?: string | null;
    project?: string | null;
    assignee: "all" | "user" | "llm";
    remoteCaller: boolean;
  }): Promise<Record<string, unknown>> {
    const project = query.project?.trim() || undefined;
    const sessionFilter = query.session?.trim() || undefined;
    const matchingSessions = opts.sessionsHandler
      .getSessions({ remoteCaller: query.remoteCaller, project })
      .filter((s) => !sessionFilter || s.sessionId === sessionFilter);

    const perSession = await Promise.all(
      matchingSessions.map(async (s) => ({
        session: s,
        tasks: await fetchSessionTasks(s.sessionId, httpRpcTimeoutMs),
      })),
    );

    const tasks: Array<Record<string, unknown>> = [];
    for (const { session, tasks: rawTasks } of perSession) {
      for (const raw of rawTasks) {
        if (!isPlainObject(raw)) continue;
        if (raw.status === "deleted") continue;
        const taskAssignee: "user" | "llm" = raw.assignee === "user" ? "user" : "llm";
        if (query.assignee !== "all" && taskAssignee !== query.assignee) continue;
        const formatted = query.remoteCaller ? redactTaskForRemote(raw) : { ...raw };
        tasks.push({
          ...formatted,
          assignee: taskAssignee,
          blockedBy: Array.isArray(formatted.blockedBy) ? [...formatted.blockedBy] : [],
          blocks: Array.isArray(formatted.blocks) ? [...formatted.blocks] : [],
          sessionId: session.sessionId,
          project: session.project,
          ...(session.cname ? { cname: session.cname } : {}),
        });
      }
    }

    let pending = 0;
    let inProgress = 0;
    let completed = 0;
    let userPending = 0;
    for (const t of tasks) {
      if (t.status === "pending") pending++;
      else if (t.status === "in_progress") inProgress++;
      else if (t.status === "completed") completed++;
      if (t.assignee === "user" && (t.status === "pending" || t.status === "in_progress")) {
        userPending++;
      }
    }

    return {
      session: sessionFilter ?? null,
      project: project ?? null,
      assignee: query.assignee,
      total: tasks.length,
      open: pending + inProgress,
      pending,
      inProgress,
      completed,
      userPending,
      tasks,
    };
  }

  return {
    domain: "task",
    handlesTargetedRpc: true,

    getCachedTasks(sessionId: string): unknown[] {
      return [...(sessionTasks.get(sessionId) ?? [])];
    },

    getStatusSnapshot(ctx: { remoteCaller: boolean }): unknown {
      const sessionsById = new Map(
        opts.sessionsHandler
          .getSessions({ remoteCaller: ctx.remoteCaller })
          .map((s) => [s.sessionId, s]),
      );
      const tasks: Array<Record<string, unknown>> = [];
      let pending = 0;
      let inProgress = 0;
      let completed = 0;
      let userPending = 0;
      for (const [sessionId, rawTasks] of sessionTasks.entries()) {
        const session = sessionsById.get(sessionId);
        for (const raw of rawTasks) {
          if (!isPlainObject(raw) || raw.status === "deleted") continue;
          const formatted = ctx.remoteCaller ? redactTaskForRemote(raw) : { ...raw };
          const assignee: "user" | "llm" = formatted.assignee === "user" ? "user" : "llm";
          if (formatted.status === "pending") pending++;
          else if (formatted.status === "in_progress") inProgress++;
          else if (formatted.status === "completed") completed++;
          if (assignee === "user" && (formatted.status === "pending" || formatted.status === "in_progress")) {
            userPending++;
          }
          tasks.push({
            ...formatted,
            assignee,
            sessionId,
            ...(session ? { project: session.project, ...(session.cname ? { cname: session.cname } : {}) } : {}),
          });
        }
      }
      return {
        sessionsCached: sessionTasks.size,
        total: tasks.length,
        open: pending + inProgress,
        pending,
        inProgress,
        completed,
        userPending,
        tasks,
      };
    },

    redactEventPayload(payload: unknown): unknown {
      return redactTaskPayload(payload);
    },

    onEvent(ctx: WsHubEventContext, ev: WsHubEventMessage): boolean | void {
      if (ev.event !== "task.changed") return;
      if (ctx.callerRole !== "peer" || !ctx.callerSessionId) {
        log.warn("ws_tasks_event_rejected", {
          callerRole: ctx.callerRole,
          reason: "peer_session_required",
        });
        return true;
      }
      const payloadSessionId =
        isPlainObject(ev.payload) && typeof ev.payload.sessionId === "string"
          ? ev.payload.sessionId
          : undefined;
      if (
        (ev.sessionId !== undefined && ev.sessionId !== ctx.callerSessionId) ||
        (payloadSessionId !== undefined && payloadSessionId !== ctx.callerSessionId)
      ) {
        log.warn("ws_tasks_event_rejected", {
          callerSessionId: ctx.callerSessionId,
          eventSessionId: ev.sessionId,
          payloadSessionId,
          reason: "session_mismatch",
        });
        return true;
      }
      const sessionId = ctx.callerSessionId;
      const tasks = extractTaskArray(ev.payload);
      if (tasks) {
        sessionTasks.set(sessionId, tasks);
        const action = isPlainObject(ev.payload) && typeof ev.payload.action === "string" ? ev.payload.action : undefined;
        log.debug("ws_tasks_cache_updated_from_event", {
          sessionId,
          action,
          count: tasks.length,
        });
        const meta = sessionTaskMeta(sessionId);
        const enrichedEv: WsHubEventInput = {
          domain: "task",
          event: "task.changed",
          sessionId,
          payload: {
            ...(isPlainObject(ev.payload) ? ev.payload : {}),
            sessionId,
            ...meta,
            ...(action ? { action } : {}),
            tasks,
          },
          ts: ev.ts,
        };
        opts.broadcastEvent(enrichedEv);
        notifySameProjectPeers(sessionId, enrichedEv);
        return true;
      }
    },

    onPeerDisconnect(sessionId: string): void {
      const had = sessionTasks.get(sessionId);
      sessionTasks.delete(sessionId);
      if (had && had.length > 0) {
        opts.broadcastEvent({
          domain: "task",
          event: "task.changed",
          sessionId,
          payload: { sessionId, action: "disconnected", tasks: [] },
        });
      }
    },

    async onRpc(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> {
      const action = normalizeMethod(req.method);
      const params = isPlainObject(req.params) ? req.params : {};
      const targetSessionId = req.targetSessionId;
      const rpcOpts = req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : undefined;

      switch (action) {
        case "list": {
          if (!targetSessionId) {
            const rawAssignee = typeof params.assignee === "string" ? params.assignee : "all";
            if (!VALID_ASSIGNEES.has(rawAssignee)) {
              throw makeRpcError("invalid_params", `Invalid assignee filter: ${rawAssignee}`);
            }
            return collectAllTasks({
              session: typeof params.session === "string" ? params.session : null,
              project: typeof params.project === "string" ? params.project : null,
              assignee: rawAssignee as "all" | "user" | "llm",
              remoteCaller: ctx.remoteCaller,
            });
          }
          const rawRes = await opts.callPeerRpc(targetSessionId, "task", "list", params, rpcOpts);
          const tasks = extractTaskArray(rawRes) ?? [];
          sessionTasks.set(targetSessionId, tasks);
          const out = { sessionId: targetSessionId, tasks };
          return ctx.remoteCaller ? redactTaskPayload(out) : out;
        }

        case "get": {
          if (!targetSessionId) {
            throw makeRpcError("invalid_params", "task.get requires targetSessionId");
          }
          if (typeof params.taskId !== "string" || !params.taskId.trim()) {
            throw makeRpcError("invalid_params", "task.get requires a non-empty taskId");
          }
          const rawRes = await opts.callPeerRpc(targetSessionId, "task", "get", params, rpcOpts);
          return ctx.remoteCaller ? redactTaskPayload(rawRes) : rawRes;
        }

        case "create": {
          if (!targetSessionId) {
            throw makeRpcError("invalid_params", "task.create requires targetSessionId");
          }
          const hasBatch = Array.isArray(params.tasks) && params.tasks.length > 0;
          const hasSingle = typeof params.subject === "string" && params.subject.trim().length > 0;
          if (!hasBatch && !hasSingle) {
            throw makeRpcError("invalid_params", "task.create requires subject or non-empty tasks[]");
          }
          const forwardedParams: Record<string, unknown> = {
            ...params,
            callerSession: ctx.callerSessionId ?? "client",
          };
          const rawRes = await opts.callPeerRpc(targetSessionId, "task", "create", forwardedParams, rpcOpts);
          const updatedTasks = extractTaskArray(rawRes);
          if (updatedTasks) {
            sessionTasks.set(targetSessionId, updatedTasks);
          }
          const created = isPlainObject(rawRes) && Array.isArray(rawRes.created)
            ? rawRes.created
            : isPlainObject(rawRes) && rawRes.task
              ? [rawRes.task]
              : undefined;
          const createEv: WsHubEventInput = {
            domain: "task",
            event: "task.changed",
            sessionId: targetSessionId,
            payload: {
              sessionId: targetSessionId,
              ...sessionTaskMeta(targetSessionId),
              action: "create",
              ...(created ? { created } : {}),
              ...(updatedTasks ? { tasks: updatedTasks } : {}),
            },
          };
          opts.broadcastEvent(createEv);
          notifySameProjectPeers(targetSessionId, createEv);
          log.info("ws_tasks_rpc_create", {
            targetSessionId,
            callerSessionId: ctx.callerSessionId,
            createdCount: created?.length ?? 0,
          });
          return ctx.remoteCaller ? redactTaskPayload(rawRes) : rawRes;
        }

        case "update": {
          if (!targetSessionId) {
            throw makeRpcError("invalid_params", "task.update requires targetSessionId");
          }
          if (typeof params.taskId !== "string" || !params.taskId.trim()) {
            throw makeRpcError("invalid_params", "task.update requires a non-empty taskId");
          }
          const forwardedParams: Record<string, unknown> = {
            ...params,
            callerSession: ctx.callerSessionId ?? "client",
            enforceOwnership: Boolean(ctx.callerSessionId && ctx.callerSessionId !== targetSessionId),
          };
          const rawRes = await opts.callPeerRpc(targetSessionId, "task", "update", forwardedParams, rpcOpts);
          const updatedTasks = extractTaskArray(rawRes);
          if (updatedTasks) {
            sessionTasks.set(targetSessionId, updatedTasks);
          }
          const blocked = isPlainObject(rawRes) && rawRes.blocked === true;
          if (!blocked) {
            const updateEv: WsHubEventInput = {
              domain: "task",
              event: "task.changed",
              sessionId: targetSessionId,
              payload: {
                sessionId: targetSessionId,
                ...sessionTaskMeta(targetSessionId),
                action: "update",
                taskId: params.taskId,
                ...(isPlainObject(rawRes) && rawRes.task ? { task: rawRes.task } : {}),
                ...(updatedTasks ? { tasks: updatedTasks } : {}),
              },
            };
            opts.broadcastEvent(updateEv);
            notifySameProjectPeers(targetSessionId, updateEv);
            log.info("ws_tasks_rpc_update", {
              targetSessionId,
              taskId: params.taskId,
              callerSessionId: ctx.callerSessionId,
            });
          }
          return ctx.remoteCaller ? redactTaskPayload(rawRes) : rawRes;
        }

        case "delete": {
          if (!targetSessionId) {
            throw makeRpcError("invalid_params", "task.delete requires targetSessionId");
          }
          const hasId = typeof params.taskId === "string" && params.taskId.trim().length > 0;
          const hasIds = Array.isArray(params.taskIds) && params.taskIds.length > 0;
          if (!hasId && !hasIds) {
            throw makeRpcError("invalid_params", "task.delete requires taskId or non-empty taskIds[]");
          }
          const forwardedParams: Record<string, unknown> = {
            ...params,
            callerSession: ctx.callerSessionId ?? "client",
            enforceOwnership: Boolean(ctx.callerSessionId && ctx.callerSessionId !== targetSessionId),
          };
          const rawRes = await opts.callPeerRpc(targetSessionId, "task", "delete", forwardedParams, rpcOpts);
          const updatedTasks = extractTaskArray(rawRes);
          if (updatedTasks) {
            sessionTasks.set(targetSessionId, updatedTasks);
          }
          const blocked = isPlainObject(rawRes) && rawRes.blocked === true;
          const noOpDelete = isPlainObject(rawRes) && rawRes.deleted === false;
          if (!blocked && !noOpDelete) {
            const deleteEv: WsHubEventInput = {
              domain: "task",
              event: "task.changed",
              sessionId: targetSessionId,
              payload: {
                sessionId: targetSessionId,
                ...sessionTaskMeta(targetSessionId),
                action: "delete",
                ...(hasId ? { taskId: params.taskId } : {}),
                ...(hasIds ? { taskIds: params.taskIds } : {}),
                ...(updatedTasks ? { tasks: updatedTasks } : {}),
              },
            };
            opts.broadcastEvent(deleteEv);
            notifySameProjectPeers(targetSessionId, deleteEv);
            log.info("ws_tasks_rpc_delete", {
              targetSessionId,
              taskId: hasId ? params.taskId : undefined,
              callerSessionId: ctx.callerSessionId,
            });
          }
          return ctx.remoteCaller ? redactTaskPayload(rawRes) : rawRes;
        }

        default:
          throw makeRpcError("method_not_found", `Unknown task RPC method: ${req.method}`);
      }
    },

    async onHttpRoute(
      url: URL,
      req: IncomingMessage,
      res: ServerResponse,
      ctx: WsHubHttpContext,
    ): Promise<boolean> {
      if (url.pathname !== "/api/tasks") return false;
      const method = (req.method || "GET").toUpperCase();
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      const rawAssignee = url.searchParams.get("assignee") ?? "all";
      if (!VALID_ASSIGNEES.has(rawAssignee)) {
        sendJson(res, 400, { error: `Invalid assignee "${rawAssignee}". Expected "all", "user", or "llm".` });
        return true;
      }
      const body = await collectAllTasks({
        session: url.searchParams.get("session"),
        project: url.searchParams.get("project"),
        assignee: rawAssignee as "all" | "user" | "llm",
        remoteCaller: ctx.remoteCaller,
      });
      sendJson(res, 200, body);
      return true;
    },
  };
}
