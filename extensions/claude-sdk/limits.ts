/**
 * The plan limits, from the two places Claude reports them. Each has its own units, which end here.
 * Also loaded by pi-ws-server, so this file must not import Pi.
 */
import { createHash } from "node:crypto";
import type { AccountInfo, Options } from "@anthropic-ai/claude-agent-sdk";
import { type PlanLimitWindows, type PlanUsage, readPlanWindows } from "../shared/plan-limits.js";
import { askClaude, type QueryFunction } from "./models.js";

/** Whose limits these are. With CLAUDE_CODE_OAUTH_TOKEN Claude names no account, and the token stands for it. */
export function accountKey(account: AccountInfo | undefined, env: Options["env"]): string | undefined {
	const token = env?.CLAUDE_CODE_OAUTH_TOKEN?.trim();
	const owner = account?.email ? [account.email, account.organization ?? ""] : token ? ["token", token, ""] : undefined;
	return owner && createHash("sha256").update(JSON.stringify(owner)).digest("hex");
}

/** A `rate_limit_event`: fractions (0.04 = 4%) and Unix seconds. The SDK's types do not have `unifiedWindows`. */
export function windowsFromEvent(info: unknown): PlanLimitWindows | undefined {
	return readPlanWindows((info as { unifiedWindows?: unknown } | undefined)?.unifiedWindows, ({ utilization, resetsAt }) => ({
		percent: typeof utilization === "number" ? utilization * 100 : undefined,
		resetsAt: typeof resetsAt === "number" ? resetsAt * 1000 : undefined,
	}));
}

/** The data behind `/usage`: percentages (5 = 5%) and ISO times. A window that has not started has no time and is left out. */
export function windowsFromUsage(limits: unknown): PlanLimitWindows | undefined {
	return readPlanWindows(limits, ({ utilization, resets_at }) => ({
		percent: utilization,
		resetsAt: typeof resets_at === "string" ? Date.parse(resets_at) : undefined,
	}));
}

/** Asks Claude without a prompt. The same process names the account, so the two always belong together. */
export function readPlanUsage(query: QueryFunction, options: Options, signal?: AbortSignal): Promise<PlanUsage | undefined> {
	return askClaude(query, options, async (session) => {
		const usage = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
		const windows = windowsFromUsage(usage.rate_limits);
		const account = accountKey(await session.accountInfo(), options.env);
		return windows && account ? { account, windows } : undefined;
	}, signal);
}
