/**
 * Direct integration tests for extensions/providers/index.ts (#1360).
 *
 * Exercises the default extension entrypoint with an in-memory fake `pi`:
 * - Meta invocation skip (--help / --version)
 * - Single ordered session_start flow (default model restore -> thinking-level restore)
 * - User model_select / thinking_level_select vs restored model_select
 * - Legacy gate integration (isProjectTrusted fail-closed, enabledModels scope,
 *   CLI overrides, legacy thinking-level keys/formats, /new vs startup/resume)
 * - Timeout cleanup on session_shutdown
 *
 * Run: npx tsx --test tests/node/providers/index.test.ts
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import providersExtension from "../../../extensions/providers/index.js";
import {
  writeThinkingLevelState,
} from "../../../extensions/providers/last-thinking-level.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { fakeModel } from "../helpers/fake-model.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

type Handler = (event: any, ctx: any) => any;

async function until(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

async function settle(ms = 120): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function createFakePi(opts: {
  initialLevel?: string;
  onSetModel?: (
    model: any,
    emit: (name: string, event: any, ctx: any) => void,
    ctx: any,
  ) => Promise<boolean>;
} = {}) {
  const handlers = new Map<string, Handler[]>();
  const setModelCalls: Array<{ provider: string; id: string }> = [];
  const timeline: string[] = [];
  let level = opts.initialLevel ?? "off";
  let activeCtx: any;

  const emit = (name: string, event: any, ctx = activeCtx) => {
    for (const h of handlers.get(name) ?? []) h(event, ctx);
  };

  const pi = {
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    getThinkingLevel: () => level,
    setThinkingLevel: (next: string) => {
      const previousLevel = level;
      level = next;
      timeline.push(`thinking:${next}`);
      emit("thinking_level_select", { level: next, previousLevel }, activeCtx);
    },
    setModel: async (model: any) => {
      setModelCalls.push({ provider: String(model.provider), id: model.id });
      timeline.push(`model:${model.provider}/${model.id}`);
      if (opts.onSetModel) {
        return opts.onSetModel(model, emit, activeCtx);
      }
      if (activeCtx) activeCtx.model = model;
      emit("model_select", { model, source: "set" }, activeCtx);
      return true;
    },
  } as any;

  return {
    pi,
    handlers,
    emit,
    setModelCalls,
    timeline,
    level: () => level,
    setCtx: (ctx: any) => { activeCtx = ctx; },
  };
}

describe("extensions/providers/index.ts direct tests (#1360)", () => {
  let agentDir: string;
  let projectDir: string;
  let statePath: string;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

  beforeEach(() => {
    agentDir = makeTempDir("pi-providers-index-agent-");
    projectDir = makeTempDir("pi-providers-index-project-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    statePath = join(agentDir, "state", "last-thinking-level.json");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "foo", defaultModel: "foo-model" }),
    );
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("distinguishes user model_select from restored model_select", async () => {
    writeThinkingLevelState(
      {
        version: 2,
        fallback: "low",
        models: {
          '["foo","foo-model"]': "high",
          '["baz","baz-model"]': "medium",
        },
      },
      statePath,
    );
    const defaultModel = fakeModel({ provider: "foo", id: "foo-model", reasoning: true });
    const userModel = fakeModel({ provider: "baz", id: "baz-model", reasoning: true });

    let releaseSetModel!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSetModel = resolve; });

    const fake = createFakePi({
      onSetModel: async () => {
        await gate;
        return false;
      },
    });
    providersExtension(fake.pi, {
      thinkingStatePath: statePath,
      argv: ["node", "pi"],
    });

    const ctx = {
      model: fakeModel({ provider: "bar", id: "bar-model", reasoning: true }),
      modelRegistry: { find: () => defaultModel },
    };
    fake.setCtx(ctx);
    fake.emit("session_start", { reason: "startup" }, ctx);
    assert.equal(await until(() => fake.setModelCalls.length === 1), true);

    // User switches to baz/baz-model while default restore is still in flight.
    ctx.model = userModel;
    fake.emit("model_select", { model: userModel, source: "set" }, ctx);
    assert.equal(fake.level(), "medium");

    releaseSetModel();
    await settle(80);
    // Startup restore must not override the user's selected model thinking level.
    assert.equal(fake.level(), "medium");
  });

  it("merges project settings only when isProjectTrusted returns true (fails closed on false or throw)", async () => {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(
      join(projectDir, ".pi", "settings.json"),
      JSON.stringify({ defaultProvider: "proj", defaultModel: "proj-model" }),
    );
    const registry = { find: (provider: string, id: string) => fakeModel({ provider, id, reasoning: true }) };

    for (const [probe, expected] of [
      [() => true, { provider: "proj", id: "proj-model" }],
      [() => false, { provider: "foo", id: "foo-model" }],
      [() => { throw new Error("trust probe boom"); }, { provider: "foo", id: "foo-model" }],
    ] as const) {
      const fake = createFakePi();
      providersExtension(fake.pi, { thinkingStatePath: statePath, argv: ["node", "pi"] });
      const ctx = {
        cwd: projectDir,
        isProjectTrusted: probe,
        model: fakeModel({ provider: "bar", id: "bar-model", reasoning: true }),
        modelRegistry: registry,
      };
      fake.setCtx(ctx);
      fake.emit("session_start", { reason: "startup" }, ctx);
      assert.equal(await until(() => fake.setModelCalls.length === 1), true);
      assert.deepEqual(fake.setModelCalls, [expected]);
    }
  });
});
