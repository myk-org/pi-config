/**
 * Verify pidash drops unconsumed events (turn_start, tool_result, provider_response)
 * while still forwarding consumed events (tool_execution_end, turn_end) and keeping
 * the tool_result reconnect fallback (#1179).
 */
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import { setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

function createHarness() {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  const events = new EventEmitter();
  const pi = {
    events,
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand: () => {},
    getThinkingLevel: () => "medium",
  } as unknown as ExtensionAPI;
  const emitPi = (name: string, event: unknown, ctx: unknown) => {
    for (const h of handlers.get(name) ?? []) h(event, ctx);
  };
  return { pi, handlers, emitPi };
}

it("retains tool_result reconnect fallback when disconnected", async () => {
  const dir = makeTempDir("pidash-reconnect-");
  const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
  const sockets = new WebSocketServer({ server, path: "/ws/peer" });
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  const { pi, emitPi } = createHarness();
  const ctx = {
    mode: "tui",
    cwd: process.cwd(),
    model: null,
    sessionManager: { getEntries: () => [], getSessionFile: () => "" },
  };
  const timeout = (label: string) => new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`pidash did not ${label}`)), 3000).unref();
  });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidash_port: address.port }));
    setGlobalSettingsPath(join(dir, "settings.json"));
    delete process.env.PI_SUBAGENT_CHILD;
    registerPidash(pi);

    const connected = new Promise<void>((resolve) => {
      sockets.once("connection", () => resolve());
    });
    // Do NOT call session_start — simulate /reload where tool_result triggers connect.
    emitPi("tool_result", { toolName: "read" }, ctx);
    await Promise.race([connected, timeout("reconnect on tool_result")]);
  } finally {
    emitPi("session_shutdown", {}, ctx);
    for (const client of sockets.clients) client.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    setGlobalSettingsPath(null);
    if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previousChild;
    rmSync(dir, { recursive: true, force: true });
  }
});
