/**
 * #1949 — Focused single-behavior unit & regression tests for:
 * 1. Hard-blocking `ask_user` in `enforcement.ts` (`tool_call`), returning `isError: true` in `ask-user.ts`,
 *    and never changing the active tools on AFK toggle.
 * 2. Protecting global `~/.pi/afk.json` from subagent-spawned interactive PTY `pi` sessions via
 *    `PI_AFK_READONLY_PRESENCE=1` (`subagent-child-spec.ts` + `afk-state.ts`).
 * 3. Consistent `--local` and global AFK state propagation across `afk-state.ts`,
 *    `subagent-child-spec.ts`, `subagent-tool.ts`, and `async-agents.ts`.
 */
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  AFK_LOCAL_ACTIVATED_AT_ENV,
  AFK_LOCAL_ACTIVE_ENV,
  AFK_LOCAL_FILE_ENV,
  AFK_LOCAL_REASON_ENV,
  AFK_READONLY_PRESENCE_ENV,
  activateAfk,
  deactivateAfk,
  getAfkState,
  isAfkActive,
  isAfkPresenceReadOnly,
  readGlobalAfkPresence,
  recordVerifiedHumanDialogActivity,
  registerAfkState,
  resetAllAfkStates,
  writeGlobalAfkPresence,
} from "../../../extensions/orchestrator/afk-state.js";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { fakeTheme } from "../helpers/fake-tui.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ENV_KEYS = [
  "PI_AFK_FILE",
  AFK_READONLY_PRESENCE_ENV,
  AFK_LOCAL_FILE_ENV,
  AFK_LOCAL_ACTIVE_ENV,
  AFK_LOCAL_REASON_ENV,
  AFK_LOCAL_ACTIVATED_AT_ENV,
  "PI_COMS_SUPERVISED_PEER",
  "PI_SUBAGENT_CHILD",
] as const;

const savedEnv = new Map<string, string | undefined>();
let isolatedGlobalDir: string;
let isolatedAfkFile: string;
const tempDirs: string[] = [];

function makeFakePi(initialActiveTools: string[] = ["read", "bash", "ask_user"]) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const busHandlers = new Map<string, Array<(payload: any) => void>>();
  const tools = new Map<string, any>();
  let activeTools = [...initialActiveTools];
  const setActiveToolsCalls: string[][] = [];

  const pi = {
    on(event: string, fn: (...args: any[]) => any) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(fn);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next: string[]) {
      activeTools = [...next];
      setActiveToolsCalls.push([...next]);
    },
    getAllTools() {
      return [...tools.values()];
    },
    sendMessage() {},
    appendEntry() {},
    events: {
      emit(name: string, payload?: any) {
        for (const fn of busHandlers.get(name) ?? []) fn(payload);
      },
      on(name: string, fn: (payload: any) => void) {
        if (!busHandlers.has(name)) busHandlers.set(name, []);
        busHandlers.get(name)!.push(fn);
        return () => {
          const list = busHandlers.get(name);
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

  return {
    pi: pi as any,
    tools,
    fire,
    getActiveTools: () => [...activeTools],
    setActiveToolsCalls,
  };
}

function makeCtx(cwd: string, sessionId = "sess-1949", opts?: { hasUI?: boolean; mode?: string }) {
  let customCalled = false;
  const ctx: any = {
    cwd,
    hasUI: opts?.hasUI ?? true,
    mode: opts?.mode ?? "tui",
    sessionManager: {
      getSessionId: () => sessionId,
    },
    ui: {
      theme: fakeTheme(),
      setStatus: () => {},
      notify: () => {},
      custom: async () => {
        customCalled = true;
        return "unexpected";
      },
    },
  };
  return { ctx, wasCustomCalled: () => customCalled };
}

beforeEach(() => {
  savedEnv.clear();
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  isolatedGlobalDir = makeTempDir("afk-1949-global-");
  tempDirs.push(isolatedGlobalDir);
  isolatedAfkFile = join(isolatedGlobalDir, "afk.json");
  process.env.PI_AFK_FILE = isolatedAfkFile;
  setGlobalSettingsPath(join(isolatedGlobalDir, "pi-config-settings.json"));
  clearSettingsCache();
  resetAllAfkStates();
});

afterEach(() => {
  resetAllAfkStates();
  setGlobalSettingsPath(null);
  clearSettingsCache();
  for (const key of ENV_KEYS) {
    const prev = savedEnv.get(key);
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("AFK hard-block on ask_user (#1949)", () => {
  it("hard-blocks ask_user in enforcement tool_call when global AFK is active", async () => {
    const cwd = makeTempDir("afk-1949-enf-global-");
    tempDirs.push(cwd);
    const { pi, fire } = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerEnforcement(pi, false);
    });
    const { ctx } = makeCtx(cwd, "sess-enf-global");

    activateAfk(pi, ctx, "manual", undefined, { scope: "global" });
    const decision = await fire("tool_call", { toolName: "ask_user", input: { question: "Deploy?" } }, ctx);

    assert.equal(decision?.block, true);
    assert.match(decision?.reason ?? "", /ask_user is disabled while AFK mode is active/);
  });

  it("returns isError: true from ask_user.execute when global or --local AFK is active", async () => {
    const cwd = makeTempDir("afk-1949-ask-err-");
    tempDirs.push(cwd);
    const { pi, tools } = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerAskUser(pi, () => {});
    });
    const { ctx, wasCustomCalled } = makeCtx(cwd, "sess-ask-err");

    activateAfk(pi, ctx, "manual", undefined, { scope: "global" });
    const globalRes = await tools.get("ask_user").execute("c1", { question: "Merge?", options: ["Yes", "No"] }, undefined, undefined, ctx);
    assert.equal(globalRes.isError, true);
    assert.equal(globalRes.terminate, undefined);
    assert.equal(globalRes.details?.afkSkipped, true);
    assert.equal(globalRes.details?.afkScope, "global");
    assert.equal(wasCustomCalled(), false);

    deactivateAfk(pi, ctx, "user_input");
    activateAfk(pi, ctx, "manual", undefined, { scope: "local" });
    const localRes = await tools.get("ask_user").execute("c2", { question: "Deploy?" }, undefined, undefined, ctx);
    assert.equal(localRes.isError, true);
    assert.equal(localRes.terminate, undefined);
    assert.equal(localRes.details?.afkSkipped, true);
    assert.equal(localRes.details?.afkScope, "local");
    assert.equal(wasCustomCalled(), false);
  });
});

describe("Subagent-spawned PTY isolation from global ~/.pi/afk.json (#1949)", () => {

  it("prevents a subagent-spawned interactive PTY pi (PI_SUBAGENT_CHILD unset, PI_AFK_READONLY_PRESENCE=1) from clearing global AFK", async () => {
    const cwd = makeTempDir("afk-1949-pty-noclear-");
    tempDirs.push(cwd);

    // Host interactive session enters global AFK
    writeGlobalAfkPresence(
      { version: 1, away: true, reason: "manual", activatedAt: Date.now(), sourceSessionKey: "host-real" },
      isolatedAfkFile,
    );
    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);

    // Simulate an interactive PTY `pi` spawned by e2e-tester: PI_SUBAGENT_CHILD is unset so TUI is active,
    // but PI_AFK_READONLY_PRESENCE=1 is inherited from the subagent child environment.
    process.env[AFK_READONLY_PRESENCE_ENV] = "1";
    assert.equal(isAfkPresenceReadOnly(), true);

    const { pi, fire } = makeFakePi(["read", "ask_user"]);
    registerAfkState(pi);
    withSubagentChildEnv(undefined, () => {
      registerEnforcement(pi, false);
    });
    const { ctx } = makeCtx(cwd, "pty-test-sess");
    await fire("session_start", { reason: "startup" }, ctx);

    // Synthetic test input sent to the interactive PTY must NEVER clear real ~/.pi/afk.json
    await fire("input", { text: "synthetic pty test input", source: "interactive" }, ctx);
    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);
    assert.equal(isAfkActive(ctx), true);

    // Even explicit clearGlobal / pidash:set-afk off / dialog activity must not clear real ~/.pi/afk.json
    assert.equal(deactivateAfk(pi, ctx, "user_input", { clearGlobal: true }), false);
    pi.events.emit("pidash:set-afk", { action: "off" });
    recordVerifiedHumanDialogActivity(pi, ctx, "pty_dialog");
    assert.equal(readGlobalAfkPresence(isolatedAfkFile)?.away, true);

    // And ask_user stays hard-blocked while global AFK remains active
    const decision = await fire("tool_call", { toolName: "ask_user", input: { question: "Popup?" } }, ctx);
    assert.equal(decision?.block, true);
  });
});

describe("Subagent --local and global AFK state propagation (#1949)", () => {

  it("reads propagated --local AFK in child as session-local without global contradiction or duplicate reminders", async () => {
    const cwd = makeTempDir("afk-1949-child-local-");
    tempDirs.push(cwd);

    // Global AFK is explicitly inactive (away: false)
    writeGlobalAfkPresence({ version: 1, away: false, lastHumanActivityAt: Date.now() }, isolatedAfkFile);
    process.env.PI_SUBAGENT_CHILD = "1";
    process.env[AFK_READONLY_PRESENCE_ENV] = "1";
    process.env[AFK_LOCAL_ACTIVE_ENV] = "1";
    process.env[AFK_LOCAL_REASON_ENV] = "manual";
    process.env[AFK_LOCAL_ACTIVATED_AT_ENV] = "1700000000123";

    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx } = makeCtx(cwd, "child-local-sess", { hasUI: false, mode: "json" });

    const state = getAfkState(ctx);
    assert.equal(state.afkActive, true);
    assert.equal(state.afkScope, "local");
    assert.equal(state.afkReason, "manual");
    assert.equal(state.afkActivatedAt, 1700000000123);

    const firstTurn = await fire("before_agent_start", { prompt: "step 1" }, ctx);
    assert.equal(firstTurn?.message?.customType, "afk-active-reminder");
    assert.match(firstTurn?.message?.content ?? "", /session-local, \/afk --local/);
    assert.doesNotMatch(firstTurn?.message?.content ?? "", /Global AFK mode ended/);

    // Subsequent turn does not duplicate the reminder
    const secondTurn = await fire("before_agent_start", { prompt: "step 2" }, ctx);
    assert.equal(secondTurn, undefined);
  });

  it("clears stale PI_AFK_LOCAL_* env vars when parent is in global AFK or inactive", () => {
    const cwd = makeTempDir("afk-1949-clear-stale-local-");
    tempDirs.push(cwd);

    // Simulate stale inherited local AFK env var
    process.env[AFK_LOCAL_FILE_ENV] = join(cwd, "stale-local-afk.json");
    process.env[AFK_LOCAL_ACTIVE_ENV] = "1";
    process.env[AFK_LOCAL_REASON_ENV] = "manual";
    process.env[AFK_LOCAL_ACTIVATED_AT_ENV] = "1700000000000";

    const globalSpec = buildSubagentChildSpec({
      mode: "async",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "global check",
      cwd,
      persistSession: false,
      parentAfkState: { afkActive: true, afkScope: "global", afkReason: "manual", afkActivatedAt: Date.now() },
    });
    assert.equal(globalSpec.env[AFK_READONLY_PRESENCE_ENV], "1");
    assert.equal(AFK_LOCAL_FILE_ENV in globalSpec.env, false);
    assert.equal(AFK_LOCAL_ACTIVE_ENV in globalSpec.env, false);
    assert.equal(AFK_LOCAL_REASON_ENV in globalSpec.env, false);
    assert.equal(AFK_LOCAL_ACTIVATED_AT_ENV in globalSpec.env, false);

    const inactiveSpec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "inactive check",
      cwd,
      persistSession: false,
      parentAfkState: { afkActive: false },
    });
    assert.equal(inactiveSpec.env[AFK_READONLY_PRESENCE_ENV], "1");
    assert.equal(AFK_LOCAL_FILE_ENV in inactiveSpec.env, false);
    assert.equal(AFK_LOCAL_ACTIVE_ENV in inactiveSpec.env, false);
  });

  it("ignores inherited PI_AFK_LOCAL_* env vars in an interactive PTY pi session", async () => {
    const cwd = makeTempDir("afk-1949-pty-ignore-local-");
    tempDirs.push(cwd);
    const localFile = join(cwd, "active-local-afk.json");
    writeGlobalAfkPresence(
      { version: 1, away: true, reason: "manual", activatedAt: Date.now(), sourceSessionKey: "parent-pty" },
      localFile,
    );

    delete process.env.PI_SUBAGENT_CHILD;
    process.env[AFK_READONLY_PRESENCE_ENV] = "1";
    process.env[AFK_LOCAL_ACTIVE_ENV] = "1";
    process.env[AFK_LOCAL_FILE_ENV] = localFile;

    const pty = makeFakePi(["read", "ask_user"]);
    registerAfkState(pty.pi);
    registerEnforcement(pty.pi, false);
    const { ctx: ptyCtx } = makeCtx(cwd, "pty-ignore-local-sess");
    await pty.fire("session_start", { reason: "startup" }, ptyCtx);

    assert.equal(isAfkActive(ptyCtx), false);
    const decision = await pty.fire("tool_call", { toolName: "ask_user", input: { question: "Confirm?" } }, ptyCtx);
    assert.equal(decision, undefined);
    assert.equal(existsSync(isolatedAfkFile), false);
  });
});
