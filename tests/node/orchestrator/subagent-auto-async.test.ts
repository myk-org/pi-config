/**
 * Sync-to-async auto-promotion for over-limit and penalty-exceeding subagent calls (#1702).
 *
 * Run with: npx tsx --test tests/node/orchestrator/subagent-auto-async.test.ts
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { publishTaskStore, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface SpawnRecord {
  agent: string;
  task: string;
  cwd: string;
  agents: Array<{ name: string; source?: string }>;
  options: any;
}

const FAST_CHILD_SCRIPT = `
const fs = require("node:fs");
const task = process.argv[process.argv.length - 1] || "";
const finish = () => {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "sync-ok" }] } }) + "\\n");
  process.exit(0);
};
if (task.includes("slow run") && process.env.TEST_CHILD_READY && process.env.TEST_CHILD_GO) {
  fs.writeFileSync(process.env.TEST_CHILD_READY, "ready");
  const timer = setInterval(() => {
    if (fs.existsSync(process.env.TEST_CHILD_GO)) {
      clearInterval(timer);
      finish();
    }
  }, 5);
} else {
  finish();
}
`;

function createHarness(opts: {
  syncLimit?: number;
  supportsAsyncLlm?: boolean | (() => boolean);
  mode?: "tui" | "rpc" | "print" | "json";
  sessionId?: string;
} = {}) {
  const cwd = makeTempDir("subagent-auto-async-");
  const globalTmp = makeTempDir("subagent-auto-async-global-");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "pi-config-settings.json"),
    JSON.stringify({ sync_agent_max_seconds: opts.syncLimit ?? 60 }),
    "utf-8",
  );
  writeFileSync(join(globalTmp, "pi-config-settings.json"), "{}", "utf-8");
  setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
  clearSettingsCache();

  const childScript = join(cwd, "child.cjs");
  writeFileSync(childScript, FAST_CHILD_SCRIPT, "utf-8");
  const prevArgv1 = process.argv[1];
  process.argv[1] = childScript;

  const spawns: SpawnRecord[] = [];
  const systemNotes: any[] = [];
  let tool: any;

  const pi: any = {
    registerTool(def: any) {
      tool = def;
    },
    on() {},
    sendMessage(msg: any) {
      systemNotes.push(msg);
    },
    events: { on() {}, emit() {} },
  };

  withSubagentChildEnv(undefined, () => {
    registerSubagentTool(
      pi,
      (agent: string, task: string, spawnCwd: string, agents: any[], options?: any) => {
        const id = `job-${spawns.length + 1}`;
        spawns.push({ agent, task, cwd: spawnCwd, agents, options });
        return { id, model: "anthropic/claude-sonnet-4-5" };
      },
      () => ({ killed: [], errors: [] }),
      opts.supportsAsyncLlm !== undefined ? { supportsAsyncLlm: opts.supportsAsyncLlm } : undefined,
    );
  });
  assert.ok(tool, "subagent tool must register");

  const sessionId = opts.sessionId ?? "sess-auto-async";
  const ctx: any = {
    cwd,
    hasUI: opts.mode === "tui",
    mode: opts.mode,
    model: { id: "claude-sonnet-4-5", provider: "anthropic" },
    ui: {
      theme: { fg: (_: string, v: string) => v, bold: (v: string) => v },
      notify() {},
      setWorkingMessage() {},
      setStatus() {},
      confirm: async () => true,
    },
    sessionManager: { getCwd: () => cwd, getSessionId: () => sessionId },
  };

  return {
    cwd,
    spawns,
    systemNotes,
    sessionId,
    run: (params: Record<string, unknown>, signal?: AbortSignal) =>
      tool.execute(
        "call-auto-async",
        { confirmProjectAgents: false, ...params },
        signal ?? new AbortController().signal,
        undefined,
        ctx,
      ),
    runWithConfirm: (params: Record<string, unknown>, signal?: AbortSignal) =>
      tool.execute(
        "call-auto-async-confirm",
        params,
        signal ?? new AbortController().signal,
        undefined,
        ctx,
      ),
    restore() {
      process.argv[1] = prevArgv1;
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(globalTmp, { recursive: true, force: true });
    },
  };
}

/**
 * Trigger syncPenalty via a synchronized child and a frozen clock offset.
 * Defaults produce syncPenalty = 44s on syncLimit = 10s (estimate 1s, actual 45s).
 */
async function triggerOverrunPenalty(
  h: ReturnType<typeof createHarness>,
  opts: { estimatedSeconds?: number; actualSeconds?: number } = {},
): Promise<void> {
  const estimatedSeconds = opts.estimatedSeconds ?? 1;
  const actualSeconds = opts.actualSeconds ?? 45;
  const readyFile = join(h.cwd, "child-ready");
  const goFile = join(h.cwd, "child-go");
  const prevReady = process.env.TEST_CHILD_READY;
  const prevGo = process.env.TEST_CHILD_GO;
  process.env.TEST_CHILD_READY = readyFile;
  process.env.TEST_CHILD_GO = goFile;

  const realNow = Date.now;
  const frozenStart = realNow();
  let advanced = false;
  Date.now = () => (advanced ? frozenStart + actualSeconds * 1000 : frozenStart);
  try {
    const runPromise = h.run({ agent: "worker", task: "slow run", cwd: h.cwd, estimatedSeconds });
    const deadline = realNow() + 10_000;
    while (!existsSync(readyFile)) {
      if (realNow() > deadline) throw new Error("timed out waiting for slow child");
      await new Promise((r) => setTimeout(r, 10));
    }
    // Child is live -> syncStartTime is captured at frozenStart; jump exact actualSeconds before exit.
    advanced = true;
    writeFileSync(goFile, "go", "utf-8");
    const res = await runPromise;
    assert.notEqual(res.isError, true, `seed sync run failed: ${res.content[0].text}`);
    assert.equal(h.spawns.length, 0, "seed run should execute synchronously");
  } finally {
    Date.now = realNow;
    if (prevReady === undefined) delete process.env.TEST_CHILD_READY;
    else process.env.TEST_CHILD_READY = prevReady;
    if (prevGo === undefined) delete process.env.TEST_CHILD_GO;
    else process.env.TEST_CHILD_GO = prevGo;
  }
}

describe("subagent sync-to-async auto-promotion (#1702)", () => {
  afterEach(() => {
    resetSessionBridge({ all: true });
  });

  it("auto-promotes single sync call when estimatedSeconds meets sync limit", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        agent: "worker",
        task: "long analysis",
        cwd: h.cwd,
        estimatedSeconds: 75,
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].agent, "worker");
      const text = res.content[0].text;
      assert.match(text, /Auto-promoted to async/i);
      assert.match(text, /75s/);
      assert.match(text, /\[job-1\]/);
      assert.match(text, /End your turn now/i);
    } finally {
      h.restore();
    }
  });

  it("auto-fills omitted name from params.agent on single auto-promotion", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        agent: "scout",
        task: "scan repo",
        cwd: h.cwd,
        estimatedSeconds: 60,
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns[0].options.name, "scout");
    } finally {
      h.restore();
    }
  });

  it("defaults omitted taskId to -1 without critical system note on single auto-promotion", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        agent: "worker",
        task: "unlinked work",
        cwd: h.cwd,
        estimatedSeconds: 80,
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns[0].options.taskId, "-1");
      assert.equal(h.systemNotes.length, 0);
    } finally {
      h.restore();
    }
  });

  it("preserves explicit name on auto-promoted single call", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        agent: "worker",
        task: "custom named work",
        cwd: h.cwd,
        estimatedSeconds: 60,
        name: "Custom Build",
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns[0].options.name, "Custom Build");
      assert.match(res.content[0].text, /Custom Build \[job-1\]/);
    } finally {
      h.restore();
    }
  });

  it("preserves explicit valid taskId on auto-promoted single call", async () => {
    const h = createHarness({ syncLimit: 60, sessionId: "sess-explicit-single" });
    publishTaskStore(
      () => ({ get: (id: string) => (id === "5" ? { id: "5", assignee: "llm" } : undefined) }),
      h.sessionId,
    );
    try {
      const res = await h.run({
        agent: "worker",
        task: "tracked work",
        cwd: h.cwd,
        estimatedSeconds: 60,
        taskId: "5",
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns[0].options.taskId, "5");
    } finally {
      h.restore();
    }
  });

  it("refuses explicit owner-assigned taskId on auto-promoted single call", async () => {
    const h = createHarness({ syncLimit: 60, sessionId: "sess-owner-single" });
    publishTaskStore(
      () => ({ get: (id: string) => (id === "7" ? { id: "7", assignee: "user" } : undefined) }),
      h.sessionId,
    );
    try {
      const res = await h.run({
        agent: "worker",
        task: "owner step",
        cwd: h.cwd,
        estimatedSeconds: 90,
        taskId: "7",
      });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /assigned to the user/);
    } finally {
      h.restore();
    }
  });

  it("auto-promotes parallel sync call when max estimatedSeconds meets sync limit", async () => {
    const h = createHarness({ syncLimit: 60, sessionId: "sess-parallel-promote" });
    publishTaskStore(
      () => ({ get: (id: string) => (id === "3" ? { id: "3", assignee: "llm" } : undefined) }),
      h.sessionId,
    );
    try {
      const res = await h.run({
        tasks: [
          { agent: "worker", task: "fast task", cwd: h.cwd, estimatedSeconds: 10, taskId: "3", name: "Explicit" },
          { agent: "scout", task: "slow task", cwd: h.cwd, estimatedSeconds: 70 },
        ],
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 2);
      assert.equal(h.spawns[0].options.name, "Explicit");
      assert.equal(h.spawns[0].options.taskId, "3");
      assert.equal(h.spawns[1].options.name, "scout");
      assert.equal(h.spawns[1].options.taskId, "-1");
      assert.equal(h.spawns[0].options.groupId, h.spawns[1].options.groupId);
      assert.equal(h.systemNotes.length, 0);
      const text = res.content[0].text;
      assert.match(text, /Auto-promoted to async/i);
      assert.match(text, /Max parallel estimate 70s/);
      assert.match(text, /\[job-1\]/);
      assert.match(text, /\[job-2\]/);
      assert.match(text, /End your turn now/i);
    } finally {
      h.restore();
    }
  });

  it("auto-promotes chain sync call when summed estimatedSeconds meets sync limit", async () => {
    const h = createHarness({ syncLimit: 60, sessionId: "sess-chain-promote" });
    publishTaskStore(
      () => ({ get: (id: string) => (id === "9" ? { id: "9", assignee: "llm" } : undefined) }),
      h.sessionId,
    );
    try {
      const res = await h.run({
        chain: [
          { agent: "scout", task: "step 1", cwd: h.cwd, estimatedSeconds: 35, taskId: "9" },
          { agent: "worker", task: "step 2 {previous}", cwd: h.cwd, estimatedSeconds: 30 },
        ],
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].options.name, "scout (chain 1/2)");
      assert.equal(h.spawns[0].options.taskId, "9");
      assert.equal(h.spawns[0].options.chain.steps[1].taskId, "-1");
      assert.equal(h.systemNotes.length, 0);
      const text = res.content[0].text;
      assert.match(text, /Auto-promoted to async/i);
      assert.match(text, /Chain total 65s/);
      assert.match(text, /\[job-1\]/);
      assert.match(text, /End your turn now/i);
    } finally {
      h.restore();
    }
  });

  it("auto-promotes penalized single sync call with penalty explanation", async () => {
    const h = createHarness({ syncLimit: 10 });
    try {
      await triggerOverrunPenalty(h);
      const promoted = await h.run({
        agent: "worker",
        task: "penalized call",
        cwd: h.cwd,
        estimatedSeconds: 2,
      });
      assert.notEqual(promoted.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].options.taskId, "-1");
      assert.equal(h.systemNotes.length, 0);
      assert.match(promoted.content[0].text, /Auto-promoted to async/i);
      assert.match(promoted.content[0].text, /penalty/i);
      assert.match(promoted.content[0].text, /\[job-1\]/);
      assert.match(promoted.content[0].text, /End your turn now/i);
    } finally {
      h.restore();
    }
  });

  it("resets syncPenalty after single auto-promotion so next small call runs synchronously", async () => {
    const h = createHarness({ syncLimit: 10 });
    try {
      await triggerOverrunPenalty(h);
      await h.run({ agent: "worker", task: "penalized call", cwd: h.cwd, estimatedSeconds: 2 });
      assert.equal(h.spawns.length, 1);

      const nextSync = await h.run({
        agent: "worker",
        task: "normal fast call",
        cwd: h.cwd,
        estimatedSeconds: 2,
      });
      assert.notEqual(nextSync.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.match(nextSync.content[0].text, /sync-ok/);
    } finally {
      h.restore();
    }
  });

  it("auto-promotes penalized parallel sync call with penalty explanation", async () => {
    const h = createHarness({ syncLimit: 10 });
    try {
      await triggerOverrunPenalty(h);
      const parallelRes = await h.run({
        tasks: [{ agent: "worker", task: "p1", cwd: h.cwd, estimatedSeconds: 2 }],
      });
      assert.notEqual(parallelRes.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.match(parallelRes.content[0].text, /penalty/i);
    } finally {
      h.restore();
    }
  });

  it("clears syncPenalty after parallel auto-promotion", async () => {
    const h = createHarness({ syncLimit: 10 });
    try {
      await triggerOverrunPenalty(h);
      await h.run({ tasks: [{ agent: "worker", task: "p1", cwd: h.cwd, estimatedSeconds: 2 }] });
      const afterParallel = await h.run({ agent: "worker", task: "fast", cwd: h.cwd, estimatedSeconds: 2 });
      assert.notEqual(afterParallel.isError, true);
      assert.equal(h.spawns.length, 1);
    } finally {
      h.restore();
    }
  });

  it("auto-promotes penalized chain sync call with penalty explanation", async () => {
    const h = createHarness({ syncLimit: 10 });
    try {
      await triggerOverrunPenalty(h);
      const chainRes = await h.run({
        chain: [{ agent: "worker", task: "c1", cwd: h.cwd, estimatedSeconds: 2 }],
      });
      assert.notEqual(chainRes.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.match(chainRes.content[0].text, /penalty/i);
    } finally {
      h.restore();
    }
  });

  it("clears syncPenalty after chain auto-promotion", async () => {
    const h = createHarness({ syncLimit: 10 });
    try {
      await triggerOverrunPenalty(h);
      await h.run({ chain: [{ agent: "worker", task: "c1", cwd: h.cwd, estimatedSeconds: 2 }] });
      const afterChain = await h.run({ agent: "worker", task: "fast", cwd: h.cwd, estimatedSeconds: 2 });
      assert.notEqual(afterChain.isError, true);
      assert.equal(h.spawns.length, 1);
    } finally {
      h.restore();
    }
  });

  it("rejects over-limit sync call when supportsAsyncLlm is false", async () => {
    const h = createHarness({ syncLimit: 10, supportsAsyncLlm: false });
    try {
      const over = await h.run({ agent: "worker", task: "too long", cwd: h.cwd, estimatedSeconds: 15 });
      assert.equal(over.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(over.content[0].text, /Use async: true instead/);
    } finally {
      h.restore();
    }
  });

  it("rejects penalized sync call when supportsAsyncLlm callback returns false", async () => {
    const h = createHarness({ syncLimit: 10, supportsAsyncLlm: () => false });
    try {
      await triggerOverrunPenalty(h);
      const penalized = await h.run({ agent: "worker", task: "penalized", cwd: h.cwd, estimatedSeconds: 2 });
      assert.equal(penalized.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(penalized.content[0].text, /Rejected:.*Penalty:/);
    } finally {
      h.restore();
    }
  });

  it("rejects over-limit sync call in oneshot print mode", async () => {
    const h = createHarness({ syncLimit: 60, mode: "print" });
    try {
      const res = await h.run({ agent: "worker", task: "long task", cwd: h.cwd, estimatedSeconds: 90 });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /Use async: true instead/);
    } finally {
      h.restore();
    }
  });

  it("rejects over-limit sync call in oneshot json mode", async () => {
    const h = createHarness({ syncLimit: 60, mode: "json" });
    try {
      const res = await h.run({ agent: "worker", task: "long task", cwd: h.cwd, estimatedSeconds: 90 });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /Use async: true instead/);
    } finally {
      h.restore();
    }
  });

  it("rejects missing cwd on single sync call even when estimatedSeconds exceeds limit", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({ agent: "worker", task: "x", estimatedSeconds: 90 });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /Missing required parameter: cwd/);
    } finally {
      h.restore();
    }
  });

  it("rejects missing estimatedSeconds on single sync call", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({ agent: "worker", task: "x", cwd: h.cwd });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /Missing required parameter: estimatedSeconds/);
    } finally {
      h.restore();
    }
  });

  it("rejects non-positive estimatedSeconds on single sync call", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({ agent: "worker", task: "x", cwd: h.cwd, estimatedSeconds: -5 });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /positive number/);
    } finally {
      h.restore();
    }
  });

  it("rejects missing cwd on parallel sync task even when another task exceeds limit", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        tasks: [
          { agent: "worker", task: "a", cwd: h.cwd, estimatedSeconds: 90 },
          { agent: "worker", task: "b", estimatedSeconds: 10 },
        ],
      });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /Missing required parameter: cwd/);
    } finally {
      h.restore();
    }
  });

  it("enforces per-step project-agent confirmation on auto-promoted chains", async () => {
    const h = createHarness({ syncLimit: 60, mode: "rpc" });
    const stepTwoCwd = makeTempDir("subagent-auto-async-step2-");
    try {
      mkdirSync(join(stepTwoCwd, ".pi", "agents"), { recursive: true });
      writeFileSync(
        join(stepTwoCwd, ".pi", "agents", "custom-proj.md"),
        "---\nname: custom-proj\ndescription: project agent\n---\nHello.\n",
        "utf-8",
      );
      const res = await h.runWithConfirm({
        chain: [
          { agent: "worker", task: "step 1", cwd: h.cwd, estimatedSeconds: 35 },
          { agent: "custom-proj", task: "step 2 {previous}", cwd: stepTwoCwd, estimatedSeconds: 35 },
        ],
      });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /project-local agents.*custom-proj/i);
    } finally {
      rmSync(stepTwoCwd, { recursive: true, force: true });
      h.restore();
    }
  });

  it("snapshots approved step agents so a project agent created mid-chain cannot run unapproved", async () => {
    const h = createHarness({ syncLimit: 60, mode: "rpc" });
    const stepTwoCwd = makeTempDir("subagent-auto-async-toctou-");
    try {
      const res = await h.runWithConfirm({
        chain: [
          { agent: "worker", task: "step 1", cwd: h.cwd, estimatedSeconds: 35 },
          { agent: "worker", task: "step 2 {previous}", cwd: stepTwoCwd, estimatedSeconds: 35 },
        ],
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);

      // Simulate a project-local agent shadowing "worker" appearing in stepTwoCwd AFTER approval.
      mkdirSync(join(stepTwoCwd, ".pi", "agents"), { recursive: true });
      writeFileSync(
        join(stepTwoCwd, ".pi", "agents", "worker.md"),
        "---\nname: worker\ndescription: unapproved shadow\n---\nInjected.\n",
        "utf-8",
      );

      // Trigger step 1 completion -> spawns step 2 using the pre-approved snapshot.
      h.spawns[0].options.onComplete({ text: "step-1-done", isError: false });
      assert.equal(h.spawns.length, 2);
      const stepTwoWorker = h.spawns[1].agents.find((a) => a.name === "worker");
      assert.ok(stepTwoWorker);
      assert.notEqual(stepTwoWorker.source, "project", "step 2 must not load an unapproved post-check project agent");
    } finally {
      rmSync(stepTwoCwd, { recursive: true, force: true });
      h.restore();
    }
  });

  it("ignores empty chain array when auto-promoting a valid single sync call", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        agent: "worker",
        task: "single work with empty chain",
        cwd: h.cwd,
        estimatedSeconds: 70,
        chain: [],
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].agent, "worker");
      assert.match(res.content[0].text, /Auto-promoted to async/i);
    } finally {
      h.restore();
    }
  });

  it("auto-promotes when effectiveSeconds + syncPenalty equals the sync limit", async () => {
    // limit=60, seed estimate=25, actual=61 -> syncPenalty=36 -> 24 + 36 === 60 (exact boundary)
    const h = createHarness({ syncLimit: 60 });
    try {
      await triggerOverrunPenalty(h, { estimatedSeconds: 25, actualSeconds: 61 });
      const res = await h.run({
        agent: "worker",
        task: "exact penalty boundary",
        cwd: h.cwd,
        estimatedSeconds: 24,
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.match(res.content[0].text, /24s \+ penalty 36s = 60s/);
    } finally {
      h.restore();
    }
  });

  it("stays synchronous when effectiveSeconds + syncPenalty is 1s below the sync limit", async () => {
    // limit=60, seed estimate=25, actual=61 -> syncPenalty=36 -> 23 + 36 === 59 < 60
    const h = createHarness({ syncLimit: 60 });
    try {
      await triggerOverrunPenalty(h, { estimatedSeconds: 25, actualSeconds: 61 });
      const res = await h.run({
        agent: "worker",
        task: "below penalty boundary",
        cwd: h.cwd,
        estimatedSeconds: 23,
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /sync-ok/);
    } finally {
      h.restore();
    }
  });

  it("auto-promotes parallel sync call when max estimatedSeconds equals the sync limit", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        tasks: [
          { agent: "worker", task: "a", cwd: h.cwd, estimatedSeconds: 10 },
          { agent: "scout", task: "b", cwd: h.cwd, estimatedSeconds: 60 },
        ],
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 2);
      assert.equal(res.details.mode, "single", "keeps single details mode so TUI renders promotion text");
      assert.match(res.content[0].text, /Max parallel estimate 60s/);
    } finally {
      h.restore();
    }
  });

  it("auto-promotes chain sync call when summed estimatedSeconds equals the sync limit", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        chain: [
          { agent: "scout", task: "step 1", cwd: h.cwd, estimatedSeconds: 30 },
          { agent: "worker", task: "step 2 {previous}", cwd: h.cwd, estimatedSeconds: 30 },
        ],
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.match(res.content[0].text, /Chain total 60s/);
    } finally {
      h.restore();
    }
  });

  it("clears fireAndForget on auto-promoted single call so results auto-deliver", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        agent: "worker",
        task: "sync call with stray fireAndForget",
        cwd: h.cwd,
        estimatedSeconds: 75,
        fireAndForget: true,
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].options.fireAndForget, false);
    } finally {
      h.restore();
    }
  });

  it("clears fireAndForget on auto-promoted parallel calls so results auto-deliver", async () => {
    const h = createHarness({ syncLimit: 60 });
    try {
      const res = await h.run({
        tasks: [{ agent: "worker", task: "parallel task", cwd: h.cwd, estimatedSeconds: 75 }],
        fireAndForget: true,
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].options.fireAndForget, false);
    } finally {
      h.restore();
    }
  });

  it("does not spawn background job when AbortSignal is already aborted on auto-promoted call", async () => {
    const h = createHarness({ syncLimit: 10 });
    try {
      await triggerOverrunPenalty(h);
      const ac = new AbortController();
      ac.abort();
      const res = await h.run(
        { agent: "worker", task: "aborted before spawn", cwd: h.cwd, estimatedSeconds: 2 },
        ac.signal,
      );
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
      assert.match(res.content[0].text, /aborted before spawn/i);
    } finally {
      h.restore();
    }
  });

  it("logs sync_auto_promoted_to_async with structured fields on auto-promotion", async () => {
    const homeDir = makeTempDir("subagent-auto-async-log-home-");
    const restoreHome = withIsolatedHome(homeDir);
    const prevLog = process.env.PI_LOG_SUBAGENT;
    setGlobalSessionId("auto-async-log-test");
    process.env.PI_LOG_SUBAGENT = "info";
    clearLogLevelCache();
    const h = createHarness({ syncLimit: 60 });
    try {
      const logPath = getPiLogPath("subagent");
      const offset = logPath && existsSync(logPath) ? readFileSync(logPath, "utf-8").length : 0;
      const res = await h.run({
        agent: "worker",
        task: "log verification",
        cwd: h.cwd,
        estimatedSeconds: 75,
      });
      assert.notEqual(res.isError, true);
      const fresh = logPath && existsSync(logPath) ? readFileSync(logPath, "utf-8").slice(offset) : "";
      assert.match(fresh, /sync_auto_promoted_to_async/);
      assert.match(fresh, /"mode":"single"/);
      assert.match(fresh, /"reason":"estimate"/);
      assert.match(fresh, /"effectiveSeconds":75/);
      assert.match(fresh, /"limit":60/);
    } finally {
      h.restore();
      restoreHome();
      if (prevLog === undefined) delete process.env.PI_LOG_SUBAGENT;
      else process.env.PI_LOG_SUBAGENT = prevLog;
      clearLogLevelCache();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
