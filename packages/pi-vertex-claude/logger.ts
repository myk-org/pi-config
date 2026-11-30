/**
 * Package-local logger for npm installs. Never console.* (leaks into pi chat).
 * Writes ~/.pi/logs/<name>/<session-id>.log
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface Logger {
	debug(...args: unknown[]): void;
	info(...args: unknown[]): void;
	warn(...args: unknown[]): void;
	error(...args: unknown[]): void;
	isDebugEnabled(): boolean;
}

const LEVEL_ORDER: Record<string, number> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
};

/** Collapse CR/LF so one emit call = one physical log line. */
export function oneLine(text: string): string {
	return text.replace(/\r\n|\r|\n/g, "\\n");
}

function fmt(args: unknown[]): string {
	return args
		.map((a) => {
			if (typeof a === "string") return oneLine(a);
			try {
				return oneLine(JSON.stringify(a));
			} catch {
				return oneLine(String(a));
			}
		})
		.join(" ");
}

export function sanitizeLogSegment(value: string): string {
	const safe = value.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+$/, "_");
	return safe || "_";
}

function sessionId(): string {
	return (
		process.env.__PI_CONFIG_SESSION_ID ||
		(globalThis as { __piConfigSessionId?: string }).__piConfigSessionId ||
		process.env.PI_SESSION_ID ||
		"unknown"
	);
}

function isDebugEnabledForKeys(envName: string, hyphenated: string): boolean {
	const min = (process.env[envName] || process.env[hyphenated] || process.env.PI_LOG || "info").trim().toLowerCase();
	if (min === "off") return false;
	return (LEVEL_ORDER[min] ?? LEVEL_ORDER.info) <= LEVEL_ORDER.debug;
}

export function isDebugEnabled(name: string): boolean {
	const safeName = sanitizeLogSegment(name);
	return isDebugEnabledForKeys(
		`PI_LOG_${safeName.replace(/[-.]/g, "_").toUpperCase()}`,
		`PI_LOG_${safeName.toUpperCase()}`,
	);
}

const testLogRootsToClean = new Set<string>();
let testLogCleanupRegistered = false;
const reapedParents = new Set<string>();
const ensuredTestRoots = new Set<string>();
const validatedBaseDirs = new Map<string, string>();
const TEST_LOGS_TOKEN = randomBytes(8).toString("hex");
const TEST_LOGS_DIR_PATTERN = /^pi-vertex-claude-test-logs-(\d+)-[0-9a-f]{16}$/;

function cleanupTestLogDirs(): void {
	for (const target of testLogRootsToClean) {
		try {
			rmSync(target, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
}

function registerTestLogCleanup(dir: string): void {
	testLogRootsToClean.add(dir);
	if (testLogCleanupRegistered) return;
	testLogCleanupRegistered = true;
	process.once("exit", cleanupTestLogDirs);
	for (const [signal, code] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) {
		process.once(signal, () => {
			cleanupTestLogDirs();
			if (process.listenerCount(signal) === 0) {
				process.exit(128 + code);
			}
		});
	}
}

function reapDeadTestLogDirs(parentDir: string): void {
	if (reapedParents.has(parentDir)) return;
	reapedParents.add(parentDir);
	let entries: string[];
	try {
		entries = readdirSync(parentDir);
	} catch {
		return;
	}
	const myUid = typeof process.getuid === "function" ? process.getuid() : null;
	for (const name of entries) {
		const match = TEST_LOGS_DIR_PATTERN.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
		try {
			process.kill(pid, 0);
			continue;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") continue;
		}
		const candidate = join(parentDir, name);
		try {
			const st = lstatSync(candidate);
			if (st.isSymbolicLink() || !st.isDirectory()) continue;
			if (myUid !== null && st.uid !== myUid) continue;
			rmSync(candidate, { recursive: true, force: true });
		} catch {
			// already gone or raced
		}
	}
}

function isOwnedRealDir(dir: string): boolean {
	try {
		const st = lstatSync(dir);
		const myUid = typeof process.getuid === "function" ? process.getuid() : null;
		return !st.isSymbolicLink() && st.isDirectory() && (myUid === null || st.uid === myUid);
	} catch {
		return false;
	}
}

function getTestLogsParentDir(): string {
	// Place each process's own private log root directly under the shared test base
	// (`PI_TEST_TMP_BASE` or `<tmpdir>/pi-config-tests`), NEVER inside a parent's `run-<ppid>`
	// directory, so a parent exiting cannot delete a still-running child's active log dir.
	const baseCandidate = process.env.PI_TEST_TMP_BASE || join(INITIAL_TMPDIR, "pi-config-tests");
	const cached = validatedBaseDirs.get(baseCandidate);
	if (cached !== undefined) return cached;
	if (isInsideTempTree(baseCandidate)) {
		const resolved = nearestRealPath(baseCandidate);
		if (!existsSync(resolved)) {
			return resolved;
		}
		if (isOwnedRealDir(resolved)) {
			validatedBaseDirs.set(baseCandidate, resolved);
			return resolved;
		}
	}
	return INITIAL_TMPDIR;
}

function ensurePrivateTestLogsRoot(testRoot: string, force = false): void {
	if (!force && ensuredTestRoots.has(testRoot)) return;
	if (force) validatedBaseDirs.clear();
	const parentDir = dirname(testRoot);
	if (parentDir !== INITIAL_TMPDIR) {
		if (!isInsideTempTree(parentDir)) {
			throw new Error(`Refusing test log parent outside temp tree: ${parentDir}`);
		}
		if (!existsSync(parentDir)) {
			mkdirSync(parentDir, { recursive: true, mode: 0o700 });
		}
		if (!isOwnedRealDir(parentDir) || !isInsideTempTree(parentDir)) {
			throw new Error(`Refusing unsafe test log parent directory: ${parentDir}`);
		}
	}
	reapDeadTestLogDirs(INITIAL_TMPDIR);
	reapDeadTestLogDirs(parentDir);
	registerTestLogCleanup(testRoot);
	try {
		mkdirSync(testRoot, { mode: 0o700 });
		if (process.platform !== "win32") {
			try {
				chmodSync(testRoot, 0o700);
			} catch {
				// best effort
			}
		}
		ensuredTestRoots.add(testRoot);
		return;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
	}
	if (!isOwnedRealDir(testRoot)) {
		throw new Error(`Refusing unsafe test log directory: ${testRoot}`);
	}
	ensuredTestRoots.add(testRoot);
}

function nearestRealPath(target: string): string {
	const absolute = resolve(target);
	const tail: string[] = [];
	let current = absolute;
	for (;;) {
		try {
			const real = realpathSync(current);
			return tail.length > 0 ? join(real, ...tail.reverse()) : real;
		} catch {
			const parent = dirname(current);
			if (parent === current) return absolute;
			tail.push(basename(current));
			current = parent;
		}
	}
}

const INITIAL_TMPDIR = nearestRealPath(tmpdir());

function isInsideTempTree(targetPath: string): boolean {
	const target = nearestRealPath(targetPath);
	if (target === INITIAL_TMPDIR || target.startsWith(INITIAL_TMPDIR + sep)) return true;
	const current = nearestRealPath(tmpdir());
	return target === current || target.startsWith(current + sep);
}

function getTestLogsRoot(): string {
	return join(getTestLogsParentDir(), `pi-vertex-claude-test-logs-${process.pid}-${TEST_LOGS_TOKEN}`);
}

/** Resolve the per-logger directory dynamically so test home overrides and test-runner guards take effect. */
export function getVertexLogDir(name: string): string {
	const safeName = sanitizeLogSegment(name);
	const home = homedir();
	const inTestRunner = process.env.NODE_TEST_CONTEXT !== undefined || process.env.VITEST !== undefined;
	if (inTestRunner && process.env.PI_TEST_ALLOW_REAL_LOGS !== "1" && !isInsideTempTree(home)) {
		return join(getTestLogsRoot(), safeName);
	}
	return join(home, ".pi", "logs", safeName);
}

export function createLogger(name: string): Logger {
	const safeName = sanitizeLogSegment(name);
	const envName = `PI_LOG_${safeName.replace(/[-.]/g, "_").toUpperCase()}`;
	const hyphenated = `PI_LOG_${safeName.toUpperCase()}`;
	let failed = false;
	const emit = (level: string, args: unknown[]) => {
		if (failed) return;
		try {
			const dir = getVertexLogDir(safeName);
			const testRoot = getTestLogsRoot();
			const isUnderTestRoot = dir === testRoot || dir.startsWith(testRoot + sep);
			if (isUnderTestRoot) {
				ensurePrivateTestLogsRoot(testRoot);
			}
			const safeSid = sanitizeLogSegment(sessionId());
			const filePath = join(dir, `${safeSid}.log`);
			const line = `${new Date().toISOString()} ${level} ${fmt(args)}\n`;
			try {
				appendFileSync(filePath, line);
			} catch (err: any) {
				if (err?.code !== "ENOENT") throw err;
				if (isUnderTestRoot && !existsSync(testRoot)) ensurePrivateTestLogsRoot(testRoot, true);
				mkdirSync(dir, { recursive: true });
				appendFileSync(filePath, line);
			}
		} catch (err) {
			failed = true;
			try {
				process.stderr.write(`pi-vertex-claude logger write failed name=${name} err=${String(err)}\n`);
			} catch {
				// Diagnostic must never throw.
			}
		}
	};
	return {
		debug(...args: unknown[]) {
			if (!isDebugEnabledForKeys(envName, hyphenated)) return;
			emit("debug", args);
		},
		info(...args: unknown[]) {
			emit("info", args);
		},
		warn(...args: unknown[]) {
			emit("warn", args);
		},
		error(...args: unknown[]) {
			emit("error", args);
		},
		isDebugEnabled() {
			return isDebugEnabledForKeys(envName, hyphenated);
		},
	};
}
