/**
 * Process-env isolation helpers for Node/TS unit tests.
 *
 * Prevents test subprocesses and in-process COMS tests from inheriting real host
 * git config (`commit.gpgsign`, `log.abbrevCommit`, `core.excludesfile`, `core.hooksPath`),
 * host XDG directories, live Podman `PI_COMS_CONTAINER_NAME` / `PI_COMS_DIR`, or ambient
 * `QODO_HOME` / `PI_LOG*` / `DISCORD_BOT_TOKEN` values.
 */
import path from "node:path";
import { normalizeTmpEnv, TEST_RUN_ROOT, TEST_TMP_BASE } from "./temp-dirs.js";

function mergeGitCeilingDirectories(existing: string | undefined, extraDirs: string[]): string {
	const entries = new Set((existing ?? "").split(path.delimiter).filter(Boolean));
	for (const dir of extraDirs) {
		if (dir) entries.add(dir);
	}
	return Array.from(entries).join(path.delimiter);
}

const GIT_OVERRIDE_KEYS = [
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_PARAMETERS",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_PREFIX",
] as const;

const CHILD_STRIP_KEYS = [
	"QODO_HOME",
	"PI_AGENT_DIR",
	"PI_CODING_AGENT_DIR",
	"PI_AGENT_NAME",
	"PI_COMS_SUPERVISED_PEER",
	"PI_COMS_CONTAINER_NAME",
	"PI_COMS_PARENT_SESSION_ID",
	"PI_COMS_DIR",
	"PI_PIDASH_BRIDGE_SOCK",
	"PI_PIDASH_BRIDGE_URL",
	"PI_PIDASH_BRIDGE_TOKEN",
	"PI_PIDASH_HOST",
	"PI_PIDASH_PORT",
	"PI_WS_URL",
	"PI_WS_HOST",
	"PI_WS_PORT",
	"PI_WS_TOKEN",
	"PI_WS_LOCKFILE",
	"DISCORD_BOT_TOKEN",
] as const;

const IN_PROCESS_COMS_STRIP_KEYS = [
	"PI_COMS_CONTAINER_NAME",
	"PI_COMS_PARENT_SESSION_ID",
	"PI_PIDASH_BRIDGE_SOCK",
	"PI_PIDASH_BRIDGE_URL",
	"PI_PIDASH_BRIDGE_TOKEN",
	"PI_PIDASH_HOST",
	"PI_PIDASH_PORT",
	"PI_WS_URL",
	"PI_WS_HOST",
	"PI_WS_PORT",
	"PI_WS_TOKEN",
	"PI_WS_LOCKFILE",
] as const;

function applyExtra(env: NodeJS.ProcessEnv, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (!extra) return env;
	for (const [key, value] of Object.entries(extra)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}

/**
 * Build an isolated env for `git` subprocesses in tests: blocks global/system/XDG git config,
 * clears caller `GIT_CONFIG_*` and repo-pointer overrides, disables prompts, and supplies
 * deterministic test author/committer identity.
 */
export function isolatedGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of GIT_OVERRIDE_KEYS) {
		delete env[key];
	}
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) {
			delete env[key];
		}
	}
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_CONFIG_SYSTEM = "/dev/null";
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_CEILING_DIRECTORIES = mergeGitCeilingDirectories(env.GIT_CEILING_DIRECTORIES, [
		TEST_TMP_BASE,
		TEST_RUN_ROOT,
	]);
	env.XDG_CONFIG_HOME = path.join(TEST_RUN_ROOT, "git-xdg");
	env.GIT_AUTHOR_NAME = "Test User";
	env.GIT_AUTHOR_EMAIL = "test@example.com";
	env.GIT_COMMITTER_NAME = "Test User";
	env.GIT_COMMITTER_EMAIL = "test@example.com";
	normalizeTmpEnv(env);
	return applyExtra(env, extra);
}

/**
 * Build an isolated env for child processes spawned by tests: redirects `HOME`, `USERPROFILE`,
 * and XDG base dirs under `homeDir`, and strips host-coupled `QODO_HOME`, `PI_AGENT_DIR`,
 * `PI_CODING_AGENT_DIR`, `PI_COMS_*`, `GIT_CONFIG_*`, `DISCORD_BOT_TOKEN`, and `PI_LOG*`.
 */
export function isolatedChildEnv(homeDir: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of CHILD_STRIP_KEYS) {
		delete env[key];
	}
	for (const key of GIT_OVERRIDE_KEYS) {
		delete env[key];
	}
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_CONFIG_") || key === "PI_LOG" || key.startsWith("PI_LOG_")) {
			delete env[key];
		}
	}
	env.HOME = homeDir;
	env.USERPROFILE = homeDir;
	env.XDG_CONFIG_HOME = path.join(homeDir, ".config");
	env.XDG_DATA_HOME = path.join(homeDir, ".local", "share");
	env.XDG_CACHE_HOME = path.join(homeDir, ".cache");
	env.GIT_CEILING_DIRECTORIES = mergeGitCeilingDirectories(env.GIT_CEILING_DIRECTORIES, [
		TEST_TMP_BASE,
		TEST_RUN_ROOT,
		homeDir,
	]);
	normalizeTmpEnv(env);
	return applyExtra(env, extra);
}

/**
 * Isolate in-process COMS tests from live host/Podman container & PiDash bridge env vars
 * (`PI_COMS_CONTAINER_NAME`, `PI_COMS_PARENT_SESSION_ID`, `PI_PIDASH_BRIDGE_*`, and `PI_COMS_DIR`).
 * Preserves `PI_COMS_SUPERVISED_PEER` so in-process tests that set it before workspace setup keep it.
 * Returns an idempotent restore callback to invoke in `afterEach` / `finally`.
 */
let activeTestWsHubUrl: string | null = null;

/** Register the ephemeral in-process `pi-ws-server` URL managed by `useTestComsHub()`. */
export function setActiveTestWsHubUrl(url: string | null): void {
	activeTestWsHubUrl = url;
}

export function withIsolatedComsEnv(comsDir: string): () => void {
	const prevStripped = new Map<string, string | undefined>();
	for (const key of IN_PROCESS_COMS_STRIP_KEYS) {
		prevStripped.set(key, process.env[key]);
		delete process.env[key];
	}
	if (activeTestWsHubUrl) {
		process.env.PI_WS_URL = activeTestWsHubUrl;
	}
	const prevComsDir = process.env.PI_COMS_DIR;
	process.env.PI_COMS_DIR = comsDir;
	let restored = false;
	return () => {
		if (restored) return;
		restored = true;
		for (const [key, val] of prevStripped) {
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
		if (prevComsDir === undefined) delete process.env.PI_COMS_DIR;
		else process.env.PI_COMS_DIR = prevComsDir;
	};
}

/**
 * Isolate in-process tests from real host `HOME` and `USERPROFILE`.
 * Returns an idempotent restore callback to invoke in `after` / `afterEach` / `finally`.
 */
export function withIsolatedHome(homeDir: string): () => void {
	const prevHome = process.env.HOME;
	const prevUserProfile = process.env.USERPROFILE;
	process.env.HOME = homeDir;
	process.env.USERPROFILE = homeDir;
	let restored = false;
	return () => {
		if (restored) return;
		restored = true;
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = prevUserProfile;
	};
}
