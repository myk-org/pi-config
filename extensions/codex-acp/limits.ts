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

/** When a plan that is used up works again. Undefined when no window is full, such as with a limit of a single model. */
export function resetOfFullWindows(snapshot: unknown): number | undefined {
	const { primary, secondary } = (snapshot ?? {}) as Record<string, any>;
	const resets = [primary, secondary].flatMap((window) => (window?.usedPercent >= 100 && typeof window.resetsAt === "number" ? [window.resetsAt * 1000] : []));
	return resets.length > 0 ? Math.max(...resets) : undefined;
}

/** Asks Codex without a prompt. */
export async function readCodexUsage(connect: Connect, signal?: AbortSignal): Promise<PlanUsage | undefined> {
	const server = await AppServer.open(connect, signal);
	try {
		const account = accountKey(await readAccount(server));
		if (!account) return undefined;
		const { rateLimits } = await server.request<{ rateLimits: unknown }>("account/rateLimits/read", {});
		const windows = windowsFromSnapshot(rateLimits);
		return windows ? { account, windows } : undefined;
	} finally {
		server.close();
	}
}
