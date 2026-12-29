/**
 * Unit tests for Pi 1.8.0+ off-transcript usage recording (`pi.appendUsage()`).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendModelUsageRecords,
  appendSessionUsage,
  createModelUsageAccumulator,
  normalizeUsage,
} from "../../../extensions/orchestrator/usage-recording.js";
import { registerAdvisor } from "../../../extensions/orchestrator/advisor.js";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { runSingleAgent } from "../../../extensions/orchestrator/subagent-tool.js";
import { abortAllSyncAgentRuns } from "../../../extensions/orchestrator/sync-agent-runs.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.js";

describe("normalizeUsage", () => {
  it("normalizes a full provider Usage payload with optional fields", () => {
    const res = normalizeUsage({
      input: 100,
      output: 50,
      cacheRead: 20,
      cacheWrite: 10,
      cacheWrite1h: 5,
      reasoning: 15,
      totalTokens: 180,
      cost: {
        input: 0.001,
        output: 0.002,
        cacheRead: 0.0001,
        cacheWrite: 0.0002,
        total: 0.0033,
        totalFromProvider: true,
      },
    });
    assert.deepEqual(res, {
      input: 100,
      output: 50,
      cacheRead: 20,
      cacheWrite: 10,
      cacheWrite1h: 5,
      reasoning: 15,
      totalTokens: 180,
      cost: {
        input: 0.001,
        output: 0.002,
        cacheRead: 0.0001,
        cacheWrite: 0.0002,
        total: 0.0033,
        totalFromProvider: true,
      },
    });
  });

  it("derives omitted totalTokens and cost.total from components", () => {
    const derived = normalizeUsage({ input: 40, output: 10, cost: { input: 0.01, output: 0.02 } });
    assert.equal(derived?.totalTokens, 50);
    assert.equal(derived?.cost.total, 0.03);
  });

  it("returns null for empty zero-token zero-cost usage", () => {
    assert.equal(normalizeUsage({ input: 0, output: 0, totalTokens: 0, cost: { total: 0 } }), null);
    assert.equal(normalizeUsage(null), null);
  });

  it("preserves authoritative provider-billed zero cost despite positive component estimates", () => {
    const waived = normalizeUsage({
      input: 500,
      output: 100,
      totalTokens: 600,
      cost: { input: 0.015, output: 0.025, total: 0, totalFromProvider: true },
    });
    assert.ok(waived);
    assert.equal(waived.cost.total, 0);
    assert.equal(waived.cost.totalFromProvider, true);
  });
});

describe("createModelUsageAccumulator", () => {
  it("groups multi-turn usage by provider and model across failover", () => {
    const acc = createModelUsageAccumulator();
    acc.add({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: {
        input: 100,
        output: 40,
        cacheRead: 50,
        cacheWrite: 10,
        reasoning: 12,
        totalTokens: 200,
        cost: {
          input: 0.001,
          output: 0.002,
          cacheRead: 0.0001,
          cacheWrite: 0.0002,
          total: 0.0033,
          totalFromProvider: true,
        },
      },
    });
    acc.add({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: {
        input: 60,
        output: 20,
        cacheRead: 30,
        cacheWrite: 0,
        reasoning: 8,
        totalTokens: 110,
        cost: {
          input: 0.0006,
          output: 0.001,
          cacheRead: 0.0001,
          cacheWrite: 0,
          total: 0.0017,
          totalFromProvider: false,
        },
      },
    });
    acc.add(
      {
        model: "gemini-2.5-pro",
        usage: {
          input: 80,
          output: 20,
          totalTokens: 100,
          cost: { input: 0.0005, output: 0.0005, total: 0.001, totalFromProvider: true },
        },
      },
      { provider: "google-vertex" },
    );

    const records = acc.toRecords();
    assert.equal(records.length, 2);

    const claude = records.find((r) => r.provider === "anthropic");
    assert.ok(claude);
    assert.equal(claude.model, "claude-sonnet-4-5");
    assert.equal(claude.usage.input, 160);
    assert.equal(claude.usage.output, 60);
    assert.equal(claude.usage.cacheRead, 80);
    assert.equal(claude.usage.cacheWrite, 10);
    assert.equal(claude.usage.reasoning, 20);
    assert.equal(claude.usage.totalTokens, 310);
    assert.ok(Math.abs(claude.usage.cost.total - 0.005) < 1e-9);
    assert.equal(claude.usage.cost.totalFromProvider, undefined);

    const gemini = records.find((r) => r.provider === "google-vertex");
    assert.ok(gemini);
    assert.equal(gemini.model, "gemini-2.5-pro");
    assert.equal(gemini.usage.cost.totalFromProvider, true);
  });
});

describe("appendSessionUsage", () => {
  it("counts everything that a child spent, not only its turns", () => {
    const usage = (total: number) => ({ input: 10, output: 5, totalTokens: 15, cost: { total } });
    const acc = createModelUsageAccumulator();
    for (const event of [
      { type: "message_end", message: { role: "user" } },
      { type: "message_end", message: { role: "assistant", provider: "anthropic", model: "big", usage: usage(1) } },
      { type: "message_end", message: { role: "toolResult", usage: usage(2) } },
      { type: "compaction_end", result: { summary: "s", usage: usage(4) } },
      { type: "compaction_end", result: undefined },
      { type: "entry_appended", entry: { type: "usage", kind: "decision", provider: "google", model: "small", usage: usage(8) } },
      { type: "entry_appended", entry: { type: "custom" } },
    ]) acc.addEvent(event, { model: "configured" });

    assert.deepEqual(
      acc.toRecords().map((r) => [r.provider, r.model, r.usage.cost.total]),
      [["anthropic", "big", 7], ["google", "small", 8]],
    );

    acc.startAttempt();
    acc.addEvent({ type: "compaction_end", result: { usage: usage(16) } }, { provider: "openai", model: "backup" });
    assert.deepEqual(acc.toRecords().map((r) => r.model), ["big", "small", "backup"]);
  });

  it("returns false when pi.appendUsage is unavailable", () => {
    const ok = appendSessionUsage({} as any, {
      kind: "advisor",
      provider: "openai",
      model: "gpt-5",
      usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 0.0005 } },
    });
    assert.equal(ok, false);
  });

  it("returns false when pi.appendUsage throws", () => {
    const throwingPi = {
      appendUsage() {
        throw new Error("session closed");
      },
    };
    const ok = appendSessionUsage(throwingPi, {
      kind: "advisor",
      provider: "openai",
      model: "gpt-5",
      usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 0.0005 } },
    });
    assert.equal(ok, false);
  });
});

describe("advisor pi.appendUsage wiring", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("records advisor spend via pi.appendUsage with kind advisor", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "pi-usage-rec-"));
    tempDirs.push(tmpRoot);
    mkdirSync(join(tmpRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(tmpRoot, ".pi", "pi-config-settings.json"),
      JSON.stringify({ advisor_enabled: true, advisor_interval_turns: 1 }),
    );
    setGlobalSettingsPath(join(tmpRoot, "global-settings.json"));
    clearSettingsCache();

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const appended: any[] = [];
    const pi = {
      on(event: string, fn: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendUsage(record: any) {
        appended.push(record);
      },
    } as any;

    let settledResolve: (() => void) | null = null;
    const settled = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });

    registerAdvisor(pi, {
      completeFn: async () =>
        ({
          role: "assistant",
          content: [{ type: "text", text: JSON.stringify({ status: "clean" }) }],
          stopReason: "stop",
          usage: {
            input: 250,
            output: 30,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 280,
            cost: { input: 0.001, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0015 },
          },
        }) as any,
      onCheckSettled: () => {
        settledResolve?.();
      },
    });

    const ctx = {
      cwd: tmpRoot,
      hasUI: true,
      mode: "tui",
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
      modelRegistry: { hasConfiguredAuth: () => true },
      sessionManager: { getSessionId: () => "sess-usage-test" },
    };

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    for (const h of handlers.get("input") ?? []) await h({ text: "check usage", source: "interactive" }, ctx);
    for (const h of handlers.get("turn_end") ?? []) {
      await h(
        {
          turnIndex: 0,
          outcome: "completed",
          message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
          toolResults: [],
        },
        ctx,
      );
    }

    await settled;
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);

    assert.equal(appended.length, 1);
    assert.equal(appended[0].kind, "advisor");
    assert.equal(appended[0].provider, "anthropic");
    assert.equal(appended[0].model, "claude-sonnet-4-5");
    assert.equal(appended[0].usage.totalTokens, 280);
    assert.equal(appended[0].usage.cost.total, 0.0015);
    assert.equal(appended[0].note, "interval");
  });
});

describe("runSingleAgent pi.appendUsage wiring", () => {
  const tempDirs: string[] = [];
  const origArgv1 = process.argv[1];

  afterEach(() => {
    process.argv[1] = origArgv1;
    abortAllSyncAgentRuns();
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function setupSyncChild(): { cwd: string; agents: any[] } {
    const cwd = mkdtempSync(join(tmpdir(), "pi-sync-usage-"));
    tempDirs.push(cwd);
    writeFileSync(join(cwd, "settings.json"), "{}");
    setGlobalSettingsPath(join(cwd, "settings.json"));
    clearSettingsCache();
    const childScript = `
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [{ type: "text", text: "turn 1" }],
    stopReason: "toolUse",
    usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 130, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } }
  }
}));
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [{ type: "text", text: "done" }],
    stopReason: "stop",
    usage: { input: 50, output: 10, cacheRead: 20, cacheWrite: 0, totalTokens: 80, cost: { input: 0.0005, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.001 } }
  }
}));
`;
    const childPath = join(cwd, "fake-pi.cjs");
    writeFileSync(childPath, childScript);
    process.argv[1] = childPath;
    return { cwd, agents: [fakeAgent("worker")] };
  }

  it("appends accumulated usage for ephemeral sync subagents", async () => {
    const { cwd, agents } = setupSyncChild();
    const appended: any[] = [];
    const pi = { appendUsage: (rec: any) => appended.push(rec) };

    const res = await runSingleAgent(
      agents,
      "worker",
      "do work",
      cwd,
      undefined,
      undefined,
      undefined,
      () => ({} as any),
      undefined,
      undefined,
      false,
      undefined,
      "Sync Worker",
      pi,
    );

    assert.equal(res.exitCode, 0);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].kind, "subagent");
    assert.equal(appended[0].note, "Sync Worker");
    assert.equal(appended[0].provider, "anthropic");
    assert.equal(appended[0].model, "claude-sonnet-4-5");
    assert.equal(appended[0].usage.totalTokens, 210);
    assert.ok(Math.abs(appended[0].usage.cost.total - 0.003) < 1e-9);
  });

  it("records persisted sync subagents too", async () => {
    const { cwd, agents } = setupSyncChild();
    const appended: any[] = [];
    const pi = { appendUsage: (rec: any) => appended.push(rec) };

    const res = await runSingleAgent(
      agents,
      "worker",
      "do work",
      cwd,
      undefined,
      undefined,
      undefined,
      () => ({} as any),
      undefined,
      undefined,
      true,
      undefined,
      "Persisted Worker",
      pi,
    );

    assert.equal(res.exitCode, 0);
    assert.deepEqual(appended.map((r) => r.note), ["Persisted Worker"]);
  });
});

describe("registerAsyncAgents pi.appendUsage wiring", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function createAsyncHarness(cwd: string, opts?: { appendThrows?: boolean }) {
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const appended: any[] = [];
    const pi = {
      on(event: string, fn: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      registerTool() {},
      registerShortcut() {},
      registerMessageRenderer() {},
      sendMessage() {},
      sendUserMessage() {},
      appendUsage(record: any) {
        if (opts?.appendThrows) throw new Error("session unavailable");
        appended.push(record);
      },
      events: {
        emit() {},
        on() {
          return () => {};
        },
      },
    } as any;

    const api = registerAsyncAgents(pi, () => {}, {
      spawnProcess: fakeSpawnProcess(),
      discoverAgents: () => ({ agents: [fakeAgent("worker")] }),
    });

    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
      ui: { notify() {}, setStatus() {}, setWidget() {} },
      sessionManager: { getSessionId: () => "sess-async-usage" },
    };

    const fire = async (event: string, payload: any = {}) => {
      for (const h of handlers.get(event) ?? []) await h(payload, ctx);
    };

    return { api, ctx, fire, appended };
  }

  function makeSampleUsageRecords(cost = 0.04) {
    return [
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: {
          input: 400,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 500,
          cost: { input: cost / 2, output: cost / 2, cacheRead: 0, cacheWrite: 0, total: cost },
        },
      },
    ];
  }

  it("records usage for subagent, cron, dream and persisted jobs", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-async-usage-"));
    tempDirs.push(cwd);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ async_poll_interval_ms: 40 }));
    setGlobalSettingsPath(join(cwd, "global.json"));
    clearSettingsCache();

    const h = createAsyncHarness(cwd);
    await h.fire("session_start");
    try {
      const agents = [fakeAgent("worker")];
      const sub = h.api.spawnAsyncAgent("worker", "sub task", cwd, agents, { name: "Sub" });
      const cron = h.api.spawnAsyncAgent("worker", "cron task", cwd, agents, {
        name: "CronJob",
        cronTaskId: "cron-1",
      });
      const dream = h.api.spawnAsyncAgent("worker", "dream task", cwd, agents, {
        name: "Dream",
        usageKind: "dream",
        fireAndForget: true,
      });
      const persisted = h.api.spawnAsyncAgent("worker", "persisted task", cwd, agents, {
        name: "Persisted",
        persistSession: true,
      });

      const subWorkerDir = h.api.getAsyncJobs().find((j) => j.id === sub.id)!.workerDir;
      for (const job of [sub, cron, dream, persisted]) {
        const live = h.api.getAsyncJobs().find((j) => j.id === job.id)!;
        const marker = JSON.parse(readFileSync(join(live.workerDir, "session.json"), "utf-8"));
        const resultsDir = marker.resultsDir as string;
        mkdirSync(resultsDir, { recursive: true });
        writeFileSync(
          join(live.workerDir, "status.json"),
          JSON.stringify({ runId: job.id, state: "complete", agent: "worker", task: "t", startedAt: Date.now(), pid: process.pid, cwd }),
        );
        writeFileSync(
          join(resultsDir, `${job.id}.json`),
          JSON.stringify({
            id: job.id,
            agent: "worker",
            task: "t",
            success: true,
            output: "ok",
            exitCode: 0,
            durationMs: 50,
            cwd,
            workerDir: live.workerDir,
            usageRecords: makeSampleUsageRecords(0.05),
          }),
        );
      }

      const deadline = Date.now() + 5000;
      while (h.appended.length < 4 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.equal(h.appended.length, 4);
      const kinds = h.appended.map((r) => r.kind).sort();
      assert.deepEqual(kinds, ["cron", "dream", "subagent", "subagent"]);
      assert.equal(h.appended.filter((r) => r.note === "Persisted").length, 1);

      // status.json records usageRecorded: true so restarts never double-count.
      const persistedStatus = JSON.parse(readFileSync(join(subWorkerDir, "status.json"), "utf-8"));
      assert.equal(persistedStatus.usageRecorded, true);
    } finally {
      await h.fire("session_shutdown");
    }
  });

  it("records usage on the poller zombie path when the child exited with a result file", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-async-zombie-"));
    tempDirs.push(cwd);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ async_poll_interval_ms: 40 }));
    setGlobalSettingsPath(join(cwd, "global.json"));
    clearSettingsCache();

    const h = createAsyncHarness(cwd);
    await h.fire("session_start");
    try {
      const agents = [fakeAgent("worker")];
      const sub = h.api.spawnAsyncAgent("worker", "zombie task", cwd, agents, { name: "Zombie" });
      const live = h.api.getAsyncJobs().find((j) => j.id === sub.id)!;
      const marker = JSON.parse(readFileSync(join(live.workerDir, "session.json"), "utf-8"));
      const resultsDir = marker.resultsDir as string;
      mkdirSync(resultsDir, { recursive: true });

      // Mark status as running with an impossible dead PID so poller takes the zombie ingest path.
      writeFileSync(
        join(live.workerDir, "status.json"),
        JSON.stringify({ runId: sub.id, state: "running", agent: "worker", task: "zombie", startedAt: Date.now(), pid: 99999999, cwd }),
      );
      writeFileSync(
        join(resultsDir, `${sub.id}.json`),
        JSON.stringify({
          id: sub.id,
          agent: "worker",
          task: "zombie",
          success: true,
          output: "zombie-ok",
          exitCode: 0,
          durationMs: 25,
          cwd,
          workerDir: live.workerDir,
          usageRecords: makeSampleUsageRecords(0.03),
        }),
      );

      const deadline = Date.now() + 6000;
      while (h.appended.length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.equal(h.appended.length, 1);
      assert.equal(h.appended[0].kind, "subagent");
      assert.equal(h.appended[0].note, "Zombie");
    } finally {
      await h.fire("session_shutdown");
    }
  });

  it("does not double-count usage across reload when status.json already marks usageRecorded", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-async-reload-"));
    tempDirs.push(cwd);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ async_poll_interval_ms: 40 }));
    setGlobalSettingsPath(join(cwd, "global.json"));
    clearSettingsCache();

    // First session spawns and marks status.json as usageRecorded: true, leaving a surviving result file
    // (simulating a crash right after pi.appendUsage() and before unlinkSync).
    const h1 = createAsyncHarness(cwd);
    await h1.fire("session_start");
    const sub = h1.api.spawnAsyncAgent("worker", "reload task", cwd, [fakeAgent("worker")], { name: "ReloadJob" });
    const live = h1.api.getAsyncJobs().find((j) => j.id === sub.id)!;
    const marker = JSON.parse(readFileSync(join(live.workerDir, "session.json"), "utf-8"));
    const resultsDir = marker.resultsDir as string;
    mkdirSync(resultsDir, { recursive: true });
    writeFileSync(
      join(live.workerDir, "status.json"),
      JSON.stringify({
        runId: sub.id,
        state: "complete",
        agent: "worker",
        task: "reload task",
        startedAt: Date.now(),
        endedAt: Date.now(),
        pid: process.pid,
        cwd,
        usageRecorded: true,
      }),
    );
    await h1.fire("session_shutdown");

    // Place a surviving result file before session 2 starts and restores the job.
    writeFileSync(
      join(resultsDir, `${sub.id}.json`),
      JSON.stringify({
        id: sub.id,
        agent: "worker",
        task: "reload task",
        success: true,
        output: "done",
        exitCode: 0,
        durationMs: 30,
        cwd,
        workerDir: live.workerDir,
        usageRecords: makeSampleUsageRecords(0.07),
      }),
    );

    const h2 = createAsyncHarness(cwd);
    await h2.fire("session_start");
    try {
      const deadline = Date.now() + 2000;
      while (existsSync(join(resultsDir, `${sub.id}.json`)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(h2.appended.length, 0);
    } finally {
      await h2.fire("session_shutdown");
    }
  });
});
