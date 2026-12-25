/** Finding the user's own `claude`, checking its login, and the environment it runs in. */
import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { createLogger } from "../shared/logger.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";

const log = createLogger("claude-sdk");

export type Env = Record<string, string | undefined>;

/**
 * Settings that would send requests somewhere other than the user's Claude login (an API key, a
 * gateway, Vertex, Bedrock), or that belong to a Claude Code session Pi itself was started from.
 */
const REMOVED = /^(?:ANTHROPIC_.*|CLAUDE_CODE_USE_.*|CLAUDECODE|CLAUDE_CODE_(?:ENTRYPOINT|SESSION_.*|CHILD_SESSION|SSE_PORT|EFFORT_LEVEL)|CLAUDE_EFFORT|AI_AGENT)$/i;

/** Longer than any tool call: Pi owns tool timeouts. Below the 2^31 ms limit of timers. */
export const TOOL_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

export function childEnvironment(source: Env): Env {
	const env: Env = {};
	for (const [name, value] of Object.entries(source)) {
		if (!REMOVED.test(name)) env[name] = value;
	}
	return {
		...env,
		CLAUDE_AGENT_SDK_CLIENT_APP: "pi-claude-sdk",
		// Pi compacts the conversation and supplies memory, connectors and context itself.
		DISABLE_AUTO_COMPACT: "1",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		ENABLE_CLAUDEAI_MCP_SERVERS: "false",
		ENABLE_TOOL_SEARCH: "false",
		// Pi already limits tool output. Claude Code would replace a large result with a file path.
		MAX_MCP_OUTPUT_TOKENS: "400000",
		// A Pi tool may run for hours (subagents, questions to the user).
		CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: String(TOOL_TIMEOUT_MS),
		CLAUDE_CODE_SDK_MCP_TOOL_IDLE_TIMEOUT: String(TOOL_TIMEOUT_MS),
	};
}

/** Claude Code without its own tools, settings, hooks and MCP servers: Pi brings all of that. */
export function claudeOptions(binary: string, env: Env): Options {
	return {
		pathToClaudeCodeExecutable: binary,
		env,
		tools: [],
		settingSources: [],
		strictMcpConfig: true,
		permissionMode: "default",
		persistSession: false,
		stderr: (text) => log.debug("claude stderr", { text }),
	};
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false; // not there or not executable: the next candidate is tried
	}
}

/** The `claude` on PATH, or the one named by PI_CLAUDE_SDK_BINARY. */
export function findClaude(env: Env, platform: string = process.platform): string | undefined {
	const configured = env.PI_CLAUDE_SDK_BINARY?.trim();
	if (configured) return isExecutableFile(configured) ? configured : undefined;
	const file = platform === "win32" ? "claude.exe" : "claude";
	return (env.PATH ?? env.Path ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => join(dir, file))
		.find(isExecutableFile);
}

export type LoginStatus = { ok: true; plan: string | undefined } | { ok: false; reason: string; /** `claude` could not say. */ failed?: true };

/** Reads the answer of `claude auth status --json`. Only a claude.ai login counts, not an API key. */
export function parseLoginStatus(output: string): LoginStatus {
	let status: { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown; subscriptionType?: unknown } | null;
	try {
		status = JSON.parse(output);
	} catch {
		return { ok: false, reason: "claude auth status gave no JSON" };
	}
	if (status?.loggedIn !== true) return { ok: false, reason: "not logged in" };
	if (status.apiProvider !== undefined && status.apiProvider !== "firstParty") {
		return { ok: false, reason: `claude uses ${String(status.apiProvider)}` };
	}
	if (status.authMethod !== "claude.ai" && status.authMethod !== "oauth_token") {
		return { ok: false, reason: `login method is ${String(status.authMethod)}, not a Claude plan` };
	}
	return { ok: true, plan: typeof status.subscriptionType === "string" ? status.subscriptionType : undefined };
}

export function readLoginStatus(binary: string, env: Env): Promise<LoginStatus> {
	return new Promise((resolve) => {
		execFile(binary, ["auth", "status", "--json"], { env: env as NodeJS.ProcessEnv, timeout: 10_000 }, (error, stdout) => {
			// A logged-out claude exits with 1 and still prints its status.
			if (error && !stdout) {
				resolve({ ok: false, reason: `claude auth status failed: ${error.message.slice(0, 300)}`, failed: true });
				return;
			}
			resolve(parseLoginStatus(stdout));
		});
	});
}

/** Changes when `claude` signs in: it then writes its login file, or on macOS its configuration. */
export function loginMarker(env: Env, home: string): string {
	const dir = env.CLAUDE_CONFIG_DIR?.trim();
	return [join(dir || join(home, ".claude"), ".credentials.json"), join(dir || home, ".claude.json")]
		.map((file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0)
		.join(" ");
}

/** The provider was a package of its own first. Where that is still installed, it offers the models. */
export function hasStandalonePackage(agentDir = resolvePiAgentDir()): boolean {
	try {
		const { packages } = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as { packages?: unknown };
		return JSON.stringify(packages ?? []).includes("@myk-org/pi-claude-sdk");
	} catch {
		return false; // no Pi settings
	}
}
