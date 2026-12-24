/**
 * extensions/pitasks/index.ts — Owned task management system.
 * Based on @tintinweb/pi-tasks (MIT license).
 * Removed: TaskExecute, auto-cascade, subagent RPC, reminder cadence.
 * Added: store export for coms direct access.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute } from "node:path";
import { TaskStore, resolveStorePath, type ResolveStorePathOptions } from "./task-store.js";
import type { Task } from "./types.js";
import { TaskWidget } from "./task-widget.js";
import { registerTaskTools } from "./task-tools.js";
import { createLogger } from "../shared/logger.js";
import { sendTrackedDelivery } from "../shared/queued-deliveries.js";
import { assertMinPiVersionOnLoad } from "../shared/pi-version.js";
import { hasInteractiveTui, isBrowserDispatch, isLiveExtensionCtx } from "../shared/live-ctx.js";
import {
	TOGGLE_ALL_WIDGETS_EVENT,
	cycleWidgetMode,
	getRegisteredWidgetShortcut,
	getWidgetMode,
	registerWidgetShortcut,
	setWidgetShortcutActive,
	type ToggleAllWidgetsEvent,
} from "../shared/widget-visibility.js";
import {
	DEFAULT_BRIDGE_SESSION_KEY,
	hasBusyComsPeers,
	publishTaskStore,
	publishTaskTelemetryActive,
	publishedTaskTelemetryActive,
	publishedWorkloadSources,
	publishedWsHubClient,
	registerWsHubRpcHandler,
	resolveBridgeSessionKey,
	type TaskTelemetryActiveCallback,
} from "../shared/session-bridge.js";
import type { WsHubClient, WsHubRpcHandler } from "../shared/ws-hub-client.js";
import { openTasksOverlay } from "./tasks-ui.js";
import {
	COMPLETION_NOTE_MAX,
	bulkTaskCompletionNotice,
	formatTasksPlainText,
	selectTaskRows,
	taskCompletionNotice,
	tasksOverlayDeps,
} from "./tasks-view.js";
import { getSetting } from "../orchestrator/project-settings.js";
import { shouldSkipOneshotRegister } from "../shared/oneshot.js";
import {
	HEADLESS_IDLE_BACKOFF_MULTIPLIERS,
	HEADLESS_IDLE_MAX_NUDGES,
	collectActiveAsyncTaskIds,
	countActiveAsyncAgents,
	decideHeadlessIdleReminder,
	decidePendingReminder,
	headlessIdleReminderContent,
	oldestPendingAt,
	openTasksFingerprint,
	pendingReminderContent,
	staleReminderContent,
	selectActiveTasks,
	selectStaleTasks,
	selectUnblockedOpenTasks,
	shouldFireReminder,
} from "./reminders.js";

// Re-export reminder pure helpers so consumers (and tests) can import from index.
export {
	HEADLESS_IDLE_BACKOFF_MULTIPLIERS,
	HEADLESS_IDLE_MAX_NUDGES,
	collectActiveAsyncTaskIds,
	countActiveAsyncAgents,
	decideHeadlessIdleReminder,
	decidePendingReminder,
	headlessIdleReminderContent,
	oldestPendingAt,
	openTasksFingerprint,
	pendingReminderContent,
	resolveStorePath,
	staleReminderContent,
	selectActiveTasks,
	selectStaleTasks,
	selectUnblockedOpenTasks,
	shouldFireReminder,
	type ResolveStorePathOptions,
};

const log = createLogger("pitasks");

const ASYNC_STATUS_UNSUB_SYMBOL = Symbol.for("pi-config.pitasksAsyncStatusUnsub");
function getAsyncStatusUnsubMap(): WeakMap<object, () => void> {
	const g = globalThis as Record<symbol, unknown>;
	if (!(g[ASYNC_STATUS_UNSUB_SYMBOL] instanceof WeakMap)) {
		g[ASYNC_STATUS_UNSUB_SYMBOL] = new WeakMap<object, () => void>();
	}
	return g[ASYNC_STATUS_UNSUB_SYMBOL] as WeakMap<object, () => void>;
}

// Module-level refs — survive closure replacement on /reload
let currentUiCtx: any = null;
let currentStore: TaskStore | null = null;
let currentWidget: TaskWidget | null = null;
export function setTaskTelemetryActive(taskId: string, active = true, sessionKey?: string): void {
	if (typeof sessionKey === "string" && sessionKey.trim()) {
		const normalizedKey = sessionKey.trim();
		const bridged = publishedTaskTelemetryActive(normalizedKey);
		log.debug("task_telemetry_active", { taskId, active, sessionKey: normalizedKey, via: bridged ? "bridge" : "none" });
		bridged?.(taskId, active);
		return;
	}
	if (currentWidget) {
		log.debug("task_telemetry_active", { taskId, active, via: "local" });
		currentWidget.setActiveTask(taskId, active);
		return;
	}
	const bridged = publishedTaskTelemetryActive();
	log.debug("task_telemetry_active", { taskId, active, via: bridged ? "bridge" : "none" });
	bridged?.(taskId, active);
}

/** Exported store instance — set during extension init. */
export let taskStore: TaskStore;

// The store is published to other extension modules through the shared bridge: they
// cannot read this `export let` binding (they would snapshot `undefined`), which silently
// disabled task-id validation (issue #1016). Published once, from registration only —
// the bridge's getter follows later store swaps, so the upgrade path needs no republish.

/** Create a task directly — for use by other extensions (e.g., coms auto-create). */
export function createTask(subject: string, description: string, createdBy?: any, metadata?: Record<string, any>): any {
	return taskStore.create(subject, description, createdBy || { type: "local", origin: "system", session: "", project: "" }, undefined, metadata);
}

/** Get a task by ID — for use by other extensions (e.g., coms heartbeat). */
export function getTask(id: string): any {
	return taskStore?.get(id);
}

/** List all tasks — for use by other extensions (e.g., coms heartbeat). */
export function listTasks(): any[] {
	return taskStore?.list() ?? [];
}

/** Update a task — for use by other extensions. */
export function updateTask(id: string, fields: any): any {
	log.debug("task_updated", { taskId: id, fieldNames: Object.keys(fields) });
	guardPeerTaskTransition(taskStore?.get(id)?.assignee, "", id, fields);
	const result = taskStore.update(id, fields);
	if (result.changedFields.includes("status")) setTaskTelemetryActive(id, fields.status === "in_progress");
	return result;
}

/** Delete a task — for use by other extensions. */
export function deleteTask(id: string): boolean {
	return taskStore.delete(id);
}

// ── Session-targeted & store-path-targeted task operations (for cross-session/peer access) ────

function withStoreAtPath<T>(storePath: string, fn: (store: TaskStore) => T): T {
	const trimmed = typeof storePath === "string" ? storePath.trim() : "";
	if (!trimmed || !isAbsolute(trimmed)) {
		log.error("store_path_invalid", { storePath, isAbsolute: Boolean(trimmed && isAbsolute(trimmed)) });
		throw new Error(`Valid absolute task store path required (got ${JSON.stringify(storePath)})`);
	}
	const store = new TaskStore(trimmed, { watch: false });
	try {
		return fn(store);
	} finally {
		store.close();
	}
}

function requireSessionStorePath(sessionId: string, targetCwd?: string): string {
	const storePath = resolveStorePath(sessionId, { cwd: targetCwd, piTasks: undefined, taskScope: "session" });
	if (!storePath) {
		log.error("session_store_path_unresolved", { sessionId, hasTargetCwd: Boolean(targetCwd) });
		throw new Error("Session task store requires a non-empty sessionId");
	}
	return storePath;
}

function guardPeerTaskTransition(assignee: unknown, scopeId: string, taskId: string, fields: Record<string, any>): void {
	if ((fields.status === "in_progress" || fields.status === "completed") &&
		(assignee === "user" || fields.assignee === "user")) {
		log.debug("session_task_owner_transition_refused", { sessionId: scopeId, taskId, status: fields.status });
		throw new Error(`Task #${taskId}: only the user may start or complete a user-assigned task`);
	}
	if (assignee === "user" && fields.assignee !== undefined) {
		log.debug("session_task_owner_reassign_refused", { sessionId: scopeId, taskId });
		throw new Error(`Task #${taskId}: only the user may reassign a user-assigned task`);
	}
	if (fields.completedBy !== undefined || fields.completionNote !== undefined) {
		log.debug("session_task_peer_outcome_refused", { sessionId: scopeId, taskId });
		throw new Error(`Task #${taskId}: only the user may record completion attribution or notes`);
	}
}

/** Create multiple tasks at a resolved task store path. */
export function createTasksAtStorePath(
	storePath: string,
	tasks: Array<{ subject: string; description: string; createdBy: any; blockedBy?: string[]; activeForm?: string; metadata?: Record<string, any> }>,
): any[] {
	log.debug("store_path_tasks_created", { storePath, count: tasks.length });
	return withStoreAtPath(storePath, (store) => store.createTasks(tasks));
}

/** Get a task by ID from a resolved task store path. */
export function getTaskAtStorePath(storePath: string, taskId: string): any {
	log.debug("store_path_task_read", { storePath, taskId });
	return withStoreAtPath(storePath, (store) => store.get(taskId));
}

/** List all tasks from a resolved task store path. */
export function listTasksAtStorePath(storePath: string): any[] {
	log.debug("store_path_tasks_listed", { storePath });
	return withStoreAtPath(storePath, (store) => store.list());
}

/** Update a task at a resolved task store path. */
export function updateTaskAtStorePath(storePath: string, taskId: string, fields: any, scopeId = storePath): any {
	log.debug("store_path_task_updated", { storePath, taskId, fieldNames: Object.keys(fields) });
	return withStoreAtPath(storePath, (store) => {
		guardPeerTaskTransition(store.get(taskId)?.assignee, scopeId, taskId, fields);
		return store.update(taskId, fields);
	});
}

/** Delete a task from a resolved task store path. */
export function deleteTaskAtStorePath(storePath: string, taskId: string): boolean {
	log.debug("store_path_task_deleted", { storePath, taskId });
	return withStoreAtPath(storePath, (store) => store.delete(taskId));
}

/** Create a task on a specific session's store. Used by coms for sender-side task creation. */
export function createTaskForSession(sessionId: string, subject: string, description: string, createdBy?: any, metadata?: Record<string, any>, targetCwd?: string, activeForm?: string): any {
	log.debug("session_task_created", { sessionId });
	const storePath = requireSessionStorePath(sessionId, targetCwd);
	return withStoreAtPath(storePath, (store) =>
		store.create(subject, description, createdBy || { type: "local", origin: "system", session: "", project: "" }, activeForm, metadata),
	);
}

/** Create multiple tasks on a specific session's store. Used by coms for bulk task creation. */
export function createTasksForSession(sessionId: string, tasks: Array<{ subject: string; description: string; createdBy: any; blockedBy?: string[]; activeForm?: string; metadata?: Record<string, any> }>, targetCwd?: string): any[] {
	log.debug("session_tasks_created", { sessionId, count: tasks.length });
	return createTasksAtStorePath(requireSessionStorePath(sessionId, targetCwd), tasks);
}

/** Get a task from a specific session's store. */
export function getTaskForSession(sessionId: string, taskId: string, targetCwd?: string): any {
	log.debug("session_task_read", { sessionId, taskId });
	return getTaskAtStorePath(requireSessionStorePath(sessionId, targetCwd), taskId);
}

/** List tasks from a specific session's store. */
export function listTasksForSession(sessionId: string, targetCwd?: string): any[] {
	log.debug("session_tasks_listed", { sessionId });
	return listTasksAtStorePath(requireSessionStorePath(sessionId, targetCwd));
}

/** Update a task on a specific session's store. */
export function updateTaskForSession(sessionId: string, taskId: string, fields: any, targetCwd?: string): any {
	log.debug("session_task_updated", { sessionId, taskId, fieldNames: Object.keys(fields) });
	return updateTaskAtStorePath(requireSessionStorePath(sessionId, targetCwd), taskId, fields, sessionId);
}

/** Update multiple tasks on a specific session's store. Used by coms for bulk updates. */
export function updateTasksForSession(sessionId: string, updates: Array<{ id: string; fields: Record<string, any> }>, targetCwd?: string): any[] {
	log.debug("session_tasks_updated", { sessionId, count: updates.length });
	const storePath = requireSessionStorePath(sessionId, targetCwd);
	return withStoreAtPath(storePath, (store) => {
		const assignees = new Map<string, unknown>();
		for (const { id, fields } of updates) {
			const assignee = assignees.has(id) ? assignees.get(id) : store.get(id)?.assignee;
			guardPeerTaskTransition(assignee, sessionId, id, fields);
			assignees.set(id, fields.assignee !== undefined ? (fields.assignee === "user" ? "user" : "llm") : assignee);
		}
		return store.updateTasks(updates);
	});
}

/** Delete a task from a specific session's store. */
export function deleteTaskForSession(sessionId: string, taskId: string, targetCwd?: string): boolean {
	log.debug("session_task_deleted", { sessionId, taskId });
	return deleteTaskAtStorePath(requireSessionStorePath(sessionId, targetCwd), taskId);
}

function makeTaskRpcError(code: string, message: string): Error & { code: string } {
	const err = new Error(message) as Error & { code: string };
	err.code = code;
	return err;
}

function isComsTaskOwner(createdBy: any, callerSession: unknown): boolean {
	if (typeof callerSession !== "string" || callerSession.length === 0) return false;
	if (createdBy?.type !== "coms") return false;
	if (typeof createdBy.hubSession === "string" && createdBy.hubSession.length > 0) {
		return createdBy.hubSession === callerSession;
	}
	return createdBy.session === callerSession;
}

/**
 * Emit a `task.changed` (`action: "snapshot"`) event whenever a peer `WsHubClient`
 * connects or reconnects (`welcome`), and immediately if already connected.
 */
export function attachTaskSnapshotSync(
	wsClient: WsHubClient,
	getTasks: () => unknown[],
	sessionId?: string,
): () => void {
	const emitSnapshot = (resolvedSid?: string): void => {
		if (!wsClient.isConnected()) return;
		const sid = resolvedSid || wsClient.getSessionId() || sessionId;
		wsClient.emitEvent(
			"task",
			"task.changed",
			{
				...(sid ? { sessionId: sid } : {}),
				action: "snapshot",
				tasks: getTasks().filter((t: any) => t?.status !== "deleted"),
			},
			sid,
		);
	};
	const offWelcome = wsClient.onWelcome((w) => {
		emitSnapshot(w.sessionId ?? sessionId);
	});
	if (wsClient.isConnected()) {
		emitSnapshot(sessionId);
	}
	return offWelcome;
}

const VALID_TASK_SORT_ORDERS = new Set(["id", "status", "recent", "oldest"]);

/**
 * Create `task.{create,list,get,update,delete}` RPC handlers backed by a live `TaskStore`.
 * Registered on the session's `pi-ws-server` peer connection via `session-bridge.ts`.
 */
export function createSessionTaskRpcHandlers(opts: {
	getStore: () => TaskStore | null;
	getScopeId: () => string;
	isTasksDisabled?: () => boolean;
	onStatusChange?: (taskId: string, active: boolean) => void;
	runMutation?: <T>(fn: () => T) => T;
}): Record<"create" | "list" | "get" | "update" | "delete", WsHubRpcHandler> {
	const runMutation = opts.runMutation ?? (<T>(fn: () => T) => fn());
	const requireStore = (): TaskStore => {
		if (opts.isTasksDisabled?.()) {
			throw makeTaskRpcError("tasks_disabled", "Tasks are disabled on this session (PI_TASKS=off)");
		}
		const s = opts.getStore();
		if (!s) {
			throw makeTaskRpcError("store_unavailable", "Task store is unavailable on this session");
		}
		return s;
	};

	return {
		list: (params) => {
			const s = requireStore();
			const rawSort = typeof params?.sortOrder === "string" ? params.sortOrder : "id";
			const sortOrder = VALID_TASK_SORT_ORDERS.has(rawSort)
				? (rawSort as "id" | "status" | "recent" | "oldest")
				: "id";
			return { tasks: s.list(sortOrder) };
		},

		get: (params) => {
			const s = requireStore();
			const taskId = typeof params?.taskId === "string" ? params.taskId.trim() : "";
			if (!taskId) throw makeTaskRpcError("invalid_params", "task.get requires a non-empty taskId");
			const task = s.get(taskId) ?? null;
			if (!task) return { task: null };
			const openBlockedBy =
				Array.isArray(task.blockedBy) && task.blockedBy.length > 0
					? task.blockedBy.filter((bid) => {
							const blocker = s.get(bid);
							return !blocker || blocker.status !== "completed";
						})
					: [];
			return { task, openBlockedBy };
		},

		create: (params) => {
			const s = requireStore();
			const defaultCreatedBy = { type: "local" as const, origin: "system", session: "", project: "" };
			const hubCallerSession =
				typeof params?.callerSession === "string" &&
				params.callerSession.length > 0 &&
				params.callerSession !== "client"
					? params.callerSession
					: undefined;
			const resolveCreatedBy = (raw: unknown): Task["createdBy"] => {
				if (raw && typeof raw === "object" && !Array.isArray(raw)) {
					const r = raw as Record<string, unknown>;
					return {
						type: r.type === "coms" ? "coms" : "local",
						origin: typeof r.origin === "string" ? r.origin : defaultCreatedBy.origin,
						session: typeof r.session === "string" ? r.session : "",
						project: typeof r.project === "string" ? r.project : "",
						...(hubCallerSession ? { hubSession: hubCallerSession } : {}),
					};
				}
				if (hubCallerSession && hubCallerSession !== opts.getScopeId()) {
					return {
						type: "coms",
						origin: hubCallerSession,
						session: hubCallerSession,
						project: "",
						hubSession: hubCallerSession,
					};
				}
				return defaultCreatedBy;
			};
			const rawTasks = Array.isArray(params?.tasks) ? params.tasks : null;
			if (rawTasks && rawTasks.length > 0) {
				const defs = rawTasks.map((t: any) => {
					const subject = typeof t?.subject === "string" ? t.subject.trim() : "";
					if (!subject) throw makeTaskRpcError("invalid_params", "Each task requires a non-empty subject");
					return {
						subject,
						description: typeof t?.description === "string" ? t.description : "",
						createdBy: resolveCreatedBy(t?.createdBy),
						...(Array.isArray(t?.blockedBy) ? { blockedBy: t.blockedBy.map(String) } : {}),
						...(typeof t?.activeForm === "string" ? { activeForm: t.activeForm } : {}),
						...(t?.metadata && typeof t.metadata === "object" && !Array.isArray(t.metadata) ? { metadata: t.metadata } : {}),
						...(t?.assignee === "user" || t?.assignee === "llm" ? { assignee: t.assignee } : {}),
					};
				});
				const created = runMutation(() => s.createTasks(defs));
				return { created, task: created[0] ?? null, tasks: s.list() };
			}
			const subject = typeof params?.subject === "string" ? params.subject.trim() : "";
			if (!subject) throw makeTaskRpcError("invalid_params", "task.create requires subject or non-empty tasks[]");
			const createdBy = resolveCreatedBy(params?.createdBy);
			const created = runMutation(() =>
				s.createTasks([
					{
						subject,
						description: typeof params?.description === "string" ? params.description : "",
						createdBy,
						...(Array.isArray(params?.blockedBy) ? { blockedBy: params.blockedBy.map(String) } : {}),
						...(typeof params?.activeForm === "string" ? { activeForm: params.activeForm } : {}),
						...(params?.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
							? { metadata: params.metadata as Record<string, any> }
							: {}),
						...(params?.assignee === "user" || params?.assignee === "llm" ? { assignee: params.assignee } : {}),
					},
				]),
			);
			return { created, task: created[0] ?? null, tasks: s.list() };
		},

		update: (params) => {
			const s = requireStore();
			const taskId = typeof params?.taskId === "string" ? params.taskId.trim() : "";
			if (!taskId) throw makeTaskRpcError("invalid_params", "task.update requires a non-empty taskId");
			const fields =
				params?.fields && typeof params.fields === "object" && !Array.isArray(params.fields)
					? (params.fields as Record<string, any>)
					: null;
			if (!fields) throw makeTaskRpcError("invalid_params", "task.update requires a fields object");

			const existing = s.get(taskId);
			if (!existing) throw makeTaskRpcError("not_found", `Task #${taskId} not found`);
			if (params?.enforceOwnership === true && !isComsTaskOwner(existing.createdBy, params?.callerSession)) {
				throw makeTaskRpcError("ownership_denied", "Ownership denied — can only update tasks you created");
			}
			if (params?.blockInProgress === true && existing.status === "in_progress") {
				return { blocked: true, reason: "in_progress", task: existing };
			}
			guardPeerTaskTransition(existing.assignee, opts.getScopeId(), taskId, fields);
			const result = runMutation(() => s.update(taskId, fields));
			if (result.changedFields.includes("status")) {
				opts.onStatusChange?.(taskId, fields.status === "in_progress");
			}
			return {
				task: result.task ?? null,
				changedFields: result.changedFields,
				warnings: result.warnings,
				tasks: s.list(),
			};
		},

		delete: (params) => {
			const s = requireStore();
			if (Array.isArray(params?.taskIds) && params.taskIds.length > 0) {
				const ids = params.taskIds.map((id) => String(id).trim()).filter(Boolean);
				if (ids.length === 0) throw makeTaskRpcError("invalid_params", "task.delete requires non-empty taskIds");
				if (params?.enforceOwnership === true) {
					for (const id of ids) {
						const existing = s.get(id);
						if (existing && !isComsTaskOwner(existing.createdBy, params?.callerSession)) {
							throw makeTaskRpcError("ownership_denied", `Ownership denied — can only delete tasks you created (#${id})`);
						}
					}
				}
				const deletedCount = runMutation(() => s.deleteTasks(ids));
				for (const id of ids) opts.onStatusChange?.(id, false);
				return { deletedCount, taskIds: ids, tasks: s.list() };
			}
			const taskId = typeof params?.taskId === "string" ? params.taskId.trim() : "";
			if (!taskId) throw makeTaskRpcError("invalid_params", "task.delete requires taskId or taskIds[]");
			const existing = s.get(taskId);
			if (!existing) throw makeTaskRpcError("not_found", `Task #${taskId} not found`);
			if (params?.enforceOwnership === true && !isComsTaskOwner(existing.createdBy, params?.callerSession)) {
				throw makeTaskRpcError("ownership_denied", "Ownership denied — can only delete tasks you created");
			}
			if (params?.blockInProgress === true && existing.status === "in_progress") {
				return { blocked: true, reason: "in_progress", task: existing };
			}
			const deleted = runMutation(() => s.delete(taskId));
			if (deleted) opts.onStatusChange?.(taskId, false);
			return { deleted, taskId, tasks: s.list() };
		},
	};
}

function normalizeTaskRefId(raw: unknown): string | null {
	const id = typeof raw === "string"
		? raw.trim()
		: typeof raw === "number" && Number.isFinite(raw)
			? String(raw)
			: "";
	return id && id !== "-1" ? id : null;
}

function extractToolTaskRefs(args: any): string[] {
	if (!args || typeof args !== "object") return [];
	const out: string[] = [];
	const push = (raw: unknown) => {
		const id = normalizeTaskRefId(raw);
		if (id && !out.includes(id)) out.push(id);
	};
	// Only camelCase taskId/taskIds belong to local tools; snake_case task_id targets remote peers (coms_task_*).
	push(args.taskId);
	if (Array.isArray(args.updates)) {
		for (const item of args.updates) push(item?.taskId);
	}
	if (Array.isArray(args.taskIds)) {
		for (const id of args.taskIds) push(id);
	}
	if (Array.isArray(args.tasks)) {
		for (const item of args.tasks) push(item?.taskId);
	}
	if (Array.isArray(args.chain)) {
		for (const step of args.chain) push(step?.taskId);
	}
	return out;
}

export default function (pi: ExtensionAPI) {
	assertMinPiVersionOnLoad("pitasks");
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	if (shouldSkipOneshotRegister(log)) return;
	let shuttingDown = false;
	const turnTaskRefs = new Set<string>();
	const taskScope: "session" | "project" = process.env.PI_TASK_SCOPE === "project" ? "project" : "session";
	const piTasks = process.env.PI_TASKS;

	const resumedActiveTaskIds = currentWidget?.getActiveTaskIds() ?? [];
	currentStore?.setOnChange(() => {});
	currentStore?.close();
	currentWidget?.dispose();
	let store = new TaskStore(resolveStorePath(undefined, { cwd: process.cwd(), piTasks, taskScope }));
	taskStore = store;
	currentStore = store;
	let currentCtx: any = null;
	let bridgeSessionKey = DEFAULT_BRIDGE_SESSION_KEY;
	const resolveWorkloadSessionKey = (): string => {
		const resolvedKey = currentCtx ? resolveBridgeSessionKey(currentCtx) : bridgeSessionKey;
		return resolvedKey === DEFAULT_BRIDGE_SESSION_KEY && bridgeSessionKey !== DEFAULT_BRIDGE_SESSION_KEY
			? bridgeSessionKey
			: resolvedKey;
	};
	const getBoundAgents = () => publishedWorkloadSources(resolveWorkloadSessionKey())?.agents() ?? [];
	const widget = new TaskWidget(store, {}, getBoundAgents);
	widget.setMode(getWidgetMode("tasks", process.cwd()));
	const onTasksWidgetShortcut = (ctx: any) => {
		if (shuttingDown || !isLiveExtensionCtx(ctx)) return;
		currentCtx = ctx;
		currentUiCtx = ctx.ui;
		widget.setUICtx(ctx.ui);
		const next = cycleWidgetMode("tasks", ctx.cwd || process.cwd());
		widget.setMode(next);
		log.info("tasks_widget_shortcut_cycled", { mode: next });
	};
	const tasksShortcut = registerWidgetShortcut(
		pi,
		"widget_tasks_shortcut",
		process.cwd(),
		"Collapse/expand tasks widget",
		onTasksWidgetShortcut,
	);
	widget.setShortcutHint(tasksShortcut);
	let unsubToggleAll: (() => void) | undefined;
	function subscribeToggleAll(): void {
		try { unsubToggleAll?.(); } catch {}
		try { (globalThis as any).__pitasks_toggle_all_unsubscribe?.(); } catch {}
		unsubToggleAll = undefined;
		try {
			unsubToggleAll = pi.events.on(TOGGLE_ALL_WIDGETS_EVENT, (data: unknown) => {
				if (shuttingDown) return;
				const payload = data as Partial<ToggleAllWidgetsEvent> | undefined;
				const cwd = payload?.cwd || (currentCtx && isLiveExtensionCtx(currentCtx) ? currentCtx.cwd : undefined) || process.cwd();
				const next = payload?.modes?.tasks ?? getWidgetMode("tasks", cwd);
				if (currentCtx && isLiveExtensionCtx(currentCtx)) {
					currentUiCtx = currentCtx.ui;
					widget.setUICtx(currentCtx.ui);
				}
				widget.setMode(next);
				log.debug("tasks_widget_toggle_all_applied", { mode: next });
			});
			(globalThis as any).__pitasks_toggle_all_unsubscribe = unsubToggleAll;
		} catch (e: any) {
			log.warn("tasks_widget_toggle_all_subscribe_failed", { error: e?.message });
		}
	}
	subscribeToggleAll();
	let unsubAsyncStatus: (() => void) | undefined;
	function subscribeAsyncStatus(): void {
		const unsubMap = getAsyncStatusUnsubMap();
		try { unsubAsyncStatus?.(); } catch {}
		const bus = pi.events as object | undefined;
		if (bus) {
			try { unsubMap.get(bus)?.(); } catch {}
			unsubMap.delete(bus);
		}
		unsubAsyncStatus = undefined;
		try {
			const unsub = pi.events.on("pidash:async-status", () => {
				if (shuttingDown) return;
				if (currentCtx && isLiveExtensionCtx(currentCtx)) {
					currentUiCtx = currentCtx.ui;
					widget.setUICtx(currentCtx.ui);
				}
				widget.update();
				log.debug("tasks_widget_async_status_refreshed");
			});
			unsubAsyncStatus = unsub;
			if (bus && typeof unsub === "function") unsubMap.set(bus, unsub);
		} catch (e: any) {
			log.warn("tasks_widget_async_status_subscribe_failed", { error: e?.message });
		}
	}
	subscribeAsyncStatus();
	let agentBusy = false;       // true while the agent is actively running a turn
	let idleSince: number | null = Date.now();
	let headlessNudgeCount = 0;
	let lastHeadlessNudgeAt = 0;
	let pendingReminderTurn = false;
	let currentRunIsReminder = false;
	let inAgentRun = false;
	let startedViaBeforeAgentStart = false;
	let lastOpenTasksFingerprint = openTasksFingerprint(store.list());

	function resetHeadlessBackoff(reason: string, resetIdle: boolean): void {
		const hadNudges = headlessNudgeCount > 0 || lastHeadlessNudgeAt > 0;
		headlessNudgeCount = 0;
		lastHeadlessNudgeAt = 0;
		if (resetIdle && !agentBusy && !inAgentRun) {
			idleSince = Date.now();
		}
		if (hadNudges) {
			log.debug("headless_idle_backoff_reset", { reason, idleSince });
		}
	}

	let suppressWsHubBroadcastDepth = 0;

	const onStoreChange = () => {
		widget.update();
		broadcastTasks();
		if (suppressWsHubBroadcastDepth === 0) {
			const wsClient = publishedWsHubClient(bridgeSessionKey);
			if (wsClient?.isConnected()) {
				const sid =
					wsClient.getSessionId() ??
					(bridgeSessionKey !== DEFAULT_BRIDGE_SESSION_KEY ? bridgeSessionKey : undefined);
				wsClient.emitEvent(
					"task",
					"task.changed",
					{
						...(sid ? { sessionId: sid } : {}),
						action: "sync",
						tasks: store.list().filter((t: any) => t.status !== "deleted"),
					},
					sid,
				);
			}
		}
		const nextFp = openTasksFingerprint(store.list());
		if (nextFp !== lastOpenTasksFingerprint) {
			lastOpenTasksFingerprint = nextFp;
			resetHeadlessBackoff("task_state_change", true);
		}
	};
	store.setOnChange(onStoreChange);
	for (const taskId of resumedActiveTaskIds) widget.setActiveTask(taskId);
	currentWidget = widget;
	// Registration and session transitions publish closure-local bindings keyed by sessionId so
	// concurrent sessions in pi-sidecar never clobber each other's store or telemetry callback.
	let unregisterTaskStore: (() => void) | null = null;
	let unregisterTaskTelemetry: (() => void) | null = null;
	let unregisterWsHubTaskRpcs: Array<() => void> = [];
	const getLiveStore = () => (shuttingDown ? null : store);
	const taskRpcHandlers = createSessionTaskRpcHandlers({
		getStore: getLiveStore,
		getScopeId: () => bridgeSessionKey,
		isTasksDisabled: () => piTasks === "off",
		onStatusChange: (taskId, active) => {
			if (!shuttingDown) widget.setActiveTask(taskId, active);
		},
		runMutation: (fn) => {
			suppressWsHubBroadcastDepth++;
			try {
				return fn();
			} finally {
				suppressWsHubBroadcastDepth--;
			}
		},
	});
	const clearWsHubTaskRpcs = (): void => {
		for (const unsub of unregisterWsHubTaskRpcs.splice(0)) {
			try { unsub(); } catch {}
		}
	};
	const onTelemetryActive: TaskTelemetryActiveCallback = (taskId, active = true) => {
		log.debug("task_telemetry_active_bridged", { taskId, active, hasWidget: Boolean(!shuttingDown && widget) });
		if (!shuttingDown) widget.setActiveTask(taskId, active);
	};
	let unsubWsClientReady: (() => void) | undefined;
	let unsubWsWelcome: (() => void) | undefined;
	let boundSnapshotClient: WsHubClient | null = null;
	const bindWsHubSnapshot = (wsClient: WsHubClient | null | undefined, sessionId?: string): void => {
		if (shuttingDown || !wsClient) return;
		if (boundSnapshotClient === wsClient) return;
		try { unsubWsWelcome?.(); } catch {}
		unsubWsWelcome = undefined;
		boundSnapshotClient = wsClient;
		const fallbackSid = sessionId || (bridgeSessionKey !== DEFAULT_BRIDGE_SESSION_KEY ? bridgeSessionKey : undefined);
		unsubWsWelcome = attachTaskSnapshotSync(
			wsClient,
			() => (shuttingDown ? [] : store.list()),
			fallbackSid,
		);
	};
	const subscribeWsClientReady = (): void => {
		try { unsubWsClientReady?.(); } catch {}
		unsubWsClientReady = undefined;
		try {
			unsubWsClientReady = pi.events.on("ws-hub:client-ready", (data: unknown) => {
				if (shuttingDown) return;
				const payload = data as { client?: WsHubClient; sessionId?: string } | undefined;
				if (payload?.client) bindWsHubSnapshot(payload.client, payload.sessionId);
			});
		} catch (e: any) {
			log.warn("ws_hub_client_ready_subscribe_failed", { error: e?.message });
		}
	};
	subscribeWsClientReady();
	const syncTaskBridge = (ctx?: any, preserveNamedOnMissingId = false): void => {
		const resolvedKey = ctx ? resolveBridgeSessionKey(ctx) : bridgeSessionKey;
		const nextKey =
			preserveNamedOnMissingId &&
			resolvedKey === DEFAULT_BRIDGE_SESSION_KEY &&
			bridgeSessionKey !== DEFAULT_BRIDGE_SESSION_KEY
				? bridgeSessionKey
				: resolvedKey;
		if (unregisterTaskStore && unregisterTaskTelemetry && unregisterWsHubTaskRpcs.length > 0 && nextKey === bridgeSessionKey) {
			const existingWsClient = publishedWsHubClient(bridgeSessionKey);
			if (existingWsClient) bindWsHubSnapshot(existingWsClient);
			return;
		}
		unregisterTaskStore?.();
		unregisterTaskTelemetry?.();
		clearWsHubTaskRpcs();
		bridgeSessionKey = nextKey;
		unregisterTaskStore = publishTaskStore(getLiveStore, bridgeSessionKey);
		unregisterTaskTelemetry = publishTaskTelemetryActive(onTelemetryActive, bridgeSessionKey);
		for (const [method, handler] of Object.entries(taskRpcHandlers)) {
			unregisterWsHubTaskRpcs.push(registerWsHubRpcHandler("task", method, handler, bridgeSessionKey));
		}
		const existingWsClient = publishedWsHubClient(bridgeSessionKey);
		if (existingWsClient) bindWsHubSnapshot(existingWsClient);
	};
	syncTaskBridge();
	const instanceId = Math.random().toString(36).slice(2, 8);
	(globalThis as any).__pitasks_active_instance = instanceId;

	let storeUpgraded = false;
	let persistedTasksShown = false;

	function upgradeStoreIfNeeded(ctx: any): void {
		if (storeUpgraded) return;
		const baseCwd = ctx?.cwd || process.cwd();
		const sessionId = ctx?.sessionManager?.getSessionId?.();
		const path = resolveStorePath(sessionId, { cwd: baseCwd, piTasks, taskScope });
		if (!piTasks && taskScope === "session" && !path) {
			log.debug("store_upgrade_deferred", { reason: "missing_session_id", cwd: baseCwd });
			return;
		}
		if (path !== store.filePath) {
			store.setOnChange(() => {});
			store.close();
			store = new TaskStore(path);
			taskStore = store;
			currentStore = store;
			widget.setStore(store);
			lastOpenTasksFingerprint = openTasksFingerprint(store.list());
			store.setOnChange(onStoreChange);
			log.debug("store upgraded", path);
		}
		storeUpgraded = true;
	}

	function showPersistedTasks(isResume = false): void {
		if (persistedTasksShown) return;
		persistedTasksShown = true;
		const tasks = store.list();
		if (tasks.length > 0) {
			if (!isResume && tasks.every(t => t.status === "completed")) {
				store.clearCompleted();
				if (taskScope === "session") store.deleteFileIfEmpty();
			} else {
				widget.update();
			}
		}
	}

	// Register tools
	registerTaskTools(pi, () => store, widget);

	// ── #968 part A: pidash browser bridge ─────────────────────────────
	// Operations go through THIS live store (single writer); results broadcast
	// to every browser watching the session via pidash event forwarding.
	function broadcastTasks(): void {
		try {
			pi.events.emit("pidash:tasks-list", { tasks: store.list().filter((t: any) => t.status !== "deleted") });
		} catch (e: any) { log.warn("pidash_task_broadcast_failed", { error: e?.message }); }
	}
	function manualTaskOperations(ui: any) {
		return tasksOverlayDeps(store, (taskId) => {
			widget.setActiveTask(taskId, false);
			widget.update();
		}, (task) => {
			try {
				sendTrackedDelivery(pi, taskCompletionNotice(task), { triggerTurn: true, deliverAs: "followUp" });
				log.info("task_completed_notice_sent", { taskId: task.id });
				return true;
			} catch (error) {
				// Submission may have succeeded before throwing; never retry or log its content.
				log.error("task_completed_notice_failed", { taskId: task.id, errorType: error instanceof Error ? error.name : typeof error });
				ui?.notify(`Task #${task.id} completed, but its notice could not be submitted. Read it with TaskGet.`, "warning");
				return false;
			}
		}, (tasks, note) => {
			if (tasks.length === 0) return true;
			try {
				sendTrackedDelivery(pi, bulkTaskCompletionNotice(tasks, note), { triggerTurn: true, deliverAs: "followUp" });
				log.info("task_completed_bulk_notice_sent", { taskIds: tasks.map((t) => t.id) });
				return true;
			} catch (error) {
				// Submission may have succeeded before throwing; never retry or log task note content.
				log.error("task_completed_bulk_notice_failed", {
					taskIds: tasks.map((t) => t.id),
					errorType: error instanceof Error ? error.name : typeof error,
				});
				return false;
			}
		}, (taskId) => {
			widget.setActiveTask(taskId, true);
			widget.update();
		});
	}
	function handleTaskOp(data: any): void {
		const op = data?.op;
		let opResultEmitted = false;
		const emitOpResult = (opName: "create" | "complete" | "delete", ok: boolean, error?: string, taskIdOverride?: string) => {
			if (opResultEmitted) return;
			opResultEmitted = true;
			const resolvedTaskId = taskIdOverride ?? data?.taskId;
			try {
				pi.events.emit("pidash:task-op-result", {
					requestId: typeof data?.requestId === "string" ? data.requestId : undefined,
					op: opName,
					taskId: resolvedTaskId,
					ok,
					...(ok ? {} : { error: error || `Task operation "${opName}" failed.` }),
				});
			} catch (e: any) {
				log.warn("pidash_task_op_result_emit_failed", { op: opName, taskId: resolvedTaskId, error: e?.message });
			}
		};
		try {
			switch (op) {
				case "create": {
					const subject = typeof data.subject === "string" ? data.subject.trim() : "";
					if (!subject) {
						emitOpResult("create", false, "Task subject is required.");
						return;
					}
					const assignee = data.assignee === "user" ? "user" : "llm";
					const created = store.create(
						subject,
						typeof data.description === "string" ? data.description : "",
						{ type: "local", origin: "user", session: "", project: process.cwd() },
						undefined,
						undefined,
						assignee,
					);
					log.info("pidash_task_created", { subject, assignee, taskId: created?.id });
					emitOpResult("create", true, undefined, created?.id);
					break;
				}
				case "start":
					if (data.taskId) { store.update(data.taskId, { status: "in_progress" }); widget.setActiveTask(data.taskId, true); }
					break;
				case "complete": {
					if (!data.taskId) {
						emitOpResult("complete", false, "Task ID is required.");
						break;
					}
					const rawNote = typeof data.completionNote === "string"
						? data.completionNote.trim().slice(0, COMPLETION_NOTE_MAX)
						: "";
					const ok = manualTaskOperations(currentUiCtx).completeTask(data.taskId, {
						by: "user",
						...(rawNote ? { note: rawNote } : {}),
					});
					if (ok) widget.setActiveTask(data.taskId, false);
					log.debug("pidash_task_complete", { taskId: data.taskId, ok, hasNote: rawNote.length > 0 });
					emitOpResult("complete", ok, ok ? undefined : "Task could not be completed (already completed or missing).");
					break;
				}
				case "delete": {
					if (!data.taskId) {
						emitOpResult("delete", false, "Task ID is required.");
						break;
					}
					const expectedStatus = typeof data.expectedStatus === "string" && data.expectedStatus.trim()
						? data.expectedStatus.trim()
						: null;
					const existing = store.get(data.taskId);
					if (!existing) {
						emitOpResult("delete", false, `Task #${data.taskId} was not found.`);
						break;
					}
					if (expectedStatus && existing.status !== expectedStatus) {
						emitOpResult(
							"delete",
							false,
							`Only ${expectedStatus} tasks can be deleted (task #${data.taskId} is ${existing.status}).`,
						);
						break;
					}
					const updated = store.update(data.taskId, { status: "deleted" });
					const deletedOk = Boolean(updated?.changedFields?.includes("deleted"));
					if (deletedOk) widget.setActiveTask(data.taskId, false);
					emitOpResult("delete", deletedOk, deletedOk ? undefined : `Task #${data.taskId} could not be deleted.`);
					break;
				}
				case "clear-completed":
					store.clearCompleted();
					if (taskScope === "session") store.deleteFileIfEmpty();
					break;
				case "clear-all":
					store.clearAll();
					if (taskScope === "session") store.deleteFileIfEmpty();
					break;
				default:
					log.debug("pidash_task_op_unknown", op);
					return;
			}
			widget.update();
			broadcastTasks();
			log.info("pidash_task_op", { op, taskId: data.taskId });
		} catch (e: any) {
			log.warn("pidash_task_op_failed", { op, error: e?.message });
			if (op === "create" || op === "complete" || op === "delete") {
				emitOpResult(op, false, e?.message || `Task ${op} failed.`);
			}
		}
	}
	pi.events.on("pidash:tasks-list-request", () => broadcastTasks());
	pi.events.on("pidash:task-op", (data: unknown) => handleTaskOp(data as any));

	// Time-based GC: auto-clear completed tasks after configured minutes
	let gcTimer: ReturnType<typeof setInterval> | null = null;
	const startGcTimer = () => {
		if (gcTimer) clearInterval(gcTimer);
		gcTimer = setInterval(() => {
			try {
				const gcCwd = currentCtx?.cwd || process.cwd();
				if (!getSetting(gcCwd, "task_auto_clear_enabled")) return;
				const minutes = getSetting(gcCwd, "task_auto_clear_minutes");
				const threshold = minutes * 60000;
				const now = Date.now();
				const tasks = store.list();
				const expiredIds: string[] = [];
				for (const task of tasks) {
					if (task.status === "completed" && task.statusHistory?.completed_at) {
						if (now - new Date(task.statusHistory.completed_at).getTime() > threshold) {
							expiredIds.push(task.id);
						}
					}
				}
				if (expiredIds.length > 0 && store.deleteTasks(expiredIds) > 0) {
					log.debug("task_gc_cleared", { count: expiredIds.length });
					widget.update();
				}
			} catch {}
		}, 60000);
		if (gcTimer.unref) gcTimer.unref();
	};
	startGcTimer();

	// Time-based reminder: periodic nudge when tasks exist but none in_progress
	let reminderTimer: ReturnType<typeof setInterval> | null = null;
	let lastReminderAt = 0;
	let lastStaleReminderAt = 0;

	const startReminderTimer = () => {
		if (reminderTimer) clearInterval(reminderTimer);
		reminderTimer = setInterval(() => {
			const cwd = currentCtx?.cwd || process.cwd();
			const supervisedPeer = process.env.PI_COMS_SUPERVISED_PEER === "1";

			// Headless supervised COMS peer: fast, bounded idle auto-nudge (#1434)
			if (supervisedPeer) {
				let headlessHandled = false;
				try {
					const enabled =
						Boolean(getSetting(cwd, "task_reminder_enabled")) ||
						Boolean(getSetting(cwd, "task_stale_in_progress_enabled"));
					const baseMinutes = getSetting(cwd, "task_headless_idle_reminder_minutes");
					const baseDelayMs = baseMinutes * 60000;
					const now = Date.now();
					const workloadKey = resolveWorkloadSessionKey();
					const workload = publishedWorkloadSources(workloadKey);
					const currentSessionId = workloadKey === DEFAULT_BRIDGE_SESSION_KEY ? null : workloadKey;
					const activeAsyncCount = workload
						? countActiveAsyncAgents(workload.agents(), currentSessionId)
						: null;
					const decision = decideHeadlessIdleReminder({
						supervisedPeer,
						enabled,
						agentBusy: agentBusy || inAgentRun,
						activeAsyncCount,
						idleSince,
						lastNudgeAt: lastHeadlessNudgeAt,
						nudgeCount: headlessNudgeCount,
						now,
						baseDelayMs,
						tasks: store.list(),
					});
					headlessHandled = true;
					if (decision.fire) {
						const prevNudgeCount = headlessNudgeCount;
						const prevLastNudgeAt = lastHeadlessNudgeAt;
						pendingReminderTurn = true;
						headlessNudgeCount = decision.nextNudgeCount;
						lastHeadlessNudgeAt = now;
						try {
							pi.sendMessage({
								customType: "task-focus-reminder",
								content: headlessIdleReminderContent(
									decision.tasks,
									decision.idleMs / 60000,
									decision.nextNudgeCount,
									HEADLESS_IDLE_MAX_NUDGES,
								),
								display: true,
							}, { triggerTurn: true, deliverAs: "followUp" });
							log.info("headless_idle_reminder_fired", {
								openCount: decision.tasks.length,
								nudgeCount: decision.nextNudgeCount,
								maxNudges: HEADLESS_IDLE_MAX_NUDGES,
								effectiveDelayMs: decision.effectiveDelayMs,
								idleMs: decision.idleMs,
								taskIds: decision.tasks.map((t: any) => t.id),
							});
						} catch (err: any) {
							pendingReminderTurn = false;
							headlessNudgeCount = prevNudgeCount;
							lastHeadlessNudgeAt = prevLastNudgeAt;
							log.warn("headless_idle_reminder_send_failed", { error: err?.message ?? String(err) });
						}
					}
				} catch (err: any) {
					log.warn("headless_idle_reminder_error", { error: err?.message ?? String(err) });
				}
				// Supervised peers intentionally replace the unbounded 10m/30m timers once
				// handled cleanly so backoff-capped peers stop burning tokens (#1434).
				// On unexpected error (headlessHandled === false), fall through to legacy reminders.
				if (headlessHandled) return;
			}

			const busyComsPeers = hasBusyComsPeers(resolveWorkloadSessionKey());

			// Pending-only reminder: nudge when tasks exist but none in_progress
			try {
				if (getSetting(cwd, "task_reminder_enabled")) {
					const minutes = getSetting(cwd, "task_reminder_interval_minutes");
					const threshold = minutes * 60000;
					const now = Date.now();
					// Interval gate first: never reload the task list while cooling down.
					if (now - lastReminderAt >= threshold) {
						// Same interval gates both the age of the oldest pending task and repeats.
						const { fire, activeCount } = decidePendingReminder({
							tasks: store.list(),
							agentBusy,
							busyComsPeers,
							lastReminderAt,
							now,
							threshold,
						});
						if (fire) {
							lastReminderAt = now;
							try {
								pi.sendMessage({
									customType: "task-focus-reminder",
									content: pendingReminderContent(activeCount),
									display: true,
								}, { triggerTurn: true });
								log.info("reminder_fired", "active", activeCount);
							} catch {}
						}
					}
				}
			} catch {}

			// Stale in_progress reminder
			try {
				if (!getSetting(cwd, "task_stale_in_progress_enabled")) return;
				const staleMinutes = getSetting(cwd, "task_stale_in_progress_minutes");
				const staleThreshold = staleMinutes * 60000;
				const now2 = Date.now();
				if (now2 - lastStaleReminderAt < staleThreshold) return;
				if (busyComsPeers) {
					log.debug("stale_reminder_skipped", "busy-coms-peers");
					return;
				}
				const allTasks = store.list();
				const activeAsyncIds = collectActiveAsyncTaskIds(
					publishedWorkloadSources(resolveWorkloadSessionKey())?.agents(),
				);
				const staleTasks = selectStaleTasks(allTasks, now2, staleThreshold, activeAsyncIds);
				if (staleTasks.length > 0) {
					if (!shouldFireReminder(agentBusy, staleTasks.length, busyComsPeers)) {
						log.debug("reminder_skipped", "busy");
					} else {
						lastStaleReminderAt = now2;
						try {
							pi.sendMessage({
								customType: "task-focus-reminder",
								content: staleReminderContent(staleTasks, staleMinutes),
								display: true,
							}, { triggerTurn: true });
							log.info("stale_reminder_fired", {
								stale: staleTasks.length,
								thresholdMinutes: staleMinutes,
								taskIds: staleTasks.map((t: any) => t.id),
							});
						} catch {}
					}
				}
			} catch {}
		}, 60000);
		if (reminderTimer.unref) reminderTimer.unref();
	};
	startReminderTimer();

	pi.on("session_shutdown", () => {
		shuttingDown = true;
		setWidgetShortcutActive("widget_tasks_shortcut", false, onTasksWidgetShortcut);
		idleSince = null;
		inAgentRun = false;
		startedViaBeforeAgentStart = false;
		currentRunIsReminder = false;
		pendingReminderTurn = false;
		unregisterTaskStore?.();
		unregisterTaskStore = null;
		unregisterTaskTelemetry?.();
		unregisterTaskTelemetry = null;
		clearWsHubTaskRpcs();
		try { unsubWsClientReady?.(); } catch {}
		unsubWsClientReady = undefined;
		try { unsubWsWelcome?.(); } catch {}
		unsubWsWelcome = undefined;
		boundSnapshotClient = null;
		turnTaskRefs.clear();
		if (gcTimer) { clearInterval(gcTimer); gcTimer = null; }
		if (reminderTimer) { clearInterval(reminderTimer); reminderTimer = null; }
		try { unsubToggleAll?.(); } catch {}
		unsubToggleAll = undefined;
		try { unsubAsyncStatus?.(); } catch {}
		const bus = pi.events as object | undefined;
		if (bus) {
			const unsubMap = getAsyncStatusUnsubMap();
			if (unsubMap.get(bus) === unsubAsyncStatus) unsubMap.delete(bus);
		}
		unsubAsyncStatus = undefined;
		currentCtx = null;
		widget.deactivate();
		store.setOnChange(() => {});
		store.close();
		if (currentWidget === widget) {
			currentWidget = null;
			currentStore = null;
		}
	});

	pi.on("turn_start", async (_event: any, ctx: any) => {
		if (shuttingDown) return;
		turnTaskRefs.clear();
		agentBusy = true;
		idleSince = null;
		if (!inAgentRun) {
			inAgentRun = true;
			startedViaBeforeAgentStart = false;
			currentRunIsReminder = pendingReminderTurn;
			pendingReminderTurn = false;
			if (!currentRunIsReminder) {
				resetHeadlessBackoff("turn_start", false);
			}
		}
		log.debug("agentBusy", "turn_start", { reminderTurn: currentRunIsReminder });
		currentCtx = ctx;
		syncTaskBridge(ctx, true);
		widget.setUICtx(ctx.ui);
		currentUiCtx = ctx.ui;
		upgradeStoreIfNeeded(ctx);
		widget.beginTurn();
	});

	pi.on("turn_end", async (event: any) => {
		const refsSnapshot = new Set(turnTaskRefs);
		turnTaskRefs.clear();
		if (shuttingDown) return;
		const wasReminder = currentRunIsReminder;
		agentBusy = false;
		if (!wasReminder) {
			resetHeadlessBackoff("turn_end", false);
		}
		if (!startedViaBeforeAgentStart) {
			inAgentRun = false;
			currentRunIsReminder = false;
			idleSince = Date.now();
		}
		log.debug("agentBusy", "turn_end", {
			turnRefCount: refsSnapshot.size,
			reminderTurn: wasReminder,
			inAgentRun,
			idleSince,
		});
		const msg = (event as any).message;
		if (msg?.role === "assistant" && msg.usage) {
			widget.addTokenUsage(msg.usage.input ?? 0, msg.usage.output ?? 0, refsSnapshot);
		} else {
			widget.beginTurn();
		}
	});

	// agent_settled is guaranteed to fire even if turn_end is skipped (abort/error).
	// Reset agentBusy defensively so reminders are never suppressed forever.
	pi.on("agent_settled", async () => {
		turnTaskRefs.clear();
		if (shuttingDown) return;
		const wasInRun = inAgentRun;
		const wasReminder = currentRunIsReminder;
		inAgentRun = false;
		startedViaBeforeAgentStart = false;
		currentRunIsReminder = false;
		agentBusy = false;
		if (wasInRun || idleSince === null) idleSince = Date.now();
		if (wasInRun && !wasReminder) {
			resetHeadlessBackoff("agent_settled", false);
		}
		widget.beginTurn();
		log.debug("agentBusy", "agent_settled reset", { reminderTurn: wasReminder, idleSince });
	});

	pi.on("session_start", async (event: any, ctx: any) => {
		shuttingDown = false;
		turnTaskRefs.clear();
		agentBusy = false;
		inAgentRun = false;
		startedViaBeforeAgentStart = false;
		currentRunIsReminder = false;
		pendingReminderTurn = false;
		idleSince = Date.now();
		headlessNudgeCount = 0;
		lastHeadlessNudgeAt = 0;
		log.debug("agentBusy", "session_start reset", { idleSince });
		currentCtx = ctx;
		syncTaskBridge(ctx);
		widget.reactivate(ctx.ui);
		store.reopen();
		lastOpenTasksFingerprint = openTasksFingerprint(store.list());
		store.setOnChange(onStoreChange);
		currentWidget = widget;
		currentStore = store;
		currentUiCtx = ctx.ui;
		const reason = (event as any).reason;
		log.debug("session_start", reason);
		const isSwitch = reason === "new" || reason === "resume" || reason === "fork";
		const forkSeed = reason === "fork" ? store.snapshot() : undefined;
		if (isSwitch) {
			storeUpgraded = false;
			persistedTasksShown = false;
			if (reason === "new") store.clearAll();
		}
		// Re-register command on reload to replace stale registration from old runtime
		if (reason === "reload") {
			log.debug("session_start reload — re-registering command");
			registerTasksCommand();
		}
		upgradeStoreIfNeeded(ctx);
		if (forkSeed?.tasks.length) store.seed(forkSeed);
		const sessionCwd = ctx?.cwd || process.cwd();
		// Re-subscribe after session_shutdown so /new, /resume, and /fork still receive toggle-all and async status updates.
		subscribeToggleAll();
		subscribeAsyncStatus();
		subscribeWsClientReady();
		setWidgetShortcutActive("widget_tasks_shortcut", true, onTasksWidgetShortcut);
		// Always advertise the shortcut binding accepted at registration (never an unbound edit).
		widget.setShortcutHint(getRegisteredWidgetShortcut("widget_tasks_shortcut"));
		widget.setMode(getWidgetMode("tasks", sessionCwd));
		widget.beginTurn();
		showPersistedTasks(reason === "reload" || reason === "resume" || reason === "fork");
	});

	pi.on("before_agent_start", async (event: any, ctx: any) => {
		if (shuttingDown) return;
		turnTaskRefs.clear();
		agentBusy = true;
		idleSince = null;
		inAgentRun = true;
		startedViaBeforeAgentStart = true;
		const isExplicitReminder =
			event?.messageType === "custom" &&
			event?.message?.customType === "task-focus-reminder";
		const isExplicitNonReminder =
			event?.messageType === "user" ||
			(event?.messageType === "custom" && event?.message?.customType !== "task-focus-reminder");
		if (isExplicitReminder) {
			currentRunIsReminder = true;
			pendingReminderTurn = false;
		} else if (isExplicitNonReminder) {
			currentRunIsReminder = false;
			pendingReminderTurn = false;
			resetHeadlessBackoff("before_agent_start", false);
		} else {
			currentRunIsReminder = pendingReminderTurn;
			pendingReminderTurn = false;
			if (!currentRunIsReminder) {
				resetHeadlessBackoff("before_agent_start", false);
			}
		}
		log.debug("agentBusy", "before_agent_start", { reminderTurn: currentRunIsReminder });
		currentCtx = ctx;
		syncTaskBridge(ctx, true);
		widget.setUICtx(ctx.ui);
		currentUiCtx = ctx.ui;
		upgradeStoreIfNeeded(ctx);
		widget.beginTurn();
		showPersistedTasks();
	});

	pi.on("tool_execution_start", async (event: any, ctx: any) => {
		if (shuttingDown) return;
		const refTaskIds = extractToolTaskRefs(event?.args);
		if (refTaskIds.length > 0) {
			for (const refTaskId of refTaskIds) turnTaskRefs.add(refTaskId);
			log.debug("task_telemetry_ref_collected", { toolName: event?.toolName, taskIds: refTaskIds });
		} else if (event?.args?.taskId !== undefined || event?.args?.task_id !== undefined) {
			log.debug("task_telemetry_ref_ignored", { toolName: event?.toolName, taskId: event?.args?.taskId ?? event?.args?.task_id });
		}
		currentCtx = ctx;
		widget.setUICtx(ctx.ui);
		currentUiCtx = ctx.ui;
		upgradeStoreIfNeeded(ctx);
		widget.update();
	});

	// /tasks command — zero-arg TUI overlay (extracted so it can be re-registered on reload)
	let tasksCmdHandler: any;
	function registerTasksCommand(): void {
		log.debug("registerTasksCommand called");
		pi.registerCommand("tasks", {
			description: "Open the tasks TUI overlay",
			handler: tasksCmdHandler = async (_args: string, ctx: any) => {
				log.debug("/tasks handler called", { hasUI: !!ctx?.hasUI, browser: isBrowserDispatch(ctx) });
				// The fullscreen overlay needs a real terminal. No UI, or a command dispatched
				// from the pidash browser (whose user cannot see the terminal), gets plain text.
				if (!hasInteractiveTui(ctx) || isBrowserDispatch(ctx)) {
					const allTasks = taskStore.list();
					const tasks = selectTaskRows(allTasks);
					log.debug("tasks_list_plain_text", { hasUI: !!ctx.hasUI, browser: isBrowserDispatch(ctx), count: tasks.length });
					ctx.ui?.notify(formatTasksPlainText(tasks, (id) => allTasks.find((t) => t.id === id)), "info");
					return;
				}
				await openTasksOverlay(ctx, manualTaskOperations(ctx.ui));
			},
		});
	}
	registerTasksCommand();
		// Expose handler to pidash for browser command dispatch
		try {
			try { (globalThis as any).__pitasks_pidash_unsubscribe?.(); } catch {}
			const registerWithPidash = () => pi.events.emit("pidash:register-command", { name: "tasks", handler: tasksCmdHandler });
			(globalThis as any).__pitasks_pidash_unsubscribe = pi.events.on("pidash:request-commands", registerWithPidash);
			registerWithPidash();
		} catch {}
	log.debug("extension factory complete");
}
