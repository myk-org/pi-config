/**
 * coms-registry.ts — Unified COMS peer inventory & coordination client (`pi-ws-server` only).
 *
 * `pi-ws-server` is the sole COMS presence, spawn-slot, waitlist, autostart, and supervision
 * state store (zero legacy JSON-registry, UDS, or `~/.pi/coms/peers/` disk IPC fallback).
 */

import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { getSetting } from "../orchestrator/project-settings.js";
import { createLogger } from "../shared/logger.js";
import type { LoginCopy, LoginRequest } from "../shared/login-copy.js";
import type { PeerPoolCapacityBreakdown } from "../shared/remote-machines.js";
import { resolveWsHubConnection } from "../shared/ws-hub-client.js";
import { WS_HUB_LOGINS_PATH } from "../shared/ws-hub-protocol.js";
import {
	WS_HUB_ENDPOINT_PREFIX,
	WsHubHttpAuthError,
	extractWsHubSessionId,
	isFreshHeartbeat,
	isWsHubEndpoint,
	type PendingPeerWaitMetadata,
	type RegistryRow,
	type SpawnSlotReservation,
	type SpawnSlotWaiter,
	type SupervisionRecord,
} from "./coms-registry-core.js";
import type { PeerWorkloadCounts } from "./coms-workload.js";

const log = createLogger("coms");

export { WS_HUB_ENDPOINT_PREFIX, extractWsHubSessionId, isWsHubEndpoint };

export interface RegistryEntry {
	/** Entry point that activated coms: `tool`, `slash`, `cli` (or legacy `user`/`agent`). */
	origin?: string | null;
	coms_session_id: string;
	name: string;
	purpose: string;
	provider?: string;
	model: string;
	color: string;
	pid: number;
	endpoint: string;
	cwd: string;
	started_at: string;
	explicit: boolean;
	version: number;
	context_used_pct?: number;
	queue_depth?: number;
	/** #924 §3: peer is processing a peer inbound (heartbeat-refreshed). */
	busy?: boolean;
	heartbeat_at?: string;
	pi_session_id?: string;
	/** #1080: exact TaskStore file path this peer reads, or null when peer task persistence is disabled/unavailable. */
	task_store_path?: string | null;
	machine?: string;
	remote?: boolean;
	/** #1083: active-only workload counted by the peer itself; absent on older entries. */
	workload?: PeerWorkloadCounts | null;
	/** #1512: rootless Podman container name when peer runs inside a sandbox container. */
	container?: string | null;
	/** #1512: real host PID (`State.Pid`) when known for a containerized peer. */
	host_pid?: number | null;
	/** #1488: per-launch supervisor instance UUID (`PI_COMS_INSTANCE_ID`) for safe ownership matching across PID/container reuse. */
	instance_id?: string | null;
}

/**
 * Validate a single-component project namespace string.
 * Rejects empty strings, `.`/`..`, path separators (`/` or `\`), and NUL bytes.
 */
export function isValidProjectNamespace(project: string): boolean {
	return Boolean(
		project &&
		project !== "." &&
		project !== ".." &&
		!project.includes("/") &&
		!project.includes("\\") &&
		!project.includes("\0"),
	);
}

/** Resolve the effective COMS root directory for `cwd` via project settings, `PI_COMS_DIR`, or `~/.pi/coms`. */
export function resolveComsDir(cwd = process.cwd()): string {
	const envComsDir = (process.env.PI_COMS_DIR || "").trim();
	// Inside a Podman peer container, container-injected `PI_COMS_DIR` is authoritative over
	// any mirrored host `coms_dir` setting (including `""` or `~/` paths).
	if (process.env.PI_COMS_CONTAINER_NAME && envComsDir) {
		return envComsDir;
	}
	try {
		const configured = getSetting(cwd, "coms_dir");
		if (typeof configured === "string" && configured.trim()) return configured.trim();
	} catch {
		/* fall back to env/default */
	}
	if (envComsDir) return envComsDir;
	return path.join(os.homedir(), ".pi", "coms");
}

/**
 * #1083: the peer's `workload` is self-reported, so a malformed or absent value
 * means `unknown` (`null`) rather than a zero count.
 */
export function parseRegistryWorkload(value: unknown): PeerWorkloadCounts | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	const valid = (["agents", "tasks", "crons"] as const).every(
		(key) => typeof v[key] === "number" && Number.isFinite(v[key]) && (v[key] as number) >= 0,
	);
	if (!valid) return null;
	return { agents: v.agents as number, tasks: v.tasks as number, crons: v.crons as number };
}

/**
 * Liveness check for inventory rows sourced from `pi-ws-server` (`ws-hub://` endpoints).
 */
export function isRegistryRowAlive(
	row: RegistryRow,
	now = Date.now(),
): boolean {
	if (typeof row.endpoint !== "string" || !isWsHubEndpoint(row.endpoint.trim())) return false;
	return isFreshHeartbeat(row.heartbeatAt, now) ||
		(!row.heartbeatAt && isFreshHeartbeat(row.startedAt, now));
}

export class ComsRegistry {
	readonly comsDir: string;

	constructor(comsDir: string) {
		this.comsDir = comsDir;
	}

	static forCwd(cwd = process.cwd()): ComsRegistry {
		return new ComsRegistry(resolveComsDir(cwd));
	}

	historyPath(): string {
		return path.join(this.comsDir, "history.jsonl");
	}

	/** Reload-queue persistence path outside legacy `projects/` (`~/.pi/coms/reload-queues/<project>/<sessionId>.json`). */
	reloadQueuePath(project: string, sessionId: string): string {
		if (!isValidProjectNamespace(project)) {
			throw new Error(`Invalid coms project namespace: ${JSON.stringify(project)}`);
		}
		const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
		if (!safeId || safeId === "." || safeId === "..") {
			throw new Error(`Invalid coms session id for reload queue: ${JSON.stringify(sessionId)}`);
		}
		return path.join(this.comsDir, "reload-queues", project, `${safeId}.json`);
	}

	/** Query live COMS peer entries from `pi-ws-server` (`GET /api/coms/peers`). */
	async fetchLiveEntries(opts?: {
		project?: string;
		wsHubUrl?: string;
		wsHubToken?: string;
		timeoutMs?: number;
		env?: NodeJS.ProcessEnv;
	}): Promise<Array<RegistryEntry & { project: string }>> {
		return (await fetchWsHubComsPeers(opts)) ?? [];
	}

	/** Query live COMS peer inventory rows from `pi-ws-server`. */
	async fetchLiveRows(opts?: {
		project?: string;
		wsHubUrl?: string;
		wsHubToken?: string;
		timeoutMs?: number;
		env?: NodeJS.ProcessEnv;
	}): Promise<RegistryRow[]> {
		const entries = await fetchWsHubComsPeers(opts);
		return entries ? wsHubPeersToRegistryRows(entries) : [];
	}
}

export interface WsHubComsConnectionOpts {
	wsHubUrl?: string;
	wsHubToken?: string;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
}

export interface WsHubComsSnapshot {
	peers: Array<RegistryEntry & { project: string }>;
	activeSupervisedPeers: number;
	activeLocalSupervisedPeers?: number;
	activePeersByMachine?: Record<string, number>;
	poolCapacity?: PeerPoolCapacityBreakdown;
	spawnSlots: SpawnSlotReservation[];
	spawnWaiters: number;
	waitingForSlot: boolean;
	waiters: SpawnSlotWaiter[];
	supervisionRecords: SupervisionRecord[];
}

function wsHubHttpJson<T = Record<string, unknown>>(
	method: "GET" | "POST",
	urlPath: string,
	body: unknown,
	opts?: WsHubComsConnectionOpts,
): Promise<{ status: number; body: T } | null> {
	const target = resolveWsHubConnection({
		wsHubUrl: opts?.wsHubUrl,
		wsHubToken: opts?.wsHubToken,
		env: opts?.env,
	});
	if (!target) return Promise.resolve(null);

	const timeoutMs = opts?.timeoutMs ?? 1_500;
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(urlPath, target.httpBaseUrl);
	} catch {
		return Promise.resolve(null);
	}
	const isHttps = parsedUrl.protocol === "https:";
	const transport = isHttps ? https : http;
	const payload = body !== undefined ? JSON.stringify(body) : null;

	return new Promise((resolve) => {
		let settled = false;
		const finish = (val: { status: number; body: T } | null) => {
			if (settled) return;
			settled = true;
			resolve(val);
		};
		const headers: Record<string, string> = {};
		if (target.token) headers.Authorization = `Bearer ${target.token}`;
		if (payload !== null) {
			headers["Content-Type"] = "application/json; charset=utf-8";
			headers["Content-Length"] = String(Buffer.byteLength(payload, "utf8"));
		}
		const req = transport.request(
			{
				hostname: parsedUrl.hostname.replace(/^\[|\]$/g, ""),
				port: parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80),
				path: `${parsedUrl.pathname}${parsedUrl.search}`,
				method,
				headers,
				timeout: timeoutMs,
				agent: false,
			},
			(res) => {
				let raw = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					if (raw.length < 1024 * 1024) raw += chunk;
				});
				res.on("end", () => {
					const status = res.statusCode ?? 0;
					try {
						const parsed = raw ? (JSON.parse(raw) as T) : ({} as T);
						finish({ status, body: parsed });
					} catch {
						if (status === 401 || status === 403) {
							finish({ status, body: { error: raw.trim() || undefined } as T });
						} else {
							finish(null);
						}
					}
				});
			},
		);
		req.on("error", () => finish(null));
		req.on("timeout", () => {
			req.destroy();
			finish(null);
		});
		if (payload !== null) req.write(payload);
		req.end();
	});
}

function normalizeHubPeerEntries(rawPeers: unknown): Array<RegistryEntry & { project: string }> {
	if (!Array.isArray(rawPeers)) return [];
	const out: Array<RegistryEntry & { project: string }> = [];
	for (const p of rawPeers) {
		if (!p || typeof p !== "object" || typeof p.coms_session_id !== "string" || typeof p.name !== "string") continue;
		out.push({
			coms_session_id: p.coms_session_id,
			name: p.name,
			project: typeof p.project === "string" ? p.project : "default",
			purpose: typeof p.purpose === "string" ? p.purpose : "",
			...(typeof p.provider === "string" ? { provider: p.provider } : {}),
			model: typeof p.model === "string" ? p.model : "unknown",
			color: typeof p.color === "string" ? p.color : "#88c0d0",
			pid: Number.isInteger(p.pid) ? p.pid : 0,
			endpoint: typeof p.endpoint === "string" && p.endpoint ? p.endpoint : `${WS_HUB_ENDPOINT_PREFIX}${p.coms_session_id}`,
			cwd: typeof p.cwd === "string" ? p.cwd : "",
			started_at: typeof p.started_at === "string" ? p.started_at : new Date().toISOString(),
			heartbeat_at: typeof p.heartbeat_at === "string" ? p.heartbeat_at : new Date().toISOString(),
			explicit: p.explicit === true,
			version: 1,
			...(typeof p.pi_session_id === "string" ? { pi_session_id: p.pi_session_id } : {}),
			...(typeof p.task_store_path === "string" || p.task_store_path === null ? { task_store_path: p.task_store_path } : {}),
			...(typeof p.origin === "string" ? { origin: p.origin } : {}),
			...(typeof p.container === "string" ? { container: p.container } : {}),
			...(Number.isInteger(p.host_pid) ? { host_pid: p.host_pid } : {}),
			...(typeof p.instance_id === "string" ? { instance_id: p.instance_id } : {}),
			...(typeof p.machine === "string" && p.machine.trim() ? { machine: p.machine.trim() } : {}),
			...(p.remote === true ? { remote: true } : {}),
			busy: p.busy === true,
			queue_depth: typeof p.queue_depth === "number" ? p.queue_depth : 0,
			context_used_pct: typeof p.context_used_pct === "number" ? p.context_used_pct : 0,
			workload: parseRegistryWorkload(p.workload),
		});
	}
	return out;
}

/**
 * Query live COMS peers plus spawn-slot, waitlist, and supervision coordination state
 * from `pi-ws-server` (`GET /api/coms/peers`). Returns `null` when `pi-ws-server` is unreachable.
 * When `throwOnAuthError` is true and the hub responds with HTTP 401/403, throws `WsHubHttpAuthError`
 * instead of masking the auth failure as `null`.
 */
export async function fetchWsHubComsSnapshot(
	opts?: WsHubComsConnectionOpts & { project?: string; throwOnAuthError?: boolean },
): Promise<WsHubComsSnapshot | null> {
	const qs = opts?.project ? `?project=${encodeURIComponent(opts.project)}` : "";
	const res = await wsHubHttpJson<Record<string, unknown>>("GET", `/api/coms/peers${qs}`, undefined, {
		...opts,
		timeoutMs: opts?.timeoutMs ?? 800,
	});
	if (res && (res.status === 401 || res.status === 403)) {
		const serverError = typeof res.body?.error === "string" ? res.body.error : undefined;
		log.error("coms_ws_hub_http_auth_rejected", {
			path: `/api/coms/peers${qs}`,
			status: res.status,
			error: serverError ?? null,
		});
		if (opts?.throwOnAuthError) {
			throw new WsHubHttpAuthError(res.status, serverError);
		}
		return null;
	}
	if (!res || res.status !== 200 || !res.body || !Array.isArray(res.body.peers)) return null;
	const peers = normalizeHubPeerEntries(res.body.peers);
	const spawnSlots = Array.isArray(res.body.spawnSlots) ? (res.body.spawnSlots as SpawnSlotReservation[]) : [];
	const waiters = Array.isArray(res.body.waiters) ? (res.body.waiters as SpawnSlotWaiter[]) : [];
	const supervisionRecords = Array.isArray(res.body.supervisionRecords)
		? (res.body.supervisionRecords as SupervisionRecord[])
		: [];
	const spawnWaiters = typeof res.body.spawnWaiters === "number" ? res.body.spawnWaiters : waiters.length;
	const activeSupervisedPeers =
		typeof res.body.activeSupervisedPeers === "number" ? res.body.activeSupervisedPeers : spawnSlots.length;
	const activeLocalSupervisedPeers =
		typeof res.body.activeLocalSupervisedPeers === "number" ? res.body.activeLocalSupervisedPeers : undefined;
	const activePeersByMachine =
		res.body.activePeersByMachine && typeof res.body.activePeersByMachine === "object" && !Array.isArray(res.body.activePeersByMachine)
			? (res.body.activePeersByMachine as Record<string, number>)
			: undefined;
	const poolCapacity =
		res.body.poolCapacity && typeof res.body.poolCapacity === "object" && !Array.isArray(res.body.poolCapacity)
			? (res.body.poolCapacity as PeerPoolCapacityBreakdown)
			: undefined;
	return {
		peers,
		activeSupervisedPeers,
		...(activeLocalSupervisedPeers !== undefined ? { activeLocalSupervisedPeers } : {}),
		...(activePeersByMachine ? { activePeersByMachine } : {}),
		...(poolCapacity ? { poolCapacity } : {}),
		spawnSlots,
		spawnWaiters,
		waitingForSlot: typeof res.body.waitingForSlot === "boolean" ? res.body.waitingForSlot : spawnWaiters > 0,
		waiters,
		supervisionRecords,
	};
}

/**
 * Query live COMS peers from `pi-ws-server` (`GET /api/coms/peers`).
 * Returns `null` when `pi-ws-server` is unavailable or unreachable.
 */
export async function fetchWsHubComsPeers(opts?: WsHubComsConnectionOpts & { project?: string }): Promise<Array<RegistryEntry & { project: string }> | null> {
	const snap = await fetchWsHubComsSnapshot(opts);
	return snap ? snap.peers : null;
}

export async function reserveWsHubSpawnSlot(
	params: {
		name?: string;
		project?: string;
		machine?: string;
		autoPlace?: boolean;
		excludeMachines?: string[];
		maxConcurrentPeers?: number;
		token?: string;
		ownerPid?: number;
		ttlMs?: number;
	},
	opts?: WsHubComsConnectionOpts,
): Promise<
	| {
			ok: true;
			allowed: true;
			machine?: string;
			spilledOver?: boolean;
			slot: SpawnSlotReservation | null;
			activeCount: number;
			maxPeers: number;
			poolCapacity?: PeerPoolCapacityBreakdown;
	  }
	| {
			ok: false;
			allowed: false;
			machine?: string;
			activeCount: number;
			maxPeers: number;
			poolCapacity?: PeerPoolCapacityBreakdown;
			message: string;
	  }
	| null
> {
	const res = await wsHubHttpJson<any>("POST", "/api/coms/slots/reserve", params, opts);
	if (!res || res.status !== 200 || !res.body) return null;
	return res.body;
}

export async function releaseWsHubSpawnSlot(
	params: { token?: string; name?: string; project?: string },
	opts?: WsHubComsConnectionOpts,
): Promise<boolean> {
	const res = await wsHubHttpJson<{ ok?: boolean }>("POST", "/api/coms/slots/release", params, opts);
	return Boolean(res && res.status === 200 && res.body?.ok);
}

export async function registerWsHubSpawnWaiter(
	params: {
		token: string;
		sessionId?: string | null;
		ownerPid?: number;
		pending: PendingPeerWaitMetadata[];
		ttlMs?: number;
	},
	opts?: WsHubComsConnectionOpts,
): Promise<{ ok: boolean; spawnWaiters: number; waitingForSlot: boolean } | null> {
	const res = await wsHubHttpJson<{ ok?: boolean; spawnWaiters?: number; waitingForSlot?: boolean }>(
		"POST",
		"/api/coms/waiters/register",
		params,
		opts,
	);
	if (!res || res.status !== 200 || !res.body?.ok) return null;
	return {
		ok: true,
		spawnWaiters: typeof res.body.spawnWaiters === "number" ? res.body.spawnWaiters : 0,
		waitingForSlot: res.body.waitingForSlot === true,
	};
}

export async function cancelWsHubSpawnWaiter(
	token: string,
	opts?: WsHubComsConnectionOpts,
): Promise<boolean> {
	const res = await wsHubHttpJson<{ ok?: boolean }>("POST", "/api/coms/waiters/cancel", { token }, opts);
	return Boolean(res && res.status === 200 && res.body?.ok);
}

export interface WsHubAutostartLeaseResult {
	acquired: boolean;
	token?: string;
	expiresAt?: number;
	authRejected?: boolean;
	authStatus?: number;
	authError?: string;
}

export async function acquireWsHubAutostartLease(
	params: { project: string; ownerPid?: number; ttlMs?: number; sessionId?: string; sessionSecret?: string },
	opts?: WsHubComsConnectionOpts,
): Promise<WsHubAutostartLeaseResult | null> {
	const res = await wsHubHttpJson<{ ok?: boolean; acquired?: boolean; token?: string; expiresAt?: number; error?: string }>(
		"POST",
		"/api/coms/autostart/acquire",
		params,
		opts,
	);
	if (res && (res.status === 401 || res.status === 403)) {
		const serverError = typeof res.body?.error === "string" ? res.body.error : undefined;
		log.error("coms_ws_hub_http_auth_rejected", {
			path: "/api/coms/autostart/acquire",
			status: res.status,
			error: serverError ?? null,
		});
		return {
			acquired: false,
			authRejected: true,
			authStatus: res.status,
			...(serverError ? { authError: serverError } : {}),
		};
	}
	if (!res || res.status !== 200 || !res.body?.ok) return null;
	return {
		acquired: res.body.acquired === true,
		...(typeof res.body.token === "string" ? { token: res.body.token } : {}),
		...(typeof res.body.expiresAt === "number" ? { expiresAt: res.body.expiresAt } : {}),
	};
}

export async function renewWsHubAutostartLease(
	params: { project: string; token: string; ttlMs?: number; sessionId?: string; sessionSecret?: string },
	opts?: WsHubComsConnectionOpts,
): Promise<boolean> {
	const res = await wsHubHttpJson<{ ok?: boolean; renewed?: boolean }>(
		"POST",
		"/api/coms/autostart/renew",
		params,
		opts,
	);
	return Boolean(res && res.status === 200 && res.body?.renewed);
}

export async function releaseWsHubAutostartLease(
	params: { project: string; token: string; sessionId?: string; sessionSecret?: string },
	opts?: WsHubComsConnectionOpts,
): Promise<boolean> {
	const res = await wsHubHttpJson<{ ok?: boolean; released?: boolean }>(
		"POST",
		"/api/coms/autostart/release",
		params,
		opts,
	);
	return Boolean(res && res.status === 200 && res.body?.released);
}

export async function upsertWsHubSupervisionRecord(
	record: SupervisionRecord,
	opts?: WsHubComsConnectionOpts & { checkOwnerPid?: number; preserveSession?: boolean },
): Promise<{ ok: boolean; owned: boolean } | null> {
	const res = await wsHubHttpJson<{ ok?: boolean; owned?: boolean }>(
		"POST",
		"/api/coms/supervision",
		{
			record,
			...(typeof opts?.checkOwnerPid === "number" ? { checkOwnerPid: opts.checkOwnerPid } : {}),
			...(opts?.preserveSession !== undefined ? { preserveSession: opts.preserveSession } : {}),
		},
		opts,
	);
	if (!res || res.status !== 200 || !res.body?.ok) return null;
	return { ok: true, owned: res.body.owned !== false };
}

export async function setWsHubSupervisionSession(
	params: { name: string; project: string; piSessionId: string; expectedChildPid?: number },
	opts?: WsHubComsConnectionOpts,
): Promise<boolean> {
	const res = await wsHubHttpJson<{ ok?: boolean; updated?: boolean }>(
		"POST",
		"/api/coms/supervision/session",
		params,
		opts,
	);
	return Boolean(res && res.status === 200 && res.body?.ok && res.body?.updated === true);
}

/** Make a memory change of a remote peer in the user's memory too. */
export async function postWsHubMemoryChange(
	params: { name: string; project: string; change: object },
	opts?: WsHubComsConnectionOpts,
): Promise<"applied" | "not-applied" | "refused" | "unreachable"> {
	const res = await wsHubHttpJson<{ applied?: boolean }>("POST", "/api/coms/memory", params, { timeoutMs: 10_000, ...opts });
	if (!res || res.status >= 500) return "unreachable";
	if (res.status !== 200) return "refused";
	return res.body?.applied ? "applied" : "not-applied";
}

/** Logins that the user's machine has renewed, for a remote peer. A hub that refuses does so every time; one that cannot be reached may be back soon. */
export async function fetchWsHubLogins(
	params: { name: string; project: string; logins: readonly LoginRequest[] },
	opts?: WsHubComsConnectionOpts,
): Promise<LoginCopy[] | "refused" | "unreachable"> {
	// The user's machine starts Pi to renew them.
	const res = await wsHubHttpJson<{ logins?: LoginCopy[] }>("POST", WS_HUB_LOGINS_PATH, params, { timeoutMs: 70_000, ...opts });
	if (!res || res.status >= 500) return "unreachable";
	return res.status === 200 && Array.isArray(res.body?.logins) ? res.body.logins : "refused";
}

export async function markWsHubSupervisionStopped(
	params: { name: string; project: string; stoppedAt?: string; expectedRexBlockId?: string },
	opts?: WsHubComsConnectionOpts,
): Promise<boolean> {
	const res = await wsHubHttpJson<{ ok?: boolean; updated?: boolean }>(
		"POST",
		"/api/coms/supervision/stop",
		params,
		opts,
	);
	return Boolean(res && res.status === 200 && res.body?.ok);
}

export async function fetchWsHubSupervisionRecords(
	opts?: WsHubComsConnectionOpts & { project?: string },
): Promise<SupervisionRecord[] | null> {
	const qs = opts?.project ? `?project=${encodeURIComponent(opts.project)}` : "";
	const res = await wsHubHttpJson<{ records?: SupervisionRecord[] }>(
		"GET",
		`/api/coms/supervision${qs}`,
		undefined,
		opts,
	);
	if (!res || res.status !== 200 || !Array.isArray(res.body?.records)) return null;
	return res.body.records;
}

/** Convert WS hub COMS peer entries to `RegistryRow[]` for `coms_peers` / overlay / kill planning. */
export function wsHubPeersToRegistryRows(entries: Array<RegistryEntry & { project: string }>): RegistryRow[] {
	return entries.map((entry) => ({
		project: entry.project,
		name: entry.name,
		pid: Number.isInteger(entry.pid) && entry.pid > 0 ? entry.pid : null,
		cwd: entry.cwd,
		purpose: entry.purpose,
		provider: typeof entry.provider === "string" && entry.provider.trim() ? entry.provider.trim() : null,
		model: entry.model,
		endpoint: entry.endpoint,
		busy: entry.busy === true,
		queueDepth: typeof entry.queue_depth === "number" ? entry.queue_depth : null,
		contextUsedPct: typeof entry.context_used_pct === "number" ? entry.context_used_pct : null,
		startedAt: entry.started_at ?? null,
		heartbeatAt: entry.heartbeat_at ?? null,
		origin: typeof entry.origin === "string" ? entry.origin : null,
		createdBy: null,
		piSessionId: typeof entry.pi_session_id === "string" ? entry.pi_session_id : null,
		workload: parseRegistryWorkload(entry.workload),
		container: typeof entry.container === "string" && entry.container.trim() ? entry.container.trim() : null,
		hostPid: Number.isInteger(entry.host_pid) && (entry.host_pid as number) > 0 ? (entry.host_pid as number) : null,
		instanceId: typeof entry.instance_id === "string" && entry.instance_id.trim() ? entry.instance_id.trim() : null,
		comsSessionId: typeof entry.coms_session_id === "string" && entry.coms_session_id.trim() ? entry.coms_session_id.trim() : null,
		machine: typeof entry.machine === "string" && entry.machine.trim() ? entry.machine.trim() : null,
		...(entry.remote === true ? { remote: true } : {}),
		explicit: entry.explicit === true,
	}));
}
