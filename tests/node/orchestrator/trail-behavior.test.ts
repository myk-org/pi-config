/**
 * Trail #978 runtime behavior contract: the navigation gate, map layout,
 * worktree enablement, "never cold build" and the child toolset.
 * Run: npx tsx --test tests/node/orchestrator/trail-behavior.test.ts
 *
 * Deliberately separate from trail.test.ts (which owns the detail-level suite):
 * everything here asserts a user-visible handler return value (block / no
 * block, footer text, CLI invocations) rather than integration internals.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as trail from "../../../extensions/orchestrator/trail.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";


type TrailRun = (args: readonly string[], opts: { cwd: string; timeoutMs?: number }) => Promise<{ stdout: string; stderr: string; code: number }>;
type Handler = (event: any, ctx: any) => Promise<any> | any;
type Tool = { name: string; execute: (...args: any[]) => Promise<{ content: Array<{ text: string }> }> };
/** Silent logger: these suites drive fake ctx/session ids and must not write telemetry into ~/.pi/logs/trail. */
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
    handlers,
    tools,
    emitted,
  };
}
/** Injected Trail CLI: records every invocation, replays scripted results. */
function runner(results: Array<{ stdout?: string; stderr?: string; code?: number }> = []) {
  const calls: Array<{ args: readonly string[]; cwd: string }> = [];
  const run: TrailRun = async (args, { cwd }) => {
    calls.push({ args, cwd });
    const next = results.shift() ?? {};
    return { stdout: next.stdout ?? "", stderr: next.stderr ?? "", code: next.code ?? 0 };
  };
  return { run, calls };
}
/** Spreading a `Partial` makes every section possibly-undefined; the defaults are complete, so an
 *  override only ever replaces a whole section. */
function promptOptions(options: Partial<NormalizedBuildSystemPromptOptions>): NormalizedBuildSystemPromptOptions {
  return {
    selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {}, promptGuidelines: [],
    appendSystemPrompt: "", sections: {}, contextFiles: [], skills: [], cwd: "/repo", ...options,
  } as NormalizedBuildSystemPromptOptions;
}
/** Prompt event carrying the mutable structured prompt options Pi exposes. */
function promptEvent(prompt: string, options: Partial<NormalizedBuildSystemPromptOptions> = {}) {
  return { messageType: "user", prompt, systemPrompt: "base", systemPromptOptions: promptOptions(options) };
}
/** Custom-message event: how a subagent task starts its run — `prompt` is undefined, `message` holds the task. */
function customEvent(message: any, options: Partial<NormalizedBuildSystemPromptOptions> = {}) {
  return { messageType: "custom", message, systemPrompt: "base", systemPromptOptions: promptOptions(options) };
}
/** Temp repo root with an on-disk code map (map presence is a filesystem check). */
function mapRoot(nodes: Array<{ id: string; name: string; path: string }>, nodeCount = nodes.length) {
  const root = makeTempDir("trail-behavior-map-");
  mkdirSync(join(root, "graft/.graph"), { recursive: true });
  writeFileSync(join(root, "graft/.graph/wiring.json"), JSON.stringify({ meta: { nodeCount }, nodes, edges: [] }));
  // The unindexed-search exemption stats the real filesystem, so the fixture needs
  // real files: the mapped nodes, plus a couple of files the map never indexes and
  // a dotted directory (a name that looks like a file but is a directory).
  for (const node of nodes) {
    const file = join(root, node.path);
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) writeFileSync(file, `// fixture ${node.path}\n`);
  }
  writeFileSync(join(root, "package.json"), "{}\n");
  writeFileSync(join(root, "README.md"), "# fixture\n");
  mkdirSync(join(root, "src/v1.2"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/guide.md"), "# guide\n");
  return root;
}
/** Linked-worktree fixture: `<worktree>/.git` points at `<main>/.git/worktrees/wt`. */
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
function ctx(cwd = defaultRoot, trusted = true, sessionId = `trail-behavior-${++defaultSession}`) {
  const status: Array<{ key: string; text: string | undefined }> = [];
  return { cwd, status, sessionManager: { getSessionId: () => sessionId }, isProjectTrusted: () => trusted, ui: { setStatus: (key: string, text: string | undefined) => status.push({ key, text }) } };
}
const originalEnv = { child: process.env.PI_SUBAGENT_CHILD, parent: process.env.__PI_PARENT_SESSION_ID, enable: process.env.PI_TRAIL_ENABLE };
beforeEach(() => {
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.__PI_PARENT_SESSION_ID;
  delete process.env.PI_TRAIL_ENABLE;
  // Trail enablement tests read settings: pin the global file so a developer's
  // ~/.pi settings can never decide the result.
  setGlobalSettingsPath(join(tmpdir(), `trail-behavior-global-${process.pid}.json`));
  clearSettingsCache();
});
afterEach(() => {
  for (const [key, value] of [["PI_SUBAGENT_CHILD", originalEnv.child], ["__PI_PARENT_SESSION_ID", originalEnv.parent], ["PI_TRAIL_ENABLE", originalEnv.enable]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
});
function register(opts: any = {}) {
  const mock = mockPi();
  const command = runner(opts.results);
  // worktree() is forced truthy: these tests model a repo root, not a plain dir.
  trail.createTrailIntegration({ enabled: true, executable: async () => true, worktree: () => "/repo", run: command.run, logger: silentLogger, ...opts }).register(mock.pi as any);
  return { ...mock, ...command };
}
async function start(r: ReturnType<typeof register>, c = ctx(), reason = "startup") {
  await r.handlers.get("session_start")![0]({ reason }, c);
  return c;
}
const toolCall = (r: ReturnType<typeof register>, c: any, event: any) => r.handlers.get("tool_call")![0](event, c);
const toolResult = (r: ReturnType<typeof register>, c: any, event: any) => r.handlers.get("tool_result")![0](event, c);
const toolText = (text: string) => [{ type: "text", text }];
const blocked = (result: any) => result?.block === true;
const reasonOf = (result: any) => String(result?.reason ?? "");

/** Logger stub recording the turn-level events the query-shape tests assert on. */
function turnLog() {
  const enters: any[] = [];
  const exits: any[] = [];
  const logger = {
    debug() {},
    info(message: string, data: any) { if (message === "prompt_retrieval_enter") enters.push(data); else if (message === "prompt_retrieval_exit") exits.push(data); },
    warn() {}, error() {}, isDebugEnabled: () => false,
  };
  return { enters, exits, logger };
}
/** A realistic task prompt: multi-line and far longer than the 2000-char query clamp. */
function longTask(prefix = "") {
  const task = `${prefix}locate the authentication implementation and explain how sessions are validated\n${("see the session validator and its callers\n").repeat(60)}`;
  assert.ok(task.length > 2_100, `fixture must exceed the clamp (${task.length})`);
  return task;
}
const ASK_OUTPUT = JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:12", snippet: "validates sessions" }] });
const NODES = [{ id: "a", name: "authenticate", path: "src/auth.ts" }, { id: "b", name: "other", path: "src/other.ts" }];

describe("Automatic retrieval never satisfies the navigation gate", () => {
  it("blocks an indexed read and raw searches after auto-retrieval injected pointers", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      const event = promptEvent("locate the authentication implementation");
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      // Retrieval did run and did record a pointer for this turn...
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.equal(result?.message?.customType, "trail-turn-context");
      assert.equal(result?.message?.display, false);
      assert.match(result?.message?.content ?? "", /src\/auth\.ts:12/);
      // ...yet an indexed file that is not an injected pointer stays blocked.
      const read = await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } });
      assert.equal(blocked(read), true);
      assert.match(reasonOf(read), /trail_find_code/);
      const grep = await toolCall(r, c, { toolName: "grep", input: { pattern: "authenticate" } });
      assert.equal(blocked(grep), true);
      assert.match(reasonOf(grep), /trail_find_code/);
      const shell = await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate src" } });
      assert.equal(blocked(shell), true);
      assert.match(reasonOf(shell), /trail_find_code/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("a trail_find_code result releases the gate for the turn and a new turn re-arms it", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }, { stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
      await toolResult(r, c, { toolName: "trail_find_code", input: {}, content: toolText("src/auth.ts:12"), isError: false });
      // Same turn: every navigation form is released.
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "grep", input: { pattern: "authenticate" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate" } }), undefined);
      // Next turn: armed again, no free ride from the previous turn's call.
      await r.handlers.get("before_agent_start")![0](promptEvent("now find the session validator"), c);
      const rearmed = await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } });
      assert.equal(blocked(rearmed), true);
      assert.match(reasonOf(rearmed), /trail_find_code/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("allows reading an injected pointer and that read satisfies the gate", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      // Consolidation: the pointer opens the gate for exactly that file...
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/auth.ts" } }), undefined);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
      // ...and reading it (a successful result, no trail_* call) is enough.
      await toolResult(r, c, { toolName: "read", input: { path: "src/auth.ts" }, content: toolText("code"), isError: false });
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("never blocks a read of an unindexed file", async () => {
    const root = mapRoot(NODES);
    try {
      writeFileSync(join(root, "package.json"), "{}");
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "docs/README.md"), "# docs");
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      // Gate is armed (an indexed read is blocked), yet nothing else is.
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "package.json" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "docs/README.md" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/not-indexed.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

/**
 * The live CLI's pointer shape is `path:L3-L6` (Qodo round 4: the gate blocked
 * the very file retrieval had just injected, because only `path:12` was
 * stripped). Every shape is asserted both as a pure parse and as gate behaviour.
 */
const POINTER_SHAPES: Array<[string, string]> = [
  ["path:12", "src/auth.ts:12"],
  ["path:12:5", "src/auth.ts:12:5"],
  ["path:L3", "src/auth.ts:L3"],
  ["path:L3-L6", "src/auth.ts:L3-L6"],
  ["path:3-6", "src/auth.ts:3-6"],
  ["comma-joined list", "src/auth.ts:L3-L6, src/other.ts:L9"],
  ["bare path", "src/auth.ts"],
];

describe("Pointer normalisation", () => {
  for (const [shape, pointer] of POINTER_SHAPES) {
    it(`reads ${shape} as src/auth.ts`, () => {
      assert.equal(trail.pointerPath(pointer), "src/auth.ts");
    });

    it(`lets a ${shape} pointer open exactly the file it names`, async () => {
      const root = mapRoot(NODES);
      try {
        const output = JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer }] });
        const r = register({ results: [{ stdout: output }] });
        const c = await start(r, ctx(root));
        await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
        // Armed: an indexed file the turn did not inject stays blocked...
        assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
        // ...while the injected pointer is readable, and that read satisfies the gate.
        assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/auth.ts" } }), undefined);
        await toolResult(r, c, { toolName: "read", input: { path: "src/auth.ts" }, content: toolText("code"), isError: false });
        assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  it("rejects anything that is not path-shaped", () => {
    for (const value of ["", "   ", "authenticate", "src/auth.ts:3 lines", "/abs/src/auth.ts", "/etc/passwd", ":L3-L6"]) {
      assert.equal(trail.pointerPath(value), null, `not a pointer: ${JSON.stringify(value)}`);
    }
  });
});

describe("Custom-message turns (a subagent task)", () => {
  it("injects this turn's pointers for a task prompt", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      const event = customEvent({ content: [{ type: "text", text: "locate the authentication implementation" }] });
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      assert.deepEqual(r.calls.map(call => call.args[0]), ["ask"], "a task prompt runs retrieval, it is not a control prompt");
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.equal(result?.message?.customType, "trail-turn-context");
      assert.equal(result?.message?.display, false);
      assert.match(result?.message?.content ?? "", /src\/auth\.ts:12/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("arms the gate for a task prompt", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](customEvent({ content: [{ type: "text", text: "locate the authentication implementation" }] }), c);
      const read = await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } });
      assert.equal(blocked(read), true);
      assert.match(reasonOf(read), /trail_find_code/);
      assert.equal(blocked(await toolCall(r, c, { toolName: "grep", input: { pattern: "authenticate" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("accepts string content as the task prompt", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](customEvent({ content: "locate the authentication implementation" }), c);
      assert.deepEqual(r.calls.map(call => call.args[0]), ["ask"]);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("releases the gate after a trail_find_code result in a task turn", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](customEvent({ content: "locate the authentication implementation" }), c);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
      await toolResult(r, c, { toolName: "trail_find_code", input: {}, content: toolText("src/auth.ts:12"), isError: false });
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps empty and slash-command custom messages on the control-prompt path", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      for (const message of [{ content: [] }, { content: "/compact now please" }, { content: [{ type: "image", data: "" }] }]) {
        const event = customEvent(message);
        await r.handlers.get("before_agent_start")![0](event, c);
        assert.match(event.systemPromptOptions.promptGuidelines.join("\n"), /trail_find_code/);
        assert.equal(event.systemPromptOptions.sections.trail, undefined);
        assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
      }
      assert.deepEqual(r.calls, [], "a control prompt spawns no retrieval subprocess");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Guidance survives a forced system prompt", () => {
  // Another extension may set `forceSystemPrompt`: Pi then replaces the whole
  // system prompt and ignores the structured sections, so the map-first rule and
  // this turn's pointers only reach the model through a returned string.
  it("appends the map rule and this turn's pointers to a forced prompt", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      const event = promptEvent("locate the authentication implementation", { forceSystemPrompt: "forced" });
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      const systemPrompt = String(result?.systemPrompt ?? "");
      assert.match(systemPrompt, /^base\n\n/, "the forced event prompt is the base, not a replacement");
      assert.match(systemPrompt, /trail_find_code/, "the map-first rule reaches the model");
      assert.match(systemPrompt, /src\/auth\.ts:12/, "this turn's file:line pointer reaches the model");
      assert.equal(event.systemPromptOptions.sections.trail, undefined, "the ignored structured options are left alone");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("appends the guidance-only and retrieval-failure notes to a forced prompt", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ code: 1, stderr: "boom" }] });
      const c = await start(r, ctx(root));
      const control = await r.handlers.get("before_agent_start")![0](promptEvent("yes", { forceSystemPrompt: "forced" }), c);
      assert.match(String(control?.systemPrompt ?? ""), /trail_find_code/);
      const failed = await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation", { forceSystemPrompt: "forced" }), c);
      assert.match(String(failed?.systemPrompt ?? ""), /Retrieval failed: boom/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Query clamping (a long prompt is a query, not an absence)", () => {
  it("runs retrieval, injects pointers and arms the gate for a 2100+ char user prompt", async () => {
    const root = mapRoot(NODES);
    try {
      const log = turnLog();
      const r = register({ logger: log.logger, results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      const event = promptEvent(longTask());
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      assert.equal(log.enters[0].querySource, "prompt");
      assert.ok(log.enters[0].queryLength > 1_500 && log.enters[0].queryLength <= 2_000, `the query is clamped, not dropped (${log.enters[0].queryLength})`);
      assert.deepEqual(r.calls.map(call => call.args[0]), ["ask"], "a long prompt still runs retrieval");
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.match(result?.message?.content ?? "", /src\/auth\.ts:12/);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does the same for a 2100+ char custom (subagent task) message", async () => {
    const root = mapRoot(NODES);
    try {
      const log = turnLog();
      const r = register({ logger: log.logger, results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      const event = customEvent({ content: [{ type: "text", text: longTask() }] });
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      assert.equal(log.enters[0].querySource, "custom_message");
      assert.ok(log.enters[0].queryLength > 1_500 && log.enters[0].queryLength <= 2_000, `clamped (${log.enters[0].queryLength})`);
      assert.deepEqual(r.calls.map(call => call.args[0]), ["ask"]);
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.match(result?.message?.content ?? "", /src\/auth\.ts:12/);
      assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a long slash-command prompt on the control path", async () => {
    const root = mapRoot(NODES);
    try {
      const log = turnLog();
      const r = register({ logger: log.logger, results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      const event = promptEvent(longTask("/compact "));
      await r.handlers.get("before_agent_start")![0](event, c);
      assert.equal(log.enters[0].querySource, "prompt");
      assert.equal(log.exits.at(-1)!.decision, "guidance_only_control_prompt");
      assert.deepEqual(r.calls, [], "a control prompt spawns no retrieval subprocess");
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("never reports a queryLength above the clamp", async () => {
    const root = mapRoot(NODES);
    try {
      const log = turnLog();
      const r = register({ logger: log.logger, results: [{ stdout: ASK_OUTPUT }, { stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent(longTask()), c);
      await r.handlers.get("before_agent_start")![0](customEvent({ content: longTask() }), c);
      assert.ok(log.enters.length === 2);
      for (const enter of log.enters) assert.ok(enter.queryLength > 0 && enter.queryLength <= 2_000, `queryLength ${enter.queryLength}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Navigation gate fails open", () => {
  it("does not block when the trail binary is missing", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ executable: async () => false });
      const c = await start(r, ctx(root));
      assert.equal(r.tools.size, 0);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not block when the project has no map", async () => {
    const root = makeTempDir("trail-behavior-nomap-");
    try {
      const r = register();
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      assert.deepEqual(r.calls.map(call => call.args[0]), ["build"], "no map starts one background build, never a retrieval");
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "grep", input: { pattern: "authenticate" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not block when the project is untrusted", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root, false));
      assert.equal(r.tools.size, 0);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not block when the setting disables Trail", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ setting: () => false, results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      assert.equal(r.tools.size, 0);
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      assert.deepEqual(r.calls, []);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not block when automatic retrieval fails", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ code: 1, stderr: "boom" }] });
      const c = await start(r, ctx(root));
      const event = promptEvent("locate the authentication implementation");
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.match(result?.message?.content ?? "", /Retrieval failed/);
      assert.match(result?.message?.content ?? "", /trail_find_code/);
      assert.match(result?.message?.content ?? "", /raw navigation is available/i);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined);
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate" } }), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Repo map tool and map layout", () => {
  it("runs trail_repo_map once and then redirects without a second CLI call", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: "map ok" }, { stdout: "must not run" }] });
      const c = await start(r, ctx(root));
      const first = await r.tools.get("trail_repo_map")!.execute("one", {}, undefined, undefined, c);
      assert.equal(first.content[0].text, "map ok");
      const second = await r.tools.get("trail_repo_map")!.execute("two", {}, undefined, undefined, c);
      assert.match(second.content[0].text, /trail_find_code/);
      assert.notEqual(second.content[0].text, "must not run");
      assert.deepEqual(r.calls.map(call => call.args), [["map", "--max-dirs", "16"]]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("trail wiring wins over a populated graft/ map", () => {
    const root = mapRoot([{ id: "g", name: "legacy", path: "src/legacy.ts" }], 3);
    try {
      mkdirSync(join(root, ".trail/cache/.graph"), { recursive: true });
      writeFileSync(join(root, ".trail/cache/.graph/wiring.json"), JSON.stringify({ meta: { nodeCount: 5 }, nodes: [] }));
      assert.equal(trail.trailMapDir(root, silentLogger), join(root, ".trail/cache"));
      assert.equal(trail.trailNodes(root, silentLogger), 5);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("resolves a graft/-only repo as the legacy layout", () => {
    const root = mapRoot([{ id: "g", name: "legacy", path: "src/legacy.ts" }]);
    try {
      assert.equal(trail.trailMapDir(root, silentLogger), join(root, "graft"));
      assert.equal(trail.trailNodes(root, silentLogger), 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports no map when neither layout exists", () => {
    const root = makeTempDir("trail-behavior-nolayout-");
    try {
      assert.equal(trail.trailMapDir(root, silentLogger), null);
      assert.equal(trail.trailNodes(root, silentLogger), 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("falls back to a legacy graft/ map when .trail/cache exists without a wiring file", () => {
    const root = mapRoot([{ id: "g", name: "legacy", path: "src/legacy.ts" }, { id: "h", name: "h", path: "src/h.ts" }], 2);
    try {
      mkdirSync(join(root, ".trail/cache"), { recursive: true });
      // An empty cache directory is not a map: the usable legacy map must win.
      assert.equal(trail.trailMapDir(root, silentLogger), join(root, "graft"));
      assert.equal(trail.trailNodes(root, silentLogger), 2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Worktree enablement", () => {
  for (const value of [false, true]) it(`a linked worktree without .pi settings inherits trail_enable:${value} from the main checkout`, () => {
    const main = makeTempDir("trail-behavior-main-");
    const worktree = linkedWorktree(main);
    try {
      settings(main, { trail_enable: value });
      clearSettingsCache();
      assert.equal(trail.trailEnabled(worktree, silentLogger), value);
    } finally { rmSync(worktree, { recursive: true, force: true }); rmSync(main, { recursive: true, force: true }); }
  });

  it("keeps its own trail_enable outside a worktree", () => {
    const root = makeTempDir("trail-behavior-plain-");
    try {
      settings(root, { trail_enable: false });
      clearSettingsCache();
      assert.equal(trail.trailEnabled(root, silentLogger), false);
      settings(root, { trail_enable: true });
      clearSettingsCache();
      assert.equal(trail.trailEnabled(root, silentLogger), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Session start never cold-builds", () => {
  it("performs zero build invocations for a repo with no map", async () => {
    const root = makeTempDir("trail-behavior-nobuild-");
    try {
      const r = register();
      await start(r, ctx(root));
      assert.equal(r.calls.length, 0, "no build, no probe, no retrieval at startup");
      assert.equal(r.calls.some(call => call.args[0] === "build"), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("leaves a map-less worktree whose main checkout has a map to the first query", async () => {
    const main = mapRoot(NODES);
    const worktree = linkedWorktree(main);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(worktree));
      assert.equal(r.calls.length, 0, "seeding is the query's job, never session_start's");
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      assert.deepEqual(r.calls.map(call => call.args[0]), ["ask"]);
      assert.equal(r.calls.some(call => call.args[0] === "build"), false);
    } finally { rmSync(worktree, { recursive: true, force: true }); rmSync(main, { recursive: true, force: true }); }
  });
});

describe("Subagent toolset and status footer", () => {
  it("adds exactly the five read-only query tools", () => {
    const tools = trail.withTrailTools(["read"], true)!;
    assert.deepEqual(trail.TRAIL_QUERY_TOOLS, ["trail_find_code", "trail_find_all", "trail_file_api", "trail_trace_calls", "trail_repo_map"]);
    assert.deepEqual([...tools].sort(), ["read", ...trail.TRAIL_QUERY_TOOLS].sort());
    for (const never of ["trail_refresh", "trail_blast_radius"]) assert.equal(tools.includes(never), false, never);
  });

  it("returns the tool list unchanged when Trail is disabled", () => {
    assert.deepEqual(trail.withTrailTools(["read", "grep"], false), ["read", "grep"]);
    assert.equal(trail.withTrailTools(undefined, true), undefined);
  });

  it("leaves a child that declares no tool list unrestricted", () => {
    // `undefined` reaches the spawner as "no --tools flag", i.e. every tool
    // registered in the child session — the Trail query tools among them, since
    // registerTrail runs there too (see the production registration test).
    assert.equal(trail.withTrailTools(undefined, true), undefined);
    assert.equal(trail.withTrailTools(undefined, false), undefined);
  });

  it("formats the footer with the trail label and state without node count", () => {
    const text = trail.formatTrailFooter({ state: "ready", tokenSavings: 0 });
    assert.equal(text, "◤ trail · ✓ synced");
    assert.doesNotMatch(text, /\bnodes\b/);
    assert.equal(trail.formatTrailFooter({ state: "syncing", tokenSavings: 0 }), "◤ trail · syncing…");
    assert.equal(trail.formatTrailFooter({ state: "stale", tokenSavings: 0 }), "◤ trail · ⚠ stale");
    assert.equal(trail.formatTrailFooter({ state: "failed", tokenSavings: 0 }), "◤ trail · failed");
    assert.equal(trail.formatTrailFooter({ state: "absent", tokenSavings: 0 }), "◤ trail · n/a");
  });

  it("parses trail savings", async () => {
    const trailRun = register({ graph: async () => "fresh" });
    const c1 = await start(trailRun, ctx(defaultRoot, true, "savings-trail"));
    await toolResult(trailRun, c1, { toolName: "trail_repo_map", input: {}, content: toolText("[trail] tokens saved ≈ 700"), isError: false });
    assert.match(c1.status.at(-1)?.text ?? "", /~700 tok saved/);
  });
});

describe("Shell search classification", () => {
  /** A repo with a map and one injected pointer: the gate is armed, no trail_* call yet. */
  async function armed(nodes = NODES) {
    const root = mapRoot(nodes);
    const r = register({ results: [{ stdout: ASK_OUTPUT }] });
    const c = await start(r, ctx(root));
    await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
    assert.equal(blocked(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } })), true, "the gate is armed");
    return { root, r, c };
  }

  for (const command of ["rg authenticate src", "grep -rn authenticate src", "grep -rn foo src", "find src -name '*.ts'", "fd authenticate", "cd src && rg authenticate", "FOO=1 rg authenticate", "/usr/bin/rg authenticate src", "git grep -n authenticate", "git -C src grep authenticate", "git --no-pager grep authenticate", "git -c core.pager=cat grep authenticate", "git -c x=y --no-pager grep authenticate", "env FOO=1 rg authenticate", "rtk grep -rn authenticate src", "rtk rg authenticate src", "rg foo", "rg foo .", "rg foo src/", "grep foo package.json src", "rg foo ..", "rg foo ../", "find .. -name '*.ts'", "rg foo /"]) {
    it(`blocks a first-segment search: ${command}`, async () => {
      const { root, r, c } = await armed();
      try {
        const result = await toolCall(r, c, { toolName: "bash", input: { command } });
        assert.equal(blocked(result), true);
        assert.match(reasonOf(result), /trail_find_code/);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  for (const command of ["cat src/auth.ts | grep authenticate", "ps aux | grep pi", "git status --short", "git log --grep=authenticate", "git -C src log --oneline", "ls; grep authenticate", "echo rg", "cat src/auth.ts | /usr/bin/grep authenticate", "grep foo package.json", "rg foo README.md", "grep foo /etc/hosts", "function f { rg foo src; }", "f() { rg foo src; }"]) {
    it(`never blocks a shell command that does not search first: ${command}`, async () => {
      const { root, r, c } = await armed();
      try {
        assert.equal(await toolCall(r, c, { toolName: "bash", input: { command } }), undefined);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  // A search scoped only to files the map does not index cannot be answered by
  // Trail, so the gate fails open; one indexed operand keeps it closed.
  it("blocks a search over a file the map indexes", async () => {
    const nodes = [...NODES, { id: "c", name: "trail", path: "extensions/orchestrator/trail.ts" }];
    const { root, r, c } = await armed(nodes);
    try {
      const result = await toolCall(r, c, { toolName: "bash", input: { command: "rg foo extensions/orchestrator/trail.ts" } });
      assert.equal(blocked(result), true);
      assert.match(reasonOf(result), /trail_find_code/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("blocks a search whose latest operand is a bare directory", async () => {
    const { root, r, c } = await armed();
    try {
      assert.equal(blocked(await toolCall(r, c, { toolName: "bash", input: { command: "grep foo package.json src" } })), true, "one directory operand keeps the gate");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("blocks an absolute search path that lands on an indexed file inside the checkout", async () => {
    const { root, r, c } = await armed();
    try {
      const result = await toolCall(r, c, { toolName: "bash", input: { command: `rg authenticate ${join(root, "src/auth.ts")}` } });
      assert.equal(blocked(result), true, "a path-qualified absolute path is the same file, so it is still navigation");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("blocks the grep tool when it targets an indexed file", async () => {
    const { root, r, c } = await armed();
    try {
      assert.equal(blocked(await toolCall(r, c, { toolName: "grep", input: { pattern: "authenticate", path: "src/auth.ts" } })), true);
      assert.equal(blocked(await toolCall(r, c, { toolName: "find", input: { path: "src" } })), true, "a directory the map holds files beneath is navigation");
      assert.equal(blocked(await toolCall(r, c, { toolName: "grep", input: { pattern: "authenticate", path: "src/" } })), true);
      assert.equal(await toolCall(r, c, { toolName: "grep", input: { pattern: "name", path: "package.json" } }), undefined, "an unindexed file is not navigation");
      assert.equal(await toolCall(r, c, { toolName: "find", input: { path: "docs" } }), undefined, "a directory with no indexed file beneath is not navigation");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Fresh checkout map build", () => {
  it("starts one background build on the first substantive prompt and fails that turn open", async () => {
    const root = makeTempDir("trail-behavior-fresh-");
    try {
      const log = turnLog();
      const r = register({ logger: log.logger });
      const c = await start(r, ctx(root));
      const event = promptEvent("locate the authentication implementation");
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      assert.deepEqual(r.calls.map(call => call.args[0]), ["build"], "one bounded build, no retrieval");
      assert.equal(log.exits.at(-1)!.decision, "graph_building");
      assert.ok(c.status.some(status => /syncing/.test(status.text ?? "")), "the footer says the map is being built");
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.equal(result?.message?.customType, "trail-turn-context");
      assert.equal(result?.message?.display, false);
      assert.match(result?.message?.content ?? "", /trail build/);
      assert.match(result?.message?.content ?? "", /trail_find_code/);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined, "fail open while it builds");
      // A second prompt never starts a second build.
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      assert.equal(r.calls.filter(call => call.args[0] === "build").length, 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a control prompt from starting a build", async () => {
    const root = makeTempDir("trail-behavior-fresh-control-");
    try {
      const r = register();
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent("yes"), c);
      assert.deepEqual(r.calls, []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("builds in a worktree whose main checkout is on trail but has no wiring file", async () => {
    const main = makeTempDir("trail-behavior-pending-main-");
    const worktree = linkedWorktree(main);
    try {
      // ".trail/cache" only marks a checkout on trail; without a wiring file
      // there is no map to seed from, so this worktree must build its own.
      mkdirSync(join(main, ".trail/cache"), { recursive: true });
      const log = turnLog();
      const r = register({ logger: log.logger });
      const c = await start(r, ctx(worktree));
      const event = promptEvent("locate the authentication implementation");
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      assert.deepEqual(r.calls.map(call => call.args[0]), ["build"], "one background build, never a seed of a map that does not exist");
      assert.equal(log.exits.at(-1)!.decision, "graph_building");
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.match(result?.message?.content ?? "", /trail build/);
      assert.equal(await toolCall(r, c, { toolName: "read", input: { path: "src/other.ts" } }), undefined, "the turn fails open");
      assert.equal(await toolCall(r, c, { toolName: "bash", input: { command: "rg authenticate" } }), undefined, "no gate is armed");
    } finally { rmSync(worktree, { recursive: true, force: true }); rmSync(main, { recursive: true, force: true }); }
  });
});

describe("Query fallback for long prompts", () => {
  it("retries once with the first sentence when the clamped query finds nothing", async () => {
    const root = mapRoot(NODES);
    try {
      const log = turnLog();
      const r = register({ logger: log.logger, results: [{ stdout: JSON.stringify({ hits: [] }) }, { stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      const event = promptEvent(longTask());
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      const asks = r.calls.filter(call => call.args[0] === "ask");
      assert.equal(asks.length, 2, "one clamped attempt plus one keyword-shaped fallback");
      const fallback = String(asks[1]!.args[1]);
      assert.ok(fallback.length <= 200, `the fallback stays keyword-shaped (${fallback.length})`);
      assert.ok(fallback.startsWith("locate the authentication implementation"), fallback);
      assert.equal(event.systemPromptOptions.sections.trail, undefined);
      assert.match(result?.message?.content ?? "", /src\/auth\.ts:12/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not retry when the first attempt fails", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ code: 1, stderr: "boom" }] });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](promptEvent(longTask()), c);
      assert.equal(r.calls.filter(call => call.args[0] === "ask").length, 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Injection without structured prompt options", () => {
  it("returns the guidance and hits as a replacement system prompt", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register({ results: [{ stdout: ASK_OUTPUT }] });
      const c = await start(r, ctx(root));
      // No systemPromptOptions: another extension forced the prompt.
      const event = { messageType: "user", prompt: "locate the authentication implementation", systemPrompt: "base prompt" };
      const result = await r.handlers.get("before_agent_start")![0](event, c);
      assert.match(result.systemPrompt, /^base prompt/);
      assert.match(result.systemPrompt, /trail_find_code/);
      assert.match(result.systemPrompt, /src\/auth\.ts:12/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the guidance for a control prompt too", async () => {
    const root = mapRoot(NODES);
    try {
      const r = register();
      const c = await start(r, ctx(root));
      const result = await r.handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "yes", systemPrompt: "base" }, c);
      assert.match(result.systemPrompt, /trail_find_code/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Production registration (registerTrail)", () => {
  it("registers the tools and every handler through the real entry point", async () => {
    const root = makeTempDir("trail-behavior-register-");
    try {
      execFileSync("git", ["init", "-q", root], { env: isolatedGitEnv() });
      settings(root, { trail_enable: true });
      clearSettingsCache();
      const mock = mockPi();
      trail.registerTrail(mock.pi as any);
      // print mode keeps this test off the real trail binary: it is the one
      // startup shape that skips the probe while still registering the tools.
      const c = { ...ctx(root), mode: "print" };
      await mock.handlers.get("session_start")![0]({ reason: "startup" }, c);
      assert.deepEqual([...mock.tools.keys()].sort(), ["trail_blast_radius", "trail_file_api", "trail_find_all", "trail_find_code", "trail_refresh", "trail_repo_map", "trail_trace_calls"]);
      for (const name of ["session_start", "tool_call", "tool_result", "before_agent_start", "session_shutdown"]) assert.ok(mock.handlers.get(name)?.length, `${name} handler is wired`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Worktree kill switch", () => {
  it("honours a linked worktree's own trail_enable:false over the main checkout", () => {
    const main = makeTempDir("trail-behavior-kill-main-");
    const worktree = linkedWorktree(main);
    try {
      settings(main, { trail_enable: true });
      settings(worktree, { trail_enable: false });
      clearSettingsCache();
      assert.equal(trail.trailEnabled(worktree, silentLogger), false);
      settings(worktree, { trail_enable: true });
      clearSettingsCache();
      assert.equal(trail.trailEnabled(worktree, silentLogger), true);
    } finally { rmSync(worktree, { recursive: true, force: true }); rmSync(main, { recursive: true, force: true }); }
  });
});

describe("Tool classification for read accounting", () => {
  it("classifies trail_* tools as Trail reads", () => {
    assert.equal(trail.classifyToolUse("trail_find_code", {}), "trail");
    assert.equal(trail.classifyToolUse("trail_trace_calls", {}), "trail");
  });

  it("classifies source-reading tools as source reads", () => {
    for (const tool of ["read", "grep", "find", "ls"]) assert.equal(trail.classifyToolUse(tool, {}), "source", tool);
  });

  it("classifies a shell command running the trail binary as a Trail read", () => {
    assert.equal(trail.classifyToolUse("bash", { command: "trail ask authentication" }), "trail");
    assert.equal(trail.classifyToolUse("bash", { command: "cd src && trail find_code auth" }), "trail");
  });

  it("classifies anything else as neither", () => {
    assert.equal(trail.classifyToolUse("bash", { command: "rg authenticate" }), null);
    assert.equal(trail.classifyToolUse("write", {}), null);
    assert.equal(trail.classifyToolUse("edit", {}), null);
  });
});

describe("Enablement callback logger", () => {
  it("hands the integration logger to the setting callback", async () => {
    const root = mapRoot(NODES);
    try {
      const seen: unknown[] = [];
      const stub = { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false };
      const r = register({ logger: stub, setting: (_cwd: string, logger?: unknown) => { seen.push(logger); return true; } });
      await start(r, ctx(root));
      assert.deepEqual(seen, [stub], "a `setting: trailEnabled` caller inherits the injected logger");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

/**
 * Searching a directory the map holds nothing beneath is not blind navigation. This is decided by
 * the MAP — never by .gitignore, which can cover tracked, indexed code — and outside the checkout
 * only by ancestry, so a sibling checkout is not judged against this one's map.
 */
describe("unindexedSearch exempts directories the map cannot answer for", () => {
  const root = makeTempDir("trail-unindexed-");
  const mapPaths = new Set(["extensions/orchestrator/trail.ts", "docs/configuration.md", "src/auth.ts"]);
  const sibling = makeTempDir("trail-sibling-");

  beforeEach(() => {
    for (const dir of [".pi/tmp/issue397", "extensions/orchestrator", "docs", "build", "src/v1.2", "vendor"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    // An ignored directory that holds mapped code: the map, not .gitignore, decides.
    mkdirSync(join(root, "vendor/pkg"), { recursive: true });
    writeFileSync(join(root, "vendor/pkg/index.ts"), "export {};\n");
    mkdirSync(join(sibling, ".pi/tmp"), { recursive: true });
  });

  const allowed = (cmd: string, paths = mapPaths): boolean => trail.unindexedSearch(cmd, paths, root, silentLogger);

  /** Runs `body` with HOME pointing at a temp home that holds `.ssh/config` and a symlink into the checkout. */
  const withTempHome = (body: () => void): void => {
    const home = makeTempDir("trail-home-");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "config"), "Host mediaserver\n  HostName 10.0.0.5\n");
    symlinkSync(join(root, "extensions/orchestrator/trail.ts"), join(home, "linked.ts"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try { body(); } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    }
  };

  it("allows a search of gitignored scratch", () => {
    assert.equal(allowed(`grep -rn "E1" .pi/tmp --include=*.md`), true);
    // A redirect is plumbing, not an operand — the live form of the reported command.
    assert.equal(allowed(`rtk grep -rn "E1" .pi/tmp --include=*.md 2>/dev/null`), true);
  });

  it("judges the BASE directory when a search has no path operand", () => {
    // The reported command: a chained `cd` into another checkout, no path argument. The search runs
    // in that base, so the base is what has to be classified.
    const foreign = makeTempDir("trail-foreign-repo-");
    mkdirSync(join(foreign, "src"), { recursive: true });
    assert.equal(allowed(`cd ${foreign} && rg -n "build.?arg" --iglob '!**/node_modules/**' -i | head -25`), true);
    // The sibling checkout: `cd ../other` is the same situation written relatively.
    assert.equal(allowed(`cd ${sibling} && grep -rn "E1"`), true);
  });

  it("still gates a no-operand search that lands in this checkout", () => {
    assert.equal(allowed(`cd ${root} && rg -n "E1"`), false);
    assert.equal(allowed(`grep -rn "E1"`), false);
  });

  it("gates a no-operand search whose base is an ancestor of the checkout", () => {
    // `rg foo ..` recurses back into the map from above.
    assert.equal(allowed(`cd ${join(root, "..")} && grep -rn "E1"`), false);
  });

  it("allows a no-operand search in an unindexed directory of this checkout", () => {
    assert.equal(allowed(`cd .pi/tmp && grep -rn "E1"`), true);
  });

  it("does not let a pattern flag hide an indexed path", () => {
    // `-e PATTERN` means every remaining operand is a path: dropping the first as "the pattern"
    // exempted an indexed file search on the strength of a foreign base.
    const foreign = makeTempDir("trail-foreign-e-");
    assert.equal(allowed(`cd ${foreign} && rg -e PATTERN ${root}/extensions/orchestrator/trail.ts`), false);
    assert.equal(allowed(`cd ${foreign} && grep --regexp=PATTERN ${root}/extensions/orchestrator/trail.ts`), false);
  });

  it("reads -E per binary: boolean for grep, a value for rg", () => {
    const foreign = makeTempDir("trail-foreign-E-");
    // grep -E is extended-regexp, so the next token is the pattern and the path must still be judged.
    assert.equal(allowed(`cd ${foreign} && grep -E PATTERN ${root}/extensions/orchestrator/trail.ts`), false);
    // rg -E takes an encoding, so the token after it is not the pattern.
    assert.equal(allowed(`cd ${foreign} && rg -E utf-8 PATTERN ${root}/extensions/orchestrator/trail.ts`), false);
  });

  it("classifies every search segment, not just the first", () => {
    const foreign = makeTempDir("trail-foreign-multi-");
    assert.equal(allowed(`cd ${foreign}; rg needle; rg secret ${root}/README.md`), false, "a later indexed search cannot ride the first exemption");
    assert.equal(allowed(`cd ${foreign}; rg one; grep two`), true, "all exempt segments stay exempt");
  });

  it("keeps a quoted alternation inside one segment", () => {
    // Splitting `|` naively made `rg 'foo|bar' /indexed.ts` two searches: a pathless one in the
    // foreign base (exempt) and the rest, losing the indexed path.
    const foreign = makeTempDir("trail-foreign-quote-");
    assert.equal(allowed(`cd ${foreign} && rg 'foo|bar' ${root}/extensions/orchestrator/trail.ts`), false);
    assert.equal(allowed(`cd ${foreign} && grep -rn 'a|b' ${root}/docs/configuration.md`), false);
  });

  it("gates when a cd is conditional on an earlier command", () => {
    const foreign = makeTempDir("trail-foreign-cond-");
    // The cd never runs (`false` fails first), so the trailing search happens in the checkout.
    assert.equal(allowed(`cd ${root} && false && cd ${foreign}; rg secret .`), false);
    assert.equal(allowed(`cd ${foreign} || cd ${root}; rg secret .`), false);
  });

  it("consumes the value of long pattern flags", () => {
    const foreign = makeTempDir("trail-foreign-long-");
    // `--regexp needle` supplies the pattern; treating `needle` as a path blocked a valid search.
    assert.equal(allowed(`cd ${foreign} && grep --regexp needle .`), true);
    assert.equal(allowed(`cd ${foreign} && rg --regexp needle .`), true);
  });

  it("treats a pipeline stage as a filter, not a second search", () => {
    // `grep match` reads stdin: it searches no directory, so it must not gate the call on its own.
    assert.equal(allowed(`grep -rn "E1" .pi/tmp | grep match`), true);
    // A `cd` on the right of a pipe never moves this shell, so the trailing search keeps its base.
    assert.equal(allowed(`grep -rn "E1" .pi/tmp | cd /tmp; grep -rn "E1"`), false);
  });

  it("treats a quoted ampersand as part of the pattern", () => {
    const foreign = makeTempDir("trail-foreign-amp-");
    assert.equal(allowed(`cd ${foreign} && rg 'a&b'`), true);
    // A real background job still gates: the cd happens in a subshell.
    assert.equal(allowed(`cd ${foreign} & rg secret .`), false);
  });

  it("consumes ripgrep's ignore-file value", () => {
    assert.equal(allowed(`rg --ignore-file .gitignore extensions/orchestrator/trail.ts`), false);
  });

  it("classifies a pipeline stage that names an explicit path", () => {
    // A stage usually reads stdin, but `… | rg secret <indexed file>` really does search that file.
    assert.equal(allowed(`grep -rn "E1" .pi/tmp | grep secret extensions/orchestrator/trail.ts`), false);
    // A pure filter still passes: it searches no directory.
    assert.equal(allowed(`grep -rn "E1" .pi/tmp | grep secret`), true);
  });

  it("keeps a quoted flag value in one token", () => {
    // `--ignore-file '/tmp/ignore rules'`: the second whitespace token belongs to the flag value,
    // so the following operand is not mistaken for the pattern.
    assert.equal(allowed(`rg --ignore-file "/tmp/ignore rules" extensions/orchestrator/trail.ts`), false);
  });

  it("does not treat an escaped quote as opening a value", () => {
    const foreign = makeTempDir("trail-foreign-esc-");
    // `foo\'s` is one word: an escaped quote must not swallow the indexed path that follows it.
    assert.equal(allowed(`cd ${foreign} && rg -e foo\\'s ${root}/extensions/orchestrator/trail.ts`), false);
  });

  it("applies git -C to a pipeline stage's base", () => {
    const foreign = makeTempDir("trail-foreign-gitc-");
    writeFileSync(join(foreign, "notes.txt"), "x\n");
    // The file exists under the -C repository, not under this checkout: exempt, not unresolvable.
    assert.equal(allowed(`grep -rn "E1" .pi/tmp | git -C ${foreign} grep needle notes.txt`), true);
  });

  it("allows the reported home-file search by expanding its tilde", () => {
    // The reported command: `~/.ssh/config` searched relative to the HOME of the session.
    withTempHome(() => {
      assert.equal(allowed(`grep -iA6 "mediaserver" ~/.ssh/config 2>/dev/null | head -20`), true, "a file under the home is outside the checkout");
      assert.equal(allowed("rg foo ~/.ssh/config"), true, "the unquoted operand form");
    });
  });

  it("allows a bare tilde that names the home directory", () => {
    withTempHome(() => {
      assert.equal(allowed("grep -rn PATTERN ~"), true, "home itself is a directory outside the checkout");
    });
  });

  it("blocks a home-relative path that symlinks back into the checkout", () => {
    withTempHome(() => {
      assert.equal(allowed("rg PATTERN ~/linked.ts"), false, "a symlink out of the home is still judged by its target");
    });
  });

  it("exempts a missing home-relative path strictly outside the checkout as outside_checkout_missing", () => {
    const reasons: string[] = [];
    const capturingLogger = { ...silentLogger, debug(event: string, data: any) { if (event === "gate_search_unindexed") reasons.push(String(data?.reason)); } };
    withTempHome(() => {
      assert.equal(trail.unindexedSearch("grep -rn PATTERN ~/definitely-not-here-1128", mapPaths, root, capturingLogger), true);
    });
    assert.deepEqual(reasons, ["outside_checkout_missing"], "a missing path strictly outside checkout is exempt");
  });

  it("does not expand a quoted tilde", () => {
    // The shell leaves `"~"` alone, so `cd "~"` fails and the search runs in this checkout: expanding
    // it on our side approved a target the shell never entered.
    assert.equal(allowed(`cd "~" && rg foo .`), false);
    assert.equal(allowed(`cd '~' && rg foo .`), false);
  });

  it("does not expand a tilde when the command assigns HOME", () => {
    // `HOME=$PWD` re-points `~` at the checkout mid-command; the hook's home would be the wrong one.
    assert.equal(allowed(`rg foo /etc/hosts; HOME="$PWD"; rg foo ~`), false);
    assert.equal(allowed("HOME=$PWD rg foo ~"), false);
  });

  it("does not expand a user-qualified tilde", () => {
    // `~user` is not the session home: leaving it unresolved keeps the gate fail-closed.
    assert.equal(allowed("grep -rn PATTERN ~root/somewhere"), false);
  });

  it("resolves a cd into the home instead of gating on the tilde", () => {
    // Same bug as the operand case: an unexpanded `~` made the base unmodellable, so a search
    // outside the checkout was blocked as if it were project navigation.
    const home = makeTempDir("trail-home-cd-");
    mkdirSync(join(home, "sub"), { recursive: true });
    symlinkSync(root, join(home, "checkout"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      assert.equal(allowed(`cd ${home}/sub && rg foo .`), true, "the absolute form of the same command");
      assert.equal(allowed("cd ~/sub && rg foo ."), true, "the tilde form resolves to the same base");
      assert.equal(allowed("cd ~ && rg foo ."), true, "the home itself is outside the checkout");
      assert.equal(allowed("cd ~/ && rg foo ."), true, "a trailing slash changes nothing");
      assert.equal(allowed("cd ~/checkout && rg foo extensions/orchestrator/trail.ts"), false, "a home symlink into the checkout is no bypass");
      assert.equal(allowed("cd ~/definitely-not-here-1128 && rg foo ."), false, "a missing home-relative target keeps the gate");
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    }
  });

  it("allows a search of a directory the map holds nothing beneath", () => {
    assert.equal(allowed("grep -rn PATTERN build"), true, "build output holds nothing mapped");
    assert.equal(allowed("rg foo src/v1.2/"), true, "so does an unmapped source subdirectory");
  });

  it("keeps the gate when the cd target is not a directory", () => {
    // `cd unindexed.txt; rg foo .` fails and the search still runs in the session directory.
    writeFileSync(join(root, "unindexed.txt"), "not a directory\n");
    assert.equal(allowed("cd unindexed.txt; rg foo ."), false);
    assert.equal(allowed("cd nope; rg foo ."), false, "a missing target is equally unknowable");
  });

  it("keeps the gate when the cd runs in a background job", () => {
    // `cd build & rg foo .` backgrounds the cd, so the search keeps the session directory.
    assert.equal(allowed("cd build & rg foo ."), false);
  });

  it("resolves relative operands against a leading cd", () => {
    // The reported case: the search runs in ANOTHER checkout, so the operand is not ours.
    assert.equal(allowed(`cd ${sibling} && grep -rn E1 .pi/tmp`), true);
    // A cd we cannot model keeps the gate.
    assert.equal(allowed("cd $DIR && rg foo src"), false);
    assert.equal(allowed("cd - && rg foo src"), false);
  });

  it("honours a git -C directory, and gates when it cannot be modelled", () => {
    // `git -C src grep foo util` searches src/util, so an unmapped root-level util proves nothing.
    mkdirSync(join(root, "src/util"), { recursive: true });
    const withSrc = new Set([...mapPaths, "src/util/index.ts"]);
    assert.equal(allowed("git -C src grep foo util", withSrc), false);
    assert.equal(allowed("git -Csrc grep foo util", withSrc), false, "the attached form moves it too");
    assert.equal(allowed("git -C $DIR grep foo util"), false, "an unexpanded target keeps the gate");
    assert.equal(allowed("cd src && git -C util grep foo .", withSrc), false, "the two compose");
    // Only the pre-subcommand region holds git's global options: `-C3` after `grep` is context.
    // With root-level `util` unmapped, an exemption proves the base stayed at the root — had `-C3`
    // been read as a directory, the base would be `./3` and the operand unresolvable.
    mkdirSync(join(root, "util"), { recursive: true });
    assert.equal(allowed("git grep -C3 foo util", withSrc), true, "grep's -C3 is not a directory");
    // Wrappers and assignments are skipped by the parser, so the -C is still found.
    assert.equal(allowed("env FOO=1 git -C src grep foo util", withSrc), false);
    assert.equal(allowed("command git -C src grep foo util", withSrc), false);
    // Repeated -C composes in order, so the last one is not resolved against the session root.
    mkdirSync(join(root, "src/nested"), { recursive: true });
    mkdirSync(join(root, "nested"), { recursive: true });
    const nested = new Set([...mapPaths, "src/nested/x.ts"]);
    assert.equal(allowed("git -C src -C nested grep foo .", nested), false);
    assert.equal(allowed("git -C nested grep foo .", nested), true, "the root-level nested/ is unmapped");
    // Entering a symlink moves the process onto its target, so a later `-C ../x` starts there.
    mkdirSync(join(root, "real/inner"), { recursive: true });
    mkdirSync(join(root, "real/mapped"), { recursive: true });
    mkdirSync(join(root, "mapped"), { recursive: true }); // unmapped decoy at the root
    symlinkSync(join(root, "real/inner"), join(root, "link"), "dir");
    const physical = new Set([...mapPaths, "real/mapped/x.ts"]);
    assert.equal(allowed("git -C link -C ../mapped grep PATTERN .", physical), false);
  });

  it("allows an outside directory only when it cannot recurse back in", () => {
    assert.equal(allowed(`rg foo ${sibling}`), true);
    assert.equal(allowed("rg foo .."), false, "a parent directory recurses back into this checkout");
    assert.equal(allowed("rg foo /"), false, "the filesystem root contains this checkout");
    assert.equal(allowed(`rg foo ${root}`), false, "the root covers the whole map");
  });

  it("keeps the gate for anything the map can answer", () => {
    assert.equal(allowed("rg foo extensions"), false);
    assert.equal(allowed("rg foo extensions/orchestrator"), false);
    assert.equal(allowed("rg foo ."), false);
    assert.equal(allowed("rg foo extensions/orchestrator/trail.ts"), false);
    assert.equal(allowed("rg foo src"), false, "a mapped file lies beneath it");
  });

  it("keeps the gate when the map holds code under an otherwise ignored directory", () => {
    assert.equal(allowed("rg foo vendor", new Set([...mapPaths, "vendor/pkg/index.ts"])), false);
  });

  it("drops a redirection together with its destination", () => {
    // `rg PATTERN > /dev/null` searches the checkout; /dev/null is where output goes.
    assert.equal(allowed("rg PATTERN > /dev/null"), false);
    assert.equal(allowed("grep -rn PATTERN 2> /tmp/errors.log src"), false, "a spaced 2> keeps its destination out of the operands");
  });

  it("keeps a quoted redirection character as a pattern", () => {
    // Quotes are removed by the shell, so `'<'` is grep's pattern — not an operator that
    // shifts `src/auth.ts` into the pattern slot and hides it from the map check.
    assert.equal(allowed("rg '<' src/auth.ts /tmp/other-file"), false);
  });

  it("leaves a search with no path operand to the gate", () => {
    assert.equal(allowed("grep -c PATTERN missing-dir"), false, "a missing path is not evidence of safety");
    assert.equal(allowed("echo hello"), false);
  });

  it("allows a quoted positional pattern with spaces targeting an unindexed file", () => {
    writeFileSync(join(root, ".pi/unindexed.md"), "statuspage 0 PR\n");
    assert.equal(
      allowed("rg -n -C 5 -i 'cron|pause|remove|cleanup|0 PR|statuspage' .pi/unindexed.md | head -n 80"),
      true,
    );
  });

  it("allows a quoted file path with spaces targeting an unindexed file", () => {
    mkdirSync(join(root, ".pi/dir with spaces"), { recursive: true });
    writeFileSync(join(root, ".pi/dir with spaces/unindexed  file.md"), "needle\n");
    assert.equal(allowed(`rg 'needle' '.pi/dir with spaces/unindexed  file.md'`), true);
  });

  it("blocks a quoted pattern with spaces targeting an indexed file", () => {
    writeFileSync(join(root, "src/auth.ts"), "export const a = '0 PR';\n");
    assert.equal(allowed("rg -n -C 5 -i 'cron|0 PR|statuspage' src/auth.ts"), false);
  });

  it("allows a quoted dash-prefixed pattern after -- targeting an unindexed file", () => {
    writeFileSync(join(root, ".pi/unindexed.md"), "-foo bar\n");
    assert.equal(allowed("rg -n -- '-foo bar' .pi/unindexed.md"), true);
  });

  it("blocks an indexed file after -- even when the pattern looks like a flag", () => {
    const foreign = makeTempDir("trail-foreign-eoo-");
    assert.equal(allowed(`cd ${foreign} && rg -- -e ${root}/src/auth.ts`), false);
  });

  it("handles escaped quotes inside a double-quoted pattern without splitting operands", () => {
    writeFileSync(join(root, ".pi/unindexed.md"), 'say "0 PR"\n');
    assert.equal(allowed(`rg "say \\"0 PR\\"" .pi/unindexed.md`), true);
  });

  it("handles concatenated single-quoted escape sequences without splitting operands", () => {
    writeFileSync(join(root, ".pi/unindexed.md"), "it's 0 PR\n");
    assert.equal(allowed(`rg 'it'\\''s 0 PR' .pi/unindexed.md`), true);
  });

  it("fails closed when a search command contains an unclosed quote", () => {
    const foreign = makeTempDir("trail-foreign-unclosed-");
    assert.equal(allowed(`cd ${foreign} && rg 'unclosed ${root}/src/auth.ts`), false);
  });

  it("allows a missing absolute path strictly outside the checkout", () => {
    const reasons: string[] = [];
    const capturingLogger = { ...silentLogger, debug(event: string, data: any) { if (event === "gate_search_unindexed") reasons.push(String(data?.reason)); } };
    assert.equal(trail.unindexedSearch("rg foo /tmp/nonexistent-1705/file", mapPaths, root, capturingLogger), true);
    assert.deepEqual(reasons, ["outside_checkout_missing"]);
  });

  it("allows an external grep whose path list includes a missing file", () => {
    withTempHome(() => {
      assert.equal(allowed("grep -n Host ~/.ssh/config ~/missing-1705/.env"), true);
    });
  });

  it("blocks a missing path inside the checkout", () => {
    assert.equal(allowed("rg foo .pi/missing-1705.md"), false);
  });

  it("blocks a symlink outside the checkout pointing into the checkout with a missing tail", () => {
    const home = makeTempDir("trail-home-sym-");
    symlinkSync(root, join(home, "to-checkout"), "dir");
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      assert.equal(allowed("rg foo ~/to-checkout/missing/file.ts"), false);
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    }
  });

  it("blocks a dangling symlink outside the checkout pointing into the checkout", () => {
    const home = makeTempDir("trail-home-dangling-");
    symlinkSync(join(root, "does-not-exist-1705.ts"), join(home, "dangling-to-checkout"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      assert.equal(allowed("rg foo ~/dangling-to-checkout"), false);
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    }
  });

  it("blocks a missing path descending through an ancestor back into the checkout", () => {
    assert.equal(allowed(`rg foo ${join(dirname(root), basename(root), "missing-1705")}`), false);
  });

  it("blocks an ancestor path collapsed through a missing segment", () => {
    assert.equal(allowed(`rg foo ${join(dirname(root), "missing-1705", "..")}`), false);
  });

  it("blocks shell metacharacters in a missing path under an ancestor of the checkout", () => {
    assert.equal(allowed(`rg foo ${dirname(root)}/*`), false);
  });

  it("blocks a user-qualified tilde even from a foreign working directory", () => {
    const foreign = makeTempDir("trail-foreign-tilde-");
    assert.equal(allowed(`cd ${foreign} && rg foo ~root/somewhere`), false);
  });

  it("blocks non-ENOENT resolution errors outside the checkout", () => {
    withTempHome(() => {
      assert.equal(allowed("rg foo ~/.ssh/config/missing-1705"), false);
    });
  });

  it("keeps a shell operator after an escaped double quote inside the same pattern", () => {
    writeFileSync(join(root, ".pi/unindexed.md"), 'say "0|PR"\n');
    assert.equal(allowed(`rg "say \\"0|PR\\"" .pi/unindexed.md`), true);
  });

  it("allows an explicit stdin dash filter in a pipeline stage", () => {
    assert.equal(allowed(`grep -rn "E1" .pi/tmp | grep match -`), true);
  });

  it("removes POSIX backslash-newline continuations in search path operands", () => {
    writeFileSync(join(root, ".pi/unindexed.md"), "needle\n");
    assert.equal(allowed("rg needle .pi/un\\\nindexed.md"), true);
  });

  it("blocks a symlink-followed parent traversal reaching an indexed file", () => {
    const ext = makeTempDir("trail-ext-sym-");
    mkdirSync(join(root, "src/nested"), { recursive: true });
    writeFileSync(join(root, "src/auth.ts"), "export const secret = 1;\n");
    // Decoy external file: lexical `..` collapse would hit this and wrongly exempt the search.
    writeFileSync(join(ext, "auth.ts"), "decoy\n");
    symlinkSync(join(root, "src/nested"), join(ext, "link"), "dir");
    const reasons: string[] = [];
    const capturingLogger = { ...silentLogger, debug(event: string, data: any) { if (event === "gate_search_unindexed") reasons.push(String(data?.reason)); } };
    assert.equal(trail.unindexedSearch(`rg secret ${join(ext, "link")}/../auth.ts`, mapPaths, root, capturingLogger), false);
    assert.deepEqual(reasons, ["indexed_file"]);
  });

  it("blocks a home-relative symlink-followed parent traversal reaching an indexed file", () => {
    const home = makeTempDir("trail-home-parent-sym-");
    mkdirSync(join(root, "src/nested"), { recursive: true });
    writeFileSync(join(root, "src/auth.ts"), "export const secret = 1;\n");
    writeFileSync(join(home, "auth.ts"), "decoy\n");
    symlinkSync(join(root, "src/nested"), join(home, "link"), "dir");
    const reasons: string[] = [];
    const capturingLogger = { ...silentLogger, debug(event: string, data: any) { if (event === "gate_search_unindexed") reasons.push(String(data?.reason)); } };
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      assert.equal(trail.unindexedSearch("rg secret ~/link/../auth.ts", mapPaths, root, capturingLogger), false);
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    }
    assert.deepEqual(reasons, ["indexed_file"]);
  });

  it("blocks a mixed-quote path operand from taking the missing-path exemption", () => {
    const foreign = makeTempDir("trail-foreign-mixed-");
    assert.equal(allowed(`cd ${foreign} && rg secret ""${root}/src/auth.ts`), false);
  });

  it("blocks an unquoted backslash-escaped path operand from taking the missing-path exemption", () => {
    const foreign = makeTempDir("trail-foreign-bs-");
    assert.equal(allowed(`cd ${foreign} && rg secret \\/${root.slice(1)}/src/auth.ts`), false);
  });

  it("treats backslashes literally inside double-quoted powershell operands", () => {
    writeFileSync(join(root, ".pi/unindexed.md"), "C:\\dir\\\n");
    assert.equal(trail.unindexedSearch('rg "C:\\dir\\" .pi/unindexed.md', mapPaths, root, silentLogger, "powershell"), true);
  });

  it("splits a pipeline after a double-quoted powershell path ending in a backslash", () => {
    const target = process.platform === "win32" ? ".pi/tmp\\" : ".pi/dir\\";
    if (process.platform !== "win32") mkdirSync(join(root, target), { recursive: true });
    assert.equal(trail.unindexedSearch(`rg needle "${target}" | head -n 5`, mapPaths, root, silentLogger, "powershell"), true);
  });

  it("resolves bash cd with a symlink-followed parent logically so checkout searches stay blocked", () => {
    const ext = makeTempDir("trail-ext-cd-");
    mkdirSync(join(ext, "nested"), { recursive: true });
    symlinkSync(join(ext, "nested"), join(root, "outlink"), "dir");
    assert.equal(allowed("cd outlink/.. && rg foo ."), false);
  });

  it("keeps GNU find expressions after -- out of the path operands", () => {
    assert.equal(allowed("find -- .pi/tmp -print"), true);
  });

  it("blocks an unquoted glob operand even when a literal file with that name exists", () => {
    writeFileSync(join(root, ".pi/foo*bar"), "needle\n");
    assert.equal(allowed("rg needle .pi/foo*bar"), false);
  });

  it("blocks an escaped leading tilde instead of expanding it to HOME", () => {
    withTempHome(() => {
      assert.equal(allowed("rg Host \\~/.ssh/config"), false);
    });
  });

  it("preserves unquoted backslashes in path operands", () => {
    const file = join(root, ".pi/back\\slash.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "needle\n");
    assert.equal(allowed("rg needle .pi/back\\slash.md"), true);
  });
});
