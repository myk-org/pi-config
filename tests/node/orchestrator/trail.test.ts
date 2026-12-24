/** Trail integration contract for #978, #1190, #1685. */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import * as trail from "../../../extensions/orchestrator/trail.js";
import { getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv, withIsolatedHome } from "../helpers/isolated-env.js";

type TrailRun = (args: readonly string[], opts: { cwd: string }) => Promise<{ stdout: string; stderr: string; code: number }>;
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
  const run: TrailRun = async (args, { cwd }) => { calls.push({ args, cwd }); const next = results.shift() ?? {}; return { stdout: next.stdout ?? "", stderr: next.stderr ?? "", code: next.code ?? 0 }; };
  return { run, calls };
}
function promptOptions(options: Partial<NormalizedBuildSystemPromptOptions>): NormalizedBuildSystemPromptOptions {
  return { selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {}, promptGuidelines: [], appendSystemPrompt: "", sections: {}, contextFiles: [], skills: [], cwd: "/repo", ...options } as NormalizedBuildSystemPromptOptions;
}
const promptEvent = (prompt: string, options: Partial<NormalizedBuildSystemPromptOptions> = {}) =>
  ({ messageType: "user", prompt, systemPrompt: "base", systemPromptOptions: promptOptions(options) });
function mapRoot(nodes: Array<{ id: string; name: string; path: string }>, nodeCount = nodes.length) {
  const root = makeTempDir("trail-map-");
  mkdirSync(join(root, "graft/.graph"), { recursive: true });
  writeFileSync(join(root, "graft/.graph/wiring.json"), JSON.stringify({ meta: { nodeCount }, nodes, edges: [] }));
  return root;
}

const defaultRoot = makeTempDir("trail-default-");
let defaultSession = 0;
function ctx(cwd = defaultRoot, trusted = true, sessionId = `session-${++defaultSession}`) {
  const status: Array<{ key: string; text: string | undefined }> = [];
  return { cwd, status, sessionManager: { getSessionId: () => sessionId }, isProjectTrusted: () => trusted, ui: { setStatus: (key: string, text: string | undefined) => status.push({ key, text }) } };
}
const originalArgv = process.argv.slice();
const originalChild = process.env.PI_SUBAGENT_CHILD;
const originalParentSession = process.env.__PI_PARENT_SESSION_ID;
beforeEach(() => { delete process.env.PI_SUBAGENT_CHILD; delete process.env.__PI_PARENT_SESSION_ID; });
afterEach(() => {
  process.argv = originalArgv.slice();
  if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = originalChild;
  if (originalParentSession === undefined) delete process.env.__PI_PARENT_SESSION_ID; else process.env.__PI_PARENT_SESSION_ID = originalParentSession;
});

function register(opts: any = {}) {
  const mock = mockPi();
  const command = runner(opts.results);
  const integration = trail.createTrailIntegration({ enabled: true, executable: async () => true, worktree: () => "/repo", run: command.run, logger: silentLogger, ...opts });
  integration.register(mock.pi as any);
  return { ...mock, ...command, whenReady: integration.whenReady };
}
async function start(r: ReturnType<typeof register>, c = ctx()) {
  await r.handlers.get("session_start")![0]({ reason: "startup" }, c);
  await r.whenReady();
  return c;
}
const savings = (text: string) => [{ type: "text", text }];

describe("Trail enablement, trust, startup, and worktree seeding", () => {
  it("gates tool registration on enabled/trusted/executable/worktree and invalidates on session transitions", async () => {
    assert.equal(register({ enabled: false }).handlers.size, 0);
    const disabled = register({ setting: () => false }); await start(disabled); assert.equal(disabled.tools.size, 0);
    const untrusted = register({ setting: () => true }); await start(untrusted, ctx("/untrusted", false)); assert.equal(untrusted.tools.size, 0);

    // Non-git dir reports n/a (not failed) and registers no tools
    const nonRepo = register({ worktree: () => null });
    const nrCtx = await start(nonRepo);
    assert.deepEqual(nrCtx.status.at(-1), { key: "4b-trail", text: "◤ trail · n/a" });
    assert.equal(nonRepo.tools.size, 0);

    // Missing trail binary probes --version and stops
    const mock = mockPi();
    const cmd = runner([{ code: 1 }]);
    const integration = trail.createTrailIntegration({ enabled: true, worktree: () => "/repo", run: cmd.run, logger: silentLogger });
    integration.register(mock.pi as any);
    const badCtx = ctx();
    await mock.handlers.get("session_start")![0]({ reason: "startup" }, badCtx);
    await integration.whenReady();
    assert.deepEqual(cmd.calls.map((c) => c.args), [["--version"]]);
    assert.equal(mock.tools.size, 0);

    // Transition to untrusted/disabled revokes active tools and zeroes savings
    const root = makeTempDir("trail-trans-");
    try {
      let enabled = true;
      const r = register({ setting: () => enabled });
      await start(r, ctx(root));
      enabled = false;
      const nextCtx = ctx(join(root, "next"), true);
      await r.handlers.get("session_start")![0]({ reason: "new" }, nextCtx);
      await r.whenReady();
      const res = await r.tools.get("trail_repo_map")!.execute("id", {}, undefined, undefined, nextCtx);
      assert.match(res.content[0].text, /disabled|untrusted/i);
      assert.deepEqual(r.emitted.filter((e) => e.event === "pidash:trail-savings").at(-1)?.data, { tokenSavings: 0 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps subagents consumer-only, registers tools for print-mode oneshots, restores on reload/resume, and seeds map-less worktrees via ask", async () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const child = register({ graph: async () => "fresh", retrieve: async () => ({ pointers: ["src/a.ts:1"] }) });
    await start(child);
    assert.ok(child.tools.has("trail_find_code"));
    assert.equal(child.tools.has("trail_refresh"), false);
    assert.equal(child.tools.has("trail_blast_radius"), false);
    delete process.env.PI_SUBAGENT_CHILD;

    process.argv = [process.execPath, "pi", "-p", "prompt"];
    const print = register();
    await start(print);
    assert.deepEqual(print.calls, []);
    assert.ok(print.tools.has("trail_find_code"));
    process.argv = originalArgv.slice();

    // Map-less worktree seeds via ask (not build)
    const main = mapRoot([{ id: "a", name: "a", path: "src/auth.ts" }]);
    const wt = makeTempDir("trail-wt-");
    try {
      mkdirSync(join(main, ".git/worktrees/wt"), { recursive: true });
      writeFileSync(join(main, ".git/worktrees/wt/commondir"), "../..\n");
      writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git/worktrees/wt")}\n`);
      const r = register({ results: [{ stdout: JSON.stringify({ hits: [{ title: "auth", pointer: "src/auth.ts:12" }] }) }] });
      const c = await start(r, ctx(wt));
      assert.deepEqual(c.status.at(-1), { key: "4b-trail", text: "◤ trail · n/a" });
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      assert.equal(r.calls[0]?.args[0], "ask");
    } finally { rmSync(wt, { recursive: true, force: true }); rmSync(main, { recursive: true, force: true }); }
  });
});

describe("Trail prompt-cache stability (#1685), deduplication, repo map, and budgets", () => {
  it("keeps systemPromptOptions byte-identical across turns and deduplicates recurring hits until edit or session_compact", async () => {
    const authHit = { title: "authenticate", pointer: "src/auth.ts:12", code: "export function authenticate() {}" };
    const billingHit = { title: "chargeCard", pointer: "src/billing.ts:44", code: "export function chargeCard() {}" };
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }, { id: "b", name: "chargeCard", path: "src/billing.ts" }]);
    try {
      const r = register({
        results: [
          { stdout: JSON.stringify({ coverage: 0.9, hits: [authHit] }) },
          { stdout: JSON.stringify({ coverage: 0.9, hits: [authHit] }) },
          { stdout: JSON.stringify({ coverage: 0.9, hits: [authHit, billingHit] }) },
          { stdout: JSON.stringify({ coverage: 0.9, hits: [authHit] }) },
          { stdout: JSON.stringify({ coverage: 0.9, hits: [authHit] }) },
        ],
      });
      const c = await start(r, ctx(root));
      const e1 = promptEvent("where is authentication handled?");
      const res1 = await r.handlers.get("before_agent_start")![0](e1, c);
      assert.equal(res1?.systemPrompt, undefined);
      assert.match(res1?.message?.content ?? "", /src\/auth\.ts:12/);

      const e2 = promptEvent("check authentication handling again");
      const res2 = await r.handlers.get("before_agent_start")![0](e2, c);
      assert.deepEqual(e2.systemPromptOptions.sections, e1.systemPromptOptions.sections);
      assert.deepEqual(e2.systemPromptOptions.promptGuidelines, e1.systemPromptOptions.promptGuidelines);
      assert.equal(res2, undefined);
      assert.equal(await r.handlers.get("tool_call")![0]({ toolName: "read", input: { path: "src/auth.ts" } }, c), undefined);

      const res3 = await r.handlers.get("before_agent_start")![0](promptEvent("check authentication and billing flows"), c);
      assert.match(res3?.message?.content ?? "", /src\/billing\.ts:44/);
      assert.doesNotMatch(res3?.message?.content ?? "", /src\/auth\.ts:12/);

      r.handlers.get("tool_result")![0]({ toolName: "edit", input: { path: "src/auth.ts" }, content: [], isError: false }, c);
      assert.match((await r.handlers.get("before_agent_start")![0](promptEvent("check updated authentication handling"), c))?.message?.content ?? "", /src\/auth\.ts:12/);

      for (const h of r.handlers.get("session_compact") ?? []) await h({}, c);
      assert.match((await r.handlers.get("before_agent_start")![0](promptEvent("check authentication after compact"), c))?.message?.content ?? "", /src\/auth\.ts:12/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not repeat a pointer that is still in context after a reload", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const hits = { stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:12" }] }) };
    try {
      const before = register({ results: [hits] });
      const first = await before.handlers.get("before_agent_start")![0](promptEvent("where is authentication handled?"), await start(before, ctx(root)));
      assert.match(first?.message?.content ?? "", /src\/auth\.ts:12/);

      const inContext = (messages: unknown[]) => ({ ...ctx(root), sessionManager: { getSessionId: () => "reloaded", buildSessionProjection: () => ({ messages }) } });
      const reloaded = register({ results: [hits] });
      const kept = await start(reloaded, inContext([{ role: "custom", ...first.message }]));
      assert.equal(await reloaded.handlers.get("before_agent_start")![0](promptEvent("where is authentication handled?"), kept), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("repeats a pointer after a reload when a file was edited since", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const hits = { stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:12" }] }) };
    try {
      const before = register({ results: [hits] });
      const first = await before.handlers.get("before_agent_start")![0](promptEvent("where is authentication handled?"), await start(before, ctx(root)));
      const messages = [{ role: "custom", ...first.message }, { role: "toolResult", toolName: "edit", isError: false, content: [] }];
      const edited = register({ results: [hits] });
      const reloaded: any = { ...ctx(root), sessionManager: { getSessionId: () => "reloaded", buildSessionProjection: () => ({ messages }) } };
      const c = await start(edited, reloaded);
      const again = await edited.handlers.get("before_agent_start")![0](promptEvent("where is authentication handled?"), c);
      assert.match(again?.message?.content ?? "", /src\/auth\.ts:12/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("sends a failure note once per outage", async () => {
    let failing = true;
    const r = register({ graph: async () => "fresh", retrieve: async () => { if (failing) throw new Error("trail is down"); return { pointers: ["src/a.ts:1"] }; } });
    const c = await start(r);
    const ask = async () => (await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c))?.message?.content;
    assert.match(await ask() ?? "", /trail is down/);
    assert.equal(await ask(), undefined);
    failing = false;
    assert.match(await ask() ?? "", /src\/a\.ts:1/);
    failing = true;
    assert.match(await ask() ?? "", /trail is down/);
  });

  it("fails retrieval open on timeout, preserves cold budget across failures, switches to warm after success, and re-arms on new session", async () => {
    const makeCapture = () => {
      const entries: Array<{ message: string; data: any }> = [];
      return {
        logger: { debug(m: string, d: any) { entries.push({ message: m, data: d }); }, info() {}, warn() {}, error() {}, isDebugEnabled: () => true },
        budgets: () => entries.filter((e) => e.message === "retrieval_budget").map((e) => [e.data.cold, e.data.budgetMs, e.data.attempt]),
      };
    };

    // Timeout fails open & keeps cold budget across consecutive failures, then re-arms on new session
    const c1 = makeCapture();
    const stalled = register({ graph: async () => "fresh", coldTimeoutMs: 20, retrieve: async () => new Promise(() => {}), logger: c1.logger });
    const s1 = await start(stalled);
    const r1 = await stalled.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), s1);
    assert.match(r1?.message?.content ?? "", /timed out/i);
    assert.equal(await stalled.handlers.get("tool_call")![0]({ toolName: "bash", input: { command: "rg authentication" } }, s1), undefined);
    await stalled.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), s1);
    const s2 = ctx();
    await stalled.handlers.get("session_start")![0]({ reason: "new" }, s2);
    await stalled.whenReady();
    await stalled.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), s2);
    assert.deepEqual(c1.budgets(), [[true, 20, 1], [true, 20, 2], [true, 20, 1]]);

    // Successful retrieval transitions to warm ceiling (2000ms)
    const c2 = makeCapture();
    const warm = register({ graph: async () => "fresh", coldTimeoutMs: 1_000, retrieve: async () => ({ pointers: ["src/a.ts:1"] }), logger: c2.logger });
    const s3 = await start(warm);
    await warm.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), s3);
    await warm.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), s3);
    assert.deepEqual(c2.budgets().map(([cold, ms]) => [cold, ms]), [[true, 1_000], [false, 2_000]]);
  });

  it("shows repo map once per session then redirects, rejects escaping symlinks, and routes telemetry exclusively to injected logger", async () => {
    const root = mapRoot([{ id: "a", name: "a", path: "src/auth.ts" }]);
    const outside = makeTempDir("trail-outside-");
    const restoreHome = withIsolatedHome(makeTempDir("trail-log-home-"));
    const prevSid = (globalThis as any).__piConfigSessionId;
    setGlobalSessionId(`trail-inj-${process.pid}-${Date.now()}`);
    const prodLog = getPiLogPath("trail")!;
    rmSync(dirname(prodLog), { recursive: true, force: true });
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(outside, "secret.ts"), "secret");
      symlinkSync(join(outside, "secret.ts"), join(root, "src", "escape.ts"));

      const events: string[] = [];
      const stub = { debug(m: string) { events.push(m); }, info(m: string) { events.push(m); }, warn(m: string) { events.push(m); }, error(m: string) { events.push(m); }, isDebugEnabled: () => true };
      const r = register({ graph: async () => "fresh", logger: stub, results: [{ stdout: "map output" }] });
      const c = await start(r, ctx(root, true, "fake-sess"));

      assert.match((await r.tools.get("trail_repo_map")!.execute("1", {}, undefined, undefined, c)).content[0].text, /map output/);
      assert.match((await r.tools.get("trail_repo_map")!.execute("2", {}, undefined, undefined, c)).content[0].text, /trail_find_code/);
      assert.equal(r.calls.length, 1);

      const esc = await r.tools.get("trail_file_api")!.execute("3", { path: "src/escape.ts" }, undefined, undefined, c);
      assert.match(esc.content[0].text, /project/i);
      assert.equal(existsSync(prodLog), false);
      assert.ok(events.length > 0);
    } finally {
      if (prevSid === undefined) { delete (globalThis as any).__piConfigSessionId; delete process.env.__PI_CONFIG_SESSION_ID; }
      else setGlobalSessionId(prevSid);
      restoreHome();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("Trail savings persistence, build locking, child dirty signals, and wiring cache (#1190)", () => {
  it("persists/restores savings across reloads, handles corrupt stores, resets on new session, and formats compact footer without node/read counts", async () => {
    const root = makeTempDir("trail-savings-");
    try {
      const first = register({ graph: async () => "fresh" });
      const c1 = await start(first, ctx(root, true, "agg-sess"));
      first.handlers.get("tool_result")![0]({ toolName: "trail_repo_map", input: {}, content: savings("[trail] tokens saved ≈ 250"), isError: false }, c1);

      const second = register({ graph: async () => "fresh" });
      const c2 = ctx(root, true, "agg-sess");
      await second.handlers.get("session_start")![0]({ reason: "reload" }, c2);
      await second.whenReady();
      second.handlers.get("tool_result")![0]({ toolName: "trail_repo_map", input: {}, content: savings("[trail] tokens saved ≈ 350"), isError: false }, c2);
      assert.match(c2.status.at(-1)?.text ?? "", /~600 tok saved/);

      // New session publishes zero
      await second.handlers.get("session_start")![0]({ reason: "new" }, ctx(root, true, "new-sess"));
      await second.whenReady();
      assert.deepEqual(second.emitted.filter((e) => e.event === "pidash:trail-savings").at(-1)?.data, { tokenSavings: 0 });

      // Corrupt store falls back safely
      const store = join(root, ".pi/tmp", readdirSync(join(root, ".pi/tmp")).find((n) => n.endsWith(".json"))!);
      writeFileSync(store, "{broken", { mode: 0o600 });
      const third = register({ graph: async () => "fresh" });
      const c3 = ctx(root, true, "agg-sess");
      await third.handlers.get("session_start")![0]({ reason: "reload" }, c3);
      await third.whenReady();
      assert.doesNotMatch(c3.status.at(-1)?.text ?? "", /tok saved/);

      // Footer formatting invariants
      const theme = { fg: (color: string, v: string) => `<${color}>${v}</${color}>` };
      const formatted = trail.formatTrailFooter({ state: "ready", tokenSavings: 1_098_359, trailReads: 3, sourceReads: 9 }, theme);
      assert.match(formatted, /~1\.1M tok saved/);
      assert.doesNotMatch(formatted, /nodes|reads/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("enforces build locks (alive owner, replacement reclamation, contention warning), rebuilds via trail_refresh, and writes child dirty signals at worktree root", async () => {
    const root = mapRoot([{ id: "a", name: "a", path: "src/a.ts" }]);
    const gitRoot = makeTempDir("trail-child-root-");
    try {
      const lock = join(root, "graft/.graph/pi-build.lock");
      writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "owner" }));
      utimesSync(lock, 0, 0);
      assert.equal(trail.acquireBuildLock(root, undefined, silentLogger), null);

      // Contended trail_refresh warns and skips
      const warnings: string[] = [];
      const rLocked = register({ results: [{ stdout: "built" }], logger: { debug() {}, info() {}, warn(m: string) { warnings.push(m); }, error() {}, isDebugEnabled: () => false } });
      const cLocked = await start(rLocked, ctx(root));
      assert.match((await rLocked.tools.get("trail_refresh")!.execute("id", {}, undefined, undefined, cLocked)).content[0].text, /skipped|failed/i);
      assert.deepEqual(warnings, ["refresh_locked"]);

      // Replacement lock preserved during dead-owner reclamation
      writeFileSync(lock, JSON.stringify({ pid: 999_999_999, token: "dead" }));
      assert.equal(trail.acquireBuildLock(root, () => writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "replacement" }), { flag: "wx" }), silentLogger), null);
      assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "replacement");
      rmSync(lock, { force: true });

      // Failed trail_refresh logs refresh_end at warn with exit code & ok:false
      const failEvents: Array<{ level: string; message: string; data: any }> = [];
      const rFail = register({
        results: [{ code: 3, stderr: "build failed" }],
        logger: { debug() {}, info(m: string, d: any) { failEvents.push({ level: "info", message: m, data: d }); }, warn(m: string, d: any) { failEvents.push({ level: "warn", message: m, data: d }); }, error() {}, isDebugEnabled: () => false },
      });
      const cFail = await start(rFail, ctx(root));
      assert.match((await rFail.tools.get("trail_refresh")!.execute("id", {}, undefined, undefined, cFail)).content[0].text, /failed|skipped/i);
      const failEnd = failEvents.filter((e) => e.message === "refresh_end");
      assert.equal(failEnd.length, 1);
      assert.equal(failEnd[0]!.level, "warn");
      assert.equal(failEnd[0]!.data.code, 3);
      assert.equal(failEnd[0]!.data.ok, false);

      // Explicit trail_refresh succeeds after stale edit
      const rOk = register({ results: [{ stdout: "built" }] });
      const cOk = await start(rOk, ctx(root));
      rOk.handlers.get("tool_result")![0]({ toolName: "edit", input: { path: "src/a.ts" }, content: [], isError: false }, cOk);
      assert.match(cOk.status.at(-1)?.text ?? "", /stale/);
      assert.match((await rOk.tools.get("trail_refresh")!.execute("id", {}, undefined, undefined, cOk)).content[0].text, /rebuilt/i);

      // Child dirty signal lands at git worktree root, not nested cwd
      execFileSync("git", ["init", "-q", gitRoot], { env: isolatedGitEnv() });
      const nested = join(gitRoot, "nested");
      mkdirSync(nested);
      process.env.PI_SUBAGENT_CHILD = "1";
      process.env.__PI_PARENT_SESSION_ID = "parent";
      const child = register({ graph: async () => "fresh" });
      const childCtx = await start(child, ctx(nested, true, "child"));
      child.handlers.get("tool_result")![0]({ toolName: "edit", input: { path: "src/a.ts" }, content: [], isError: false }, childCtx);
      assert.equal(existsSync(join(nested, ".pi")), false);
      assert.equal(readdirSync(join(gitRoot, ".pi/tmp")).some((n) => n.endsWith(".dirty")), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(gitRoot, { recursive: true, force: true });
    }
  });

  it("caches wiring.json blast-radius hints preserving edge order and refreshes on disk updates (#1190)", async () => {
    trail.clearTrailWiringCache();
    const root = makeTempDir("trail-blast-");
    const wiringPath = join(root, "graft/.graph/wiring.json");
    try {
      mkdirSync(join(root, "graft/.graph"), { recursive: true });
      writeFileSync(wiringPath, JSON.stringify({
        meta: { nodeCount: 4 },
        nodes: [
          { id: "t1", name: "fnOne", path: "src/target.ts" },
          { id: "t2", name: "fnTwo", path: "src/target.ts" },
          { id: "c1", name: "callerA", path: "src/a.ts" },
          { id: "c2", name: "callerB", path: "src/b.ts" },
        ],
        edges: [
          { source: "c2", target: "t2", relation: "calls" },
          { source: "t1", target: "t2", relation: "calls" },
          { source: "c1", target: "t1", relation: "imports" },
        ],
      }));
      assert.equal(trail.trailNodes(root, silentLogger), 4);
      const r = register({ worktree: () => root });
      const c = await start(r, ctx(root));
      const hint1 = await r.handlers.get("tool_result")![0]({ toolName: "edit", input: { path: "src/target.ts" }, isError: false, content: [] }, c);
      assert.deepEqual(hint1.content[0].text.split("\n").slice(1), [" • calls ← callerB (b.ts)", " • imports ← callerA (a.ts)"]);

      writeFileSync(wiringPath, JSON.stringify({
        meta: { nodeCount: 42 },
        nodes: [{ id: "t1", name: "fnOne", path: "src/target.ts" }, { id: "c3", name: "callerC", path: "src/c.ts" }],
        edges: [{ source: "c3", target: "t1", relation: "calls" }],
      }));
      assert.equal(trail.trailNodes(root, silentLogger), 42);
      const hint2 = await r.handlers.get("tool_result")![0]({ toolName: "write", input: { path: "src/target.ts" }, isError: false, content: [] }, c);
      assert.match(hint2.content[0].text, /callerC \(c\.ts\)/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Trail inverted search gate targetsTrailMap (#1735)", () => {
  it("blocks only operands targeting realRoot, ancestors, mapPaths, or statically unknowable paths", () => {
    const root = makeTempDir("trail-1735-root-");
    const sibling = makeTempDir("trail-1735-sibling-");
    const home = makeTempDir("trail-1735-home-");
    const restoreHome = withIsolatedHome(home);
    const mapPaths = new Set(["src/auth.ts", "src/deleted-indexed.ts", "pkg/removed/index.ts", "pkg/stale-dir/old.ts"]);
    const mapDirs = new Set([".", "src", "pkg", "pkg/removed", "pkg/stale-dir"]);
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, "pkg"), { recursive: true });
      writeFileSync(join(root, "src/auth.ts"), "export const auth = 1;\n");
      // Regular file replacing a previously-mapped directory before Trail refreshes its graph
      writeFileSync(join(root, "pkg/stale-dir"), "plain file\n");
      mkdirSync(join(home, ".pi/agent/npm/node_modules/pi-orchestrator-config"), { recursive: true });
      mkdirSync(join(home, ".pi/agent/extensions"), { recursive: true });
      symlinkSync(join(root, "src/auth.ts"), join(sibling, "link-auth.ts"));
      symlinkSync(root, join(sibling, "back-link"));
      symlinkSync(join(root, "src/does-not-exist.ts"), join(sibling, "dangling"));

      const predicateCases: Array<[string, boolean, string, { mapDirs?: ReadonlySet<string>; isFile?: boolean }?]> = [
        [root, true, "checkout root"],
        [dirname(root), true, "ancestor of checkout root"],
        [join(root, "src/auth.ts"), true, "exact mapPath"],
        [join(root, "src"), true, "ancestor dir of mapPath"],
        [join(root, "src"), true, "ancestor dir via cached mapDirs", { mapDirs }],
        [join(root, "pkg/removed"), true, "missing dir with mapped child"],
        [join(root, "pkg/stale-dir"), false, "regular file replacing stale mapped dir", { mapDirs, isFile: true }],
        [join(root, "src2"), false, "prefix-similar unindexed dir"],
        [join(root, ".pi/extensions"), false, "missing unindexed internal dir"],
        [join(root, ".pi/extensions"), false, "missing unindexed internal dir via cached mapDirs", { mapDirs }],
        [join(sibling, "other.ts"), false, "outside checkout"],
      ];
      for (const [resolvedPath, expected, label, opts] of predicateCases) {
        assert.equal(trail.targetsTrailMap(resolvedPath, root, mapPaths, opts), expected, `targetsTrailMap: ${label}`);
      }

      const searchCases: Array<[string, boolean, string]> = [
        [
          `rg -L -n -g '*.{ts,js,mjs}' "skill-maintenance" ~/.pi/agent/npm/node_modules/pi-orchestrator-config/ ~/.pi/agent/extensions/ ~/.pi/agent/git/ .pi/extensions/ 2>/dev/null | head -30`,
          true,
          "exact #1735 repro with mixed external and missing .pi/extensions/",
        ],
        [`rg "needle" .pi/extensions/`, true, "missing internal unindexed path"],
        [`rg "needle" nonexistent/nested/dir/`, true, "missing nested internal unindexed path"],
        [`rg "needle" ${sibling} .pi/extensions/`, true, "mixed external and missing internal unindexed paths"],
        [`rg "needle" src/deleted-indexed.ts`, false, "missing internal path present in mapPaths"],
        [`rg "needle" pkg/removed`, false, "missing internal dir with mapPaths beneath"],
        [`rg "needle" src/auth.ts`, false, "existing indexed file"],
        [`rg "needle" src`, false, "existing indexed dir"],
        [`rg "needle" .`, false, "checkout root"],
        [`rg "needle" ..`, false, "ancestor of checkout root"],
        [`rg "needle" ${sibling}/link-auth.ts`, false, "symlink into checkout targeting indexed file"],
        [`rg "needle" ${sibling}/back-link/src/deleted-indexed.ts`, false, "symlink into checkout with missing indexed tail"],
        [`rg "needle" ${sibling}/dangling`, false, "dangling symlink"],
        [`rg "needle" .pi/missing/../src/auth.ts`, false, "parent traversal over missing path"],
        [`rg "needle" src/*`, false, "active unquoted glob"],
        [`rg "needle" "$DIR"`, false, "double-quoted variable expansion"],
        [`rg "unclosed .pi/extensions/`, false, "unclosed quote"],
        [`rg "needle" ""${root}/src/auth.ts`, false, "unquoted quote on missing path"],
        [`rg "needle" .pi/ext\\ensions/`, false, "unquoted escape on missing path"],
        [`rg "needle" pkg/stale-dir`, true, "regular file replacing stale mapped dir"],
        [`git -C ${root} grep needle`, false, "git -C into checkout"],
        [`git grep needle HEAD`, false, "git grep tree-ish ref must stay fail-closed"],
        [`git grep needle -- :/src/auth.ts`, false, "git grep repo-root pathspec must stay fail-closed"],
        [`git grep needle -- ':(top)src'`, false, "git grep magic pathspec must stay fail-closed"],
        [`rg "needle" .pi/extensions/ | rg "secret" src/auth.ts`, false, "pipeline stage targeting indexed path"],
        [`find .pi/extensions -maxdepth 1 -name '*.md' 2>/dev/null | head -5`, true, "find on missing unindexed path with expression predicates"],
        [`find -L .pi/extensions -type f -name '*.ts'`, true, "find with pre-path -L flag on unindexed path"],
        [`find -x .pi/extensions -name '*.ts'`, true, "find with BSD -x pre-path flag on unindexed path"],
        [`find -P -O3 -D stat -f .pi/extensions -- .pi/other \\( -name '*.md' -o -name '*.ts' \\)`, true, "find with pre-path flags, BSD -f, --, and escaped expression group"],
        [`find .pi/extensions -name -exec`, true, "find literal -exec argument to -name stays allowed"],
        [`find .pi/extensions -path '*/-exec' -o -name -okdir`, true, "find literal action names as predicate args stay allowed"],
        [`find .pi/extensions -regex ".*[.]ts$"`, true, "find double-quoted end-anchored regex stays allowed"],
        [`cd ${sibling}; find -name '*.ts'`, true, "read-only find with default starting point outside checkout"],
        [`find src -maxdepth 1 -name '*.ts'`, false, "find targeting indexed dir"],
        [`find -name '*.ts'`, false, "find without starting point defaults to checkout root"],
        [`find -f src/auth.ts -name '*.ts'`, false, "find BSD -f targeting indexed file"],
        [`find .pi/extensions , src/auth.ts`, false, "find standalone comma before expression is a path, not expression start"],
        [`find .pi/extensions ')' src/auth.ts`, false, "find standalone closing paren before expression is a path, not expression start"],
        [`find .pi/extensions -exec grep needle src/auth.ts {} +`, false, "find with -exec stays fail-closed"],
        [`find .pi/extensions -name -exec -exec grep needle src/auth.ts {} +`, false, "find with -exec after literal -name -exec stays fail-closed"],
        [`find .pi/extensions -name '*.md' -okdir cat {} ';'`, false, "find with -okdir stays fail-closed"],
        [`cd ${sibling}; find . -exec grep needle ${root}/src/auth.ts {} +`, false, "find -exec stays fail-closed even from outside checkout"],
        [`cd ${sibling}; echo hi | find . -exec grep needle ${root}/src/auth.ts {} +`, false, "find -exec in pipeline stage stays fail-closed even from outside checkout"],
        [`find .pi/extensions -name '*.md' "$ACT" grep needle src/auth.ts '{}' +`, false, "find with double-quoted variable in expression stays fail-closed"],
        [`find .pi/extensions -name '*.md' "$[1+1]" grep needle src/auth.ts '{}' +`, false, "find with Bash arithmetic $[...] expansion stays fail-closed"],
        [`find .pi/extensions -name '*.md' $ACT grep needle src/auth.ts '{}' +`, false, "find with unquoted variable in expression stays fail-closed"],
        [`fd -e md . .pi/extensions`, true, "fd -e is extension flag, dot is pattern, path is unindexed"],
        [`fd -etxt . .pi/extensions`, true, "fd attached -etxt value containing x is not -x exec"],
        [`fd '-E*.txt' . .pi/extensions`, true, "fd fully quoted attached exclude glob stays allowed"],
        [`fd -He md . .pi/extensions`, true, "fd bundled trailing value flag consumes its value arg"],
        [`fd -e ts . src`, false, "fd -e with indexed path stays blocked"],
        [`fd -x echo . .pi/extensions`, false, "fd -x exec stays fail-closed even on unindexed paths"],
        [`fd -X echo . .pi/extensions`, false, "fd -X exec-batch stays fail-closed even on unindexed paths"],
        [`fd -xecho . .pi/extensions`, false, "fd attached -x stays fail-closed"],
        [`fd -C . . .pi/extensions`, false, "fd -C base-directory stays fail-closed"],
        [`fd --base-directory=. . .pi/extensions`, false, "fd --base-directory stays fail-closed"],
        [`fd --search-path=. . .pi/extensions`, false, "fd --search-path stays fail-closed"],
        [`fd -e $EXT . .pi/extensions`, false, "fd value flag with active shell expansion stays fail-closed"],
        [`echo hi | find .pi/extensions -name '*.md'`, true, "piped unindexed find sets sawSearch and stays allowed"],
        [`echo hi | find -name '*.ts'`, false, "piped default-root find stays blocked"],
      ];
      for (const [cmd, expected, label] of searchCases) {
        assert.equal(trail.unindexedSearch(cmd, mapPaths, root, silentLogger, "bash", mapDirs), expected, `unindexedSearch: ${label} (${cmd})`);
      }
      assert.equal(
        trail.unindexedSearch(`find .pi/extensions -name '*.md' "$α" grep needle src/auth.ts '{}' +`, mapPaths, root, silentLogger, "powershell", mapDirs),
        false,
        "unindexedSearch: PowerShell non-ASCII double-quoted variable stays fail-closed",
      );
    } finally {
      restoreHome();
      rmSync(root, { recursive: true, force: true });
      rmSync(sibling, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("gates piped/chained filesystem searches via tool_call while allowing stdin filters", async () => {
    const root = makeTempDir("trail-1735-pipe-hook-");
    try {
      mkdirSync(join(root, "graft/.graph"), { recursive: true });
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, ".pi/tmp"), { recursive: true });
      writeFileSync(join(root, "src/auth.ts"), "export const auth = 1;\n");
      writeFileSync(join(root, "graft/.graph/wiring.json"), JSON.stringify({
        meta: { nodeCount: 1 },
        nodes: [{ id: "n1", name: "auth", path: "src/auth.ts" }],
        edges: [],
      }));
      const r = register({
        worktree: () => root,
        results: [{ stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "auth", pointer: "src/auth.ts:L1-L1" }] }) }],
      });
      const c = await start(r, ctx(root));
      await r.handlers.get("before_agent_start")![0](
        { prompt: "locate the authentication implementation", systemPromptOptions: { sections: {} } },
        c,
      );
      const callBash = (command: string) =>
        r.handlers.get("tool_call")![0]({ toolName: "bash", input: { command } }, c);

      for (const allowed of [
        `echo hi | grep hi`,
        `echo hi | grep -r hi -`,
        `echo hi | find .pi/tmp -name '*.md'`,
        `echo hi | fd -He md . .pi/tmp`,
        `echo hi | fd '-E*.txt' . .pi/tmp`,
      ]) {
        assert.equal(await callBash(allowed), undefined, `expected allowed: ${allowed}`);
      }
      for (const blocked of [
        `echo hi | find .pi/tmp -exec grep foo src/auth.ts {} +`,
        `echo hi | find -name '*.ts'`,
        `echo hi | rg foo src/auth.ts`,
        `echo hi | git grep auth`,
        `echo hi | grep -r auth`,
        `echo hi | grep --directories=recurse auth`,
        `echo hi | grep -nd recurse -e auth`,
        `cd .pi/tmp | find -name '*.ts'`,
      ]) {
        const res = await callBash(blocked);
        assert.equal(res?.block, true, `expected blocked: ${blocked}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Trail non-blocking startup, fail-open syncing, and -- option terminator (#1749)", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it("returns from session_start immediately before slow executable or graph settles", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const execGate = deferred<boolean>();
    const graphGate = deferred<"fresh" | "stale" | "absent">();
    try {
      const r = register({
        worktree: () => root,
        executable: () => execGate.promise,
        graph: () => graphGate.promise,
      });
      const c = ctx(root);

      let startDone = false;
      await Promise.resolve(r.handlers.get("session_start")![0]({ reason: "startup" }, c)).then(() => { startDone = true; });
      assert.equal(startDone, true);
      assert.equal(c.status.at(-1)?.text, "◤ trail · syncing…");
      assert.equal(r.tools.size, 0, "tools stay unregistered until binary probe succeeds");

      execGate.resolve(true);
      await new Promise((res) => setTimeout(res, 10));
      assert.ok(r.tools.has("trail_find_code"));

      graphGate.resolve("fresh");
      await r.whenReady();
      assert.equal(c.status.at(-1)?.text, "◤ trail · ✓ synced");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function guidelines(r: ReturnType<typeof register>, c: ReturnType<typeof ctx>, prompt = "locate authentication handler"): Promise<string[] | undefined> {
    const ev = promptEvent(prompt);
    await r.handlers.get("before_agent_start")![0](ev, c);
    return ev.systemPromptOptions.promptGuidelines;
  }
  const hit = () => ({ stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "a", pointer: "src/a.ts:1" }] }) });

  it("keeps the map rule in the prompt while a reloaded session is still syncing", async () => {
    const root = mapRoot([{ id: "a", name: "a", path: "src/a.ts" }]);
    try {
      const c = ctx(root);
      const before = register({ worktree: () => root, graph: async () => "fresh", results: [hit()] });
      await start(before, c);
      const ready = await guidelines(before, c);
      assert.equal(ready?.length, 1);
      await before.handlers.get("session_shutdown")![0]({ reason: "reload" }, c);

      const gate = deferred<boolean>();
      const after = register({ worktree: () => root, executable: () => gate.promise, graph: async () => "fresh" });
      await after.handlers.get("session_start")![0]({ reason: "reload" }, c);
      assert.deepEqual(await guidelines(after, c), ready);
      gate.resolve(true);
      await after.whenReady();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  /** Reload a session while its startup probe is held back, and return the new runtime. */
  async function reloadWhileStarting(root: string, executableBefore: boolean): Promise<ReturnType<typeof register>> {
    const c = ctx(root);
    const before = register({ worktree: () => root, executable: async () => executableBefore, graph: async () => "fresh" });
    await start(before, c);
    await before.handlers.get("session_shutdown")![0]({ reason: "reload" }, c);
    const gate = deferred<boolean>();
    const after = register({ worktree: () => root, executable: () => gate.promise, graph: async () => "fresh" });
    await after.handlers.get("session_start")![0]({ reason: "reload" }, c);
    return after;
  }

  it("keeps the tools registered while a reloaded session is still syncing", async () => {
    const root = mapRoot([{ id: "a", name: "a", path: "src/a.ts" }]);
    try {
      assert.ok((await reloadWhileStarting(root, true)).tools.has("trail_find_code"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("registers no tools early when the session had none", async () => {
    const root = mapRoot([{ id: "a", name: "a", path: "src/a.ts" }]);
    try {
      assert.equal((await reloadWhileStarting(root, false)).tools.size, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the map rule in the prompt when the map disappears", async () => {
    let status = "fresh";
    const r = register({ graph: async () => status, results: [hit()] });
    const c = await start(r);
    const ready = await guidelines(r, c);
    assert.equal(ready?.length, 1);
    await r.handlers.get("session_shutdown")![0]({ reason: "reload" }, c);
    status = "absent";
    await r.handlers.get("session_start")![0]({ reason: "reload" }, c);
    await r.whenReady();
    assert.deepEqual(await guidelines(r, c, "ok"), ready);
  });

  it("keeps the map rule after a turn with a forced system prompt", async () => {
    let status = "fresh";
    const r = register({ graph: async () => status, results: [hit()] });
    const c = await start(r);
    const forced = promptEvent("locate authentication handler");
    (forced.systemPromptOptions as any).forceSystemPrompt = "forced";
    await r.handlers.get("before_agent_start")![0](forced, c);
    status = "absent";
    await r.handlers.get("session_start")![0]({ reason: "reload" }, c);
    await r.whenReady();
    assert.equal((await guidelines(r, c, "ok"))?.length, 1);
  });

  it("drops the map rule while syncing once Trail turned out to be unavailable", async () => {
    let available = async () => true;
    const r = register({ executable: () => available(), graph: async () => "fresh", results: [hit()] });
    const c = await start(r);
    assert.equal((await guidelines(r, c))?.length, 1);
    available = async () => false;
    await r.handlers.get("session_start")![0]({ reason: "reload" }, c);
    await r.whenReady();
    const gate = deferred<boolean>();
    available = () => gate.promise;
    await r.handlers.get("session_start")![0]({ reason: "reload" }, c);
    assert.deepEqual((await guidelines(r, c)) ?? [], []);
    gate.resolve(false);
    await r.whenReady();
  });

  it("drops the map rule once Trail is disabled for the session", async () => {
    let enabled = true;
    const r = register({ setting: () => enabled, graph: async () => "fresh", results: [hit()] });
    const c = await start(r);
    assert.equal((await guidelines(r, c))?.length, 1);
    enabled = false;
    await r.handlers.get("session_start")![0]({ reason: "reload" }, c);
    assert.deepEqual(await guidelines(r, c), []);
  });

  it("fails open in before_agent_start without MAP_RULE while startup probe is syncing", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const execGate = deferred<boolean>();
    try {
      const r = register({
        worktree: () => root,
        executable: () => execGate.promise,
        graph: async () => "fresh",
        results: [{ stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:12" }] }) }],
      });
      const c = ctx(root);
      await r.handlers.get("session_start")![0]({ reason: "startup" }, c);

      const ev = promptEvent("locate authentication handler");
      const turn = await r.handlers.get("before_agent_start")![0](ev, c);
      assert.match(turn?.message?.content ?? "", /background/i);
      assert.deepEqual(ev.systemPromptOptions.promptGuidelines, [], "syncing fast path must not require trail_find_code before tools exist");
      assert.equal(r.calls.length, 0);
      assert.equal(await r.handlers.get("tool_call")![0]({ toolName: "read", input: { path: "src/auth.ts" } }, c), undefined);

      execGate.resolve(true);
      await r.whenReady();
      const readyTurn = await r.handlers.get("before_agent_start")![0](promptEvent("locate authentication handler"), c);
      assert.match(readyTurn?.message?.content ?? "", /src\/auth\.ts:12/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves trail_repo_map quota when called during initPending", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const graphGate = deferred<"fresh" | "stale" | "absent">();
    try {
      const r = register({
        worktree: () => root,
        executable: async () => true,
        graph: () => graphGate.promise,
        results: [{ stdout: "repo map output" }],
      });
      const c = ctx(root);
      await r.handlers.get("session_start")![0]({ reason: "startup" }, c);
      await new Promise((res) => setTimeout(res, 10));

      const earlyMap = await r.tools.get("trail_repo_map")!.execute("1", {});
      assert.match(earlyMap.content[0]!.text, /initializing/i);
      assert.equal(r.calls.length, 0);

      graphGate.resolve("fresh");
      await r.whenReady();
      const liveMap = await r.tools.get("trail_repo_map")!.execute("2", {});
      assert.match(liveMap.content[0]!.text, /repo map output/);
      assert.equal(r.calls.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cancels stale background startup completion on session_shutdown", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const shutdownGate = deferred<boolean>();
    try {
      const rShutdown = register({ worktree: () => root, executable: () => shutdownGate.promise, graph: async () => "fresh" });
      const cShutdown = ctx(root);
      await rShutdown.handlers.get("session_start")![0]({ reason: "startup" }, cShutdown);
      assert.equal(cShutdown.status.at(-1)?.text, "◤ trail · syncing…");
      await rShutdown.handlers.get("session_shutdown")![0]({}, cShutdown);
      const countAfterShutdown = cShutdown.status.length;
      shutdownGate.resolve(true);
      await new Promise((res) => setTimeout(res, 15));
      assert.equal(rShutdown.tools.size, 0, "stale probe after shutdown must not register tools");
      assert.equal(cShutdown.status.length, countAfterShutdown, "stale probe after shutdown must not touch status");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cancels stale background startup completion on reload", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const gen1Exec = deferred<boolean>();
    const gen2Exec = deferred<boolean>();
    try {
      let probeCall = 0;
      const rReload = register({
        worktree: () => root,
        executable: () => (++probeCall === 1 ? gen1Exec.promise : gen2Exec.promise),
        graph: async () => (probeCall === 1 ? "absent" : "fresh"),
      });
      const c1 = ctx(root);
      const c2 = ctx(root);
      await rReload.handlers.get("session_start")![0]({ reason: "startup" }, c1);
      await rReload.handlers.get("session_start")![0]({ reason: "reload" }, c2);

      gen2Exec.resolve(true);
      await rReload.whenReady();
      assert.equal(c2.status.at(-1)?.text, "◤ trail · ✓ synced");

      gen1Exec.resolve(false);
      await new Promise((res) => setTimeout(res, 15));
      assert.equal(c2.status.at(-1)?.text, "◤ trail · ✓ synced");
      assert.ok(rReload.tools.has("trail_find_code"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not report syncing after transitioning to a disabled project", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const execGate = deferred<boolean>();
    try {
      let enabled = true;
      const r = register({
        setting: () => enabled,
        worktree: () => root,
        executable: () => execGate.promise,
        graph: async () => "fresh",
      });
      const c1 = ctx(root);
      await r.handlers.get("session_start")![0]({ reason: "startup" }, c1);
      enabled = false;
      const c2 = ctx(root);
      await r.handlers.get("session_start")![0]({ reason: "new" }, c2);
      const turn = await r.handlers.get("before_agent_start")![0](promptEvent("locate authentication handler"), c2);
      assert.equal(turn, undefined);
      execGate.resolve(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("logs background session_start exceptions at error level with the caught Error", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const errors: unknown[][] = [];
    const errLogger = { debug() {}, info() {}, warn() {}, error(...args: unknown[]) { errors.push(args); }, isDebugEnabled: () => false };
    try {
      const boom = new Error("nfs mount hung");
      const r = register({
        worktree: () => root,
        executable: async () => { throw boom; },
        logger: errLogger,
      });
      const c = ctx(root);
      await r.handlers.get("session_start")![0]({ reason: "startup" }, c);
      await r.whenReady();
      assert.equal(c.status.at(-1)?.text, "◤ trail · failed");
      assert.equal(errors.length, 1);
      assert.equal(errors[0]![0], "session_start_failed");
      assert.equal(errors[0]![1], boom);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("activates only late-registered trail tools via Code Mode fallback without re-enabling unrelated disabled tools", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }, { id: "b", name: "other", path: "src/other.ts" }]);
    const execGate = deferred<boolean>();
    try {
      const registeredTools = new Map<string, any>([
        ["cron_manage", { name: "cron_manage", exposure: "codemode", namespace: { name: "runtime" } }],
      ]);
      let activeTools: string[] = ["read", "bash"];
      const handlers = new Map<string, Handler[]>();
      const pi = {
        events: { emit() {} },
        on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
        registerTool(tool: any) { registeredTools.set(tool.name, tool); },
        getAllTools: () => [...registeredTools.values()],
        getActiveTools: () => [...activeTools],
        setActiveTools: (next: string[]) => { activeTools = [...next]; },
      };
      const integration = trail.createTrailIntegration({
        enabled: true,
        worktree: () => root,
        executable: () => execGate.promise,
        graph: async () => "fresh" as const,
        run: async () => ({ stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:1" }] }), stderr: "", code: 0 }),
        logger: silentLogger,
      });
      integration.register(pi as any);
      await handlers.get("session_start")![0]({ reason: "startup" }, ctx(root));
      assert.equal(activeTools.includes("trail_find_code"), false);

      execGate.resolve(true);
      await integration.whenReady();
      assert.equal(activeTools.includes("trail_find_code"), true, "fallback must activate late-registered trail tools");
      assert.equal(activeTools.includes("cron_manage"), false, "late fallback must never re-enable unrelated inactive tools");

      // With trail_find_code active, indexed non-pointer reads are gated; without any reachable Trail tool, gate fails open
      await handlers.get("before_agent_start")![0](promptEvent("locate authentication handler"), ctx(root));
      assert.equal((await handlers.get("tool_call")![0]({ toolName: "read", input: { path: "src/other.ts" } }, ctx(root)))?.block, true);
      activeTools = ["read", "bash"];
      assert.equal(await handlers.get("tool_call")![0]({ toolName: "read", input: { path: "src/other.ts" } }, ctx(root)), undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips late fallback activation when codemode is registered even if deactivated at runtime", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const execGate = deferred<boolean>();
    try {
      const registeredTools = new Map<string, any>([
        ["codemode", { name: "codemode", exposure: "model-only" }],
      ]);
      let activeTools: string[] = ["read", "bash"];
      const handlers = new Map<string, Handler[]>();
      const pi = {
        events: { emit() {} },
        on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
        registerTool(tool: any) { registeredTools.set(tool.name, tool); },
        getAllTools: () => [...registeredTools.values()],
        getActiveTools: () => [...activeTools],
        setActiveTools: (next: string[]) => { activeTools = [...next]; },
      };
      const integration = trail.createTrailIntegration({
        enabled: true,
        worktree: () => root,
        executable: () => execGate.promise,
        graph: async () => "fresh" as const,
        logger: silentLogger,
      });
      integration.register(pi as any);
      await handlers.get("session_start")![0]({ reason: "startup" }, ctx(root));
      execGate.resolve(true);
      await integration.whenReady();
      assert.deepEqual(activeTools, ["read", "bash"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails open in before_agent_start while a background refresh is in flight", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    const buildGate = deferred<{ stdout: string; stderr: string; code: number }>();
    const calls: Array<{ args: readonly string[]; cwd: string }> = [];
    try {
      const mock = mockPi();
      const integration = trail.createTrailIntegration({
        enabled: true,
        worktree: () => root,
        executable: async () => true,
        run: async (args, { cwd }) => {
          calls.push({ args, cwd });
          if (args[0] === "build") return buildGate.promise;
          return { stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:12" }] }), stderr: "", code: 0 };
        },
        logger: silentLogger,
      });
      integration.register(mock.pi as any);
      const c = ctx(root);
      await mock.handlers.get("session_start")![0]({ reason: "startup" }, c);
      await integration.whenReady();

      const refreshPromise = mock.tools.get("trail_refresh")!.execute("id", {});
      await new Promise((res) => setTimeout(res, 10));
      assert.equal(calls.filter((x) => x.args[0] === "build").length, 1);

      const turn = await mock.handlers.get("before_agent_start")![0](promptEvent("locate authentication handler"), c);
      assert.match(turn?.message?.content ?? "", /background/i);
      assert.equal(calls.filter((x) => x.args[0] === "ask").length, 0);
      assert.equal(await mock.handlers.get("tool_call")![0]({ toolName: "read", input: { path: "src/auth.ts" } }, c), undefined);

      buildGate.resolve({ stdout: "built", stderr: "", code: 0 });
      assert.match((await refreshPromise).content[0]!.text, /rebuilt/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes leading-dash prompts after -- in before_agent_start", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    try {
      const r = register({
        worktree: () => root,
        results: [{ stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "authenticate", pointer: "src/auth.ts:1" }] }) }],
      });
      const c = await start(r, ctx(root));
      const dashPrompt = "- list all authentication handlers in this repo";
      const res = await r.handlers.get("before_agent_start")![0](promptEvent(dashPrompt), c);
      assert.match(res?.message?.content ?? "", /src\/auth\.ts:1/);
      assert.deepEqual(r.calls[0]?.args, ["ask", "--json", "-n", "3", "--source", "--", dashPrompt, "."]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes leading-dash arguments after -- in trail tools without splicing positional --in", async () => {
    const root = mapRoot([{ id: "a", name: "authenticate", path: "src/auth.ts" }]);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/auth.ts"), "export function authenticate() {}\n");
    try {
      const r = register({
        worktree: () => root,
        results: [
          { stdout: "find_code ok" },
          { code: 1, stderr: "no hits" },
          { stdout: "grep ok" },
          { stdout: "callers ok" },
          { stdout: "skeleton ok" },
        ],
      });
      await start(r, ctx(root));

      await r.tools.get("trail_find_code")!.execute("1", { query: "- list items", limit: 5, path: "src/auth.ts" });
      assert.deepEqual(r.calls[0]?.args, ["ask", "--limit", "5", "--in", "src/auth.ts", "--", "- list items", "."]);

      await r.tools.get("trail_find_code")!.execute("2", { query: "--in" });
      assert.equal(r.calls.length, 2, "must not retry-splice positional --in after --");
      assert.deepEqual(r.calls[1]?.args, ["ask", "--limit", "8", "--", "--in", "."]);

      await r.tools.get("trail_find_all")!.execute("3", { pattern: "-flag", fixed: true, path: "src/auth.ts" });
      assert.deepEqual(r.calls[2]?.args, ["grep", "--fixed", "--in", "src/auth.ts", "--", "-flag"]);

      await r.tools.get("trail_trace_calls")!.execute("4", { symbol: "-weirdSym", direction: "out", depth: 2 });
      assert.deepEqual(r.calls[3]?.args, ["callers", "--direction", "out", "--depth", "2", "--", "-weirdSym"]);

      await r.tools.get("trail_file_api")!.execute("5", { path: "src/auth.ts" });
      assert.deepEqual(r.calls[4]?.args, ["skeleton", "--", "src/auth.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
