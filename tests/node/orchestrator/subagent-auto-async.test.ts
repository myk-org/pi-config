/**
 * Sync-to-async auto-promotion for over-limit and penalty-exceeding subagent calls (#1702).
 *
 * Run with: npx tsx --test tests/node/orchestrator/subagent-auto-async.test.ts
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { publishTaskStore, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface SpawnRecord {
  agent: string;
  task: string;
  cwd: string;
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
      (agent: string, task: string, spawnCwd: string, _agents: any[], options?: any) => {
        const id = `job-${spawns.length + 1}`;
        spawns.push({ agent, task, cwd: spawnCwd, options });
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
    run: (params: Record<string, unknown>) =>
      tool.execute(
        "call-auto-async",
        { confirmProjectAgents: false, ...params },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    runWithConfirm: (params: Record<string, unknown>) =>
      tool.execute(
        "call-auto-async-confirm",
        params,
        new AbortController().signal,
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

/** Trigger syncPenalty (> 30s overrun past syncLimit=10) via a synchronized child and skewed Date.now. */
async function triggerOverrunPenalty(h: ReturnType<typeof createHarness>): Promise<void> {
  const readyFile = join(h.cwd, "child-ready");
  const goFile = join(h.cwd, "child-go");
  const prevReady = process.env.TEST_CHILD_READY;
  const prevGo = process.env.TEST_CHILD_GO;
  process.env.TEST_CHILD_READY = readyFile;
  process.env.TEST_CHILD_GO = goFile;

  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  try {
    const runPromise = h.run({ agent: "worker", task: "slow run", cwd: h.cwd, estimatedSeconds: 1 });
    const deadline = realNow() + 10_000;
    while (!existsSync(readyFile)) {
      if (realNow() > deadline) throw new Error("timed out waiting for slow child");
      await new Promise((r) => setTimeout(r, 10));
    }
    // Child is live -> syncStartTime is already captured at skew=0; advance clock before letting child exit.
    skew = 45_000;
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
});
