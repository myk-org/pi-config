/**
 * coms-registry.ts — Unified COMS peer inventory client (`pi-ws-server` only)
 * and local supervision metadata (`~/.pi/coms/peers/`) helper.
 *
 * `pi-ws-server` is the sole COMS presence store (zero legacy JSON-registry or UDS fallback).
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { getSetting } from "../orchestrator/project-settings.js";
import { createLogger } from "../shared/logger.js";
import { resolveWsHubConnection } from "../shared/ws-hub-client.js";
import {
	WS_HUB_ENDPOINT_PREFIX,
	extractWsHubSessionId,
	isFreshHeartbeat,
	isWsHubEndpoint,
	type RegistryRow,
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
 * True only when running inside a verified container runtime (`/run/.containerenv` or
 * `/.dockerenv`) AND a non-empty `PI_COMS_CONTAINER_NAME` is present.
 */
export function isVerifiedComsContainer(
	containerName: string | undefined = process.env.PI_COMS_CONTAINER_NAME,
	hasContainerMarker: boolean = fs.existsSync("/run/.containerenv") || fs.existsSync("/.dockerenv"),
): boolean {
	const trimmed = typeof containerName === "string" ? containerName.trim() : "";
	return hasContainerMarker && trimmed.length > 0;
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

/**
 * Liveness check for a `RegistryEntry` sourced from `pi-ws-server`.
 */
export function isRegistryEntryAlive(
	entry: RegistryEntry,
	now = Date.now(),
): boolean {
	if (typeof entry.endpoint !== "string" || !isWsHubEndpoint(entry.endpoint.trim())) return false;
	return isFreshHeartbeat(entry.heartbeat_at, now) ||
		(!entry.heartbeat_at && isFreshHeartbeat(entry.started_at, now));
}

export class ComsRegistry {
	readonly comsDir: string;

	constructor(comsDir: string) {
		this.comsDir = comsDir;
	}

	static forCwd(cwd = process.cwd()): ComsRegistry {
		return new ComsRegistry(resolveComsDir(cwd));
	}

	/** Supervised-peer lifecycle metadata directory (`~/.pi/coms/peers/`). */
	peersDir(): string {
		return path.join(this.comsDir, "peers");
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

	/**
	 * Read supervisor records from this registry's `peers/` directory plus any extra dirs
	 * (such as `PI_COMS_DIR/peers` when configured differently).
	 */
	readSupervisionRecords(extraDirs: string[] = []): any[] {
		const dirs = new Set<string>([this.peersDir()]);
		for (const dir of extraDirs) {
			const trimmed = dir.trim();
			if (trimmed) dirs.add(trimmed);
		}
		const records: any[] = [];
		for (const dir of dirs) {
			let files: string[] = [];
			try { files = fs.readdirSync(dir); } catch { continue; }
			for (const file of files) {
				if (!file.endsWith(".json")) continue;
				const filePath = path.join(dir, file);
				try {
					records.push(JSON.parse(fs.readFileSync(filePath, "utf-8")));
				} catch (error: unknown) {
					log.warn("coms_supervision_record_unreadable", {
						file: filePath,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		return records;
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

/**
 * Query live COMS peers from `pi-ws-server` (`GET /api/coms/peers`).
 * Returns `null` when `pi-ws-server` is unavailable or unreachable.
 */
export function fetchWsHubComsPeers(opts?: {
	project?: string;
	wsHubUrl?: string;
	wsHubToken?: string;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
}): Promise<Array<RegistryEntry & { project: string }> | null> {
	const target = resolveWsHubConnection({
		wsHubUrl: opts?.wsHubUrl,
		wsHubToken: opts?.wsHubToken,
		env: opts?.env,
	});
	if (!target) return Promise.resolve(null);

	const timeoutMs = opts?.timeoutMs ?? 800;
	const qs = opts?.project ? `?project=${encodeURIComponent(opts.project)}` : "";
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(`/api/coms/peers${qs}`, target.httpBaseUrl);
	} catch {
		return Promise.resolve(null);
	}

	return new Promise((resolve) => {
		let settled = false;
		const finish = (val: Array<RegistryEntry & { project: string }> | null) => {
			if (settled) return;
			settled = true;
			resolve(val);
		};
		const headers: Record<string, string> = {};
		if (target.token) headers.Authorization = `Bearer ${target.token}`;
		const req = http.request(
			{
				hostname: parsedUrl.hostname.replace(/^\[|\]$/g, ""),
				port: parsedUrl.port ? Number(parsedUrl.port) : 80,
				path: `${parsedUrl.pathname}${parsedUrl.search}`,
				method: "GET",
				headers,
				timeout: timeoutMs,
				agent: false,
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					if (body.length < 512 * 1024) body += chunk;
				});
				res.on("end", () => {
					if (res.statusCode !== 200) {
						finish(null);
						return;
					}
					try {
						const json = JSON.parse(body);
						if (!json || !Array.isArray(json.peers)) {
							finish(null);
							return;
						}
						const out: Array<RegistryEntry & { project: string }> = [];
						for (const p of json.peers) {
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
						finish(out);
					} catch {
						finish(null);
					}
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
