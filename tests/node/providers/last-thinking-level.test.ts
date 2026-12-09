import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  readLastThinkingLevel,
  readThinkingLevelState,
  shouldRestoreLastThinkingLevel,
  writeLastThinkingLevel,
} from "../../../extensions/providers/last-thinking-level.js";
import { registerSessionRestore } from "../../../extensions/providers/session-restore.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { fakeModel } from "../helpers/fake-model.js";

type Handler = (event: any, ctx: any) => any;

function harness(
  statePath: string,
  opts: {
    initial?: string;
    setModel?: (model: any, emitSelect: (model: any, source?: string) => void) => Promise<boolean>;
    argv?: string[];
  } = {},
) {
  const handlers = new Map<string, Handler>();
  let level = opts.initial ?? "off";
  let ctx: any = reasoningCtx();
  const emitModelSelect = (model: any, source = "set") => {
    handlers.get("model_select")?.({ model, source }, ctx);
  };
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    getThinkingLevel: () => level,
    setThinkingLevel: (next: string) => {
      const previousLevel = level;
      level = next;
      handlers.get("thinking_level_select")?.({ level: next, previousLevel }, ctx);
    },
    setModel: async (model: any) => {
      if (opts.setModel) return opts.setModel(model, emitModelSelect);
      ctx.model = model;
      emitModelSelect(model, "set");
      return true;
    },
  } as any;
  const api = registerSessionRestore(pi, { thinkingStatePath: statePath, argv: opts.argv ?? ["node", "pi"] });
  return { handlers, api, pi, level: () => level, setCtx: (next: any) => { ctx = next; } };
}

const reasoningCtx = (entries: any[] = [], id = "reasoner", modelRegistry?: any) => ({
  model: fakeModel({ id, provider: "native", reasoning: true }),
  sessionManager: { getEntries: () => entries },
  modelRegistry,
});

describe("last-used thinking level", () => {
  let dir: string;
  let statePath: string;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

  beforeEach(() => {
    dir = makeTempDir("pi-thinking-");
    process.env.PI_CODING_AGENT_DIR = dir;
    statePath = join(dir, "state", "last-thinking-level.json");
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("persists private state, migrates legacy fallback, rejects invalid/malformed data", () => {
    assert.equal(writeLastThinkingLevel("turbo", statePath), false);
    assert.equal(writeLastThinkingLevel("high", statePath), true);
    assert.equal(readLastThinkingLevel(statePath), "high");
    assert.equal(statSync(join(dir, "state")).mode & 0o777, 0o700);
    assert.equal(statSync(statePath).mode & 0o777, 0o600);

    writeFileSync(statePath, JSON.stringify({ level: "high" }));
    const h = harness(statePath);
    h.handlers.get("session_start")!({ reason: "new" }, reasoningCtx());
    h.pi.setThinkingLevel("low");
    assert.deepEqual(JSON.parse(JSON.stringify(readThinkingLevelState(statePath))), {
      version: 2,
      fallback: "low",
      models: { '["native","reasoner"]': "low" },
    });

    writeFileSync(statePath, "not json");
    assert.equal(readLastThinkingLevel(statePath), undefined);

    writeFileSync(statePath, JSON.stringify({ version: 2, fallback: "low", models: { safe: "high", bad: "turbo", __proto__: "max" } }));
    assert.deepEqual(JSON.parse(JSON.stringify(readThinkingLevelState(statePath))), {
      version: 2,
      fallback: "low",
      models: { safe: "high" },
    });
  });

  it("gates lifecycle restoration for existing sessions, non-reasoning models, and --thinking CLI", () => {
    for (const reason of ["reload", "resume", "fork"]) {
      assert.equal(shouldRestoreLastThinkingLevel({ reason, ctx: reasoningCtx(), argv: [] }), false);
    }
    assert.equal(shouldRestoreLastThinkingLevel({ reason: "startup", ctx: reasoningCtx([{ type: "message" }]), argv: [] }), false);
    assert.equal(shouldRestoreLastThinkingLevel({ reason: "new", ctx: { model: fakeModel({ reasoning: false }) }, argv: [] }), false);
    assert.equal(shouldRestoreLastThinkingLevel({ reason: "new", ctx: reasoningCtx(), argv: ["pi", "--thinking", "high"] }), false);
  });

  it("restores after startup/new model restoration, SDK initial entries, and discovery summary", async () => {
    writeLastThinkingLevel("high", statePath);
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendModelChange("native", "reasoner");
    sessionManager.appendThinkingLevelChange("off");
    const hSdk = harness(statePath);
    const sdkCtx = { ...reasoningCtx(), sessionManager };
    hSdk.setCtx(sdkCtx);
    hSdk.handlers.get("session_start")!({ reason: "startup" }, sdkCtx);
    assert.equal(await hSdk.api.waitForPendingRestore(), true);
    assert.equal(hSdk.level(), "high");

    const hSummary = harness(statePath);
    const sumCtx = reasoningCtx([{ type: "custom", customType: "provider-discovery-summary" }]);
    hSummary.setCtx(sumCtx);
    hSummary.handlers.get("session_start")!({ reason: "startup" }, sumCtx);
    assert.equal(await hSummary.api.waitForPendingRestore(), true);
    assert.equal(hSummary.level(), "high");

    writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "native", defaultModel: "default" }));
    const defaultModel = fakeModel({ id: "default", provider: "native", reasoning: true });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ctx = reasoningCtx([], "reasoner", { find: () => defaultModel });
    const h = harness(statePath, {
      setModel: async (model, emitSelect) => {
        await gate;
        ctx.model = model;
        emitSelect(model, "set");
        return true;
      },
    });
    h.setCtx(ctx);
    h.handlers.get("session_start")!({ reason: "startup" }, ctx);
    const pending = h.api.waitForPendingRestore();
    assert.equal(h.level(), "off");
    release();
    assert.equal(await pending, true);
    assert.equal(h.level(), "high");
  });

  it("does not overwrite explicit thinking or model switches while default restoration is pending", async () => {
    writeLastThinkingLevel("high", statePath);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "native", defaultModel: "default" }));
    const defaultModel = fakeModel({ id: "default", provider: "native", reasoning: true });

    for (const kind of ["thinking", "model"] as const) {
      writeLastThinkingLevel("high", statePath);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const ctx = reasoningCtx([], "reasoner", { find: () => defaultModel });
      const h = harness(statePath, { setModel: async () => { await gate; return false; } });
      h.setCtx(ctx);
      h.handlers.get("session_start")!({ reason: "startup" }, ctx);
      const pending = h.api.waitForPendingRestore();
      if (kind === "thinking") {
        h.pi.setThinkingLevel("low");
      } else {
        const selected = reasoningCtx([], "chosen");
        ctx.model = selected.model;
        h.setCtx(selected);
        h.handlers.get("model_select")!({ model: selected.model, source: "set" }, selected);
      }
      release();
      assert.equal(await pending, false);
      assert.equal(h.level(), kind === "thinking" ? "low" : "high");
    }
  });

  it("isolates per-model preferences across switches, slash collisions, legacy keys, resume, and clamping", () => {
    const h = harness(statePath);
    const first = { model: { provider: "relay", id: "vendor/model", reasoning: true } };
    const second = { model: { provider: "relay/vendor", id: "model", reasoning: true } };
    h.setCtx(first);
    h.handlers.get("session_start")!({ reason: "new" }, first);
    h.pi.setThinkingLevel("low");
    h.setCtx(second);
    h.handlers.get("model_select")!({ model: second.model, source: "set" }, second);
    h.pi.setThinkingLevel("high");
    h.setCtx(first);
    h.handlers.get("model_select")!({ model: first.model, source: "set" }, first);
    assert.equal(h.level(), "low");

    // Unambiguous legacy key restores; ambiguous colliding legacy key does not
    writeFileSync(statePath, JSON.stringify({ version: 2, models: { "native/reasoner": "high", "relay/vendor/model": "max" } }));
    const hLegacy = harness(statePath);
    const nativeCtx = reasoningCtx();
    hLegacy.handlers.get("session_start")!({ reason: "new" }, nativeCtx);
    hLegacy.handlers.get("model_select")!({ model: nativeCtx.model, source: "set" }, nativeCtx);
    assert.equal(hLegacy.level(), "high");

    const hAmbig = harness(statePath);
    hAmbig.setCtx(first);
    hAmbig.handlers.get("session_start")!({ reason: "new" }, first);
    hAmbig.handlers.get("model_select")!({ model: first.model, source: "set" }, first);
    assert.equal(hAmbig.level(), "off");

    // Clamps restored preference while preserving stored fallback
    writeLastThinkingLevel("max", statePath);
    const hClamp = harness(statePath);
    const limited = reasoningCtx([], "limited");
    limited.model.thinkingLevelMap = { xhigh: null, max: null };
    hClamp.handlers.get("session_start")!({ reason: "resume" }, limited);
    hClamp.handlers.get("model_select")!({ model: limited.model, source: "restore" }, limited);
    assert.equal(hClamp.level(), "off");
    hClamp.handlers.get("model_select")!({ model: limited.model, source: "set" }, limited);
    assert.equal(hClamp.level(), "high");
    assert.equal(readThinkingLevelState(statePath).fallback, "max");
  });

  it("handles legacy lock freshness/staleness and retains concurrent process writes", async () => {
    mkdirSync(join(dir, "state"), { recursive: true });
    const lockPath = `${statePath}.lock`;
    writeFileSync(lockPath, String(process.pid));
    const fresh = new Date(Date.now() - 2_000);
    utimesSync(lockPath, fresh, fresh);
    assert.equal(writeLastThinkingLevel("high", statePath), false);
    assert.equal(existsSync(statePath), false);

    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    assert.equal(writeLastThinkingLevel("high", statePath), true);

    writeFileSync(lockPath, "");
    utimesSync(lockPath, old, old);
    assert.equal(writeLastThinkingLevel("low", statePath), true);

    const script = `import { registerSessionRestore } from ${JSON.stringify(new URL("../../../extensions/providers/session-restore.ts", import.meta.url).href)};
      const model = { provider: 'native', id: process.argv[2], reasoning: true };
      const handlers = new Map();
      const pi = { on: (name, handler) => handlers.set(name, handler), setModel: async () => false, setThinkingLevel: () => {}, getThinkingLevel: () => 'off' };
      registerSessionRestore(pi, { thinkingStatePath: process.argv[1], argv: [] });
      handlers.get('session_start')({ reason: 'new' }, { model });
      handlers.get('thinking_level_select')({ level: 'high' }, { model });`;
    const run = (id: string) => new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script, statePath, id],
        { stdio: "ignore", env: { ...process.env, PI_CODING_AGENT_DIR: dir } },
      );
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${id} exited ${code}`))));
    });
    await Promise.all([run("one"), run("two")]);
    assert.deepEqual({ ...readThinkingLevelState(statePath).models }, { '["native","one"]': "high", '["native","two"]': "high" });
  });
});
