import type { SessionActivity } from "../../../activity-state.ts";
import { createLogger } from "./create-logger.ts";

const log = createLogger("pidash-ui");
const warnedActivities = new Set<string>();

interface ActivitySession {
  active: boolean;
  activity?: SessionActivity;
  working?: boolean;
}

export function sessionActivityDisplay(session: ActivitySession): {
  label: "working" | "waiting for input" | "idle" | "offline";
  isWorking: boolean;
  indicatorClassName: string;
  badgeClassName: string;
} {
  const activity = session.activity ?? (session.working ? "working" : "idle");
  if (!session.active) {
    return { label: "offline", isWorking: false, indicatorClassName: "bg-muted-foreground/40", badgeClassName: "bg-muted text-muted-foreground" };
  }
  if (activity === "working") {
    return { label: "working", isWorking: true, indicatorClassName: "bg-green-500 animate-pulse", badgeClassName: "bg-green-500/15 text-green-700 dark:text-green-400" };
  }
  if (activity === "waiting_for_input") {
    return { label: "waiting for input", isWorking: false, indicatorClassName: "bg-amber-400", badgeClassName: "bg-amber-500/15 text-amber-700 dark:text-amber-300" };
  }
  if (activity !== "idle" && !warnedActivities.has(activity)) {
    warnedActivities.add(activity);
    log.warn(`unknown session activity display: activity=${activity}`);
  }
  return { label: "idle", isWorking: false, indicatorClassName: "bg-muted-foreground", badgeClassName: "bg-muted text-muted-foreground" };
}
