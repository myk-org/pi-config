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
/** With redaction on, the views get only the end of what is held. */
const MAX_HELD_CHARS = 1024 * 1024;
const MAX_REDACTED_VIEW_CHARS = 64 * 1024;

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

export interface ShellCommandRun {
  command: string;
  cwd: string;
  /** The output is written here as it is, without redaction. */
  outputPath: string;
  /** The Pi that waits for the result. The command stops when it is gone. */
  parentPid?: number;
  onSpawn: (pid: number) => void;
  onText: (text: string) => void;
  /** Applied to everything but the output file. Output is then shown when the command ends: a secret can span lines. */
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
    let held = "";
    const show = (text: string) => {
      tail = (tail + text).slice(-RESULT_TAIL_CHARS);
      run.onText(text);
    };
    const add = (text: string) => {
      if (!text) return;
      file.write(text);
      totalChars += text.length;
      if (run.redact) held = (held + text).slice(-MAX_HELD_CHARS);
      else show(text);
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
      if (run.redact && held) {
        const safe = run.redact(held);
        // When the start was dropped, the text may begin with half a secret, which nothing recognizes.
        show(safe.slice(totalChars > held.length ? MAX_REDACTED_VIEW_CHARS : 0).slice(-MAX_REDACTED_VIEW_CHARS));
      }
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
