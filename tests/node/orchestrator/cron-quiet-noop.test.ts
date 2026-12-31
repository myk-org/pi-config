/**
 * #1452 — quiet_on_noop mode for cron_manage, async-agents delivery, and /cron formatting.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import {
  registerAsyncAgents,
} from "../../../extensions/orchestrator/async-agents.js";
import {
  registerCron,
} from "../../../extensions/orchestrator/cron.js";
import {
  applyCronRunOutcomeUpdate,
  readDurableCronStore,
  releaseLeaderLock,
  acquireLeaderLock,
} from "../../../extensions/orchestrator/cron-store.js";
import { getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";

let restoreHome: (() => void) | undefined;
before(() => {
  restoreHome = withIsolatedHome(makeTempDir("cron-quiet-noop-home-"));
  setGlobalSessionId("cron-quiet-noop-test");
});
after(() => {
  restoreHome?.();
});

const NOW = 500_000;

interface IntegratedHarness {
  cwd: string;
  clock: { now: number };
  events: EventEmitter;
  messages: Array<{ message: any; options: any }>;
  terminalNotifies: Array<{ title: string; body: string }>;
  spawnedCalls: Array<{ agentName: string; task: string; options: any }>;
  cron: ReturnType<typeof registerCron>;
  asyncApi: ReturnType<typeof registerAsyncAgents>;
  execTool: (params: Record<string, unknown>) => Promise<string>;
  fireCronTimer: () => Promise<void>;
  triggerPoller: () => void;
  flushShortTimers: () => Promise<void>;
  finishJob: (id: string, output: string, opts?: { success?: boolean; exitCode?: number }) => void;
  switchProject: (newCwd: string) => void;
  shutdown: (reason?: string) => void;
  restore: () => void;
}

const activeHarnesses = new Set<IntegratedHarness>();
afterEach(() => {
  for (const h of [...activeHarnesses]) h.restore();
  activeHarnesses.clear();
});

function createIntegratedHarness(
  opts: {
    cwd?: string;
    sessionId?: string;
    spawnOverride?: (...args: any[]) => any;
  } = {},
): IntegratedHarness {
  const cwd = opts.cwd ?? makeTempDir("pi-cron-quiet-noop-");
  const sessionId = opts.sessionId ?? "sess-quiet-noop";
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => void>>();
  const events = new EventEmitter();
  const messages: Array<{ message: any; options: any }> = [];
  const terminalNotifies: Array<{ title: string; body: string }> = [];
  const spawnedCalls: Array<{ agentName: string; task: string; options: any }> = [];
  const cronTimers: Array<{ fn: Function; delay: number; cleared?: boolean }> = [];
  const shortTimers: Array<{ fn: Function; delay: number; cleared?: boolean }> = [];
  let poller: (() => void) | undefined;
  let cronTool: any;

  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const originalDateNow = Date.now;

  const clock = { now: NOW };
  Date.now = () => clock.now;
  (global as any).setInterval = (fn: () => void, delay: number) => {
    // Async poller uses 3000ms interval; cron health uses 10000ms.
    if (delay === 3000) poller = fn;
    return { fn, delay, unref() {} };
  };
  (global as any).clearInterval = () => {};
  (global as any).setTimeout = (fn: Function, delay: number) => {
    const timer = { fn, delay, cleared: false, unref() {} };
    // Capture cron schedule timers (>= 10_000ms) separately from short internal waits.
    if (delay >= 10_000) cronTimers.push(timer);
    else shortTimers.push(timer);
    return timer;
  };
  (global as any).clearTimeout = (timer: any) => {
    if (timer && typeof timer === "object") timer.cleared = true;
  };

  const pi: any = {
    events,
    on(event: string, fn: (event: unknown, ctx: any) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    registerTool(spec: any) {
      if (spec.name === "cron_manage") cronTool = spec;
    },
    registerCommand() {},
    registerMessageRenderer() {},
    appendEntry() {},
    sendMessage(message: any, options?: any) {
      messages.push({ message, options });
    },
    sendUserMessage(message: string, options?: any) {
      messages.push({ message, options });
    },
  };

  let asyncApi!: ReturnType<typeof registerAsyncAgents>;
  let cron!: ReturnType<typeof registerCron>;
  withSubagentChildEnv(undefined, () => {
    asyncApi = registerAsyncAgents(
      pi,
      (title, body) => terminalNotifies.push({ title, body }),
      {
        spawnProcess: fakeSpawnProcess(),
        discoverAgents: () => ({ agents: [fakeAgent("background-job")] }),
      },
    );
    const wrappedSpawn: typeof asyncApi.spawnAsyncAgent = (agentName, task, jobCwd, _agents, options) => {
      spawnedCalls.push({ agentName, task, options });
      if (opts.spawnOverride) return opts.spawnOverride(agentName, task, jobCwd, [fakeAgent("background-job")], options);
      return asyncApi.spawnAsyncAgent(agentName, task, jobCwd, [fakeAgent("background-job")], options);
    };
    cron = registerCron(pi, wrappedSpawn);
  });

  const ctx = {
    cwd,
    mode: "interactive",
    hasUI: true,
    ui: {
      theme: { fg: (_: string, text: string) => text },
      notify() {},
    },
    isProjectTrusted: () => true,
    sessionManager: { getCwd: () => cwd, getSessionId: () => sessionId },
  };
  for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);

  const resultDir = () => {
    const tmp = path.join(cwd, ".pi", "tmp");
    const name = fs.readdirSync(tmp).find((entry) => entry.startsWith(`async-results-pid-${process.pid}`));
    assert.ok(name, "expected async results dir to exist");
    return path.join(tmp, name);
  };

  const finishJob = (id: string, output: string, jobOpts: { success?: boolean; exitCode?: number } = {}) => {
    const success = jobOpts.success ?? true;
    const exitCode = jobOpts.exitCode ?? (success ? 0 : 1);
    const workerDir = path.join(cwd, ".pi", "tmp", id);
    fs.writeFileSync(
      path.join(workerDir, "status.json"),
      JSON.stringify({ runId: id, state: "running", pid: process.pid }),
    );
    fs.writeFileSync(
      path.join(resultDir(), `${id}.json`),
      JSON.stringify({ id, agent: "worker", task: "cron check", success, output, durationMs: 25, exitCode }),
    );
    assert.ok(poller, "expected async poller to be registered");
    poller();
  };

  let shutDown = false;
  const shutdown = (reason = "quit") => {
    if (shutDown) return;
    shutDown = true;
    for (const fn of handlers.get("session_shutdown") ?? []) fn({ reason }, ctx);
  };

  const harness: IntegratedHarness = {
    cwd,
    clock,
    events,
    messages,
    terminalNotifies,
    spawnedCalls,
    cron,
    asyncApi,
    async execTool(params) {
      const res = await cronTool.execute("call-1", params);
      return res.content[0].text;
    },
    async fireCronTimer() {
      const active = [...cronTimers].reverse().find((t) => !t.cleared);
      assert.ok(active, "expected an active cron timer");
      await active.fn();
    },
    triggerPoller() {
      assert.ok(poller, "expected async poller to be registered");
      poller();
    },
    async flushShortTimers() {
      for (let round = 0; round < 5; round++) {
        const pending = shortTimers.splice(0, shortTimers.length).filter((t) => !t.cleared);
        for (const t of pending) t.fn();
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }
    },
    finishJob,
    switchProject(newCwd: string) {
      const switchedCtx = {
        ...ctx,
        cwd: newCwd,
        sessionManager: { getCwd: () => newCwd, getSessionId: () => sessionId },
      };
      for (const fn of handlers.get("session_start") ?? []) fn({}, switchedCtx);
    },
    shutdown,
    restore() {
      try {
        shutdown("quit");
      } finally {
        global.setInterval = originalSetInterval;
        global.clearInterval = originalClearInterval;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
        Date.now = originalDateNow;
      }
    },
  };
  activeHarnesses.add(harness);
  return harness;
}

function cronLogOffset(): number {
  const file = getPiLogPath("cron");
  return file && fs.existsSync(file) ? fs.readFileSync(file, "utf-8").length : 0;
}

function cronLogSince(offset: number): string {
  const file = getPiLogPath("cron");
  return file && fs.existsSync(file) ? fs.readFileSync(file, "utf-8").slice(offset) : "";
}

describe("cron quiet_on_noop delivery behavior (#1452)", () => {

  it("suppresses followUp delivery when quiet_on_noop worker replies with [NOOP]", async () => {
    const h = createIntegratedHarness();
    const logStart = cronLogOffset();
    await h.execTool({
      action: "add",
      description: "peer watch",
      task: "check stalled peers",
      interval_seconds: 60,
      quiet_on_noop: true,
    });
    await h.fireCronTimer();

    const jobId = h.asyncApi.getAsyncJobs()[0].id;
    h.finishJob(jobId, "[NOOP]");

    assert.equal(h.messages.length, 0);
    assert.equal(h.terminalNotifies.length, 0);
    const task = h.cron.getCronTasks()[0];
    assert.equal(task.lastOutcome, "noop");
    assert.equal(task.runCount, 1);
    assert.equal(task.lastRun, NOW);
    assert.match(cronLogSince(logStart), /cron_noop_suppressed/);
  });

  it("delivers failed job output even when output starts with [NOOP]", async () => {
    const h = createIntegratedHarness();
    await h.execTool({
      action: "add",
      description: "pr watch",
      task: "check PR readiness",
      interval_seconds: 60,
      quiet_on_noop: true,
    });
    await h.fireCronTimer();

    const jobId = h.asyncApi.getAsyncJobs()[0].id;
    h.finishJob(jobId, "[NOOP] rate limit crashed", { success: false, exitCode: 1 });

    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message.content, /❌ failed/);
    assert.match(h.messages[0].message.content, /\[NOOP\] rate limit crashed/);
    assert.equal(h.terminalNotifies.length, 1);
    assert.equal(h.cron.getCronTasks()[0].lastOutcome, "error");
    assert.equal(h.cron.getCronTasks()[0].runCount, 1);
  });
});

describe("cron run history reliability regressions (Qodo R1)", () => {
  it("records in-flight worker history when a session cron moves to project scope", async () => {
    const h = createIntegratedHarness();
    await h.execTool({
      action: "add",
      description: "move to project",
      task: "check peers",
      interval_seconds: 60,
      quiet_on_noop: true,
    });
    const taskId = h.cron.getCronTasks()[0].id;
    await h.fireCronTimer();

    const moved = h.cron.setScope(`session:${taskId}`, "project");
    assert.equal(moved.ok, true);

    const jobId = h.asyncApi.getAsyncJobs()[0].id;
    h.finishJob(jobId, "[NOOP] moved cleanly");

    assert.equal(h.messages.length, 0);
    const stored = readDurableCronStore(path.join(h.cwd, ".pi", "cron", "crons.json")).tasks[0];
    assert.equal(stored.id, taskId);
    assert.equal(stored.runCount, 1);
    assert.equal(stored.lastOutcome, "noop");
  });

  it("ignores stale late reconciliation once a newer run superseded lastRunId", () => {
    const afterNewer = { lastRun: 200, runCount: 2, lastOutcome: "delivered" as const, lastRunId: "worker-2" };
    const afterStaleLate = applyCronRunOutcomeUpdate(afterNewer, {
      runId: "worker-1",
      startedAt: 100,
      outcome: "error",
      isLate: true,
    });
    assert.deepEqual(afterStaleLate, afterNewer);
  });

  it("persists durable completion after leader lease handoff without overwriting peer edits", async () => {
    const h = createIntegratedHarness();
    const store = path.join(h.cwd, ".pi", "cron", "crons.json");
    await h.execTool({
      action: "add",
      persist: true,
      description: "durable watch",
      task: "check status",
      interval_seconds: 60,
      quiet_on_noop: true,
    });
    await h.fireCronTimer();

    // Simulate another leader taking over the lock and editing the cron description on disk.
    const lockDir = `${store}.leader.lock`;
    fs.rmSync(lockDir, { recursive: true, force: true });
    const otherLeader = acquireLeaderLock(store, "other-leader-instance");
    assert.ok(otherLeader, "expected simulated new leader to acquire lock");
    try {
      const diskBefore = readDurableCronStore(store);
      diskBefore.tasks[0].description = "peer edited desc";
      fs.writeFileSync(store, JSON.stringify(diskBefore));

      const jobId = h.asyncApi.getAsyncJobs()[0].id;
      h.finishJob(jobId, "[NOOP] old leader finished");

      const diskAfter = readDurableCronStore(store).tasks[0];
      assert.equal(diskAfter.description, "peer edited desc");
      assert.equal(diskAfter.runCount, 1);
      assert.equal(diskAfter.lastOutcome, "noop");
    } finally {
      releaseLeaderLock(store, otherLeader);
    }
  });

  it("records quiet [NOOP] history when a worker finishes after simulated /reload", async () => {
    const cwd = makeTempDir("pi-cron-reload-quiet-");
    const h1 = createIntegratedHarness({ cwd, sessionId: "sess-reload-1" });
    await h1.execTool({
      action: "add",
      description: "survive reload",
      task: "check status",
      interval_seconds: 60,
      quiet_on_noop: true,
    });
    await h1.fireCronTimer();

    const job = h1.asyncApi.getAsyncJobs()[0];
    fs.writeFileSync(
      path.join(job.workerDir, "status.json"),
      JSON.stringify({ runId: job.id, state: "running", pid: process.pid, agent: "worker", task: job.task, startedAt: NOW }),
    );
    const sessionMeta = JSON.parse(fs.readFileSync(path.join(job.workerDir, "session.json"), "utf-8"));
    assert.equal(sessionMeta.cronTaskId, h1.cron.getCronTasks()[0].id);
    assert.equal(sessionMeta.quietOnNoop, true);

    // Simulate extension reload (reason !== "quit" keeps session cron file intact).
    h1.shutdown("reload");
    activeHarnesses.delete(h1);
    h1.restore();

    const h2 = createIntegratedHarness({ cwd, sessionId: "sess-reload-1" });
    assert.equal(h2.cron.getCronTasks().length, 1);
    assert.equal(h2.asyncApi.getAsyncJobs().length, 1);

    h2.finishJob(job.id, "[NOOP] clean after reload");

    assert.equal(h2.messages.length, 0);
    const restoredCron = h2.cron.getCronTasks()[0];
    assert.equal(restoredCron.runCount, 1);
    assert.equal(restoredCron.lastOutcome, "noop");
    assert.equal(restoredCron.lastRun, NOW);
  });

  it("updates the original durable project store when the session switches projects mid-run", async () => {
    const origCwd = makeTempDir("pi-cron-proj-a-");
    const nextCwd = makeTempDir("pi-cron-proj-b-");
    const h = createIntegratedHarness({ cwd: origCwd, sessionId: "sess-switch-proj" });
    await h.execTool({
      action: "add",
      persist: true,
      description: "proj-a watch",
      task: "check proj-a",
      interval_seconds: 60,
      quiet_on_noop: true,
    });
    await h.fireCronTimer();

    const job = h.asyncApi.getAsyncJobs()[0];
    h.switchProject(nextCwd);

    // Worker finishes in the original results dir after switching cwd to proj-b.
    const origTmp = path.join(origCwd, ".pi", "tmp");
    const origResDir = fs.readdirSync(origTmp).find((e) => e.startsWith(`async-results-pid-${process.pid}`))!;
    fs.writeFileSync(
      path.join(job.workerDir, "status.json"),
      JSON.stringify({ runId: job.id, state: "running", pid: process.pid }),
    );
    fs.writeFileSync(
      path.join(origTmp, origResDir, `${job.id}.json`),
      JSON.stringify({ id: job.id, agent: "worker", task: "cron check", success: true, output: "[NOOP] proj-a ok", durationMs: 10, exitCode: 0 }),
    );
    // Also mirror into current project's result dir so the poller ingests the retained job.
    const nextTmp = path.join(nextCwd, ".pi", "tmp");
    const nextResDir = fs.readdirSync(nextTmp).find((e) => e.startsWith(`async-results-pid-${process.pid}`))!;
    fs.writeFileSync(
      path.join(nextTmp, nextResDir, `${job.id}.json`),
      JSON.stringify({ id: job.id, agent: "worker", task: "cron check", success: true, output: "[NOOP] proj-a ok", durationMs: 10, exitCode: 0 }),
    );
    h.triggerPoller();
    await h.flushShortTimers();

    const origStored = readDurableCronStore(path.join(origCwd, ".pi", "cron", "crons.json")).tasks[0];
    assert.equal(origStored.runCount, 1);
    assert.equal(origStored.lastOutcome, "noop");
  });
});
