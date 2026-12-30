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
/** The most that one update reads of a job: older output is left out, the live view needs the newest. Holds any event. */
const MAX_READ_BYTES = 1024 * 1024;
/** The file starts again at this size. The full output of the job is in its own log. */
const MAX_FILE_BYTES = 16 * 1024 * 1024;

type Files = Pick<typeof fs, "openSync" | "fstatSync" | "readSync" | "writeSync" | "ftruncateSync" | "closeSync">;

/**
 * The hub gives tokens to sessions and peers only, so a worker cannot connect with one. A remote hub in the settings
 * goes before an address in the environment, as in the connection of the session itself (`ws-hub/index.ts`).
 */
export function workersConnectToHub(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.PI_WS_TOKEN?.trim() && getRemoteHubConfig(cwd, env) === null;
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

/** Creates the events file. "x" refuses anything that is there already, also a link. */
export function openHubEventsFile(workerDir: string, files: Files = fs): { write: (line: string) => void } {
  const fd = files.openSync(path.join(workerDir, HUB_EVENTS_FILE), "ax", 0o600);
  let size = 0;
  return {
    write: (line) => {
      const bytes = Buffer.from(line, "utf8");
      if (size + bytes.length > MAX_FILE_BYTES) {
        files.ftruncateSync(fd, 0);
        size = 0;
      }
      files.writeSync(fd, bytes);
      size += bytes.length;
    },
  };
}

/** Complete lines after `offset`, of the newest `MAX_READ_BYTES`. */
function readNewLines(file: string, offset: number, files: Files): { lines: string[]; offset: number } {
  let fd: number;
  try {
    // Never through a link, and without waiting when it is a pipe
    fd = files.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return { lines: [], offset }; // the worker has not started yet
  }
  try {
    const stat = files.fstatSync(fd);
    if (!stat.isFile()) return { lines: [], offset };
    const from = offset > stat.size ? 0 : offset; // the worker started the file again
    const start = Math.max(from, stat.size - MAX_READ_BYTES);
    const buffer = Buffer.alloc(stat.size - start);
    const text = buffer.subarray(0, files.readSync(fd, buffer, 0, buffer.length, start));
    const end = text.lastIndexOf(10) + 1;
    const lines = text.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
    if (start > from) lines.shift(); // probably cut
    return { lines, offset: start + end };
  } finally {
    files.closeSync(fd);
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

export function reportWorkerJobs(
  send: (report: MovedAgentReport) => void,
  files: Files = fs,
): { update: (jobs: Iterable<WorkerJob>) => void; reset: () => void } {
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
          offsets.set(job.id, 0);
          const { id, agent, startedAt, taskId } = job;
          send({
            action: "register",
            payload: { id, name: job.name || agent, agent, task: job.task.slice(0, 200), cwd: job.cwd ?? "", startedAt, taskId },
          });
        }
        const { lines, offset } = readNewLines(path.join(job.workerDir, HUB_EVENTS_FILE), offsets.get(job.id)!, files);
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
