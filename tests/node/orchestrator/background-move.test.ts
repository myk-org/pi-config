import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createBackgroundMove, isMovedResult, registerBackgroundMove } from "../../../extensions/orchestrator/background-move.ts";

const CTRL_B = "\x02";
const text = (value: string, isError?: boolean) => ({ content: [{ type: "text" as const, text: value }], details: {}, ...(isError ? { isError } : {}) });
const settle = () => new Promise((resolve) => setImmediate(resolve));
const ctx = { cwd: "/", hasUI: false, ui: { setStatus: () => {}, theme: { fg: (_c: string, t: string) => t } } } as any;

function setUp() {
  const sent: Array<{ content: string; triggerTurn?: boolean }> = [];
  const ended: string[] = [];
  const pi = { sendMessage: (message: any, options: any) => { sent.push({ content: message.content, triggerTurn: options.triggerTurn }); } } as any;
  const background = createBackgroundMove(pi, {
    redact: (value) => value.replaceAll("s3cret", "***"),
    shorten: (value) => value.slice(0, 40),
    key: () => "ctrl+b",
    finishCall: async (event) => {
      ended.push(`${event.toolName} ${event.isError ? "failed" : "ok"}`);
      return [...event.content, { type: "text", text: "a rule ran" }];
    },
  });
  const start = (callId: string, extra: Record<string, unknown> = {}) => {
    const turn = new AbortController();
    const updates: string[] = [];
    let finish!: (result: any) => void;
    let fail!: (error: Error) => void;
    let own!: AbortSignal;
    let update!: (partial: any) => void;
    const result = background.run({
      callId, toolName: "bash", input: {}, label: `make ${callId}`, agent: "command", ctx, signal: turn.signal,
      onUpdate: (partial: any) => { updates.push(partial.content[0].text); },
      run: (signal, onUpdate) => {
        own = signal;
        update = onUpdate as any;
        return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      },
      ...extra,
    });
    return { turn, updates, result, finish, fail, own, update };
  };
  return { background, sent, ended, start };
}

describe("moving running work to the background", () => {
  it("changes nothing for a call that is not moved", async () => {
    const { background, sent, start } = setUp();
    const ok = start("a");
    ok.update(text("half"));
    ok.finish(text("all"));
    assert.deepEqual([await ok.result, ok.updates], [text("all"), ["half"]]);

    const bad = start("b");
    bad.turn.abort();
    assert.equal(bad.own.aborted, true);
    bad.fail(new Error("Command aborted"));
    await assert.rejects(bad.result, /Command aborted/);
    assert.deepEqual([background.canMove(), sent], [false, []]);
  });

  it("returns every running call at once and sends each result later, without secrets", async () => {
    const { background, sent, ended, start } = setUp();
    const a = start("a");
    const b = start("b");
    assert.deepEqual(background.moveAll(), ["make a", "make b"]);
    const first = await a.result;
    assert.ok(isMovedResult(first) && isMovedResult(await b.result));
    assert.match((first.content[0] as any).text, /moved this to the background/);
    assert.deepEqual([background.canMove(), sent], [false, []]);
    assert.deepEqual(background.pending().map((work) => work.id), ["a", "b"]);

    // The turn is over for this call: neither its updates nor Esc reach the work.
    a.update(text("late"));
    a.turn.abort();
    assert.deepEqual([a.updates, a.own.aborted], [[], false]);

    a.finish(text("done s3cret"));
    b.fail(new Error("Command timed out"));
    await settle();
    assert.deepEqual([sent.length, ended], [2, ["bash ok", "bash failed"]]);
    assert.deepEqual(background.pending(), []);
    assert.match(sent[0]!.content, /✅ completed[\s\S]*make a[\s\S]*done \*\*\*\na rule ran/);
    assert.match(sent[1]!.content, /❌ failed[\s\S]*Command timed out/);
    assert.deepEqual(sent.map((message) => message.triggerTurn), [true, true]);
  });

  it("cannot move a call inside a script or one that does not wait, and stops with the session", async () => {
    const { background, sent, start } = setUp();
    const nested = start("call_1/2");
    const async = start("b", { canMove: () => false });
    assert.deepEqual([background.canMove(), background.moveAll()], [false, []]);
    nested.finish(text("value"));
    async.finish(text("started"));
    assert.deepEqual([await nested.result, await async.result], [text("value"), text("started")]);

    const work = start("c");
    background.moveAll();
    await work.result;
    assert.deepEqual([background.close(), work.own.aborted], [["make c"], true]);
    work.fail(new Error("Command aborted"));
    await settle();
    assert.deepEqual(sent, []);
  });

  it("does not wake the agent when the user stops the work", async () => {
    const { background, sent, start } = setUp();
    let stop!: () => void;
    const ends: boolean[] = [];
    const work = start("a", { onMoved: (fn: () => void) => { stop = fn; return { end: (ok: boolean) => { ends.push(ok); } }; } });
    background.moveAll();
    await work.result;
    stop();
    assert.equal(work.own.aborted, true);
    work.fail(new Error("Command aborted"));
    await settle();
    assert.deepEqual([sent[0]!.triggerTurn, ends], [false, [false]]);
    assert.match(sent[0]!.content, /stopped by the user/);
  });

  it("takes the key only while something runs, wraps only Pi's own bash, and says what a reload stopped", async () => {
    const handlers = new Map<string, any>();
    const tools: any[] = [];
    const sent: string[] = [];
    const rows: string[] = [];
    let key!: (data: string) => { consume?: boolean } | undefined;
    let source = "extension";
    let finish!: (result: any) => void;
    const pi = {
      on: (name: string, handler: any) => handlers.set(name, handler),
      registerCommand: () => {},
      registerTool: (tool: any) => tools.push(tool),
      getAllTools: () => [{ name: "bash", sourceInfo: { source } }],
      getActiveTools: () => ["bash"],
      sendMessage: (message: any) => sent.push(message.content),
    } as any;
    const host = {
      SettingsManager: { create: () => ({ getShellCommandPrefix: () => undefined, getShellPath: () => undefined }) },
      createBashToolDefinition: () => ({ name: "bash", execute: () => new Promise((resolve) => { finish = resolve; }) }),
    } as any;
    const register = () => registerBackgroundMove(pi, host, {
      redact: (value) => value,
      key: () => "ctrl+b",
      beginRun: ({ task }) => { rows.push(task); return { setAbort: () => false, setOutput: () => {}, end: () => {} } as any; },
    });
    const live = { ...ctx, hasUI: true, ui: { ...ctx.ui, onTerminalInput: (handler: any) => { key = handler; return () => {}; } } };

    register();
    handlers.get("session_start")({}, live);
    assert.equal(tools.length, 0);
    source = "builtin";
    handlers.get("session_start")({}, live);
    const run = (callId: string) => tools[0].execute(callId, { command: "make all" }, undefined, undefined, live);

    assert.equal(key(CTRL_B), undefined);
    const own = run("call_1");
    assert.equal(key("x"), undefined);
    assert.deepEqual(key(CTRL_B), { consume: true });
    assert.ok(isMovedResult(await own));
    assert.deepEqual(rows, ["make all"]);

    handlers.get("session_shutdown")({ reason: "reload" });
    finish(text("too late"));
    await settle();
    register();
    handlers.get("session_start")({}, live);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /\/reload stopped[\s\S]*- make all/);
  });
});
