/**
 * Unit tests for Issue #1899: $0 idle-session skip in dreaming before calling
 * the decision model or spawning a background dream worker.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  MAX_DREAM_TAIL_LINES,
  isThrowawayFolder,
  advanceDreamWatermark,
  evaluateWorthDreaming,
  extractDreamSessionDeltaExcerpt,
  hasDreamActivitySinceWatermark,
  registerDreaming,
} from "../../../extensions/orchestrator/dreaming.js";
import { getProjectSessionsDir } from "../../../extensions/orchestrator/session-search.js";
import type {
  DecisionCallContext,
  DecisionCallOptions,
  DecisionModelRegistryLike,
} from "../../../extensions/shared/decision-model.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];

function createTempRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function withoutHeadlessEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevSub = process.env.PI_SUBAGENT_CHILD;
  const prevPeer = process.env.PI_COMS_SUPERVISED_PEER;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_COMS_SUPERVISED_PEER;
  try {
    return await fn();
  } finally {
    if (prevSub === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevSub;
    if (prevPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = prevPeer;
  }
}

function makeDecisionMock(prob = 0.9) {
  let calls = 0;
  const registry: DecisionModelRegistryLike = {
    getModelOfType: (_type, provider, modelId) =>
      ({
        id: modelId,
        provider,
        api: "mock-classifier",
        type: "classifier",
      }) as any,
    classify: async () => {
      calls += 1;
      return {
        stopReason: "stop",
        answers: { worth_dreaming: { type: "bool", probability: prob } },
      } as any;
    },
  };
  const decisionCtx = (cwd: string): DecisionCallContext => ({
    cwd,
    modelRegistry: registry,
    pi: null,
  });
  const decisionOpts = (enabled = true): DecisionCallOptions => ({
    config: {
      enabled,
      provider: "mock-provider",
      modelId: "mock-classifier-v1",
      timeoutMs: 2500,
    },
    pi: null,
  });
  return {
    get calls() {
      return calls;
    },
    registry,
    decisionCtx,
    decisionOpts,
  };
}

function writeJsonlLines(
  filePath: string,
  count: number,
  timestampMs: number,
  prefix = "turn",
  mtimeMs?: number,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    lines.push(
      JSON.stringify({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `${prefix} message #${i}`,
        timestamp: new Date(timestampMs - (count - i) * 1000).toISOString(),
      }),
    );
  }
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf-8");
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(filePath, dt, dt);
  }
}

function createDreamHarness(decisionOpts?: DecisionCallOptions, isThrowaway = (_cwd: string) => false) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const emitter = new EventEmitter();
  const events = {
    on: (ch: string, fn: (...args: any[]) => void) => {
      emitter.on(ch, fn);
      return () => emitter.off(ch, fn);
    },
    emit: (ch: string, data: unknown) => emitter.emit(ch, data),
  };
  let tool: any = null;
  let spawnCount = 0;
  let spawnOptions: any;
  const pi = {
    events,
    on: (event: string, fn: (...args: any[]) => any) => {
      handlers.set(event, fn);
    },
    registerTool: (t: any) => {
      if (t.name === "memory_dream") tool = t;
    },
  } as unknown as ExtensionAPI;

  registerDreaming(
    pi,
    (_agent, _task, _cwd, _agents, options) => {
      spawnCount += 1;
      spawnOptions = options;
      return { id: `dream-${spawnCount}` };
    },
    { decisionOpts, isThrowaway },
  );

  return {
    tool,
    events,
    handlers,
    spawns: () => spawnCount,
    spawnOptions: () => spawnOptions,
  };
}

describe("extractDreamSessionDeltaExcerpt watermark truncation (#1899)", () => {
  it("sets hasUnexaminedWork false when only pre-watermark lines exceed MAX_DREAM_TAIL_LINES", () => {
    const cwd = createTempRepo("dream-long-prewm-");
    const sessionsDir = path.join(cwd, "sessions");
    const sessionFile = path.join(sessionsDir, "idle-long.jsonl");
    const wmMs = Date.now() - 10_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, MAX_DREAM_TAIL_LINES + 80, wmMs - 60_000, "historical");

    const delta = extractDreamSessionDeltaExcerpt(cwd, { sessionFile });
    assert.equal(delta.hasUnexaminedWork, false);
    assert.equal(delta.hasDelta, false);
  });

  it("sets hasUnexaminedWork false when pre-watermark lines exceed 64KB byte window", () => {
    const cwd = createTempRepo("dream-long-prewm-bytes-");
    const sessionFile = path.join(cwd, "sessions", "idle-huge.jsonl");
    const wmMs = Date.now() - 10_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    const filler = "x".repeat(1500);
    writeJsonlLines(sessionFile, 80, wmMs - 60_000, filler);

    const delta = extractDreamSessionDeltaExcerpt(cwd, { sessionFile });
    assert.equal(delta.hasUnexaminedWork, false);
    assert.equal(delta.hasDelta, false);
  });

  it("sets hasUnexaminedWork true when post-watermark lines exceed MAX_DREAM_TAIL_LINES", () => {
    const cwd = createTempRepo("dream-long-postwm-");
    const sessionFile = path.join(cwd, "sessions", "active-long.jsonl");
    const wmMs = Date.now() - 600_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, MAX_DREAM_TAIL_LINES + 25, Date.now(), "new-work");

    const delta = extractDreamSessionDeltaExcerpt(cwd, { sessionFile });
    assert.equal(delta.hasUnexaminedWork, true);
    assert.equal(delta.hasDelta, true);
  });

  it("sets hasUnexaminedWork true when final post-watermark JSONL record exceeds 64KB (with or without trailing newline)", () => {
    for (const trailingNewline of [true, false]) {
      const cwd = createTempRepo(`dream-oversized-record-${trailingNewline ? "nl" : "nonl"}-`);
      const sessionFile = path.join(cwd, "sessions", "oversized.jsonl");
      const wmMs = Date.now() - 60_000;
      advanceDreamWatermark(cwd, new Date(wmMs));
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      const oldLine = JSON.stringify({
        role: "user",
        content: "old turn",
        timestamp: new Date(wmMs - 30_000).toISOString(),
      });
      const hugeNewLine = JSON.stringify({
        role: "assistant",
        content: `oversized-analysis: ${"z".repeat(70 * 1024)}`,
        timestamp: new Date(Date.now()).toISOString(),
      });
      fs.writeFileSync(
        sessionFile,
        `${oldLine}\n${hugeNewLine}${trailingNewline ? "\n" : ""}`,
        "utf-8",
      );

      const delta = extractDreamSessionDeltaExcerpt(cwd, { sessionFile });
      assert.equal(delta.hasUnexaminedWork, true);
      assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), true);
    }
  });

  it("stays idle when an oversized (>64KB) record belongs to an unmodified pre-watermark session", () => {
    const cwd = createTempRepo("dream-oversized-prewm-");
    const sessionFile = path.join(cwd, "sessions", "oversized-old.jsonl");
    const wmMs = Date.now();
    advanceDreamWatermark(cwd, new Date(wmMs));
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const hugeOldLine = JSON.stringify({
      role: "assistant",
      content: `historical: ${"y".repeat(70 * 1024)}`,
      timestamp: new Date(wmMs - 60_000).toISOString(),
    });
    fs.writeFileSync(sessionFile, `${hugeOldLine}\n`, "utf-8");
    const oldDt = new Date(wmMs - 60_000);
    fs.utimesSync(sessionFile, oldDt, oldDt);

    const delta = extractDreamSessionDeltaExcerpt(cwd, { sessionFile });
    assert.equal(delta.hasUnexaminedWork, false);
    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), false);
  });
});

describe("hasDreamActivitySinceWatermark (#1899)", () => {
  it("returns false when session mtime is older than watermark with no pending queues", () => {
    const cwd = createTempRepo("dream-mtime-idle-");
    const sessionFile = path.join(cwd, "sessions", "idle.jsonl");
    const wmMs = Date.now();
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, 5, wmMs - 120_000, "old", wmMs - 120_000);

    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), false);
  });

  it("returns false when touched session file contains only pre-watermark lines", () => {
    const cwd = createTempRepo("dream-touched-idle-");
    const sessionFile = path.join(cwd, "sessions", "touched-idle.jsonl");
    const wmMs = Date.now() - 60_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    // File mtime is now (> wmMs), but every JSONL line is older than wmMs
    writeJsonlLines(sessionFile, MAX_DREAM_TAIL_LINES + 40, wmMs - 5_000, "pre-wm");

    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), false);
  });

  it("returns true when session contains post-watermark dialogue lines", () => {
    const cwd = createTempRepo("dream-postwm-active-");
    const sessionFile = path.join(cwd, "sessions", "active.jsonl");
    const wmMs = Date.now() - 60_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, 3, Date.now(), "new-decision");

    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), true);
  });

  it("returns true when preference-candidates.jsonl has pending entries", () => {
    const cwd = createTempRepo("dream-pref-queue-");
    const sessionFile = path.join(cwd, "sessions", "idle.jsonl");
    const wmMs = Date.now();
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, 3, wmMs - 60_000, "old", wmMs - 60_000);

    const prefQueue = path.join(cwd, ".pi", "memory", "preference-candidates.jsonl");
    fs.writeFileSync(prefQueue, `${JSON.stringify({ text: "Always run unit tests" })}\n`, "utf-8");

    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), true);
  });

  it("returns true when a sibling session file is newer than watermark", () => {
    const cwd = createTempRepo("dream-sibling-active-");
    const sessionsDir = path.join(cwd, "sessions");
    const sessionFile = path.join(sessionsDir, "idle.jsonl");
    const siblingFile = path.join(sessionsDir, "sibling.jsonl");
    const wmMs = Date.now() - 60_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, 3, wmMs - 30_000, "old", wmMs - 30_000);
    writeJsonlLines(siblingFile, 2, Date.now(), "sibling-work");

    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), true);
  });

  it("detects post-watermark turns in a restored session file with preserved older mtime", () => {
    const cwd = createTempRepo("dream-restored-mtime-");
    const sessionFile = path.join(cwd, "sessions", "restored.jsonl");
    const wmMs = Date.now() - 60_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    // File mtime is preserved older than watermark, but JSONL timestamps are newer than watermark
    writeJsonlLines(sessionFile, 2, Date.now(), "restored-turn", wmMs - 120_000);

    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), true);
  });

  it("detects post-watermark turns in a restored sibling session with preserved older mtime", () => {
    const cwd = createTempRepo("dream-restored-sibling-");
    const sessionsDir = path.join(cwd, "sessions");
    const sessionFile = path.join(sessionsDir, "idle.jsonl");
    const restoredSibling = path.join(sessionsDir, "restored-sibling.jsonl");
    const wmMs = Date.now() - 60_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, 2, wmMs - 90_000, "old", wmMs - 90_000);
    writeJsonlLines(restoredSibling, 2, Date.now(), "restored-sibling-turn", wmMs - 120_000);

    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), true);
  });

  it("checks project sessions dir when watermark exists and sessionFile is undefined", async () => {
    const cwd = createTempRepo("dream-no-sessionfile-");
    const agentDir = createTempRepo("dream-agent-dir-");
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const wmMs = Date.now() - 60_000;
      advanceDreamWatermark(cwd, new Date(wmMs));

      const projectSessionsDir = getProjectSessionsDir(cwd, agentDir);
      const oldSess = path.join(projectSessionsDir, "2026-01-01T00-00-00-000Z_old.jsonl");
      writeJsonlLines(oldSess, 2, wmMs - 30_000, "old-work", wmMs - 30_000);
      assert.equal(hasDreamActivitySinceWatermark(cwd, undefined), false);

      const newSess = path.join(projectSessionsDir, "2026-01-02T00-00-00-000Z_new.jsonl");
      writeJsonlLines(newSess, 2, Date.now(), "new-project-session-work");
      assert.equal(hasDreamActivitySinceWatermark(cwd, undefined), true);

      const mock = makeDecisionMock(0.05);
      const evalRes = await evaluateWorthDreaming(cwd, {
        decisionCtx: mock.decisionCtx(cwd),
        decisionOpts: mock.decisionOpts(true),
      });
      assert.equal(evalRes.worthDreaming, true);
      assert.equal(evalRes.fallbackReason, "unexamined_session_work");
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
  });
});

describe("evaluateWorthDreaming $0 idle skip (#1899)", () => {
  it("skips a long idle session at $0 without invoking classifyDecision", async () => {
    const cwd = createTempRepo("dream-eval-long-idle-");
    const sessionFile = path.join(cwd, "sessions", "long-idle.jsonl");
    const wmMs = Date.now() - 10_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, MAX_DREAM_TAIL_LINES + 60, wmMs - 60_000, "old");

    const mock = makeDecisionMock(0.95);
    const res = await evaluateWorthDreaming(cwd, {
      sessionFile,
      decisionCtx: mock.decisionCtx(cwd),
      decisionOpts: mock.decisionOpts(true),
    });

    assert.equal(res.worthDreaming, false);
    assert.equal(res.decisionUsed, false);
    assert.equal(res.reason, "no_activity_since_watermark");
    assert.equal(mock.calls, 0);
  });

  it("skips a short idle session at $0 without invoking classifyDecision", async () => {
    const cwd = createTempRepo("dream-eval-short-idle-");
    const sessionFile = path.join(cwd, "sessions", "short-idle.jsonl");
    const wmMs = Date.now();
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, 4, wmMs - 60_000, "old", wmMs - 60_000);

    const mock = makeDecisionMock(0.95);
    const res = await evaluateWorthDreaming(cwd, {
      sessionFile,
      decisionCtx: mock.decisionCtx(cwd),
      decisionOpts: mock.decisionOpts(true),
    });

    assert.equal(res.worthDreaming, false);
    assert.equal(res.decisionUsed, false);
    assert.equal(res.reason, "no_activity_since_watermark");
    assert.equal(mock.calls, 0);
  });

  it("invokes classifyDecision when post-watermark dialogue activity exists", async () => {
    const cwd = createTempRepo("dream-eval-active-");
    const sessionFile = path.join(cwd, "sessions", "active.jsonl");
    const wmMs = Date.now() - 60_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, 3, Date.now(), "fixed retry race condition");

    const mock = makeDecisionMock(0.92);
    const res = await evaluateWorthDreaming(cwd, {
      sessionFile,
      decisionCtx: mock.decisionCtx(cwd),
      decisionOpts: mock.decisionOpts(true),
    });

    assert.equal(res.worthDreaming, true);
    assert.equal(res.decisionUsed, true);
    assert.equal(mock.calls, 1);
  });

  it("proceeds with unexamined_session_work when post-watermark lines exceed MAX_DREAM_TAIL_LINES", async () => {
    const cwd = createTempRepo("dream-eval-postwm-trunc-");
    const sessionFile = path.join(cwd, "sessions", "active-many.jsonl");
    const wmMs = Date.now() - 600_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    writeJsonlLines(sessionFile, MAX_DREAM_TAIL_LINES + 30, Date.now(), "post-wm");

    const mock = makeDecisionMock(0.05);
    const res = await evaluateWorthDreaming(cwd, {
      sessionFile,
      decisionCtx: mock.decisionCtx(cwd),
      decisionOpts: mock.decisionOpts(true),
    });

    assert.equal(res.worthDreaming, true);
    assert.equal(res.fallbackReason, "unexamined_session_work");
    assert.equal(mock.calls, 0);
  });
});

describe("registerDreaming $0 idle skip (#1899)", () => {
  it("skips spawning worker on idle session when decision_model_enabled is false", async () => {
    await withoutHeadlessEnv(async () => {
      const cwd = createTempRepo("dream-run-dm-off-idle-");
      const sessionFile = path.join(cwd, "sessions", "idle.jsonl");
      const wmMs = Date.now();
      advanceDreamWatermark(cwd, new Date(wmMs));
      writeJsonlLines(sessionFile, 10, wmMs - 60_000, "old", wmMs - 60_000);

      const mock = makeDecisionMock(0.95);
      const harness = createDreamHarness(mock.decisionOpts(false));
      const res = await harness.tool.execute("c1", { action: "run" }, undefined, undefined, {
        cwd,
        sessionManager: { getSessionFile: () => sessionFile },
      });

      assert.equal(harness.spawns(), 0);
      assert.equal(mock.calls, 0);
      assert.equal(res.details.ok, true);
      assert.equal(res.details.skipped, true);
      assert.equal(res.details.reason, "no_activity_since_watermark");
    });
  });

  it("skips spawning worker on long idle session when decision_model_enabled is true", async () => {
    await withoutHeadlessEnv(async () => {
      const cwd = createTempRepo("dream-run-dm-on-long-idle-");
      const sessionFile = path.join(cwd, "sessions", "long-idle.jsonl");
      const wmMs = Date.now() - 10_000;
      advanceDreamWatermark(cwd, new Date(wmMs));
      writeJsonlLines(sessionFile, MAX_DREAM_TAIL_LINES + 50, wmMs - 60_000, "old");

      const mock = makeDecisionMock(0.95);
      const harness = createDreamHarness(mock.decisionOpts(true));
      const res = await harness.tool.execute("c1", { action: "run" }, undefined, undefined, {
        cwd,
        modelRegistry: mock.registry,
        sessionManager: { getSessionFile: () => sessionFile },
      });

      assert.equal(harness.spawns(), 0);
      assert.equal(mock.calls, 0);
      assert.equal(res.details.skipped, true);
      assert.equal(res.details.reason, "no_activity_since_watermark");
    });
  });

  it("runs a shutdown dream only in folders that stay, with the models of the ending session", async () => {
    assert.equal(isThrowawayFolder("/tmp/e2e/repo"), true);
    assert.equal(isThrowawayFolder("/home/dev/project/.pi/tmp/clone"), true);
    assert.equal(isThrowawayFolder("/home/dev/project"), false);

    const model = { provider: "p", id: "m" };
    const modelRegistry = {};
    await withoutHeadlessEnv(async () => {
      for (const throwaway of [true, false]) {
        const cwd = createTempRepo("dream-throwaway-");
        const sessionFile = path.join(cwd, "sessions", "active.jsonl");
        advanceDreamWatermark(cwd, new Date(Date.now() - 60_000));
        writeJsonlLines(sessionFile, 3, Date.now(), "new work");
        const harness = createDreamHarness(makeDecisionMock(0.95).decisionOpts(false), () => throwaway);
        harness.handlers.get("session_start")!(
          { reason: "startup" },
          { cwd, mode: "interactive", model, modelRegistry, sessionManager: { getSessionFile: () => sessionFile } },
        );
        harness.handlers.get("session_shutdown")!({ reason: "quit" });
        assert.equal(harness.spawns(), throwaway ? 0 : 1);
        if (!throwaway) {
          assert.equal(harness.spawnOptions().parentModel, model);
          assert.equal(harness.spawnOptions().modelRegistry, modelRegistry);
        }
      }
    });
  });

  it("starts no shutdown dream for an unsaved session in a folder without sessions", async () => {
    await withoutHeadlessEnv(async () => {
      const harness = createDreamHarness(makeDecisionMock(0.95).decisionOpts(false));
      const ctx = { cwd: createTempRepo("dream-unsaved-"), mode: "interactive", sessionManager: { getSessionFile: () => undefined } };
      harness.handlers.get("session_start")!({ reason: "startup" }, ctx);
      harness.handlers.get("session_shutdown")!({ reason: "quit" });
      assert.equal(harness.spawns(), 0);
      await harness.tool.execute("c1", { action: "run" }, undefined, undefined, ctx);
      assert.equal(harness.spawns(), 1, "asked for, it still runs");
    });
  });

  it("starts a shutdown dream for an unsaved session when a preference is queued", async () => {
    await withoutHeadlessEnv(async () => {
      const cwd = createTempRepo("dream-unsaved-queued-");
      fs.mkdirSync(path.join(cwd, ".pi", "memory"), { recursive: true });
      fs.writeFileSync(path.join(cwd, ".pi", "memory", "preference-candidates.jsonl"), `${JSON.stringify({ text: "Use tabs" })}\n`);
      const harness = createDreamHarness(makeDecisionMock(0.95).decisionOpts(false));
      const ctx = { cwd, mode: "interactive", sessionManager: { getSessionFile: () => undefined } };
      harness.handlers.get("session_start")!({ reason: "startup" }, ctx);
      harness.handlers.get("session_shutdown")!({ reason: "quit" });
      assert.equal(harness.spawns(), 1);
    });
  });

  it("skips shutdown dream on idle session when decision_model_enabled is false", async () => {
    await withoutHeadlessEnv(async () => {
      const cwd = createTempRepo("dream-shutdown-idle-");
      const sessionFile = path.join(cwd, "sessions", "idle.jsonl");
      const wmMs = Date.now();
      advanceDreamWatermark(cwd, new Date(wmMs));
      writeJsonlLines(sessionFile, 6, wmMs - 60_000, "old", wmMs - 60_000);

      const mock = makeDecisionMock(0.95);
      const harness = createDreamHarness(mock.decisionOpts(false));
      const sessionStart = harness.handlers.get("session_start");
      const sessionShutdown = harness.handlers.get("session_shutdown");
      assert.ok(sessionStart);
      assert.ok(sessionShutdown);

      sessionStart(
        { reason: "startup" },
        { cwd, mode: "interactive", sessionManager: { getSessionFile: () => sessionFile } },
      );
      sessionShutdown({ reason: "quit" });

      assert.equal(harness.spawns(), 0);
      assert.equal(mock.calls, 0);
    });
  });

  it("spawns dream worker when post-watermark activity exists with decision_model_enabled false", async () => {
    await withoutHeadlessEnv(async () => {
      const cwd = createTempRepo("dream-run-active-dm-off-");
      const sessionFile = path.join(cwd, "sessions", "active.jsonl");
      const wmMs = Date.now() - 60_000;
      advanceDreamWatermark(cwd, new Date(wmMs));
      writeJsonlLines(sessionFile, 3, Date.now(), "implemented idle skip");

      const mock = makeDecisionMock(0.95);
      const harness = createDreamHarness(mock.decisionOpts(false));
      const res = await harness.tool.execute("c1", { action: "run" }, undefined, undefined, {
        cwd,
        sessionManager: { getSessionFile: () => sessionFile },
      });

      assert.equal(harness.spawns(), 1);
      assert.equal(res.details.ok, true);
      assert.equal(res.details.id, "dream-1");
    });
  });

  it("spawns dream worker on idle session when force is true", async () => {
    await withoutHeadlessEnv(async () => {
      const cwd = createTempRepo("dream-run-force-");
      const sessionFile = path.join(cwd, "sessions", "idle.jsonl");
      const wmMs = Date.now();
      advanceDreamWatermark(cwd, new Date(wmMs));
      writeJsonlLines(sessionFile, 4, wmMs - 60_000, "old", wmMs - 60_000);

      const mock = makeDecisionMock(0.05);
      const harness = createDreamHarness(mock.decisionOpts(true));
      const res = await harness.tool.execute("c1", { action: "run", force: true }, undefined, undefined, {
        cwd,
        modelRegistry: mock.registry,
        sessionManager: { getSessionFile: () => sessionFile },
      });

      assert.equal(harness.spawns(), 1);
      assert.equal(mock.calls, 0);
      assert.equal(res.details.ok, true);
      assert.equal(res.details.id, "dream-1");
    });
  });

  it("pidash:memory-dream-request emits skip reason on idle session and spawns when force is true", async () => {
    await withoutHeadlessEnv(async () => {
      const cwd = createTempRepo("dream-pidash-force-");
      const sessionFile = path.join(cwd, "sessions", "idle.jsonl");
      const wmMs = Date.now();
      advanceDreamWatermark(cwd, new Date(wmMs));
      writeJsonlLines(sessionFile, 4, wmMs - 60_000, "old", wmMs - 60_000);

      const mock = makeDecisionMock(0.05);
      const harness = createDreamHarness(mock.decisionOpts(true));
      const results: any[] = [];
      harness.events.on("pidash:memory-dream-result", (data) => results.push(data));

      const sessionStart = harness.handlers.get("session_start");
      assert.ok(sessionStart);
      sessionStart(
        { reason: "startup" },
        { cwd, mode: "interactive", modelRegistry: mock.registry, sessionManager: { getSessionFile: () => sessionFile } },
      );

      // Without force: idle skip emits ok:true, skipped:true, reason:"no_activity_since_watermark"
      harness.events.emit("pidash:memory-dream-request", { cwd, requestId: "req-idle" });
      assert.equal(harness.spawns(), 0);
      assert.equal(mock.calls, 0);
      assert.equal(results.length, 1);
      assert.equal(results[0].requestId, "req-idle");
      assert.equal(results[0].ok, true);
      assert.equal(results[0].skipped, true);
      assert.equal(results[0].reason, "no_activity_since_watermark");

      // With force:true: bypasses idle skip and decision model and spawns dream worker
      harness.events.emit("pidash:memory-dream-request", { cwd, requestId: "req-force", force: true });
      assert.equal(harness.spawns(), 1);
      assert.equal(mock.calls, 0);
      assert.equal(results.length, 2);
      assert.equal(results[1].requestId, "req-force");
      assert.equal(results[1].ok, true);
      assert.equal(results[1].skipped, undefined);
      assert.equal(results[1].id, "dream-1");
    });
  });
});
