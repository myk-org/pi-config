/** Claude plan limits as the hub keeps them, and the one text the TUI and PiDash show. */

export interface ClaudeLimitWindow {
  /** 0-100. */
  percent: number;
  /** Epoch ms. */
  resetsAt: number;
}

export const CLAUDE_LIMIT_NAMES = ["five_hour", "seven_day"] as const;
export type ClaudeLimitName = (typeof CLAUDE_LIMIT_NAMES)[number];
export type ClaudeLimitWindows = Partial<Record<ClaudeLimitName, ClaudeLimitWindow>>;

/** What the hub publishes: only windows that have not been reset yet. */
export type ClaudeLimits = ClaudeLimitWindows & { warning: boolean };

/** Peer to hub: the session's model, account and newest limits. */
export const CLAUDE_LIMITS_REPORT_EVENT = "claude.limits_report";
/** Hub to peer: `{ limits: ClaudeLimits | null }`. */
export const CLAUDE_LIMITS_EVENT = "claude.limits";

const LABELS: Record<ClaudeLimitName, { short: string; long: string }> = {
  five_hour: { short: "5h", long: "5-hour limit" },
  seven_day: { short: "week", long: "Weekly limit" },
};

/** Reads windows from untrusted data. `convert` names the units of the source; a bad window is left out. */
export function readClaudeWindows(
  source: unknown,
  convert: (window: Record<string, unknown>) => { percent: unknown; resetsAt: unknown },
): ClaudeLimitWindows | undefined {
  if (!source || typeof source !== "object") return undefined;
  const windows: ClaudeLimitWindows = {};
  for (const name of CLAUDE_LIMIT_NAMES) {
    const raw = (source as Record<string, unknown>)[name];
    if (!raw || typeof raw !== "object") continue;
    const { percent, resetsAt } = convert(raw as Record<string, unknown>);
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) continue;
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) continue;
    windows[name] = { percent: Math.round(percent), resetsAt };
  }
  return Object.keys(windows).length > 0 ? windows : undefined;
}

function shown(limits: ClaudeLimits): Array<[ClaudeLimitName, ClaudeLimitWindow]> {
  return CLAUDE_LIMIT_NAMES.flatMap((name) => (limits[name] ? [[name, limits[name]] as [ClaudeLimitName, ClaudeLimitWindow]] : []));
}

/** `Claude 5h 4% · week 0%` */
export function formatClaudeLimits(limits: ClaudeLimits): string {
  return `Claude ${shown(limits).map(([name, { percent }]) => `${LABELS[name].short} ${percent}%`).join(" · ")}`;
}

/** One line per window, with its reset time in the viewer's time zone. */
export function claudeLimitDetails(limits: ClaudeLimits): string[] {
  return shown(limits).map(([name, { percent, resetsAt }]) => {
    const reset = new Date(resetsAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    return `${LABELS[name].long}: ${percent}% used, resets ${reset}`;
  });
}
