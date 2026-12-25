/**
 * Remote-hub sessions with `pidash_enable` / `pidiff_enable` off (#2135): the settings only control
 * local daemons, so the session must still reach the hub's PiDash and PiDiff. No real socket or daemon.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { clearAllSlotTooltips } from "../../../extensions/orchestrator/status-bar.ts";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import { registerPidiff } from "../../../extensions/pidiff/pidiff.ts";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { disposeTooltips } from "../../../extensions/shared/tui-tooltip.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ENV_KEYS = [
  "PI_WS_REMOTE_URL",
  "PI_WS_REMOTE_TOKEN",
  "PI_WS_URL",
  "PI_PIDASH_ENABLE",
  "PI_PIDIFF_ENABLE",
  "PI_SUBAGENT_CHILD",
  "PI_COMS_SUPERVISED_PEER",
  "PI_ONESHOT",
];
const DISABLED = { pidash_enable: false, pidiff_enable: false };
const REMOTE = { pi_ws_remote_url: "wss://hub.example.test", pi_ws_remote_token: "sample" };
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
function startSession(settings: Record<string, unknown>) {
  const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
  cleanups.push(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  for (const k of ENV_KEYS) delete process.env[k];

  const dir = makeTempDir("remote-hub-disabled-");
  const settingsPath = path.join(dir, "settings.json");
  const writeSettings = (patch: Record<string, unknown> = {}) => {
    fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, ...patch }));
    clearSettingsCache();
  };
  setGlobalSettingsPath(settingsPath);
  writeSettings();

  const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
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
    registerCommand() {},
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
  const calls = { pidashSpawns: 0, pidashStops: 0, pidiffSpawns: 0, pidiffStops: 0 };
  const sockets: FakeSocket[] = [];

  registerPidash(pi, {
    port: 19999, // lets a test session connect; the socket is fake
    createWebSocketFn: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      setImmediate(() => socket.emit("open"));
      return socket;
    },
    spawnDaemonFn: () => { calls.pidashSpawns++; },
    stopDaemonFn: () => { calls.pidashStops++; },
    probeHealthFn: async () => true,
    waitReadyFn: async () => true,
    fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
    fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
    settingsDebounceMs: 0,
    restartWaitMs: 0,
    reconnectPollIntervalMs: 60_000,
  });
  registerPidiff(pi, {
    spawnServerFn: () => { calls.pidiffSpawns++; },
    stopDaemonFn: () => { calls.pidiffStops++; },
    probeHealthFn: async () => false,
    waitReadyFn: async () => true,
    settingsDebounceMs: 0,
    restartWaitMs: 0,
    reconnectPollIntervalMs: 60_000,
  });

  const emit = async (name: string, ev: unknown = {}) => {
    for (const fn of handlers.get(name) ?? []) await fn(ev, ctx);
  };
  cleanups.push(() => emit("session_shutdown", { reason: "quit" }));
  const changeSetting = async (key: string, value: unknown) => {
    writeSettings({ [key]: value });
    events.emit("pi-config:settings-changed", { key, cwd: dir });
    await settle();
  };
  return { emit, events, changeSetting, calls, sockets };
}

describe("sessions with pidash_enable and pidiff_enable off (#2135)", () => {
  it("still send their data to a remote hub, and settings changes keep the connection", async () => {
    const session = startSession({ ...DISABLED, ...REMOTE });
    await session.emit("session_start", { reason: "startup" });
    await settle();
    assert.equal(session.sockets.length, 1);
    const [socket] = session.sockets;
    assert.ok(socket!.sent.some((frame) => frame.includes('"register"')), "the hub gets the register frame");

    await session.changeSetting("pidash_enable", true);
    await session.changeSetting("pidash_enable", false);
    await session.changeSetting("pidash_port", 19491);
    await session.changeSetting("pidiff_enable", false);
    assert.equal(socket!.closed, false);
    assert.equal(session.sockets.length, 1);
    assert.deepEqual(session.calls, { pidashSpawns: 0, pidashStops: 0, pidiffSpawns: 0, pidiffStops: 0 });
  });

  it("still answer the hub's PiDiff requests", async () => {
    const session = startSession({ ...DISABLED, ...REMOTE });
    await session.emit("session_start", { reason: "startup" });
    const methods: string[] = [];
    session.events.on("ws-hub:register-rpc", (rpc: { domain: string; method: string }) => {
      if (rpc.domain === "diff") methods.push(rpc.method);
    });
    session.events.emit("ws-hub:request-handlers");
    assert.ok(methods.includes("diff.changes"), methods.join());
  });

  it("send nothing without a remote hub, and turning PiDash off stops its local daemon", async () => {
    const session = startSession(DISABLED);
    await session.emit("session_start", { reason: "startup" });
    await session.emit("tool_result", { toolName: "read" });
    await settle();
    assert.equal(session.sockets.length, 0);
    await session.changeSetting("pidash_enable", false);
    assert.equal(session.calls.pidashStops, 1);
  });
});
