/** One pidiff server per machine with a hub: who starts it, who only links to it. Nothing here is real: no process, port or repo. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { clearAllSlotTooltips } from "../../../extensions/orchestrator/status-bar.ts";
import { registerPidiff } from "../../../extensions/pidiff/pidiff.ts";

const ENV_KEYS = ["PI_WS_REMOTE_URL", "PI_WS_REMOTE_TOKEN", "PI_WS_BIND", "PI_PIDIFF_BIND", "PI_PIDIFF_PORT", "PI_PIDIFF_ENABLE", "PI_SUBAGENT_CHILD", "PI_COMS_SUPERVISED_PEER"];
const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
const cleanups: Array<() => unknown> = [];
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  setGlobalSettingsPath("/nonexistent/settings.json");
  clearSettingsCache();
});

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  clearAllSlotTooltips();
});

interface World {
  /** `host:port` of the servers that answer. */
  up: Set<string>;
  lock: { pid: number; port: number; bind: string } | null;
  stopped: boolean;
  calls: string[];
}

function session(world: World, { mode = "tui", git = true, hubPort = null as number | null } = {}) {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const events = new EventEmitter();
  let execute: any;
  events.on("daemon:register-handler", (data) => { execute = data.execute; });
  const statuses = new Map<string, string | undefined>();
  const cwd = "/nonexistent/repo";
  const ctx = {
    cwd, mode, hasUI: mode === "tui",
    ui: { theme: { fg: (_c: string, text: string) => text }, notify() {}, setStatus: (key: string, text?: string) => statuses.set(key, text) },
    sessionManager: { getSessionId: () => "s1", getSessionFile: () => "" },
  };
  const pi = {
    events: { on: (name: string, fn: (data: unknown) => void) => { events.on(name, fn); return () => events.off(name, fn); }, emit: (name: string, data: unknown) => events.emit(name, data) },
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    registerCommand() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;
  registerPidiff(pi, {
    spawnServerFn: (port, bind) => { world.calls.push(`start ${bind}:${port}`); world.up.add(`127.0.0.1:${port}`); world.lock = { pid: 1, port, bind }; },
    stopServerFn: () => { world.calls.push("stop"); world.up.clear(); world.lock = null; },
    readLockFn: () => world.lock,
    stopOldServerFn: () => {},
    probeHealthFn: async (port, host) => world.up.has(`${host}:${port}`),
    waitReadyFn: async (port) => world.up.has(`127.0.0.1:${port}`),
    fetchHubPortFn: async () => hubPort,
    stoppedMarker: { isSet: () => world.stopped, set: (value) => { world.stopped = value; return true; } },
    isGitRepoFn: () => git,
    settingsDebounceMs: 0,
    searchIntervalMs: 5,
  });
  const emit = async (name: string, event: unknown = {}) => {
    for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
    await settle();
  };
  cleanups.push(() => emit("session_shutdown"));
  return {
    emit, events, link: () => statuses.get("8-diff"),
    run: (action: string) => execute(action, ctx),
    change: async (key: string, value: string) => {
      process.env[`PI_${key.replace(/^pi_/, "").toUpperCase()}`] = value;
      clearSettingsCache();
      events.emit("pi-config:settings-changed", { key, cwd });
      await settle();
    },
  };
}

const world = (...up: string[]): World => ({ up: new Set(up), lock: null, stopped: false, calls: [] });

describe("the pidiff server of this machine", () => {
  it("is started once for all sessions, and each one links to itself", async () => {
    const shared = world();
    const first = session(shared);
    await first.emit("session_start");
    const second = session(shared, { git: false });
    await second.emit("session_start");
    assert.deepEqual(shared.calls, ["start 127.0.0.1:19290"]);
    assert.ok(first.link()?.includes("http://127.0.0.1:19290/?session=s1&worktree=%2Fnonexistent%2Frepo"), first.link());
    assert.equal(second.link(), undefined, "nothing to show without a Git repo");
  });

  it("stays off for every session after a stop, until a start", async () => {
    const shared = world();
    const one = session(shared);
    await one.emit("session_start");
    assert.match((await one.run("stop")).text, /all sessions/);
    assert.equal(one.link(), undefined);
    const other = session(shared);
    await other.emit("session_start");
    await other.change("pidiff_port", "19291");
    assert.deepEqual(shared.calls, ["start 127.0.0.1:19290", "stop"]);
    assert.equal((await other.run("start")).port, 19291);
    assert.ok(other.link()?.includes(":19291/"));
  });

  it("comes back after a crash", async () => {
    const shared = world();
    const one = session(shared);
    shared.stopped = true;
    await one.emit("session_start");
    assert.deepEqual(shared.calls, []);
    shared.stopped = false;
    await settle(40);
    assert.deepEqual(shared.calls, ["start 127.0.0.1:19290"]);
  });

  it("moves to a changed address", async () => {
    const shared = world();
    const one = session(shared);
    await one.emit("session_start");
    await one.change("pi_ws_bind", "0.0.0.0");
    assert.deepEqual(shared.calls, ["start 127.0.0.1:19290", "stop", "start 0.0.0.0:19290"]);
  });

  it("moves with a port that was changed without a session, and the other sessions follow", async () => {
    const shared = world();
    const old = session(shared);
    await old.emit("session_start");
    process.env.PI_PIDIFF_PORT = "19291";
    clearSettingsCache();
    await session(shared).emit("session_start");
    assert.deepEqual(shared.calls, ["start 127.0.0.1:19290", "stop", "start 127.0.0.1:19291"]);
    assert.equal((await old.run("start")).port, 19291);
    assert.ok(old.link()?.includes(":19291/"));
    assert.equal(shared.calls.length, 3, "no second server");
  });

  it("belongs to the user, not to peers", async () => {
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    const shared = world();
    const peer = session(shared, { mode: "rpc" });
    const methods: string[] = [];
    peer.events.on("ws-hub:register-rpc", (rpc) => methods.push(rpc.method));
    peer.events.emit("ws-hub:request-handlers");
    await peer.emit("session_start");
    for (const action of ["start", "stop", "restart"]) assert.equal((await peer.run(action)).ok, false);
    assert.deepEqual(shared.calls, []);
    assert.ok(methods.includes("diff.changes"), "its diffs are still shown");
  });
});

describe("with the hub on another machine", () => {
  beforeEach(() => {
    process.env.PI_WS_REMOTE_URL = "ws://192.0.2.10:19192/ws/peer";
    process.env.PI_WS_REMOTE_TOKEN = "sample";
  });

  it("links to pidiff there and controls nothing", async () => {
    const shared = world("192.0.2.10:19300");
    const one = session(shared, { hubPort: 19300 });
    await one.emit("session_start");
    assert.ok(one.link()?.includes("http://192.0.2.10:19300/?session=s1"), one.link());
    const status = await one.run("status");
    assert.deepEqual([status.running, status.remote, status.port], [true, true, 19300]);
    for (const action of ["start", "stop", "restart"]) assert.match((await one.run(action)).text, /only on that machine/);
    assert.deepEqual(shared.calls, []);
  });

  it("says what is wrong when it cannot be reached", async () => {
    const one = session(world(), { hubPort: 19300 });
    await one.emit("session_start");
    assert.equal(one.link(), undefined);
    assert.match((await one.run("status")).text, /192\.0\.2\.10.*pi_ws_bind/);
  });
});

it("a change in the old folder is not reported after a switch to another session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reported: unknown[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    events: { on: () => () => {}, emit: (name: string, data: unknown) => { if (name === "ws-hub:emit-event") reported.push(data); } },
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
    registerCommand() {},
  } as unknown as ExtensionAPI;
  registerPidiff(pi, { isGitRepoFn: () => true, stopOldServerFn: () => {}, probeHealthFn: async () => false });
  const ctx = (cwd: string) => ({ cwd, mode: "print", hasUI: false });
  handlers.get("tool_result")!({ toolName: "write" }, ctx("/nonexistent/a"));
  handlers.get("session_start")!({}, ctx("/nonexistent/b"));
  t.mock.timers.tick(1_000);
  assert.deepEqual(reported, []);
  handlers.get("tool_result")!({ toolName: "write" }, ctx("/nonexistent/b"));
  t.mock.timers.tick(1_000);
  assert.equal(reported.length, 1);
  handlers.get("session_shutdown")!({}, ctx("/nonexistent/b"));
});
