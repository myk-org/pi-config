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
  extractDreamSessionDeltaExcerpt,
  hasDreamActivitySinceWatermark,
  registerDreaming,
} from "../../../extensions/orchestrator/dreaming.js";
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
});

describe("hasDreamActivitySinceWatermark (#1899)", () => {

  it("detects post-watermark turns in a restored session file with preserved older mtime", () => {
    const cwd = createTempRepo("dream-restored-mtime-");
    const sessionFile = path.join(cwd, "sessions", "restored.jsonl");
    const wmMs = Date.now() - 60_000;
    advanceDreamWatermark(cwd, new Date(wmMs));
    // File mtime is preserved older than watermark, but JSONL timestamps are newer than watermark
    writeJsonlLines(sessionFile, 2, Date.now(), "restored-turn", wmMs - 120_000);

    assert.equal(hasDreamActivitySinceWatermark(cwd, sessionFile), true);
  });
});

describe("registerDreaming $0 idle skip (#1899)", () => {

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
});
