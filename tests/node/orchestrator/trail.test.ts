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

describe("Trail enablement, trust, startup, and worktree seeding", () => {
  it("gates tool registration on enabled/trusted/executable/worktree and invalidates on session transitions", async () => {
    assert.equal(register({ enabled: false }).handlers.size, 0);
    const disabled = register({ setting: () => false }); await start(disabled); assert.equal(disabled.tools.size, 0);
    const untrusted = register({ setting: () => true }); await start(untrusted, ctx("/untrusted", false)); assert.equal(untrusted.tools.size, 0);

    // Non-git dir reports n/a (not failed) and registers no tools
    const nonRepo = register({ worktree: () => null });
    const nrCtx = await start(nonRepo);
    assert.deepEqual(nrCtx.status.at(-1), { key: "4b-trail", text: "" });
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

      const res3 = await r.handlers.get("before_agent_start")![0](promptEvent("check authentication and billing flows"), c);
      assert.match(res3?.message?.content ?? "", /src\/billing\.ts:44/);
      assert.doesNotMatch(res3?.message?.content ?? "", /src\/auth\.ts:12/);

      r.handlers.get("tool_result")![0]({ toolName: "edit", input: { path: "src/auth.ts" }, content: [], isError: false }, c);
      assert.match((await r.handlers.get("before_agent_start")![0](promptEvent("check updated authentication handling"), c))?.message?.content ?? "", /src\/auth\.ts:12/);

      for (const h of r.handlers.get("session_compact") ?? []) await h({}, c);
      assert.match((await r.handlers.get("before_agent_start")![0](promptEvent("check authentication after compact"), c))?.message?.content ?? "", /src\/auth\.ts:12/);
    } finally { rmSync(root, { recursive: true, force: true }); }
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
});

describe("Trail non-blocking startup, fail-open syncing, and -- option terminator (#1749)", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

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
