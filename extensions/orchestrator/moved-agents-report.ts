/**
 * PiDash shows an async agent from what its worker process reports to the hub. An agent or command
 * that was moved to the background has no worker process, so this Pi reports it in the same way.
 */
import { listSyncAgentRunsWithFinished, onSyncAgentRunOutput, onSyncAgentRunsChanged } from "./sync-agent-runs.js";

export interface MovedAgentReport {
  action: "register" | "event" | "complete";
  payload: Record<string, unknown>;
}

const textEvent = (text: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });

export function reportMovedAgents(send: (report: MovedAgentReport) => void): { resend: () => void; stop: () => void } {
  const reported = new Set<string>();

  const update = (): void => {
    const runs = new Map(listSyncAgentRunsWithFinished().map((run) => [run.id, run]));
    for (const run of runs.values()) {
      if (!run.moved || run.status !== "running" || reported.has(run.id)) continue;
      reported.add(run.id);
      send({
        action: "register",
        payload: { id: run.id, name: run.agent, agent: run.agent, task: run.task.slice(0, 200), cwd: run.cwd, startedAt: run.startedAt },
      });
      if (run.outputTail) send({ action: "event", payload: { id: run.id, event: textEvent(run.outputTail) } });
    }
    for (const id of reported) {
      const run = runs.get(id);
      // A stopped run is over only when its process is gone.
      if (run && run.exited !== true) continue;
      reported.delete(id);
      send({ action: "complete", payload: { id, success: run?.status === "complete" } });
    }
  };

  const unsubscribe = [
    onSyncAgentRunsChanged(update),
    onSyncAgentRunOutput((id, output) => {
      if (reported.has(id)) send({ action: "event", payload: { id, event: typeof output === "string" ? textEvent(output) : output } });
    }),
  ];
  return {
    /** The hub forgets an agent when the connection that reported it is gone. */
    resend: () => {
      reported.clear();
      update();
    },
    stop: () => unsubscribe.forEach((off) => off()),
  };
}
