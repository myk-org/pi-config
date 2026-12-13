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
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { getSetting } from "../orchestrator/project-settings.js";
import { createLogger } from "../shared/logger.js";
import { isFreshHeartbeat, type RegistryRow } from "./coms-registry-core.js";
import type { PeerWorkloadCounts } from "./coms-workload.js";

const log = createLogger("coms");

const PROBE_CONCURRENCY = 10;
const STARTUP_PING_TIMEOUT_MS = 500;
const MAX_REGISTRY_ENTRY_BYTES = 64 * 1024;
const MAX_PROJECT_DEPTH = 6;

export type ProbeVerdict = "in_use" | "stale";

export interface RegistryEntry {
	/** Entry point that activated coms: `tool`, `slash`, `cli` (or legacy `user`/`agent`). */
	origin?: string | null;
	coms_session_id: string;
	name: string;
	purpose: string;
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
 * Validate a project namespace string (flat or contained nested segments like `team/repo`).
 * Rejects empty strings, NUL bytes, backslashes, leading/trailing slashes, `.`/`..`,
 * excessive nesting, or any non-leading `agents` segment (which collides with a parent
 * project's peer-record `agents/` directory). A top-level `agents` project is allowed.
 */
export function isValidProjectNamespace(project: string): boolean {
	if (!project || project.includes("\0") || project.includes("\\")) return false;
	if (project.startsWith("/") || project.endsWith("/")) return false;
	const segments = project.split("/");
	if (segments.length > MAX_PROJECT_DEPTH + 1) return false;
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i];
		if (!seg || seg === "." || seg === "..") return false;
		if (i > 0 && seg === "agents") return false;
	}
	return true;
}

/**
 * Resolve an existing project directory strictly contained inside `projectsDir` without
 * following symlinks beneath `projectsDir` (an operator-relocated symlink at `projectsDir`
 * itself is permitted). Rejects child namespaces nested beneath an existing project directory
 * (one that already has an `agents/` dir) so sandboxed peers cannot forge sibling/child projects.
 * Returns `null` if invalid, absent, symlinked, non-directory, or outside `projectsDir`.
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
	const segments = project.split("/");
	let current = rootReal;
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i];
		current = path.join(current, seg);
		try {
			const st = fs.lstatSync(current);
			if (st.isSymbolicLink() || !st.isDirectory()) return null;
		} catch {
			return null;
		}
		// Never descend into a strict ancestor that is already a leaf project directory
		// (prevents a sandboxed peer mounting `projects/<proj>` from forging `projects/<proj>/<sub>`).
		if (i < segments.length - 1) {
			try {
				const ast = fs.lstatSync(path.join(current, "agents"));
				if (!ast.isSymbolicLink() && ast.isDirectory()) return null;
			} catch { /* ancestor is a namespace container, not a leaf project */ }
		}
	}
	try {
		const real = fs.realpathSync(current);
		if (real === rootReal || !real.startsWith(rootReal + path.sep)) return null;
	} catch {
		return null;
	}
	return current;
}

/**
 * Read and JSON-parse a regular, non-symlink, size-bounded file without blocking on FIFOs/devices.
 * Uses `O_NOFOLLOW | O_NONBLOCK` where supported plus `fstatSync().isFile()` and bounded `readSync`.
 */
export function readBoundedRegularJsonFile(
	filePath: string,
	maxBytes = MAX_REGISTRY_ENTRY_BYTES,
): { ok: true; data: unknown } | { ok: false; error: string; code?: string } {
	let fd: number | null = null;
	try {
		// Pre-check lstat so platforms without O_NOFOLLOW (e.g. Windows) still reject symlinks.
		const lst = fs.lstatSync(filePath);
		if (lst.isSymbolicLink()) return { ok: false, error: "symlink_not_allowed" };
		if (!lst.isFile()) return { ok: false, error: "not_regular_file" };
		const flags =
			fs.constants.O_RDONLY |
			(fs.constants.O_NOFOLLOW ?? 0) |
			(fs.constants.O_NONBLOCK ?? 0);
		fd = fs.openSync(filePath, flags);
		const st = fs.fstatSync(fd);
		if (!st.isFile()) return { ok: false, error: "not_regular_file" };
		if (st.size > maxBytes) return { ok: false, error: "file_too_large" };
		const buf = Buffer.allocUnsafe(maxBytes + 1);
		let total = 0;
		while (total <= maxBytes) {
			const n = fs.readSync(fd, buf, total, buf.length - total, null);
			if (n === 0) break;
			total += n;
			if (total > maxBytes) return { ok: false, error: "file_too_large" };
		}
		const data = JSON.parse(buf.subarray(0, total).toString("utf-8"));
		return { ok: true, data };
	} catch (error: unknown) {
		const code = typeof (error as NodeJS.ErrnoException)?.code === "string"
			? (error as NodeJS.ErrnoException).code
			: undefined;
		return { ok: false, error: error instanceof Error ? error.message : String(error), code };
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
 * Fit a `RegistryEntry` within `MAX_REGISTRY_ENTRY_BYTES` by UTF-8/surrogate-safe truncation
 * of `purpose` when needed. Throws if the entry still exceeds the byte limit after truncation.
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
	// Heartbeat first: a reused pid would otherwise make a dead peer look alive. The FIRST
	// registry write has no heartbeat yet, so a just-spawned peer falls back to its start time
	// instead of vanishing for a keepalive interval.
	const fresh = isFreshHeartbeat(row.heartbeatAt, now) ||
		(!row.heartbeatAt && isFreshHeartbeat(row.startedAt, now));
	if (!fresh) return false;
	// On Windows the endpoint is a named pipe, which fs.existsSync cannot see.
	if (platform !== "win32" && row.endpoint && !fs.existsSync(row.endpoint)) return false;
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
 * Synchronous liveness check for a raw `RegistryEntry` (used by `coms_list`),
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
		fs.mkdirSync(this.projectAgentsDir(project), { recursive: true });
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
		const found: string[] = [];
		const walk = (dir: string, relPrefix: string, depth: number): void => {
			let entries: string[];
			try {
				entries = fs.readdirSync(dir);
			} catch {
				return;
			}
			for (const name of entries) {
				const full = path.join(dir, name);
				let st: fs.Stats;
				try {
					st = fs.lstatSync(full);
				} catch {
					continue;
				}
				if (st.isSymbolicLink() || !st.isDirectory()) continue;
				try {
					const real = fs.realpathSync(full);
					if (real === rootReal || !real.startsWith(rootReal + path.sep)) continue;
				} catch {
					continue;
				}
				// Inside a namespace (depth > 0), `agents` is reserved for peer-record storage.
				if (depth > 0 && name === "agents") continue;
				const agentsPath = path.join(full, "agents");
				let hasAgentsDir = false;
				try {
					const ast = fs.lstatSync(agentsPath);
					hasAgentsDir = !ast.isSymbolicLink() && ast.isDirectory();
				} catch { /* no agents dir */ }
				const rel = relPrefix ? `${relPrefix}/${name}` : name;
				if (hasAgentsDir) {
					found.push(rel);
					// Stop at leaf project dirs so a sandboxed peer mounting `projects/<proj>`
					// cannot forge nested child projects inside its writable project directory.
					continue;
				}
				if (depth < MAX_PROJECT_DEPTH) {
					const before = found.length;
					walk(full, rel, depth + 1);
					// Preserve legacy behavior: keep empty top-level project dirs without nested projects.
					if (depth === 0 && found.length === before) {
						found.push(rel);
					}
				}
			}
		};
		walk(rootReal, "", 0);
		return found;
	}

	writeEntryAtomic(entry: RegistryEntry, project: string): string {
		const dir = this.projectAgentsDir(project);
		fs.mkdirSync(dir, { recursive: true });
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
	 * Startup registry & orphan-socket cleanup (replaces module-global `pruneStaleRegistry`).
	 * Removes entries with missing pid/endpoint/socket or dead `.ping` socket, and removes
	 * orphan `.sock` / `.sock.ping` files that have no matching registry entry after a fresh rescan.
	 */
	async pruneStaleStartup(): Promise<void> {
		const projectsDir = this.projectsDir();
		if (!fs.existsSync(projectsDir)) return;
		let dirs: string[];
		try { dirs = fs.readdirSync(projectsDir); } catch { return; }

		const allEndpoints = new Set<string>();
		const probeTasks: Array<Promise<void>> = [];

		for (const proj of dirs) {
			try {
				const projDir = path.join(projectsDir, proj);
				if (!fs.lstatSync(projDir).isDirectory()) continue;
				const agentsDir = path.join(projDir, "agents");
				if (!fs.existsSync(agentsDir)) continue;
				for (const file of fs.readdirSync(agentsDir)) {
					if (!file.endsWith(".json")) continue;
					const fp = path.join(agentsDir, file);
					try {
						const data = JSON.parse(fs.readFileSync(fp, "utf-8"));
						if (typeof data?.pid !== "number") {
							try { fs.unlinkSync(fp); } catch { /* ignore */ }
							continue;
						}
						const endpoint = data?.endpoint;
						if (typeof endpoint !== "string" || !endpoint) {
							try { fs.unlinkSync(fp); } catch { /* ignore */ }
							continue;
						}
						if (process.platform !== "win32" && !fs.existsSync(endpoint)) {
							try { fs.unlinkSync(fp); } catch { /* ignore */ }
							continue;
						}
						allEndpoints.add(endpoint);
						const pingEndpoint = `${endpoint}.ping`;
						probeTasks.push(
							probePingForStartupPrune(pingEndpoint).then(async (shouldUnlink) => {
								if (!shouldUnlink) return;
								// A just-booted peer's main socket is already listening while its ping worker thread starts up.
								if (await probeAlive(endpoint, STARTUP_PING_TIMEOUT_MS)) return;
								try { fs.unlinkSync(fp); } catch { /* ignore */ }
							}),
						);
					} catch (e: unknown) {
						const code = (e as NodeJS.ErrnoException)?.code;
						if (code === "ESRCH" || e instanceof SyntaxError) {
							try { fs.unlinkSync(fp); } catch { /* ignore */ }
						}
					}
				}
			} catch {
				/* skip unreadable project directory */
			}
		}

		// Cleanup orphan sockets (no matching registry entry)
		const socketsDir = this.socketsDir();
		if (fs.existsSync(socketsDir)) {
			try {
				const orphanCandidates: Array<{ sp: string; parentEndpoint: string }> = [];
				for (const sf of fs.readdirSync(socketsDir)) {
					if (!sf.endsWith(".sock") && !sf.endsWith(".sock.ping")) continue;
					const sp = path.join(socketsDir, sf);
					const parentEndpoint = sf.endsWith(".sock.ping") ? sp.slice(0, -5) : sp;
					if (!allEndpoints.has(parentEndpoint)) {
						orphanCandidates.push({ sp, parentEndpoint });
					}
				}
				if (orphanCandidates.length > 0) {
					// One fresh registry scan across all orphan candidates so concurrently registered peers survive
					// without rescanning once per orphan socket.
					let currentDirs: string[] = [];
					try { currentDirs = fs.readdirSync(projectsDir); } catch { /* ignore */ }
					for (const p of currentDirs) {
						try {
							const pd = path.join(projectsDir, p);
							if (!fs.lstatSync(pd).isDirectory()) continue;
							const ad = path.join(pd, "agents");
							if (!fs.existsSync(ad)) continue;
							for (const f of fs.readdirSync(ad)) {
								if (!f.endsWith(".json")) continue;
								try {
									const d = JSON.parse(fs.readFileSync(path.join(ad, f), "utf-8"));
									if (typeof d?.endpoint === "string" && d.endpoint) {
										allEndpoints.add(d.endpoint);
									}
								} catch { /* ignore */ }
							}
						} catch { /* ignore */ }
					}
					for (const { sp, parentEndpoint } of orphanCandidates) {
						if (!allEndpoints.has(parentEndpoint)) {
							try { fs.unlinkSync(sp); } catch { /* ignore */ }
						}
					}
				}
			} catch {
				/* ignore */
			}
		}

		if (probeTasks.length > 0) {
			await Promise.allSettled(probeTasks);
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
