/**
 * Code-enforced subagent model-override gate (issue #1875).
 *
 * Verifies pre-dispatch gating across single, parallel (`tasks[]`), and `chain[]`
 * (sync & async), interactive `bridgedUi.select` outcomes (Allow once, Allow for
 * this session + `/forget-approvals` & session reset/switch clearing, Use configured
 * override instead, Deny, AFK deferral), zero false positives, and headless fail-closed.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { activateAfk, resetAllAfkStates } from "../../../extensions/orchestrator/afk-state.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import {
  clearSubagentModelOverrideSessionGrants,
  detectSubagentModelOverrideConflict,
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
  sessionId?: string;
  parentModel?: { id: string; provider: string };
  selectAnswers?: Array<string | undefined>;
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

  const sessionId = opts.sessionId ?? `sess-${Math.random().toString(36).slice(2, 8)}`;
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
        return answerQueue.length > 0 ? answerQueue.shift() : undefined;
      },
    },
    sessionManager: {
      getCwd: () => cwd,
      getSessionId: () => sessionId,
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

  it("passes through with zero prompts when model is omitted, agent has no non-null override, or explicit matches configured override", async () => {
    const h = createHarness({
      hasUI: false,
      mode: "rpc",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
          worker: { provider: null, model: null },
          scout: { thinking: "high" },
        },
      },
    });
    publishTaskStore(() => ({ get: () => undefined }), h.sessionId);
    try {
      // 1. Omitted model with configured override -> pass through
      const r1 = await h.run({ agent: "test-runner", task: "run tests", cwd: h.cwd, async: true, name: "t1", taskId: "-1" });
      assert.notEqual(r1.isError, true);

      // 2. Explicit model on agent with null override -> pass through
      const r2 = await h.run({ agent: "worker", task: "work", cwd: h.cwd, async: true, name: "t2", taskId: "-1", model: "google/gemini-2.5-pro" });
      assert.notEqual(r2.isError, true);

      // 3. Explicit model on agent with thinking-only override -> pass through
      const r3 = await h.run({ agent: "scout", task: "scan", cwd: h.cwd, async: true, name: "t3", taskId: "-1", model: "google/gemini-2.5-pro" });
      assert.notEqual(r3.isError, true);

      // 4. Explicit model on agent with no agent_overrides entry -> pass through
      const r4 = await h.run({ agent: "debugger", task: "debug", cwd: h.cwd, async: true, name: "t4", taskId: "-1", model: "google/gemini-2.5-pro" });
      assert.notEqual(r4.isError, true);

      // 5. Matching provider/model -> pass through
      const r5 = await h.run({ agent: "test-runner", task: "run tests", cwd: h.cwd, async: true, name: "t5", taskId: "-1", model: "anthropic/claude-haiku-4-5" });
      assert.notEqual(r5.isError, true);

      // 6. Matching bare model (inherits configured provider) -> pass through
      const r6 = await h.run({ agent: "test-runner", task: "run tests", cwd: h.cwd, async: true, name: "t6", taskId: "-1", model: "claude-haiku-4-5" });
      assert.notEqual(r6.isError, true);

      assert.equal(h.spawns.length, 6);
      assert.equal(h.selectCalls.length, 0);
    } finally {
      h.restore();
    }
  });

  it("detectSubagentModelOverrideConflict detects provider-only and model-only mismatches accurately", () => {
    const tmp = makeTempDir("subagent-conflict-detect-");
    const globalTmp = makeTempDir("subagent-conflict-detect-global-");
    mkdirSync(join(tmp, ".pi"), { recursive: true });
    writeFileSync(
      join(tmp, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
          "model-only": { model: "claude-haiku-4-5" },
        },
      }),
      "utf-8",
    );
    writeFileSync(join(globalTmp, "pi-config-settings.json"), "{}", "utf-8");
    setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
    clearSettingsCache();
    try {
      const sameProviderDiffModel = detectSubagentModelOverrideConflict(
        "test-runner",
        {},
        "claude-sonnet-4-5",
        "anthropic",
        tmp,
        { model: "claude-opus-4-6" },
      );
      assert.ok(sameProviderDiffModel);
      assert.equal(sameProviderDiffModel.configuredLabel, "anthropic/claude-haiku-4-5");
      assert.equal(sameProviderDiffModel.requestedLabel, "anthropic/claude-opus-4-6");

      const diffProviderSameModel = detectSubagentModelOverrideConflict(
        "test-runner",
        {},
        "claude-sonnet-4-5",
        "anthropic",
        tmp,
        { provider: "google", model: "claude-haiku-4-5" },
      );
      assert.ok(diffProviderSameModel);
      assert.equal(diffProviderSameModel.requestedLabel, "google/claude-haiku-4-5");

      const modelOnlySame = detectSubagentModelOverrideConflict(
        "model-only",
        {},
        "claude-sonnet-4-5",
        "anthropic",
        tmp,
        { provider: "anthropic", model: "claude-haiku-4-5" },
      );
      assert.equal(modelOnlySame, null);
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(tmp, { recursive: true, force: true });
      rmSync(globalTmp, { recursive: true, force: true });
    }
  });

  it("interactive Allow once uses requested model for this call only and re-prompts next call", async () => {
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

      // Second call must prompt again (no session grant saved)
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

  it("interactive Allow for this session caches per (agent, provider/model) and clears on /forget-approvals", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      registerEnforcementCmds: true,
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
          "git-expert": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Allow for this session"],
    });
    try {
      // First call grants session approval for (test-runner, google/gemini-2.5-pro)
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
      assert.equal(listSubagentModelOverrideSessionGrants(h.sessionId).length, 1);

      // Second call for same (agent, requested model) skips prompt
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

      // /forget-approvals persistent must NOT clear session grant
      const forgetCmd = h.commands.get("forget-approvals");
      assert.ok(forgetCmd);
      await forgetCmd.handler("persistent", h.ctx);
      assert.equal(listSubagentModelOverrideSessionGrants(h.sessionId).length, 1);

      // /forget-approvals (default "all") clears the session grant
      await forgetCmd.handler("", h.ctx);
      assert.equal(listSubagentModelOverrideSessionGrants(h.sessionId).length, 0);
      assert.ok(h.notifications.some((n) => /Cleared 1 session approval/.test(n.message)));

      // Next call prompts again
      h.pushAnswer("Allow once");
      const rAfterForget = await h.run({
        agent: "test-runner",
        task: "t5",
        cwd: h.cwd,
        async: true,
        name: "t5",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.notEqual(rAfterForget.isError, true);
      assert.equal(h.selectCalls.length, 4);
    } finally {
      h.restore();
    }
  });

  it("preserves session grants across reload and clears them on session reset/switch/shutdown", async () => {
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

      // Reload preserves session grant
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

      // Session switch ("new") clears session grant
      h.emit("session_start", { type: "session_start", reason: "new" });
      h.pushAnswer("Allow for this session");
      await h.run({
        agent: "test-runner",
        task: "t3",
        cwd: h.cwd,
        async: true,
        name: "t3",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(h.selectCalls.length, 2);

      // Non-reload session_shutdown clears session grant
      h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
      h.pushAnswer("Allow once");
      await h.run({
        agent: "test-runner",
        task: "t4",
        cwd: h.cwd,
        async: true,
        name: "t4",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(h.selectCalls.length, 3);
    } finally {
      h.restore();
    }
  });

  it("interactive Use configured override instead strips explicit override for single sync and async calls", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Use configured override instead", "Use configured override instead"],
    });
    try {
      // Sync single: child argv uses configured anthropic/claude-haiku-4-5, NOT google/gemini-2.5-pro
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

      // Async single: explicit stripped to undefined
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

  it("interactive Deny and Escape cancellation return isError without spawning", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Deny", undefined],
    });
    try {
      const rDeny = await h.run({
        agent: "test-runner",
        task: "run",
        cwd: h.cwd,
        async: true,
        name: "d1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(rDeny.isError, true);
      assert.match(rDeny.content[0].text, /Denied:.*test-runner.*anthropic\/claude-haiku-4-5/i);
      assert.equal(h.spawns.length, 0);

      const rEsc = await h.run({
        agent: "test-runner",
        task: "run",
        cwd: h.cwd,
        async: true,
        name: "d2",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(rEsc.isError, true);
      assert.equal(h.spawns.length, 0);
    } finally {
      h.restore();
    }
  });

  it("defers cleanly when AFK mode is active via buildAfkDeferredApprovalNote without prompting or spawning", async () => {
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

  it("fails closed in headless/non-TUI sessions (hasUI=false, rpc/print, supervised COMS peer)", async () => {
    // 1. hasUI: false / mode: rpc
    const hRpc = createHarness({
      hasUI: false,
      mode: "rpc",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
    });
    try {
      const res = await hRpc.run({
        agent: "test-runner",
        task: "run",
        cwd: hRpc.cwd,
        async: true,
        name: "h1",
        taskId: "-1",
        model: "google/gemini-2.5-pro",
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /agent_overrides\["test-runner"\]/);
      assert.match(res.content[0].text, /interactive TUI approval/i);
      assert.match(res.content[0].text, /Omit `model`/);
      assert.equal(hRpc.spawns.length, 0);
    } finally {
      hRpc.restore();
    }

    // 2. Supervised COMS peer env forces non-TUI even if hasUI is true
    const prevComs = process.env.PI_COMS_SUPERVISED_PEER;
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    const hComs = createHarness({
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
      const res = await hComs.run({
        agent: "test-runner",
        task: "run",
        cwd: hComs.cwd,
        estimatedSeconds: 5,
        model: "google/gemini-2.5-pro",
      });
      assert.equal(res.isError, true);
      assert.equal(hComs.selectCalls.length, 0);
      assert.equal(hComs.spawns.length, 0);
    } finally {
      if (prevComs === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevComs;
      hComs.restore();
    }

    // 3. Headless multi-conflict in tasks[] and chain[] fails closed with zero spawns
    const hMulti = createHarness({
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
      const rTasks = await hMulti.run({
        async: true,
        model: "google/gemini-2.5-pro",
        tasks: [
          { agent: "test-runner", task: "t1", cwd: hMulti.cwd, name: "tr", taskId: "-1" },
          { agent: "git-expert", task: "t2", cwd: hMulti.cwd, name: "ge", taskId: "-1" },
        ],
      });
      assert.equal(rTasks.isError, true);
      assert.match(rTasks.content[0].text, /test-runner/);
      assert.match(rTasks.content[0].text, /git-expert/);
      assert.equal(hMulti.spawns.length, 0);

      const rChain = await hMulti.run({
        async: true,
        model: "google/gemini-2.5-pro",
        chain: [
          { agent: "scout", task: "s1", cwd: hMulti.cwd, estimatedSeconds: 5, taskId: "-1" },
          { agent: "test-runner", task: "s2", cwd: hMulti.cwd, estimatedSeconds: 5, taskId: "-1" },
        ],
      });
      assert.equal(rChain.isError, true);
      assert.match(rChain.content[0].text, /agent_overrides\["test-runner"\]/);
      assert.equal(hMulti.spawns.length, 0);
    } finally {
      hMulti.restore();
    }
  });

  it("gates parallel tasks[] (sync & async): Use configured override strips only conflicting task; Deny aborts batch", async () => {
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      settings: {
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
      selectAnswers: ["Use configured override instead", "Use configured override instead", "Deny"],
    });
    try {
      // Async parallel: test-runner conflicts, scout does not -> only test-runner stripped
      const rAsync = await h.run({
        async: true,
        model: "google/gemini-2.5-pro",
        tasks: [
          { agent: "test-runner", task: "t1", cwd: h.cwd, name: "tr", taskId: "-1" },
          { agent: "scout", task: "t2", cwd: h.cwd, name: "sc", taskId: "-1" },
        ],
      });
      assert.notEqual(rAsync.isError, true);
      assert.equal(h.spawns.length, 2);
      assert.equal(h.spawns[0].agent, "test-runner");
      assert.equal(h.spawns[0].options.explicit, undefined);
      assert.equal(h.spawns[1].agent, "scout");
      assert.deepEqual(h.spawns[1].options.explicit, { provider: "google", model: "gemini-2.5-pro" });

      // Sync parallel with per-task model override: test-runner gets configured override, scout keeps explicit
      const rSync = await h.run({
        tasks: [
          { agent: "test-runner", task: "t1", cwd: h.cwd, estimatedSeconds: 5, model: "openai/gpt-4o" },
          { agent: "scout", task: "t2", cwd: h.cwd, estimatedSeconds: 5, model: "google/gemini-2.5-pro" },
        ],
      });
      assert.notEqual(rSync.isError, true);
      const trArgv = JSON.parse(rSync.details.results[0].messages[0].content[0].text).argv as string[];
      const scArgv = JSON.parse(rSync.details.results[1].messages[0].content[0].text).argv as string[];
      assert.equal(flagValue(trArgv, "--provider"), "anthropic");
      assert.equal(flagValue(trArgv, "--model"), "claude-haiku-4-5");
      assert.equal(flagValue(scArgv, "--provider"), "google");
      assert.equal(flagValue(scArgv, "--model"), "gemini-2.5-pro");

      // Deny aborts entire parallel batch (zero new spawns)
      const before = h.spawns.length;
      const rDeny = await h.run({
        async: true,
        tasks: [
          { agent: "scout", task: "ok", cwd: h.cwd, name: "sc2", taskId: "-1" },
          { agent: "test-runner", task: "conflict", cwd: h.cwd, name: "tr2", taskId: "-1", model: "openai/gpt-4o" },
        ],
      });
      assert.equal(rDeny.isError, true);
      assert.equal(h.spawns.length, before);
    } finally {
      h.restore();
    }
  });

  it("gates chain[] (sync & async, including per-step cwd): strips only conflicting step and blocks on Deny/headless", async () => {
    const step2Cwd = makeTempDir("subagent-chain-step2-");
    mkdirSync(join(step2Cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(step2Cwd, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        agent_overrides: {
          "test-runner": { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      }),
      "utf-8",
    );
    const h = createHarness({
      hasUI: true,
      mode: "tui",
      selectAnswers: ["Use configured override instead", "Use configured override instead", "Deny"],
    });
    try {
      // Async chain: step 1 (scout, h.cwd, no override) keeps explicit; step 2 (test-runner, step2Cwd, override) stripped!
      const rAsync = await h.run({
        async: true,
        model: "google/gemini-2.5-pro",
        chain: [
          { agent: "scout", task: "step 1", cwd: h.cwd, estimatedSeconds: 5, taskId: "-1" },
          { agent: "test-runner", task: "step 2 {previous}", cwd: step2Cwd, estimatedSeconds: 5, taskId: "-1" },
        ],
      });
      assert.notEqual(rAsync.isError, true);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.spawns[0].agent, "scout");
      assert.deepEqual(h.spawns[0].options.explicit, { provider: "google", model: "gemini-2.5-pro" });
      // Trigger step 1 completion -> step 2 spawns with explicit === undefined (uses configured override!)
      h.spawns[0].options.onComplete({ text: "step1-done", isError: false });
      assert.equal(h.spawns.length, 2);
      assert.equal(h.spawns[1].agent, "test-runner");
      assert.equal(h.spawns[1].options.explicit, undefined);

      // Sync chain: step 1 gets google/gemini-2.5-pro, step 2 gets anthropic/claude-haiku-4-5
      const rSync = await h.run({
        model: "google/gemini-2.5-pro",
        chain: [
          { agent: "scout", task: "step 1", cwd: h.cwd, estimatedSeconds: 5 },
          { agent: "test-runner", task: "step 2 {previous}", cwd: step2Cwd, estimatedSeconds: 5 },
        ],
      });
      assert.notEqual(rSync.isError, true);
      const step1Argv = JSON.parse(rSync.details.results[0].messages[0].content[0].text).argv as string[];
      const step2Argv = JSON.parse(rSync.details.results[1].messages[0].content[0].text).argv as string[];
      assert.equal(flagValue(step1Argv, "--provider"), "google");
      assert.equal(flagValue(step1Argv, "--model"), "gemini-2.5-pro");
      assert.equal(flagValue(step2Argv, "--provider"), "anthropic");
      assert.equal(flagValue(step2Argv, "--model"), "claude-haiku-4-5");

      // Deny aborts before step 1 spawns
      const before = h.spawns.length;
      const rDeny = await h.run({
        async: true,
        model: "google/gemini-2.5-pro",
        chain: [
          { agent: "scout", task: "step 1", cwd: h.cwd, estimatedSeconds: 5, taskId: "-1" },
          { agent: "test-runner", task: "step 2", cwd: step2Cwd, estimatedSeconds: 5, taskId: "-1" },
        ],
      });
      assert.equal(rDeny.isError, true);
      assert.equal(h.spawns.length, before);
    } finally {
      h.restore();
      rmSync(step2Cwd, { recursive: true, force: true });
    }
  });
});
