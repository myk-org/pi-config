/**
 * `background_command`: run one shell command as an async job, without an LLM (#2179).
 *
 * The job uses the async-agent runner, so it shows up in `/async`, `async_status` and PiDash, can be
 * killed, survives `/reload`, and its result wakes the session.
 */
import type { spawn } from "node:child_process";
import * as path from "node:path";
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/** `agent` of a job that runs a command. No agent file can use it: the tool below never looks one up. */
export const COMMAND_JOB_AGENT = "background-command";
export const BACKGROUND_COMMAND_TOOL = "background_command";

/** The end of the output says how a command finished. Leaves room in MAX_OUTPUT_CHARS for the lines around it. */
const RESULT_TAIL_CHARS = 2_400;
const PARENT_CHECK_MS = 5_000;
/** A line longer than this is passed on in parts; the end stays back, so a secret is not cut in two. */
const MAX_HELD_LINE_CHARS = 64 * 1024;
const HELD_BACK_CHARS = 1024;

/** A `background_command` call as the `bash` call it is, so every bash check applies to it. */
export function asBashCall<T>(event: T): T {
  // The input object is shared on purpose: a check may rewrite the command in place.
  return (event as any)?.toolName === BACKGROUND_COMMAND_TOOL ? { ...event, toolName: "bash" } : event;
}

export function formatCommandResult(outcome: { exitCode: number | null; tail: string; totalChars: number; outputPath: string }): string {
  const { exitCode, tail, totalChars, outputPath } = outcome;
  const shown = tail.slice(-RESULT_TAIL_CHARS);
  const status = exitCode === null ? "Stopped by a signal" : `Exit code: ${exitCode}`;
  const cut = totalChars > shown.length ? `\nLast ${shown.length} of ${totalChars} characters. Full output: ${outputPath}` : "";
  return `${status}${cut}\n\n${shown.trim() || "(no output)"}`;
}

/** Redacts streamed text by whole lines: a chunk can end in the middle of a secret. */
export function redactLines(redact: (text: string) => string, emit: (text: string) => void): { add: (text: string) => void; end: () => void } {
  let held = "";
  const send = (length: number) => {
    const text = held.slice(0, length);
    held = held.slice(length);
    if (text) emit(text);
  };
  return {
    add(text) {
      held += text;
      const lineEnd = Math.max(held.lastIndexOf("\n"), held.lastIndexOf("\r")) + 1;
      if (lineEnd > 0) {
        const lines = redact(held.slice(0, lineEnd));
        held = lines + held.slice(lineEnd);
        send(lines.length);
      }
      if (held.length > MAX_HELD_LINE_CHARS) {
        held = redact(held);
        send(held.length - HELD_BACK_CHARS);
      }
    },
    end() {
      held = redact(held);
      send(held.length);
    },
  };
}

export interface ShellCommandRun {
  command: string;
  cwd: string;
  /** The output is written here as it is, without redaction. */
  outputPath: string;
  /** The Pi that waits for the result. The command stops when it is gone. */
  parentPid?: number;
  onSpawn: (pid: number) => void;
  onText: (text: string) => void;
  /** Applied to everything but the output file. */
  redact?: (text: string) => string;
}

export interface ShellCommandDeps {
  spawn: typeof spawn;
  isAlive: (pid: number) => boolean;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  openLog: (path: string) => Writable;
}

/** Run the command and resolve with the text for the result. Never rejects. */
export function runShellCommand(
  run: ShellCommandRun,
  deps: ShellCommandDeps,
): Promise<{ exitCode: number | null; output: string }> {
  return new Promise((resolve) => {
    const file = deps.openLog(run.outputPath);
    file.on("error", () => {}); // The tail below still reaches the session.
    let tail = "";
    let totalChars = 0;
    const show = (text: string) => {
      totalChars += text.length;
      tail = (tail + text).slice(-RESULT_TAIL_CHARS);
      run.onText(text);
    };
    const shown = run.redact ? redactLines(run.redact, show) : { add: show, end() {} };
    const add = (text: string) => {
      if (!text) return;
      file.write(text);
      shown.add(text);
    };
    // Its own process group, so a pipeline stops together with its shell.
    const child = deps.spawn("bash", ["-c", run.command], { cwd: run.cwd, env: process.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) run.onSpawn(child.pid);
    const killGroup = (signal: NodeJS.Signals) => {
      try { if (child.pid) deps.kill(-child.pid, signal); } catch { /* it ended by itself */ }
    };
    let stopping = false;
    const parentCheck = setInterval(() => {
      if (stopping) return killGroup("SIGKILL"); // It had one interval to end by itself.
      if (!run.parentPid || deps.isAlive(run.parentPid)) return;
      stopping = true;
      killGroup("SIGTERM");
    }, PARENT_CHECK_MS);
    let done = false;
    const finish = (exitCode: number | null) => {
      if (done) return;
      done = true;
      clearInterval(parentCheck);
      if (stopping) killGroup("SIGKILL"); // The shell ended; a process it started may not have.
      shown.end();
      const output = formatCommandResult({ exitCode, tail, totalChars, outputPath: run.outputPath });
      file.end(() => resolve({ exitCode, output }));
      if (file.destroyed) resolve({ exitCode, output });
    };
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder("utf8");
      stream?.on("data", (chunk: Buffer) => add(decoder.write(chunk)));
    }
    child.once("error", (error) => { add(`${error.message}\n`); finish(1); });
    child.once("close", (code) => finish(code));
  });
}

export function commandOutputPath(workerDir: string): string {
  return path.join(workerDir, "command.log");
}
