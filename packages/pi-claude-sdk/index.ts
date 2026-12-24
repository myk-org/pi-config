/**
 * Claude subscription provider for Pi.
 *
 * Runs the user's own, unmodified `claude` through the official Claude Agent SDK. The user signs in
 * with `claude auth login`; this extension never reads, stores or sends the credentials.
 */
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { childEnvironment, type Env, findClaude, type LoginStatus, readLoginStatus } from "./environment.ts";
import { log } from "./logger.ts";
import { discoverModels, type QueryFunction, toProviderModels } from "./models.ts";
import { ClaudeSessions } from "./stream.ts";

export const PROVIDER = "claude-sdk";

export interface Dependencies {
	env: Env;
	findClaude: (env: Env) => string | undefined;
	readLoginStatus: (binary: string, env: Env) => Promise<LoginStatus>;
	loadQuery: () => Promise<QueryFunction>;
}

const defaults: Dependencies = {
	env: process.env,
	findClaude,
	readLoginStatus,
	loadQuery: async () => (await import("@anthropic-ai/claude-agent-sdk")).query,
};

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

export function createExtension(overrides: Partial<Dependencies> = {}) {
	const deps = { ...defaults, ...overrides };
	return async function claudeSdkProvider(pi: ExtensionAPI): Promise<void> {
		const binary = deps.findClaude(deps.env);
		if (!binary) {
			log.info("claude is not installed, provider stays off");
			return;
		}
		const env = childEnvironment(deps.env);
		const login = await deps.readLoginStatus(binary, env);
		if (!login.ok) {
			log.info("claude has no plan login, provider stays off", { reason: login.reason });
			return;
		}
		try {
			const query = await deps.loadQuery();
			const options = claudeOptions(binary, env);
			const models = toProviderModels(await discoverModels(query, options), getBuiltinModels("anthropic"));
			if (models.length === 0) {
				log.warn("claude listed no models, provider stays off");
				return;
			}
			const sessions = new ClaudeSessions(query, options);
			const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = (model, context, streamOptions) =>
				sessions.stream(model, context, streamOptions);
			pi.registerProvider(PROVIDER, {
				name: "Claude Agent (Claude plan)",
				baseUrl: "https://claude.ai", // shown only; the claude process makes the requests
				apiKey: "claude-login", // pragma: allowlist secret — placeholder, claude signs in itself
				api: "claude-agent-sdk",
				models,
				streamSimple,
			});
			pi.on("session_shutdown", () => sessions.closeAll());
			log.info("provider registered", { plan: login.plan, models: models.map((model) => model.id) });
		} catch (error) {
			log.error("claude could not be started, provider stays off", { error: error instanceof Error ? error.message : String(error) });
		}
	};
}

export default createExtension();
