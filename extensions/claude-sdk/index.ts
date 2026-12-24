/**
 * Claude subscription provider for Pi.
 *
 * Runs the user's own, unmodified `claude` through the official Claude Agent SDK. The user signs in
 * with `claude auth login`; this extension never reads, stores or sends the credentials.
 *
 * Without `claude` it does nothing. Otherwise the models of the last start are offered at once, and
 * the SDK download, the login check and the model list follow in the background.
 */
import { homedir } from "node:os";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ExtensionContext, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { getSetting } from "../orchestrator/project-settings.js";
import { isPiMetaInvocation } from "../orchestrator/utils.js";
import { createLogger } from "../shared/logger.js";
import {
	childEnvironment,
	type Env,
	findClaude,
	hasStandalonePackage,
	type LoginStatus,
	loginMarker,
	readLoginStatus,
} from "./environment.js";
import { createModelCache, type ModelCache } from "./model-cache.js";
import { type ChatModelConfig, discoverModels, toProviderModels } from "./models.js";
import { type Runtime, SdkRuntime } from "./runtime.js";
import { ClaudeSessions } from "./stream.js";

const log = createLogger("claude-sdk");

export const PROVIDER = "claude-sdk";
const LOGIN_POLL_MS = 15_000;

export interface Dependencies {
	env: Env;
	argv: readonly string[];
	enabled: () => boolean;
	findClaude: (env: Env) => string | undefined;
	readLoginStatus: (binary: string, env: Env) => Promise<LoginStatus>;
	loginMarker: () => string;
	loginPollMs: number;
	runtime: { installed(): boolean; load(): Promise<Runtime> };
	cache: ModelCache;
}

function defaults(): Dependencies {
	return {
		env: process.env,
		argv: process.argv,
		// A test that loads all extensions must not start the real `claude` or npm.
		enabled: () => process.env.NODE_TEST_CONTEXT === undefined
			&& getSetting(process.cwd(), "claude_sdk_enabled") === true
			&& !hasStandalonePackage(),
		findClaude,
		readLoginStatus,
		loginMarker: () => loginMarker(process.env, homedir()),
		loginPollMs: LOGIN_POLL_MS,
		runtime: new SdkRuntime(),
		cache: createModelCache(),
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

/** `--model claude-sdk/…`, `--provider claude-sdk`, `--list-models claude-sdk`: Pi needs the models right away. */
function asksForProvider(argv: readonly string[]): boolean {
	return argv.slice(2).some((arg) => /^(?:--[a-z-]+=)?claude-sdk(?:\/\S*)?$/.test(arg));
}

export function createExtension(overrides: Partial<Dependencies> = {}) {
	return async function claudeSdkProvider(pi: ExtensionAPI): Promise<void> {
		const deps = { ...defaults(), ...overrides };
		if (isPiMetaInvocation([...deps.argv]) || !deps.enabled()) return;
		const binary = deps.findClaude(deps.env);
		if (!binary) {
			log.debug("claude is not installed, provider stays off");
			return;
		}
		const env = childEnvironment(deps.env);
		const options = claudeOptions(binary, env);
		const sessions = new ClaudeSessions(() => deps.runtime.load(), options);
		const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = (model, context, streamOptions) =>
			sessions.stream(model, context, streamOptions);
		let offered: string | undefined;
		let stopped = false;
		let timer: NodeJS.Timeout | undefined;

		const offer = (models: ChatModelConfig[]): void => {
			const state = JSON.stringify(models);
			if (stopped || state === offered) return;
			pi.registerProvider(PROVIDER, {
				name: "Claude Agent (Claude plan)",
				baseUrl: "https://claude.ai", // shown only; the claude process makes the requests
				apiKey: "claude-login", // pragma: allowlist secret — placeholder, claude signs in itself
				api: "claude-agent-sdk",
				models,
				streamSimple,
			});
			offered = state;
			log.info("provider registered", { models: models.map((model) => model.id) });
		};

		const refresh = async (): Promise<"ready" | "signed-out" | "failed"> => {
			const login = await deps.readLoginStatus(binary, env);
			if (!login.ok) {
				log.info("no usable Claude plan login", { reason: login.reason });
				if (login.failed) return "failed";
				deps.cache.clear();
				return "signed-out";
			}
			try {
				const { query } = await deps.runtime.load();
				const models = toProviderModels(await discoverModels(query, options), getBuiltinModels("anthropic"));
				if (models.length === 0) throw new Error("claude listed no models");
				deps.cache.write(models);
				offer(models);
				return "ready";
			} catch (error) {
				log.error("the Claude models could not be read", { error: error instanceof Error ? error.message : String(error) });
				return "failed";
			}
		};

		const refreshInBackground = async (ctx: ExtensionContext): Promise<void> => {
			const wasOffered = offered !== undefined;
			const marker = deps.loginMarker();
			const result = await refresh();
			if (stopped) return;
			if (result !== "ready") waitForLogin(ctx, marker);
			else if (!wasOffered) ctx.ui.notify("The models of your Claude plan are ready. Choose one under claude-sdk.", "info");
		};

		/** Checks two file dates and asks `claude` only when one changed. */
		const waitForLogin = (ctx: ExtensionContext, before: string): void => {
			timer = setInterval(() => {
				if (deps.loginMarker() === before) return;
				clearInterval(timer);
				void refreshInBackground(ctx).catch(reportFailure);
			}, deps.loginPollMs);
			timer.unref();
		};
		const reportFailure = (error: unknown) => log.error("the background check failed", { error: String(error) });

		const known = deps.runtime.installed() ? deps.cache.read() : [];
		if (known.length > 0) offer(known);
		else if (asksForProvider(deps.argv)) await refresh();

		pi.on("session_start", (_event, ctx) => {
			// Agents and one-off prompts end soon; the sessions people work in keep the list current.
			if (!ctx.hasUI || deps.env.PI_SUBAGENT_CHILD === "1") return;
			clearInterval(timer);
			void refreshInBackground(ctx).catch(reportFailure);
		});
		pi.on("session_shutdown", () => {
			stopped = true;
			clearInterval(timer);
			sessions.closeAll();
		});
	};
}

export default createExtension();
