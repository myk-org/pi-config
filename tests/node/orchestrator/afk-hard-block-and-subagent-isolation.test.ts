/**
 * #1949 — Focused single-behavior unit & regression tests for:
 * 1. Hard-blocking `ask_user` in `enforcement.ts` (`tool_call`), returning `isError: true` in `ask-user.ts`,
 *    and removing/restoring `ask_user` via `setActiveTools` on AFK toggle.
 * 2. Protecting global `~/.pi/afk.json` from subagent-spawned interactive PTY `pi` sessions via
 *    `PI_AFK_READONLY_PRESENCE=1` (`subagent-child-spec.ts` + `afk-state.ts`).
 * 3. Consistent `--local` and global AFK state propagation across `afk-state.ts`,
 *    `subagent-child-spec.ts`, `subagent-tool.ts`, and `async-agents.ts`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  recordSharedHumanActivity,
  recordVerifiedHumanDialogActivity,
  registerAfkState,
  resetAllAfkStates,
  writeGlobalAfkPresence,
} from "../../../extensions/orchestrator/afk-state.js";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { registerSubagentTool, runSingleAgent } from "../../../extensions/orchestrator/subagent-tool.js";
import { buildGuardedEnv } from "../../../scripts/run-guarded-tests.mjs";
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

  it("hard-blocks ask_user in enforcement tool_call when --local AFK is active", async () => {
    const cwd = makeTempDir("afk-1949-enf-local-");
    tempDirs.push(cwd);
    const { pi, fire } = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerEnforcement(pi, false);
    });
    const { ctx } = makeCtx(cwd, "sess-enf-local");

    activateAfk(pi, ctx, "manual", undefined, { scope: "local" });
    const decision = await fire("tool_call", { toolName: "ask_user", input: { question: "Merge?" } }, ctx);

    assert.equal(decision?.block, true);
    assert.match(decision?.reason ?? "", /ask_user is disabled while AFK mode is active/);
  });

  it("hard-blocks ask_user in enforcement tool_call when parent --local AFK is propagated via env", async () => {
    const cwd = makeTempDir("afk-1949-enf-prop-");
    tempDirs.push(cwd);
    const { pi, fire } = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerEnforcement(pi, false);
    });
    const { ctx } = makeCtx(cwd, "sess-enf-prop");

    process.env.PI_SUBAGENT_CHILD = "1";
    process.env[AFK_LOCAL_ACTIVE_ENV] = "1";
    process.env[AFK_LOCAL_REASON_ENV] = "manual";
    const decision = await fire("tool_call", { toolName: "ask_user", input: { question: "Approve?" } }, ctx);

    assert.equal(decision?.block, true);
    assert.match(decision?.reason ?? "", /ask_user is disabled while AFK mode is active/);
  });

  it("allows ask_user in enforcement tool_call when AFK is inactive or after return", async () => {
    const cwd = makeTempDir("afk-1949-enf-allow-");
    tempDirs.push(cwd);
    const { pi, fire } = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerEnforcement(pi, false);
    });
    const { ctx } = makeCtx(cwd, "sess-enf-allow");

    const before = await fire("tool_call", { toolName: "ask_user", input: { question: "Proceed?" } }, ctx);
    assert.equal(before, undefined);

    activateAfk(pi, ctx, "manual", undefined, { scope: "global" });
    const whileAfk = await fire("tool_call", { toolName: "ask_user", input: { question: "Proceed?" } }, ctx);
    assert.equal(whileAfk?.block, true);

    deactivateAfk(pi, ctx, "user_input");
    const afterReturn = await fire("tool_call", { toolName: "ask_user", input: { question: "Proceed?" } }, ctx);
    assert.equal(afterReturn, undefined);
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

  it("removes ask_user via setActiveTools on AFK activation", async () => {
    const cwd = makeTempDir("afk-1949-tools-remove-");
    tempDirs.push(cwd);
    const { pi, fire, getActiveTools } = makeFakePi(["read", "bash", "ask_user"]);
    registerAfkState(pi);
    withSubagentChildEnv(undefined, () => {
      registerAskUser(pi, () => {});
    });
    const { ctx } = makeCtx(cwd, "sess-tools-remove");
    await fire("session_start", { reason: "startup" }, ctx);

    assert.equal(getActiveTools().includes("ask_user"), true);

    await fire("input", { text: "/afk", source: "interactive" }, ctx);
    assert.equal(getActiveTools().includes("ask_user"), false);
  });

  it("restores ask_user via setActiveTools on AFK exit", async () => {
    const cwd = makeTempDir("afk-1949-tools-restore-");
    tempDirs.push(cwd);
    const { pi, fire, getActiveTools } = makeFakePi(["read", "bash", "ask_user"]);
    registerAfkState(pi);
    withSubagentChildEnv(undefined, () => {
      registerAskUser(pi, () => {});
    });
    const { ctx } = makeCtx(cwd, "sess-tools-restore");
    await fire("session_start", { reason: "startup" }, ctx);
    await fire("input", { text: "/afk", source: "interactive" }, ctx);
    assert.equal(getActiveTools().includes("ask_user"), false);

    await fire("input", { text: "I am back", source: "interactive" }, ctx);
    assert.equal(getActiveTools().includes("ask_user"), true);
  });

  it("removes ask_user on session_start when global AFK is already active", async () => {
    const cwd = makeTempDir("afk-1949-tools-cross-start-");
    tempDirs.push(cwd);
    const a = makeFakePi(["read", "ask_user"]);
    const b = makeFakePi(["read", "ask_user"]);
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const { ctx: ctxA } = makeCtx(cwd, "sess-tools-start-a");
    const { ctx: ctxB } = makeCtx(cwd, "sess-tools-start-b");

    await a.fire("session_start", { reason: "startup" }, ctxA);
    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA);
    assert.equal(a.getActiveTools().includes("ask_user"), false);

    // Tab B starts while global AFK is already active
    await b.fire("session_start", { reason: "startup" }, ctxB);
    assert.equal(b.getActiveTools().includes("ask_user"), false);
  });

  it("restores ask_user on cross-session global AFK return", async () => {
    const cwd = makeTempDir("afk-1949-tools-cross-return-");
    tempDirs.push(cwd);
    const a = makeFakePi(["read", "ask_user"]);
    const b = makeFakePi(["read", "ask_user"]);
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const { ctx: ctxA } = makeCtx(cwd, "sess-tools-ret-a");
    const { ctx: ctxB } = makeCtx(cwd, "sess-tools-ret-b");

    await a.fire("session_start", { reason: "startup" }, ctxA);
    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA);
    await b.fire("session_start", { reason: "startup" }, ctxB);
    assert.equal(b.getActiveTools().includes("ask_user"), false);

    // Human returns in Tab A — Tab B restores ask_user
    await a.fire("input", { text: "back", source: "interactive" }, ctxA);
    assert.equal(a.getActiveTools().includes("ask_user"), true);
    assert.equal(b.getActiveTools().includes("ask_user"), true);
  });

  it("does not enable ask_user on AFK exit if ask_user was not active before AFK", async () => {
    const cwd = makeTempDir("afk-1949-tools-absent-");
    tempDirs.push(cwd);
    const { pi, fire, getActiveTools } = makeFakePi(["read", "bash"]);
    registerAfkState(pi);
    const { ctx } = makeCtx(cwd, "sess-tools-absent");
    await fire("session_start", { reason: "startup" }, ctx);

    await fire("input", { text: "/afk --local", source: "interactive" }, ctx);
    assert.equal(getActiveTools().includes("ask_user"), false);

    await fire("input", { text: "done", source: "interactive" }, ctx);
    assert.equal(getActiveTools().includes("ask_user"), false);
  });

  it("keeps ask_user disabled when global AFK clears while --local AFK remains active", async () => {
    const cwd = makeTempDir("afk-1949-tools-local-stays-");
    tempDirs.push(cwd);
    const a = makeFakePi(["read", "ask_user"]);
    const b = makeFakePi(["read", "ask_user"]);
    registerAfkState(a.pi);
    registerAfkState(b.pi);
    const { ctx: ctxA } = makeCtx(cwd, "sess-local-a");
    const { ctx: ctxB } = makeCtx(cwd, "sess-local-b");
    await a.fire("session_start", { reason: "startup" }, ctxA);
    await b.fire("session_start", { reason: "startup" }, ctxB);

    await a.fire("input", { text: "/afk", source: "interactive" }, ctxA);
    await b.fire("input", { text: "/afk --local", source: "interactive" }, ctxB);
    assert.equal(b.getActiveTools().includes("ask_user"), false);

    // Clearing global AFK in Tab A must keep ask_user disabled in Tab B (--local still active)
    await a.fire("input", { text: "returned", source: "interactive" }, ctxA);
    assert.equal(a.getActiveTools().includes("ask_user"), true);
    assert.equal(b.getActiveTools().includes("ask_user"), false);

    // Messaging Tab B directly clears --local AFK and restores ask_user
    await b.fire("input", { text: "back in B", source: "interactive" }, ctxB);
    assert.equal(b.getActiveTools().includes("ask_user"), true);
  });
});

describe("Subagent-spawned PTY isolation from global ~/.pi/afk.json (#1949)", () => {
  it("always sets PI_AFK_READONLY_PRESENCE=1 in buildSubagentChildSpec for sync and async children", () => {
    const cwd = makeTempDir("afk-1949-spec-ro-");
    tempDirs.push(cwd);
    const agent = { systemPrompt: "Test" };

    const syncSpec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "e2e-test-executor",
      agent,
      task: "run pty test",
      cwd,
      persistSession: false,
    });
    const asyncSpec = buildSubagentChildSpec({
      mode: "async",
      agentName: "e2e-test-executor",
      agent,
      task: "run pty test",
      cwd,
      persistSession: false,
    });

    assert.equal(syncSpec.env[AFK_READONLY_PRESENCE_ENV], "1");
    assert.equal(asyncSpec.env[AFK_READONLY_PRESENCE_ENV], "1");
  });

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

  it("prevents read-only PTY pi from creating or overwriting global ~/.pi/afk.json on activity or /afk", async () => {
    const cwd = makeTempDir("afk-1949-pty-nowrite-");
    tempDirs.push(cwd);
    process.env[AFK_READONLY_PRESENCE_ENV] = "1";

    const { pi, fire } = makeFakePi(["read", "ask_user"]);
    registerAfkState(pi);
    const { ctx } = makeCtx(cwd, "pty-nowrite-sess");
    await fire("session_start", { reason: "startup" }, ctx);

    recordSharedHumanActivity(cwd);
    await fire("input", { text: "hello pty", source: "interactive" }, ctx);
    assert.equal(existsSync(isolatedAfkFile), false);

    // Running /afk inside the read-only PTY stays session-local without touching ~/.pi/afk.json
    await fire("input", { text: "/afk", source: "interactive" }, ctx);
    assert.equal(existsSync(isolatedAfkFile), false);
    assert.equal(getAfkState(ctx).afkActive, true);
    assert.equal(getAfkState(ctx).afkScope, "local");

    // Returning inside the PTY clears only its own local AFK, still never creating ~/.pi/afk.json
    await fire("input", { text: "resume pty", source: "interactive" }, ctx);
    assert.equal(existsSync(isolatedAfkFile), false);
    assert.equal(getAfkState(ctx).afkActive, false);
  });
});

describe("Subagent --local and global AFK state propagation (#1949)", () => {
  it("propagates parent --local AFK to child spec without touching global ~/.pi/afk.json", () => {
    const cwd = makeTempDir("afk-1949-prop-local-");
    tempDirs.push(cwd);
    const { pi } = makeFakePi();
    const { ctx } = makeCtx(cwd, "parent-local-sess");

    const localState = activateAfk(pi, ctx, "manual", undefined, { scope: "local" });
    assert.equal(existsSync(isolatedAfkFile), false);
    assert.equal(typeof localState.localStateFile, "string");
    assert.ok(localState.localStateFile && localState.localStateFile.length > 0);
    assert.equal(existsSync(localState.localStateFile), true);

    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      parentAfkState: localState,
    });

    assert.equal(spec.env[AFK_READONLY_PRESENCE_ENV], "1");
    assert.equal(spec.env[AFK_LOCAL_FILE_ENV], localState.localStateFile);
    assert.equal(spec.env[AFK_LOCAL_ACTIVE_ENV], "1");
    assert.equal(spec.env[AFK_LOCAL_REASON_ENV], "manual");
    assert.equal(spec.env[AFK_LOCAL_ACTIVATED_AT_ENV], String(localState.afkActivatedAt));
    assert.equal(existsSync(isolatedAfkFile), false);
  });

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

  it("forwards live parent --local and global AFK state from subagent tool to async spawns", async () => {
    const cwd = makeTempDir("afk-1949-subagent-async-");
    tempDirs.push(cwd);
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "agents", "worker.md"),
      "---\nname: worker\ndescription: test worker\ntools: read\n---\nWork.\n",
      "utf8",
    );

    const spawnedOpts: any[] = [];
    const { pi, tools } = makeFakePi();
    withSubagentChildEnv(undefined, () => {
      registerSubagentTool(
        pi,
        (_agent, _task, _cwd, _agents, opts) => {
          spawnedOpts.push(opts);
          return { id: `job-${spawnedOpts.length}` };
        },
        () => ({ killed: [], errors: [] }),
      );
    });
    const { ctx } = makeCtx(cwd, "parent-async-tool-sess");

    // 1. Parent in --local AFK -> async spawn receives local parentAfkState
    activateAfk(pi, ctx, "manual", undefined, { scope: "local" });
    await tools.get("subagent").execute(
      "call-1",
      { agent: "worker", task: "check", cwd, async: true, name: "check-local", taskId: "-1", confirmProjectAgents: false },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(spawnedOpts.length, 1);
    assert.equal(spawnedOpts[0]?.parentAfkState?.afkActive, true);
    assert.equal(spawnedOpts[0]?.parentAfkState?.afkScope, "local");

    // 2. Parent exits --local AFK -> subsequent spawn receives inactive parentAfkState
    deactivateAfk(pi, ctx, "user_input");
    await tools.get("subagent").execute(
      "call-2",
      { agent: "worker", task: "check", cwd, async: true, name: "check-inactive", taskId: "-1", confirmProjectAgents: false },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(spawnedOpts.length, 2);
    assert.equal(spawnedOpts[1]?.parentAfkState?.afkActive, false);
  });

  it("propagates PI_AFK_READONLY_PRESENCE and parent --local AFK into real sync child env via runSingleAgent", async () => {
    const cwd = makeTempDir("afk-1949-sync-child-env-");
    tempDirs.push(cwd);
    const script = join(cwd, "dump-afk-env.cjs");
    const outFile = join(cwd, "afk-env.json");
    writeFileSync(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
        ro: process.env.PI_AFK_READONLY_PRESENCE ?? null,
        localActive: process.env.PI_AFK_LOCAL_ACTIVE ?? null,
        localReason: process.env.PI_AFK_LOCAL_REASON ?? null,
      }));`,
      "utf8",
    );

    const prevArgv1 = process.argv[1];
    process.argv[1] = script;
    try {
      const agent = { name: "worker", source: "project" as const, systemPrompt: "" } as any;
      const res = await runSingleAgent(
        [agent],
        "worker",
        "check",
        cwd,
        undefined,
        undefined,
        undefined,
        () => ({ mode: "single", agentScope: "both", projectAgentsDir: null, results: [] }),
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        () => ({ afkActive: true, afkScope: "local", afkReason: "manual", afkActivatedAt: 1700000000999 }),
      );
      assert.equal(res.exitCode, 0);
      const observed = JSON.parse(readFileSync(outFile, "utf8"));
      assert.deepEqual(observed, {
        ro: "1",
        localActive: "1",
        localReason: "manual",
      });
    } finally {
      process.argv[1] = prevArgv1;
    }
  });

  it("strips subagent AFK propagation env vars in buildGuardedEnv", () => {
    const guarded = buildGuardedEnv({
      PATH: process.env.PATH,
      [AFK_READONLY_PRESENCE_ENV]: "1",
      [AFK_LOCAL_FILE_ENV]: "/tmp/local-afk.json",
      [AFK_LOCAL_ACTIVE_ENV]: "1",
      [AFK_LOCAL_REASON_ENV]: "manual",
      [AFK_LOCAL_ACTIVATED_AT_ENV]: "1700000000123",
    });

    assert.equal(AFK_READONLY_PRESENCE_ENV in guarded, false);
    assert.equal(AFK_LOCAL_FILE_ENV in guarded, false);
    assert.equal(AFK_LOCAL_ACTIVE_ENV in guarded, false);
    assert.equal(AFK_LOCAL_REASON_ENV in guarded, false);
    assert.equal(AFK_LOCAL_ACTIVATED_AT_ENV in guarded, false);
  });

  it("releases running subagent child from inherited --local AFK when parent deactivates", async () => {
    const cwd = makeTempDir("afk-1949-live-release-");
    tempDirs.push(cwd);
    const parent = makeFakePi(["read", "bash", "ask_user"]);
    const { ctx: parentCtx } = makeCtx(cwd, "parent-live-local-sess");

    const localState = activateAfk(parent.pi, parentCtx, "manual", undefined, { scope: "local" });
    assert.ok(localState.localStateFile);
    assert.equal(existsSync(localState.localStateFile), true);

    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      parentAfkState: localState,
    });

    process.env.PI_SUBAGENT_CHILD = "1";
    process.env[AFK_READONLY_PRESENCE_ENV] = spec.env[AFK_READONLY_PRESENCE_ENV];
    process.env[AFK_LOCAL_FILE_ENV] = spec.env[AFK_LOCAL_FILE_ENV];
    process.env[AFK_LOCAL_ACTIVE_ENV] = spec.env[AFK_LOCAL_ACTIVE_ENV];

    const child = makeFakePi(["read", "bash", "ask_user"]);
    child.pi.registerTool({ name: "ask_user" });
    registerAfkState(child.pi);
    registerEnforcement(child.pi, false);
    const { ctx: childCtx } = makeCtx(cwd, "child-live-local-sess", { hasUI: false, mode: "json" });
    await child.fire("session_start", { reason: "startup" }, childCtx);

    assert.equal(isAfkActive(childCtx), true);
    assert.equal(child.getActiveTools().includes("ask_user"), false);
    const blocked = await child.fire("tool_call", { toolName: "ask_user", input: { question: "Proceed?" } }, childCtx);
    assert.equal(blocked?.block, true);

    deactivateAfk(parent.pi, parentCtx, "user_input");

    assert.equal(existsSync(localState.localStateFile), false);
    assert.equal(isAfkActive(childCtx), false);
    const afterDecision = await child.fire(
      "tool_call",
      { toolName: "ask_user", input: { question: "Proceed now?" } },
      childCtx,
    );
    assert.equal(afterDecision, undefined);
    assert.equal(child.getActiveTools().includes("ask_user"), true);
    const nextTurn = await child.fire("before_agent_start", { prompt: "continue" }, childCtx);
    assert.equal(nextTurn, undefined);
  });

  it("unlinks parent --local AFK file when parent switches to global AFK", async () => {
    const cwd = makeTempDir("afk-1949-local-to-global-");
    tempDirs.push(cwd);
    const parent = makeFakePi(["read", "ask_user"]);
    const { ctx: parentCtx } = makeCtx(cwd, "parent-switch-global-sess");

    const localState = activateAfk(parent.pi, parentCtx, "manual", undefined, { scope: "local" });
    assert.ok(localState.localStateFile);
    assert.equal(existsSync(localState.localStateFile), true);

    const child = makeFakePi(["read", "ask_user"]);
    const { ctx: childCtx } = makeCtx(cwd, "child-switch-global-sess", { hasUI: false, mode: "json" });
    process.env.PI_SUBAGENT_CHILD = "1";
    process.env[AFK_READONLY_PRESENCE_ENV] = "1";
    process.env[AFK_LOCAL_FILE_ENV] = localState.localStateFile;
    process.env[AFK_LOCAL_ACTIVE_ENV] = "1";
    registerAfkState(child.pi);
    await child.fire("session_start", { reason: "startup" }, childCtx);
    assert.equal(isAfkActive(childCtx), true);

    // Switch parent process context back to host env before activating/clearing global AFK
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env[AFK_READONLY_PRESENCE_ENV];
    const globalState = activateAfk(parent.pi, parentCtx, "manual", undefined, { scope: "global" });
    assert.equal(globalState.afkScope, "global");
    assert.equal(existsSync(localState.localStateFile), false);

    deactivateAfk(parent.pi, parentCtx, "user_input");

    process.env.PI_SUBAGENT_CHILD = "1";
    process.env[AFK_READONLY_PRESENCE_ENV] = "1";
    assert.equal(isAfkActive(childCtx), false);
  });

  it("scrubs inherited PI_AFK_LOCAL_* env vars on child startup while keeping PI_AFK_READONLY_PRESENCE", () => {
    const cwd = makeTempDir("afk-1949-scrub-child-env-");
    tempDirs.push(cwd);
    const localFile = join(cwd, "parent-local-afk.json");
    writeGlobalAfkPresence(
      { version: 1, away: true, reason: "manual", activatedAt: 1700000000123, sourceSessionKey: "parent-scrub" },
      localFile,
    );

    process.env.PI_SUBAGENT_CHILD = "1";
    process.env[AFK_READONLY_PRESENCE_ENV] = "1";
    process.env[AFK_LOCAL_FILE_ENV] = localFile;
    process.env[AFK_LOCAL_ACTIVE_ENV] = "1";
    process.env[AFK_LOCAL_REASON_ENV] = "manual";
    process.env[AFK_LOCAL_ACTIVATED_AT_ENV] = "1700000000123";

    const child = makeFakePi(["read", "ask_user"]);
    const { ctx: childCtx } = makeCtx(cwd, "child-scrub-sess", { hasUI: false, mode: "json" });
    registerAfkState(child.pi);

    assert.equal(AFK_LOCAL_FILE_ENV in process.env, false);
    assert.equal(AFK_LOCAL_ACTIVE_ENV in process.env, false);
    assert.equal(AFK_LOCAL_REASON_ENV in process.env, false);
    assert.equal(AFK_LOCAL_ACTIVATED_AT_ENV in process.env, false);
    assert.equal(process.env[AFK_READONLY_PRESENCE_ENV], "1");
    assert.equal(getAfkState(childCtx).afkActive, true);

    rmSync(localFile, { force: true });
    assert.equal(getAfkState(childCtx).afkActive, false);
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
