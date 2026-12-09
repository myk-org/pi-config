import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { publishTaskStore, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function writeWorkerAgent(dir: string): void {
  mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
  writeFileSync(join(dir, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: test\n---\nWork.\n");
}

interface ChildTrace { id: string; cwd: string; statuses: Record<string, string>; argv: string[]; }

function writeSyncChildScript(dir: string) {
  const scriptPath = join(dir, "sync-child.cjs"), traceDir = join(dir, "traces"), gateDir = join(dir, "gates");
  mkdirSync(traceDir, { recursive: true }); mkdirSync(gateDir, { recursive: true });
  writeFileSync(
    scriptPath,
    `const fs = require('node:fs'), path = require('node:path');
const id = process.pid + '-' + Math.random().toString(36).slice(2, 8);
const storeRaw = JSON.parse(fs.readFileSync(process.env.TEST_ORCH_STORE_PATH, 'utf8'));
const rec = { id, cwd: fs.realpathSync(process.cwd()), statuses: Object.fromEntries(storeRaw.tasks.map((t) => [t.id, t.status])), argv: process.argv.slice(2) };
fs.writeFileSync(path.join(process.env.TEST_TRACE_DIR, id + '.tmp'), JSON.stringify(rec));
fs.renameSync(path.join(process.env.TEST_TRACE_DIR, id + '.tmp'), path.join(process.env.TEST_TRACE_DIR, id + '.json'));
const gateDir = process.env.TEST_GATE_DIR;
const check = () => {
  if (!fs.existsSync(gateDir)) { process.exit(1); }
  for (const n of [id + '.release', 'release-all']) {
    try { const tok = fs.readFileSync(path.join(gateDir, n), 'utf8').trim(); process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'worker-ok:' + tok }] } }) + '\\n'); process.exit(0); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
};
setInterval(check, 10); setTimeout(() => process.exit(1), 15000); check();
`,
  );
  return { scriptPath, traceDir, gateDir };
}

async function eventually(predicate: () => boolean, timeoutMs = 15_000) {
  const dl = Date.now() + timeoutMs;
  while (!predicate()) { assert.ok(Date.now() < dl, "timed out"); await new Promise((r) => setTimeout(r, 10)); }
}

function createWorktreeHarness(opts: { publishLiveStore?: boolean; includeSessionGetCwd?: boolean; omitCtxCwd?: boolean } = {}) {
  const publishLiveStore = opts.publishLiveStore ?? true;
  const orchestratorCwd = makeTempDir("orch-root-"), worktreeA = makeTempDir("orch-wt-a-"), worktreeB = makeTempDir("orch-wt-b-");
  for (const d of [orchestratorCwd, worktreeA, worktreeB]) writeWorkerAgent(d);
  const globalSettingsPath = join(orchestratorCwd, "global-settings.json");
  writeFileSync(globalSettingsPath, "{}");
  setGlobalSettingsPath(globalSettingsPath);
  clearSettingsCache();

  const sessionId = "sess-worktree-1102";
  const storePath = join(orchestratorCwd, ".pi", "tasks", `tasks-${sessionId}.json`);
  const seedStore = new TaskStore(storePath);
  seedStore.create("First", "d1", { type: "local", origin: "user", session: sessionId, project: orchestratorCwd });
  seedStore.create("Second", "d2", { type: "local", origin: "user", session: sessionId, project: orchestratorCwd });
  let liveStore: TaskStore | null = null;
  if (publishLiveStore) { liveStore = seedStore; publishTaskStore(() => liveStore, sessionId); }
  else { seedStore.close(); resetSessionBridge({ all: true }); }

  const { scriptPath, traceDir, gateDir } = writeSyncChildScript(orchestratorCwd);
  const prevArgv1 = process.argv[1], prevStore = process.env.TEST_ORCH_STORE_PATH, prevTrace = process.env.TEST_TRACE_DIR, prevGate = process.env.TEST_GATE_DIR, prevSetInterval = global.setInterval;
  process.argv[1] = scriptPath; process.env.TEST_ORCH_STORE_PATH = storePath; process.env.TEST_TRACE_DIR = traceDir; process.env.TEST_GATE_DIR = gateDir;

  let poller: (() => void) | undefined;
  global.setInterval = ((fn: () => void) => { poller = fn; return { unref() {}, [Symbol.toPrimitive]: () => 0 }; }) as typeof setInterval;
  const handlers = new Map<string, Array<(e: unknown, c: any) => void>>();
  let tool: any, asyncApi!: ReturnType<typeof registerAsyncAgents>;
  const pi = {
    registerTool(d: any) { tool = d; }, registerCommand() {}, registerMessageRenderer() {},
    on(e: string, h: (ev: unknown, c: any) => void) { handlers.set(e, [...(handlers.get(e) ?? []), h]); },
    sendMessage() {}, events: new EventEmitter(),
  };
  withSubagentChildEnv(undefined, () => {
    asyncApi = registerAsyncAgents(pi as any, () => {}, { spawnProcess: () => Object.assign(new EventEmitter(), { stderr: { pipe() {} } }) as any });
    registerSubagentTool(pi as any, asyncApi.spawnAsyncAgent, asyncApi.killAsyncAgent);
  });

  const sessionManager: Record<string, () => string> = { getSessionId: () => sessionId };
  if (opts.includeSessionGetCwd ?? true) sessionManager.getCwd = () => orchestratorCwd;
  const ctx = { cwd: opts.omitCtxCwd ? undefined : orchestratorCwd, hasUI: true, model: { id: "claude-sonnet-4-5", provider: "anthropic" }, ui: { theme: { fg: (_: string, v: string) => v, bold: (v: string) => v }, notify() {}, setWorkingMessage() {}, setStatus() {}, confirm: async () => true }, sessionManager };
  for (const h of handlers.get("session_start") ?? []) h({}, { ...ctx, cwd: orchestratorCwd });

  const pendingRuns: Array<Promise<unknown>> = [];
  const readTraces = (): ChildTrace[] => readdirSync(traceDir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(traceDir, f), "utf8")));
  const writeGate = (name: string) => { if (!existsSync(gateDir)) return; writeFileSync(join(gateDir, `${name}.tmp`), "released"); renameSync(join(gateDir, `${name}.tmp`), join(gateDir, name)); };

  return {
    orchestratorCwd, worktreeA, worktreeB, asyncApi,
    readDiskStatuses: (): Record<string, string> => Object.fromEntries(JSON.parse(readFileSync(storePath, "utf8")).tasks.map((t: any) => [t.id, t.status])),
    waitForTraces: async (count: number) => { await eventually(() => readTraces().length >= count); return readTraces(); },
    releaseChild: (id: string) => writeGate(`${id}.release`),
    releaseAll: () => writeGate("release-all"),
    completeAsyncJob: (jobId: string, output: string) => {
      const resultsDir = join(orchestratorCwd, ".pi", "tmp", readdirSync(join(orchestratorCwd, ".pi", "tmp")).find((n) => n.startsWith(`async-results-pid-${process.pid}`))!);
      writeFileSync(join(orchestratorCwd, ".pi", "tmp", jobId, "status.json"), JSON.stringify({ runId: jobId, agent: "worker", state: "running", pid: process.pid, startedAt: Date.now() }));
      writeFileSync(join(resultsDir, `${jobId}.json`), JSON.stringify({ id: jobId, agent: "worker", task: "step", success: true, output, durationMs: 5, exitCode: 0 }));
      poller!();
    },
    run: (params: Record<string, unknown>) => { const p = tool.execute("c", { confirmProjectAgents: false, ...params }, new AbortController().signal, undefined, ctx); pendingRuns.push(p); return p; },
    restore: async () => {
      try { writeGate("release-all"); await Promise.allSettled(pendingRuns); for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx); }
      finally {
        liveStore?.close(); resetSessionBridge({ all: true }); global.setInterval = prevSetInterval; process.argv[1] = prevArgv1;
        if (prevStore === undefined) delete process.env.TEST_ORCH_STORE_PATH; else process.env.TEST_ORCH_STORE_PATH = prevStore;
        if (prevTrace === undefined) delete process.env.TEST_TRACE_DIR; else process.env.TEST_TRACE_DIR = prevTrace;
        if (prevGate === undefined) delete process.env.TEST_GATE_DIR; else process.env.TEST_GATE_DIR = prevGate;
        setGlobalSettingsPath(null); clearSettingsCache();
        for (const d of [orchestratorCwd, worktreeA, worktreeB]) rmSync(d, { recursive: true, force: true });
      }
    },
  };
}

describe("subagent worktree task lifecycle", { concurrency: false }, () => {
  it("updates orchestrator task store across sync parallel and chain worktree executions", async () => {
    // 1. Sync parallel in two worktrees
    const hPar = createWorktreeHarness();
    try {
      const runP = hPar.run({ tasks: [{ agent: "worker", task: "A", cwd: hPar.worktreeA, estimatedSeconds: 5, taskId: "1" }, { agent: "worker", task: "B", cwd: hPar.worktreeB, estimatedSeconds: 5, taskId: "2" }] });
      const traces = await hPar.waitForTraces(2);
      assert.deepEqual(hPar.readDiskStatuses(), { "1": "in_progress", "2": "in_progress" });
      assert.deepEqual(new Set(traces.map((t) => t.cwd)), new Set([realpathSync(hPar.worktreeA), realpathSync(hPar.worktreeB)]));
      hPar.releaseAll();
      assert.ok(!(await runP).isError);
      assert.deepEqual(hPar.readDiskStatuses(), { "1": "completed", "2": "completed" });
      assert.equal(existsSync(join(hPar.worktreeA, ".pi", "tasks")), false);
    } finally { await hPar.restore(); }

    // 2. Sync chain across two worktrees
    const hCh = createWorktreeHarness();
    try {
      const runP = hCh.run({ chain: [{ agent: "worker", task: "s1", cwd: hCh.worktreeA, estimatedSeconds: 5, taskId: "1" }, { agent: "worker", task: "s2 {previous}", cwd: hCh.worktreeB, estimatedSeconds: 5, taskId: "2" }] });
      const [t1] = await hCh.waitForTraces(1);
      assert.deepEqual(hCh.readDiskStatuses(), { "1": "in_progress", "2": "pending" });
      hCh.releaseChild(t1.id);
      const t2 = (await hCh.waitForTraces(2)).find((t) => t.id !== t1.id)!;
      assert.deepEqual(hCh.readDiskStatuses(), { "1": "completed", "2": "in_progress" });
      assert.ok(t2.argv.some((a) => a.includes("worker-ok:released")));
      hCh.releaseChild(t2.id);
      assert.ok(!(await runP).isError);
      assert.deepEqual(hCh.readDiskStatuses(), { "1": "completed", "2": "completed" });
    } finally { await hCh.restore(); }
  });

  it("updates orchestrator store across async chain, disk fallback, recorded taskStorePath, and absent ctx.cwd fallback", async () => {
    // 1. Async chain in worktrees
    const hAsync = createWorktreeHarness({ includeSessionGetCwd: false });
    try {
      assert.ok(!(await hAsync.run({ async: true, chain: [{ agent: "worker", task: "a1", cwd: hAsync.worktreeA, estimatedSeconds: 5, taskId: "1" }, { agent: "worker", task: "a2 {previous}", cwd: hAsync.worktreeB, estimatedSeconds: 5, taskId: "2" }] })).isError);
      await eventually(() => hAsync.readDiskStatuses()["1"] === "in_progress");
      const j1 = hAsync.asyncApi.getAsyncJobs()[0];
      hAsync.completeAsyncJob(j1.id, "S1");
      await eventually(() => hAsync.readDiskStatuses()["1"] === "completed" && hAsync.readDiskStatuses()["2"] === "in_progress");
      const j2 = hAsync.asyncApi.getAsyncJobs().find((j) => j.id !== j1.id)!;
      hAsync.completeAsyncJob(j2.id, "S2");
      await eventually(() => hAsync.readDiskStatuses()["2"] === "completed");
    } finally { await hAsync.restore(); }

    // 2. Disk-backed fallback (no live store) + recorded async taskStorePath
    const hDisk = createWorktreeHarness({ publishLiveStore: false });
    try {
      const syncP = hDisk.run({ agent: "worker", task: "disk", cwd: hDisk.worktreeA, estimatedSeconds: 5, taskId: "1" });
      await hDisk.waitForTraces(1);
      assert.equal(hDisk.readDiskStatuses()["1"], "in_progress");
      hDisk.releaseAll();
      assert.ok(!(await syncP).isError);
      assert.equal(hDisk.readDiskStatuses()["1"], "completed");

      await hDisk.run({ async: true, agent: "worker", name: "Probe", task: "p", cwd: hDisk.worktreeA, estimatedSeconds: 5, taskId: "2" });
      assert.equal(hDisk.asyncApi.getAsyncJobs()[0].taskStorePath, join(hDisk.orchestratorCwd, ".pi", "tasks", "tasks-sess-worktree-1102.json"));
    } finally { await hDisk.restore(); }

    // 3. Fallback to target cwd when ctx.cwd is absent
    const hFb = createWorktreeHarness({ publishLiveStore: false, includeSessionGetCwd: false, omitCtxCwd: true });
    try {
      const wtStorePath = join(hFb.worktreeA, ".pi", "tasks", "tasks-sess-worktree-1102.json");
      const wtStore = new TaskStore(wtStorePath);
      wtStore.create("Fallback", "d", { type: "local", origin: "user", session: "sess-worktree-1102", project: hFb.worktreeA });
      wtStore.close();
      const runP = hFb.run({ agent: "worker", task: "fb", cwd: hFb.worktreeA, estimatedSeconds: 5, taskId: "1" });
      await hFb.waitForTraces(1);
      assert.equal(JSON.parse(readFileSync(wtStorePath, "utf8")).tasks[0].status, "in_progress");
      hFb.releaseAll();
      assert.ok(!(await runP).isError);
      assert.equal(JSON.parse(readFileSync(wtStorePath, "utf8")).tasks[0].status, "completed");
      assert.equal(hFb.readDiskStatuses()["1"], "pending");
    } finally { await hFb.restore(); }
  });
});
