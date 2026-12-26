import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { chainStoppedNote, planSpawnExitRecovery, recoverStalledChainHooks, registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { addReviewerPending, markNeedsReview, markTestsPassed, readReviewState, recordReviewerResult, resetReviewState } from "../../../extensions/orchestrator/pi-config-review-state.js";
import { setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

let restoreHome: (() => void) | undefined;
before(() => {
  restoreHome = withIsolatedHome(makeTempDir("async-delivery-home-"));
  setGlobalSessionId("async-delivery-wiring-test");
});
after(() => { restoreHome?.(); });

const reviewerOutput = JSON.stringify({ findings: Array.from({ length: 100 }, () => ({ detail: "sensitive ".repeat(80) })) });

function harness(options: { cwd?: string } = {}) {
  const cwd = options.cwd ?? makeTempDir("async-delivery-runtime-");
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => void>>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const events = new EventEmitter();
  const messages: any[] = [];
  let rejectedSends = 0, overlayOpens = 0;
  let poller: (() => void) | undefined;
  const previousSetInterval = global.setInterval;
  global.setInterval = ((fn: () => void) => { poller = fn; return { unref() {}, [Symbol.toPrimitive]: () => 0 }; }) as typeof setInterval;
  const pi = {
    on(event: string, h: (e: unknown, c: any) => void) { handlers.set(event, [...(handlers.get(event) ?? []), h]); },
    registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    registerTool() {}, registerMessageRenderer() {},
    sendMessage(m: any) { if (rejectedSends > 0) { rejectedSends--; throw new Error("temp fail"); } messages.push(m); },
    events,
  };
  let api!: ReturnType<typeof registerAsyncAgents>;
  withSubagentChildEnv(undefined, () => {
    api = registerAsyncAgents(pi as any, () => {}, { spawnProcess: fakeSpawnProcess(), discoverAgents: () => ({ agents: [fakeAgent("worker"), { ...fakeAgent("background-job"), internal: true }] }) });
  });
  const ctx = { cwd, hasUI: true, ui: { theme: { fg: (_: string, v: string) => v }, custom: async () => { overlayOpens++; return null; }, notify() {} }, sessionManager: { getCwd: () => cwd, getSessionId: () => "test" } };
  handlers.get("session_start")![0]({}, ctx);
  const resultDir = () => join(cwd, ".pi", "tmp", readdirSync(join(cwd, ".pi", "tmp")).find((n) => n.startsWith(`async-results-pid-${process.pid}`))!);
  const triggerPoller = () => { assert.ok(poller); poller(); };
  const result = (id: string, output = reviewerOutput, agent = "code-reviewer-runtime", data: { status?: object; success?: boolean; exitCode?: number } = {}) => {
    const { status = {}, success = true, exitCode = success ? 0 : 1 } = data;
    writeFileSync(join(cwd, ".pi", "tmp", id, "status.json"), JSON.stringify({ runId: id, state: "running", pid: process.pid, ...status }));
    writeFileSync(join(resultDir(), `${id}.json`), JSON.stringify({ id, agent, task: "review", success, output, durationMs: 1, exitCode }));
    triggerPoller();
  };
  const spawn = (groupId?: string, agent = "code-reviewer-runtime") => api.spawnAsyncAgent(agent, "review", cwd, [{ name: agent } as any], { groupId });
  return {
    cwd, api, commands, ctx, events, messages, overlayOpens: () => overlayOpens, result, resultDir, spawn, triggerPoller,
    rejectNextSend: (n = 1) => { rejectedSends += n; },
    restore: () => { try { handlers.get("session_shutdown")![0]({}, ctx); } finally { global.setInterval = previousSetInterval; rmSync(cwd, { recursive: true, force: true }); } },
  };
}

async function eventually(predicate: () => boolean, timeoutMs = 5_000) {
  const dl = Date.now() + timeoutMs;
  while (!predicate()) { assert.ok(Date.now() < dl, "timed out"); await new Promise((r) => setTimeout(r, 10)); }
}

const hasPersistedOutput = (cwd: string, id: string) => { try { return "output" in JSON.parse(readFileSync(join(cwd, ".pi", "tmp", id, "status.json"), "utf8")); } catch { return false; } };

describe("async delivery formatter runtime wiring & recovery (#803, #1110)", () => {
  it("formats immediate, persisted, grouped, reconciled, and zombie reviewer deliveries while preserving tests_passed", async () => {
    const h = harness();
    try {
      // Immediate & persisted truncated reviewer JSON
      const solo = h.spawn();
      h.result(solo.id);
      assert.equal(h.messages.length, 1);
      assert.match(h.messages[0].content, /"truncated":true/);
      assert.match(JSON.parse(readFileSync(join(h.cwd, ".pi", "tmp", solo.id, "status.json"), "utf8")).output, /"truncated":true/);

      // Grouped reviewers coalesce & non-blocked sibling delivers while sibling runs (#1110)
      const g1 = h.spawn("grp", "code-reviewer-quality");
      const g2 = h.spawn("grp", "code-reviewer-security");
      h.result(g1.id, reviewerOutput, "code-reviewer-quality");
      h.result(g2.id, reviewerOutput, "code-reviewer-security");
      await eventually(() => h.messages.length === 2);
      assert.equal((h.messages[1].content.match(/"truncated":true/g) ?? []).length, 2);

      const gFin = h.spawn("grp2", "worker-finished");
      h.spawn("grp2", "worker-running");
      h.result(gFin.id, "done", "worker-finished");
      await eventually(() => h.messages.length === 3);
      assert.match(h.messages[2].content, /worker-finished/);

      // /async command & RPC spawn event
      await h.commands.get("async")!.handler("", h.ctx);
      assert.equal(h.overlayOpens(), 1);
      const rpcReply = new Promise<any>((r) => h.events.once("subagents:rpc:spawn:reply:s1", r));
      h.events.emit("subagents:rpc:spawn", { requestId: "s1", type: "worker", prompt: "rpc", options: { cwd: h.cwd } });
      assert.equal((await rpcReply).success, true);
      const refused = new Promise<any>((r) => h.events.once("subagents:rpc:spawn:reply:s2", r));
      h.events.emit("subagents:rpc:spawn", { requestId: "s2", type: "background-job", prompt: "rpc", options: { cwd: h.cwd } });
      assert.match((await refused).error, /Unknown agent: "background-job"/, "only pi-config itself starts an internal agent");
    } finally { h.restore(); }
  });

  it("keeps tests_passed true and delivers reconciled failed test-runner results after send failures", async () => {
    const h = harness();
    try {
      markNeedsReview(h.cwd);
      markTestsPassed(h.cwd);
      // Zombie test-automator failure never flips tests_passed back to false
      const tZomb = h.spawn(undefined, "test-automator");
      h.result(tZomb.id, "Failed", "test-automator", { success: false, status: { pid: 999_999_999 } });
      assert.match(h.messages[0].content, /test-automator/);
      assert.equal(readReviewState(h.cwd).tests_passed, true);

      // Failed ingestion + reconciliation delivery retries cleanly on next poll without flipping tests_passed
      h.rejectNextSend(2);
      const tRec = h.spawn(undefined, "test-runner");
      h.result(tRec.id, "Failed", "test-runner", { success: false });
      await eventually(() => hasPersistedOutput(h.cwd, tRec.id));
      assert.equal(h.messages.some((m) => m.content.includes("test-runner")), false);
      h.triggerPoller();
      assert.match(h.messages[1].content, /test-runner/);
      assert.equal(readReviewState(h.cwd).tests_passed, true);
    } finally { h.restore(); }
  });

  it("defers terminal delivery until result lands, survives reload restore, and handles late results without mutating review state", async () => {
    const h = harness();
    try {
      // 1. Restored undelivered terminal worker dir survives reload and delivers when result file lands
      const jRest = h.spawn();
      const wDir = join(h.cwd, ".pi", "tmp", jRest.id);
      const rDir = h.resultDir();
      writeFileSync(join(wDir, "status.json"), JSON.stringify({ runId: jRest.id, agent: "code-reviewer-runtime", state: "complete", startedAt: Date.now(), lastUpdate: Date.now() }));
      const reloaded = harness({ cwd: h.cwd });
      try {
        assert.ok(existsSync(wDir));
        assert.equal(reloaded.messages.length, 0);
        writeFileSync(join(rDir, `${jRest.id}.json`), JSON.stringify({ id: jRest.id, agent: "code-reviewer-runtime", task: "r", success: true, output: "restored findings", durationMs: 1, exitCode: 0 }));
        reloaded.triggerPoller();
        await eventually(() => reloaded.messages.length === 1);
        assert.match(reloaded.messages[0].content, /restored findings/);
      } finally { reloaded.restore(); }

      // A stopped job whose message failed keeps who stopped it over a reload.
      const jKilled = h.spawn();
      writeFileSync(join(h.cwd, ".pi", "tmp", jKilled.id, "status.json"), JSON.stringify({ runId: jKilled.id, agent: "worker", state: "running", startedAt: Date.now() }));
      h.rejectNextSend();
      h.api.killAsyncAgent(jKilled.id, "orchestrator");
      const again = harness({ cwd: h.cwd });
      try {
        again.triggerPoller();
        await eventually(() => again.messages.length === 1);
        assert.match(again.messages[0].content, /Killed by orchestrator\n\nTask/);
      } finally { again.restore(); }
    } finally { h.restore(); }

    // 2. Late reviewer result after timeout fallback delivers once without touching review state
    const h2 = harness();
    try {
      const jLate = h2.spawn();
      writeFileSync(join(h2.cwd, ".pi", "tmp", jLate.id, "status.json"), JSON.stringify({ runId: jLate.id, agent: "code-reviewer-runtime", state: "complete", startedAt: Date.now() - 60_000, lastUpdate: Date.now() - 60_000 }));
      h2.triggerPoller();
      await eventually(() => h2.messages.length === 1);
      resetReviewState(h2.cwd);
      addReviewerPending(h2.cwd, "code-reviewer-runtime", { kind: "other", id: "late" } as any);
      recordReviewerResult(h2.cwd, "code-reviewer-runtime", 0);
      const beforeState = readReviewState(h2.cwd);
      writeFileSync(join(h2.resultDir(), `${jLate.id}.json`), JSON.stringify({ id: jLate.id, agent: "code-reviewer-runtime", task: "r", success: true, output: reviewerOutput, durationMs: 1, exitCode: 0 }));
      h2.rejectNextSend();
      h2.triggerPoller();
      await eventually(() => h2.messages.length === 2);
      assert.deepEqual(readReviewState(h2.cwd), beforeState);
      assert.match(h2.messages[1].content, /AFTER the delivery timeout.*review state was NOT updated/s);
      h2.triggerPoller();
      assert.equal(h2.messages.length, 2);
    } finally { h2.restore(); }
  });

  it("suppresses killed hooks across retries, withholds/recovers stalled chain hooks, and auto-completes tasks under stale ctx", async () => {
    const h = harness();
    const storePath = join(h.cwd, ".pi", "tasks", "tasks.json");
    const prevTasks = process.env.PI_TASKS;
    try {
      // 1. Killed job never fires onComplete even after retry
      let killedFired = 0;
      const jKill = h.api.spawnAsyncAgent("worker-k", "r", h.cwd, [{ name: "worker-k" } as any], { onComplete: () => { killedFired++; } });
      h.rejectNextSend();
      h.api.killAsyncAgent(jKill.id);
      h.triggerPoller();
      assert.equal(killedFired, 0);
      assert.match(h.messages[0].content, /Killed by user/);

      // 2. Withheld chain hook waits for real late text
      const chainFired: string[] = [];
      const jChain = h.api.spawnAsyncAgent("worker-c", "s1", h.cwd, [{ name: "worker-c" } as any], { onComplete: (r) => chainFired.push(r.text), chain: { steps: [{ agent: "worker-c", task: "s1" }], index: 0, previous: "" } });
      writeFileSync(join(h.cwd, ".pi", "tmp", jChain.id, "status.json"), JSON.stringify({ runId: jChain.id, agent: "worker-c", state: "complete", startedAt: Date.now() - 60_000, lastUpdate: Date.now() - 60_000 }));
      h.triggerPoller();
      await eventually(() => h.messages.length === 2);
      assert.deepEqual(chainFired, []);
      writeFileSync(join(h.resultDir(), `${jChain.id}.json`), JSON.stringify({ id: jChain.id, agent: "worker-c", task: "s1", success: true, output: "real chain", durationMs: 1, exitCode: 0 }));
      h.triggerPoller();
      await eventually(() => h.messages.length === 3);
      assert.deepEqual(chainFired, ["real chain"]);

      // 3. Stalled chain hook recovery clears onComplete permanently & formats stopped note
      const stalled: any = { id: "j-st", agent: "w-a", task: "1", status: "complete", workerDir: "/nonexistent/j-st", startedAt: 1, updatedAt: 1, pendingChainHook: true, pendingChainHookAt: 1_000, onComplete: () => { assert.fail("stopped hook must not fire"); } };
      assert.equal(recoverStalledChainHooks([stalled], { graceMs: 60_000, now: 30_000 }).length, 0);
      assert.equal(recoverStalledChainHooks([stalled], { graceMs: 60_000, now: 120_000 }).length, 1);
      assert.equal(stalled.onComplete, undefined);
      assert.match(chainStoppedNote(stalled, { steps: [{ agent: "w-a", task: "1" }, { agent: "w-b", task: "2" }], index: 0, previous: "" }), /STOPPED at step 1 of 2.*w-b/s);

      // 4. Stale ctx persists output and still auto-completes linked task
      mkdirSync(join(h.cwd, ".pi", "tasks"), { recursive: true });
      writeFileSync(storePath, JSON.stringify({ tasks: [{ id: "7", status: "in_progress", subject: "linked" }] }));
      process.env.PI_TASKS = storePath;
      const jLinked = h.api.spawnAsyncAgent("worker-l", "r", h.cwd, [{ name: "worker-l" } as any], { taskId: "7" });
      Object.defineProperty(h.ctx, "mode", { get: () => { throw new Error("ctx inactive"); } });
      const msgBefore = h.messages.length;
      h.result(jLinked.id, "preserve me", "worker-l");
      await eventually(() => JSON.parse(readFileSync(storePath, "utf-8")).tasks[0].status === "completed");
      assert.equal(h.messages.length, msgBefore);
      assert.equal(JSON.parse(readFileSync(join(h.cwd, ".pi", "tmp", jLinked.id, "status.json"), "utf8")).output, "preserve me");

      // 5. spawn-exit recovery planning
      assert.deepEqual(planSpawnExitRecovery({ status: "running", hasLiveCtx: false }), { record: true, deliver: false });
      assert.deepEqual(planSpawnExitRecovery({ status: "running", hasLiveCtx: true }), { record: true, deliver: true });
      assert.deepEqual(planSpawnExitRecovery({ status: "complete", hasLiveCtx: true }), { record: false, deliver: false });
    } finally {
      if (prevTasks === undefined) delete process.env.PI_TASKS; else process.env.PI_TASKS = prevTasks;
      h.restore();
    }
  });
});
