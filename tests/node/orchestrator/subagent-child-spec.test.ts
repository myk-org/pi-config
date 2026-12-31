/**
 * Unit tests for #1279 (buildSubagentChildSpec, SETTINGS_KEY_NAMES),
 * #1284 (renderMultiAgentResults for chain & parallel), and #1288 (formatElapsedDuration & /status).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { CODEMODE_TOOL_NAME } from "../../../extensions/orchestrator/codemode-activation.js";
import { buildSubagentChildSpec, SETTINGS_KEY_NAMES } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { clearSettingsCache, setGlobalSettingsPath, SETTINGS_KEYS } from "../../../extensions/orchestrator/project-settings.js";
import { getPiInvocation } from "../../../extensions/orchestrator/utils.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];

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
});
