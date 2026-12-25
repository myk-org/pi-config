/** `background_command`: a shell command as an async job, without an LLM (#2179). */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { asBashCall, runShellCommand } from "../../../extensions/orchestrator/background-command.ts";
import { registerBackgroundCommand } from "../../../extensions/orchestrator/background-command-tool.ts";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.ts";
import { withSubagentChildEnv } from "../helpers/subagent-env.ts";
import { makeTempDir } from "../helpers/temp-dirs.ts";

const dirs: string[] = [];
const tempDir = () => { const dir = makeTempDir("background-command-"); dirs.push(dir); return dir; };
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** Runs a fake child that writes `chunks` and ends with `code`. */
async function run(chunks: Buffer[], code: number | null) {
  const outputPath = join(tempDir(), "command.log");
  const calls: unknown[][] = [];
  const texts: string[] = [];
  const child = Object.assign(new EventEmitter(), { pid: undefined, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const spawn = ((...args: unknown[]) => { calls.push(args); return child; }) as any;
  const result = runShellCommand(
    { command: "make all", cwd: "/work/demo", outputPath, onSpawn() {}, onText: (text) => texts.push(text) },
    { spawn, isAlive: () => true },
  );
  for (const chunk of chunks) child.stdout.emit("data", chunk);
  child.emit("close", code);
  return { ...(await result), calls, texts, outputPath, log: () => readFileSync(outputPath, "utf8") };
}

describe("runShellCommand", () => {
  it("runs the command as given and reports its exit code and output", async () => {
    const euro = Buffer.from("price: €5\n");
    const res = await run([euro.subarray(0, 8), euro.subarray(8)], 3);
    assert.deepEqual(res.calls[0]!.slice(0, 2), ["bash", ["-c", "make all"]]);
    assert.equal(res.exitCode, 3);
    assert.equal(res.output, "Exit code: 3\n\nprice: €5");
    assert.equal(res.log(), "price: €5\n", "a character split between two chunks stays whole");
  });

  it("keeps the end of a long output in the result and all of it in the file", async () => {
    const res = await run([Buffer.from("START" + "x".repeat(10_000)), Buffer.from("THE END")], 0);
    assert.match(res.output, /THE END$/);
    assert.doesNotMatch(res.output, /START/);
    assert.ok(res.output.includes(res.outputPath), "the result names the full output");
    assert.ok(res.output.length < 3000, "fits in the delivery budget");
    assert.match(res.log(), /^START.*THE END$/s);
  });

  it("does not report a command that a signal stopped as successful", async () => {
    const res = await run([], null);
    assert.equal(res.exitCode, null);
    assert.match(res.output, /^Stopped by a signal/);
  });
});

describe("background_command tool", () => {
  function register(spawnResult: { id: string; error?: string }) {
    const tools = new Map<string, any>();
    const spawned: any[][] = [];
    withSubagentChildEnv(undefined, () => {
      registerBackgroundCommand({ registerTool: (tool: any) => tools.set(tool.name, tool) } as any, (...args) => { spawned.push(args); return spawnResult; });
    });
    return { tool: tools.get("background_command"), spawned };
  }

  it("starts a job without an agent and reports a failed start", async () => {
    const ok = register({ id: "background-command-1" });
    const ctx = { cwd: "/work/demo", sessionManager: { getSessionId: () => "s1" } };
    const res = await ok.tool.execute("c1", { command: "make all", name: "build" }, undefined, undefined, ctx);
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /background-command-1/);
    const [, , cwd, agents, options] = ok.spawned[0]!;
    assert.deepEqual([cwd, agents, options.command, options.name, options.sessionId], ["/work/demo", [], "make all", "build", "s1"]);

    const failed = await register({ id: "", error: "no runner" }).tool.execute("c2", { command: "make" }, undefined, undefined, ctx);
    assert.equal(failed.isError, true);
  });

  it("is not offered to a subagent, which ends before a result could arrive", () => {
    const tools: string[] = [];
    withSubagentChildEnv("1", () => { registerBackgroundCommand({ registerTool: (tool: any) => tools.push(tool.name) } as any, () => ({ id: "x" })); });
    assert.deepEqual(tools, []);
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
    const ctx = { cwd: tempDir(), hasUI: false, sessionManager: { getSessionId: () => "s1" }, ui: {} };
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
