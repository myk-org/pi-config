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
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ExtensionContext, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { getSetting } from "../orchestrator/project-settings.js";
import { isPiMetaInvocation } from "../orchestrator/utils.js";
import { CLAUDE_LIMITS_REPORT_EVENT, type ClaudeLimitWindows } from "../shared/claude-limits.js";
import { createLogger } from "../shared/logger.js";
import {
	childEnvironment,
	claudeOptions,
	type Env,
	findClaude,
	hasStandalonePackage,
	type LoginStatus,
	loginMarker,
	readLoginStatus,
} from "./environment.js";
import { accountKey } from "./limits.js";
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
	runtime: { load(): Promise<Runtime> };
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

/** `--model claude-sdk/…`, `--provider claude-sdk`, `--list-models claude-sdk`: Pi needs the models right away. */
function needsModelsNow(argv: readonly string[], known: readonly ChatModelConfig[]): boolean {
	const args = argv.slice(2);
	const asked = args.map((arg) => /^(?:--[a-z-]+=)?claude-sdk(?:\/(\S*))?$/.exec(arg)).find((match) => match !== null);
	if (!asked) return false;
	if (known.length === 0) return true;
	const model = asked[1] ?? (args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined);
	// Pi accepts a part of the id and a thinking level after a colon.
	const wanted = model?.split(":")[0]?.toLowerCase() ?? "";
	return !known.some(({ id }) => id.toLowerCase().includes(wanted));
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
		/** The newest limits and whose they are. Kept, because a restarted hub has to hear them again. */
		let latest: { account: string | undefined; windows?: ClaudeLimitWindows; at: number } = { account: undefined, at: 0 };
		let active = false;
		const reportLimits = (): void => {
			const { account, windows, at } = latest;
			pi.events.emit("ws-hub:emit-event", {
				domain: "runtime",
				event: CLAUDE_LIMITS_REPORT_EVENT,
				payload: { active, account, ...(windows ? { windows, ageMs: Date.now() - at } : {}) },
			});
		};
		const sessions = new ClaudeSessions(() => deps.runtime.load(), options, (windows, account, at) => {
			// Asking for the account takes time, so an older answer can arrive after a newer one.
			if (at < latest.at) return;
			latest = { account, windows, at };
			reportLimits();
		});
		const setModel = (model: { provider: string } | undefined): void => {
			active = model?.provider === PROVIDER;
			reportLimits();
		};
		const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = (model, context, streamOptions) =>
			sessions.stream(model, context, streamOptions);
		let offered: string | undefined;
		let stopped = false;
		let timer: NodeJS.Timeout | undefined;
		let checking = false;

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
		const withdraw = (): void => {
			deps.cache.clear();
			if (offered === undefined) return;
			pi.unregisterProvider(PROVIDER);
			offered = undefined;
		};

		const refresh = async (): Promise<"ready" | "signed-out" | "failed"> => {
			const login = await deps.readLoginStatus(binary, env);
			if (stopped) return "failed";
			if (!login.ok) {
				log.info("no usable Claude plan login", { reason: login.reason });
				if (login.failed) return "failed";
				withdraw();
				return "signed-out";
			}
			try {
				const { query } = await deps.runtime.load();
				const found = await discoverModels(query, options);
				const models = toProviderModels(found.models, getBuiltinModels("anthropic"));
				if (models.length === 0) throw new Error("claude listed no models");
				if (stopped) return "failed";
				const account = accountKey(found.account);
				if (account !== latest.account) {
					latest = { account, at: Date.now() };
					reportLimits();
				}
				deps.cache.write(models);
				offer(models);
				return "ready";
			} catch (error) {
				log.error("the Claude models could not be read", { error: error instanceof Error ? error.message : String(error) });
				return "failed";
			}
		};

		/** One check at a time, so an older answer cannot replace a newer one. */
		const refreshInBackground = async (ctx: ExtensionContext): Promise<void> => {
			if (checking) return;
			checking = true;
			try {
				const wasOffered = offered !== undefined;
				const marker = deps.loginMarker();
				const result = await refresh();
				if (stopped) return;
				if (result !== "ready") waitForLogin(ctx, marker);
				if (result === "ready" && !wasOffered) {
					ctx.ui.notify("The models of your Claude plan are ready. Choose one under claude-sdk.", "info");
				} else if (result === "signed-out" && wasOffered) {
					ctx.ui.notify("Claude is signed out, so its models were removed. Run `claude auth login` to get them back.", "warning");
				}
			} finally {
				checking = false;
			}
		};

		/** Checks two file dates and asks `claude` only when one changed. */
		const waitForLogin = (ctx: ExtensionContext, before: string): void => {
			clearInterval(timer);
			timer = setInterval(() => {
				if (deps.loginMarker() === before) return;
				clearInterval(timer);
				void refreshInBackground(ctx).catch(reportFailure);
			}, deps.loginPollMs);
			timer.unref();
		};
		const reportFailure = (error: unknown) => log.error("the background check failed", { error: String(error) });

		// Also offered while the SDK is missing, such as after an update: the first prompt downloads it.
		const known = deps.cache.read();
		if (known.length > 0) offer(known);
		if (needsModelsNow(deps.argv, known)) await refresh();

		// The hub forgets a session that disconnects.
		const stopListening = pi.events.on("ws-hub:connected", reportLimits);
		pi.on("model_select", (event) => setModel(event.model));
		pi.on("session_start", (_event, ctx) => {
			setModel(ctx.model);
			// Agents and one-off prompts end soon; the sessions people work in keep the list current.
			if (!ctx.hasUI || deps.env.PI_SUBAGENT_CHILD === "1") return;
			clearInterval(timer);
			void refreshInBackground(ctx).catch(reportFailure);
		});
		pi.on("session_shutdown", () => {
			stopped = true;
			stopListening();
			clearInterval(timer);
			sessions.closeAll();
		});
	};
}

export default createExtension();
