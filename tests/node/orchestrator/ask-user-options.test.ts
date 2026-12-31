/**
 * `ask_user` options: the caller's list plus the TUI-only free-input row, nothing else.
 *
 * The discuss-first row (`__discuss__`) is gone — it consumed a slot in every select menu and the
 * tool never answers with it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  registerAskUser,
} from "../../../extensions/orchestrator/ask-user.js";
import { withSubagentChildEnv, withSupervisedComsPeerEnv } from "../helpers/subagent-env.js";

describe("ask_user result", () => {
  /** Drives registerAskUser's tool with a fake pi (capturing emitted events) and a fixed answer. */
  async function runAsk(
    params: any,
    answer: string | null,
    opts: { mode?: string; hasUI?: boolean; supervisedPeerEnv?: string } = {},
  ) {
    let tool: any;
    let notifyCalls = 0;
    let customCalls = 0;
    const events: Array<{ name: string; payload: any }> = [];
    const pi = {
      registerTool: (t: any) => {
        tool = t;
      },
      events: {
        emit: (name: string, payload: any) => events.push({ name, payload }),
        on: () => () => {},
      },
    };
    withSubagentChildEnv(undefined, () => {
      withSupervisedComsPeerEnv(undefined, () => {
        registerAskUser(pi as any, () => {
          notifyCalls++;
        });
      });
    });
    assert.ok(tool);
    const ctx: any = {
      hasUI: opts.hasUI ?? true,
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
      ui: {
        // Fake dialog: build the component, then answer as the TUI would.
        custom: (factory: any) => {
          customCalls++;
          const theme = new Proxy({}, { get: () => (s: string) => s });
          factory({ requestRender: () => {} }, theme, {}, () => {});
          return Promise.resolve(answer);
        },
      },
    };
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    if (opts.supervisedPeerEnv === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = opts.supervisedPeerEnv;
    try {
      const result = await tool.execute("id", params, undefined, undefined, ctx);
      return { result, events, tool, notifyCalls, customCalls };
    } finally {
      if (prevSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevSupervised;
    }
  }

  it("blocks non-TUI rpc/print/json execution even when ctx.hasUI is true (#1403)", async () => {
    for (const mode of ["rpc", "print", "json"]) {
      const { result, events, notifyCalls, customCalls } = await runAsk(
        { question: "Proceed?", options: ["Yes", "No"] },
        "Yes",
        { mode, hasUI: true },
      );
      assert.equal(result.isError, true, `mode=${mode} must return isError: true`);
      assert.match(result.content[0].text, /if COMS is active/i, `mode=${mode} must qualify COMS routing advice`);
      assert.match(result.content[0].text, /coms_send/, `mode=${mode} must direct active COMS peers to coms_send`);
      assert.match(result.content[0].text, /otherwise, stop and report/i, `mode=${mode} must guide standalone sessions to stop and report`);
      assert.equal(events.filter((e) => e.name === "pidash:ui-request").length, 0, `mode=${mode} must not emit pidash:ui-request`);
      assert.equal(notifyCalls, 0, `mode=${mode} must not call terminalNotify`);
      assert.equal(customCalls, 0, `mode=${mode} must not invoke ctx.ui.custom`);
    }
  });

  it("blocks execution when PI_COMS_SUPERVISED_PEER=1 as defense in depth (#1403)", async () => {
    const { result, events, notifyCalls, customCalls } = await runAsk(
      { question: "Proceed?", options: ["Yes", "No"] },
      "Yes",
      { mode: "tui", hasUI: true, supervisedPeerEnv: "1" },
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /coms_send/);
    assert.equal(events.filter((e) => e.name === "pidash:ui-request").length, 0);
    assert.equal(notifyCalls, 0);
    assert.equal(customCalls, 0);
  });

  it("emits a pidash payload without the free-input row", async () => {
    const options = ["Yes", "No"];
    const { events } = await runAsk({ question: "Ship it?", options }, "Yes");
    const request = events.find((e) => e.name === "pidash:ui-request")?.payload;
    assert.ok(request, "pidash:ui-request emitted");
    assert.equal(request.method, "select");
    assert.deepStrictEqual(request.options, ["Yes", "No"]);
  });
});
