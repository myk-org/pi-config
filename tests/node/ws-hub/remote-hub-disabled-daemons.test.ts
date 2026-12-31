/**
 * A session with a hub on another machine: whatever is changed or stopped, it stays connected to that hub, and
 * nothing is started here. No real socket, daemon or file: settings come from the environment.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { clearAllSlotTooltips } from "../../../extensions/orchestrator/status-bar.ts";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import { registerPidiff } from "../../../extensions/pidiff/pidiff.ts";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { disposeTooltips } from "../../../extensions/shared/tui-tooltip.ts";

const ENV_KEYS = [
  "PI_WS_REMOTE_URL",
  "PI_WS_REMOTE_TOKEN",
  "PI_WS_URL",
  "PI_PIDASH_PORT",
  "PI_PIDIFF_PORT",
  "PI_WS_BIND",
  "PI_SUBAGENT_CHILD",
  "PI_COMS_SUPERVISED_PEER",
  "PI_ONESHOT",
];
const REMOTE = { PI_WS_REMOTE_URL: "wss://hub.example.test", PI_WS_REMOTE_TOKEN: "sample" };
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  clearAllSlotTooltips();
  disposeTooltips();
  resetSessionBridge({ all: true });
  setGlobalSettingsPath(null);
  clearSettingsCache();
});

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  closed = false;
  send(data: unknown) { this.sent.push(String(data)); }
  ping() {}
  close() { this.closed = true; this.readyState = 3; }
  terminate() { this.close(); }
}

const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

/** Loads PiDash and PiDiff into one fake interactive session. */
function startSession(env: Record<string, string>) {
  const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
  cleanups.push(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  for (const k of ENV_KEYS) delete process.env[k];

  Object.assign(process.env, env);
  const dir = "/nonexistent/repo";
  setGlobalSettingsPath(`${dir}/settings.json`);
  clearSettingsCache();

  const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
  const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
  const events = new EventEmitter();
  const pi = {
    events: {
      on: (name: string, fn: (data: unknown) => void) => {
        events.on(name, fn);
        return () => events.off(name, fn);
      },
      emit: (name: string, data: unknown) => events.emit(name, data),
    },
    on: (name: string, fn: (ev: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) => {
      commands.set(name, command.handler);
    },
    registerTool() {},
    getActiveTools: () => [],
    getFlag: () => undefined,
    getSessionName: () => undefined,
    getThinkingLevel: () => "medium",
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: dir,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    model: { id: "test-model", name: "Test Model" },
    ui: { theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t }, notify() {}, setStatus() {} },
    sessionManager: {
      getSessionId: () => "sess-2135",
      getSessionFile: () => "",
      getSessionName: () => undefined,
      getCwd: () => dir,
      getLeafId: () => null,
      getEntryCount: () => 0,
      getEntries: () => [],
    },
  };
  const calls: string[] = [];
  const sockets: FakeSocket[] = [];

  registerPidash(pi, {
    port: 19999, // lets a test session connect; the socket is fake
    createWebSocketFn: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      setImmediate(() => socket.emit("open"));
      return socket;
    },
    controlFn: async (action) => { calls.push(`pidash ${action}`); return null; },
    probeHealthFn: async () => true,
    waitReadyFn: async () => true,
    fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
    fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
    settingsDebounceMs: 0,
    reconnectPollIntervalMs: 60_000,
  });
  registerPidiff(pi, {
    controlFn: async (action) => { calls.push(`pidiff ${action}`); return null; },
    stopOldServerFn: () => {},
    fetchHubPortFn: async () => null,
    probeHealthFn: async () => false,
    waitReadyFn: async () => true,
    settingsDebounceMs: 0,
  });

  const emit = async (name: string, ev: unknown = {}) => {
    for (const fn of handlers.get(name) ?? []) await fn(ev, ctx);
  };
  cleanups.push(() => emit("session_shutdown", { reason: "quit" }));
  const changeSetting = async (key: string, value: unknown) => {
    process.env[`PI_${key.toUpperCase()}`] = String(value);
    clearSettingsCache();
    events.emit("pi-config:settings-changed", { key, cwd: dir });
    await settle();
  };
  const command = (name: string, args: string) => commands.get(name)!(args, ctx);
  return { emit, events, changeSetting, command, calls, sockets };
}

describe("a session with a remote hub (#2135)", () => {
  async function connected() {
    const session = startSession(REMOTE);
    await session.emit("session_start", { reason: "startup" });
    const isRegistered = () => session.sockets[0]?.sent.some((frame) => frame.includes('"register"'));
    for (let i = 0; i < 125 && !isRegistered(); i++) await settle();
    return session;
  }
  function assertStillConnected(session: Awaited<ReturnType<typeof connected>>) {
    assert.deepEqual(session.sockets.map((socket) => socket.closed), [false]);
  }

  it("registers at a remote hub", async () => {
    const session = await connected();
    assert.ok(session.sockets[0]!.sent.some((frame) => frame.includes('"register"')));
  });

  for (const [key, value] of [["pidash_port", 19491], ["pidiff_port", 19492], ["pi_ws_bind", "0.0.0.0"]] as const) {
    it(`stays connected when ${key} changes to ${value}`, async () => {
      const session = await connected();
      await session.changeSetting(key, value);
      assertStillConnected(session);
      assert.deepEqual(session.calls, [], "a setting of this machine does not restart the servers of the hub");
    });
  }

  for (const action of ["stop", "restart"]) {
    it(`stays connected after /pidash ${action}`, async () => {
      const session = await connected();
      await session.command("pidash", action);
      assertStillConnected(session);
      assert.deepEqual(session.calls, [`pidash ${action}`]);
    });
  }

  it("answers the remote hub's PiDiff requests", async () => {
    const session = await connected();
    const methods: string[] = [];
    session.events.on("ws-hub:register-rpc", (rpc: { domain: string; method: string }) => {
      if (rpc.domain === "diff") methods.push(rpc.method);
    });
    session.events.emit("ws-hub:request-handlers");
    assert.ok(methods.includes("diff.changes"), methods.join());
  });
});
