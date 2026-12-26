/** How a provider that uses a plan tells the hub its limits. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PLAN_LIMITS_REPORT_EVENT, type PlanLimitWindows, type PlanName } from "./plan-limits.js";

export interface PlanLimitsReporter {
	/** The limits that came with an answer. */
	update(windows: PlanLimitWindows, account: string | undefined, at: number): void;
	/** Who is signed in. Another account has other limits. */
	setAccount(account: string | undefined): void;
}

/** Reports when the limits, the account or the model change, and whenever the hub has to hear it again. */
export function createPlanLimitsReporter(pi: ExtensionAPI, plan: PlanName, provider: string): PlanLimitsReporter {
	let latest: { account: string | undefined; windows?: PlanLimitWindows; at: number } = { account: undefined, at: 0 };
	let active = false;
	const report = (): void => {
		const { account, windows, at } = latest;
		pi.events.emit("ws-hub:emit-event", {
			domain: "runtime",
			event: PLAN_LIMITS_REPORT_EVENT,
			payload: { plan, active, account, ...(windows ? { windows, ageMs: Date.now() - at } : {}) },
		});
	};
	const setModel = (model: { provider: string } | undefined): void => {
		active = model?.provider === provider;
		report();
	};
	// The hub forgets a session that disconnects.
	const stopListening = pi.events.on("ws-hub:connected", report);
	pi.on("model_select", (event) => setModel(event.model));
	pi.on("session_start", (_event, ctx) => setModel(ctx.model));
	pi.on("session_shutdown", () => stopListening());
	return {
		update(windows, account, at) {
			// Asking for the account takes time, so an older answer can arrive after a newer one.
			if (at < latest.at) return;
			latest = { account, windows, at };
			report();
		},
		setAccount(account) {
			if (account === latest.account) return;
			latest = { account, at: Date.now() };
			report();
		},
	};
}
