import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

function harness() {
  const cwd = makeTempDir("async-kill-origin-");
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => void>>();
  const commands = new Map<string, any>();
  const events = new EventEmitter();
  const messages: any[] = [];
  const previousSetInterval = global.setInterval;
  global.setInterval = (() => ({ unref() {}, [Symbol.toPrimitive]: () => 0 })) as unknown as typeof setInterval;
  const pi = {
    on(event: string, handler: (e: unknown, c: any) => void) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    registerTool() {}, registerMessageRenderer() {}, sendMessage(m: any) { messages.push(m); }, events,
  };
  let api!: ReturnType<typeof registerAsyncAgents>;
  withSubagentChildEnv(undefined, () => {
    api = registerAsyncAgents(pi as any, () => {}, { spawnProcess: fakeSpawnProcess(), discoverAgents: () => ({ agents: [fakeAgent("worker")] }) });
  });
  const ctx = { cwd, hasUI: true, ui: { theme: { fg: (_: string, v: string) => v }, custom: async () => null, notify() {} }, sessionManager: { getCwd: () => cwd, getSessionId: () => "test" } };
  handlers.get("session_start")![0]({}, ctx);
  const spawn = (options: Record<string, unknown> = {}) => api.spawnAsyncAgent("worker", "do the thing", cwd, [{ name: "worker" } as any], options);
  const statusJson = (id: string) => JSON.parse(readFileSync(join(cwd, ".pi", "tmp", id, "status.json"), "utf8"));
  const logPath = (id: string) => join(cwd, ".pi", "tmp", id, "output.log");
  return { cwd, api, commands, events, messages, spawn, statusJson, logPath, restore: () => { global.setInterval = previousSetInterval; rmSync(cwd, { recursive: true, force: true }); } };
}

const td = (delta: string) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });

describe("async kill origin attribution & output.log recovery (issue #816)", () => {
  it("attributes user, orchestrator, pitasks RPC, pidash, grouped, and invalid/prototype origins safely (and leaves corrupt status.json untouched)", async () => {
    const h = harness();
    try {
      assert.equal(h.commands.has("async-kill"), false);

      // Direct user, orchestrator (grouped), pidash, and pitasks RPC origins
      const jUser = h.spawn();
      h.api.killAsyncAgent(jUser.id, "user");
      assert.equal(h.statusJson(jUser.id).killOrigin, "user");
      assert.match(h.messages.at(-1).content, /Killed by user/);

      const jOrch = h.spawn({ groupId: "group-886" });
      h.api.killAsyncAgent(jOrch.id, "orchestrator");
      assert.equal(h.statusJson(jOrch.id).killOrigin, "orchestrator");
      assert.match(h.messages.at(-1).content, /## Async Agent Result: .* — Killed by orchestrator/);

      const jRpc = h.spawn();
      const replyP = new Promise<any>((r) => h.events.once("subagents:rpc:stop:reply:stop-1", r));
      h.events.emit("subagents:rpc:stop", { requestId: "stop-1", agentId: jRpc.id });
      assert.equal((await replyP).success, true);
      assert.equal(h.statusJson(jRpc.id).killOrigin, "task-system");
      assert.match(h.messages.at(-1).content, /Killed by task system/);

      const jDash = h.spawn();
      h.events.emit("pidash:async-kill", jDash.id);
      assert.equal(h.statusJson(jDash.id).killOrigin, "user");

      // Invalid & Object.prototype keys fall back to user without leaking function source
      for (const bad of ["invalid-origin", "toString"]) {
        const j = h.spawn();
        h.api.killAsyncAgent(j.id, bad as any);
        assert.equal(h.statusJson(j.id).killOrigin, "user");
        assert.equal(h.statusJson(j.id).output, "Killed by user");
      }

      // Corrupt status.json left untouched
      const jCorrupt = h.spawn();
      const sPath = join(h.cwd, ".pi", "tmp", jCorrupt.id, "status.json");
      writeFileSync(sPath, "{corrupt-json", "utf8");
      h.api.killAsyncAgent(jCorrupt.id, "user");
      assert.equal(readFileSync(sPath, "utf8"), "{corrupt-json");
    } finally { h.restore(); }
  });

  it("says in the delivered result that the job ran on another model (#2107)", async () => {
    const h = harness();
    try {
      const job = h.spawn();
      const tmp = join(h.cwd, ".pi", "tmp");
      const resultsDir = readdirSync(tmp).find((name) => name.includes("results"))!;
      writeFileSync(join(tmp, resultsDir, `${job.id}.json`), JSON.stringify({
        id: job.id, success: true, output: "the answer", exitCode: 0, durationMs: 10,
        modelFallback: { from: "own/small", to: "main/big", reason: "401" },
      }));
      for (let i = 0; i < 100 && h.messages.length === 0; i++) await sleep(50);
      assert.match(String(h.messages.at(-1)?.content), /Ran on main\/big instead of own\/small \(401\)\n\nthe answer/);
    } finally { h.restore(); }
  });

  it("passes orchestrator origin when the subagent tool executes asyncKill", async () => {
    const calls: Array<{ target: string; origin: unknown }> = [];
    let tool: any;
    const fakePi = {
      on() {}, registerCommand() {}, registerMessageRenderer() {}, sendMessage() {},
      registerTool(def: any) { if (def.name === "subagent") tool = def; },
      events: { on: () => () => {}, emit() {} },
    };
    withSubagentChildEnv(undefined, () => {
      registerSubagentTool(
        fakePi as any,
        () => ({ id: "unused" }),
        (target, origin) => { calls.push({ target, origin }); return { killed: [target], errors: [] }; },
      );
    });
    assert.ok(tool, "subagent tool must be registered");
    const res = await tool.execute("call-kill", { asyncKill: "worker-1" }, undefined, undefined, { cwd: process.cwd() });
    assert.deepEqual(calls, [{ target: "worker-1", origin: "orchestrator" }]);
    assert.match(res.content[0].text, /Killed: worker-1/);
  });

  it("recovers readable streamed output below kill label while filtering thinking, tool_update, toolcall_delta, and stderr", () => {
    const h = harness();
    try {
      const job = h.spawn();
      writeFileSync(
        h.logPath(job.id),
        [
          td("Hel"), td("lo"), td(" world\n"),
          JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "echo MARKER" } }),
          JSON.stringify({ type: "tool_execution_update", toolCallId: "c1", partialResult: { content: [{ type: "text", text: "LIVE_STDOUT_MARKER\n" }] } }),
          JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "PRIVATE_THINKING" } }),
          JSON.stringify({ type: "token_usage", input: 10, output: 4 }),
          JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: '{"command":"RAWARG"}' } }),
          `Error: cannot open "/tmp/STDERRDIAG.sock": ENOENT`,
          `{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","delta":"{\\"cmd\\":\\"TRUNCARG`,
        ].join("\n"),
        { mode: 0o600 },
      );
      h.api.killAsyncAgent(job.id, "task-system");
      const status = h.statusJson(job.id);
      const delivered = String(h.messages.at(-1).content);
      assert.ok(status.output.indexOf("Killed by task system") < status.output.indexOf("Hello world"));
      assert.match(delivered, /Hello world/);
      assert.match(delivered, /echo MARKER/);
      for (const leak of ["PRIVATE_THINKING", "LIVE_STDOUT_MARKER", "RAWARG", "TRUNCARG", "STDERRDIAG", "token_usage"]) {
        assert.equal(delivered.includes(leak), false, `must not leak ${leak}`);
      }

      // Partial mid-write final text_delta on small log is recovered
      const jPart = h.spawn();
      writeFileSync(h.logPath(jPart.id), `${td("earlier\n")}\n{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"MIDWRITEDELTA`, { mode: 0o600 });
      h.api.killAsyncAgent(jPart.id, "user");
      assert.match(String(h.messages.at(-1).content), /earlier.*MIDWRITEDELTA/s);
    } finally { h.restore(); }
  });

  it("handles 256KiB bounded tail reads (exact boundary, oversized event, partial tail) and keeps newest lines within delivery budget", () => {
    const h = harness();
    try {
      const TAIL = 256 * 1024;
      const bigRec = `${td("old ".repeat(200_000))}\n`;

      // 1. Exact tail boundary record survives
      const jBound = h.spawn();
      const bRec = `${td("BOUNDARYMARKER\n")}\n`;
      writeFileSync(h.logPath(jBound.id), bigRec + "\n".repeat(50) + bRec + "\n".repeat(TAIL - bRec.length), { mode: 0o600 });
      h.api.killAsyncAgent(jBound.id, "user");
      assert.match(String(h.messages.at(-1).content), /BOUNDARYMARKER/);

      // 2. Single giant event spanning >256KiB tail recovers its trailing delta
      const jGiant = h.spawn();
      writeFileSync(h.logPath(jGiant.id), `${td(`${"y".repeat(300 * 1024)} GIANTMARKER`)}\n`, { mode: 0o600 });
      h.api.killAsyncAgent(jGiant.id, "user");
      assert.match(String(h.messages.at(-1).content), /GIANTMARKER/);

      // 3. Partial final text_delta in bounded tail recovers
      const jTailPart = h.spawn();
      writeFileSync(h.logPath(jTailPart.id), bigRec + "\n".repeat(TAIL) + `{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"TAILFINALDELTA`, { mode: 0o600 });
      h.api.killAsyncAgent(jTailPart.id, "user");
      assert.match(String(h.messages.at(-1).content), /TAILFINALDELTA/);

      // 4. Chatty log exceeding delivery budget keeps newest lines and stays byte-identical to status.json
      const jChatty = h.spawn();
      writeFileSync(h.logPath(jChatty.id), Array.from({ length: 4000 }, (_, i) => td(`line ${i} ${"x".repeat(20)}\n`)).join("\n"), { mode: 0o600 });
      h.api.killAsyncAgent(jChatty.id, "user");
      const delivered = String(h.messages.at(-1).content);
      assert.match(delivered, /earlier output truncated.*line 3999/s);
      assert.equal(delivered.includes("line 0 x"), false);
      assert.ok(delivered.length <= 3200);
      assert.equal(h.statusJson(jChatty.id).output, delivered.slice(delivered.lastIndexOf("\n\n") + 2));
    } finally { h.restore(); }
  });
});
