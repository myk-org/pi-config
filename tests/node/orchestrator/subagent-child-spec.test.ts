/**
 * Unit tests for #1279 (buildSubagentChildSpec, SETTINGS_KEY_NAMES),
 * #1284 (renderMultiAgentResults for chain & parallel), and #1288 (formatElapsedDuration & /status).
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "../../../extensions/orchestrator/agents.js";
import { CODEMODE_TOOL_NAME } from "../../../extensions/orchestrator/codemode-activation.js";
import { buildSubagentChildSpec, SETTINGS_KEY_NAMES } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { clearSettingsCache, setGlobalSettingsPath, SETTINGS_KEYS } from "../../../extensions/orchestrator/project-settings.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { registerStatus } from "../../../extensions/orchestrator/status.js";
import { formatCronSchedule } from "../../../extensions/orchestrator/cron-status-format.js";
import { formatElapsedDuration } from "../../../extensions/orchestrator/utils.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const tempDirs: string[] = [];
const mockTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

describe("buildSubagentChildSpec, multi-agent rendering & /status formatting (#1279, #1284, #1288)", () => {
  let cwd: string, globalTmp: string;

  beforeEach(() => {
    clearSettingsCache();
    cwd = makeTempDir("child-spec-");
    globalTmp = makeTempDir("child-spec-global-");
    tempDirs.push(cwd, globalTmp);
    setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("builds sync & async child specs with conditional prompts, JITI isolation, and --agent-dir precedence", () => {
    assert.deepEqual([...SETTINGS_KEY_NAMES], Object.keys(SETTINGS_KEYS));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }), "utf-8");
    clearSettingsCache();

    const syncSpec = buildSubagentChildSpec({
      mode: "sync", agentName: "worker",
      agent: { model: "claude-sonnet-4", provider: "anthropic", tools: ["read", "bash"], systemPrompt: "H\n{{IF:dco}}DCO_ENABLED{{/IF}}" },
      task: "check", cwd, persistSession: false,
    });
    assert.deepEqual(syncSpec.args.slice(0, 4), ["--mode", "json", "-p", "--no-session"]);
    assert.ok(!syncSpec.args.includes("-nc") && !syncSpec.args.includes("--session-id"));
    assert.match(syncSpec.resolvedPrompt, /DCO_ENABLED/);
    assert.equal(syncSpec.env.PI_SUBAGENT_CHILD, "1");
    assert.equal(syncSpec.env.PI_MODEL, "claude-sonnet-4");

    const asyncSpec = buildSubagentChildSpec({
      mode: "async", agentName: "code-reviewer-quality", agent: { systemPrompt: "Review" }, task: "diff", cwd,
      persistSession: true, parentModelId: "gemini-2.5-pro", parentProvider: "google", parentSessionId: "s1",
      extraEnv: { PI_REVIEW_BASE_BRANCH: "main" },
    });
    assert.deepEqual(asyncSpec.args.slice(0, 4), ["--mode", "json", "-p", "-nc"]);
    assert.ok(!asyncSpec.args.includes("--no-session"));
    assert.match(asyncSpec.args[asyncSpec.args.indexOf("--session-id") + 1], /^async-code-reviewer-quality-/);
    assert.equal(asyncSpec.env.JITI_CACHE, "false");
    assert.equal(asyncSpec.env.JITI_FS_CACHE, "false");
    assert.equal(asyncSpec.env.PI_REVIEW_BASE_BRANCH, "main");

    // --agent-dir propagation & precedence over env
    const prev = process.env.PI_CODING_AGENT_DIR;
    try {
      delete process.env.PI_CODING_AGENT_DIR;
      assert.equal("PI_CODING_AGENT_DIR" in buildSubagentChildSpec({ mode: "sync", agentName: "w", agent: { systemPrompt: "" }, task: "t", cwd, persistSession: false, argv: [] }).env, false);
      assert.equal(buildSubagentChildSpec({ mode: "sync", agentName: "w", agent: { systemPrompt: "" }, task: "t", cwd, persistSession: false, argv: ["--agent-dir", "/custom/sync"] }).env.PI_CODING_AGENT_DIR, "/custom/sync");
      process.env.PI_CODING_AGENT_DIR = "/env/agent";
      assert.equal(buildSubagentChildSpec({ mode: "async", agentName: "w", agent: { systemPrompt: "" }, task: "t", cwd, persistSession: false, argv: ["--agent-dir=/cli/agent"] }).env.PI_CODING_AGENT_DIR, "/cli/agent");
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });

  it("renders collapsed/expanded chain and running/partial-failed parallel multi-agent results", () => {
    let tool: any;
    withSubagentChildEnv(undefined, () => {
      registerSubagentTool({ registerTool: (d: any) => { tool = d; }, on() {}, events: { on() {}, emit() {} } } as any, () => ({ id: "m" }), () => ({ killed: [], errors: [] }));
    });
    const mk = (agent: string, exitCode: number, step?: number) => ({
      agent, agentSource: "package" as const, task: `do ${agent}`, exitCode,
      messages: exitCode === -1 ? [] : [{ role: "assistant", content: [{ type: "text", text: `out ${agent}` }] }],
      stderr: "", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, contextTokens: 150, turns: 1 }, durationMs: 2000, step,
    });

    const chainCol = tool.renderResult({ content: [{ type: "text", text: "done" }], details: { mode: "chain", agentScope: "both", projectAgentsDir: null, results: [mk("scout", 0, 1), mk("worker", 0, 2)] } }, { expanded: false }, mockTheme, { state: {} }).render(120).join("\n");
    assert.match(chainCol, /chain 2\/2 steps.*Step 1: scout ✓.*Step 2: worker ✓.*Total:/s);

    const chainExp = tool.renderResult({ content: [{ type: "text", text: "done" }], details: { mode: "chain", agentScope: "both", projectAgentsDir: null, results: [mk("scout", 0, 1)] } }, { expanded: true }, mockTheme, { state: {} }).render(120).join("\n");
    assert.match(chainExp, /Task: do scout.*out scout/s);

    const parRun = tool.renderResult({ content: [{ type: "text", text: "run" }], details: { mode: "parallel", agentScope: "both", projectAgentsDir: null, results: [mk("scout", 0), mk("worker", -1)] } }, { expanded: false }, mockTheme, { state: {} }).render(120).join("\n");
    assert.match(parRun, /parallel 1\/2 done, 1 running.*worker ⏳/s);
    assert.doesNotMatch(parRun, /Total:/);

    const parMix = tool.renderResult({ content: [{ type: "text", text: "done" }], details: { mode: "parallel", agentScope: "both", projectAgentsDir: null, results: [mk("scout", 0), mk("worker", 1)] } }, { expanded: false }, mockTheme, { state: {} }).render(120).join("\n");
    assert.match(parMix, /◐ parallel 1\/2 tasks.*worker ✗.*Total:/s);
  });

  it("formats elapsed durations, precise cron schedules, and /status output", async () => {
    assert.equal(formatElapsedDuration(0), "0s");
    assert.equal(formatElapsedDuration(192_000), "3m12s");
    assert.equal(formatElapsedDuration(3_900_000), "1h5m");
    assert.equal(formatCronSchedule({ intervalMs: 45_000 }, { preciseIntervals: true }), "every 45s");
    assert.equal(formatCronSchedule({ intervalMs: 120_000 }, { preciseIntervals: true }), "every 2m");
    assert.equal(formatCronSchedule({ intervalMs: 3_900_000 }, { preciseIntervals: true }), "every 1h5m");

    let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
    const now = Date.now();
    registerStatus(
      { registerCommand: (n: string, o: any) => { if (n === "status") handler = o.handler; }, registerTool() {} } as any,
      false,
      () => [{ id: "1", agent: "worker", task: "do work", status: "running", startedAt: now - 125_000 }],
      () => [
        { id: "c1", scope: "session", description: "90s check", task: "c", intervalMs: 90_000, createdAt: now } as any,
        { id: "c2", scope: "session", description: "morning", task: "c", atHour: 9, atMinute: 5, createdAt: now } as any,
      ],
    );
    let notified = "";
    await handler!("", { hasUI: true, cwd: process.cwd(), ui: { notify: (m: string) => { notified = m; } } });
    assert.match(notified, /worker — 2m5s — do work/);
    assert.match(notified, /session:c1 every 1m30s — 90s check/);
    assert.match(notified, /session:c2 at 09:05 — morning/);
  });
});

describe("buildSubagentChildSpec always-on codemode (#1808)", () => {
  let cwd: string, globalTmp: string;

  beforeEach(() => {
    clearSettingsCache();
    cwd = makeTempDir("child-spec-codemode-");
    globalTmp = makeTempDir("child-spec-codemode-global-");
    tempDirs.push(cwd, globalTmp);
    setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ trail_enable: false }), "utf-8");
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function extractToolsFlag(args: readonly string[]): string[] | null {
    const idx = args.indexOf("--tools");
    if (idx === -1) return null;
    return (args[idx + 1] ?? "").split(",").filter(Boolean);
  }

  it("includes codemode in --tools for sync subagents with non-empty tools", () => {
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "ts-expert",
      agent: { tools: ["read", "write", "edit", "bash"], systemPrompt: "TS" },
      task: "fix bug",
      cwd,
      persistSession: false,
    });
    assert.deepEqual(extractToolsFlag(spec.args), ["read", "write", "edit", "bash", CODEMODE_TOOL_NAME]);
  });

  it("includes codemode in --tools for async subagents with non-empty tools", () => {
    const spec = buildSubagentChildSpec({
      mode: "async",
      agentName: "python-expert",
      agent: { tools: ["read", "write", "edit", "bash"], systemPrompt: "Py" },
      task: "refactor",
      cwd,
      persistSession: false,
    });
    assert.deepEqual(extractToolsFlag(spec.args), ["read", "write", "edit", "bash", CODEMODE_TOOL_NAME]);
  });

  it("includes codemode in --tools for cron worker spawned from bundled worker agent", () => {
    const repoRoot = join(import.meta.dirname, "../../..");
    const worker = discoverAgents(repoRoot, "user").agents.find((a) => a.name === "worker");
    assert.ok(worker, "bundled worker agent must be discoverable");
    const spec = buildSubagentChildSpec({
      mode: "async",
      agentName: "worker",
      agent: worker,
      task: "check open PRs",
      cwd,
      persistSession: false,
      displayName: "Cron: PR check",
    });
    const tools = extractToolsFlag(spec.args);
    assert.ok(tools, "worker spec must emit --tools");
    assert.ok(tools.includes(CODEMODE_TOOL_NAME), "cron worker must include codemode");
    assert.ok(tools.includes("read") && tools.includes("write") && tools.includes("edit") && tools.includes("bash"));
  });

  it("includes codemode for read-only specialists without adding write or edit", () => {
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "reviewer",
      agent: { tools: ["read", "bash"], systemPrompt: "Review only" },
      task: "audit diff",
      cwd,
      persistSession: false,
    });
    const tools = extractToolsFlag(spec.args);
    assert.deepEqual(tools, ["read", "bash", CODEMODE_TOOL_NAME]);
    assert.equal(tools.includes("write"), false);
    assert.equal(tools.includes("edit"), false);
  });

  it("deduplicates codemode when a custom agent already lists it", () => {
    const declared = ["read", CODEMODE_TOOL_NAME, "bash"];
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "custom-agent",
      agent: { tools: declared, systemPrompt: "Custom" },
      task: "inspect",
      cwd,
      persistSession: false,
    });
    const tools = extractToolsFlag(spec.args);
    assert.deepEqual(tools, ["read", CODEMODE_TOOL_NAME, "bash"]);
    assert.equal(tools.filter((t) => t === CODEMODE_TOOL_NAME).length, 1);
  });

  it("does not mutate the caller's agent.tools array when appending codemode", () => {
    const declared = ["read", "bash"];
    buildSubagentChildSpec({
      mode: "sync",
      agentName: "custom-agent",
      agent: { tools: declared, systemPrompt: "Custom" },
      task: "inspect",
      cwd,
      persistSession: false,
    });
    assert.deepEqual(declared, ["read", "bash"]);
  });

  it("omits --tools when agent.tools is undefined", () => {
    const undefSpec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "unrestricted",
      agent: { tools: undefined, systemPrompt: "All tools" },
      task: "work",
      cwd,
      persistSession: false,
    });
    assert.equal(extractToolsFlag(undefSpec.args), null);
  });

  it("omits --tools when agent.tools is empty", () => {
    const emptySpec = buildSubagentChildSpec({
      mode: "async",
      agentName: "empty-list",
      agent: { tools: [], systemPrompt: "All tools" },
      task: "work",
      cwd,
      persistSession: false,
    });
    assert.equal(extractToolsFlag(emptySpec.args), null);
  });

  it("activates codemode for read-only specialists in a real Pi AgentSession while keeping write/edit uncallable", async () => {
    const agentDir = makeTempDir("child-spec-pi-ro-");
    tempDirs.push(agentDir);
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [createCodemodeExtension()],
    });
    await loader.reload();

    const readOnlySpec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "scout",
      agent: { tools: ["read", "bash"], systemPrompt: "Read only" },
      task: "scan",
      cwd,
      persistSession: false,
    });
    const readOnlyTools = extractToolsFlag(readOnlySpec.args)!;
    const { session: readOnlySession } = await createAgentSession({
      cwd,
      tools: readOnlyTools,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(),
      settingsManager,
    });
    try {
      const active = readOnlySession.getActiveToolNames();
      const callable = readOnlySession.getCallableToolNames();
      assert.ok(active.includes(CODEMODE_TOOL_NAME), "read-only session must activate codemode");
      assert.ok(callable.includes("read") && callable.includes("bash"));
      assert.equal(active.includes("write"), false, "write must not be active for read-only specialist");
      assert.equal(active.includes("edit"), false, "edit must not be active for read-only specialist");
      assert.equal(callable.includes("write"), false, "write must stay uncallable inside codemode");
      assert.equal(callable.includes("edit"), false, "edit must stay uncallable inside codemode");
    } finally {
      readOnlySession.dispose();
    }
  });

  it("activates codemode for worker in a real Pi AgentSession with zero MCP servers configured", async () => {
    const agentDir = makeTempDir("child-spec-pi-worker-");
    tempDirs.push(agentDir);
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [createCodemodeExtension()],
    });
    await loader.reload();

    const workerSpec = buildSubagentChildSpec({
      mode: "async",
      agentName: "worker",
      agent: { tools: ["read", "write", "edit", "bash"], systemPrompt: "Worker" },
      task: "build",
      cwd,
      persistSession: false,
    });
    const workerTools = extractToolsFlag(workerSpec.args)!;
    const { session: workerSession } = await createAgentSession({
      cwd,
      tools: workerTools,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(),
      settingsManager,
    });
    try {
      const active = workerSession.getActiveToolNames();
      const callable = workerSession.getCallableToolNames();
      assert.ok(active.includes(CODEMODE_TOOL_NAME), "worker session must activate codemode with zero MCP servers");
      assert.ok(callable.includes("read") && callable.includes("write") && callable.includes("edit") && callable.includes("bash"));
    } finally {
      workerSession.dispose();
    }
  });
});
