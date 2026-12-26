/**
 * Unit tests for #1279 (buildSubagentChildSpec, SETTINGS_KEY_NAMES),
 * #1284 (renderMultiAgentResults for chain & parallel), and #1288 (formatElapsedDuration & /status).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { discoverAgents } from "../../../extensions/orchestrator/agents.js";
import { CODEMODE_TOOL_NAME } from "../../../extensions/orchestrator/codemode-activation.js";
import { buildSubagentChildSpec, SETTINGS_KEY_NAMES } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { clearSettingsCache, setGlobalSettingsPath, SETTINGS_KEYS } from "../../../extensions/orchestrator/project-settings.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { registerStatus } from "../../../extensions/orchestrator/status.js";
import { formatCronSchedule } from "../../../extensions/orchestrator/cron-status-format.js";
import { formatElapsedDuration, getPiInvocation } from "../../../extensions/orchestrator/utils.js";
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

  it("includes codemode in --tools for cron worker spawned from the bundled background-job agent", () => {
    const repoRoot = join(import.meta.dirname, "../../..");
    const worker = discoverAgents(repoRoot, "user").agents.find((a) => a.name === "background-job");
    assert.ok(worker, "bundled background-job agent must be discoverable");
    const spec = buildSubagentChildSpec({
      mode: "async",
      agentName: "background-job",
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

  const REPO_ROOT = join(import.meta.dirname, "../../..");
  const LOCAL_PI_CLI = join(REPO_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

  /**
   * Build the real Pi CLI invocation from `buildSubagentChildSpec` output (replacing only
   * `--mode json -p` with `--mode rpc` so the spawned subprocess boots offline without making
   * an LLM request while exercising Pi's real CLI `--tools` parser and tool registry).
   */
  async function spawnPiSubagentProbe(
    spec: ReturnType<typeof buildSubagentChildSpec>,
    probeBody: string,
    probeImports = "",
  ): Promise<{ exitCode: number | null; stderr: string; active: string[]; all: Array<{ name: string; exposure: string }> }> {
    const probeDir = makeTempDir("child-spec-pi-cli-");
    tempDirs.push(probeDir);
    const outPath = join(probeDir, "probe.json");
    const extPath = join(probeDir, "probe-ext.ts");
    writeFileSync(
      extPath,
      [
        'import * as fs from "node:fs";',
        probeImports,
        "export default function(pi: any) {",
        probeBody,
        '  pi.on("session_start", () => {',
        `    fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({`,
        "      active: pi.getActiveTools(),",
        "      all: pi.getAllTools().map((t: any) => ({ name: t.name, exposure: t.exposure })),",
        "    }));",
        "  });",
        "}",
      ].join("\n"),
      "utf-8",
    );

    const cliArgs: string[] = [];
    for (let i = 0; i < spec.args.length; i++) {
      if (spec.args[i] === "--mode" && spec.args[i + 1] === "json") {
        cliArgs.push("--mode", "rpc");
        i++;
      } else if (spec.args[i] === "-p") {
        continue;
      } else {
        cliArgs.push(spec.args[i]);
      }
    }
    cliArgs.push(
      "--offline",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--agent-dir",
      probeDir,
      "-e",
      extPath,
    );

    const inv = getPiInvocation(cliArgs, { argv1: LOCAL_PI_CLI });
    const childEnv: Record<string, string | undefined> = { ...spec.env };
    delete childEnv.PI_CODING_AGENT_DIR;

    const child = spawn(inv.command, inv.args, {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes("\n")) child.stdin.end();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin.write(`${JSON.stringify({ type: "get_state" })}\n`);
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`pi subprocess timed out; stderr=${stderr}`));
      }, 20_000);
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    const parsed = JSON.parse(readFileSync(outPath, "utf-8")) as {
      active: string[];
      all: Array<{ name: string; exposure: string }>;
    };
    return { exitCode, stderr, ...parsed };
  }

  it("spawns a real pi CLI subprocess for a read-only specialist with codemode active, MCP reachable, and write/edit unregistered", async () => {
    const readOnlySpec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "scout",
      agent: { tools: ["read", "bash"], systemPrompt: "Read only" },
      task: "scan",
      cwd,
      persistSession: false,
    });
    const probe = await spawnPiSubagentProbe(
      readOnlySpec,
      `pi.registerTool({
        name: "mcp__probe__ping",
        label: "MCP Probe Ping",
        description: "Probe MCP tool",
        exposure: "codemode",
        namespace: { name: "mcp__probe", description: "Probe MCP" },
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "pong" }], details: {} }; },
      });`,
    );
    const allNames = probe.all.map((t) => t.name);
    assert.equal(probe.exitCode, 0, `pi exited non-zero: ${probe.stderr}`);
    assert.ok(probe.active.includes(CODEMODE_TOOL_NAME), "read-only pi subprocess must activate codemode");
    assert.ok(probe.active.includes("read") && probe.active.includes("bash"));
    assert.equal(probe.active.includes("write"), false, "write must not be active for read-only specialist");
    assert.equal(probe.active.includes("edit"), false, "edit must not be active for read-only specialist");
    assert.equal(allNames.includes("write"), false, "write must stay unregistered and uncallable inside codemode");
    assert.equal(allNames.includes("edit"), false, "edit must stay unregistered and uncallable inside codemode");
    assert.ok(allNames.includes("mcp__probe__ping"), "MCP tools must stay registered for codemode under --tools allowlist");
  });

  it("spawns a real pi CLI subprocess for bundled worker with zero MCP servers and Trail query tools reachable", async () => {
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ trail_enable: true }), "utf-8");
    clearSettingsCache();
    const worker = discoverAgents(REPO_ROOT, "user").agents.find((a) => a.name === "background-job")!;
    const workerSpec = buildSubagentChildSpec({
      mode: "async",
      agentName: "background-job",
      agent: worker,
      task: "build",
      cwd,
      persistSession: false,
    });
    const probe = await spawnPiSubagentProbe(
      workerSpec,
      `pi.registerTool({
        name: "trail_find_code",
        label: "Trail Find Code",
        description: "Find code",
        exposure: "codemode",
        namespace: { name: "trail", description: "Trail" },
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
      });`,
    );
    const allNames = probe.all.map((t) => t.name);
    assert.equal(probe.exitCode, 0, `pi exited non-zero: ${probe.stderr}`);
    assert.ok(probe.active.includes(CODEMODE_TOOL_NAME), "worker pi subprocess must activate codemode with zero MCP servers");
    assert.ok(
      probe.active.includes("read") &&
        probe.active.includes("write") &&
        probe.active.includes("edit") &&
        probe.active.includes("bash"),
    );
    assert.ok(allNames.includes("trail_find_code"), "Trail query tool must remain registered for worker codemode scripts");
  });

  it("spawns a real pi CLI subprocess for an unrestricted agent and auto-activates codemode on session_start", async () => {
    const unrestrictedSpec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "unrestricted",
      agent: { tools: undefined, systemPrompt: "All tools" },
      task: "work",
      cwd,
      persistSession: false,
    });
    assert.equal(extractToolsFlag(unrestrictedSpec.args), null);
    const activationPath = join(REPO_ROOT, "extensions/orchestrator/codemode-activation.ts");
    const probe = await spawnPiSubagentProbe(
      unrestrictedSpec,
      "registerCodemodeActivation(pi, process.argv);",
      `import { registerCodemodeActivation } from ${JSON.stringify(activationPath)};`,
    );
    assert.equal(probe.exitCode, 0, `pi exited non-zero: ${probe.stderr}`);
    assert.ok(probe.active.includes(CODEMODE_TOOL_NAME), "unrestricted pi subprocess must activate codemode on session_start");
  });
});
