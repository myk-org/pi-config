/**
 * #1540 — Focused single-behavior unit tests for `auto_afk_minutes`, shared session AFK state,
 * `ask_user` Auto-AFK timeout, `ui-bridge` fail-closed timeout, enforcement deferral, and user-return auto-exit.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  activateAfk,
  deactivateAfk,
  getAfkState,
  isAfkActive,
  registerAfkState,
  resetAfkState,
  resetAllAfkStates,
} from "../../../extensions/orchestrator/afk-state.js";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  getSetting,
  parseSettingInput,
  setGlobalSettingsPath,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import { registerSettingsTools } from "../../../extensions/orchestrator/settings-tools.js";
import {
  markHumanRelayedImagePrompt,
  markHumanRelayedPrompt,
  resetSessionBridge,
} from "../../../extensions/shared/session-bridge.js";
import { createBridgedUi } from "../../../extensions/shared/ui-bridge.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ambientSupervised = process.env.PI_COMS_SUPERVISED_PEER;
const ambientAutoAfkEnv = process.env.PI_AUTO_AFK_MINUTES;
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;

interface FakeTimerEntry {
  fn: () => void;
  delay: number;
  cleared: boolean;
  unrefCalled: boolean;
}

function installFakeTimers() {
  const scheduled: FakeTimerEntry[] = [];
  (globalThis as any).setTimeout = (fn: () => void, delay = 0) => {
    const entry: FakeTimerEntry = { fn, delay, cleared: false, unrefCalled: false };
    scheduled.push(entry);
    return {
      entry,
      unref() {
        entry.unrefCalled = true;
        return this;
      },
    };
  };
  (globalThis as any).clearTimeout = (handle: any) => {
    if (handle?.entry) handle.entry.cleared = true;
  };
  return {
    scheduled,
    fireAll: () => {
      for (const item of [...scheduled]) {
        if (!item.cleared) item.fn();
      }
    },
    restore: () => {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    },
  };
}

function createTempProject(settings?: Record<string, unknown>): string {
  const dir = makeTempDir("auto-afk-proj-");
  if (settings) {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "pi-config-settings.json"), JSON.stringify(settings), "utf8");
  }
  return dir;
}

function makeFakePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const eventListeners = new Map<string, Array<(payload: any) => void>>();
  const emitted: Array<{ name: string; payload: any }> = [];
  const tools = new Map<string, any>();

  const pi = {
    on(event: string, fn: (...args: any[]) => any) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(fn);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    getAllTools() {
      return [...tools.values()];
    },
    events: {
      emit(name: string, payload: any) {
        emitted.push({ name, payload });
        for (const fn of eventListeners.get(name) ?? []) fn(payload);
      },
      on(name: string, fn: (payload: any) => void) {
        if (!eventListeners.has(name)) eventListeners.set(name, []);
        eventListeners.get(name)!.push(fn);
        return () => {
          const list = eventListeners.get(name);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
    },
  };

  async function fire(event: string, payload: any, ctx: any) {
    let last: any;
    for (const fn of handlers.get(event) ?? []) {
      const res = await fn(payload, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  }

  return { pi: pi as any, tools, emitted, fire };
}

function makeSessionCtx(opts: { cwd: string; sessionId?: string; hasUI?: boolean } = { cwd: process.cwd() }) {
  const statuses: Array<{ key: string; value: string | undefined }> = [];
  let component: any = null;
  let customResolve: ((val: any) => void) | null = null;
  let customCalled = false;

  const tui = fakeTui({ rows: 24 });
  const ctx: any = {
    cwd: opts.cwd,
    hasUI: opts.hasUI ?? true,
    mode: "tui",
    sessionManager: {
      getSessionId: () => opts.sessionId ?? "sess-1",
    },
    ui: {
      theme: fakeTheme(),
      setStatus: (key: string, value: string | undefined) => {
        statuses.push({ key, value });
      },
      notify: () => {},
      custom: (factory: any) => {
        customCalled = true;
        return new Promise((resolve) => {
          customResolve = resolve;
          component = factory(tui, fakeTheme(), fakeKeybindings(), (value: any) => {
            resolve(value);
          });
        });
      },
    },
  };

  return {
    ctx,
    statuses,
    getComponent: () => component,
    wasCustomCalled: () => customCalled,
    forceResolve: (v: any) => customResolve?.(v),
  };
}

let isolatedGlobalDir: string;

beforeEach(() => {
  delete process.env.PI_COMS_SUPERVISED_PEER;
  delete process.env.PI_AUTO_AFK_MINUTES;
  isolatedGlobalDir = makeTempDir("auto-afk-global-");
  setGlobalSettingsPath(join(isolatedGlobalDir, "pi-config-settings.json"));
  clearSettingsCache();
  resetAllAfkStates();
  resetSessionBridge({ all: true });
});

afterEach(() => {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  resetAllAfkStates();
  resetSessionBridge({ all: true });
  setGlobalSettingsPath(null);
  clearSettingsCache();
  if (ambientSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
  else process.env.PI_COMS_SUPERVISED_PEER = ambientSupervised;
  if (ambientAutoAfkEnv === undefined) delete process.env.PI_AUTO_AFK_MINUTES;
  else process.env.PI_AUTO_AFK_MINUTES = ambientAutoAfkEnv;
});

describe("auto_afk_minutes schema", () => {
  it("declares auto_afk_minutes under Session with default 0", () => {
    const def = SETTINGS_KEYS.auto_afk_minutes;
    assert.ok(def);
    assert.equal(def.type, "int");
    assert.equal(def.default, 0);
    assert.equal(def.min, 0);
    assert.equal(def.max, 1440);
    assert.equal(def.env, "PI_AUTO_AFK_MINUTES");
    assert.equal(def.group, "Session");
  });

  it("validates integer values from 0 through 1440", () => {
    assert.deepEqual(validateSetting("auto_afk_minutes", 0), { ok: true, value: 0 });
    assert.deepEqual(validateSetting("auto_afk_minutes", 5), { ok: true, value: 5 });
    assert.deepEqual(validateSetting("auto_afk_minutes", 1440), { ok: true, value: 1440 });
    assert.deepEqual(parseSettingInput("auto_afk_minutes", "15"), { ok: true, value: 15 });
  });

  it("rejects out-of-range or non-integer values", () => {
    assert.equal(validateSetting("auto_afk_minutes", -1).ok, false);
    assert.equal(validateSetting("auto_afk_minutes", 1441).ok, false);
    assert.equal(validateSetting("auto_afk_minutes", 2.5).ok, false);
    assert.equal(parseSettingInput("auto_afk_minutes", "abc").ok, false);
  });

  it("resolves PI_AUTO_AFK_MINUTES environment variable override", () => {
    const cwd = createTempProject();
    process.env.PI_AUTO_AFK_MINUTES = "7";
    clearSettingsCache();
    assert.equal(getSetting(cwd, "auto_afk_minutes"), 7);
  });
});

describe("ask_user Auto-AFK timeout", () => {
  it("schedules no timer when auto_afk_minutes is 0", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 0 });
    const { pi, tools } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const harness = makeSessionCtx({ cwd });

    const promise = tools.get("ask_user").execute("c1", { question: "Continue?", options: ["Yes", "No"] }, undefined, undefined, harness.ctx);
    assert.equal(timers.scheduled.length, 0);

    harness.getComponent().handleInput("\r");
    const result = await promise;
    assert.equal(result.content[0].text, "Yes");
    timers.restore();
  });

  it("renders auto-AFK footer hint when auto_afk_minutes is positive", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 5 });
    const { pi, tools } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const harness = makeSessionCtx({ cwd });

    const promise = tools.get("ask_user").execute("c1", { question: "Pick one?", options: ["A", "B"] }, undefined, undefined, harness.ctx);
    const rendered = harness.getComponent().render(120).join("\n");
    assert.match(rendered, /auto-AFK in 5m/);

    harness.getComponent().handleInput("\r");
    await promise;
    timers.restore();
  });

  it("discards ask_user without terminate on timeout", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 3 });
    const { pi, tools } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const harness = makeSessionCtx({ cwd });

    const promise = tools.get("ask_user").execute("c1", { question: "Deploy now?", options: ["Yes", "No"] }, undefined, undefined, harness.ctx);
    assert.equal(timers.scheduled.length, 1);
    assert.equal(timers.scheduled[0].delay, 3 * 60_000);
    assert.equal(timers.scheduled[0].unrefCalled, true);

    timers.fireAll();
    const result = await promise;
    assert.equal(result.terminate, undefined);
    assert.notEqual(result.isError, true);
    assert.match(result.content[0].text, /Auto-AFK triggered/);
    assert.match(result.content[0].text, /3 minutes/);
    assert.match(result.content[0].text, /safely discarded/);
    timers.restore();
  });

  it("emits pidash:ui-dismiss when ask_user times out", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 2 });
    const { pi, tools, emitted } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const harness = makeSessionCtx({ cwd });

    const promise = tools.get("ask_user").execute("c1", { question: "Proceed?", options: ["Yes", "No"] }, undefined, undefined, harness.ctx);
    const req = emitted.find((e) => e.name === "pidash:ui-request");
    assert.ok(req);

    timers.fireAll();
    await promise;

    const dismiss = emitted.find((e) => e.name === "pidash:ui-dismiss");
    assert.ok(dismiss);
    assert.equal(dismiss.payload.id, req.payload.id);
    timers.restore();
  });

  it("activates session AFK mode with auto reason on ask_user timeout", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 4 });
    const { pi, tools, emitted } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const harness = makeSessionCtx({ cwd, sessionId: "sess-auto-ask" });

    const promise = tools.get("ask_user").execute("c1", { question: "Continue?" }, undefined, undefined, harness.ctx);
    timers.fireAll();
    await promise;

    const state = getAfkState(harness.ctx);
    assert.equal(state.afkActive, true);
    assert.equal(state.afkReason, "auto");
    assert.equal(state.timeoutMinutes, 4);
    assert.ok(emitted.some((e) => e.name === "pidash:afk-state" && e.payload.afkActive === true && e.payload.afkReason === "auto"));
    timers.restore();
  });

  it("resets Auto-AFK countdown on TUI keypress", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 5 });
    const { pi, tools } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const harness = makeSessionCtx({ cwd });

    const promise = tools.get("ask_user").execute("c1", { question: "Pick?", options: ["First", "Second"] }, undefined, undefined, harness.ctx);
    assert.equal(timers.scheduled.length, 1);
    assert.equal(timers.scheduled[0].cleared, false);

    // Arrow down resets the countdown: clears initial timer and schedules a fresh full-window timer
    harness.getComponent().handleInput("\x1b[B");
    assert.equal(timers.scheduled[0].cleared, true);
    assert.equal(timers.scheduled.length, 2);
    assert.equal(timers.scheduled[1].cleared, false);
    assert.equal(timers.scheduled[1].delay, 5 * 60_000);

    // Selecting an answer cancels the re-armed timer
    harness.getComponent().handleInput("\r");
    const result = await promise;
    assert.equal(timers.scheduled[1].cleared, true);
    assert.equal(result.content[0].text, "Second");
    assert.equal(isAfkActive(harness.ctx), false);
    timers.restore();
  });

  it("keeps Auto-AFK timer running when a malformed PiDash response arrives", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 5 });
    const { pi, tools, emitted } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const harness = makeSessionCtx({ cwd, sessionId: "sess-malformed-resp" });

    const promise = tools.get("ask_user").execute("c1", { question: "Pick?", options: ["Alpha", "Beta"] }, undefined, undefined, harness.ctx);
    const req = emitted.find((e) => e.name === "pidash:ui-request");
    assert.ok(req);

    pi.events.emit("pidash:ui-response", { id: req.payload.id });
    assert.equal(timers.scheduled[0].cleared, false);

    timers.fireAll();
    const result = await promise;
    assert.match(result.content[0].text, /Auto-AFK triggered/);
    assert.equal(isAfkActive(harness.ctx), true);
    timers.restore();
  });

  it("cancels Auto-AFK timer on PiDash browser response", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 5 });
    const { pi, tools, emitted } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const harness = makeSessionCtx({ cwd });

    const promise = tools.get("ask_user").execute("c1", { question: "Pick?", options: ["Alpha", "Beta"] }, undefined, undefined, harness.ctx);
    const req = emitted.find((e) => e.name === "pidash:ui-request");
    assert.ok(req);

    pi.events.emit("pidash:ui-response", { id: req.payload.id, value: "Beta" });
    const result = await promise;

    assert.equal(timers.scheduled[0].cleared, true);
    assert.equal(result.content[0].text, "Beta");
    assert.equal(isAfkActive(harness.ctx), false);
    timers.restore();
  });

  it("returns immediate deferral without opening UI when AFK mode is already active", async () => {
    const cwd = createTempProject();
    let notified = false;
    const { pi, tools, emitted } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => { notified = true; }); });
    const harness = makeSessionCtx({ cwd, sessionId: "sess-already-afk" });

    activateAfk(pi, harness.ctx, "manual");
    const result = await tools.get("ask_user").execute("c2", { question: "Merge PR?", options: ["Yes", "No"] }, undefined, undefined, harness.ctx);

    assert.equal(notified, false);
    assert.equal(harness.wasCustomCalled(), false);
    assert.equal(emitted.some((e) => e.name === "pidash:ui-request"), false);
    assert.equal(result.terminate, undefined);
    assert.match(result.content[0].text, /AFK mode is active/);
  });
});

describe("ui-bridge Auto-AFK fail-closed safety", () => {
  it("denies bridged confirm on Auto-AFK timeout", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 2 });
    const { pi, emitted } = makeFakePi();
    const bridged = createBridgedUi(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-bridge-confirm" });

    const promise = bridged.confirm(harness.ctx, "Run dangerous command?", "rm -rf /tmp/x");
    const req = emitted.find((e) => e.name === "pidash:ui-request");
    assert.ok(req);

    timers.fireAll();
    const approved = await promise;

    assert.equal(approved, false);
    assert.equal(isAfkActive(harness.ctx), true);
    assert.equal(getAfkState(harness.ctx).afkReason, "auto");
    assert.ok(emitted.some((e) => e.name === "pidash:ui-dismiss" && e.payload.id === req.payload.id));
    timers.restore();
  });

  it("cancels bridged select to undefined on Auto-AFK timeout", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 1 });
    const { pi } = makeFakePi();
    const bridged = createBridgedUi(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-bridge-select" });

    const promise = bridged.select(harness.ctx, "Allow dangerous statement?", ["Yes (once)", "No"]);
    timers.fireAll();
    const choice = await promise;

    assert.equal(choice, undefined);
    assert.equal(isAfkActive(harness.ctx), true);
    timers.restore();
  });

  it("cancels bridged input to undefined on Auto-AFK timeout", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 1 });
    const { pi } = makeFakePi();
    const bridged = createBridgedUi(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-bridge-input" });

    const promise = bridged.input(harness.ctx, "Enter value:");
    timers.fireAll();
    const val = await promise;

    assert.equal(val, undefined);
    assert.equal(isAfkActive(harness.ctx), true);
    timers.restore();
  });

  it("resets bridged Auto-AFK countdown on TUI keypress", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 3 });
    const { pi } = makeFakePi();
    const bridged = createBridgedUi(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-bridge-key" });

    const promise = bridged.select(harness.ctx, "Choose option:", ["Allow", "Deny"]);
    assert.equal(timers.scheduled.length, 1);
    assert.equal(timers.scheduled[0].cleared, false);

    harness.getComponent().handleInput("\x1b[B");
    assert.equal(timers.scheduled[0].cleared, true);
    assert.equal(timers.scheduled.length, 2);
    assert.equal(timers.scheduled[1].cleared, false);
    assert.equal(timers.scheduled[1].delay, 3 * 60_000);

    harness.getComponent().handleInput("\r");
    const choice = await promise;
    assert.equal(timers.scheduled[1].cleared, true);
    assert.equal(isAfkActive(harness.ctx), false);
    assert.equal(choice, "Deny");
    timers.restore();
  });

  it("fails closed immediately on bridged confirm when AFK mode is active", async () => {
    const cwd = createTempProject();
    const { pi, emitted } = makeFakePi();
    const bridged = createBridgedUi(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-bridge-afk-confirm" });

    activateAfk(pi, harness.ctx, "auto", 5);
    const approved = await bridged.confirm(harness.ctx, "Run project-local agents?");

    assert.equal(approved, false);
    assert.equal(harness.wasCustomCalled(), false);
    assert.equal(emitted.some((e) => e.name === "pidash:ui-request"), false);
  });

  it("fails closed immediately on bridged select when AFK mode is active", async () => {
    const cwd = createTempProject();
    const { pi, emitted } = makeFakePi();
    const bridged = createBridgedUi(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-bridge-afk-select" });

    activateAfk(pi, harness.ctx, "manual");
    const choice = await bridged.select(harness.ctx, "Allow tool?", ["Allow once", "Deny"]);

    assert.equal(choice, undefined);
    assert.equal(harness.wasCustomCalled(), false);
    assert.equal(emitted.some((e) => e.name === "pidash:ui-request"), false);
  });

  it("fails closed on settings_set without opening UI when AFK mode is active", async () => {
    const cwd = createTempProject();
    const { pi, tools } = makeFakePi();
    registerSettingsTools(pi);
    let selectCalled = false;
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: { getSessionId: () => "sess-settings-afk" },
      ui: {
        select: async () => {
          selectCalled = true;
          return "Approve";
        },
        setStatus: () => {},
      },
    };

    activateAfk(pi, ctx, "manual");
    const res = await tools.get("settings_set").execute(
      "c1",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      ctx,
    );

    assert.equal(selectCalled, false);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /AFK mode is active/);
  });

  it("blocks dangerous command with AFK deferral note when enforcement prompt times out", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 2 });
    const { pi, fire } = makeFakePi();
    withSubagentChildEnv(undefined, () => { registerEnforcement(pi, false); });
    const harness = makeSessionCtx({ cwd, sessionId: "sess-enf-timeout" });

    const decisionPromise = fire(
      "tool_call",
      { toolName: "bash", input: { command: "rm -rf /home/user/important-dir" } },
      harness.ctx,
    );

    // Wait a microtask for async tool_call handler to open bridged prompt
    await new Promise((r) => originalSetTimeout(r, 5));
    timers.fireAll();
    const decision = await decisionPromise;

    assert.equal(decision?.block, true);
    assert.match(decision?.reason ?? "", /Auto-AFK triggered/);
    assert.equal(isAfkActive(harness.ctx), true);
    timers.restore();
  });
});

describe("shared session AFK lifecycle", () => {
  it("activates AFK state with manual reason when user invokes /afk", async () => {
    const cwd = createTempProject();
    const { pi, fire, emitted } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-manual" });

    const res = await fire("input", { text: "/afk finish the checks", source: "interactive" }, harness.ctx);

    assert.equal(res, undefined);
    assert.equal(getAfkState(harness.ctx).afkActive, true);
    assert.equal(getAfkState(harness.ctx).afkReason, "manual");
    assert.ok(harness.statuses.some((s) => s.key === "0-afk" && s.value?.includes("AFK")));
    assert.ok(emitted.some((e) => e.name === "pidash:afk-state" && e.payload.afkActive === true));
  });

  it("injects hidden AFK reminder once across repeated automated turns", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-remind" });

    activateAfk(pi, harness.ctx, "auto", 5);
    const first = await fire("before_agent_start", { prompt: "Async agent finished" }, harness.ctx);
    const second = await fire("before_agent_start", { prompt: "Cron tick ran" }, harness.ctx);

    assert.equal(first?.message?.customType, "afk-active-reminder");
    assert.equal(first?.message?.display, false);
    assert.match(first?.message?.content ?? "", /AFK mode active/);
    assert.equal(second, undefined);
  });

  it("deactivates AFK mode on next real interactive user input", async () => {
    const cwd = createTempProject();
    const { pi, fire, emitted } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-return" });

    activateAfk(pi, harness.ctx, "auto", 5);
    await fire("input", { text: "I am back, what did you defer?", source: "interactive" }, harness.ctx);

    assert.equal(isAfkActive(harness.ctx), false);
    assert.equal(harness.statuses.at(-1)?.key, "0-afk");
    assert.equal(harness.statuses.at(-1)?.value, undefined);
    assert.ok(emitted.some((e) => e.name === "pidash:afk-state" && e.payload.afkActive === false));
  });

  it("deactivates AFK mode on human-relayed browser prompt", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-browser-return" });

    activateAfk(pi, harness.ctx, "manual");
    markHumanRelayedPrompt("Back from browser", "sess-browser-return");
    await fire("input", { text: "Back from browser", source: "extension" }, harness.ctx);

    assert.equal(isAfkActive(harness.ctx), false);
  });

  it("deactivates AFK mode on human-relayed image-only browser prompt", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-img-return" });

    activateAfk(pi, harness.ctx, "manual");
    markHumanRelayedImagePrompt("sess-img-return");
    await fire(
      "input",
      { text: "", images: [{ type: "image", data: "abc", mimeType: "image/png" }], source: "extension" },
      harness.ctx,
    );

    assert.equal(isAfkActive(harness.ctx), false);
  });

  it("keeps AFK mode active on unmarked extension image input", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-img-synthetic" });

    activateAfk(pi, harness.ctx, "manual");
    await fire(
      "input",
      { text: "", images: [{ type: "image", data: "abc", mimeType: "image/png" }], source: "extension" },
      harness.ctx,
    );

    assert.equal(isAfkActive(harness.ctx), true);
  });

  it("keeps AFK mode active on automated extension follow-ups", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-automated" });

    activateAfk(pi, harness.ctx, "auto", 3);
    await fire("input", { text: "[from peer-worker @ /repo] done", source: "extension" }, harness.ctx);

    assert.equal(isAfkActive(harness.ctx), true);
  });

  it("isolates AFK state per session key", () => {
    const cwd = createTempProject();
    const { pi } = makeFakePi();
    const s1 = makeSessionCtx({ cwd, sessionId: "sess-A" });
    const s2 = makeSessionCtx({ cwd, sessionId: "sess-B" });

    activateAfk(pi, s1.ctx, "manual");

    assert.equal(isAfkActive(s1.ctx), true);
    assert.equal(isAfkActive(s2.ctx), false);
    assert.equal(deactivateAfk(pi, s2.ctx, "test"), false);
    assert.equal(isAfkActive(s1.ctx), true);
  });

  it("clears only the targeted session in resetAfkState", () => {
    const cwd = createTempProject();
    const { pi } = makeFakePi();
    const s1 = makeSessionCtx({ cwd, sessionId: "sess-reset-1" });
    const s2 = makeSessionCtx({ cwd, sessionId: "sess-reset-2" });

    activateAfk(pi, s1.ctx, "manual");
    activateAfk(pi, s2.ctx, "auto", 3);
    resetAfkState("sess-reset-1");

    assert.equal(isAfkActive(s1.ctx), false);
    assert.equal(isAfkActive(s2.ctx), true);

    resetAfkState("sess-reset-2");
    assert.equal(isAfkActive(s2.ctx), false);
  });

  it("keeps sibling session prompt timers running on unrelated session shutdown", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 4 });
    const { pi, tools, fire } = makeFakePi();
    registerAfkState(pi);
    withSubagentChildEnv(undefined, () => { registerAskUser(pi, () => {}); });
    const s1 = makeSessionCtx({ cwd, sessionId: "sess-owner" });
    const s2 = makeSessionCtx({ cwd, sessionId: "sess-other" });

    const promise = tools.get("ask_user").execute("c1", { question: "Still waiting?" }, undefined, undefined, s1.ctx);
    assert.equal(timers.scheduled.length, 1);
    assert.equal(timers.scheduled[0].cleared, false);

    await fire("session_shutdown", { reason: "exit" }, s2.ctx);
    assert.equal(timers.scheduled[0].cleared, false);

    timers.fireAll();
    const res = await promise;
    assert.match(res.content[0].text, /Auto-AFK triggered/);
    assert.equal(isAfkActive(s1.ctx), true);
    timers.restore();
  });

  it("preserves AFK state across reload shutdown", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-reload" });

    activateAfk(pi, harness.ctx, "manual");
    await fire("session_shutdown", { reason: "reload" }, harness.ctx);

    assert.equal(isAfkActive(harness.ctx), true);
  });

  it("clears AFK state on non-reload session shutdown", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-shutdown" });

    activateAfk(pi, harness.ctx, "auto", 2);
    await fire("session_shutdown", { reason: "exit" }, harness.ctx);

    assert.equal(isAfkActive(harness.ctx), false);
  });
});
