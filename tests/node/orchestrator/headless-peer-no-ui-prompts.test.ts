/**
 * #1600 — Non-TUI / headless Pi sessions (rpc, print, json, sdk, supervised COMS peers,
 * subagent children) must NEVER emit blocking UI prompts or `pidash:ui-request` events
 * (which bridge to Discord), and must fail closed immediately with clear errors while
 * preserving all interactive TUI prompts unchanged.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.ts";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.ts";
import { registerSettingsTools } from "../../../extensions/orchestrator/settings-tools.ts";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.ts";
import { clearSettingsCache, getGlobalSettingsPath, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ambientSupervised = process.env.PI_COMS_SUPERVISED_PEER;
const ambientSubagentChild = process.env.PI_SUBAGENT_CHILD;

before(() => {
  delete process.env.PI_COMS_SUPERVISED_PEER;
  delete process.env.PI_SUBAGENT_CHILD;
});

after(() => {
  if (ambientSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
  else process.env.PI_COMS_SUPERVISED_PEER = ambientSupervised;
  if (ambientSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = ambientSubagentChild;
});

function createEnforcementHarness(opts: {
  globalSettings?: Record<string, unknown>;
  projectSettings?: Record<string, unknown>;
} = {}) {
  const cwd = makeTempDir("pi-headless-enf-cwd-");
  const globalDir = makeTempDir("pi-headless-enf-global-");
  const prevGlobal = getGlobalSettingsPath();
  const globalPath = join(globalDir, "pi-config-settings.json");
  writeFileSync(globalPath, JSON.stringify(opts.globalSettings ?? {}));
  setGlobalSettingsPath(globalPath);
  if (opts.projectSettings) {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify(opts.projectSettings));
  }
  clearSettingsCache();

  const hooks = new Map<string, Array<(...args: any[]) => any>>();
  const emitted: Array<{ channel: string; payload: unknown }> = [];
  const pi = {
    on: (name: string, fn: (...args: any[]) => any) => {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
    },
    registerTool: () => {},
    registerCommand: () => {},
    getAllTools: () => [
      {
        name: "fetch_content",
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      {
        name: "bash",
        annotations: { destructiveHint: true },
      },
    ],
    events: {
      emit: (channel: string, payload: unknown) => {
        emitted.push({ channel, payload });
      },
      on: () => () => {},
    },
  };

  registerEnforcement(pi as any, false);
  const toolCallHandlers = hooks.get("tool_call") ?? [];
  const runToolCall = async (event: any, ctx: any) => {
    for (const handler of toolCallHandlers) {
      const res = await handler(event, ctx);
      if (res) return res;
    }
    return undefined;
  };

  const cleanup = () => {
    setGlobalSettingsPath(prevGlobal);
    clearSettingsCache();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  };

  return { cwd, emitted, runToolCall, cleanup };
}

function spyUiCtx(cwd: string, overrides: { mode?: string; hasUI?: boolean } = {}) {
  let promptCalls = 0;
  const ctx = {
    cwd,
    hasUI: overrides.hasUI ?? true,
    ...(overrides.mode !== undefined ? { mode: overrides.mode } : {}),
    sessionManager: { getSessionId: () => "test-session-1600" },
    ui: {
      custom: async () => {
        promptCalls++;
        return "Yes — run once";
      },
      select: async () => {
        promptCalls++;
        return "Yes — run once";
      },
      confirm: async () => {
        promptCalls++;
        return true;
      },
      input: async () => {
        promptCalls++;
        return "answer";
      },
      notify: () => {},
      setWorkingMessage: () => {},
    },
  };
  return { ctx, getPromptCalls: () => promptCalls };
}

describe("enforcement fails closed with 0 UI/Discord prompts in all non-TUI sessions (#1600)", () => {
  for (const scenario of [
    { label: "headless --mode rpc (hasUI=true, unsupervised)", mode: "rpc", supervised: false },
    { label: "supervised COMS peer (--mode rpc + PI_COMS_SUPERVISED_PEER=1)", mode: "rpc", supervised: true },
    { label: "supervised COMS peer with omitted mode (PI_COMS_SUPERVISED_PEER=1)", mode: undefined, supervised: true },
    { label: "headless --mode print (hasUI=true)", mode: "print", supervised: false },
    { label: "headless --mode json (hasUI=true)", mode: "json", supervised: false },
    { label: "headless --mode sdk (hasUI=true)", mode: "sdk", supervised: false },
  ]) {
    it(`blocks dangerous bash commands immediately with 0 prompts under ${scenario.label}`, async () => {
      const prevSup = process.env.PI_COMS_SUPERVISED_PEER;
      if (scenario.supervised) process.env.PI_COMS_SUPERVISED_PEER = "1";
      else delete process.env.PI_COMS_SUPERVISED_PEER;

      const h = createEnforcementHarness();
      try {
        const { ctx, getPromptCalls } = spyUiCtx(h.cwd, { mode: scenario.mode, hasUI: true });
        for (const command of ["sudo ls /root", "rm -rf /etc/nonexistent-1600"]) {
          const decision = await h.runToolCall(
            { type: "tool_call", toolName: "bash", input: { command } },
            ctx,
          );
          assert.equal(decision?.block, true, `expected immediate block for "${command}"`);
          assert.match(decision?.reason ?? "", /blocked|no UI for confirmation/i);
        }
        assert.equal(getPromptCalls(), 0, "must never call ctx.ui.custom/select/confirm/input");
        assert.equal(
          h.emitted.filter((e) => e.channel === "pidash:ui-request").length,
          0,
          "must never emit pidash:ui-request",
        );
      } finally {
        h.cleanup();
        if (prevSup === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
        else process.env.PI_COMS_SUPERVISED_PEER = prevSup;
      }
    });
  }

  it("blocks restricted folder access immediately with 0 UI/Discord prompts on --mode rpc and supervised peers", async () => {
    const secretDir = makeTempDir("pi-headless-restricted-");
    const secretFile = join(secretDir, "token.txt");
    writeFileSync(secretFile, "secret");

    const h = createEnforcementHarness({
      globalSettings: { restricted_folders: [secretDir] },
    });
    const prevSup = process.env.PI_COMS_SUPERVISED_PEER;
    try {
      // Unsupervised --mode rpc
      delete process.env.PI_COMS_SUPERVISED_PEER;
      const rpc = spyUiCtx(h.cwd, { mode: "rpc", hasUI: true });
      const readDecision = await h.runToolCall(
        { type: "tool_call", toolName: "read", input: { path: secretFile } },
        rpc.ctx,
      );
      assert.equal(readDecision?.block, true);
      assert.match(readDecision?.reason ?? "", /headless\/non-TUI/i);
      assert.equal(rpc.getPromptCalls(), 0);

      // Supervised peer
      process.env.PI_COMS_SUPERVISED_PEER = "1";
      const sup = spyUiCtx(h.cwd, { mode: "rpc", hasUI: true });
      const bashDecision = await h.runToolCall(
        { type: "tool_call", toolName: "bash", input: { command: `cat ${secretFile}` } },
        sup.ctx,
      );
      assert.equal(bashDecision?.block, true);
      assert.match(bashDecision?.reason ?? "", /headless\/non-TUI/i);
      assert.equal(sup.getPromptCalls(), 0);

      assert.equal(h.emitted.filter((e) => e.channel === "pidash:ui-request").length, 0);
    } finally {
      h.cleanup();
      rmSync(secretDir, { recursive: true, force: true });
      if (prevSup === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevSup;
    }
  });

  it("blocks tool_permissions ask rules (tool-level and fetch_content host-level) with 0 prompts in --mode rpc", async () => {
    const h = createEnforcementHarness({
      globalSettings: {
        tool_permissions: {
          fetch_content: {
            "example.com": "ask",
          },
          custom_tool: "ask",
        },
      },
    });
    try {
      const { ctx, getPromptCalls } = spyUiCtx(h.cwd, { mode: "rpc", hasUI: true });

      const hostDecision = await h.runToolCall(
        { type: "tool_call", toolName: "fetch_content", input: { url: "https://example.com/page" } },
        ctx,
      );
      assert.equal(hostDecision?.block, true);
      assert.match(hostDecision?.reason ?? "", /headless\/non-UI/i);

      const toolDecision = await h.runToolCall(
        { type: "tool_call", toolName: "custom_tool", input: {} },
        ctx,
      );
      assert.equal(toolDecision?.block, true);
      assert.match(toolDecision?.reason ?? "", /headless\/non-UI/i);

      assert.equal(getPromptCalls(), 0);
      assert.equal(h.emitted.filter((e) => e.channel === "pidash:ui-request").length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("preserves interactive confirmation prompts in real TUI mode (mode='tui', hasUI=true)", async () => {
    const h = createEnforcementHarness();
    try {
      let selectRendered = false;
      const ctx = {
        cwd: h.cwd,
        hasUI: true,
        mode: "tui",
        sessionManager: { getSessionId: () => "test-tui-session-1600" },
        ui: {
          custom: async () => {
            selectRendered = true;
            return "No";
          },
          notify: () => {},
        },
      };
      const decision = await h.runToolCall(
        { type: "tool_call", toolName: "bash", input: { command: "sudo ls /root" } },
        ctx,
      );
      assert.equal(selectRendered, true, "interactive TUI must still open confirmation dialog");
      assert.equal(
        h.emitted.filter((e) => e.channel === "pidash:ui-request").length,
        1,
        "interactive TUI still bridges prompt to pidash",
      );
      assert.equal(decision?.block, true);
      assert.match(decision?.reason ?? "", /Blocked by user/i);
    } finally {
      h.cleanup();
    }
  });
});

describe("subagent, settings_set, and ask_user fail closed in headless/non-TUI sessions (#1600)", () => {
  it("subagent tool blocks project-local agents with 0 prompts in --mode rpc and supervised peers", async () => {
    const cwd = makeTempDir("pi-headless-subagent-");
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "agents", "local-proj-agent.md"),
      "---\nname: local-proj-agent\ndescription: project local\ntools: read\n---\nBody.\n",
    );

    const emitted: Array<{ channel: string; payload: unknown }> = [];
    let toolDef: any = null;
    const pi = {
      registerTool: (t: any) => { toolDef = t; },
      on: () => {},
      events: {
        emit: (channel: string, payload: unknown) => { emitted.push({ channel, payload }); },
        on: () => () => {},
      },
    };
    let spawns = 0;
    registerSubagentTool(
      pi as any,
      () => {
        spawns++;
        return { id: "j1" };
      },
      () => ({ killed: [], errors: [] }),
    );
    assert.ok(toolDef, "subagent tool registered");

    const prevSup = process.env.PI_COMS_SUPERVISED_PEER;
    try {
      // Unsupervised --mode rpc
      delete process.env.PI_COMS_SUPERVISED_PEER;
      const rpc = spyUiCtx(cwd, { mode: "rpc", hasUI: true });
      const rpcRes = await toolDef.execute(
        "call-1",
        { agent: "local-proj-agent", task: "do work", cwd, estimatedSeconds: 5 },
        new AbortController().signal,
        undefined,
        rpc.ctx,
      );
      assert.equal(rpcRes.isError, true);
      assert.match(rpcRes.content[0].text, /project-local agents.*headless\/non-TUI/i);
      assert.doesNotMatch(rpcRes.content[0].text, /confirmProjectAgents/i);
      assert.equal(rpc.getPromptCalls(), 0);
      assert.equal(spawns, 0);

      // Supervised peer
      process.env.PI_COMS_SUPERVISED_PEER = "1";
      const sup = spyUiCtx(cwd, { mode: "rpc", hasUI: true });
      const supRes = await toolDef.execute(
        "call-2",
        { agent: "local-proj-agent", task: "do work", cwd, estimatedSeconds: 5 },
        new AbortController().signal,
        undefined,
        sup.ctx,
      );
      assert.equal(supRes.isError, true);
      assert.equal(sup.getPromptCalls(), 0);
      assert.equal(spawns, 0);
      assert.equal(emitted.filter((e) => e.channel === "pidash:ui-request").length, 0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      if (prevSup === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevSup;
    }
  });

  it("settings_set refuses immediately when PI_COMS_SUPERVISED_PEER=1 even if ctx.mode is omitted", async () => {
    const cwd = makeTempDir("pi-headless-settings-");
    const tools = new Map<string, any>();
    const pi = {
      registerTool: (t: any) => tools.set(t.name, t),
      events: { emit: () => {}, on: () => () => {} },
    };
    registerSettingsTools(pi as any);
    const settingsSet = tools.get("settings_set");
    assert.ok(settingsSet);

    const prevSup = process.env.PI_COMS_SUPERVISED_PEER;
    try {
      process.env.PI_COMS_SUPERVISED_PEER = "1";
      const { ctx, getPromptCalls } = spyUiCtx(cwd, { hasUI: true });
      const res = await settingsSet.execute(
        "call-settings",
        { action: "set", key: "dco", scope: "project", value: true },
        new AbortController().signal,
        undefined,
        ctx,
      );
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /local interactive terminal UI/i);
      assert.equal(getPromptCalls(), 0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      if (prevSup === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevSup;
    }
  });

  it("ask_user blocks immediately with 0 UI/Discord prompts under --mode rpc and PI_SUBAGENT_CHILD=1", async () => {
    const cwd = makeTempDir("pi-headless-ask-");
    const emitted: Array<{ channel: string; payload: unknown }> = [];
    let askTool: any = null;
    let notifyCalls = 0;
    const pi = {
      registerTool: (t: any) => { askTool = t; },
      events: {
        emit: (channel: string, payload: unknown) => { emitted.push({ channel, payload }); },
        on: () => () => {},
      },
    };
    registerAskUser(pi as any, () => { notifyCalls++; });
    assert.ok(askTool);

    const prevChild = process.env.PI_SUBAGENT_CHILD;
    try {
      const rpc = spyUiCtx(cwd, { mode: "rpc", hasUI: true });
      const rpcRes = await askTool.execute("call-rpc", { question: "Approve?" }, new AbortController().signal, undefined, rpc.ctx);
      assert.equal(rpcRes.isError, true);
      assert.equal(rpc.getPromptCalls(), 0);

      process.env.PI_SUBAGENT_CHILD = "1";
      const sub = spyUiCtx(cwd, { mode: "tui", hasUI: true });
      const subRes = await askTool.execute("call-sub", { question: "Approve?" }, new AbortController().signal, undefined, sub.ctx);
      assert.equal(subRes.isError, true);
      assert.equal(sub.getPromptCalls(), 0);

      assert.equal(notifyCalls, 0);
      assert.equal(emitted.filter((e) => e.channel === "pidash:ui-request").length, 0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevChild;
    }
  });
});
