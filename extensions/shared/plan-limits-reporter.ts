/** How a provider that uses a plan tells the hub its limits. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	PLAN_LIMIT_NAMES,
	PLAN_LIMIT_REACHED_EVENT,
	type PlanLimitName,
	type PlanLimitReached,
	PLAN_LIMITS_REPORT_EVENT,
	type PlanLimitWindow,
	type PlanLimitWindows,
	type PlanName,
} from "./plan-limits.js";

export interface PlanLimitsReporter {
	/** The limits that came with an answer. */
	update(windows: PlanLimitWindows, account: string | undefined, at: number): void;
	/** Who is signed in. Another account has other limits. */
	setAccount(account: string | undefined): void;
	/** The plan is used up. Called before the answer ends with the error. */
	reached(resetsAt: number | undefined): void;
}

/** An answer can bring only one of the windows, so each has a time of its own. */
type KnownWindows = Partial<Record<PlanLimitName, { window: PlanLimitWindow; at: number }>>;

/** Survives a reload of the extensions, which ends neither the session nor this process. */
const KEPT = Symbol.for("pi-config.keptPlanLimits");
type KeptLimits = Partial<Record<PlanName, { account: string | undefined; accountSince: number; known: KnownWindows }>>;

/** For a provider that stays off after a reload: nobody would read its values. */
export function dropKeptPlanLimits(plan: PlanName): void {
	delete (globalThis as { [KEPT]?: KeptLimits })[KEPT]?.[plan];
}

/** Reports when the limits, the account or the model change, and whenever the hub has to hear it again. */
export function createPlanLimitsReporter(pi: ExtensionAPI, plan: PlanName, provider: string): PlanLimitsReporter {
	const kept = ((globalThis as { [KEPT]?: KeptLimits })[KEPT] ??= {});
	// The login check after the start corrects the account when it is another one by now.
	let { account, accountSince, known } = kept[plan] ?? { account: undefined, accountSince: 0, known: {} };
	delete kept[plan];
	let active = false;
	const report = (): void => {
		const send = (limits: object): void => {
			pi.events.emit("ws-hub:emit-event", { domain: "runtime", event: PLAN_LIMITS_REPORT_EVENT, payload: { plan, active, account, ...limits } });
		};
		const byTime = new Map<number, PlanLimitWindows>();
		for (const name of PLAN_LIMIT_NAMES) {
			const entry = known[name];
			if (entry) byTime.set(entry.at, { ...byTime.get(entry.at), [name]: entry.window });
		}
		if (byTime.size === 0) send({});
		for (const [at, windows] of byTime) send({ windows, ageMs: Date.now() - at });
	};
	const setAccount = (next: string | undefined, at: number): void => {
		account = next;
		accountSince = at;
		known = {};
	};
	const setModel = (model: { provider: string } | undefined): void => {
		active = model?.provider === provider;
		report();
	};
	// The hub forgets a session that disconnects.
	const stopListening = pi.events.on("ws-hub:connected", report);
	pi.on("model_select", (event) => setModel(event.model));
	pi.on("session_start", (_event, ctx) => setModel(ctx.model));
	pi.on("session_shutdown", () => {
		stopListening();
		kept[plan] = { account, accountSince, known };
	});
	return {
		update(windows, owner, at) {
			// Asking for the account takes time, so an older answer can arrive after a newer one.
			if (at < accountSince) return;
			if (owner !== account) setAccount(owner, at);
			for (const name of PLAN_LIMIT_NAMES) {
				const window = windows[name];
				if (window && at >= (known[name]?.at ?? 0)) known[name] = { window, at };
			}
			report();
		},
		setAccount(next) {
			if (next === account) return;
			setAccount(next, Date.now());
			report();
		},
		reached(resetsAt) {
			pi.events.emit(PLAN_LIMIT_REACHED_EVENT, { provider, resetsAt } satisfies PlanLimitReached);
		},
	};
}
