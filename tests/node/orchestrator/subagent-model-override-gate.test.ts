/**
 * Code-enforced subagent model-override gate (issue #1875).
 *
 * Each test verifies one focused behavior across single, parallel (`tasks[]`),
 * and `chain[]` modes (sync/async), interactive `bridgedUi.select` outcomes,
 * session grant lifecycle/LRU bounds, AFK deferral, abort handling, and
 * headless fail-closed enforcement.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { activateAfk, resetAllAfkStates } from "../../../extensions/orchestrator/afk-state.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import {
  addSubagentModelOverrideSessionGrant,
  clearSubagentModelOverrideSessionGrants,
  detectSubagentModelOverrideConflict,
  hasSubagentModelOverrideSessionGrant,
  listSubagentModelOverrideSessionGrants,
} from "../../../extensions/orchestrator/resolve-agent-model.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { publishTaskStore, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface SpawnRecord {
  agent: string;
  task: string;
  cwd: string;
  options: any;
}

interface SelectCall {
  title: string;
  options: string[];
  dialogOpts?: Record<string, unknown>;
}

const ARGV_ECHO_CHILD_SCRIPT = `
const args = process.argv.slice(2);
process.stdout.write(
  JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ argv: args }) }] },
  }) + "\\n",
);
process.exit(0);
`;

function createHarness(opts: {
  settings?: Record<string, unknown>;
  hasUI?: boolean;
  mode?: "tui" | "rpc" | "print" | "json";
  sessionId?: string | null;
  parentModel?: { id: string; provider: string };
  selectAnswers?: Array<string | undefined>;
  selectImpl?: (
    title: string,
    options: string[],
    dialogOpts?: Record<string, unknown>,
  ) => Promise<string | undefined>;
  registerEnforcementCmds?: boolean;
} = {}) {
  const cwd = makeTempDir("subagent-model-gate-");
  const globalTmp = makeTempDir("subagent-model-gate-global-");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "pi-config-settings.json"),
    JSON.stringify({
      sync_agent_max_seconds: 60,
      ...(opts.settings ?? {}),
    }),
    "utf-8",
  );
  writeFileSync(join(globalTmp, "pi-config-settings.json"), "{}", "utf-8");
  setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
  clearSettingsCache();

  const childScript = join(cwd, "child.cjs");
  writeFileSync(childScript, ARGV_ECHO_CHILD_SCRIPT, "utf-8");
  const prevArgv1 = process.argv[1];
  process.argv[1] = childScript;

  const spawns: SpawnRecord[] = [];
  const selectCalls: SelectCall[] = [];
  const notifications: Array<{ message: string; level?: string }> = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> | void }>();
  const answerQueue = [...(opts.selectAnswers ?? [])];
  let tool: any;

  const pi: any = {
    registerTool(def: any) {
      if (def.name === "subagent") tool = def;
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    on(event: string, fn: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    sendMessage() {},
    events: { on() {}, emit() {} },
  };

  withSubagentChildEnv(undefined, () => {
    registerSubagentTool(
      pi,
      (agent: string, task: string, spawnCwd: string, _agents: any[], options?: any) => {
        const id = `job-${spawns.length + 1}`;
        spawns.push({ agent, task, cwd: spawnCwd, options });
        return { id, model: options?.explicit?.model ?? "configured" };
      },
      () => ({ killed: [], errors: [] }),
    );
    if (opts.registerEnforcementCmds) {
      registerEnforcement(pi, false);
    }
  });

  const sessionId = opts.sessionId === undefined ? `sess-${Math.random().toString(36).slice(2, 8)}` : opts.sessionId;
  const hasUI = opts.hasUI ?? (opts.mode === undefined || opts.mode === "tui");
  const ctx: any = {
    cwd,
    hasUI,
    mode: opts.mode,
    model: opts.parentModel ?? { id: "claude-sonnet-4-5", provider: "anthropic" },
    ui: {
      theme: { fg: (_: string, v: string) => v, bold: (v: string) => v },
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
      setWorkingMessage() {},
      setStatus() {},
      confirm: async () => true,
      select: async (title: string, options: string[], dialogOpts?: Record<string, unknown>) => {
        selectCalls.push({ title, options, dialogOpts });
        if (opts.selectImpl) return opts.selectImpl(title, options, dialogOpts);
        return answerQueue.length > 0 ? answerQueue.shift() : undefined;
      },
    },
    sessionManager: {
      getCwd: () => cwd,
      getSessionId: () => sessionId ?? undefined,
    },
  };

  return {
    cwd,
    ctx,
    pi,
    spawns,
    selectCalls,
    notifications,
    sessionId,
    commands,
    pushAnswer: (...answers: Array<string | undefined>) => answerQueue.push(...answers),
    emit: (eventName: string, event: any, overrideCtx?: any) => {
      for (const fn of handlers.get(eventName) ?? []) {
        fn(event, overrideCtx ?? ctx);
      }
    },
    run: (params: Record<string, unknown>, signal?: AbortSignal) =>
      tool.execute(
        "call-1",
        { confirmProjectAgents: false, ...params },
        signal ?? new AbortController().signal,
        undefined,
        ctx,
      ),
    restore() {
      process.argv[1] = prevArgv1;
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(globalTmp, { recursive: true, force: true });
    },
  };
}

function parseChildArgv(result: any): string[] {
  const parsed = JSON.parse(result.content[0].text);
  return parsed.argv as string[];
}

function flagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

describe("subagent model-override gate (#1875)", () => {
  afterEach(() => {
    clearSubagentModelOverrideSessionGrants();
    resetSessionBridge({ all: true });
    resetAllAfkStates();
  });

  it("passes through with zero prompts when model is omitted", async () => {
    const h = createHarness({
      hasUI: false,
      mode: "rpc",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
    });
    publishTaskStore(() => ({ get: () => undefined }), h.sessionId ?? undefined);
    try {
      const res = await h.run({ agent: "test-runner", task: "run tests", cwd: h.cwd, async: true, name: "t1", taskId: "-1" });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.selectCalls.length, 0);
    } finally {
      h.restore();
    }
  });

  it("passes through when agent has no non-null provider/model override", async () => {
    const h = createHarness({
      hasUI: false,
      mode: "rpc",
      settings: {
        agent_overrides: {
          worker: { provider: null, model: null },
          scout: { thinking: "high" },
        },
      },
    });
    publishTaskStore(() => ({ get: () => undefined }), h.sessionId ?? undefined);
    try {
      const rNull = await h.run({ agent: "worker", task: "work", cwd: h.cwd, async: true, name: "t1", taskId: "-1", model: "google/gemini-2.5-pro" });
      const rThinking = await h.run({ agent: "scout", task: "scan", cwd: h.cwd, async: true, name: "t2", taskId: "-1", model: "google/gemini-2.5-pro" });
      const rMissing = await h.run({ agent: "debugger", task: "debug", cwd: h.cwd, async: true, name: "t3", taskId: "-1", model: "google/gemini-2.5-pro" });
      assert.notEqual(rNull.isError, true);
      assert.notEqual(rThinking.isError, true);
      assert.notEqual(rMissing.isError, true);
      assert.equal(h.spawns.length, 3);
      assert.equal(h.selectCalls.length, 0);
    } finally {
      h.restore();
    }
  });

  it("passes through when explicit model matches configured agent_overrides", async () => {
    const h = createHarness({
      hasUI: false,
      mode: "rpc",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
    });
    publishTaskStore(() => ({ get: () => undefined }), h.sessionId ?? undefined);
    try {
      const rFull = await h.run({ agent: "test-runner", task: "run", cwd: h.cwd, async: true, name: "t1", taskId: "-1", model: "anthropic/claude-haiku-4-5" });
      const rBare = await h.run({ agent: "test-runner", task: "run", cwd: h.cwd, async: true, name: "t2", taskId: "-1", model: "claude-haiku-4-5" });
      assert.notEqual(rFull.isError, true);
      assert.notEqual(rBare.isError, true);
      assert.equal(h.spawns.length, 2);
      assert.equal(h.selectCalls.length, 0);
    } finally {
      h.restore();
    }
  });

  it("detects model-only mismatch when provider is inherited from agent_overrides", () => {
    const tmp = makeTempDir("subagent-conflict-model-");
    const globalTmp = makeTempDir("subagent-conflict-model-global-");
    mkdirSync(join(tmp, ".pi"), { recursive: true });
    writeFileSync(
      join(tmp, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        agent_overrides: { "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" } },
      }),
      "utf-8",
    );
    writeFileSync(join(globalTmp, "pi-config-settings.json"), "{}", "utf-8");
    setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
    clearSettingsCache();
    try {
      const conflict = detectSubagentModelOverrideConflict(
        "test-runner",
        {},
        "claude-sonnet-4-5",
        "anthropic",
        tmp,
        { model: "claude-opus-4-6" },
      );
      assert.ok(conflict);
      assert.equal(conflict.configuredLabel, "anthropic/claude-haiku-4-5");
      assert.equal(conflict.requestedLabel, "anthropic/claude-opus-4-6");
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(tmp, { recursive: true, force: true });
      rmSync(globalTmp, { recursive: true, force: true });
    }
  });

  it("detects provider-only mismatch when explicit provider differs from agent_overrides", () => {
    const tmp = makeTempDir("subagent-conflict-provider-");
    const globalTmp = makeTempDir("subagent-conflict-provider-global-");
    mkdirSync(join(tmp, ".pi"), { recursive: true });
    writeFileSync(
      join(tmp, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        agent_overrides: { "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" } },
      }),
      "utf-8",
    );
    writeFileSync(join(globalTmp, "pi-config-settings.json"), "{}", "utf-8");
    setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
    clearSettingsCache();
    try {
      const conflict = detectSubagentModelOverrideConflict(
        "test-runner",
        {},
        "claude-sonnet-4-5",
        "anthropic",
        tmp,
        { provider: "google", model: "claude-haiku-4-5" },
      );
      assert.ok(conflict);
      assert.equal(conflict.requestedLabel, "google/claude-haiku-4-5");
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(tmp, { recursive: true, force: true });
      rmSync(globalTmp, { recursive: true, force: true });
    }
  });

  it("interactive Allow once permits one call without caching a session grant", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow once", "Allow once"],
    });
    try {
      const r1 = await h.run({
        agent: "test-runner",
        task: "run tests",
        cwd: h.cwd,
        estimatedSeconds: 5,
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(r1.isError, true);
      const argv1 = parseChildArgv(r1);
      assert.equal(flagValue(argv1, "--provider"), "google");
      assert.equal(flagValue(argv1, "--model"), "gemini-2.5-pro");
      assert.equal(h.selectCalls.length, 1);
      assert.match(h.selectCalls[0].title, /test-runner/);
      assert.match(h.selectCalls[0].title, /anthropic\/claude-haiku-4-5/);
      assert.match(h.selectCalls[0].title, /google\/gemini-2\.5-pro/);
      assert.deepEqual(h.selectCalls[0].options, [
        "Allow once",
        "Allow for this session",
        "Use configured override instead",
        "Deny",
      ]);
      assert.equal(h.selectCalls[0].dialogOpts?.blockedKind, "permission");

      const r2 = await h.run({
        agent: "test-runner",
        task: "run again",
        cwd: h.cwd,
        async: true,
        name: "t2",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(r2.isError, true);
      assert.equal(h.selectCalls.length, 2);
      assert.deepEqual(h.spawns[0].options.explicit, { provider: "google", model: "gemini-2.5-pro" });
    } finally {
      h.restore();
    }
  });

  it("interactive Allow for this session caches grants strictly per (agent, provider/model)", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
          "git-expert": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow for this session"],
    });
    try {
      const r1 = await h.run({
        agent: "test-runner",
        task: "t1",
        cwd: h.cwd,
        async: true,
        name: "t1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(r1.isError, true);
      assert.equal(h.selectCalls.length, 1);

      // Repeat for same (agent, requested model) skips prompt
      const r2 = await h.run({
        agent: "test-runner",
        task: "t2",
        cwd: h.cwd,
        async: true,
        name: "t2",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(r2.isError, true);
      assert.equal(h.selectCalls.length, 1);

      // Different agent still prompts
      h.pushAnswer("Deny");
      const rDiffAgent = await h.run({
        agent: "git-expert",
        task: "t3",
        cwd: h.cwd,
        async: true,
        name: "t3",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(rDiffAgent.isError, true);
      assert.equal(h.selectCalls.length, 2);

      // Different requested model for same agent still prompts
      h.pushAnswer("Deny");
      const rDiffModel = await h.run({
        agent: "test-runner",
        task: "t4",
        cwd: h.cwd,
        async: true,
        name: "t4",
        taskId: "-1",
        model: "openai/gpt-4o",
      });
      assert.equal(rDiffModel.isError, true);
      assert.equal(h.selectCalls.length, 3);
    } finally {
      h.restore();
    }
  });

  it("clears session grants on /forget-approvals while preserving them for /forget-approvals persistent", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      registerEnforcementCmds: true,
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow for this session"],
    });
    try {
      await h.run({
        agent: "test-runner",
        task: "t1",
        cwd: h.cwd,
        async: true,
        name: "t1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(listSubagentModelOverrideSessionGrants(h.sessionId).length, 1);

      const forgetCmd = h.commands.get("forget-approvals");
      assert.ok(forgetCmd);

      await forgetCmd.handler("persistent", h.ctx);
      assert.equal(listSubagentModelOverrideSessionGrants(h.sessionId).length, 1);

      await forgetCmd.handler("", h.ctx);
      assert.equal(listSubagentModelOverrideSessionGrants(h.sessionId).length, 0);
      assert.ok(h.notifications.some((n) => /Cleared 1 session approval/.test(n.message)));

      h.pushAnswer("Allow once");
      const rAfterForget = await h.run({
        agent: "test-runner",
        task: "t2",
        cwd: h.cwd,
        async: true,
        name: "t2",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(rAfterForget.isError, true);
      assert.equal(h.selectCalls.length, 2);
    } finally {
      h.restore();
    }
  });

  it("preserves session grants across reload lifecycle events", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow for this session"],
    });
    try {
      await h.run({
        agent: "test-runner",
        task: "t1",
        cwd: h.cwd,
        async: true,
        name: "t1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(h.selectCalls.length, 1);

      h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
      h.emit("session_start", { type: "session_start", reason: "reload" });
      const rReload = await h.run({
        agent: "test-runner",
        task: "t2",
        cwd: h.cwd,
        async: true,
        name: "t2",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(rReload.isError, true);
      assert.equal(h.selectCalls.length, 1);
    } finally {
      h.restore();
    }
  });

  it("clears session grants on session switch (reason=new)", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow for this session", "Allow once"],
    });
    try {
      await h.run({
        agent: "test-runner",
        task: "t1",
        cwd: h.cwd,
        async: true,
        name: "t1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      h.emit("session_start", { type: "session_start", reason: "new" });
      await h.run({
        agent: "test-runner",
        task: "t2",
        cwd: h.cwd,
        async: true,
        name: "t2",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(h.selectCalls.length, 2);
    } finally {
      h.restore();
    }
  });

  it("clears session grants on non-reload session shutdown", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow for this session", "Allow once"],
    });
    try {
      await h.run({
        agent: "test-runner",
        task: "t1",
        cwd: h.cwd,
        async: true,
        name: "t1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
      await h.run({
        agent: "test-runner",
        task: "t2",
        cwd: h.cwd,
        async: true,
        name: "t2",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(h.selectCalls.length, 2);
    } finally {
      h.restore();
    }
  });

  it("omits Allow for this session from prompt options when session ID is missing", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      sessionId: null,
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow once"],
    });
    try {
      const res = await h.run({
        agent: "test-runner",
        task: "t1",
        cwd: h.cwd,
        async: true,
        name: "t1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(res.isError, true);
      assert.deepEqual(h.selectCalls[0].options, [
        "Allow once",
        "Use configured override instead",
        "Deny",
      ]);
    } finally {
      h.restore();
    }
  });

  it("evicts the oldest session grant bucket when the 64-session cap is exceeded", () => {
    for (let i = 1; i <= 64; i++) {
      assert.equal(
        addSubagentModelOverrideSessionGrant(`sess-cap-${i}`, "test-runner", "google", "gemini-2.5-pro"),
        true,
      );
    }
    assert.equal(hasSubagentModelOverrideSessionGrant("sess-cap-1", "test-runner", "google", "gemini-2.5-pro"), true);

    assert.equal(
      addSubagentModelOverrideSessionGrant("sess-cap-65", "test-runner", "google", "gemini-2.5-pro"),
      true,
    );
    assert.equal(hasSubagentModelOverrideSessionGrant("sess-cap-1", "test-runner", "google", "gemini-2.5-pro"), false);
    assert.equal(hasSubagentModelOverrideSessionGrant("sess-cap-2", "test-runner", "google", "gemini-2.5-pro"), true);
    assert.equal(hasSubagentModelOverrideSessionGrant("sess-cap-65", "test-runner", "google", "gemini-2.5-pro"), true);
  });

  it("refreshes session LRU recency on write so updated oldest session survives eviction", () => {
    for (let i = 1; i <= 64; i++) {
      addSubagentModelOverrideSessionGrant(`sess-lru-${i}`, "test-runner", "google", "gemini-2.5-pro");
    }
    // Refresh sess-lru-1 by writing a second grant to it
    addSubagentModelOverrideSessionGrant("sess-lru-1", "git-expert", "openai", "gpt-4o");
    // Adding a 65th session must evict sess-lru-2, keeping sess-lru-1 intact
    addSubagentModelOverrideSessionGrant("sess-lru-65", "test-runner", "google", "gemini-2.5-pro");

    assert.equal(hasSubagentModelOverrideSessionGrant("sess-lru-1", "test-runner", "google", "gemini-2.5-pro"), true);
    assert.equal(hasSubagentModelOverrideSessionGrant("sess-lru-1", "git-expert", "openai", "gpt-4o"), true);
    assert.equal(hasSubagentModelOverrideSessionGrant("sess-lru-2", "test-runner", "google", "gemini-2.5-pro"), false);
    assert.equal(hasSubagentModelOverrideSessionGrant("sess-lru-65", "test-runner", "google", "gemini-2.5-pro"), true);
  });

  it("interactive Use configured override instead strips explicit override in sync single mode", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Use configured override instead"],
    });
    try {
      const rSync = await h.run({
        agent: "test-runner",
        task: "sync",
        cwd: h.cwd,
        estimatedSeconds: 5,
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(rSync.isError, true);
      const argv = parseChildArgv(rSync);
      assert.equal(flagValue(argv, "--provider"), "anthropic");
      assert.equal(flagValue(argv, "--model"), "claude-haiku-4-5");
    } finally {
      h.restore();
    }
  });

  it("interactive Use configured override instead strips explicit override in async single mode", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Use configured override instead"],
    });
    try {
      const rAsync = await h.run({
        agent: "test-runner",
        task: "async",
        cwd: h.cwd,
        async: true,
        name: "a1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(rAsync.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].options.explicit, undefined);
    } finally {
      h.restore();
    }
  });

  it("interactive Deny returns isError without spawning", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Deny"],
    });
    try {
      const res = await h.run({
        agent: "test-runner",
        task: "run",
        cwd: h.cwd,
        async: true,
        name: "d1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /Denied:.*test-runner.*anthropic\/claude-haiku-4-5/i);
      assert.equal(h.spawns.length, 0);
    } finally {
      h.restore();
    }
  });

  it("Escape cancellation (undefined select result) returns isError without spawning", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: [undefined],
    });
    try {
      const res = await h.run({
        agent: "test-runner",
        task: "run",
        cwd: h.cwd,
        async: true,
        name: "d2",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
    } finally {
      h.restore();
    }
  });

  it("refuses to spawn or persist a session grant if aborted while the approval dialog is open", async () => {
    const ac = new AbortController();
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectImpl: async () => {
        ac.abort();
        return "Allow for this session";
      },
    });
    try {
      const res = await h.run(
        {
          agent: "test-runner",
          task: "run sync",
          cwd: h.cwd,
          estimatedSeconds: 5,
          model: "google/gemini-2.5-pro",
        },
        ac.signal,
      );
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /aborted while awaiting model-override approval/i);
      assert.equal(h.spawns.length, 0);
      assert.equal(listSubagentModelOverrideSessionGrants(h.sessionId).length, 0);
    } finally {
      h.restore();
    }
  });

  it("defers cleanly via buildAfkDeferredApprovalNote when AFK mode is active", async () => {
    const afkTmp = makeTempDir("subagent-afk-");
    const prevAfkFile = process.env.PI_AFK_FILE;
    process.env.PI_AFK_FILE = join(afkTmp, "afk.json");
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow once"],
    });
    try {
      activateAfk(h.pi, h.ctx, "manual", undefined, { scope: "local" });
      const res = await h.run({
        agent: "test-runner",
        task: "run",
        cwd: h.cwd,
        async: true,
        name: "afk1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /AFK mode is active/i);
      assert.equal(h.selectCalls.length, 0);
      assert.equal(h.spawns.length, 0);
    } finally {
      if (prevAfkFile === undefined) delete process.env.PI_AFK_FILE;
      else process.env.PI_AFK_FILE = prevAfkFile;
      h.restore();
      rmSync(afkTmp, { recursive: true, force: true });
    }
  });

  it("fails closed in headless RPC mode without prompting", async () => {
    const h = createHarness({
      hasUI: false,
      mode: "rpc",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
    });
    try {
      const res = await h.run({
        agent: "test-runner",
        task: "run",
        cwd: h.cwd,
        async: true,
        name: "h1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /agent_overrides\["test-runner"\]/);
      assert.match(res.content[0].text, /interactive TUI approval/i);
      assert.match(res.content[0].text, /Omit `model`/);
      assert.equal(h.spawns.length, 0);
    } finally {
      h.restore();
    }
  });

  it("fails closed in supervised COMS peer sessions even when hasUI is true", async () => {
    const prevComs = process.env.PI_COMS_SUPERVISED_PEER;
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow once"],
    });
    try {
      const res = await h.run({
        agent: "test-runner",
        task: "run",
        cwd: h.cwd,
        estimatedSeconds: 5,
        model: "google/gemini-2.5-pro",
      });
      assert.equal(res.isError, true);
      assert.equal(h.selectCalls.length, 0);
      assert.equal(h.spawns.length, 0);
    } finally {
      if (prevComs === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevComs;
      h.restore();
    }
  });

  it("fails closed in headless print mode for multi-conflict tasks[] batches", async () => {
    const h = createHarness({
      hasUI: false,
      mode: "print",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
          "git-expert": { provider: "openai", model: "gpt-4o-mini" },
        },
      },
    });
    try {
      const res = await h.run({
        async: true,
        model: "google/gemini-2.5-pro",
        tasks: [
          { agent: "test-runner", task: "t1", cwd: h.cwd, name: "tr", taskId: "-1" },
          { agent: "git-expert", task: "t2", cwd: h.cwd, name: "ge", taskId: "-1" },
        ],
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /test-runner/);
      assert.match(res.content[0].text, /git-expert/);
      assert.equal(h.spawns.length, 0);
    } finally {
      h.restore();
    }
  });

  it("fails closed in headless print mode for conflicting chain[] steps", async () => {
    const h = createHarness({
      hasUI: false,
      mode: "print",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
    });
    try {
      const res = await h.run({
        async: true,
        model: "google/gemini-2.5-pro",
        chain: [
          { agent: "scout", task: "s1", cwd: h.cwd, estimatedSeconds: 5, taskId: "-1" },
          { agent: "test-runner", task: "s2", cwd: h.cwd, estimatedSeconds: 5, taskId: "-1" },
        ],
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /agent_overrides\["test-runner"\]/);
      assert.equal(h.spawns.length, 0);
    } finally {
      h.restore();
    }
  });

  it("strips only the conflicting task override in async parallel tasks[] on Use configured override instead", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Use configured override instead"],
    });
    try {
      const res = await h.run({
        async: true,
        model: "google/gemini-2.5-pro",
        tasks: [
          { agent: "test-runner", task: "t1", cwd: h.cwd, name: "tr", taskId: "-1" },
          { agent: "scout", task: "t2", cwd: h.cwd, name: "sc", taskId: "-1" },
        ],
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 2);
      assert.equal(h.spawns[0].agent, "test-runner");
      assert.equal(h.spawns[0].options.explicit, undefined);
      assert.equal(h.spawns[1].agent, "scout");
      assert.deepEqual(h.spawns[1].options.explicit, { provider: "google", model: "gemini-2.5-pro" });
    } finally {
      h.restore();
    }
  });

  it("strips only the conflicting per-task model override in sync parallel tasks[]", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Use configured override instead"],
    });
    try {
      const res = await h.run({
        tasks: [
          { agent: "test-runner", task: "t1", cwd: h.cwd, estimatedSeconds: 5, model: "openai/gpt-4o" },
          { agent: "scout", task: "t2", cwd: h.cwd, estimatedSeconds: 5, model: "google/gemini-2.5-pro" },
        ],
      });
      assert.notEqual(res.isError, true);
      const trArgv = JSON.parse(res.details.results[0].messages[0].content[0].text).argv as string[];
      const scArgv = JSON.parse(res.details.results[1].messages[0].content[0].text).argv as string[];
      assert.equal(flagValue(trArgv, "--provider"), "anthropic");
      assert.equal(flagValue(trArgv, "--model"), "claude-haiku-4-5");
      assert.equal(flagValue(scArgv, "--provider"), "google");
      assert.equal(flagValue(scArgv, "--model"), "gemini-2.5-pro");
    } finally {
      h.restore();
    }
  });

  it("aborts an entire parallel tasks[] batch with zero spawns on Deny", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Deny"],
    });
    try {
      const res = await h.run({
        async: true,
        tasks: [
          { agent: "scout", task: "ok", cwd: h.cwd, name: "sc", taskId: "-1" },
          { agent: "test-runner", task: "conflict", cwd: h.cwd, name: "tr", taskId: "-1", model: "openai/gpt-4o" },
        ],
      });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
    } finally {
      h.restore();
    }
  });

  it("strips only the conflicting per-step cwd override in async chain[] on Use configured override instead", async () => {
    const step2Cwd = makeTempDir("subagent-chain-async-step2-");
    mkdirSync(join(step2Cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(step2Cwd, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        agent_overrides: { "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" } },
      }),
      "utf-8",
    );
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      selectAnswers: ["Use configured override instead"],
    });
    try {
      const res = await h.run({
        async: true,
        model: "google/gemini-2.5-pro",
        chain: [
          { agent: "scout", task: "step 1", cwd: h.cwd, estimatedSeconds: 5, taskId: "-1" },
          { agent: "test-runner", task: "step 2 {previous}", cwd: step2Cwd, estimatedSeconds: 5, taskId: "-1" },
        ],
      });
      assert.notEqual(res.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].agent, "scout");
      assert.deepEqual(h.spawns[0].options.explicit, { provider: "google", model: "gemini-2.5-pro" });

      h.spawns[0].options.onComplete({ text: "step1-done", isError: false });
      assert.equal(h.spawns.length, 2);
      assert.equal(h.spawns[1].agent, "test-runner");
      assert.equal(h.spawns[1].options.explicit, undefined);
    } finally {
      h.restore();
      rmSync(step2Cwd, { recursive: true, force: true });
    }
  });

  it("strips only the conflicting per-step cwd override in sync chain[] on Use configured override instead", async () => {
    const step2Cwd = makeTempDir("subagent-chain-sync-step2-");
    mkdirSync(join(step2Cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(step2Cwd, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        agent_overrides: { "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" } },
      }),
      "utf-8",
    );
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      selectAnswers: ["Use configured override instead"],
    });
    try {
      const res = await h.run({
        model: "google/gemini-2.5-pro",
        chain: [
          { agent: "scout", task: "step 1", cwd: h.cwd, estimatedSeconds: 5 },
          { agent: "test-runner", task: "step 2 {previous}", cwd: step2Cwd, estimatedSeconds: 5 },
        ],
      });
      assert.notEqual(res.isError, true);
      const step1Argv = JSON.parse(res.details.results[0].messages[0].content[0].text).argv as string[];
      const step2Argv = JSON.parse(res.details.results[1].messages[0].content[0].text).argv as string[];
      assert.equal(flagValue(step1Argv, "--provider"), "google");
      assert.equal(flagValue(step1Argv, "--model"), "gemini-2.5-pro");
      assert.equal(flagValue(step2Argv, "--provider"), "anthropic");
      assert.equal(flagValue(step2Argv, "--model"), "claude-haiku-4-5");
    } finally {
      h.restore();
      rmSync(step2Cwd, { recursive: true, force: true });
    }
  });

  it("aborts chain[] before step 1 spawns on Deny", async () => {
    const step2Cwd = makeTempDir("subagent-chain-deny-step2-");
    mkdirSync(join(step2Cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(step2Cwd, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        agent_overrides: { "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" } },
      }),
      "utf-8",
    );
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      selectAnswers: ["Deny"],
    });
    try {
      const res = await h.run({
        async: true,
        model: "google/gemini-2.5-pro",
        chain: [
          { agent: "scout", task: "step 1", cwd: h.cwd, estimatedSeconds: 5, taskId: "-1" },
          { agent: "test-runner", task: "step 2", cwd: step2Cwd, estimatedSeconds: 5, taskId: "-1" },
        ],
      });
      assert.equal(res.isError, true);
      assert.equal(h.spawns.length, 0);
    } finally {
      h.restore();
      rmSync(step2Cwd, { recursive: true, force: true });
    }
  });
});
