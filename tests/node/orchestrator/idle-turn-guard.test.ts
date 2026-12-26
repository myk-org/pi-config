/** Calls that do nothing must not keep a waiting session busy, and real work must never be cut off. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isNoopCall, registerIdleTurnGuard } from "../../../extensions/orchestrator/idle-turn-guard.js";

function start() {
  const hooks: Record<string, (event: any) => any> = {};
  registerIdleTurnGuard({ on: (name: string, hook: any) => { hooks[name] = hook; } } as any);
  const bash = (command: string) => hooks.tool_call!({ toolName: "bash", input: { command } });
  const call = (toolName: string, input: object = {}) => hooks.tool_call!({ toolName, input });
  /** A script, and the tools it really calls. */
  const script = (code: string, ...calls: [string, object][]) => {
    const refused = hooks.tool_call!({ toolName: "codemode", input: { code }, toolCallId: "s" });
    if (!refused) for (const [toolName, input] of calls) assert.equal(hooks.tool_call!({ toolName, input, toolCallId: "s/1", parentToolCallId: "s" }), undefined);
    return refused;
  };
  const message = (role: string) => hooks.message_start!({ message: { role } });
  /** The model's message, which ends before its calls run. */
  const says = (text: string) => hooks.message_end!({ message: { role: "assistant", content: [{ type: "text", text }, { type: "toolCall" }] } });
  return { bash, call, script, message, says, newPrompt: () => hooks.agent_start!({}) };
}

describe("idle turn guard", () => {
  it("ends the turn at the second call in a row that does nothing", () => {
    const { bash } = start();
    assert.equal(bash("true"), undefined);
    assert.partialDeepStrictEqual(bash("exit 0"), { block: true, terminate: true });
  });

  it("ends the turn at the first such call when the message already says something", () => {
    const { bash, script, says } = start();
    says(" ");
    assert.equal(bash("true"), undefined);
    says("Now the tests.");
    assert.equal(bash("make test"), undefined);
    says("Waiting for the review.");
    assert.equal(script("await run()", ["bash", { command: "true" }]), undefined);
    assert.equal(bash("ls"), undefined);
    assert.partialDeepStrictEqual(script('return "waiting";'), { block: true, terminate: true });
  });

  it("starts counting again after real work and after a new prompt", () => {
    const { bash, newPrompt } = start();
    for (const command of ["true", "ls", "true"]) assert.equal(bash(command), undefined);
    newPrompt();
    assert.equal(bash("true"), undefined);
  });

  it("ends the turn when only the same status question is asked", () => {
    const { call } = start();
    for (let i = 0; i < 2; i++) assert.equal(call("async_status", { id: "a" }), undefined);
    assert.partialDeepStrictEqual(call("async_status", { id: "a" }), { block: true, terminate: true });
  });

  it("judges a script by the tools it calls, however it writes them", () => {
    const { script } = start();
    const poll = () => script('await tools["async_" + "status"]({ id: "a" })', ["async_status", { id: "a" }]);
    assert.equal(poll(), undefined);
    assert.equal(poll(), undefined);
    assert.partialDeepStrictEqual(poll(), { block: true, terminate: true });
    for (let i = 0; i < 9; i++) assert.equal(script('return "tools.TaskList" + Date.now();'), undefined);
    for (let i = 0; i < 9; i++) assert.equal(script("list, then build", ["TaskList", {}], ["bash", { command: "make" }]), undefined);
  });

  it("lets status questions repeat when something else happens in between", () => {
    const { bash, call, message, newPrompt } = start();
    for (let i = 0; i < 9; i++) {
      assert.equal(call("async_status", { id: "a" }), undefined);
      assert.equal(call("async_status", { id: `b${i}` }), undefined);
      if (i % 3 === 0) newPrompt();
      else if (i % 3 === 1) message("custom");
      else assert.equal(bash("ls"), undefined);
    }
  });

  it("recognizes only calls without any effect or output", () => {
    for (const command of ["true", ":", ": done", ": still - waiting.", "exit", "exit 0", "printf ''"]) assert.equal(isNoopCall("bash", { command }), true, command);
    for (const command of ["true && make", "exit 1", "echo", "echo $?", "echo hi", "printf", ": $(make)", "sleep 5", ": > file", "true > file"]) assert.equal(isNoopCall("bash", { command }), false, command);
    for (const code of ['return "waiting";', "'ok'", "return;", "", "return `ok`;"]) assert.equal(isNoopCall("codemode", { code }), true, code);
    for (const code of ["return await tools.TaskList({});", "return result;", "return `${x}`;"]) assert.equal(isNoopCall("codemode", { code }), false, code);
    assert.equal(isNoopCall("read", { path: "true" }), false);
  });
});
