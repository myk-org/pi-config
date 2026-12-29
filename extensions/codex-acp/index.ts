/**
 * ChatGPT plan provider for Pi.
 *
 * Runs the user's own, unmodified `codex` through its official app-server protocol. The user signs in
 * with `codex login`; this extension never reads, stores or sends the credentials.
 *
 * Without `codex` it does nothing. Otherwise the models of the last start are offered at once, and
 * the login check and the model list follow in the background.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSetting } from "../orchestrator/project-settings.js";
import { isPiMetaInvocation } from "../orchestrator/utils.js";
import { createLogger } from "../shared/logger.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";
import { createPlanLimitsReporter, dropKeptPlanLimits } from "../shared/plan-limits-reporter.js";
import { createModelCache, type Env, type ModelCache, PlanProvider } from "../shared/plan-provider.js";
import { AppServer, type Connect, connectProcess } from "./app-server.js";
import { childEnvironment, findCodex, loginMarker, signInHint } from "./environment.js";
import { accountKey, resetOfFullWindows, windowsFromSnapshot } from "./limits.js";
import { discover, readAccount, withContextWindow } from "./models.js";
import { CodexSessions } from "./stream.js";

const log = createLogger("codex-acp");

export const PROVIDER = "codex-acp";
const LOGIN_POLL_MS = 15_000;
/** A failed answer waits this long to learn when the limit resets. */
const LIMIT_TIMEOUT_MS = 3_000;

export interface Dependencies {
	env: Env;
	argv: readonly string[];
	enabled: () => boolean;
	longContext: () => boolean;
	findCodex: (env: Env) => string | undefined;
	connect: (binary: string, env: Env) => Connect;
	loginMarker: () => string;
	loginPollMs: number;
	cache: ModelCache;
}

function defaults(): Dependencies {
	return {
		env: process.env,
		argv: process.argv,
		// A test that loads all extensions must not start the real `codex`.
		enabled: () => process.env.NODE_TEST_CONTEXT === undefined && getSetting(process.cwd(), "codex_acp_enabled") === true,
		longContext: () => getSetting(process.cwd(), "codex_acp_long_context") === true,
		findCodex,
		connect: connectProcess,
		loginMarker: () => loginMarker(process.env, homedir()),
		loginPollMs: LOGIN_POLL_MS,
		cache: createModelCache(join(resolvePiAgentDir(), "codex-acp", "models.json"), log),
	};
}

export function createExtension(overrides: Partial<Dependencies> = {}) {
	return async function codexProvider(pi: ExtensionAPI): Promise<void> {
		const deps = { ...defaults(), ...overrides };
		if (isPiMetaInvocation([...deps.argv]) || !deps.enabled()) {
			dropKeptPlanLimits("codex");
			return;
		}
		const binary = deps.findCodex(deps.env);
		if (!binary) {
			log.debug("codex is not installed, provider stays off");
			dropKeptPlanLimits("codex");
			return;
		}
		const connect = deps.connect(binary, childEnvironment(deps.env));
		const limits = createPlanLimitsReporter(pi, "codex", PROVIDER);
		const sessions = new CodexSessions(async () => {
			const server = await AppServer.open(connect);
			try {
				const login = await readAccount(server);
				if (login) {
					const account = accountKey(login);
					limits.setAccount(account);
					// Codex sends them with every answer.
					server.onAccountEvent = (method, params) => {
						const windows = method === "account/rateLimits/updated" ? windowsFromSnapshot(params.rateLimits) : undefined;
						if (windows) limits.update(windows, account, Date.now());
					};
					return server;
				}
				throw new Error(`Codex is not signed in with your ChatGPT plan. ${signInHint(deps.env)}`);
			} catch (error) {
				server.close();
				throw error;
			}
		}, async (server) => {
			const usage = await server?.request<{ rateLimits: unknown }>("account/rateLimits/read", {}, LIMIT_TIMEOUT_MS).catch((error: Error) => {
				log.warn("codex did not say when the limit resets", { error: error.message });
				return undefined;
			});
			limits.reached(resetOfFullWindows(usage?.rateLimits));
		});
		// Read once: the window of a session must not change while it runs.
		const longContext = deps.longContext();
		const catalog = getBuiltinModels("openai-codex");
		const provider = new PlanProvider(pi, {
			id: PROVIDER,
			config: {
				name: "Codex (ChatGPT plan)",
				baseUrl: "https://chatgpt.com", // shown only; the codex process makes the requests
				apiKey: "codex-login", // pragma: allowlist secret — placeholder, codex signs in itself
				api: "codex-app-server",
				streamSimple: (model, context, options) => sessions.stream(model, context, options),
			},
			log,
			env: deps.env,
			argv: deps.argv,
			cache: { ...deps.cache, read: () => deps.cache.read().map((model) => withContextWindow(model, catalog, longContext)) },
			discover: (isStopped) => discover(connect, catalog, (login) => {
				if (!isStopped()) limits.setAccount(accountKey(login));
			}, longContext),
			loginMarker: deps.loginMarker,
			loginPollMs: deps.loginPollMs,
			messages: {
				ready: "The Codex models of your ChatGPT plan are ready. Choose one under codex-acp.",
				signedOut: "Codex is signed out, so its models were removed. Run `codex login` to get them back.",
			},
		});
		await provider.load();
		pi.on("session_start", (_event, ctx) => provider.startSession(ctx));
		pi.on("session_shutdown", () => {
			provider.stop();
			sessions.closeAll();
		});
	};
}

export default createExtension();
