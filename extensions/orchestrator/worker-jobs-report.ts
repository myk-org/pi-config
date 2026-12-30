/**
 * How the live output of an async job reaches the hub.
 *
 * On the hub's own machine the worker process connects itself. A hub on another machine refuses workers, because a
 * worker cannot prove which session it belongs to. There the worker writes its events to a file, and its Pi reports
 * them over its own connection, like an agent that was moved to the background (`moved-agents-report.ts`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { MovedAgentReport } from "./moved-agents-report.js";
import { getRemoteHubConfig } from "./project-settings.js";

const HUB_EVENTS_FILE = "hub-events.jsonl";
/** A larger event is left out: a frame over the limit of the hub closes the connection of the session. */
const MAX_EVENT_CHARS = 256 * 1024;
/** How much of the earlier output a new connection gets. */
const RESEND_BYTES = 256 * 1024;

/** The hub gives tokens to sessions and peers only, so a worker cannot connect with one. */
export function workersConnectToHub(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PI_WS_TOKEN?.trim()) return false;
  if (env.PI_WS_URL?.trim() || env.PI_WS_HOST?.trim()) return true;
  return getRemoteHubConfig(cwd) === null;
}

/** One line for the events file, or null for an event that is too large. */
export function hubEventLine(ev: any): string | null {
  // An update repeats the whole message so far; the live view needs only what is new.
  const slim = ev?.type === "message_update"
    ? { type: ev.type, assistantMessageEvent: { type: ev.assistantMessageEvent?.type, delta: ev.assistantMessageEvent?.delta } }
    : ev;
  const line = JSON.stringify(slim);
  return line && line.length <= MAX_EVENT_CHARS ? `${line}\n` : null;
}

export function openHubEventsFile(workerDir: string): fs.WriteStream {
  return fs.createWriteStream(path.join(workerDir, HUB_EVENTS_FILE), { flags: "w", mode: 0o600 });
}

/** Complete lines after `offset`; an offset of -1 starts near the end of the file. */
function readNewLines(file: string, offset: number): { lines: string[]; offset: number } {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return { lines: [], offset }; // the worker has not started yet
  }
  try {
    const { size } = fs.fstatSync(fd);
    const start = offset >= 0 ? offset : Math.max(0, size - RESEND_BYTES);
    const buffer = Buffer.alloc(Math.max(0, size - start));
    const text = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, start));
    const end = text.lastIndexOf(10) + 1;
    const lines = text.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
    if (offset < 0 && start > 0) lines.shift(); // probably cut
    return { lines, offset: start + end };
  } finally {
    fs.closeSync(fd);
  }
}

export interface WorkerJob {
  id: string;
  agent: string;
  name?: string;
  task: string;
  status: "queued" | "running" | "complete" | "failed";
  workerDir: string;
  startedAt: number;
  cwd?: string;
  taskId?: string;
}

export function reportWorkerJobs(send: (report: MovedAgentReport) => void): { update: (jobs: Iterable<WorkerJob>) => void; reset: () => void } {
  const offsets = new Map<string, number>();
  const complete = (id: string, success: boolean): void => {
    offsets.delete(id);
    send({ action: "complete", payload: { id, success } });
  };
  return {
    update: (jobs) => {
      const present = new Set<string>();
      for (const job of jobs) {
        present.add(job.id);
        const running = job.status === "running" || job.status === "queued";
        if (!offsets.has(job.id)) {
          if (!running) continue;
          offsets.set(job.id, -1);
          const { id, agent, startedAt, taskId } = job;
          send({
            action: "register",
            payload: { id, name: job.name || agent, agent, task: job.task.slice(0, 200), cwd: job.cwd ?? "", startedAt, taskId },
          });
        }
        const { lines, offset } = readNewLines(path.join(job.workerDir, HUB_EVENTS_FILE), offsets.get(job.id)!);
        offsets.set(job.id, offset);
        for (const line of lines) {
          try {
            send({ action: "event", payload: { id: job.id, event: JSON.parse(line) } });
          } catch { /* a line that a killed worker did not finish */ }
        }
        if (!running) complete(job.id, job.status === "complete");
      }
      for (const id of [...offsets.keys()]) if (!present.has(id)) complete(id, false);
    },
    /** The hub forgets an agent when the connection that reported it is gone, so the next update starts again. */
    reset: () => offsets.clear(),
  };
}
