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
  deactivateAfk,
  getAfkState,
  isAfkActive,
  readGlobalAfkPresence,
  registerAfkState,
  resetAllAfkStates,
  writeGlobalAfkPresence,
} from "../../../extensions/orchestrator/afk-state.js";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { registerSettingsTools } from "../../../extensions/orchestrator/settings-tools.js";
import {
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

describe("ask_user Auto-AFK timeout", () => {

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
});

describe("global AFK presence and --local isolation (#1784)", () => {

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

});
