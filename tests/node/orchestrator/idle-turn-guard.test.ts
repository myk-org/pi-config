/** Calls that do nothing must not keep a waiting session busy, and real work must never be cut off. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isNoopCall, registerIdleTurnGuard } from "../../../extensions/orchestrator/idle-turn-guard.js";

function start() {
  const hooks: Record<string, (event: any) => any> = {};
  registerIdleTurnGuard({ on: (name: string, hook: any) => { hooks[name] = hook; } } as any);
  const bash = (command: string) => hooks.tool_call!({ toolName: "bash", input: { command } });
  const call = (toolName: string, input: object = {}) => hooks.tool_call!({ toolName, input });
  return { bash, call, newPrompt: () => hooks.agent_start!({}) };
}

describe("idle turn guard", () => {
  it("ends the turn at the second call in a row that does nothing", () => {
    const { bash } = start();
    assert.equal(bash("true"), undefined);
    assert.partialDeepStrictEqual(bash("exit 0"), { block: true, terminate: true });
  });

  it("starts counting again after real work and after a new prompt", () => {
    const { bash, newPrompt } = start();
    for (const command of ["true", "ls", "true"]) assert.equal(bash(command), undefined);
    newPrompt();
    assert.equal(bash("true"), undefined);
  });

  it("ends the turn when only the same status question is asked, also from a script", () => {
    const { call } = start();
    const script = { code: 'return await tools.async_status({ id: "a" });' };
    for (let i = 0; i < 2; i++) {
      assert.equal(call("codemode", script), undefined);
      assert.equal(call("async_status", { id: "a" }), undefined);
    }
    assert.partialDeepStrictEqual(call("codemode", script), { block: true, terminate: true });
  });

  it("lets status questions repeat when something else happens in between", () => {
    const { bash, call, newPrompt } = start();
    for (let i = 0; i < 9; i++) {
      assert.equal(call("async_status", { id: "a" }), undefined);
      assert.equal(call("async_status", { id: `b${i}` }), undefined);
      if (i % 2) newPrompt();
      else assert.equal(bash("ls"), undefined);
    }
    for (let i = 0; i < 9; i++) assert.equal(call("codemode", { code: "await tools.TaskList({}); await tools.bash({ command: 'make' });" }), undefined);
  });

  it("recognizes only calls without any effect or output", () => {
    for (const command of ["true", ":", ": done", ": still - waiting.", "exit", "exit 0", "printf ''"]) assert.equal(isNoopCall("bash", { command }), true, command);
    for (const command of ["true && make", "exit 1", "echo", "echo $?", "echo hi", "printf", ": $(make)", "sleep 5", ": > file", "true > file"]) assert.equal(isNoopCall("bash", { command }), false, command);
    for (const code of ['return "waiting";', "'ok'", "return;", "", "return `ok`;"]) assert.equal(isNoopCall("codemode", { code }), true, code);
    for (const code of ["return await tools.TaskList({});", "return result;", "return `${x}`;"]) assert.equal(isNoopCall("codemode", { code }), false, code);
    assert.equal(isNoopCall("read", { path: "true" }), false);
  });
});
