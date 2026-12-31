/**
 * Unified session-restore lifecycle tests (#753 / #901 / #1360).
 *
 * Exercises registerSessionRestore end-to-end through a fake pi object:
 * - Single ordered session_start handler (default model restore -> thinking-level restore)
 * - Reason gates (startup, resume, new with/without model, fork, reload)
 * - CLI override forwarding (--model / --provider / --models / --thinking)
 * - Explicit in-module restore state (our own setModel vs user switches)
 * - Pending retry cancellation on session_shutdown and superseded session_start
 *
 * Run: npx tsx --test tests/node/providers/session-restore.test.ts
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { registerSessionRestore } from "../../../extensions/providers/session-restore.js";
import { writeLastThinkingLevel } from "../../../extensions/providers/last-thinking-level.js";
import { createLogger } from "../../../extensions/shared/logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { fakeModel } from "../helpers/fake-model.js";

const log = createLogger("session-restore-test");

type Handler = (event: any, ctx: any) => any;

const DEFAULT_PROVIDER = "foo";
const DEFAULT_MODEL = "foo-model";

function harness(opts: {
  argv?: string[];
  thinkingStatePath?: string;
  initialLevel?: string;
  onSetModel?: (model: any, ctx: any) => Promise<boolean> | boolean;
  settings?: Record<string, string>;
  primaryModel?: () => { provider: string; id: string; thinking: string } | undefined;
} = {}) {
  const handlerCounts = new Map<string, number>();
  const handlers = new Map<string, Handler[]>();
  const setModelCalls: Array<{ id: string; provider: string }> = [];
  const events: string[] = [];
  let level = opts.initialLevel ?? "off";
  let activeCtx: any;

  const emit = (name: string, event: any, ctx = activeCtx) => {
    for (const h of handlers.get(name) ?? []) h(event, ctx);
  };

  const pi = {
    on: (name: string, handler: Handler) => {
      handlerCounts.set(name, (handlerCounts.get(name) ?? 0) + 1);
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    getThinkingLevel: () => level,
    setThinkingLevel: (next: string) => {
      const previousLevel = level;
      level = next;
      events.push(`setThinkingLevel:${next}`);
      emit("thinking_level_select", { level: next, previousLevel }, activeCtx);
    },
    setModel: async (model: any) => {
      setModelCalls.push({ id: model.id, provider: String(model.provider) });
      events.push(`setModel:${model.provider}/${model.id}`);
      if (opts.onSetModel) {
        return await opts.onSetModel(model, activeCtx);
      }
      if (activeCtx) activeCtx.model = model;
      emit("model_select", { model, source: "set" }, activeCtx);
      return true;
    },
  } as any;

  const handle = registerSessionRestore(pi, {
    argv: opts.argv ?? ["node", "pi"],
    thinkingStatePath: opts.thinkingStatePath,
    primaryModel: opts.primaryModel,
    readSetting: (_cwd, key) => opts.settings?.[key] ?? "",
  });
  log.debug("session-restore harness registered", {
    handlerCounts: Object.fromEntries(handlerCounts),
    argv: opts.argv,
  });

  return {
    pi,
    handle,
    emit,
    handlerCounts,
    setModelCalls,
    events,
    level: () => level,
    setCtx: (ctx: any) => { activeCtx = ctx; },
  };
}

/** Registry whose find resolves the saved default as a reasoning model. */
const registry = {
  find: (provider: string, id: string) => fakeModel({ id, provider, reasoning: true }),
};

describe("session-restore lifecycle (#901 / #1360)", () => {
  let dir: string;
  let statePath: string;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

  beforeEach(() => {
    dir = makeTempDir("pi-session-restore-");
    process.env.PI_CODING_AGENT_DIR = dir;
    statePath = join(dir, "state", "last-thinking-level.json");
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        defaultProvider: DEFAULT_PROVIDER,
        defaultModel: DEFAULT_MODEL,
      }),
    );
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts new sessions with the model and thinking level of our own settings", async () => {
    const settings = { default_provider: "ours", default_model: "best", default_thinking: "high" };
    const started = async (over: { argv?: string[]; entries?: object[]; settings?: Record<string, string> }) => {
      const h = harness({ settings, thinkingStatePath: statePath, ...over });
      const entries = over.entries ?? [];
      const ctx = {
        cwd: dir, modelRegistry: registry, model: fakeModel({ id: "pi-default", provider: "pi", reasoning: true }),
        sessionManager: { getEntries: () => entries, getBranch: () => entries },
      };
      h.setCtx(ctx);
      h.emit("session_start", { reason: "startup" }, ctx);
      await h.handle.waitForPendingRestore();
      return [`${ctx.model.provider}/${ctx.model.id}`, h.level()];
    };
    assert.deepEqual(await started({}), ["ours/best", "high"]);
    assert.deepEqual(await started({ settings: { default_model: "best" } }), ["foo/foo-model", "off"], "the provider is missing");
    assert.deepEqual(await started({ argv: ["node", "pi", "--model", "x", "--thinking", "low"] }), ["pi/pi-default", "off"]);
    const welcomed = [{ type: "model_change", provider: "pi", modelId: "pi-default" }, { type: "custom_message", customType: "coms-welcome" }];
    assert.deepEqual(await started({ entries: welcomed }), ["ours/best", "high"], "a notice of an extension is not a conversation");
    const continued = [{ type: "model_change", provider: "pi", modelId: "pi-default" }, { type: "message" }];
    assert.deepEqual(await started({ entries: continued }), ["pi/pi-default", "off"], "a continued session keeps its model");
    const answered = [{ type: "message", message: { role: "assistant", provider: "used", model: "before" } }];
    assert.deepEqual(await started({ entries: answered }), ["used/before", "off"], "also when only its answers name the model");
  });

  it("/new keeps the model and thinking level in use", async () => {
    const settings = { default_provider: "ours", default_model: "best", default_thinking: "high" };
    const afterNew = async (over: Parameters<typeof harness>[0] = {}) => {
      // `/new` ends the old extension instance and starts another one with Pi's own default model.
      const old = harness({ settings, initialLevel: "low", thinkingStatePath: statePath, ...over });
      old.emit("session_shutdown", { reason: "new" }, { model: fakeModel({ id: "chosen", provider: "used", reasoning: true }) });
      const h = harness({ settings, thinkingStatePath: statePath, ...over });
      const ctx = { cwd: dir, modelRegistry: registry, model: fakeModel({ id: "pi-default", provider: "pi", reasoning: true }) };
      h.setCtx(ctx);
      h.emit("session_start", { reason: "new" }, ctx);
      await h.handle.waitForPendingRestore();
      return [`${ctx.model.provider}/${ctx.model.id}`, h.level()];
    };
    assert.deepEqual(await afterNew(), ["used/chosen", "low"]);
    assert.deepEqual(await afterNew({ argv: ["node", "pi", "--model", "x", "--thinking", "high"] }), ["used/chosen", "low"], "the flags were for the start");
    const primaryModel = () => ({ provider: "ours", id: "best", thinking: "medium" });
    assert.deepEqual(await afterNew({ primaryModel }), ["ours/best", "medium"], "a backup model does not become permanent");
  });

  it("a model picked while /new is still looking for the kept one wins", async () => {
    harness().emit("session_shutdown", { reason: "new" }, { model: fakeModel({ id: "chosen", provider: "used" }) });
    const h = harness({ thinkingStatePath: statePath });
    const picked = fakeModel({ id: "picked", provider: "user" });
    const ctx: any = { cwd: dir, model: undefined };
    let lookups = 0;
    ctx.modelRegistry = {
      find: (provider: string, id: string) => {
        lookups += 1;
        if (lookups > 1) return fakeModel({ id, provider });
        ctx.model = picked; // the provider has no models yet, and the user picks one meanwhile
        h.emit("model_select", { model: picked, source: "set" }, ctx);
        return undefined;
      },
    };
    h.setCtx(ctx);
    h.emit("session_start", { reason: "new" }, ctx);
    await h.handle.waitForPendingRestore();
    assert.deepEqual([ctx.model.id, h.setModelCalls], ["picked", []]);
  });

  it("aborts a stale restore when a newer session_start arrives", async () => {
    writeLastThinkingLevel("high", statePath);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let callNum = 0;

    const h = harness({
      thinkingStatePath: statePath,
      onSetModel: async (model, ctx) => {
        callNum += 1;
        if (callNum === 1) {
          await firstGate;
          return true;
        }
        ctx.model = model;
        h.emit("model_select", { model, source: "set" }, ctx);
        return true;
      },
    });

    const firstCtx = {
      model: fakeModel({ id: "bar-model", provider: "bar", reasoning: true }),
      modelRegistry: registry,
    };
    h.setCtx(firstCtx);
    h.emit("session_start", { reason: "startup" }, firstCtx);
    const firstDone = h.handle.waitForPendingRestore();

    // Second session_start with reason="reload" supersedes the first before it resolves.
    const secondCtx = {
      model: fakeModel({ id: "bar-model", provider: "bar", reasoning: true }),
      modelRegistry: registry,
    };
    h.setCtx(secondCtx);
    h.emit("session_start", { reason: "reload" }, secondCtx);
    const secondDone = h.handle.waitForPendingRestore();

    releaseFirst();
    assert.equal(await firstDone, false);
    assert.equal(await secondDone, false);
    assert.equal(h.level(), "off");
  });
});
