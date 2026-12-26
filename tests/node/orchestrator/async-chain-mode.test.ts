import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { fireOnComplete, registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.js";

let restoreHome: (() => void) | undefined;
before(() => { restoreHome = withIsolatedHome(makeTempDir("async-chain-mode-home-")); });
after(() => { restoreHome?.(); });

interface SpawnCall {
  agent: string; task: string; cwd: string; agents: Array<{ name: string }>; options: any;
  onComplete?: (result: { text: string; isError: boolean }) => void;
}

function harness(opts: { hasUI?: boolean; confirm?: (title: string, message?: string) => Promise<boolean> } = {}) {
  const cwd = makeTempDir("subagent-async-chain-");
  const confirmCalls: Array<{ title: string; message?: string }> = [];
  const spawns: SpawnCall[] = [];
  const messages: any[] = [];
  let tool: any, failNextSpawn = false, throwNextSpawn = false;
  const pi = {
    registerTool(def: any) { tool = def; }, on() {}, sendMessage(m: any) { messages.push(m); }, events: { on() {}, emit() {} },
  } as any;
  withSubagentChildEnv(undefined, () => {
    registerSubagentTool(
      pi,
      (agent: string, task: string, spawnCwd: string, agents: any[], options?: any) => {
        if (throwNextSpawn) throw new Error("spawn exploded");
        if (failNextSpawn) return { id: "", error: "spawn refused" };
        const id = `job-${spawns.length + 1}`;
        spawns.push({ agent, task, cwd: spawnCwd, agents, options, onComplete: options?.onComplete });
        return { id, model: undefined };
      },
      () => ({ killed: [], errors: [] }),
    );
  });
  const ctx = {
    cwd, hasUI: opts.hasUI ?? false,
    ui: { theme: { fg: (_: string, v: string) => v }, notify() {}, setWorkingMessage() {}, confirm: async (t: string, m?: string) => { confirmCalls.push({ title: t, message: m }); return opts.confirm ? opts.confirm(t, m) : true; } },
    sessionManager: { getCwd: () => cwd, getSessionId: () => "test" },
  };
  return {
    spawns, messages, confirmCalls, ctx,
    setFailNextSpawn: (v: boolean) => { failNextSpawn = v; },
    setThrowNextSpawn: (v: boolean) => { throwNextSpawn = v; },
    run: (params: Record<string, unknown>) => tool.execute("call-1", params, new AbortController().signal, () => {}, ctx),
    text: (result: any) => result.content.map((c: any) => c.text).join("\n"),
    restore: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

function asyncHarness() {
  const cwd = makeTempDir("async-chain-durable-");
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => void>>();
  const messages: any[] = [];
  const previousSetInterval = global.setInterval;
  global.setInterval = (() => ({ unref() {}, [Symbol.toPrimitive]: () => 0 })) as any;
  const pi = {
    on(ev: string, h: (e: unknown, c: any) => void) { (handlers.get(ev) ?? handlers.set(ev, []).get(ev)!).push(h); },
    registerCommand() {}, registerTool() {}, registerMessageRenderer() {}, sendMessage(m: any) { messages.push(m); }, events: new EventEmitter(),
  };
  let api!: ReturnType<typeof registerAsyncAgents>;
  withSubagentChildEnv(undefined, () => {
    api = registerAsyncAgents(pi as any, () => {}, { spawnProcess: fakeSpawnProcess(), discoverAgents: () => ({ agents: [fakeAgent("worker")] }) });
  });
  const ctx = {
    cwd, hasUI: false,
    ui: { theme: { fg: (_: string, v: string) => v }, notify() {}, setWorkingMessage() {}, confirm: async () => true },
    sessionManager: { getCwd: () => cwd, getSessionId: () => "test" },
  };
  const sessionStart = () => handlers.get("session_start")![0]({}, ctx);
  sessionStart();
  const projectTmp = join(cwd, ".pi", "tmp");
  const resultsDir = () => readdirSync(projectTmp).find((n) => n.startsWith(`async-results-pid-${process.pid}`))!;
  return { cwd, api, messages, projectTmp, resultsDir, sessionStart, restore: () => { global.setInterval = previousSetInterval; rmSync(cwd, { recursive: true, force: true }); } };
}

const chain = (cwd: string) => [
  { agent: "worker", task: "step one", cwd, taskId: "-1" },
  { agent: "worker", task: "step two after {previous}", cwd, taskId: "-1" },
];

describe("subagent async chain mode, handoff & validation", () => {
  it("skips registration in subagent child, validates step params/async-only agents, and executes literal/bounded {previous} handoff", async () => {
    let registered: any;
    withSubagentChildEnv("1", () => {
      registerSubagentTool({ registerTool(d: any) { registered = d; }, on() {}, events: { on() {}, emit() {} } } as any, () => ({ id: "x" }), () => ({ killed: [], errors: [] }));
    });
    assert.equal(registered, undefined);

    const h = harness();
    const stepCwd = makeTempDir("subagent-async-chain-step-");
    try {
      mkdirSync(join(stepCwd, ".pi", "agents"), { recursive: true });
      writeFileSync(join(stepCwd, ".pi", "agents", "step-only.md"), "---\nname: step-only\ndescription: local\n---\nbody\n");

      // Missing cwd / sync async-only rejected; async async-only accepted
      const noCwd: any[] = chain(h.ctx.cwd); delete noCwd[1].cwd;
      assert.equal((await h.run({ chain: noCwd, async: true })).isError, true);
      assert.match(h.text(await h.run({ chain: [{ agent: "code-reviewer-quality", task: "r", cwd: h.ctx.cwd }] })), /only run async/);
      assert.equal((await h.run({ chain: [{ agent: "code-reviewer-quality", task: "r", cwd: h.ctx.cwd, taskId: "-1" }], async: true })).isError, undefined);

      // Step 1 spawns alone; step 2 substitutes $ literally, caps >32K, discovers step-local agents; final step does not spawn
      const steps = chain(h.ctx.cwd); steps[1].cwd = stepCwd; delete (steps[1] as any).taskId;
      const res = await h.run({ chain: steps, async: true });
      assert.ok(!res.isError && h.spawns.length === 2);
      const step1 = h.spawns[1];
      const prev = "cost $& and $$ and $` and $'";
      step1.onComplete!({ text: prev, isError: false });
      assert.equal(h.spawns.length, 3);
      assert.equal(h.spawns[2].task, `step two after ${prev}`);
      assert.ok(h.spawns[2].agents.some((a) => a.name === "step-only"));
      h.spawns[2].onComplete!({ text: "done", isError: false });
      assert.equal(h.spawns.length, 3);

      // Huge previous result capped
      await h.run({ chain: chain(h.ctx.cwd), async: true });
      h.spawns[3].onComplete!({ text: "x".repeat(40_000), isError: false });
      assert.match(h.spawns[4].task, /truncated: 8000 of 40000 chars dropped/);

      // Failed step stops chain; next-step throw surfaces system note; first-step failure returns error
      await h.run({ chain: chain(h.ctx.cwd), async: true });
      h.spawns[5].onComplete!({ text: "boom", isError: true });
      assert.equal(h.spawns.length, 6);

      await h.run({ chain: chain(h.ctx.cwd), async: true });
      h.setThrowNextSpawn(true);
      h.spawns[6].onComplete!({ text: "ok", isError: false });
      assert.match(h.messages.at(-1)!.content, /Async chain stopped.*spawn exploded/);

      h.setThrowNextSpawn(false);
      h.setFailNextSpawn(true);
      assert.equal((await h.run({ chain: chain(h.ctx.cwd), async: true })).isError, true);
    } finally {
      h.restore();
      rmSync(stepCwd, { recursive: true, force: true });
    }
  });

  it("fires a completion hook once, and survives one that throws", () => {
    const calls: string[] = [];
    const j1: any = { id: "a", agent: "w", task: "t", workerDir: "/tmp", startedAt: 1, updatedAt: 1, status: "failed", output: "OUT" };
    j1.onComplete = (r: any) => { assert.equal(j1.onComplete, undefined); calls.push(`a:${r.text}:${r.isError}`); };
    fireOnComplete(j1);
    fireOnComplete(j1);
    assert.deepEqual(calls, ["a:OUT:true"]);

    const boom: any = { id: "boom", agent: "w", task: "t", workerDir: "/tmp", startedAt: 1, updatedAt: 1, status: "complete", output: "X", onComplete: () => { throw new Error("boom"); } };
    fireOnComplete(boom);
    assert.equal(boom.onComplete, undefined);
  });

  it("ends the turn at the spawn only when asked to, with a message for the user, and when everything started", async () => {
    const h = asyncHarness();
    try {
      mkdirSync(join(h.cwd, ".pi", "agents"), { recursive: true });
      writeFileSync(join(h.cwd, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: w\n---\nWork.\n");
      let tool: any;
      const hooks: Record<string, (event: any) => void> = {};
      withSubagentChildEnv(undefined, () => {
        registerSubagentTool({ registerTool(d: any) { tool = d; }, on(name: string, hook: any) { hooks[name] = hook; }, sendMessage() {}, events: { on() {}, emit() {} } } as any, h.api.spawnAsyncAgent, h.api.killAsyncAgent);
      });
      const ctx = { cwd: h.cwd, hasUI: false, ui: { theme: { fg: (_: string, v: string) => v }, notify() {}, setWorkingMessage() {}, confirm: async () => true }, sessionManager: { getCwd: () => h.cwd, getSessionId: () => "test" } };
      const ends = async (text: string, params: object) => {
        hooks.message_end!({ message: { role: "assistant", content: [{ type: "text", text }] } });
        const result = await tool.execute("c", { async: true, confirmProjectAgents: false, ...params }, new AbortController().signal, () => {}, ctx);
        return result.terminate;
      };
      const task = (agent: string) => ({ agent, task: "t", cwd: h.cwd, taskId: "-1" });
      assert.equal(await ends("Started.", { ...task("worker"), endTurn: true }), true);
      assert.equal(await ends("Started.", { tasks: [task("worker"), task("worker")], endTurn: true }), true);
      assert.equal(await ends("Started.", task("worker")), false);
      assert.equal(await ends(" ", { ...task("worker"), endTurn: true }), false);
      assert.equal(await ends("Started.", { tasks: [task("worker"), task("no-such-agent")], endTurn: true }), false);
    } finally { h.restore(); }
  });

  it("persists per-step routing in chain.json and reports interrupted mid-chain restores (skipping final-step restores)", async () => {
    const h = asyncHarness();
    const stepTwoDir = makeTempDir("async-chain-step-two-");
    try {
      for (const dir of [h.cwd, stepTwoDir]) {
        mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
        writeFileSync(join(dir, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: w\n---\nWork.\n");
      }
      let tool: any;
      withSubagentChildEnv(undefined, () => {
        registerSubagentTool({ registerTool(d: any) { tool = d; }, on() {}, sendMessage() {}, events: { on() {}, emit() {} } } as any, h.api.spawnAsyncAgent, h.api.killAsyncAgent);
      });
      await tool.execute("c1", { async: true, confirmProjectAgents: false, chain: [
        { agent: "worker", task: "s1", cwd: h.cwd, taskId: "-1" },
        { agent: "worker", task: "s2 {previous}", cwd: stepTwoDir, taskId: "-1" },
      ] }, new AbortController().signal, () => {}, { cwd: h.cwd, hasUI: false, ui: { theme: { fg: (_: string, v: string) => v }, notify() {}, setWorkingMessage() {}, confirm: async () => true }, sessionManager: { getCwd: () => h.cwd, getSessionId: () => "test" } });
      const chainState = JSON.parse(readFileSync(join(h.projectTmp, h.api.getAsyncJobs()[0].id, "chain.json"), "utf-8"));
      assert.deepEqual(chainState.steps, [{ agent: "worker", task: "s1", cwd: h.cwd, taskId: "-1" }, { agent: "worker", task: "s2 {previous}", cwd: stepTwoDir, taskId: "-1" }]);

      // Interrupted mid-chain restore surfaces remaining routing metadata; last-step restore stays silent
      const midDir = join(h.projectTmp, "worker-restored-meta");
      mkdirSync(midDir, { recursive: true });
      writeFileSync(join(midDir, "status.json"), JSON.stringify({ runId: "worker-restored-meta", agent: "worker", state: "running", pid: process.pid, startedAt: Date.now() }));
      writeFileSync(join(midDir, "session.json"), JSON.stringify({ resultsDir: join(h.projectTmp, h.resultsDir()) }));
      writeFileSync(join(midDir, "chain.json"), JSON.stringify({ steps: [{ agent: "scout", task: "s", cwd: "/tmp/s", taskId: "10" }, { agent: "worker", task: "w", cwd: "/tmp/w", taskId: "11" }, { agent: "planner", task: "p", cwd: "/tmp/wt-plan", taskId: "12" }], index: 1, previous: "OUT" }));

      const lastDir = join(h.projectTmp, "worker-last");
      mkdirSync(lastDir, { recursive: true });
      writeFileSync(join(lastDir, "status.json"), JSON.stringify({ runId: "worker-last", agent: "worker", state: "running", pid: process.pid, startedAt: Date.now() }));
      writeFileSync(join(lastDir, "session.json"), JSON.stringify({ resultsDir: join(h.projectTmp, h.resultsDir()) }));
      writeFileSync(join(lastDir, "chain.json"), JSON.stringify({ steps: [{ agent: "scout", task: "s" }], index: 0, previous: "" }));

      h.sessionStart();
      assert.equal(h.messages.length, 1);
      assert.match(h.messages[0].content, /chain interrupted at step 2 of 3/i);
      assert.match(h.messages[0].content, /Remaining agents: planner/);
      assert.match(h.messages[0].content, /taskId: 12.*\/tmp\/wt-plan/s);
    } finally {
      rmSync(stepTwoDir, { recursive: true, force: true });
      h.restore();
    }
  });

  it("enforces project-agent approval across every step cwd (including duplicate names from distinct dirs)", async () => {
    const writeProjAgent = (dir: string, name: string) => {
      mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
      writeFileSync(join(dir, ".pi", "agents", `${name}.md`), `---\nname: ${name}\ndescription: step\ntools: read\n---\nGo.\n`);
    };

    const dirA = makeTempDir("chain-dup-a-"), dirB = makeTempDir("chain-dup-b-");
    writeProjAgent(dirA, "dup-name");
    writeProjAgent(dirB, "dup-name");

    const hOk = harness({ hasUI: true, confirm: async () => true });
    const hDeny = harness({ hasUI: true, confirm: async () => false });
    try {
      // Built-in agents only -> no prompt
      await hOk.run({ chain: chain(hOk.ctx.cwd), name: "no gate", async: true, taskId: "-1" });
      assert.equal(hOk.confirmCalls.length, 0);

      // Duplicate project-agent names across two step dirs -> both dirs listed, approval spawns
      await hOk.run({ chain: [{ agent: "dup-name", task: "1", cwd: dirA, taskId: "-1" }, { agent: "dup-name", task: "2", cwd: dirB, taskId: "-1" }], async: true, taskId: "-1" });
      const body = hOk.confirmCalls.map((c) => c.message ?? "").join("\n");
      assert.ok(body.includes(dirA) && body.includes(dirB));
      assert.equal(hOk.spawns.length, 2);

      // Declined approval cancels spawn
      const denied = await hDeny.run({ chain: [{ agent: "worker", task: "1", cwd: hDeny.ctx.cwd, taskId: "-1" }, { agent: "dup-name", task: "2", cwd: dirA, taskId: "-1" }], async: true, taskId: "-1" });
      assert.equal(hDeny.spawns.length, 0);
      assert.match(hDeny.text(denied), /Canceled: project-local agents not approved/);
    } finally {
      hOk.restore(); hDeny.restore();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});
