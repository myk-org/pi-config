/**
 * Tests for shared daemon-manager primitives and the deep `createDaemonClient` lifecycle.
 * Run with: npx tsx --test tests/node/shared/daemon-manager.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createDaemonClient,
  killDaemon,
  parseHealth,
  registerDaemonManageTool,
  restartOutdatedHub,
  spawnDaemon,
  type DaemonAction,
  type DaemonClient,
  type DaemonClientAdapter,
} from "../../../extensions/shared/daemon-manager.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { createLogger } from "../../../extensions/shared/logger.js";

const testLog = createLogger("daemon-manager-test");

let savedSubagentChild: string | undefined;
let savedSupervisedPeer: string | undefined;
beforeEach(() => {
  savedSubagentChild = process.env.PI_SUBAGENT_CHILD;
  savedSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_COMS_SUPERVISED_PEER;
});
afterEach(() => {
  if (savedSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = savedSubagentChild;
  if (savedSupervisedPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
  else process.env.PI_COMS_SUPERVISED_PEER = savedSupervisedPeer;
});

class FakeWebSocket extends EventEmitter {
  readyState = 0; // CONNECTING
  sent: string[] = [];
  pings = 0;
  pongs = 0;
  closed = false;
  terminated = false;
  readonly url: string;

  constructor(url: string) {
    super();
    this.url = url;
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  send(data: string): void {
    this.sent.push(data);
  }

  ping(): void {
    this.pings++;
  }

  pong(): void {
    this.pongs++;
  }

  close(code = 1000, reason = ""): void {
    this.closed = true;
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
    this.emit("close", 1006, Buffer.from("terminated"));
  }
}

function createFakePi() {
  const listeners = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  const commands = new Map<string, any>();
  const pi = {
    on: (name: string, fn: (event: unknown, ctx: unknown) => void) => {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    registerCommand: (name: string, opts: any) => {
      commands.set(name, opts);
    },
  } as unknown as ExtensionAPI;

  const emit = (name: string, event: unknown, ctx?: unknown) => {
    for (const fn of listeners.get(name) ?? []) fn(event, ctx);
  };

  return { pi, commands, emit };
}

function createFakeCtx(overrides: Record<string, unknown> = {}) {
  const notifications: Array<{ msg: string; level?: string }> = [];
  const statuses: Array<{ key: string; value: unknown }> = [];
  const ctx = {
    mode: "tui",
    cwd: "/tmp/test-project",
    hasUI: true,
    ui: {
      notify: (msg: string, level?: string) => notifications.push({ msg, level }),
      setStatus: (key: string, value: unknown) => statuses.push({ key, value }),
    },
    ...overrides,
  };
  return { ctx, notifications, statuses };
}

describe("spawnDaemon", () => {
  function spawnWith(opts: { testEnv?: NodeJS.ProcessEnv; exec?: (cmd: string) => void }): string[] {
    const logs: string[] = [];
    spawnDaemon({
      serverScript: "pi-ws-server.ts",
      logFile: join(tmpdir(), "spawn-guard-test.log"),
      log: (msg) => logs.push(msg),
      resolveJiti: () => "/fake/jiti-cli.mjs",
      ...opts,
    });
    return logs;
  }

  it("never starts a real daemon inside a test process, even with an empty env override", () => {
    for (const testEnv of [undefined, {}]) {
      const logs = spawnWith({ testEnv });
      assert.ok(logs.some((m) => m.includes("spawn_daemon_skipped_in_test_context")));
      assert.ok(!logs.some((m) => m.startsWith("spawning daemon:")));
    }
  });
});

describe("killDaemon", () => {
  it("skips default pkill inside a test process despite empty env override", () => {
    const logs: string[] = [];
    killDaemon("scripts/pi-ws-server.ts", (msg) => logs.push(msg), {
      env: {},
    });
    assert.ok(logs.some((m) => m.includes("kill_daemon_skipped_in_test_context")));
  });
});

describe("parseHealth", () => {
  it("treats a degraded daemon as running", () => {
    const health = parseHealth(JSON.stringify({ status: "degraded", startupError: "discord setup failed", port: 19190 }));
    assert.equal(health.running, true);
    assert.equal(health.degraded, true);
    assert.match(String(health.startupError), /discord setup failed/);
  });
});

describe("createDaemonClient lifecycle (#1358)", () => {
  const clients: DaemonClient[] = [];

  afterEach(() => {
    for (const c of clients.splice(0)) c.shutdown();
  });

  function makeClient<T = void>(
    overrides: Partial<DaemonClientAdapter<T>> = {},
  ) {
    const fakePi = createFakePi();
    const sockets: FakeWebSocket[] = [];
    const opened: Array<{ port: number; ctx: any; data: T | undefined }> = [];
    const messages: string[] = [];
    let disconnects = 0;
    const asked: string[] = [];

    const client = createDaemonClient<T>(fakePi.pi, {
      name: "testd",
      statusKey: "9-testd",
      log: testLog,
      port: 19500,
      onOpen: (_ws, ctx, port, data) => { opened.push({ port, ctx, data }); },
      onMessage: (data) => { messages.push(data.toString()); },
      onDisconnect: () => { disconnects++; },
      control: async (action, _ctx, { remember }) => {
        asked.push(remember ? action : `${action} for a setting`);
        return null;
      },
      getStartupTimeoutSeconds: () => 5,
      reconnectDelayMs: 30,
      heartbeatDeadReconnectDelayMs: 15,
      reconnectPollIntervalMs: 1000,
      heartbeatIntervalMs: 1000,
      probeHealth: async () => true,
      waitReady: async () => true,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      ...overrides,
    });
    clients.push(client);
    return {
      client,
      ...fakePi,
      sockets,
      opened,
      messages,
      getDisconnects: () => disconnects,
      asked,
    };
  }

  it("immediately retries a newer live ctx when the earlier ctx goes stale mid-connect", async () => {
    let staleOld = false;
    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>((r) => { releaseFirstProbe = r; });
    let probeCalls = 0;

    const oldCtx = {
      get mode(): string {
        if (staleOld) throw new Error("stale");
        return "tui";
      },
      cwd: "/tmp/old-project",
    };
    const { ctx: newCtx } = createFakeCtx({ cwd: "/tmp/new-project" });

    const h = makeClient({
      reconnectPollIntervalMs: 60_000, // prove retry does not wait for the 15s poller
      findRunningPort: async () => {
        probeCalls++;
        if (probeCalls === 1) await firstProbeGate;
        return 19530;
      },
    });

    const firstConnect = h.client.connect(oldCtx);
    // Session switches while first connect is awaiting daemon startup
    staleOld = true;
    await h.client.connect(newCtx);
    releaseFirstProbe();
    await firstConnect;

    // Wait a tick for the queued retry to reach createWebSocket
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.sockets.length, 1, "newer ctx must connect immediately without waiting for poller");
    h.sockets[0].open();
    assert.equal(h.opened.length, 1);
    assert.equal(h.opened[0].ctx, newCtx);
  });

  it("closes superseded handshake socket to reconnect with newer live ctx arrived before open", async () => {
    const { ctx: oldCtx } = createFakeCtx({ cwd: "/tmp/old-handshake" });
    const { ctx: newCtx } = createFakeCtx({ cwd: "/tmp/new-handshake" });

    const h = makeClient({
      reconnectPollIntervalMs: 60_000,
    });

    await h.client.connect(oldCtx);
    assert.equal(h.sockets.length, 1);
    const firstSocket = h.sockets[0];

    // Session switches after createWebSocket() while handshake is still in progress
    await h.client.connect(newCtx);
    firstSocket.open();

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(firstSocket.closed, true, "superseded socket must be closed instead of registering old ctx");
    assert.equal(h.opened.length, 0, "onOpen must not fire for the superseded ctx");
    assert.equal(h.sockets.length, 2, "newer ctx must open a replacement socket immediately");

    h.sockets[1].open();
    assert.equal(h.client.connected, true);
    assert.equal(h.opened.length, 1);
    assert.equal(h.opened[0].ctx, newCtx);
  });

  it("refuses to mark connected when handshake ctx goes stale before open", async () => {
    let stale = false;
    const ctx = {
      get mode(): string {
        if (stale) throw new Error("stale");
        return "tui";
      },
      cwd: "/tmp/stale-handshake",
    };

    const h = makeClient();
    await h.client.connect(ctx);
    assert.equal(h.sockets.length, 1);

    stale = true;
    h.sockets[0].open();
    assert.equal(h.sockets[0].closed, true);
    assert.equal(h.client.connected, false);
    assert.equal(h.client.connecting, false);
    assert.equal(h.opened.length, 0);
  });

  it("aborts connection cleanly when beforeOpen signals abort", async () => {
    const h = makeClient({
      beforeOpen: async () => ({ abort: true }),
    });
    const { ctx } = createFakeCtx();

    await h.client.connect(ctx);
    assert.equal(h.client.connecting, false);
    assert.equal(h.client.connected, false);
    assert.equal(h.sockets.length, 0);
  });

  it("terminates dead socket on missed heartbeat pong to force reconnect", async () => {
    const h = makeClient({
      heartbeatIntervalMs: 15,
      heartbeatDeadReconnectDelayMs: 15,
    });
    const { ctx } = createFakeCtx();

    await h.client.connect(ctx);
    const first = h.sockets[0];
    first.open();
    first.emit("ping");
    assert.equal(first.pongs, 1);

    // A busy machine can fire these timers much later.
    for (let i = 0; i < 500 && h.sockets.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(first.terminated, true);
    assert.equal(h.getDisconnects(), 1);
    assert.ok(h.sockets.length >= 2, "expected reconnect socket after heartbeat death");
  });

  it("reconnects after unexpected socket close", async () => {
    const h = makeClient({ reconnectDelayMs: 20 });
    const { ctx } = createFakeCtx();

    await h.client.connect(ctx);
    h.sockets[0].open();
    h.sockets[0].close(1006, "drop");

    assert.equal(h.client.connected, false);
    assert.equal(h.getDisconnects(), 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.sockets.length, 2);
  });

  it("invokes onBeforeShutdown before closing socket on session_shutdown", async () => {
    let sawConnectedDuringBeforeShutdown = false;
    const h = makeClient({
      reconnectDelayMs: 15,
      onBeforeShutdown: (_ev, ws, isConnected) => {
        sawConnectedDuringBeforeShutdown = Boolean(ws && isConnected);
        ws?.send(JSON.stringify({ type: "bye" }));
      },
    });
    const { ctx } = createFakeCtx();

    await h.client.connect(ctx);
    h.sockets[0].open();
    h.emit("session_shutdown", { reason: "exit" }, ctx);

    assert.equal(sawConnectedDuringBeforeShutdown, true);
    assert.equal(h.client.shuttingDown, true);
    assert.equal(h.client.connected, false);
    assert.equal(h.sockets[0].closed, true);
    assert.ok(h.sockets[0].sent.includes(JSON.stringify({ type: "bye" })));

    await new Promise((r) => setTimeout(r, 40));
    h.emit("tool_result", {}, ctx);
    assert.equal(h.sockets.length, 1, "must not reconnect after shutdown");
  });

  it("handles /<name> stop and stays connected to the hub", async () => {
    const h = makeClient({ reconnectDelayMs: 15 });
    const { ctx, notifications, statuses } = createFakeCtx();

    await h.client.connect(ctx);
    h.sockets[0].open();
    await h.commands.get("testd").handler("stop", ctx);

    assert.equal(h.client.connected, true);
    assert.deepEqual(h.asked, ["stop"]);
    assert.deepEqual(statuses, [{ key: "9-testd", value: undefined }]);
    assert.deepEqual(notifications.map((n) => n.msg), ["testd server stopped. It stays off until /testd start"]);

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.sockets.length, 1);
  });

  it("a changed setting does not count as the user's wish to start", async () => {
    const h = makeClient();
    await h.client.executeAction("restart", createFakeCtx().ctx, { fromSettings: true });
    assert.deepEqual(h.asked, ["restart for a setting"]);
  });
});

// ── daemon_manage tool (#1384) ──────────────────────────────────────

describe("daemon_manage tool (#1384)", () => {
  const daemonClients: DaemonClient[] = [];

  afterEach(() => {
    while (daemonClients.length > 0) {
      daemonClients.pop()!.shutdown();
    }
  });

  function makeToolPi(events?: { emit: (ch: string, d: unknown) => void; on: (ch: string, fn: (d: unknown) => void) => () => void }) {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const listeners = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
    const pi = {
      on: (name: string, fn: (event: unknown, ctx: unknown) => void) => {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      registerCommand: (name: string, opts: any) => { commands.set(name, opts); },
      registerTool: (tool: any) => { tools.set(tool.name, tool); },
      ...(events ? { events } : {}),
    } as unknown as ExtensionAPI;
    return { pi, tools, commands };
  }

  function makeDaemonHarness(
    name: "pidash" | "pidiff",
    pi: ExtensionAPI,
    overrides: Partial<DaemonClientAdapter> = {},
  ) {
    const asked: string[] = [];
    const client = createDaemonClient(pi, {
      name,
      statusKey: `9-${name}`,
      log: testLog,
      port: 19600,
      control: async (action) => {
        asked.push(action);
        return null;
      },
      getStartupTimeoutSeconds: () => 5,
      onOpen: () => {},
      onMessage: () => {},
      createWebSocket: (url) => new FakeWebSocket(url),
      probeHealth: async () => false,
      waitReady: async () => true,
      reconnectDelayMs: 5_000,
      reconnectPollIntervalMs: 60_000,
      ...overrides,
    });
    daemonClients.push(client);
    return { client, asked };
  }

  it("returns an unavailable error when beforeCommand guard rejects the action", async () => {
    const { pi, tools } = makeToolPi();
    const d = makeDaemonHarness("pidash", pi, { beforeCommand: () => false });
    withSubagentChildEnv(undefined, () => { registerDaemonManageTool(pi); });

    const { ctx } = createFakeCtx();
    const res = await tools.get("daemon_manage").execute("c9", { name: "pidash", action: "stop" }, undefined, undefined, ctx);
    assert.equal(res.details.ok, false);
    assert.deepEqual(d.asked, []);
    assert.match(res.content[0].text, /unavailable/i);
  });
});

/** The executor is a fake: no server, port, service or process. */
describe("restartOutdatedHub", () => {
  interface Machine {
    /** What the hub reports; undefined when nothing answers. */
    version?: string | null;
    status?: object;
    restarts?: boolean;
    locked?: boolean;
    /** The services of an older version are there; `false` when they cannot be replaced. */
    move?: boolean;
  }
  async function check({ version, status = {}, restarts = true, locked = false, move }: Machine) {
    const actions: string[] = [];
    const notices: string[] = [];
    const execute = async (action: DaemonAction) => {
      if (action !== "status") actions.push(action);
      return { ok: action === "status" || restarts, text: "", running: true, port: 1, ...status };
    };
    await restartOutdatedHub({ hasUI: true, ui: { notify: (text: string) => notices.push(text) } }, execute, {
      own: "8.18.0",
      readVersion: async () => version,
      lock: () => (locked ? null : () => {}),
      hasOld: () => move !== undefined,
      install: () => {
        actions.push("install");
        if (!move) throw new Error("systemd does not answer.");
        return [];
      },
      removeOld: () => { actions.push("remove"); },
    });
    return { actions, notices };
  }

  it("restarts only a hub with old code", async () => {
    assert.deepEqual((await check({ version: "8.17.1" })).actions, ["restart"]);
    assert.deepEqual((await check({ version: null })).actions, ["restart"], "too old to report its version");
    for (const version of ["8.18.0", "8.19.0"]) assert.deepEqual(await check({ version }), { actions: [], notices: [] });
  });

  it("does nothing without an answer, with a stopped hub, or while another session does it", async () => {
    assert.deepEqual(await check({ version: undefined }), { actions: [], notices: [] });
    assert.deepEqual(await check({ version: null, status: { running: false } }), { actions: [], notices: [] });
    assert.deepEqual(await check({ version: "8.17.1", locked: true, move: true }), { actions: [], notices: [] });
  });

  it("leaves a hub on another machine alone, even when this machine has a server on the same port", async () => {
    assert.deepEqual(await check({ version: "8.17.1", status: { remote: true } }), { actions: [], notices: [] });
  });

  it("replaces the four old services, and starts the hub even when it is not outdated", async () => {
    const { actions, notices } = await check({ version: "8.18.0", move: true });
    assert.deepEqual(actions, ["install", "restart", "remove"]);
    assert.match(notices.join(), /four pi-config services became one/);
    assert.deepEqual((await check({ status: { running: false }, move: true })).actions, ["install", "restart", "remove"], "its old service may have been stopped");
    assert.deepEqual((await check({ status: { remote: true }, move: true })).actions, ["install", "remove"], "nothing starts here with a remote hub");
  });

  it("keeps the old services when the new hub does not start", async () => {
    const { actions, notices } = await check({ version: "8.17.1", restarts: false, move: true });
    assert.deepEqual(actions, ["install", "restart"]);
    assert.match(notices.join(), /did not restart.*services of the older version stay/);
  });
});
