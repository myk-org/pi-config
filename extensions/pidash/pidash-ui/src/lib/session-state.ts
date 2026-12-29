import type { SessionInfo } from "../types.ts";
import { isPeerBusy } from "../../../../coms/coms-registry-core.ts";
import { sessionActivityDisplay } from "./activity-display.ts";
import { isSessionWaitingForInput, type SidebarProjectGroup, type SidebarSessionNode, type SidebarSessionPartitions } from "./pidash-ux-helpers.ts";

export type SidebarGrouping = "state" | "project";

export function runningAsyncAgentCount(s: SessionInfo): number {
  return s.active && typeof s.runningAsyncAgents === "number" && s.runningAsyncAgents > 0 ? s.runningAsyncAgents : 0;
}

export function isSessionBusy(s: SessionInfo): boolean {
  if (!s.active) return false;
  return isPeerBusy({ busy: sessionActivityDisplay(s).isWorking, workload: { agents: runningAsyncAgentCount(s) } });
}

/** Ids cannot match a project group: those are absolute paths or Coms project names. */
export const STATE_GROUPS = [
  { id: "state:needs-you", name: "Needs you" },
  { id: "state:working", name: "Working" },
  { id: "state:idle", name: "Idle" },
] as const;

/**
 * Replace the project groups by "Needs you", "Working" and "Idle". A session keeps its nested peers
 * and subagents, and stands where the most urgent of them belongs. Empty groups are left out.
 */
export function groupSidebarByState(
  partitions: SidebarSessionPartitions,
  extraAttentionIds?: ReadonlySet<string>,
): SidebarSessionPartitions {
  const groups: SidebarProjectGroup[] = STATE_GROUPS.map((g) => ({
    ...g, cwd: "", nodes: [], projectPeers: [], projectSubagents: [], sessions: [],
  }));
  const orphanSubagents = [...partitions.orphanSubagents];
  const withSubagents = (s: SessionInfo) => [s, ...(partitions.subagentsByParent.get(s.sessionId) ?? [])];
  const family = (node: SidebarSessionNode) => [node.session, ...node.children].flatMap(withSubagents);
  for (const project of partitions.groups) {
    orphanSubagents.push(...project.projectSubagents);
    for (const node of [...project.nodes, ...project.projectPeers.map((session) => ({ session, children: [] }))]) {
      const all = family(node);
      const rank = all.some((s) => isSessionWaitingForInput(s, extraAttentionIds)) ? 0 : all.some(isSessionBusy) ? 1 : 2;
      groups[rank].nodes.push(node);
    }
  }
  for (const group of groups) {
    group.nodes.sort((a, b) => Number(b.session.active) - Number(a.session.active));
    // Same order as the rows: subagents of the parent come before its peers.
    group.sessions = group.nodes.flatMap(family);
  }
  return { ...partitions, groups: groups.filter((g) => g.nodes.length > 0), orphanSubagents };
}

/** Changes when a session reports new decision model numbers, so the open card loads them again. */
export function decisionStatsRevision(sessions: readonly SessionInfo[]): string {
  return sessions
    .filter((s) => s.decisionModelStats)
    .map((s) =>
      `${s.sessionId}:${s.decisionModelStats!.calls}:${s.decisionModelStats!.flagged}:${s.decisionModelStats!.fallbacks}:${s.decisionModelStats!.totalInputTokens}:${s.decisionModelStats!.costUsd}:${s.decisionModelStats!.lastUpdatedAt ?? ""}`)
    .join("|");
}
