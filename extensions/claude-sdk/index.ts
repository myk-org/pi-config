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
import { join } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSetting } from "../orchestrator/project-settings.js";
import { isPiMetaInvocation } from "../orchestrator/utils.js";
import { CLAUDE_LIMITS_REPORT_EVENT, type ClaudeLimitWindows } from "../shared/claude-limits.js";
import { createLogger } from "../shared/logger.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";
import { createModelCache, type Discovery, type ModelCache, PlanProvider } from "../shared/plan-provider.js";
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
import { discoverModels, toProviderModels } from "./models.js";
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
		cache: createModelCache(join(resolvePiAgentDir(), "claude-agent-sdk", "models.json"), log),
	};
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
		const discover = async (isStopped: () => boolean): Promise<Discovery> => {
			const login = await deps.readLoginStatus(binary, env);
			if (!login.ok) return { status: login.failed ? "failed" : "signed-out", reason: login.reason };
			if (isStopped()) return { status: "failed", reason: "the session ended" };
			const { query } = await deps.runtime.load();
			const found = await discoverModels(query, options);
			const models = toProviderModels(found.models, getBuiltinModels("anthropic"));
			if (models.length === 0) return { status: "failed", reason: "claude listed no models" };
			const account = accountKey(found.account);
			if (!isStopped() && account !== latest.account) {
				latest = { account, at: Date.now() };
				reportLimits();
			}
			return { status: "ready", models };
		};
		const provider = new PlanProvider(pi, {
			id: PROVIDER,
			config: {
				name: "Claude Agent (Claude plan)",
				baseUrl: "https://claude.ai", // shown only; the claude process makes the requests
				apiKey: "claude-login", // pragma: allowlist secret — placeholder, claude signs in itself
				api: "claude-agent-sdk",
				streamSimple: (model, context, streamOptions) => sessions.stream(model, context, streamOptions),
			},
			log,
			env: deps.env,
			argv: deps.argv,
			cache: deps.cache,
			discover,
			loginMarker: deps.loginMarker,
			loginPollMs: deps.loginPollMs,
			messages: {
				ready: "The models of your Claude plan are ready. Choose one under claude-sdk.",
				signedOut: "Claude is signed out, so its models were removed. Run `claude auth login` to get them back.",
			},
		});
		// The known models are offered even while the SDK is missing, such as after an update: the first prompt downloads it.
		await provider.load();

		// The hub forgets a session that disconnects.
		const stopListening = pi.events.on("ws-hub:connected", reportLimits);
		pi.on("model_select", (event) => setModel(event.model));
		pi.on("session_start", (_event, ctx) => {
			setModel(ctx.model);
			provider.startSession(ctx);
		});
		pi.on("session_shutdown", () => {
			provider.stop();
			stopListening();
			sessions.closeAll();
		});
	};
}

export default createExtension();
