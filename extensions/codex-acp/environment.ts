/** Finding the user's own `codex` and the environment it runs in. */
import { statSync } from "node:fs";
import { join } from "node:path";
import { type Env, findProgram } from "../shared/plan-provider.js";

/** Settings that would use an API key instead of the ChatGPT plan, or that belong to a Codex session Pi was started from. */
const REMOVED = /^(?:OPENAI_.*|CODEX_(?:API_KEY|ACCESS_TOKEN|THREAD_ID|SESSION_ID|SANDBOX.*|INTERNAL_.*))$/i;

export function childEnvironment(source: Env): Env {
	return Object.fromEntries(Object.entries(source).filter(([name]) => !REMOVED.test(name)));
}

/** The `codex` on PATH, or the one named by PI_CODEX_BINARY. */
export function findCodex(env: Env): string | undefined {
	return findProgram("codex", env.PI_CODEX_BINARY, env);
}

/** Codex as a server without its own hooks, plugins and apps, and without compaction: Pi brings all of that. */
export const SERVER_ARGS: readonly string[] = [
	"app-server",
	"--forced-login-method",
	"chatgpt",
	...["features.hooks=false", "features.plugins=false", "features.apps=false", "model_auto_compact_token_limit=1000000000"].flatMap((value) => ["-c", value]),
];

/** A Podman peer has a copy of the user's login. It cannot renew it, and signing in there would be lost. */
export function signInHint(env: Env): string {
	return env.PI_PEER_CNAME ? "Stop this peer and start it again to give it the current codex login." : 'Run "codex login" in a terminal, then try again.';
}

/** Changes when `codex login` writes its login file. */
export function loginMarker(env: Env, home: string): string {
	const dir = env.CODEX_HOME?.trim() || join(home, ".codex");
	return String(statSync(join(dir, "auth.json"), { throwIfNoEntry: false })?.mtimeMs ?? 0);
}
