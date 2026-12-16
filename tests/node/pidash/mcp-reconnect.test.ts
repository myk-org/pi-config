/**
 * Unit tests for live-session MCP reconnect (#1843):
 * - `runLiveMcpReconnect` in `extensions/pidash/pidash.ts`
 * - Disconnected session error frame for `mcp-reconnect` in `scripts/pidash-session-state.ts`
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyMcpReconnectNotification, runLiveMcpReconnect } from "../../../extensions/pidash/pidash.ts";
import { handlePidashBrowserMessage } from "../../../scripts/pidash-session-state.ts";

describe("runLiveMcpReconnect (#1843)", () => {
  it("captures builtin:mcp success notification on /mcp reconnect", async () => {
    const sent: Array<{ text: string; opts: any }> = [];
    const seenByOriginal: Array<[unknown, string | undefined]> = [];
    const ctx = {
      ui: {
        notify(msg: unknown, level?: string) {
          seenByOriginal.push([msg, level]);
        },
      },
    };
    const pi = {
      getCommands: () => [{ name: "mcp" }],
      sendUserMessage(text: any, opts: any) {
        sent.push({ text: String(text), opts });
        setImmediate(() => {
          ctx.ui.notify('Reconnected to MCP server "jira" (connected · 4 tools).', "info");
        });
      },
    };

    const res = await runLiveMcpReconnect({ server: "jira", cwd: "/tmp", pi: pi as any, ctx, timeoutMs: 2000 });
    assert.equal(res.ok, true);
    assert.equal(res.server, "jira");
    assert.match(res.output, /Reconnected to MCP server "jira"/);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.text, "/mcp reconnect jira");
    assert.equal(sent[0]?.opts?.expandPromptTemplates, true);
    assert.equal(seenByOriginal.length, 1, "original ui.notify must still receive the notification");
  });

  it("reports failure when builtin:mcp notifies an error", async () => {
    const ctx = {
      ui: {
        notify(_msg: unknown, _level?: string) {},
      },
    };
    const pi = {
      getCommands: () => [{ name: "mcp" }],
      sendUserMessage() {
        setImmediate(() => {
          ctx.ui.notify('No MCP server named "ghost".', "error");
        });
      },
    };

    const res = await runLiveMcpReconnect({ server: "ghost", cwd: "/tmp", pi: pi as any, ctx, timeoutMs: 2000 });
    assert.equal(res.ok, false);
    assert.equal(res.server, "ghost");
    assert.match(res.output, /No MCP server named "ghost"/);
  });

  it("reconnects enabled servers while skipping disabled entries when target is all", async () => {
    const dispatched: string[] = [];
    const ctx = {
      ui: {
        notify(_msg: unknown, _level?: string) {},
      },
    };
    const pi = {
      getCommands: () => [{ name: "mcp" }],
      sendUserMessage(text: any) {
        const line = String(text);
        dispatched.push(line);
        const name = line.split(/\s+/).pop();
        setImmediate(() => {
          ctx.ui.notify(`Reconnected to MCP server "${name}" (connected).`, "info");
        });
      },
    };

    const res = await runLiveMcpReconnect({
      server: "all",
      cwd: "/tmp",
      pi: pi as any,
      ctx,
      mcpListFn: async () => ({
        servers: [
          { name: "jira", status: "connected" },
          { name: "off-srv", status: "disabled" },
          { name: "slack", status: "failed" },
        ],
      }),
      timeoutMs: 2000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.server, "all");
    assert.deepEqual(dispatched, ["/mcp reconnect jira", "/mcp reconnect slack"]);
    assert.match(res.output, /✓ jira:/);
    assert.match(res.output, /✓ slack:/);
    assert.doesNotMatch(res.output, /off-srv/);
  });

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

  it("returns an explicit error when /mcp is not registered in the session", async () => {
    const pi = {
      getCommands: () => [{ name: "status" }],
      sendUserMessage() {
        throw new Error("should not be called");
      },
    };
    const res = await runLiveMcpReconnect({ server: "jira", cwd: "/tmp", pi: pi as any });
    assert.equal(res.ok, false);
    assert.match(res.output, /not registered/);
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

  it("ignores unrelated warnings before capturing the terminal reconnect notification", async () => {
    const ctx = {
      ui: {
        notify(_msg: unknown, _level?: string) {},
      },
    };
    const pi = {
      getCommands: () => [{ name: "mcp" }],
      sendUserMessage() {
        setImmediate(() => {
          ctx.ui.notify("Unrelated extension warning", "warning");
          ctx.ui.notify('Reconnecting MCP server "jira"...', "info");
          ctx.ui.notify('Reconnected to MCP server "jira" (connected · 3 tools).', "info");
        });
      },
    };

    const res = await runLiveMcpReconnect({ server: "jira", cwd: "/tmp", pi: pi as any, ctx, timeoutMs: 2000 });
    assert.equal(res.ok, true);
    assert.match(res.output, /Reconnected to MCP server "jira"/);
  });

  it("returns an error result when mcpListFn throws during reconnect all", async () => {
    const pi = {
      getCommands: () => [{ name: "mcp" }],
      sendUserMessage() {},
    };
    const res = await runLiveMcpReconnect({
      server: "all",
      cwd: "/tmp",
      pi: pi as any,
      mcpListFn: async () => {
        throw new Error("spawn pi ENOENT");
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.server, "all");
    assert.match(res.output, /spawn pi ENOENT/);
  });

  it("enforces totalTimeoutMs budget across multiple servers during reconnect all", async () => {
    const ctx = {
      ui: {
        notify(_msg: unknown, _level?: string) {},
      },
    };
    const pi = {
      getCommands: () => [{ name: "mcp" }],
      sendUserMessage() {},
    };
    const res = await runLiveMcpReconnect({
      server: "all",
      cwd: "/tmp",
      pi: pi as any,
      ctx,
      mcpListFn: async () => ({
        servers: [{ name: "slow-a", status: "failed" }, { name: "slow-b", status: "failed" }],
      }),
      timeoutMs: 500,
      totalTimeoutMs: 40,
    });
    assert.equal(res.ok, false);
    assert.match(res.output, /slow-a: Timed out/);
    assert.match(res.output, /slow-b: Timed out/);
  });

  it("returns null from classifyMcpReconnectNotification for unrelated warnings", () => {
    assert.equal(classifyMcpReconnectNotification("Context window at 85%", "warning", "jira"), null);
    assert.equal(classifyMcpReconnectNotification("Reconnecting jira...", "info", "jira"), null);
  });
});

describe("pidash-session-state mcp-reconnect disconnected guard (#1843)", () => {
  it("returns an explicit mcp-op-result error frame when target session is disconnected", () => {
    const frames: any[] = [];
    const ws = { send: (raw: string) => frames.push(JSON.parse(raw)) };
    const handled = handlePidashBrowserMessage({
      ws,
      parsed: { type: "pidash-command", sessionId: "missing", command: "mcp-reconnect", server: "jira", requestId: "req-1" },
      piClients: new Map(),
      watchedSessionId: "missing",
      remoteAddress: "127.0.0.1",
    });
    assert.equal(handled, false);
    assert.deepEqual(frames, [
      {
        type: "mcp-op-result",
        requestId: "req-1",
        op: "reconnect",
        server: "jira",
        ok: false,
        output: "Watched Pi session is disconnected.",
      },
    ]);
  });
});
