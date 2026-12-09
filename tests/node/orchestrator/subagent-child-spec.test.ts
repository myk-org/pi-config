/**
 * Unit tests for #1279 (buildSubagentChildSpec, SETTINGS_KEY_NAMES),
 * #1284 (renderMultiAgentResults for chain & parallel), and #1288 (formatElapsedDuration & /status).
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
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
