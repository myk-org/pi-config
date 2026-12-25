/**
 * Trail #978 runtime behavior contract: navigation gate, map layout,
 * worktree enablement, "never cold build", unindexedSearch exemptions, and child toolset.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import * as trail from "../../../extensions/orchestrator/trail.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

type TrailRun = (args: readonly string[], opts: { cwd: string; timeoutMs?: number }) => Promise<{ stdout: string; stderr: string; code: number }>;
type Handler = (event: any, ctx: any) => Promise<any> | any;
type Tool = { name: string; execute: (...args: any[]) => Promise<{ content: Array<{ text: string }> }> };
const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false };

function mockPi() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  const emitted: Array<{ event: string; data: any }> = [];
  return {
    pi: {
      events: { emit(event: string, data: any) { emitted.push({ event, data }); } },
      on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
      registerTool(tool: Tool) { tools.set(tool.name, tool); },
    },
    handlers, tools, emitted,
  };
}

function runner(results: Array<{ stdout?: string; stderr?: string; code?: number }> = []) {
  const calls: Array<{ args: readonly string[]; cwd: string }> = [];
  const run: TrailRun = async (args, { cwd }) => {
    calls.push({ args, cwd });
    const next = results.shift() ?? {};
    return { stdout: next.stdout ?? "", stderr: next.stderr ?? "", code: next.code ?? 0 };
  };
  return { run, calls };
}

function promptOptions(options: Partial<NormalizedBuildSystemPromptOptions>): NormalizedBuildSystemPromptOptions {
  return {
    selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {}, promptGuidelines: [],
    appendSystemPrompt: "", sections: {}, contextFiles: [], skills: [], cwd: "/repo", ...options,
  } as NormalizedBuildSystemPromptOptions;
}
const promptEvent = (prompt: string, options: Partial<NormalizedBuildSystemPromptOptions> = {}) =>
  ({ messageType: "user", prompt, systemPrompt: "base", systemPromptOptions: promptOptions(options) });
const customEvent = (message: any, options: Partial<NormalizedBuildSystemPromptOptions> = {}) =>
  ({ messageType: "custom", message, systemPrompt: "base", systemPromptOptions: promptOptions(options) });

function mapRoot(nodes: Array<{ id: string; name: string; path: string }>, nodeCount = nodes.length) {
  const root = makeTempDir("trail-behavior-map-");
  mkdirSync(join(root, "graft/.graph"), { recursive: true });
  writeFileSync(join(root, "graft/.graph/wiring.json"), JSON.stringify({ meta: { nodeCount }, nodes, edges: [] }));
  for (const node of nodes) {
    const file = join(root, node.path);
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) writeFileSync(file, `// fixture ${node.path}\n`);
  }
  writeFileSync(join(root, "package.json"), "{}\n");
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/guide.md"), "# guide\n");
  return root;
}

function linkedWorktree(main: string) {
  const worktree = makeTempDir("trail-behavior-wt-");
  mkdirSync(join(main, ".git/worktrees/wt"), { recursive: true });
  writeFileSync(join(main, ".git/worktrees/wt/commondir"), "../..\n");
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git/worktrees/wt")}\n`);
  return worktree;
}

function settings(root: string, values: Record<string, unknown>) {
  mkdirSync(join(root, ".pi"), { recursive: true });
  writeFileSync(join(root, ".pi/pi-config-settings.json"), JSON.stringify(values));
}

const defaultRoot = makeTempDir("trail-behavior-default-");
let defaultSession = 0;
let globalSettingsTmp: string;
function ctx(cwd = defaultRoot, trusted = true, sessionId = `trail-behavior-${++defaultSession}`) {
  const status: Array<{ key: string; text: string | undefined }> = [];
  return { cwd, status, sessionManager: { getSessionId: () => sessionId }, isProjectTrusted: () => trusted, ui: { setStatus: (key: string, text: string | undefined) => status.push({ key, text }) } };
}

const originalEnv = { child: process.env.PI_SUBAGENT_CHILD, parent: process.env.__PI_PARENT_SESSION_ID, enable: process.env.PI_TRAIL_ENABLE };
beforeEach(() => {
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.__PI_PARENT_SESSION_ID;
  delete process.env.PI_TRAIL_ENABLE;
  globalSettingsTmp = makeTempDir("trail-behavior-global-");
  setGlobalSettingsPath(join(globalSettingsTmp, "pi-config-settings.json"));
  clearSettingsCache();
});
afterEach(() => {
  for (const [k, v] of [["PI_SUBAGENT_CHILD", originalEnv.child], ["__PI_PARENT_SESSION_ID", originalEnv.parent], ["PI_TRAIL_ENABLE", originalEnv.enable]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  rmSync(globalSettingsTmp, { recursive: true, force: true });
});

function register(opts: any = {}) {
  const mock = mockPi();
  const command = runner(opts.results);
  const integration = trail.createTrailIntegration({ enabled: true, executable: async () => true, worktree: () => "/repo", run: command.run, logger: silentLogger, ...opts });
  integration.register(mock.pi as any);
  return { ...mock, ...command, whenReady: integration.whenReady };
}
async function start(r: ReturnType<typeof register>, c = ctx(), reason = "startup") {
  await r.handlers.get("session_start")![0]({ reason }, c);
  await r.whenReady();
  return c;
}
const toolResult = (r: ReturnType<typeof register>, c: any, event: any) => r.handlers.get("tool_result")![0](event, c);
const toolText = (text: string) => [{ type: "text", text }];
const longTask = (prefix = "") => `${prefix}locate the authentication implementation and explain how sessions are validated\n${"see the session validator and its callers\n".repeat(60)}`;
const ASK_OUTPUT = JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:12", snippet: "validates sessions" }] });
const NODES = [{ id: "a", name: "authenticate", path: "src/auth.ts" }, { id: "b", name: "other", path: "src/other.ts" }];

describe("Trail retrieval on task turns", () => {
  it("handles custom-message subagent turns, query clamping + fallback, forced system prompts, and missing promptOptions", async () => {
    const root = mapRoot(NODES);
    try {
      // Custom-message subagent task injects pointers; empty/slash stays control
      const r1 = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c1 = await start(r1, ctx(root));
      const resCustom = await r1.handlers.get("before_agent_start")![0](customEvent({ content: "locate the authentication implementation" }), c1);
      assert.match(resCustom?.message?.content ?? "", /src\/auth\.ts:12/);
      await r1.handlers.get("before_agent_start")![0](customEvent({ content: "/status" }), c1);
      assert.equal(r1.calls.length, 1);
      // A report has no task to search for; peer messages and corrections may have one.
      const text = "locate the authentication implementation";
      for (const customType of ["async-agent-result", "reload-flag-done"]) await r1.handlers.get("before_agent_start")![0](customEvent({ customType, content: text }), c1);
      assert.equal(r1.calls.length, 1);
      const tasks = ["coms-inbound", "coms-response", "from dev", "tool-arg-rejected"];
      for (const customType of tasks) await r1.handlers.get("before_agent_start")![0](customEvent({ customType, content: text }), c1);
      assert.equal(r1.calls.length, 1 + tasks.length);

      // Long prompt (>2000 chars) clamps and retries once with first sentence on empty hits, not on error
      const r2 = register({ results: [{ stdout: JSON.stringify({ hits: [] }) }, { stdout: ASK_OUTPUT }, { code: 1, stderr: "boom" }] });
      const c2 = await start(r2, ctx(root));
      const resFallback = await r2.handlers.get("before_agent_start")![0](promptEvent(longTask()), c2);
      assert.equal(r2.calls.filter((x) => x.args[0] === "ask").length, 2);
      const fallbackArgs = r2.calls[1]!.args;
      const sepIdx = fallbackArgs.indexOf("--");
      assert.ok(sepIdx >= 0, "ask passes -- before positional query");
      assert.ok(String(fallbackArgs[sepIdx + 1]).length <= 200);
      assert.match(resFallback?.message?.content ?? "", /src\/auth\.ts:12/);
      await r2.handlers.get("before_agent_start")![0](promptEvent(longTask()), c2);
      assert.equal(r2.calls.filter((x) => x.args[0] === "ask").length, 3);

      // Forced system prompt (no systemPromptOptions) receives guidance + hits inline
      const r3 = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c3 = await start(r3, ctx(root));
      const forced = await r3.handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "locate the authentication implementation", systemPrompt: "base prompt" }, c3);
      assert.match(forced.systemPrompt, /^base prompt[\s\S]*trail_find_code[\s\S]*src\/auth\.ts:12/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Trail layout, worktree enablement, never cold-builds, fresh build, and production registration", () => {
  it("resolves .trail/cache over legacy graft/, falls back if cache lacks wiring, and honors worktree inheritance + kill switch", async () => {
    const root = mapRoot([{ id: "g", name: "legacy", path: "src/legacy.ts" }], 2);
    const main = makeTempDir("trail-wt-main-");
    const wt = linkedWorktree(main);
    try {
      mkdirSync(join(root, ".trail/cache"), { recursive: true });
      assert.equal(trail.trailMapDir(root, silentLogger), join(root, "graft"));
      mkdirSync(join(root, ".trail/cache/.graph"), { recursive: true });
      writeFileSync(join(root, ".trail/cache/.graph/wiring.json"), JSON.stringify({ meta: { nodeCount: 5 }, nodes: [] }));
      assert.equal(trail.trailMapDir(root, silentLogger), join(root, ".trail/cache"));
      assert.equal(trail.trailNodes(root, silentLogger), 5);

      settings(main, { trail_enable: true });
      clearSettingsCache();
      assert.equal(trail.trailEnabled(wt, silentLogger), true);
      settings(wt, { trail_enable: false });
      clearSettingsCache();
      assert.equal(trail.trailEnabled(wt, silentLogger), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
      rmSync(main, { recursive: true, force: true });
    }
  });

  it("never cold-builds on session_start, starts one background build on first substantive prompt (failing open), and registers all tools via registerTrail", async () => {
    const fresh = makeTempDir("trail-fresh-");
    const regRoot = makeTempDir("trail-reg-");
    try {
      const r = register();
      const c = await start(r, ctx(fresh));
      assert.equal(r.calls.length, 0);
      await r.handlers.get("before_agent_start")![0](promptEvent("yes"), c);
      assert.equal(r.calls.length, 0);
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation again"), c);
      assert.equal(r.calls.filter((x) => x.args[0] === "build").length, 1);

      execFileSync("git", ["init", "-q", regRoot], { env: isolatedGitEnv() });
      settings(regRoot, { trail_enable: true });
      clearSettingsCache();
      const mock = mockPi();
      trail.registerTrail(mock.pi as any);
      await mock.handlers.get("session_start")![0]({ reason: "startup" }, { ...ctx(regRoot), mode: "print" });
      assert.deepEqual([...mock.tools.keys()].sort(), ["trail_blast_radius", "trail_file_api", "trail_find_all", "trail_find_code", "trail_refresh", "trail_repo_map", "trail_trace_calls"]);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
      rmSync(regRoot, { recursive: true, force: true });
    }
  });

  it("classifies tools for read accounting and passes logger to setting callback", async () => {
    assert.equal(trail.classifyToolUse("trail_find_code", {}), "trail");
    assert.equal(trail.classifyToolUse("bash", { command: "cd src && trail find_code auth" }), "trail");
    for (const t of ["read", "grep", "find", "ls"]) assert.equal(trail.classifyToolUse(t, {}), "source");
    assert.equal(trail.classifyToolUse("write", {}), null);

    const root = mapRoot(NODES);
    try {
      const seen: unknown[] = [];
      const r = register({ logger: silentLogger, setting: (_cwd: string, l?: unknown) => { seen.push(l); return true; } });
      await start(r, ctx(root));
      assert.deepEqual(seen, [silentLogger]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
