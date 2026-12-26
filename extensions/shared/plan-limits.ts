/** The limits of a Claude or ChatGPT plan as the hub keeps them, and the one text the TUI and PiDash show. */

/** The plans with limits, and what they are called. */
export const PLAN_NAMES = { claude: "Claude", codex: "Codex" } as const;
export type PlanName = keyof typeof PLAN_NAMES;

export interface PlanLimitWindow {
  /** 0-100. */
  percent: number;
  /** Epoch ms. */
  resetsAt: number;
}

export const PLAN_LIMIT_NAMES = ["five_hour", "seven_day"] as const;
export type PlanLimitName = (typeof PLAN_LIMIT_NAMES)[number];
export type PlanLimitWindows = Partial<Record<PlanLimitName, PlanLimitWindow>>;

/** What the hub publishes: only windows that have not been reset yet. */
export type PlanLimits = PlanLimitWindows & { plan: PlanName; warning: boolean };

/** What a request for the limits gives: they always belong to the account that was asked. */
export interface PlanUsage {
  account: string;
  windows: PlanLimitWindows;
}

/** Peer to hub: the plan, whether the session's model uses it, the account and the newest limits. */
export const PLAN_LIMITS_REPORT_EVENT = "plan.limits_report";
/** Hub to peer: `{ limits: PlanLimits | null }`. */
export const PLAN_LIMITS_EVENT = "plan.limits";

/** On `pi.events`, before the answer fails because the plan is used up. */
export const PLAN_LIMIT_REACHED_EVENT = "plan-limits:reached";
export interface PlanLimitReached {
  provider: string;
  /** Epoch ms. Undefined when the plan does not say. */
  resetsAt?: number;
}

/** The error text of an answer that failed because the plan is used up. */
export function planLimitError(detail: string): string {
  return `Usage limit reached: ${detail}`;
}

export function isPlanLimitError(message: unknown): boolean {
  return typeof message === "string" && message.startsWith(planLimitError(""));
}

const LABELS: Record<PlanLimitName, { short: string; long: string }> = {
  five_hour: { short: "5h", long: "5-hour limit" },
  seven_day: { short: "week", long: "Weekly limit" },
};

/** Reads windows from untrusted data. `convert` names the units of the source; a bad window is left out. */
export function readPlanWindows(
  source: unknown,
  convert: (window: Record<string, unknown>) => { percent: unknown; resetsAt: unknown },
): PlanLimitWindows | undefined {
  if (!source || typeof source !== "object") return undefined;
  const windows: PlanLimitWindows = {};
  for (const name of PLAN_LIMIT_NAMES) {
    const raw = (source as Record<string, unknown>)[name];
    if (!raw || typeof raw !== "object") continue;
    const { percent, resetsAt } = convert(raw as Record<string, unknown>);
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) continue;
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) continue;
    windows[name] = { percent: Math.round(percent), resetsAt };
  }
  return Object.keys(windows).length > 0 ? windows : undefined;
}

function shown(limits: PlanLimits): Array<[PlanLimitName, PlanLimitWindow]> {
  return PLAN_LIMIT_NAMES.flatMap((name) => (limits[name] ? [[name, limits[name]] as [PlanLimitName, PlanLimitWindow]] : []));
}

/** `Claude 5h 4% · week 0%` */
export function formatPlanLimits(limits: PlanLimits): string {
  return `${PLAN_NAMES[limits.plan]} ${shown(limits).map(([name, { percent }]) => `${LABELS[name].short} ${percent}%`).join(" · ")}`;
}

/** One line per window, with its reset time in the viewer's time zone. */
export function planLimitDetails(limits: PlanLimits): string[] {
  return shown(limits).map(([name, { percent, resetsAt }]) => {
    const reset = new Date(resetsAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    return `${LABELS[name].long}: ${percent}% used, resets ${reset}`;
  });
}
