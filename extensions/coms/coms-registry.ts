/**
 * coms-registry.ts — Unified peer registry, supervision inventory, and socket liveness module.
 *
 * Replaces the 3 divergent registry/liveness implementations previously split across
 * `coms-wrapper.ts`, `coms-p2p.ts`, `coms-shared.ts`, and `probe-socket.ts`.
 *
 * Instantiable per `comsDir` with zero module-level mutable state so production sessions
 * and tests can operate on isolated registry roots concurrently.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { getSetting } from "../orchestrator/project-settings.js";
import { createLogger } from "../shared/logger.js";
import { resolveWsHubConnection } from "../shared/ws-hub-client.js";
import { isFreshHeartbeat, type RegistryRow } from "./coms-registry-core.js";
import type { PeerWorkloadCounts } from "./coms-workload.js";

const log = createLogger("coms");

/** Prefix identifying a peer whose COMS transport runs over `pi-ws-server` instead of a local UDS socket. */
export const WS_HUB_ENDPOINT_PREFIX = "ws-hub://";

export function isWsHubEndpoint(endpoint: unknown): endpoint is string {
	return typeof endpoint === "string" && endpoint.startsWith(WS_HUB_ENDPOINT_PREFIX) && endpoint.length > WS_HUB_ENDPOINT_PREFIX.length;
}

export function extractWsHubSessionId(endpoint: string): string | null {
	if (!isWsHubEndpoint(endpoint)) return null;
	return endpoint.slice(WS_HUB_ENDPOINT_PREFIX.length);
}

const PROBE_CONCURRENCY = 10;
const STARTUP_PING_TIMEOUT_MS = 500;
export const MAX_REGISTRY_ENTRY_BYTES = 64 * 1024;

export type ProbeVerdict = "in_use" | "stale";

export interface RegistryEntry {
	/** Entry point that activated coms: `tool`, `slash`, `cli` (or legacy `user`/`agent`). */
	origin?: string | null;
	coms_session_id: string;
	name: string;
	purpose: string;
	provider?: string;
	model: string;
	color: string;
	/** Informational only — not used alone for liveness checks (socket existence + heartbeat/probe used). */
	pid: number;
	endpoint: string;
	cwd: string;
	started_at: string;
	explicit: boolean;
	version: number;
	// Live status snapshot — refreshed every KEEPALIVE_INTERVAL_MS by the heartbeat.
	// Optional so older entries (pre-heartbeat-refresh) still parse cleanly.
	context_used_pct?: number;
	queue_depth?: number;
	/** #924 §3: peer is processing a peer inbound (heartbeat-refreshed). */
	busy?: boolean;
	heartbeat_at?: string;
	pi_session_id?: string;
	/** #1080: exact TaskStore file path this peer reads, or null when peer task persistence is disabled/unavailable. */
	task_store_path?: string | null;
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
 * Validate a single-component project namespace string (direct child of `projectsDir`).
 * Rejects empty strings, `.`/`..`, path separators (`/` or `\`), and NUL bytes.
 * Ordinary names like `"agents"`, `"foo..bar"`, or `" padded "` are allowed verbatim.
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

/**
 * Resolve an existing single-component project directory strictly contained inside `projectsDir`
 * without following symlinks beneath `projectsDir` (an operator-relocated symlink at `projectsDir`
 * itself is permitted). Never descends past depth 0, so a sandboxed peer mounting `projects/<proj>`
 * cannot forge child projects. Returns `null` if invalid, absent, symlinked, or non-directory.
 */
export function resolveContainedProjectDir(projectsDir: string, project: string): string | null {
	if (!isValidProjectNamespace(project)) return null;
	const root = path.resolve(projectsDir);
	let rootReal: string;
	try {
		if (!fs.statSync(root).isDirectory()) return null;
		rootReal = fs.realpathSync(root);
	} catch {
		return null;
	}
	const target = resolveSafeProjectDir(rootReal, project);
	if (!target) return null;
	try {
		const st = fs.lstatSync(target);
		if (st.isSymbolicLink() || !st.isDirectory()) return null;
		const real = fs.realpathSync(target);
		if (path.dirname(real) !== rootReal) return null;
	} catch {
		return null;
	}
	return target;
}

export type BoundedJsonReadResult =
	| { ok: true; data: unknown; dev: number; ino: number }
	| {
		ok: false;
		error: string;
		reason: "symlink_not_allowed" | "not_regular_file" | "file_too_large" | "syntax_error" | "io_error";
		code?: string;
		dev?: number;
		ino?: number;
	};

/**
 * Read and JSON-parse a regular, non-symlink, size-bounded file without blocking on FIFOs/devices.
 * Uses `O_NOFOLLOW | O_NONBLOCK` where supported plus `fstatSync().isFile()` and bounded `readSync`.
 * Returns `dev`/`ino` from the opened file descriptor's `fstatSync` so callers can re-verify identity before unlinking.
 */
export function readBoundedRegularJsonFile(
	filePath: string,
	maxBytes = MAX_REGISTRY_ENTRY_BYTES,
): BoundedJsonReadResult {
	let fd: number | null = null;
	try {
		// Pre-check lstat so platforms without O_NOFOLLOW (e.g. Windows) still reject symlinks.
		const lst = fs.lstatSync(filePath);
		if (lst.isSymbolicLink()) return { ok: false, error: "symlink_not_allowed", reason: "symlink_not_allowed" };
		if (!lst.isFile()) return { ok: false, error: "not_regular_file", reason: "not_regular_file" };
		const flags =
			fs.constants.O_RDONLY |
			(fs.constants.O_NOFOLLOW ?? 0) |
			(fs.constants.O_NONBLOCK ?? 0);
		fd = fs.openSync(filePath, flags);
		const st = fs.fstatSync(fd);
		if (!st.isFile()) return { ok: false, error: "not_regular_file", reason: "not_regular_file" };
		if (st.size > maxBytes) return { ok: false, error: "file_too_large", reason: "file_too_large" };
		const buf = Buffer.allocUnsafe(maxBytes + 1);
		let total = 0;
		while (total <= maxBytes) {
			const n = fs.readSync(fd, buf, total, buf.length - total, null);
			if (n === 0) break;
			total += n;
			if (total > maxBytes) return { ok: false, error: "file_too_large", reason: "file_too_large" };
		}
		try {
			const data = JSON.parse(buf.subarray(0, total).toString("utf-8"));
			return { ok: true, data, dev: st.dev, ino: st.ino };
		} catch (parseErr: unknown) {
			return {
				ok: false,
				error: parseErr instanceof Error ? parseErr.message : String(parseErr),
				reason: "syntax_error",
				dev: st.dev,
				ino: st.ino,
			};
		}
	} catch (error: unknown) {
		const code = typeof (error as NodeJS.ErrnoException)?.code === "string"
			? (error as NodeJS.ErrnoException).code
			: undefined;
		const reason = code === "ELOOP" ? "symlink_not_allowed" : "io_error";
		return { ok: false, error: error instanceof Error ? error.message : String(error), reason, code };
	} finally {
		if (fd !== null) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

/**
 * Resolve `project` as a direct single-component child of `projectsDir`, returning `null`
 * on empty strings, `.`, `..`, path separators, NUL bytes, or any parent-directory escape.
 * Ordinary directory names containing `..` (such as `foo..bar`) are allowed.
 */
export function resolveSafeProjectDir(projectsDir: string, project: string): string | null {
	if (
		!project ||
		project === "." ||
		project === ".." ||
		project.includes("/") ||
		project.includes("\\") ||
		project.includes("\0")
	) {
		return null;
	}
	const root = path.resolve(projectsDir);
	const resolved = path.resolve(root, project);
	return path.dirname(resolved) === root ? resolved : null;
}

/** Resolve the effective COMS root directory for `cwd` via project settings, `PI_COMS_DIR`, or `~/.pi/coms`. */
export function resolveComsDir(cwd = process.cwd()): string {
	const envComsDir = (process.env.PI_COMS_DIR || "").trim();
	// Inside a Podman peer container, the supervisor bind-mounts only the resolved
	// `PI_COMS_DIR` subtree, so container-injected `PI_COMS_DIR` is authoritative over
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
 * Probe a Unix socket / named-pipe endpoint to determine if it is in use or stale.
 * Returns `"in_use"` if a connection succeeds or on transient errors (`EMFILE`, `EACCES`, etc.)
 * to avoid false pruning; returns `"stale"` on `ECONNREFUSED`, `ENOENT`, or timeout.
 */
export function probeStaleSocket(
	endpoint: string,
	name?: string,
	cwd = process.cwd(),
): Promise<ProbeVerdict> {
	return new Promise((resolve) => {
		const sock = net.createConnection({ path: endpoint });
		let settled = false;
		const finish = (verdict: ProbeVerdict) => {
			if (settled) return;
			settled = true;
			try { sock.destroy(); } catch { /* ignore */ }
			resolve(verdict);
		};
		const timeoutMs = getSetting(cwd, "coms_probe_timeout_ms");
		const timer = setTimeout(() => finish("stale"), timeoutMs);
		log.debug("probe_stale", name ?? endpoint, "timeout_ms", timeoutMs);
		sock.once("connect", () => {
			clearTimeout(timer);
			finish("in_use");
		});
		sock.once("error", (err: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			if (err && (err.code === "ECONNREFUSED" || err.code === "ENOENT")) {
				finish("stale");
			} else {
				// Transient errors (EMFILE, EACCES, etc.) — treat as live to avoid false pruning
				finish("in_use");
			}
		});
	});
}

/**
 * Strict liveness probe — returns `true` only on an actual successful connect.
 * Unlike `probeStaleSocket`, treats ANY error as dead (safe for duplicate-name rejection
 * and stale card eviction where false positives would block startup).
 */
export function probeAlive(endpoint: string, timeoutMs = 500): Promise<boolean> {
	return new Promise((resolve) => {
		const sock = net.createConnection({ path: endpoint });
		let settled = false;
		const finish = (alive: boolean) => {
			if (settled) return;
			settled = true;
			try { sock.destroy(); } catch { /* ignore */ }
			resolve(alive);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		sock.once("connect", () => {
			clearTimeout(timer);
			finish(true);
		});
		sock.once("error", () => {
			clearTimeout(timer);
			finish(false);
		});
	});
}

/**
 * Single non-blocking Unix connect probe returning `"alive"`, `"refused"`, `"dead"`, or `"inconclusive"`.
 */
function probeSocketOnce(endpoint: string, timeoutMs: number): Promise<"alive" | "refused" | "dead" | "inconclusive"> {
	return new Promise((resolve) => {
		const sock = net.createConnection({ path: endpoint });
		let settled = false;
		const finish = (verdict: "alive" | "refused" | "dead" | "inconclusive") => {
			if (settled) return;
			settled = true;
			try { sock.destroy(); } catch { /* ignore */ }
			resolve(verdict);
		};
		const timer = setTimeout(() => finish("inconclusive"), timeoutMs);
		sock.once("connect", () => {
			clearTimeout(timer);
			finish("alive");
		});
		sock.once("error", (err: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			const code = err?.code;
			if (code === "ECONNREFUSED") finish("refused");
			else if (code === "ENOENT" || code === "ENOTSOCK") finish("dead");
			else finish("inconclusive");
		});
	});
}

/**
 * Definitive dead-socket probe for destructive orphan-socket cleanup (#1748).
 * Returns `true` ONLY on definitive dead signals (`ECONNREFUSED`, `ENOENT`, `ENOTSOCK`).
 * On macOS (`darwin`), XNU can return `ECONNREFUSED` when a busy listening socket overflows
 * `sonewconn()`, so a first `ECONNREFUSED` on a real Unix socket is re-probed after a short
 * delay before concluding it is dead. Timeouts and transient errors (`EMFILE`, `EACCES`,
 * `EAGAIN`, etc.) always return `false`.
 */
export async function probeSocketDefinitivelyDead(
	endpoint: string,
	timeoutMs = STARTUP_PING_TIMEOUT_MS,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	const first = await probeSocketOnce(endpoint, timeoutMs);
	if (first === "dead") return true;
	if (first !== "refused") return false;
	if (platform === "darwin") {
		try {
			if (fs.lstatSync(endpoint).isSocket()) {
				await new Promise((r) => setTimeout(r, 50));
				const second = await probeSocketOnce(endpoint, timeoutMs);
				return second === "dead" || second === "refused";
			}
		} catch (err: unknown) {
			return (err as NodeJS.ErrnoException)?.code === "ENOENT";
		}
	}
	return true;
}

/**
 * #1083: the registry's `workload` is reported by the peer, so a malformed or absent value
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
 * Fit a `RegistryEntry` within `maxBytes` (default `MAX_REGISTRY_ENTRY_BYTES`) by
 * UTF-8/surrogate-safe truncation of `purpose` when needed.
 * Throws if the entry still exceeds `maxBytes` after trimming `purpose`.
 */
export function fitRegistryEntry(
	entry: RegistryEntry,
	maxBytes = MAX_REGISTRY_ENTRY_BYTES,
): { entry: RegistryEntry; payload: string; truncated: boolean } {
	let payload = JSON.stringify(entry, null, 2);
	if (Buffer.byteLength(payload, "utf-8") <= maxBytes) {
		return { entry, payload, truncated: false };
	}
	if (typeof entry.purpose === "string" && entry.purpose.length > 0) {
		let lo = 0;
		let hi = entry.purpose.length;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			const candidate = JSON.stringify({ ...entry, purpose: entry.purpose.slice(0, mid) }, null, 2);
			if (Buffer.byteLength(candidate, "utf-8") <= maxBytes) lo = mid;
			else hi = mid - 1;
		}
		if (lo > 0) {
			const code = entry.purpose.charCodeAt(lo - 1);
			if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
		}
		const trimmedPurpose = entry.purpose.slice(0, lo);
		const normalized: RegistryEntry = { ...entry, purpose: trimmedPurpose };
		payload = JSON.stringify(normalized, null, 2);
		if (Buffer.byteLength(payload, "utf-8") <= maxBytes) {
			return { entry: normalized, payload, truncated: true };
		}
	}
	throw new Error(`Registry entry exceeds ${maxBytes} byte limit`);
}

/**
 * True only when running inside a verified container runtime (`/run/.containerenv` or
 * `/.dockerenv`) AND a non-empty `PI_COMS_CONTAINER_NAME` is present. Prevents an inherited
 * env var on a native host from bypassing `process.kill(pid, 0)` liveness probes (#1748).
 */
export function isVerifiedComsContainer(
	containerName: string | undefined = process.env.PI_COMS_CONTAINER_NAME,
	hasContainerMarker: boolean = fs.existsSync("/run/.containerenv") || fs.existsSync("/.dockerenv"),
): boolean {
	const trimmed = typeof containerName === "string" ? containerName.trim() : "";
	return hasContainerMarker && trimmed.length > 0;
}

/**
 * Synchronous liveness check for inventory rows (`/coms list`, `coms_peers`, completions, kill planning).
 * Checks heartbeat freshness first (guards against PID reuse), socket existence on POSIX, then `process.kill(pid, 0)`.
 */
export function isRegistryRowAlive(
	row: RegistryRow,
	now = Date.now(),
	platform: NodeJS.Platform = process.platform,
	inContainer = isVerifiedComsContainer(),
): boolean {
	if (typeof row.endpoint !== "string" || !row.endpoint.trim()) return false;
	// Heartbeat first: a reused pid would otherwise make a dead peer look alive. The FIRST
	// registry write has no heartbeat yet, so a just-spawned peer falls back to its start time
	// instead of vanishing for a keepalive interval.
	const fresh = isFreshHeartbeat(row.heartbeatAt, now) ||
		(!row.heartbeatAt && isFreshHeartbeat(row.startedAt, now));
	if (!fresh) return false;
	// On Windows the endpoint is a named pipe, and ws-hub:// endpoints are managed by pi-ws-server.
	if (platform !== "win32" && row.endpoint && !isWsHubEndpoint(row.endpoint) && !fs.existsSync(row.endpoint)) return false;
	if (isWsHubEndpoint(row.endpoint)) return true;
	// #1748: when the caller runs inside a rootless Podman sandbox, host/native peer PIDs live
	// in another PID namespace and cannot be probed with kill(pid, 0) — fresh heartbeat +
	// shared POSIX socket existence is authoritative.
	if (inContainer) return true;
	// #1512: containerized peers run in a separate PID namespace. Probe real hostPid when
	// known; otherwise socket existence + fresh heartbeat is authoritative (never kill(containerPid, 0)).
	if (row.hostPid && row.hostPid > 0) {
		try {
			process.kill(row.hostPid, 0);
			return true;
		} catch (err: unknown) {
			return (err as NodeJS.ErrnoException)?.code === "EPERM";
		}
	}
	if (row.container) return true;
	if (!row.pid) return true; // no pid claim: socket + heartbeat decided
	try {
		process.kill(row.pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Synchronous liveness check for a raw `RegistryEntry`,
 * sharing heartbeat, POSIX socket existence, and host/local PID liveness rules with `isRegistryRowAlive`.
 */
export function isRegistryEntryAlive(
	entry: RegistryEntry,
	now = Date.now(),
	platform: NodeJS.Platform = process.platform,
	inContainer = isVerifiedComsContainer(),
): boolean {
	if (typeof entry.endpoint !== "string" || !entry.endpoint) return false;
	return isRegistryRowAlive({
		project: "",
		name: typeof entry.name === "string" ? entry.name : "",
		pid: Number.isInteger(entry.pid) ? entry.pid : null,
		cwd: typeof entry.cwd === "string" ? entry.cwd : "",
		purpose: typeof entry.purpose === "string" ? entry.purpose : "",
		endpoint: entry.endpoint,
		busy: entry.busy === true,
		queueDepth: typeof entry.queue_depth === "number" ? entry.queue_depth : null,
		contextUsedPct: typeof entry.context_used_pct === "number" ? entry.context_used_pct : null,
		startedAt: typeof entry.started_at === "string" ? entry.started_at : null,
		heartbeatAt: typeof entry.heartbeat_at === "string" ? entry.heartbeat_at : null,
		container: typeof entry.container === "string" && entry.container.trim() ? entry.container.trim() : null,
		hostPid: typeof entry.host_pid === "number" && Number.isInteger(entry.host_pid) && entry.host_pid > 0 ? entry.host_pid : null,
	}, now, platform, inContainer);
}

/** Probe a `.ping` endpoint during startup pruning; returns `true` if the registry file should be unlinked. */
function probePingForStartupPrune(pingEndpoint: string, timeoutMs = STARTUP_PING_TIMEOUT_MS): Promise<boolean> {
	return new Promise((resolve) => {
		const sock = net.createConnection(pingEndpoint);
		let settled = false;
		const finish = (shouldUnlink: boolean) => {
			if (settled) return;
			settled = true;
			try { sock.destroy(); } catch { /* ignore */ }
			resolve(shouldUnlink);
		};
		sock.setTimeout(timeoutMs);
		sock.once("connect", () => finish(false)); // alive
		sock.once("error", (err: NodeJS.ErrnoException) => {
			// Only prune registry on definitive dead signals.
			// Never delete socket files — that's destructive and irreversible,
			// killing live peers whose ping worker may have crashed while main server is alive.
			finish(err?.code === "ECONNREFUSED" || err?.code === "ENOENT");
		});
		sock.once("timeout", () => {
			// Timeout means peer may be busy — remove registry entry only, NOT the socket file.
			// The peer's keepalive can self-heal the registry, while a deleted socket kills connectivity.
			finish(true);
		});
	});
}

export class ComsRegistry {
	readonly comsDir: string;
	private startupPruned = false;

	constructor(comsDir: string) {
		this.comsDir = comsDir;
	}

	static forCwd(cwd = process.cwd()): ComsRegistry {
		return new ComsRegistry(resolveComsDir(cwd));
	}

	projectsDir(): string {
		return path.join(this.comsDir, "projects");
	}

	socketsDir(): string {
		return path.join(this.comsDir, "sockets");
	}

	peersDir(): string {
		return path.join(this.comsDir, "peers");
	}

	historyPath(): string {
		return path.join(this.comsDir, "history.jsonl");
	}

	projectAgentsDir(project: string): string {
		return path.join(this.comsDir, "projects", project, "agents");
	}

	registryFilePath(project: string, sessionId: string): string {
		// Guard against path traversal from malformed session_id
		if (sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("..")) {
			throw new Error(`Invalid session_id: ${sessionId}`);
		}
		return path.join(this.projectAgentsDir(project), `${sessionId}.json`);
	}

	reloadQueuePath(project: string, sessionId: string): string {
		const projectDir = resolveSafeProjectDir(this.projectsDir(), project);
		if (!projectDir) {
			throw new Error(`Invalid project: ${project}`);
		}
		if (sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("..")) {
			throw new Error(`Invalid session_id: ${sessionId}`);
		}
		return path.join(projectDir, `reload-queue-${sessionId}.json`);
	}

	makeEndpoint(sessionId: string): string {
		if (process.platform === "win32") {
			return `\\\\.\\pipe\\pi-coms-${sessionId}`;
		}
		return path.join(this.socketsDir(), `${sessionId}.sock`);
	}

	ensureProjectDirs(project: string): void {
		if (!resolveSafeProjectDir(this.projectsDir(), project)) {
			throw new Error(`Invalid project: ${project}`);
		}
		const agentsDir = this.projectAgentsDir(project);
		try {
			if (fs.lstatSync(agentsDir).isSymbolicLink()) {
				throw new Error(`Invalid symlinked agents directory for project: ${project}`);
			}
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
		}
		fs.mkdirSync(agentsDir, { recursive: true });
		if (process.platform !== "win32") {
			fs.mkdirSync(this.socketsDir(), { recursive: true });
			try { fs.chmodSync(this.comsDir, 0o700); } catch { /* best-effort */ }
		}
	}

	listProjects(): string[] {
		const root = this.projectsDir();
		let rootReal: string;
		try {
			if (!fs.statSync(root).isDirectory()) return [];
			rootReal = fs.realpathSync(root);
		} catch {
			return [];
		}
		let entries: string[];
		try {
			entries = fs.readdirSync(rootReal);
		} catch {
			return [];
		}
		// Only inspect direct non-symlink children (depth 0) so sandboxed peers mounting
		// `projects/<proj>` read-write can never forge nested child projects (#1748).
		const found: string[] = [];
		for (const name of entries) {
			const full = resolveSafeProjectDir(rootReal, name);
			if (!full) continue;
			try {
				const st = fs.lstatSync(full);
				if (st.isSymbolicLink() || !st.isDirectory()) continue;
				if (path.dirname(fs.realpathSync(full)) !== rootReal) continue;
				found.push(name);
			} catch {
				continue;
			}
		}
		return found;
	}

	writeEntryAtomic(entry: RegistryEntry, project: string): string {
		if (!resolveSafeProjectDir(this.projectsDir(), project)) {
			throw new Error(`Invalid project: ${project}`);
		}
		const dir = this.projectAgentsDir(project);
		try {
			if (fs.lstatSync(dir).isSymbolicLink()) {
				throw new Error(`Invalid symlinked agents directory for project: ${project}`);
			}
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
		}
		fs.mkdirSync(dir, { recursive: true });
		if (!this.resolveContainedAgentsDir(project)) {
			throw new Error(`Uncontained project agents directory: ${project}`);
		}
		const final = this.registryFilePath(project, entry.coms_session_id);
		const tmp = `${final}.tmp`;
		const { entry: fitted, payload, truncated } = fitRegistryEntry(entry);
		if (truncated) {
			log.warn("coms_registry_entry_purpose_truncated", {
				project,
				sessionId: entry.coms_session_id,
				originalLength: entry.purpose.length,
				truncatedLength: fitted.purpose.length,
			});
		}
		fs.writeFileSync(tmp, payload);
		fs.renameSync(tmp, final);
		return final;
	}

	removeEntry(project: string, sessionId: string): void {
		try {
			fs.unlinkSync(this.registryFilePath(project, sessionId));
		} catch {
			// best-effort
		}
	}

	private resolveContainedAgentsDir(project: string): string | null {
		const projectDir = resolveContainedProjectDir(this.projectsDir(), project);
		if (!projectDir) return null;
		const agentsDir = path.join(projectDir, "agents");
		try {
			const ast = fs.lstatSync(agentsDir);
			if (ast.isSymbolicLink() || !ast.isDirectory()) return null;
			const rootReal = fs.realpathSync(this.projectsDir());
			const agentsReal = fs.realpathSync(agentsDir);
			if (!agentsReal.startsWith(rootReal + path.sep)) return null;
			return agentsDir;
		} catch {
			return null;
		}
	}

	readEntries(project: string): RegistryEntry[] {
		const dir = this.resolveContainedAgentsDir(project);
		if (!dir) return [];
		const out: RegistryEntry[] = [];
		let files: string[];
		try {
			files = fs.readdirSync(dir);
		} catch {
			return [];
		}
		for (const f of files) {
			if (!f.endsWith(".json")) continue;
			const res = readBoundedRegularJsonFile(path.join(dir, f));
			if (!res.ok) {
				log.debug("coms_registry_entry_skipped", { project, file: f, reason: res.error });
				continue;
			}
			const parsed = res.data as RegistryEntry;
			if (
				parsed &&
				typeof parsed === "object" &&
				!Array.isArray(parsed) &&
				typeof parsed.coms_session_id === "string" &&
				parsed.coms_session_id &&
				typeof parsed.name === "string" &&
				parsed.name
			) {
				out.push(parsed);
			}
		}
		return out;
	}

	readAllEntries(): RegistryEntry[] {
		const out: RegistryEntry[] = [];
		for (const project of this.listProjects()) {
			out.push(...this.readEntries(project));
		}
		return out;
	}

	/**
	 * Read PC-wide peer inventory rows across every project in this registry.
	 * Logs unreadable/corrupt JSON files instead of silently hiding them.
	 */
	readRows(): RegistryRow[] {
		const rows: RegistryRow[] = [];
		for (const project of this.listProjects()) {
			const agentsDir = this.resolveContainedAgentsDir(project);
			if (!agentsDir) continue;
			let files: string[] = [];
			try { files = fs.readdirSync(agentsDir); } catch { continue; }
			for (const file of files) {
				if (!file.endsWith(".json")) continue;
				const filePath = path.join(agentsDir, file);
				const res = readBoundedRegularJsonFile(filePath);
				if (!res.ok) {
					log.warn("coms_registry_entry_unreadable", {
						file: filePath,
						error: res.error,
					});
					continue;
				}
				const entry = res.data as Record<string, any>;
				if (!entry || typeof entry.name !== "string") continue;
				rows.push({
					project,
					name: entry.name,
					pid: Number.isInteger(entry.pid) ? entry.pid : null,
					cwd: typeof entry.cwd === "string" ? entry.cwd : "",
					purpose: typeof entry.purpose === "string" ? entry.purpose : "",
					provider: typeof entry.provider === "string" && entry.provider.trim() ? entry.provider.trim() : null,
					model: typeof entry.model === "string" ? entry.model : "",
					endpoint: typeof entry.endpoint === "string" ? entry.endpoint : "",
					busy: entry.busy === true,
					queueDepth: typeof entry.queue_depth === "number" ? entry.queue_depth : null,
					contextUsedPct: typeof entry.context_used_pct === "number" ? entry.context_used_pct : null,
					startedAt: typeof entry.started_at === "string" ? entry.started_at : null,
					heartbeatAt: typeof entry.heartbeat_at === "string" ? entry.heartbeat_at : null,
					origin: typeof entry.origin === "string" ? entry.origin : null,
					createdBy: null,
					piSessionId: typeof entry.pi_session_id === "string" ? entry.pi_session_id : null,
					// #1083: a peer that reports nothing stays null — never 0.
					workload: parseRegistryWorkload(entry.workload),
					container: typeof entry.container === "string" && entry.container.trim() ? entry.container.trim() : null,
					hostPid: Number.isInteger(entry.host_pid) && entry.host_pid > 0 ? entry.host_pid : null,
					instanceId: typeof entry.instance_id === "string" && entry.instance_id.trim() ? entry.instance_id.trim() : null,
					comsSessionId: typeof entry.coms_session_id === "string" && entry.coms_session_id.trim() ? entry.coms_session_id.trim() : null,
					explicit: entry.explicit === true,
				});
			}
		}
		return rows;
	}

	readLiveRows(now = Date.now()): RegistryRow[] {
		return this.readRows().filter((row) => isRegistryRowAlive(row, now));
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

	/**
	 * Two-phase dead-entry pruning for one project:
	 * Phase 1: fast synchronous pre-filter (missing endpoint/socket, grace period, timestamp validity).
	 * Phase 2: bounded-concurrency socket probes (max 10 concurrent to avoid EMFILE).
	 */
	async pruneDeadEntries(project: string, cwd = process.cwd()): Promise<RegistryEntry[]> {
		const entries = this.readEntries(project);

		// Phase 1: Sync pre-filter (fast — no network I/O)
		const candidates: RegistryEntry[] = [];
		const youngEntries: RegistryEntry[] = [];
		const graceMs = getSetting(cwd, "coms_entry_grace_period_ms");
		for (const entry of entries) {
			if (!entry.endpoint || typeof entry.endpoint !== "string") {
				this.removeEntry(project, entry.coms_session_id);
				continue;
			}
			if (isWsHubEndpoint(entry.endpoint)) {
				const fresh = isFreshHeartbeat(entry.heartbeat_at, Date.now()) ||
					(!entry.heartbeat_at && isFreshHeartbeat(entry.started_at, Date.now()));
				if (fresh) youngEntries.push(entry);
				else this.removeEntry(project, entry.coms_session_id);
				continue;
			}
			// On Windows, endpoints are named pipes — fs.existsSync doesn't apply
			if (process.platform !== "win32" && !fs.existsSync(entry.endpoint)) {
				this.removeEntry(project, entry.coms_session_id);
				continue;
			}
			// Skip entries younger than grace period — recently booted peers get grace period
			const entryAge = Date.now() - new Date(entry.heartbeat_at ?? entry.started_at ?? "").getTime();
			if (!Number.isNaN(entryAge) && entryAge < graceMs) {
				log.debug("prune_skip_grace", entry.name, "age_ms", entryAge);
				youngEntries.push(entry);
				continue;
			}
			// Check heartbeat/started_at structural validity (malformed = remove, missing = remove).
			// Timestamp staleness is NOT checked here — stale entries go to Phase 2 for socket probing.
			// This prevents false pruning after laptop suspend/resume when all timestamps are stale
			// but peers are still alive.
			const lastSeen = entry.heartbeat_at ?? entry.started_at;
			if (lastSeen) {
				const lastSeenMs = new Date(lastSeen).getTime();
				if (Number.isNaN(lastSeenMs)) {
					this.removeEntry(project, entry.coms_session_id);
					continue;
				}
			} else {
				this.removeEntry(project, entry.coms_session_id);
				continue;
			}
			candidates.push(entry);
		}

		// Phase 2: Parallel socket probes (capped at 10 concurrent to avoid EMFILE)
		if (candidates.length === 0) {
			log.debug("prune_complete", "checked", entries.length);
			return youngEntries;
		}
		const results: ProbeVerdict[] = [];
		for (let start = 0; start < candidates.length; start += PROBE_CONCURRENCY) {
			const batch = candidates.slice(start, start + PROBE_CONCURRENCY);
			const batchResults = await Promise.allSettled(
				batch.map((entry) => probeStaleSocket(entry.endpoint, entry.name, cwd)),
			);
			results.push(...batchResults.map((r) => (r.status === "fulfilled" ? r.value : "in_use" as const)));
		}
		const live: RegistryEntry[] = [];
		for (let i = 0; i < candidates.length; i++) {
			if (results[i] === "stale") {
				const entry = candidates[i]!;
				this.removeEntry(project, entry.coms_session_id);
				// Do NOT delete socket files — they belong to the peer process.
			} else {
				live.push(candidates[i]!);
			}
		}
		log.debug("prune_complete", "checked", entries.length);
		return [...live, ...youngEntries];
	}

	async pruneDeadEntriesAllProjects(cwd = process.cwd()): Promise<RegistryEntry[]> {
		const out: RegistryEntry[] = [];
		for (const project of this.listProjects()) {
			out.push(...await this.pruneDeadEntries(project, cwd));
		}
		return out;
	}

	/**
	 * Resolve `endpoint` strictly inside `this.socketsDir()` (no path traversal or symlink escape).
	 * On Windows, permits only `\\.\pipe\pi-coms-<id>` named pipes. Returns the canonical endpoint
	 * path or `null` if the endpoint is forged/outside `socketsDir()`.
	 */
	resolveContainedSocketEndpoint(endpoint: string, platform: NodeJS.Platform = process.platform): string | null {
		if (typeof endpoint !== "string" || !endpoint || endpoint.includes("\0")) return null;
		if (platform === "win32") {
			return /^\\\\\.\\pipe\\pi-coms-[^\\/\0]+$/.test(endpoint) ? endpoint : null;
		}
		const socketsDir = this.socketsDir();
		const socketsResolved = path.resolve(socketsDir);
		let socketsReal: string;
		try {
			if (!fs.statSync(socketsResolved).isDirectory()) return null;
			socketsReal = fs.realpathSync(socketsResolved);
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
			try {
				socketsReal = path.join(fs.realpathSync(this.comsDir), "sockets");
			} catch {
				socketsReal = socketsResolved;
			}
		}
		const resolvedEp = path.resolve(endpoint);
		const epDir = path.dirname(resolvedEp);
		const base = path.basename(resolvedEp);
		if (!base || base === "." || base === ".." || !base.endsWith(".sock") || base.includes("/") || base.includes("\\")) {
			return null;
		}
		let epDirReal: string;
		try {
			epDirReal = fs.realpathSync(epDir);
		} catch {
			epDirReal = epDir;
		}
		if (epDirReal !== socketsReal && epDir !== socketsResolved && epDir !== socketsReal) return null;
		const canonical = path.join(socketsReal, base);
		// Reject symlinks at the socket or its `.ping` sibling so probing never escapes `socketsDir()`.
		for (const candidate of [canonical, `${canonical}.ping`]) {
			try {
				if (fs.lstatSync(candidate).isSymbolicLink()) return null;
			} catch { /* ENOENT is fine */ }
		}
		return canonical;
	}

	/**
	 * Re-verify directory containment and `dev`/`ino` identity immediately before unlinking a
	 * registry `.json` file so TOCTOU symlink/file swaps never unlink unintended targets (#1748).
	 * On Linux, pins the `agents` directory via `O_DIRECTORY | O_NOFOLLOW` and operates through
	 * `/proc/self/fd/<fd>/<name>` so replacing the parent `agents` entry mid-flight cannot redirect unlink.
	 */
	unlinkContainedEntryIfUnchanged(
		project: string,
		fileName: string,
		expectedDev: number,
		expectedIno: number,
	): boolean {
		if (
			!fileName ||
			fileName === "." ||
			fileName === ".." ||
			fileName.includes("/") ||
			fileName.includes("\\") ||
			fileName.includes("\0")
		) {
			return false;
		}
		const agentsDir = this.resolveContainedAgentsDir(project);
		if (!agentsDir) return false;
		if (process.platform === "linux" && fs.existsSync("/proc/self/fd")) {
			let dirFd: number | null = null;
			try {
				const dirFlags =
					fs.constants.O_RDONLY |
					(fs.constants.O_DIRECTORY ?? 0) |
					(fs.constants.O_NOFOLLOW ?? 0);
				dirFd = fs.openSync(agentsDir, dirFlags);
				const rootReal = fs.realpathSync(this.projectsDir());
				const pinnedDirReal = fs.realpathSync(`/proc/self/fd/${dirFd}`);
				if (!pinnedDirReal.startsWith(rootReal + path.sep)) {
					log.debug("startup_prune_unlink_dir_escaped", { project, file: fileName });
					return false;
				}
				const pinnedFile = `/proc/self/fd/${dirFd}/${fileName}`;
				const st = fs.lstatSync(pinnedFile);
				if (st.isSymbolicLink() || !st.isFile() || st.dev !== expectedDev || st.ino !== expectedIno) {
					log.debug("startup_prune_unlink_identity_mismatch", { project, file: fileName });
					return false;
				}
				fs.unlinkSync(pinnedFile);
				return true;
			} catch {
				return false;
			} finally {
				if (dirFd !== null) {
					try { fs.closeSync(dirFd); } catch { /* ignore */ }
				}
			}
		}
		const fp = path.join(agentsDir, fileName);
		try {
			const st = fs.lstatSync(fp);
			if (st.isSymbolicLink() || !st.isFile() || st.dev !== expectedDev || st.ino !== expectedIno) {
				log.debug("startup_prune_unlink_identity_mismatch", { project, file: fileName });
				return false;
			}
			fs.unlinkSync(fp);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Startup registry & orphan-socket cleanup (replaces module-global `pruneStaleRegistry`).
	 * Uses contained directory checks, non-blocking bounded regular-file reads (never blocking on
	 * FIFOs or traversing symlinked `agents/`), `socketsDir()` endpoint validation, and `dev`/`ino`
	 * verification before every `unlinkSync`.
	 */
	async pruneStaleStartup(options?: { inContainer?: boolean }): Promise<void> {
		const inContainer = options?.inContainer ?? isVerifiedComsContainer();
		const projects = this.listProjects();
		const allEndpoints = new Set<string>();
		const probeTasks: Array<() => Promise<void>> = [];
		// Track whether every regular registry record was readable; if any oversized/unreadable
		// regular file was skipped, we cannot prove an unreferenced socket is orphaned (#1748).
		let registryScanComplete = true;

		for (const proj of projects) {
			const agentsDir = this.resolveContainedAgentsDir(proj);
			if (!agentsDir) continue;
			let files: string[];
			try {
				files = fs.readdirSync(agentsDir);
			} catch {
				registryScanComplete = false;
				continue;
			}
			for (const file of files) {
				if (!file.endsWith(".json")) continue;
				const fp = path.join(agentsDir, file);
				const res = readBoundedRegularJsonFile(fp);
				if (!res.ok) {
					if (res.reason === "syntax_error" && typeof res.dev === "number" && typeof res.ino === "number") {
						this.unlinkContainedEntryIfUnchanged(proj, file, res.dev, res.ino);
					} else {
						if (res.reason === "file_too_large" || res.reason === "io_error") {
							registryScanComplete = false;
						}
						// Never unlink non-regular files (FIFOs, dirs), symlinks, oversized files, or I/O errors.
						log.debug("startup_prune_entry_skipped", { project: proj, file, reason: res.reason });
					}
					continue;
				}
				const data = res.data as Record<string, unknown> | null;
				if (!data || typeof data !== "object" || Array.isArray(data)) {
					this.unlinkContainedEntryIfUnchanged(proj, file, res.dev, res.ino);
					continue;
				}
				if (typeof data.pid !== "number") {
					this.unlinkContainedEntryIfUnchanged(proj, file, res.dev, res.ino);
					continue;
				}
				const rawEndpoint = data.endpoint;
				if (typeof rawEndpoint !== "string" || !rawEndpoint) {
					this.unlinkContainedEntryIfUnchanged(proj, file, res.dev, res.ino);
					continue;
				}
				const containedEndpoint = this.resolveContainedSocketEndpoint(rawEndpoint);
				if (!containedEndpoint) {
					log.warn("startup_prune_forged_endpoint_skipped", { project: proj, file });
					continue;
				}
				if (process.platform !== "win32" && !fs.existsSync(containedEndpoint)) {
					this.unlinkContainedEntryIfUnchanged(proj, file, res.dev, res.ino);
					continue;
				}
				allEndpoints.add(containedEndpoint);
				const pingEndpoint = `${containedEndpoint}.ping`;
				const expectedDev = res.dev;
				const expectedIno = res.ino;
				probeTasks.push(async () => {
					// Re-check symlink containment right before probing .ping.
					if (!this.resolveContainedSocketEndpoint(containedEndpoint)) return;
					const shouldUnlink = await probePingForStartupPrune(pingEndpoint);
					if (!shouldUnlink) return;
					// Re-check symlink containment right before fallback main-socket probe (#1748).
					if (!this.resolveContainedSocketEndpoint(containedEndpoint)) return;
					// A just-booted peer's main socket is already listening while its ping worker thread starts up.
					if (await probeAlive(containedEndpoint, STARTUP_PING_TIMEOUT_MS)) return;
					this.unlinkContainedEntryIfUnchanged(proj, file, expectedDev, expectedIno);
				});
			}
		}

		// Cleanup orphan sockets (no matching contained registry entry).
		// Skip inside a verified Podman container or whenever any regular registry file was
		// skipped (e.g. oversized legacy record or I/O error) so live peers never lose sockets (#1748).
		const socketsDir = this.socketsDir();
		let socketsReal: string | null = null;
		if (!inContainer && registryScanComplete) {
			try {
				if (fs.statSync(socketsDir).isDirectory()) {
					socketsReal = fs.realpathSync(socketsDir);
				}
			} catch { /* no socketsDir */ }
		}
		if (socketsReal) {
			try {
				const orphanCandidates: Array<{ sp: string; parentEndpoint: string; dev: number; ino: number }> = [];
				for (const sf of fs.readdirSync(socketsReal)) {
					if (!sf.endsWith(".sock") && !sf.endsWith(".sock.ping")) continue;
					const sp = path.join(socketsReal, sf);
					let st: fs.Stats;
					try {
						st = fs.lstatSync(sp);
					} catch {
						continue;
					}
					if (st.isSymbolicLink() || st.isDirectory()) continue;
					const parentEndpoint = sf.endsWith(".sock.ping") ? sp.slice(0, -5) : sp;
					if (!allEndpoints.has(parentEndpoint)) {
						orphanCandidates.push({ sp, parentEndpoint, dev: st.dev, ino: st.ino });
					}
				}
				if (orphanCandidates.length > 0) {
					// One fresh contained registry scan across all orphan candidates so concurrently
					// registered peers survive without blocking on FIFOs or following symlinks.
					for (const p of this.listProjects()) {
						const ad = this.resolveContainedAgentsDir(p);
						if (!ad) continue;
						let files: string[];
						try {
							files = fs.readdirSync(ad);
						} catch {
							registryScanComplete = false;
							continue;
						}
						for (const f of files) {
							if (!f.endsWith(".json")) continue;
							const r = readBoundedRegularJsonFile(path.join(ad, f));
							if (!r.ok) {
								if (r.reason === "file_too_large" || r.reason === "io_error") {
									registryScanComplete = false;
								}
								continue;
							}
							if (!r.data || typeof r.data !== "object" || Array.isArray(r.data)) continue;
							const ep = (r.data as Record<string, unknown>).endpoint;
							if (typeof ep === "string" && ep) {
								const containedEp = this.resolveContainedSocketEndpoint(ep);
								if (containedEp) allEndpoints.add(containedEp);
							}
						}
					}
					if (registryScanComplete) {
						// Only unlink an orphan socket when a strict probe confirms BOTH the main socket
						// and any existing `.ping` sibling are definitively dead (#1748).
						const orphanParentDead = new Map<string, boolean>();
						const parentsToProbe = [...new Set(
							orphanCandidates
								.filter((c) => !allEndpoints.has(c.parentEndpoint))
								.map((c) => c.parentEndpoint),
						)];
						for (let i = 0; i < parentsToProbe.length; i += PROBE_CONCURRENCY) {
							await Promise.allSettled(
								parentsToProbe.slice(i, i + PROBE_CONCURRENCY).map(async (parentEp) => {
									const safeParent = this.resolveContainedSocketEndpoint(parentEp);
									if (!safeParent) {
										orphanParentDead.set(parentEp, false);
										return;
									}
									const mainDead = await probeSocketDefinitivelyDead(safeParent, STARTUP_PING_TIMEOUT_MS);
									if (!mainDead) {
										orphanParentDead.set(parentEp, false);
										return;
									}
									const pingPath = `${safeParent}.ping`;
									if (fs.existsSync(pingPath)) {
										const pingDead = await probeSocketDefinitivelyDead(pingPath, STARTUP_PING_TIMEOUT_MS);
										orphanParentDead.set(parentEp, pingDead);
										return;
									}
									orphanParentDead.set(parentEp, true);
								}),
							);
						}
						for (const { sp, parentEndpoint, dev, ino } of orphanCandidates) {
							if (allEndpoints.has(parentEndpoint)) continue;
							if (orphanParentDead.get(parentEndpoint) !== true) continue;
							try {
								const st = fs.lstatSync(sp);
								if (!st.isSymbolicLink() && !st.isDirectory() && st.dev === dev && st.ino === ino) {
									fs.unlinkSync(sp);
								}
							} catch { /* ignore */ }
						}
					}
				}
			} catch {
				/* ignore */
			}
		}

		for (let i = 0; i < probeTasks.length; i += PROBE_CONCURRENCY) {
			await Promise.allSettled(probeTasks.slice(i, i + PROBE_CONCURRENCY).map((fn) => fn()));
		}
		log.debug("startup_prune_complete", { comsDir: this.comsDir, probed: probeTasks.length });
	}

	/**
	 * Schedule startup stale registry pruning non-blockingly, at most once per `ComsRegistry` instance.
	 */
	scheduleStartupPrune(): void {
		if (this.startupPruned) return;
		this.startupPruned = true;
		setImmediate(() => {
			void this.pruneStaleStartup().catch((err: unknown) => {
				log.warn("startup_prune_failed", {
					comsDir: this.comsDir,
					error: err instanceof Error ? err.message : String(err),
				});
			});
		});
	}
}

/**
 * Query live COMS peers from `pi-ws-server` (`GET /api/coms/peers`).
 * Returns `null` when `pi-ws-server` is unavailable or unreachable so callers can
 * fall back to local filesystem registry rows cleanly.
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
								...(typeof p.task_store_path === "string" ? { task_store_path: p.task_store_path } : {}),
								...(typeof p.origin === "string" ? { origin: p.origin } : {}),
								...(typeof p.container === "string" ? { container: p.container } : {}),
								...(Number.isInteger(p.host_pid) ? { host_pid: p.host_pid } : {}),
								...(typeof p.instance_id === "string" ? { instance_id: p.instance_id } : {}),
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
		req.on("socket", (sock) => sock.unref?.());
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
		explicit: entry.explicit === true,
	}));
}
