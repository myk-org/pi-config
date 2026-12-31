/** `background_command`: a shell command as an async job, without an LLM (#2179). */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { describe, it, mock } from "node:test";
import { asBashCall, runShellCommand } from "../../../extensions/orchestrator/background-command.ts";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.ts";
import { withSubagentChildEnv } from "../helpers/subagent-env.ts";

const OUTPUT_PATH = "/work/demo/command.log";

/** A fake child, and an output file that is kept in memory. */
function start(options: { parentAlive?: () => boolean; redact?: (text: string) => string } = {}) {
  const calls: unknown[][] = [];
  const signals: unknown[][] = [];
  const texts: string[] = [];
  let log = "";
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const result = runShellCommand(
    { command: "make all", cwd: "/work/demo", outputPath: OUTPUT_PATH, parentPid: 41, onSpawn() {}, onText: (text) => texts.push(text), redact: options.redact },
    {
      spawn: ((...args: unknown[]) => { calls.push(args); return child; }) as any,
      isAlive: options.parentAlive ?? (() => true),
      kill: (...args) => { signals.push(args); },
      openLog: () => new Writable({ write(chunk, _encoding, done) { log += String(chunk); done(); } }),
    },
  );
  return { child, result, calls, signals, texts, log: () => log };
}

async function run(chunks: Buffer[], code: number | null) {
  const job = start();
  for (const chunk of chunks) job.child.stdout.emit("data", chunk);
  job.child.emit("close", code);
  return { ...job, ...(await job.result) };
}

describe("runShellCommand", () => {

  it("does not report a command that a signal stopped as successful", async () => {
    const res = await run([], null);
    assert.equal(res.exitCode, null);
    assert.match(res.output, /^Stopped by a signal/);
  });

  it("keeps a secret that spans lines and chunks out of the live views and the result", async () => {
    const secret = `-----BEGIN KEY-----\n${"k".repeat(3000)}\n-----END KEY-----`;
    const job = start({ redact: (text) => text.replaceAll(secret, "[SECRET]") });
    for (const part of ["ok\n", secret.slice(0, 2500), secret.slice(2500), "\ndone"]) job.child.stdout.emit("data", Buffer.from(part));
    assert.deepEqual(job.texts, [], "nothing is shown before all of it can be checked");
    job.child.emit("close", 0);
    assert.equal((await job.result).output, `Exit code: 0\nLast 16 of ${secret.length + 8} characters. Full output: ${OUTPUT_PATH}\n\nok\n[SECRET]\ndone`);
    assert.equal(job.texts.join(""), "ok\n[SECRET]\ndone");
    assert.ok(job.log().includes(secret), "the private file keeps the real output");
  });

  it("never shows the rest of a secret that the output limit cut in half", async () => {
    const job = start({ redact: (text) => text.replaceAll("k".repeat(1000), "").replaceAll("HEAD-TAIL", "") });
    for (const part of ["HEAD-TAIL", "k".repeat(1024 * 1024 - 4 - 576), "x".repeat(576)]) job.child.stdout.emit("data", Buffer.from(part));
    job.child.emit("close", 0);
    assert.doesNotMatch((await job.result).output + job.texts.join(""), /TAIL/);
  });

  it("stops the whole process group when Pi is gone, also when the command ignores SIGTERM", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      let alive = true;
      const job = start({ parentAlive: () => alive });
      mock.timers.tick(5_000);
      assert.deepEqual(job.signals, []);
      alive = false;
      mock.timers.tick(10_000);
      assert.deepEqual(job.signals, [[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
      job.child.emit("close", null);
      await job.result;
    } finally { mock.timers.reset(); }
  });
});

describe("bash checks on background_command", () => {
  it("blocks a command that bash would block, and applies a rewrite to the real call", async () => {
    const handlers: Array<(event: any, ctx: any) => Promise<any>> = [];
    const pi = {
      on: (name: string, fn: any) => { if (name === "tool_call") handlers.push(fn); },
      registerCommand() {}, registerTool() {}, getAllTools: () => [], events: new EventEmitter(),
    };
    withSubagentChildEnv(undefined, () => { registerEnforcement(pi as any, false); });
    const ctx = { cwd: "/work/demo", hasUI: false, sessionManager: { getSessionId: () => "s1" }, ui: {} };
    const call = async (toolName: string) => {
      for (const handler of handlers) {
        const res = await handler({ toolName, toolCallId: "c1", input: { command: "dd if=/dev/zero of=/dev/sda" } }, ctx);
        if (res?.block) return res.reason;
      }
      return undefined;
    };
    const reason = await call("bash");
    assert.ok(reason, "bash blocks this command");
    assert.equal(await call("background_command"), reason);

    const event = { toolName: "background_command", input: { command: "a" } };
    asBashCall(event).input.command = "b";
    assert.equal(event.input.command, "b");
    assert.equal(event.toolName, "background_command");
  });
});
