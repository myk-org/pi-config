/**
 * #1540 — Focused single-behavior unit tests for `auto_afk_minutes`, shared session AFK state,
 * `ask_user` Auto-AFK timeout, `ui-bridge` fail-closed timeout, enforcement deferral, and user-return auto-exit.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  AFK_SCOPED_EPISODE_REVOKED_ENTRY_TYPE,
  activateAfk,
  buildAfkAskUserSkippedMessage,
  buildAfkAskUserTimeoutMessage,
  buildAfkBeforeAgentStartReminder,
  buildAfkDeferredApprovalNote,
  buildAfkReturnRevocationNotice,
  deactivateAfk,
  getAfkState,
  isAfkActive,
  parseManualAfkCommand,
  readGlobalAfkPresence,
  recordSharedHumanActivity,
  registerAfkState,
  resetAfkState,
  resetAllAfkStates,
  writeGlobalAfkPresence,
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
const ambientAfkFile = process.env.PI_AFK_FILE;
const ambientAfkReadonly = process.env.PI_AFK_READONLY_PRESENCE;
const ambientAfkLocalActive = process.env.PI_AFK_LOCAL_ACTIVE;
const ambientAfkLocalReason = process.env.PI_AFK_LOCAL_REASON;
const ambientAfkLocalActivatedAt = process.env.PI_AFK_LOCAL_ACTIVATED_AT;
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
    const globalSettings: Record<string, unknown> = {};
    const projectSettings: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(settings)) {
      if (SETTINGS_KEYS[k]?.global_only) globalSettings[k] = v;
      else projectSettings[k] = v;
    }
    if (Object.keys(globalSettings).length > 0) {
      writeFileSync(join(isolatedGlobalDir, "pi-config-settings.json"), JSON.stringify(globalSettings), "utf8");
      clearSettingsCache();
    }
    if (Object.keys(projectSettings).length > 0) {
      mkdirSync(join(dir, ".pi"), { recursive: true });
      writeFileSync(join(dir, ".pi", "pi-config-settings.json"), JSON.stringify(projectSettings), "utf8");
    }
  }
  return dir;
}

function makeFakePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const eventListeners = new Map<string, Array<(payload: any) => void>>();
  const emitted: Array<{ name: string; payload: any }> = [];
  const sentMessages: Array<{ message: any; options: any }> = [];
  const appendedEntries: Array<{ type: "custom"; customType: string; data: any }> = [];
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
    sendMessage(message: any, options?: any) {
      sentMessages.push({ message, options });
    },
    appendEntry(customType: string, data: any) {
      appendedEntries.push({ type: "custom", customType, data });
    },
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

  return { pi: pi as any, tools, emitted, sentMessages, appendedEntries, fire };
}

function makeSessionCtx(
  opts: { cwd: string; sessionId?: string; hasUI?: boolean; mode?: string; branch?: any[] } = { cwd: process.cwd() },
) {
  const statuses: Array<{ key: string; value: string | undefined }> = [];
  let component: any = null;
  let customResolve: ((val: any) => void) | null = null;
  let customCalled = false;

  const tui = fakeTui({ rows: 24 });
  const ctx: any = {
    cwd: opts.cwd,
    hasUI: opts.hasUI ?? true,
    mode: opts.mode ?? "tui",
    sessionManager: {
      getSessionId: () => opts.sessionId ?? "sess-1",
      ...(opts.branch ? { getBranch: () => opts.branch } : {}),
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
let isolatedAfkFile: string;

beforeEach(() => {
  delete process.env.PI_COMS_SUPERVISED_PEER;
  delete process.env.PI_AUTO_AFK_MINUTES;
  delete process.env.PI_AFK_READONLY_PRESENCE;
  delete process.env.PI_AFK_LOCAL_ACTIVE;
  delete process.env.PI_AFK_LOCAL_REASON;
  delete process.env.PI_AFK_LOCAL_ACTIVATED_AT;
  isolatedGlobalDir = makeTempDir("auto-afk-global-");
  isolatedAfkFile = join(isolatedGlobalDir, "afk.json");
  process.env.PI_AFK_FILE = isolatedAfkFile;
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
  if (ambientAfkFile === undefined) delete process.env.PI_AFK_FILE;
  else process.env.PI_AFK_FILE = ambientAfkFile;
  if (ambientAfkReadonly === undefined) delete process.env.PI_AFK_READONLY_PRESENCE;
  else process.env.PI_AFK_READONLY_PRESENCE = ambientAfkReadonly;
  if (ambientAfkLocalActive === undefined) delete process.env.PI_AFK_LOCAL_ACTIVE;
  else process.env.PI_AFK_LOCAL_ACTIVE = ambientAfkLocalActive;
  if (ambientAfkLocalReason === undefined) delete process.env.PI_AFK_LOCAL_REASON;
  else process.env.PI_AFK_LOCAL_REASON = ambientAfkLocalReason;
  if (ambientAfkLocalActivatedAt === undefined) delete process.env.PI_AFK_LOCAL_ACTIVATED_AT;
  else process.env.PI_AFK_LOCAL_ACTIVATED_AT = ambientAfkLocalActivatedAt;
});

describe("auto_afk_minutes schema", () => {
  it("declares auto_afk_minutes as global_only under Session with default 0", () => {
    const def = SETTINGS_KEYS.auto_afk_minutes;
    assert.ok(def);
    assert.equal(def.type, "int");
    assert.equal(def.default, 0);
    assert.equal(def.min, 0);
    assert.equal(def.max, 1440);
    assert.equal(def.env, "PI_AUTO_AFK_MINUTES");
    assert.equal(def.global_only, true);
    assert.equal(def.group, "Session");
  });

  it("ignores project-scope auto_afk_minutes overrides", () => {
    const dir = makeTempDir("auto-afk-proj-ignored-");
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "pi-config-settings.json"), JSON.stringify({ auto_afk_minutes: 12 }), "utf8");
    clearSettingsCache();
    assert.equal(getSetting(dir, "auto_afk_minutes"), 0);
  });

  it("resolves global-scope auto_afk_minutes value", () => {
    const dir = makeTempDir("auto-afk-global-read-");
    writeFileSync(join(isolatedGlobalDir, "pi-config-settings.json"), JSON.stringify({ auto_afk_minutes: 9 }), "utf8");
    clearSettingsCache();
    assert.equal(getSetting(dir, "auto_afk_minutes"), 9);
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
    assert.equal(result.isError, true);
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

  it("isolates session-local AFK state per session key", () => {
    const cwd = createTempProject();
    const { pi } = makeFakePi();
    const s1 = makeSessionCtx({ cwd, sessionId: "sess-A" });
    const s2 = makeSessionCtx({ cwd, sessionId: "sess-B" });

    activateAfk(pi, s1.ctx, "manual", undefined, { scope: "local" });

    assert.equal(isAfkActive(s1.ctx), true);
    assert.equal(getAfkState(s1.ctx).afkScope, "local");
    assert.equal(isAfkActive(s2.ctx), false);
    assert.equal(deactivateAfk(pi, s2.ctx, "test"), false);
    assert.equal(isAfkActive(s1.ctx), true);
  });

  it("clears only the targeted session in resetAfkState", () => {
    const cwd = createTempProject();
    const { pi } = makeFakePi();
    const s1 = makeSessionCtx({ cwd, sessionId: "sess-reset-1" });
    const s2 = makeSessionCtx({ cwd, sessionId: "sess-reset-2" });

    activateAfk(pi, s1.ctx, "manual", undefined, { scope: "local" });
    activateAfk(pi, s2.ctx, "manual", undefined, { scope: "local" });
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

  it("clears session-local AFK state on non-reload session shutdown", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-shutdown" });

    activateAfk(pi, harness.ctx, "manual", undefined, { scope: "local" });
    await fire("session_shutdown", { reason: "exit" }, harness.ctx);

    assert.equal(isAfkActive(harness.ctx), false);
  });
});

describe("global AFK presence and --local isolation (#1784)", () => {
  it("parses manual /afk variants into scope and extra message", () => {
    assert.deepEqual(parseManualAfkCommand("/afk"), { isAfk: true, local: false, extraMessage: "" });
    assert.deepEqual(parseManualAfkCommand("/afk finish PR checks"), {
      isAfk: true,
      local: false,
      extraMessage: "finish PR checks",
    });
    assert.deepEqual(parseManualAfkCommand("/afk --local"), { isAfk: true, local: true, extraMessage: "" });
    assert.deepEqual(parseManualAfkCommand("/afk --local merge ready PRs"), {
      isAfk: true,
      local: true,
      extraMessage: "merge ready PRs",
    });
    assert.deepEqual(parseManualAfkCommand("/afk --locally test"), {
      isAfk: true,
      local: false,
      extraMessage: "--locally test",
    });
    assert.equal(parseManualAfkCommand("not afk"), null);
  });

  it("writes 0o600 presence-only JSON on bare /afk", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    registerAfkState(a.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-global-a" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);

    assert.equal(existsSync(isolatedAfkFile), true);
    assert.equal(statSync(isolatedAfkFile).mode & 0o777, 0o600);
    const disk = JSON.parse(readFileSync(isolatedAfkFile, "utf8"));
    assert.equal(disk.version, 1);
    assert.equal(disk.away, true);
    assert.equal(disk.reason, "manual");
    assert.equal(disk.sourceSessionKey, "sess-global-a");
    assert.equal(disk.sourcePid, process.pid);
  });

  it("shares bare /afk global presence with sibling sessions", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-share-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-share-b" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);

    const stateB = getAfkState(ctxB.ctx);
    assert.equal(stateB.afkActive, true);
    assert.equal(stateB.afkReason, "manual");
    assert.equal(stateB.afkScope, "global");
  });

  it("omits /afk extra instructions from ~/.pi/afk.json", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    registerAfkState(a.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-extra-disk" });

    await a.fire("input", { text: "/afk merge ready PRs while I am gone", source: "interactive" }, ctxA.ctx);

    const rawFile = readFileSync(isolatedAfkFile, "utf8");
    assert.doesNotMatch(rawFile, /merge ready PRs/i);
    assert.deepEqual(
      Object.keys(JSON.parse(rawFile)).sort(),
      ["activatedAt", "away", "reason", "sourcePid", "sourceSessionKey", "version"],
    );
  });

  it("never leaks originating /afk extra instructions into sibling session reminders", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-extra-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-extra-b" });

    await a.fire("input", { text: "/afk merge ready PRs while I am gone", source: "interactive" }, ctxA.ctx);

    const reminderB = await b.fire("before_agent_start", { prompt: "Async job done" }, ctxB.ctx);
    assert.equal(reminderB?.message?.customType, "afk-active-reminder");
    assert.doesNotMatch(reminderB?.message?.content ?? "", /merge ready PRs/i);
    assert.match(
      reminderB?.message?.content ?? "",
      /AFK only means the user is away and does not change your normal project rules or permissions/i,
    );
  });

  it("transforms /afk --local <msg> to /afk <msg>", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    registerAfkState(a.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-local-transform" });

    const transformRes = await a.fire(
      "input",
      { text: "/afk --local keep working on tests", source: "interactive" },
      ctxA.ctx,
    );

    assert.deepEqual(transformRes, { action: "transform", text: "/afk keep working on tests" });
  });

  it("isolates /afk --local from ~/.pi/afk.json and sibling sessions", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-local-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-local-b" });

    await a.fire("input", { text: "/afk --local keep working on tests", source: "interactive" }, ctxA.ctx);

    assert.equal(existsSync(isolatedAfkFile), false);
    assert.equal(getAfkState(ctxA.ctx).afkActive, true);
    assert.equal(getAfkState(ctxA.ctx).afkScope, "local");
    assert.equal(isAfkActive(ctxB.ctx), false);
  });

  it("transforms bare /afk --local to /afk", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-bare-local" });

    const transformRes = await fire("input", { text: "/afk --local", source: "interactive" }, harness.ctx);

    assert.deepEqual(transformRes, { action: "transform", text: "/afk" });
    assert.equal(getAfkState(harness.ctx).afkScope, "local");
    assert.equal(existsSync(isolatedAfkFile), false);
  });

  it("clears ~/.pi/afk.json when human messages another interactive TUI", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-ret-file-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-ret-file-b" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);
    await b.fire("input", { text: "I am back now", source: "interactive" }, ctxB.ctx);

    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, false);
    assert.equal(isAfkActive(ctxA.ctx), false);
    assert.equal(isAfkActive(ctxB.ctx), false);
  });

  it("clears originating session footer badge when another TUI returns", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-ret-badge-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-ret-badge-b" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);
    await b.fire("input", { text: "back", source: "interactive" }, ctxB.ctx);

    assert.equal(ctxA.statuses.at(-1)?.key, "0-afk");
    assert.equal(ctxA.statuses.at(-1)?.value, undefined);
  });

  it("emits inactive pidash:afk-state on originating session when another TUI returns", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-ret-dash-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-ret-dash-b" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);
    await b.fire("input", { text: "back", source: "interactive" }, ctxB.ctx);

    assert.ok(a.emitted.some((e) => e.name === "pidash:afk-state" && e.payload.afkActive === false));
  });

  it("injects one-shot return revocation notice on originating session after external return", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-ret-rev-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-ret-rev-b" });

    await a.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA.ctx);
    await b.fire("input", { text: "back in B", source: "interactive" }, ctxB.ctx);

    const revocationA = await a.fire("before_agent_start", { prompt: "Async completion" }, ctxA.ctx);
    assert.equal(revocationA?.message?.customType, "afk-return-revocation");
    assert.equal(revocationA?.message?.display, false);
    assert.match(revocationA?.message?.content ?? "", /AFK-only instructions passed via `\/afk` are cleared/i);
    assert.equal(await a.fire("before_agent_start", { prompt: "Next turn" }, ctxA.ctx), undefined);
  });

  it("preserves --local AFK session when another TUI clears global presence", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    const c = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    registerAfkState(c.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-loc-keep-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-loc-keep-b" });
    const ctxC = makeSessionCtx({ cwd, sessionId: "sess-loc-keep-c" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);
    await c.fire("input", { text: "/afk --local stay quiet", source: "interactive" }, ctxC.ctx);
    await b.fire("input", { text: "I am back", source: "interactive" }, ctxB.ctx);

    assert.equal(isAfkActive(ctxC.ctx), true);
    assert.equal(getAfkState(ctxC.ctx).afkScope, "local");
    await c.fire("input", { text: "back in C", source: "interactive" }, ctxC.ctx);
    assert.equal(isAfkActive(ctxC.ctx), false);
  });

  it("preserves queued return revocation notice when a new global AFK period starts before next turn", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-reafk-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-reafk-b" });

    await a.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA.ctx);
    await b.fire("input", { text: "back briefly", source: "interactive" }, ctxB.ctx);
    await b.fire("input", { text: "/afk", source: "interactive" }, ctxB.ctx);

    const msgA = await a.fire("before_agent_start", { prompt: "Cron tick" }, ctxA.ctx);
    assert.ok(msgA?.message?.content);
    assert.match(msgA.message.content, /AFK-only instructions passed via `\/afk` are cleared/i);
    assert.match(msgA.message.content, /AFK mode active/i);
  });

  it("delivers return revocation notice on direct user return when prior /afk had extra instructions", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    registerAfkState(a.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-direct-rev" });

    await a.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA.ctx);
    await a.fire("input", { text: "I am back directly here", source: "interactive" }, ctxA.ctx);

    const rev = await a.fire("before_agent_start", { prompt: "I am back directly here" }, ctxA.ctx);
    assert.equal(rev?.message?.customType, "afk-return-revocation");
    assert.match(rev?.message?.content ?? "", /AFK-only instructions passed via `\/afk` are cleared/i);
  });

  it("steers a currently running turn immediately when another session clears global AFK", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-steer-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-steer-b" });

    await a.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA.ctx);
    await a.fire("agent_start", {}, ctxA.ctx);

    await b.fire("input", { text: "I am back in B", source: "interactive" }, ctxB.ctx);

    assert.equal(a.sentMessages.length, 1);
    assert.equal(a.sentMessages[0].message.customType, "afk-return-revocation");
    assert.equal(a.sentMessages[0].message.display, false);
    assert.deepEqual(a.sentMessages[0].options, { deliverAs: "steer" });
    // Confirm steer delivery via message_start — next before_agent_start does not duplicate it
    await a.fire("message_start", { message: a.sentMessages[0].message }, ctxA.ctx);
    await a.fire("agent_end", {}, ctxA.ctx);
    assert.equal(await a.fire("before_agent_start", { prompt: "Later turn" }, ctxA.ctx), undefined);
  });

  it("falls back to session-local AFK when ~/.pi/afk.json is unwritable", () => {
    const cwd = createTempProject();
    const blockingFile = join(isolatedGlobalDir, "not-a-dir");
    writeFileSync(blockingFile, "block", "utf8");
    process.env.PI_AFK_FILE = join(blockingFile, "afk.json");

    const { pi } = makeFakePi();
    const harness = makeSessionCtx({ cwd, sessionId: "sess-unwritable" });

    const state = activateAfk(pi, harness.ctx, "manual");

    assert.equal(state.afkActive, true);
    assert.equal(state.afkScope, "local");
    assert.equal(getAfkState(harness.ctx).afkActive, true);
    assert.equal(getAfkState(harness.ctx).afkScope, "local");
  });

  it("returns false from deactivateAfk when clearing ~/.pi/afk.json fails", async () => {
    const cwd = createTempProject();
    const { pi } = makeFakePi();
    const harness = makeSessionCtx({ cwd, sessionId: "sess-clear-fail" });

    // Seed global away file, then point PI_AFK_FILE at an unwritable parent after verifying away
    activateAfk(pi, harness.ctx, "manual");
    assert.equal(isAfkActive(harness.ctx), true);

    // Replace parent dir of a new path? Use chmod 0o500 on a subdir containing afk.json to fail rename!
    const roDir = makeTempDir("afk-ro-dir-");
    const roFile = join(roDir, "afk.json");
    process.env.PI_AFK_FILE = roFile;
    writeGlobalAfkPresence({ version: 1, away: true, reason: "manual", activatedAt: Date.now() }, roFile);
    const { chmodSync } = await import("node:fs");
    chmodSync(roDir, 0o500);
    try {
      const deactivated = deactivateAfk(pi, harness.ctx, "user_input");
      assert.equal(deactivated, false);
      assert.equal(isAfkActive(harness.ctx), true);
    } finally {
      chmodSync(roDir, 0o700);
    }
  });

  it("defers Auto-AFK prompt timeout when another session records newer human activity", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 5 });
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    withSubagentChildEnv(undefined, () => {
      registerAskUser(a.pi, () => {});
    });
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-defer-timer-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-defer-timer-b" });

    const pA = a.tools.get("ask_user").execute("c1", { question: "Pick one?", options: ["Yes", "No"] }, undefined, undefined, ctxA.ctx);
    assert.equal(timers.scheduled.length, 1);

    // Real human types in Session B while Session A's prompt is open
    await b.fire("input", { text: "Working in tab B", source: "interactive" }, ctxB.ctx);

    // Original timer fires — must re-arm rather than putting the active user away
    timers.scheduled[0].fn();
    assert.equal(isAfkActive(ctxA.ctx), false);
    assert.equal(isAfkActive(ctxB.ctx), false);
    assert.equal(timers.scheduled.length, 2);

    ctxA.getComponent().handleInput("\r");
    await pA;
    timers.restore();
  });

  it("ignores unsupervised RPC input even when hasUI is true", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const rpc = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(rpc.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-rpc-guard-a" });
    const ctxRpc = makeSessionCtx({ cwd, sessionId: "sess-rpc-guard-b", hasUI: true, mode: "rpc" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);
    await rpc.fire("input", { text: "Automated RPC prompt", source: "rpc" }, ctxRpc.ctx);

    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);
    assert.equal(isAfkActive(ctxA.ctx), true);
  });

  it("unregisters session watcher on reload shutdown without touching stale ctx", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);

    let stale = false;
    const staleCtx: any = {
      cwd,
      get hasUI() {
        if (stale) throw new Error("stale ctx accessed");
        return true;
      },
      get mode() {
        if (stale) throw new Error("stale ctx accessed");
        return "tui";
      },
      sessionManager: { getSessionId: () => "sess-reload-stale" },
      ui: { theme: fakeTheme(), setStatus: () => {}, notify: () => {} },
    };
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-reload-live" });

    await a.fire("input", { text: "/afk", source: "interactive" }, staleCtx);
    await a.fire("session_shutdown", { reason: "reload" }, staleCtx);
    stale = true;

    // Clearing global AFK from Session B must not throw on the unloaded Session A ctx
    await b.fire("input", { text: "back", source: "interactive" }, ctxB.ctx);
    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, false);
  });

  it("keeps global AFK active for sibling tabs when the originating tab shuts down", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-close-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-close-b" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);
    await a.fire("session_shutdown", { reason: "exit" }, ctxA.ctx);

    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);
    assert.equal(isAfkActive(ctxB.ctx), true);
  });

  it("keeps global AFK active across session_start switches", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-switch-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-switch-b" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);
    await a.fire("session_start", { reason: "new" }, ctxA.ctx);

    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);
    assert.equal(isAfkActive(ctxB.ctx), true);
  });

  it("shares Auto-AFK timeout globally as presence-only across sessions", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 4 });
    const a = makeFakePi();
    const b = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerAskUser(a.pi, () => {});
      registerAskUser(b.pi, () => {});
    });
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-auto-global-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-auto-global-b" });

    const pA = a.tools.get("ask_user").execute("c1", { question: "Proceed?" }, undefined, undefined, ctxA.ctx);
    timers.fireAll();
    await pA;

    const stateB = getAfkState(ctxB.ctx);
    assert.equal(stateB.afkActive, true);
    assert.equal(stateB.afkReason, "auto");
    assert.equal(stateB.afkScope, "global");
    assert.equal(stateB.timeoutMinutes, 4);

    const resB = await b.tools.get("ask_user").execute("c2", { question: "Merge?" }, undefined, undefined, ctxB.ctx);
    assert.equal(ctxB.wasCustomCalled(), false);
    assert.match(resB.content[0].text, /AFK mode is active/);
    assert.match(
      resB.content[0].text,
      /AFK only means the user is away and does not change your normal project rules or permissions/i,
    );
    timers.restore();
  });

  it("ignores synthetic COMS and cron extension inputs while global AFK is active", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-syn-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-syn-b" });

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA.ctx);
    await b.fire("input", { text: "[from peer @ /repo] done", source: "extension" }, ctxB.ctx);
    await b.fire("input", { text: "cron check tick", source: "extension" }, ctxB.ctx);

    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);
    assert.equal(isAfkActive(ctxA.ctx), true);
    assert.equal(isAfkActive(ctxB.ctx), true);
  });

  it("never clears global AFK presence on supervised headless peer inputs or shutdown", async () => {
    const cwd = createTempProject();
    const interactive = makeFakePi();
    const peer = makeFakePi();
    registerAfkState(interactive.pi);
    registerAfkState(peer.pi);
    const ctxInteractive = makeSessionCtx({ cwd, sessionId: "sess-main-tui" });
    const ctxPeer = makeSessionCtx({ cwd, sessionId: "sess-supervised-peer", hasUI: false });

    await interactive.fire("input", { text: "/afk", source: "interactive" }, ctxInteractive.ctx);
    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);

    process.env.PI_COMS_SUPERVISED_PEER = "1";
    try {
      await peer.fire("input", { text: "Work on issue #1784", source: "rpc" }, ctxPeer.ctx);
      await peer.fire("input", { text: "[from main] follow up", source: "extension" }, ctxPeer.ctx);
      await peer.fire("session_shutdown", { reason: "exit" }, ctxPeer.ctx);
    } finally {
      delete process.env.PI_COMS_SUPERVISED_PEER;
    }

    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);
    assert.equal(isAfkActive(ctxInteractive.ctx), true);
  });

  it("detects external ~/.pi/afk.json writes via stat freshness without missed events", async () => {
    const cwd = createTempProject();
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const harness = makeSessionCtx({ cwd, sessionId: "sess-ext-file" });

    writeGlobalAfkPresence(
      {
        version: 1,
        away: true,
        reason: "manual",
        activatedAt: Date.now(),
        sourceSessionKey: "other-proc-session",
        sourcePid: 999999,
      },
      isolatedAfkFile,
    );

    const activeState = getAfkState(harness.ctx);
    assert.equal(activeState.afkActive, true);
    assert.equal(activeState.afkScope, "global");

    writeGlobalAfkPresence({ version: 1, away: false }, isolatedAfkFile);
    assert.equal(getAfkState(harness.ctx).afkActive, false);

    const revocation = await fire("before_agent_start", { prompt: "Background tick" }, harness.ctx);
    assert.equal(revocation?.message?.customType, "afk-return-revocation");
  });

  it("defers Auto-AFK timeout in sibling tab after TUI dialog keypress in another tab", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 5 });
    const a = makeFakePi();
    const b = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerAskUser(a.pi, () => {});
      registerAskUser(b.pi, () => {});
    });
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-key-defer-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-key-defer-b" });

    const pA = a.tools.get("ask_user").execute("c1", { question: "Tab A?", options: ["Yes", "No"] }, undefined, undefined, ctxA.ctx);
    const pB = b.tools.get("ask_user").execute("c2", { question: "Tab B?", options: ["One", "Two"] }, undefined, undefined, ctxB.ctx);
    assert.equal(timers.scheduled.length, 2);

    // User presses arrow key inside Tab B's dialog
    ctxB.getComponent().handleInput("\x1b[B");

    // Tab A's original timer fires — must defer rather than putting the typing user away
    timers.scheduled[0].fn();
    assert.equal(isAfkActive(ctxA.ctx), false);
    assert.equal(isAfkActive(ctxB.ctx), false);

    ctxA.getComponent().handleInput("\r");
    ctxB.getComponent().handleInput("\r");
    await Promise.all([pA, pB]);
    timers.restore();
  });

  it("defers Auto-AFK timeout in sibling tab after verified browser dialog reply in another tab", async () => {
    const timers = installFakeTimers();
    const cwd = createTempProject({ auto_afk_minutes: 5 });
    const a = makeFakePi();
    const b = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerAskUser(a.pi, () => {});
      registerAskUser(b.pi, () => {});
    });
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-browser-defer-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-browser-defer-b" });

    const pA = a.tools.get("ask_user").execute("c1", { question: "Tab A?", options: ["Yes", "No"] }, undefined, undefined, ctxA.ctx);
    const pB = b.tools.get("ask_user").execute("c2", { question: "Tab B?", options: ["Alpha", "Beta"] }, undefined, undefined, ctxB.ctx);
    const reqB = b.emitted.find((e) => e.name === "pidash:ui-request");
    assert.ok(reqB);

    // User answers Tab B's prompt from PiDash browser
    b.pi.events.emit("pidash:ui-response", { id: reqB.payload.id, value: "Beta" });
    await pB;

    // Tab A's original timer fires — must defer rather than putting the user away
    timers.scheduled[0].fn();
    assert.equal(isAfkActive(ctxA.ctx), false);

    ctxA.getComponent().handleInput("\r");
    await pA;
    timers.restore();
  });

  it("delivers return revocation when reopening a closed session that had scoped /afk instructions", async () => {
    const cwd = createTempProject();
    const a1 = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a1.pi);
    registerAfkState(b.pi);
    const ctxA1 = makeSessionCtx({ cwd, sessionId: "sess-reopen", branch: a1.appendedEntries });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-other-return" });

    await a1.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA1.ctx);
    await a1.fire("session_shutdown", { reason: "exit" }, ctxA1.ctx);

    // User returns in Session B while Session A is closed
    await b.fire("input", { text: "I am back", source: "interactive" }, ctxB.ctx);

    // Simulate a fresh process reopening Session A with its persisted branch entries
    const a2 = makeFakePi();
    registerAfkState(a2.pi);
    const savedBranch = [...a1.appendedEntries];
    const ctxA2 = makeSessionCtx({ cwd, sessionId: "sess-reopen", branch: savedBranch });
    await a2.fire("session_start", { reason: "resume" }, ctxA2.ctx);

    const rev = await a2.fire("before_agent_start", { prompt: "Continue" }, ctxA2.ctx);
    assert.equal(rev?.message?.customType, "afk-return-revocation");
    assert.match(rev?.message?.content ?? "", /AFK-only instructions passed via `\/afk` are cleared/i);
  });

  it("steers global return revocation even after originating session switched to /afk --local", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-local-hide-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-local-hide-b" });

    await a.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA.ctx);
    await a.fire("input", { text: "/afk --local keep quiet", source: "interactive" }, ctxA.ctx);
    await a.fire("agent_start", {}, ctxA.ctx);

    await b.fire("input", { text: "I am back in B", source: "interactive" }, ctxB.ctx);

    assert.equal(a.sentMessages.length, 1);
    assert.equal(a.sentMessages[0].message.customType, "afk-return-revocation");
    assert.deepEqual(a.sentMessages[0].options, { deliverAs: "steer" });
    assert.match(a.sentMessages[0].message.content, /earlier global `\/afk` session instructions are cleared/i);
    assert.match(a.sentMessages[0].message.content, /\/afk --local` mode remains active/i);
    assert.equal(getAfkState(ctxA.ctx).afkScope, "local");
  });

  it("blocks in-flight tool_call until steered revocation actually enters model context", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-inflight-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-inflight-b" });

    await a.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA.ctx);
    await a.fire("agent_start", {}, ctxA.ctx);

    // User returns in Session B while Session A's response is mid-turn
    await b.fire("input", { text: "I am back in B", source: "interactive" }, ctxB.ctx);

    // Enqueueing steer must NOT yet write the durable revoked marker
    assert.equal(
      a.appendedEntries.some((e) => e.customType === AFK_SCOPED_EPISODE_REVOKED_ENTRY_TYPE),
      false,
    );

    // Stale tool_call proposed in that in-flight turn must be blocked
    const blocked = await a.fire("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctxA.ctx);
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /AFK-only instructions passed via `\/afk` are cleared/i);
    assert.doesNotMatch(blocked?.reason ?? "", /stale AFK authority|elevated permissions/i);

    // An unrelated earlier turn_start before revocation delivery must NOT lift the block
    await a.fire("turn_start", {}, ctxA.ctx);
    const stillBlocked = await a.fire("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctxA.ctx);
    assert.equal(stillBlocked?.block, true);

    // Only once the exact steered revocation message enters context does the block lift
    await a.fire("message_start", { message: a.sentMessages[0].message }, ctxA.ctx);
    assert.equal(
      a.appendedEntries.some((e) => e.customType === AFK_SCOPED_EPISODE_REVOKED_ENTRY_TYPE),
      true,
    );
    const allowed = await a.fire("tool_call", { toolName: "bash", input: { command: "git status" } }, ctxA.ctx);
    assert.equal(allowed, undefined);
  });

  it("preserves pending revocation when an active run aborts before steer delivery", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-abort-steer-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-abort-steer-b" });

    await a.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA.ctx);
    await a.fire("agent_start", {}, ctxA.ctx);
    await b.fire("input", { text: "I am back in B", source: "interactive" }, ctxB.ctx);

    // Run ends (e.g. Escape) WITHOUT message_start delivering the queued steer
    await a.fire("agent_end", {}, ctxA.ctx);
    assert.equal(
      a.appendedEntries.some((e) => e.customType === AFK_SCOPED_EPISODE_REVOKED_ENTRY_TYPE),
      false,
    );

    // Next turn still delivers the revocation notice
    const rev = await a.fire("before_agent_start", { prompt: "Next turn" }, ctxA.ctx);
    assert.equal(rev?.message?.customType, "afk-return-revocation");
    assert.equal(
      a.appendedEntries.some((e) => e.customType === AFK_SCOPED_EPISODE_REVOKED_ENTRY_TYPE),
      true,
    );
  });

  it("clears active global AFK when a verified browser reply resolves an open ask_user prompt", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    withSubagentChildEnv(undefined, () => {
      registerAskUser(a.pi, () => {});
    });
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-browser-clear-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-browser-clear-b" });

    // Tab A opens ask_user before AFK
    const pA = a.tools.get("ask_user").execute("c1", { question: "Approve?", options: ["Yes", "No"] }, undefined, undefined, ctxA.ctx);
    const reqA = a.emitted.find((e) => e.name === "pidash:ui-request");
    assert.ok(reqA);

    // Tab B activates global AFK while Tab A's dialog is still open
    await b.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxB.ctx);
    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);

    // Human answers Tab A via PiDash browser
    a.pi.events.emit("pidash:ui-response", { id: reqA.payload.id, value: "Yes" });
    await pA;

    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, false);
    assert.equal(isAfkActive(ctxB.ctx), false);
    const revB = await b.fire("before_agent_start", { prompt: "Next turn" }, ctxB.ctx);
    assert.equal(revB?.message?.customType, "afk-return-revocation");
  });

  it("caches persisted branch scan on inactive sessions across turns", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    registerAfkState(a.pi);
    let getBranchCalls = 0;
    const harness = makeSessionCtx({ cwd, sessionId: "sess-branch-cache" });
    harness.ctx.sessionManager.getBranch = () => {
      getBranchCalls += 1;
      return [];
    };

    await a.fire("before_agent_start", { prompt: "turn 1" }, harness.ctx);
    await a.fire("before_agent_start", { prompt: "turn 2" }, harness.ctx);
    await a.fire("before_agent_start", { prompt: "turn 3" }, harness.ctx);

    assert.equal(getBranchCalls, 1);
  });

  it("preserves concurrent global away when recordSharedHumanActivity runs", () => {
    const cwd = createTempProject({ auto_afk_minutes: 5 });
    const activatedAt = Date.now();
    writeGlobalAfkPresence(
      {
        version: 1,
        away: true,
        reason: "manual",
        activatedAt,
        sourceSessionKey: "other-session",
        sourcePid: 99999,
      },
      isolatedAfkFile,
    );

    recordSharedHumanActivity(cwd);

    const after = readGlobalAfkPresence(isolatedAfkFile);
    assert.equal(after?.away, true);
    assert.equal(after?.activatedAt, activatedAt);
  });

  it("invalidates cached branch scan on session_tree so switched branches revoke old AFK orders", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    registerAfkState(a.pi);
    let currentBranch: any[] = [];
    const harness = makeSessionCtx({ cwd, sessionId: "sess-tree-switch" });
    harness.ctx.sessionManager.getBranch = () => currentBranch;

    // First turn on a clean branch caches negative scan
    assert.equal(await a.fire("before_agent_start", { prompt: "turn 1" }, harness.ctx), undefined);

    // User switches via /tree to a branch holding an ended scoped AFK episode
    currentBranch = [{ type: "custom", customType: "afk-scoped-episode", data: { activatedAt: Date.now() - 60_000 } }];
    await a.fire("session_tree", {}, harness.ctx);

    const rev = await a.fire("before_agent_start", { prompt: "turn 2" }, harness.ctx);
    assert.equal(rev?.message?.customType, "afk-return-revocation");
  });

  it("ignores older persisted revocation messages with different IDs in context", async () => {
    const cwd = createTempProject();
    const a = makeFakePi();
    const b = makeFakePi();
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const ctxA = makeSessionCtx({ cwd, sessionId: "sess-uuid-ctx-a" });
    const ctxB = makeSessionCtx({ cwd, sessionId: "sess-uuid-ctx-b" });

    await a.fire("input", { text: "/afk merge ready PRs", source: "interactive" }, ctxA.ctx);
    await a.fire("agent_start", {}, ctxA.ctx);
    await b.fire("input", { text: "back", source: "interactive" }, ctxB.ctx);

    assert.equal(typeof a.sentMessages[0].message.details.revocationId, "string");
    // Historical notice from an earlier process (ID 1) must NOT unlock the current turn
    await a.fire(
      "context",
      { messages: [{ role: "custom", customType: "afk-return-revocation", details: { revocationId: 1 } }] },
      ctxA.ctx,
    );
    const stillBlocked = await a.fire("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctxA.ctx);
    assert.equal(stillBlocked?.block, true);

    // Matching UUID in context unlocks the tool block cleanly
    await a.fire(
      "context",
      { messages: [a.sentMessages[0].message] },
      ctxA.ctx,
    );
    const allowed = await a.fire("tool_call", { toolName: "bash", input: { command: "git status" } }, ctxA.ctx);
    assert.equal(allowed, undefined);
  });

  function collectAfkBuilderMessages(): Array<[string, string]> {
    const manualGlobal = { afkActive: true, afkReason: "manual" as const, afkScope: "global" as const };
    const autoGlobal = {
      afkActive: true,
      afkReason: "auto" as const,
      afkScope: "global" as const,
      timeoutMinutes: 5,
    };
    return [
      ["buildAfkBeforeAgentStartReminder(manual)", buildAfkBeforeAgentStartReminder(manualGlobal)],
      ["buildAfkBeforeAgentStartReminder(auto)", buildAfkBeforeAgentStartReminder(autoGlobal)],
      ["buildAfkAskUserSkippedMessage(manual)", buildAfkAskUserSkippedMessage("Continue?", manualGlobal)],
      ["buildAfkAskUserTimeoutMessage", buildAfkAskUserTimeoutMessage("Continue?", 5)],
      ["buildAfkDeferredApprovalNote(manual)", buildAfkDeferredApprovalNote(manualGlobal)],
      ["buildAfkDeferredApprovalNote(auto)", buildAfkDeferredApprovalNote(autoGlobal)],
      ["buildAfkReturnRevocationNotice(global)", buildAfkReturnRevocationNotice()],
      ["buildAfkReturnRevocationNotice(localStillActive)", buildAfkReturnRevocationNotice({ localStillActive: true })],
    ];
  }

  it("omits workflow wording from AFK message builders (#2053)", () => {
    const forbidden = [
      /gh pr merge/i,
      /unattended merges/i,
      /\bpublishing\b/i,
      /protected branches/i,
      /\breleases?\b/i,
    ];

    for (const [label, message] of collectAfkBuilderMessages()) {
      for (const pattern of forbidden) {
        assert.doesNotMatch(message, pattern, `${label} must not contain workflow wording (${pattern})`);
      }
    }
  });

  it("omits elevated-permission wording from AFK message builders (#2053)", () => {
    for (const [label, message] of collectAfkBuilderMessages()) {
      assert.doesNotMatch(
        message,
        /elevated permissions/i,
        `${label} must not contain elevated-permission wording`,
      );
    }
  });
});
