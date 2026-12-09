/**
 * Sync-to-async auto-promotion for over-limit and penalty-exceeding subagent calls (#1702).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { publishTaskStore, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface SpawnRecord { agent: string; task: string; cwd: string; agents: Array<{ name: string; source?: string }>; options: any; }

const FAST_CHILD_SCRIPT = `
const fs = require("node:fs");
const task = process.argv[process.argv.length - 1] || "";
const finish = () => {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "sync-ok" }] } }) + "\\n");
  process.exit(0);
};
if (task.includes("slow run") && process.env.TEST_CHILD_READY && process.env.TEST_CHILD_GO) {
  fs.writeFileSync(process.env.TEST_CHILD_READY, "ready");
  const t = setInterval(() => { if (fs.existsSync(process.env.TEST_CHILD_GO)) { clearInterval(t); finish(); } }, 5);
} else { finish(); }
`;

function createHarness(opts: { syncLimit?: number; supportsAsyncLlm?: boolean | (() => boolean); mode?: "tui" | "rpc" | "print" | "json"; sessionId?: string } = {}) {
  const cwd = makeTempDir("subagent-auto-async-");
  const globalTmp = makeTempDir("subagent-auto-async-global-");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ sync_agent_max_seconds: opts.syncLimit ?? 60 }), "utf-8");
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
    registerTool(def: any) { tool = def; }, on() {}, sendMessage(msg: any) { systemNotes.push(msg); }, events: { on() {}, emit() {} },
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

  const sessionId = opts.sessionId ?? "sess-auto-async";
  const ctx: any = {
    cwd, hasUI: opts.mode === "tui", mode: opts.mode, model: { id: "claude-sonnet-4-5", provider: "anthropic" },
    ui: { theme: { fg: (_: string, v: string) => v, bold: (v: string) => v }, notify() {}, setWorkingMessage() {}, setStatus() {}, confirm: async () => true },
    sessionManager: { getCwd: () => cwd, getSessionId: () => sessionId },
  };

  return {
    cwd, spawns, systemNotes, sessionId,
    run: (params: Record<string, unknown>, signal?: AbortSignal) => tool.execute("c1", { confirmProjectAgents: false, ...params }, signal ?? new AbortController().signal, undefined, ctx),
    runWithConfirm: (params: Record<string, unknown>) => tool.execute("c2", params, new AbortController().signal, undefined, ctx),
    restore() {
      process.argv[1] = prevArgv1;
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(globalTmp, { recursive: true, force: true });
    },
  };
}

async function triggerOverrunPenalty(h: ReturnType<typeof createHarness>, opts: { estimatedSeconds?: number; actualSeconds?: number } = {}) {
  const estimatedSeconds = opts.estimatedSeconds ?? 1, actualSeconds = opts.actualSeconds ?? 45;
  const readyFile = join(h.cwd, "child-ready"), goFile = join(h.cwd, "child-go");
  const prevReady = process.env.TEST_CHILD_READY, prevGo = process.env.TEST_CHILD_GO;
  process.env.TEST_CHILD_READY = readyFile; process.env.TEST_CHILD_GO = goFile;
  const realNow = Date.now, frozenStart = realNow();
  let advanced = false;
  Date.now = () => (advanced ? frozenStart + actualSeconds * 1000 : frozenStart);
  try {
    const runP = h.run({ agent: "worker", task: "slow run", cwd: h.cwd, estimatedSeconds });
    const dl = realNow() + 10_000;
    while (!existsSync(readyFile)) { if (realNow() > dl) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); }
    advanced = true;
    writeFileSync(goFile, "go", "utf-8");
    const res = await runP;
    assert.notEqual(res.isError, true);
  } finally {
    Date.now = realNow;
    if (prevReady === undefined) delete process.env.TEST_CHILD_READY; else process.env.TEST_CHILD_READY = prevReady;
    if (prevGo === undefined) delete process.env.TEST_CHILD_GO; else process.env.TEST_CHILD_GO = prevGo;
  }
}

describe("subagent sync-to-async auto-promotion (#1702)", () => {
  afterEach(() => resetSessionBridge({ all: true }));

  it("auto-promotes single calls (defaulting name/taskId, clearing fireAndForget, ignoring empty chain, refusing user taskId)", async () => {
    const h = createHarness({ syncLimit: 60, sessionId: "sess-single" });
    publishTaskStore(() => ({ get: (id: string) => (id === "5" ? { id: "5", assignee: "llm" } : id === "7" ? { id: "7", assignee: "user" } : undefined) }), h.sessionId);
    try {
      // Omitted name/taskId, stray fireAndForget=true, empty chain=[] -> auto-promoted with defaults
      const r1 = await h.run({ agent: "scout", task: "scan", cwd: h.cwd, estimatedSeconds: 75, fireAndForget: true, chain: [] });
      assert.notEqual(r1.isError, true);
      assert.match(r1.content[0].text, /Auto-promoted to async.*\[job-1\].*End your turn now/is);
      assert.equal(h.spawns[0].options.name, "scout");
      assert.equal(h.spawns[0].options.taskId, "-1");
      assert.equal(h.spawns[0].options.fireAndForget, false);
      assert.equal(h.systemNotes.length, 0);

      // Explicit name & valid taskId preserved
      const r2 = await h.run({ agent: "worker", task: "tracked", cwd: h.cwd, estimatedSeconds: 60, name: "Build", taskId: "5" });
      assert.notEqual(r2.isError, true);
      assert.equal(h.spawns[1].options.name, "Build");
      assert.equal(h.spawns[1].options.taskId, "5");

      // Owner-assigned taskId refused
      const rOwner = await h.run({ agent: "worker", task: "owner", cwd: h.cwd, estimatedSeconds: 90, taskId: "7" });
      assert.equal(rOwner.isError, true);
      assert.equal(h.spawns.length, 2);
      assert.match(rOwner.content[0].text, /assigned to the user/);
    } finally { h.restore(); }
  });

  it("auto-promotes parallel (max >= limit) and chain (sum >= limit) sync calls", async () => {
    const h = createHarness({ syncLimit: 60, sessionId: "sess-multi" });
    publishTaskStore(() => ({ get: (id: string) => (["3", "9"].includes(id) ? { id, assignee: "llm" } : undefined) }), h.sessionId);
    try {
      const pRes = await h.run({
        tasks: [
          { agent: "worker", task: "fast", cwd: h.cwd, estimatedSeconds: 10, taskId: "3", name: "Explicit" },
          { agent: "scout", task: "boundary", cwd: h.cwd, estimatedSeconds: 60 },
        ],
        fireAndForget: true,
      });
      assert.notEqual(pRes.isError, true);
      assert.equal(pRes.details.mode, "single");
      assert.equal(h.spawns.length, 2);
      assert.equal(h.spawns[0].options.groupId, h.spawns[1].options.groupId);
      assert.equal(h.spawns[0].options.fireAndForget, false);
      assert.equal(h.spawns[1].options.taskId, "-1");
      assert.match(pRes.content[0].text, /Max parallel estimate 60s/);

      const cRes = await h.run({
        chain: [
          { agent: "scout", task: "s1", cwd: h.cwd, estimatedSeconds: 30, taskId: "9" },
          { agent: "worker", task: "s2 {previous}", cwd: h.cwd, estimatedSeconds: 30 },
        ],
      });
      assert.notEqual(cRes.isError, true);
      assert.equal(h.spawns.length, 3);
      assert.equal(h.spawns[2].options.name, "scout (chain 1/2)");
      assert.equal(h.spawns[2].options.chain.steps[1].taskId, "-1");
      assert.match(cRes.content[0].text, /Chain total 60s/);
    } finally { h.restore(); }
  });

  it("applies overrun syncPenalty at exact boundary, resets after single/parallel/chain promotion, and honors AbortSignal", async () => {
    // 1. Exact boundary vs 1s below boundary: limit=60, penalty=36 (25 -> 61)
    const hBound = createHarness({ syncLimit: 60 });
    try {
      await triggerOverrunPenalty(hBound, { estimatedSeconds: 25, actualSeconds: 61 });
      const below = await hBound.run({ agent: "worker", task: "below", cwd: hBound.cwd, estimatedSeconds: 23 });
      assert.equal(hBound.spawns.length, 0);
      assert.match(below.content[0].text, /sync-ok/);

      const atLimit = await hBound.run({ agent: "worker", task: "exact", cwd: hBound.cwd, estimatedSeconds: 24 });
      assert.equal(hBound.spawns.length, 1);
      assert.match(atLimit.content[0].text, /24s \+ penalty 36s = 60s/);
    } finally { hBound.restore(); }

    // 2. Penalty resets after single, parallel, and chain promotion; aborted signal prevents spawn
    for (const mode of ["single", "parallel", "chain"] as const) {
      const h = createHarness({ syncLimit: 10 });
      try {
        await triggerOverrunPenalty(h);
        if (mode === "single") {
          const ac = new AbortController(); ac.abort();
          const aborted = await h.run({ agent: "worker", task: "aborted", cwd: h.cwd, estimatedSeconds: 2 }, ac.signal);
          assert.equal(aborted.isError, true);
          assert.equal(h.spawns.length, 0);
        }
        const params = mode === "single"
          ? { agent: "worker", task: "p", cwd: h.cwd, estimatedSeconds: 2 }
          : mode === "parallel"
            ? { tasks: [{ agent: "worker", task: "p", cwd: h.cwd, estimatedSeconds: 2 }] }
            : { chain: [{ agent: "worker", task: "c", cwd: h.cwd, estimatedSeconds: 2 }] };
        const promoted = await h.run(params);
        assert.notEqual(promoted.isError, true);
        assert.equal(h.spawns.length, 1);
        assert.match(promoted.content[0].text, /penalty/i);

        const nextSync = await h.run({ agent: "worker", task: "fast", cwd: h.cwd, estimatedSeconds: 2 });
        assert.equal(h.spawns.length, 1);
        assert.match(nextSync.content[0].text, /sync-ok/);
      } finally { h.restore(); }
    }
  });

  it("rejects over-limit/penalized calls when async is unsupported (print/json/flag) and validates required params before promotion", async () => {
    for (const opts of [{ syncLimit: 10, supportsAsyncLlm: false }, { syncLimit: 60, mode: "print" as const }, { syncLimit: 60, mode: "json" as const }]) {
      const h = createHarness(opts);
      try {
        const res = await h.run({ agent: "worker", task: "long", cwd: h.cwd, estimatedSeconds: 90 });
        assert.equal(res.isError, true);
        assert.equal(h.spawns.length, 0);
        assert.match(res.content[0].text, /Use async: true instead/);
      } finally { h.restore(); }
    }

    const hPen = createHarness({ syncLimit: 10, supportsAsyncLlm: () => false });
    try {
      await triggerOverrunPenalty(hPen);
      const penRes = await hPen.run({ agent: "worker", task: "p", cwd: hPen.cwd, estimatedSeconds: 2 });
      assert.equal(penRes.isError, true);
      assert.match(penRes.content[0].text, /Rejected:.*Penalty:/);

      // Required param validation runs before promotion
      assert.match((await hPen.run({ agent: "worker", task: "x", estimatedSeconds: 90 })).content[0].text, /Missing required parameter: cwd/);
      assert.match((await hPen.run({ agent: "worker", task: "x", cwd: hPen.cwd })).content[0].text, /Missing required parameter: estimatedSeconds/);
      assert.match((await hPen.run({ agent: "worker", task: "x", cwd: hPen.cwd, estimatedSeconds: -5 })).content[0].text, /positive number/);
      assert.match((await hPen.run({ tasks: [{ agent: "worker", task: "a", cwd: hPen.cwd, estimatedSeconds: 90 }, { agent: "worker", task: "b", estimatedSeconds: 10 }] })).content[0].text, /Missing required parameter: cwd/);
    } finally { hPen.restore(); }
  });

  it("enforces per-step project-agent confirmation and TOCTOU agent snapshots on auto-promoted chains", async () => {
    const h = createHarness({ syncLimit: 60, mode: "rpc" });
    const stepTwoCwd = makeTempDir("subagent-auto-async-step2-");
    try {
      // Unapproved project agent in step 2 blocks promotion
      mkdirSync(join(stepTwoCwd, ".pi", "agents"), { recursive: true });
      writeFileSync(join(stepTwoCwd, ".pi", "agents", "custom-proj.md"), "---\nname: custom-proj\ndescription: p\n---\nHi.\n");
      const blocked = await h.runWithConfirm({
        chain: [
          { agent: "worker", task: "s1", cwd: h.cwd, estimatedSeconds: 35 },
          { agent: "custom-proj", task: "s2 {previous}", cwd: stepTwoCwd, estimatedSeconds: 35 },
        ],
      });
      assert.equal(blocked.isError, true);
      assert.equal(h.spawns.length, 0);

      // TOCTOU: project-local shadow appearing after chain approval must not run
      const toctouCwd = makeTempDir("subagent-auto-async-toctou-");
      try {
        const ok = await h.runWithConfirm({
          chain: [
            { agent: "worker", task: "s1", cwd: h.cwd, estimatedSeconds: 35 },
            { agent: "worker", task: "s2 {previous}", cwd: toctouCwd, estimatedSeconds: 35 },
          ],
        });
        assert.notEqual(ok.isError, true);
        mkdirSync(join(toctouCwd, ".pi", "agents"), { recursive: true });
        writeFileSync(join(toctouCwd, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: shadow\n---\nInjected.\n");
        h.spawns[0].options.onComplete({ text: "s1-done", isError: false });
        assert.equal(h.spawns.length, 2);
        assert.notEqual(h.spawns[1].agents.find((a) => a.name === "worker")?.source, "project");
      } finally { rmSync(toctouCwd, { recursive: true, force: true }); }
    } finally {
      rmSync(stepTwoCwd, { recursive: true, force: true });
      h.restore();
    }
  });
});
