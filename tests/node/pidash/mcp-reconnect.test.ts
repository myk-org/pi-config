/**
 * Unit tests for live-session MCP reconnect (#1843):
 * - `runLiveMcpReconnect` in `extensions/pidash/pidash.ts`
 * - Disconnected session error frame for `mcp-reconnect` in `scripts/pidash-session-state.ts`
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runLiveMcpReconnect } from "../../../extensions/pidash/pidash.ts";

describe("runLiveMcpReconnect (#1843)", () => {
  it("rejects server names containing whitespace", async () => {
    const pi = {
      getCommands: () => [{ name: "mcp" }],
      sendUserMessage() {
        throw new Error("should not be called");
      },
    };
    const res = await runLiveMcpReconnect({ server: "jira --extra", cwd: "/tmp", pi: pi as any });
    assert.equal(res.ok, false);
    assert.match(res.output, /Invalid MCP server name/);
  });

  it("restores ctx.ui.notify after reconnect timeout", async () => {
    const origNotify = () => {};
    const ctx = { ui: { notify: origNotify } };
    const pi = {
      getCommands: () => [{ name: "mcp" }],
      sendUserMessage() {},
    };

    const res = await runLiveMcpReconnect({ server: "slow", cwd: "/tmp", pi: pi as any, ctx, timeoutMs: 30 });
    assert.equal(res.ok, false);
    assert.match(res.output, /Timed out/);
    assert.equal(ctx.ui.notify, origNotify);
  });
});
