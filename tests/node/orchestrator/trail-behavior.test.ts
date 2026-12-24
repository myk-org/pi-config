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
const toolCall = (r: ReturnType<typeof register>, c: any, event: any) => r.handlers.get("tool_call")![0](event, c);
const toolResult = (r: ReturnType<typeof register>, c: any, event: any) => r.handlers.get("tool_result")![0](event, c);
const toolText = (text: string) => [{ type: "text", text }];
const blocked = (result: any) => result?.block === true;
const longTask = (prefix = "") => `${prefix}locate the authentication implementation and explain how sessions are validated\n${"see the session validator and its callers\n".repeat(60)}`;
const ASK_OUTPUT = JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:12", snippet: "validates sessions" }] });
const NODES = [{ id: "a", name: "authenticate", path: "src/auth.ts" }, { id: "b", name: "other", path: "src/other.ts" }];

describe("Trail navigation gate, pointer normalization, and fail-open contract", () => {
  it("keeps gate armed after auto-retrieval, releases on injected pointer read or trail_find_code, re-arms next turn, and never blocks unindexed reads", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }, { stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      const ev = promptEvent("locate the authentication implementation");
      const res = await r.handlers.get("before_agent_start")![0](ev, c);
      assert.equal(ev.systemPromptOptions.sections.trail, undefined);
      assert.match(res?.message?.content ?? "", /src\/auth\.ts:12/);

      // Indexed non-pointer + raw searches blocked; unindexed reads allowed
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
      assert.equal(blocked(await toolCall(r, c, { toolName: "grep", input: { pattern: "authenticate" } })), true);
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "package.json" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "docs/guide.md" } }), undefined);

      // Injected pointer read opens that file and satisfies the gate
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/auth.ts" } }), undefined);
      await toolResult(r, c, { toolName: "read", input: { path: "src/auth.ts" }, content: toolText("code"), isError: false });
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);

      // Next turn re-arms; trail_find_code releases all navigation
      await r.handlers.get("before_agent_start")![0](promptEvent("now find the session validator"), c);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
      await toolResult(r, c, { toolName: "trail_find_code", input: {}, content: toolText("src/auth.ts:12"), isError: false });
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("normalizes all CLI pointer shapes (line, range, L-prefix, comma list) and rejects non-paths", async () => {
    for (const p of ["src/auth.ts:12", "src/auth.ts:12:5", "src/auth.ts:L3", "src/auth.ts:L3-L6", "src/auth.ts:3-6", "src/auth.ts:L3-L6, src/other.ts:L9", "src/auth.ts"]) {
      assert.equal(trail.pointerPath(p), "src/auth.ts", p);
    }
    assert.equal(trail.pointerPath("not a path at all"), null);

    // End-to-end gate check for the live L-range shape
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "a", pointer: "src/auth.ts:L3-L6" }] }) }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/auth.ts" } }), undefined);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fails open when binary missing, map absent, project untrusted, setting disabled, or auto-retrieval fails", async () => {
    const root = mapRoot(NODES);
    const noMap = makeTempDir("trail-nomap-");
    try {
      const scenarios = [
        { r: register({ executable: async () => false }), c: ctx(root) },
        { r: register(), c: ctx(noMap) },
        { r: register(), c: ctx(root, false) },
        { r: register({ setting: () => false }), c: ctx(root) },
        { r: register({ results: [{ code: 1, stderr: "err" }] }), c: ctx(root) },
      ];
      for (const s of scenarios) {
        const c = await start(s.r, s.c);
        await s.r.handlers.get("before_agent_start")![0](promptEvent("locate authentication"), c);
        assert.equal(await toolCall(s.r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
      }
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(noMap, { recursive: true, force: true }); }
  });

  it("handles custom-message subagent turns, query clamping + fallback, forced system prompts, and missing promptOptions", async () => {
    const root = mapRoot(NODES);
    try {
      // Custom-message subagent task injects pointers & arms gate; empty/slash stays control
      const r1 = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c1 = await start(r1, ctx(root));
      const resCustom = await r1.handlers.get("before_agent_start")![0](customEvent({ content: "locate the authentication implementation" }), c1);
      assert.match(resCustom?.message?.content ?? "", /src\/auth\.ts:12/);
      assert.equal(blocked(await toolCall(r1, c1, { toolName: "read", input: { path: "src/other.ts" } })), true);
      await r1.handlers.get("before_agent_start")![0](customEvent({ content: "/status" }), c1);
      assert.equal(r1.calls.length, 1);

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
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);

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

describe("Shell search classification and unindexedSearch exemptions", () => {
  it("gates first-segment search commands over indexed paths while allowing non-search shell commands", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);

      for (const command of [
        "rg authenticate src", "grep -rn authenticate src", "find src -name '*.ts'", "fd authenticate",
        "cd src && rg authenticate", "FOO=1 rg authenticate", "/usr/bin/rg authenticate src",
        "git grep -n authenticate", "git -C src grep authenticate", "rtk rg authenticate src",
        "rg foo", "rg foo ..", `rg authenticate ${join(root, "src/other.ts")}`,
      ]) {
        assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command } })), true, `must block: ${command}`);
      }
      for (const command of ["git status", "npm test", "ls -la", "echo rg authenticate"]) {
        assert.equal(await toolCall(r, c, { toolName: "bash", input: { command } }), undefined, `must allow: ${command}`);
      }
      assert.equal(blocked(await toolCall(r, c, { toolName: "grep", input: { pattern: "x", path: "src/other.ts" } })), true);
      assert.equal(await toolCall(r, c, { toolName: "find", input: { path: "docs" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("exempts unindexed/outside directories while blocking indexed paths, symlinks into checkout, escapes, globs, and ambiguous flags", () => {
    const root = makeTempDir("trail-unindexed-");
    const sibling = makeTempDir("trail-sibling-");
    const home = makeTempDir("trail-home-");
    const mapPaths = new Set(["extensions/orchestrator/trail.ts", "docs/configuration.md", "src/auth.ts"]);
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      for (const d of [".pi/tmp/issue397", "extensions/orchestrator", "docs", "src", "vendor/pkg"]) mkdirSync(join(root, d), { recursive: true });
      writeFileSync(join(root, "vendor/pkg/index.ts"), "export {};\n");
      mkdirSync(join(sibling, "src"), { recursive: true });
      mkdirSync(join(home, ".ssh"), { recursive: true });
      writeFileSync(join(home, ".ssh/config"), "Host x\n");
      symlinkSync(join(root, "extensions/orchestrator/trail.ts"), join(home, "linked.ts"));
      symlinkSync(root, join(sibling, "back-link"));

      const allowed = (cmd: string, paths = mapPaths) => trail.unindexedSearch(cmd, paths, root, silentLogger);

      // Exempt unindexed/outside searches
      for (const cmd of [
        `grep -rn "E1" .pi/tmp --include=*.md`,
        `rtk grep -rn "E1" .pi/tmp 2>/dev/null`,
        `cd .pi/tmp && grep -rn "E1"`,
        `cd ${sibling} && rg -n "foo" | head -25`,
        `grep -n Host ~/.ssh/config`,
        `rg -n "foo" ~`,
        `rg -n "foo" ${sibling}/missing.txt`,
        `grep "foo bar" .pi/tmp`,
        `rg -- "-pat" .pi/tmp`,
        `rg -n foo .pi/tmp | grep -n bar -`,
      ]) {
        assert.equal(allowed(cmd), true, `must allow: ${cmd}`);
      }

      // Must keep gate armed (false)
      for (const cmd of [
        `grep -rn "E1"`,
        `cd ${root} && rg -n "E1"`,
        `cd ${join(root, "..")} && grep -rn "E1"`,
        `cd ${sibling} && rg -e PATTERN ${root}/extensions/orchestrator/trail.ts`,
        `cd ${sibling} && grep -E PATTERN ${root}/extensions/orchestrator/trail.ts`,
        `grep foo ~/linked.ts`,
        `rg foo "~root/.ssh/config"`,
        `HOME=${root} rg foo ~/.ssh/config`,
        `rg foo ~other/.ssh/config`,
        `rg foo ${sibling}/back-link/src/auth.ts`,
        `rg "unclosed .pi/tmp`,
        `rg foo "src/auth.ts"`,
        `rg foo src/*.ts`,
        `rg foo \\~/.ssh/config`,
        `git -C ${root} grep foo`,
      ]) {
        assert.equal(allowed(cmd), false, `must gate: ${cmd}`);
      }
      // Indexed code inside an otherwise ignored dir stays gated
      assert.equal(allowed("rg foo vendor", new Set([...mapPaths, "vendor/pkg/index.ts"])), false);
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
      rmSync(sibling, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Trail parallel tool_call gate (#2075)", () => {
  async function armGate(root: string) {
    const r = register({ results: [{ stdout: ASK_OUTPUT }] });
    const c = await start(r, ctx(root));
    await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
    return { r, c };
  }

  it("allows parallel bash search while trail_find_code is in flight", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-bash-parallel", input: { query: "authenticate" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("allows parallel indexed read while trail_find_code is in flight", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-read-parallel", input: { query: "authenticate" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("blocks blind bash search when no trail tool is in flight", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("re-blocks later searches after an errored trail_find_code settles", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-error", input: { query: "authenticate" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } }), undefined);
      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "trail-error", input: { query: "authenticate" }, content: toolText("err"), isError: true });
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("resets orphaned in-flight trail counter on agent_end", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-orphan", input: { query: "authenticate" } }), undefined);
      await r.handlers.get("agent_end")![0]({}, c);
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("ignores a late errored trail result from a previous gate", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }, { stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-old", input: { query: "authenticate" } }), undefined);

      await r.handlers.get("before_agent_start")![0](promptEvent("locate the session validator"), c);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-new", input: { query: "authenticate" } }), undefined);
      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "trail-old", input: { query: "authenticate" }, content: toolText("err"), isError: true });
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } }), undefined);

      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "trail-new", input: { query: "authenticate" }, content: toolText("err"), isError: true });
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Trail orphaned in-flight reset and stale late results (#2083)", () => {
  // Arm the gate; each before_agent_start auto-retrieval consumes one queued result.
  async function armGate(root: string) {
    const r = register({ results: [{ stdout: ASK_OUTPUT }, { stdout: ASK_OUTPUT }] });
    const c = await start(r, ctx(root));
    await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
    return { r, c };
  }

  it("agent_end clears in-flight trail permits so the still-armed gate blocks navigation again", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "orphan-agent-end", input: { query: "authenticate" } }), undefined);
      // In-flight permit: parallel navigation is allowed while the turn is still open
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } }), undefined);

      await r.handlers.get("agent_end")![0]({}, c);
      // Permits cleared: the still-armed gate blocks raw navigation again
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("a late trail result orphaned by agent_end leaves the still-armed gate unsatisfied", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "orphan-agent-end", input: { query: "authenticate" } }), undefined);
      await r.handlers.get("agent_end")![0]({}, c);

      // The orphaned call's late success is stale: the gate stays armed and blocks raw navigation
      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "orphan-agent-end", input: { query: "authenticate" }, content: toolText(ASK_OUTPUT), isError: false });
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("a fresh trail call after the agent_end reset restores parallel navigation until it settles", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "fresh-after-reset", input: { query: "authenticate" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } }), undefined);

      // On success the fresh call satisfies the gate: navigation stays open
      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "fresh-after-reset", input: { query: "authenticate" }, content: toolText(ASK_OUTPUT), isError: false });
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("session_shutdown clears the gate so raw navigation is unrestricted", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "orphan-shutdown", input: { query: "authenticate" } }), undefined);

      // The whole gate is replaced by a fresh one: raw navigation is unrestricted
      await r.handlers.get("session_shutdown")![0]({}, c);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("a late trail result orphaned by session_shutdown stays inert", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "orphan-shutdown", input: { query: "authenticate" } }), undefined);
      await r.handlers.get("session_shutdown")![0]({}, c);

      // The orphaned call's late success changes nothing: navigation stays unrestricted
      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "orphan-shutdown", input: { query: "authenticate" }, content: toolText(ASK_OUTPUT), isError: false });
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("a stale success from a previous turn leaves the new gate armed", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-old", input: { query: "authenticate" } }), undefined);

      // New turn replaces the gate: the old callId is no longer tracked
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the session validator"), c);
      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "trail-old", input: { query: "authenticate" }, content: toolText(ASK_OUTPUT), isError: false });
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("a stale result does not decrement the in-flight permit of the new gate's trail call", async () => {
    const root = mapRoot(NODES);
    try {
      const { r, c } = await armGate(root);
      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-old", input: { query: "authenticate" } }), undefined);
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the session validator"), c);

      assert.equal(await toolCall(r, c, { toolName: "trail_find_code", toolCallId: "trail-new", input: { query: "authenticate" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } }), undefined);
      // The stale success from the old gate must not settle the new in-flight call
      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "trail-old", input: { query: "authenticate" }, content: toolText(ASK_OUTPUT), isError: false });
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } }), undefined);

      // Settling the new call with an error re-blocks navigation: the stale success never satisfied the gate
      await toolResult(r, c, { toolName: "trail_find_code", toolCallId: "trail-new", input: { query: "authenticate" }, content: toolText("err"), isError: true });
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
