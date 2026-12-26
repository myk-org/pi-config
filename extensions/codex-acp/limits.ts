/**
 * The limits of the ChatGPT plan, as `codex` reports them.
 * Also loaded by pi-ws-server, so this file must not import Pi.
 */
import { createHash } from "node:crypto";
import { type PlanLimitName, type PlanLimitWindows, type PlanUsage, readPlanWindows } from "../shared/plan-limits.js";
import { AppServer, type Connect } from "./app-server.js";
import { type CodexAccount, readAccount } from "./models.js";

const WINDOWS: Record<number, PlanLimitName> = { 300: "five_hour", 10_080: "seven_day" };

/** Whose limits these are. */
export function accountKey(account: CodexAccount | undefined): string | undefined {
	return account?.email ? createHash("sha256").update(JSON.stringify(["chatgpt", account.email])).digest("hex") : undefined;
}

/** A `rateLimits` snapshot: percentages, lengths in minutes and Unix seconds. An update has only what changed. */
export function windowsFromSnapshot(snapshot: unknown): PlanLimitWindows | undefined {
	const { limitId, primary, secondary } = (snapshot ?? {}) as Record<string, any>;
	// Some models have a limit of their own, next to the one of the plan.
	if (limitId && limitId !== "codex") return undefined;
	const named = [primary, secondary].flatMap((window) => (WINDOWS[window?.windowDurationMins] ? [[WINDOWS[window.windowDurationMins], window]] : []));
	return readPlanWindows(Object.fromEntries(named), ({ usedPercent, resetsAt }) => ({
		percent: usedPercent,
		resetsAt: typeof resetsAt === "number" ? resetsAt * 1000 : undefined,
	}));
}

/** Asks Codex without a prompt. */
export async function readCodexUsage(connect: Connect, signal?: AbortSignal): Promise<PlanUsage | undefined> {
	const server = await AppServer.open(connect);
	const stop = () => server.close();
	signal?.addEventListener("abort", stop, { once: true });
	try {
		if (signal?.aborted) return undefined;
		const account = accountKey(await readAccount(server));
		if (!account) return undefined;
		const { rateLimits } = await server.request<{ rateLimits: unknown }>("account/rateLimits/read", {});
		const windows = windowsFromSnapshot(rateLimits);
		return windows ? { account, windows } : undefined;
	} finally {
		signal?.removeEventListener("abort", stop);
		server.close();
	}
}
