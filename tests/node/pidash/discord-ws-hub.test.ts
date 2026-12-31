/**
 * Real-contract unit & integration tests for `extensions/pidash/discord-ws-hub.ts`
 * and standalone exports in `scripts/pidash-discord.ts`.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  DISCORD_BOT_LOCKFILE_NAME,
} from "../../../extensions/pidash/discord-bot.ts";
import {
  createWsHubDiscordBridge,
  resolvePiWsHubTarget,
  type PiWsHubTarget,
  type WsHubDiscordBridge,
} from "../../../extensions/pidash/discord-ws-hub.ts";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import {
  startStandaloneDiscordBot,
} from "../../../scripts/pidash-discord.ts";

/**
 * Minimal in-test `runtime` domain handler for `startPiWsServer()` on branches where
 * `runtime-handler` (#1893) is not yet registered: translates peer `pi.frame` events into
 * `runtime.watcher_frame` / `runtime.session_connected` / `runtime.subagent_connected`
 * broadcasts and serves bounded `runtime.session.snapshot` RPCs.
 */
function attachTestRuntimeDomain(server: PiWsServerHandle): { registered: Map<string, Record<string, unknown>> } {
  const registered = new Map<string, Record<string, unknown>>();
  const messagesBySession = new Map<string, Array<{ role: string; text: string; timestamp?: number }>>();
  server.hub.registerHandler({
    domain: "runtime",
    onEvent(_ctx, ev) {
      if (ev.event !== "pi.frame" || !ev.payload || typeof ev.payload !== "object") return false;
      const frame = ev.payload as Record<string, unknown>;
      const sid = ev.sessionId ?? (typeof frame.sessionId === "string" ? frame.sessionId : undefined);
      if (!sid) return false;
      if (frame.type === "register") {
        registered.set(sid, frame);
        server.hub.broadcastEvent({
          domain: "runtime",
          event: frame.subagentChild === true ? "runtime.subagent_connected" : "runtime.session_connected",
          sessionId: sid,
          payload: { session: frame },
        });
        return true;
      }
      if (frame.type === "replay_start") {
        messagesBySession.set(sid, []);
      } else if (frame.type === "message_start" && frame.message && typeof frame.message === "object") {
        const msg = frame.message as Record<string, unknown>;
        const role = typeof msg.role === "string" ? msg.role : "";
        const text = typeof msg.content === "string" ? msg.content : "";
        if (role) {
          const list = messagesBySession.get(sid) ?? [];
          list.push({ role, text, ...(typeof frame.timestamp === "number" ? { timestamp: frame.timestamp } : {}) });
          if (list.length > 1000) list.splice(0, list.length - 1000);
          messagesBySession.set(sid, list);
        }
      }
      server.hub.broadcastEvent({
        domain: "runtime",
        event: "runtime.watcher_frame",
        sessionId: sid,
        payload: { sessionId: sid, frame },
      });
      return true;
    },
    onRpc(_ctx, req) {
      if (req.method === "session.snapshot") {
        const sid = typeof req.params?.sessionId === "string" ? req.params.sessionId : "";
        return { snapshot: { sessionId: sid, messages: messagesBySession.get(sid) ?? [] } };
      }
      throw new Error(`Unsupported test runtime RPC: ${req.method}`);
    },
  });
  return { registered };
}

const servers: PiWsServerHandle[] = [];
const peerClients: WsHubClient[] = [];
const bridges: WsHubDiscordBridge[] = [];
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// Only stops a hang: a busy machine can need many times the usual 0.3 s, so no test here depends on speed.
const WAIT_LIMIT_MS = 20_000;

async function waitFor(predicate: () => boolean, timeoutMs = WAIT_LIMIT_MS, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

afterEach(async () => {
  while (bridges.length > 0) {
    try { bridges.pop()!.stop(); } catch {}
  }
  while (peerClients.length > 0) {
    try { peerClients.pop()!.close(); } catch {}
  }
  while (servers.length > 0) {
    try { await servers.pop()!.stop(); } catch {}
  }
  while (tmpDirs.length > 0) {
    try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

describe("resolvePiWsHubTarget", () => {
  it("resolves hub target from lockfile, PI_WS_URL, PI_WS_PORT/BIND/TOKEN, and rejects symlink lockfiles", () => {
    const tmp = makeTmpDir("ws-target-");
    const lockPath = path.join(tmp, "pi-ws-server.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 1234, port: 19321, bind: "0.0.0.0" }), "utf8");
    const symlinkPath = path.join(tmp, "symlink.lock");
    fs.symlinkSync(lockPath, symlinkPath);

    const cases: Array<{ label: string; expected: Partial<PiWsHubTarget> } & Parameters<typeof resolvePiWsHubTarget>[0]> = [
      {
        label: "lockfile { port, bind: 0.0.0.0 }",
        lockfilePath: lockPath,
        homeDir: tmp,
        env: {},
        expected: {
          hasLockfile: true,
          port: 19321,
          bind: "0.0.0.0",
          host: "127.0.0.1",
          httpBase: "http://127.0.0.1:19321",
          wsClientUrl: "ws://127.0.0.1:19321/ws/client",
        },
      },
      {
        label: "explicit PI_WS_URL http",
        homeDir: tmp,
        env: { PI_WS_URL: "http://127.0.0.1:19999" },
        expected: {
          hasLockfile: false,
          host: "127.0.0.1",
          port: 19999,
          httpBase: "http://127.0.0.1:19999",
          wsClientUrl: "ws://127.0.0.1:19999/ws/client",
        },
      },
      {
        label: "explicit PI_WS_URL wss with /ws/client suffix",
        homeDir: tmp,
        env: { PI_WS_URL: "wss://hub.example:8443/ws/client" },
        expected: {
          hasLockfile: false,
          host: "hub.example",
          port: 8443,
          httpBase: "https://hub.example:8443",
          wsClientUrl: "wss://hub.example:8443/ws/client",
        },
      },
      {
        label: "explicit PI_WS_URL ws ipv6",
        homeDir: tmp,
        env: { PI_WS_URL: "ws://[::1]:19555", PI_WS_TOKEN: "env-tok" },
        expected: {
          host: "::1",
          port: 19555,
          token: "env-tok",
          httpBase: "http://[::1]:19555",
          wsClientUrl: "ws://[::1]:19555/ws/client",
        },
      },
      {
        label: "PI_WS_PORT + PI_WS_BIND + PI_WS_TOKEN",
        homeDir: tmp,
        env: { PI_WS_PORT: "19777", PI_WS_BIND: "0.0.0.0", PI_WS_TOKEN: "tok-123" },
        expected: {
          hasLockfile: false,
          port: 19777,
          bind: "0.0.0.0",
          host: "127.0.0.1",
          token: "tok-123",
          httpBase: "http://127.0.0.1:19777",
          wsClientUrl: "ws://127.0.0.1:19777/ws/client",
        },
      },
      {
        label: "symlink lockfile rejected, falls back to env port/bind",
        lockfilePath: symlinkPath,
        homeDir: tmp,
        env: { PI_WS_PORT: "19400", PI_WS_BIND: "0.0.0.0" },
        expected: {
          hasLockfile: false,
          port: 19400,
          bind: "0.0.0.0",
          host: "127.0.0.1",
          httpBase: "http://127.0.0.1:19400",
          wsClientUrl: "ws://127.0.0.1:19400/ws/client",
        },
      },
    ];

    for (const { label, expected, ...opts } of cases) {
      const target = resolvePiWsHubTarget(opts);
      for (const [key, value] of Object.entries(expected)) {
        assert.deepEqual((target as unknown as Record<string, unknown>)[key], value, `${label}: ${key}`);
      }
    }

    assert.throws(
      () => resolvePiWsHubTarget({ url: "ftp://127.0.0.1:19192", homeDir: tmp, env: {} }),
      /Unsupported pi-ws-server URL protocol/,
    );
  });
});

describe("createWsHubDiscordBridge live integration", () => {
  it("retains the latest 1000 turns on long replay/snapshot without emitting live Discord events, then delivers live turns", async () => {
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: () => true,
    });
    servers.push(server);
    attachTestRuntimeDomain(server);

    const liveEvents: Array<{ sessionId: string; event: any }> = [];
    const bridge = createWsHubDiscordBridge({
      url: `http://127.0.0.1:${server.port}`,
      piEventHooks: [(sessionId, event) => liveEvents.push({ sessionId, event })],
      reconnect: false,
    });
    bridges.push(bridge);
    bridge.start();
    await waitFor(() => bridge.isConnected(), WAIT_LIMIT_MS, "bridge connect");

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      reconnect: false,
      hello: {
        sessionId: "peer-long",
        project: "pi-config",
        cwd: "/tmp/pi-config",
        capabilities: ["session", "runtime"],
      },
    });
    peerClients.push(peer);

    let welcomed = false;
    peer.onWelcome(() => { welcomed = true; });
    peer.connect();
    await waitFor(() => welcomed, WAIT_LIMIT_MS, "peer welcome");
    await waitFor(() => Boolean(bridge.getClient("peer-long")), WAIT_LIMIT_MS, "bridge session joined");

    const sendFrame = (payload: Record<string, unknown>) =>
      peer.send({
        type: "event",
        domain: "runtime",
        event: "pi.frame",
        sessionId: "peer-long",
        payload,
        ts: new Date().toISOString(),
      });

    sendFrame({ type: "register", sessionId: "peer-long", cwd: "/tmp/pi-config" });
    sendFrame({ type: "replay_start" });
    for (let i = 1; i <= 1050; i++) {
      sendFrame({
        type: "message_start",
        message: { role: "user", content: `turn-${i}` },
        timestamp: i,
      });
    }
    sendFrame({ type: "replay_end" });
    sendFrame({ type: "replay_complete" });

    await waitFor(
      () => {
        const msgs = bridge.getClient("peer-long")?.viewState?.messages;
        return Array.isArray(msgs) && msgs.length === 1000 && msgs[msgs.length - 1]?.text === "turn-1050";
      },
      WAIT_LIMIT_MS,
      "replayed viewState trimmed to latest 1000",
    );

    const replayLeaks = liveEvents.filter(
      (e) => e.event?.type === "message_start" || e.event?.type === "message_end" || e.event?.type === "turn_start",
    );
    assert.deepEqual(replayLeaks, []);

    const last10AfterReplay = (bridge.getClient("peer-long")?.viewState?.messages ?? [])
      .filter((m: any) => m.role === "user" || m.role === "assistant")
      .slice(-10)
      .map((m: any) => m.text);
    assert.deepEqual(
      last10AfterReplay,
      ["turn-1041", "turn-1042", "turn-1043", "turn-1044", "turn-1045", "turn-1046", "turn-1047", "turn-1048", "turn-1049", "turn-1050"],
    );

    // Cold-start / reconnect bridge hydrates snapshot silently with the same latest 10 turns and zero live events.
    const reconnectEvents: Array<{ sessionId: string; event: any }> = [];
    const bridge2 = createWsHubDiscordBridge({
      url: `http://127.0.0.1:${server.port}`,
      piEventHooks: [(sessionId, event) => reconnectEvents.push({ sessionId, event })],
      reconnect: false,
    });
    bridges.push(bridge2);
    bridge2.start();
    await waitFor(
      () => reconnectEvents.some((e) => e.sessionId === "peer-long" && e.event?.type === "session_connected"),
      WAIT_LIMIT_MS,
      "bridge2 hydrated session_connected",
    );

    const last10Hydrated = (bridge2.getClient("peer-long")?.viewState?.messages ?? [])
      .filter((m: any) => m.role === "user" || m.role === "assistant")
      .slice(-10)
      .map((m: any) => m.text);
    assert.deepEqual(last10Hydrated, last10AfterReplay);
    assert.equal(
      reconnectEvents.some((e) => e.event?.type === "message_start" || e.event?.type === "message_end" || e.event?.type === "turn_start"),
      false,
    );

    // Subsequent live turn delivers normally to Discord hooks.
    sendFrame({
      type: "message_start",
      message: { role: "user", content: "live-turn-1051" },
      timestamp: 1051,
    });
    await waitFor(
      () => liveEvents.some((e) => e.event?.type === "message_start" && e.event?.message?.content === "live-turn-1051"),
      WAIT_LIMIT_MS,
      "live turn delivered after replay",
    );
  });
});

function withMockedDiscordJs<T>(
  opts: {
    channels?: Record<string, any>;
    onCreateClient?: (client: any) => void;
  },
  fn: (clients: any[]) => T,
): T {
  const require_ = createRequire(import.meta.url);
  const discordJsPath = require_.resolve("discord.js");
  const prevCache = (require_.cache as any)[discordJsPath];
  const built: any[] = [];

  class MockDiscordClient extends EventEmitter {
    user = { id: "bot-user" };
    guilds = { cache: new Map() };
    channels = {
      fetch: async (id: string) => opts.channels?.[id] ?? null,
    };
    constructor() {
      super();
      built.push(this);
      opts.onCreateClient?.(this);
    }
    login = async () => {};
    destroy = () => {};
  }

  const anyBuilder = () => {
    const proxy: any = new Proxy(
      { toJSON: () => ({}) },
      { get: (t, k) => (k in t ? (t as any)[k] : () => proxy) },
    );
    return proxy;
  };

  (require_.cache as any)[discordJsPath] = {
    id: discordJsPath,
    filename: discordJsPath,
    loaded: true,
    exports: new Proxy({}, {
      get: (_t, name) => {
        if (name === "Client") return MockDiscordClient;
        if (name === "GatewayIntentBits" || name === "Partials" || name === "MessageFlags" || name === "ThreadAutoArchiveDuration") {
          return new Proxy({}, { get: (_e, key) => String(key) });
        }
        if (name === "REST") {
          return class {
            setToken() { return this; }
            put = async () => [];
          };
        }
        if (name === "Routes") {
          return {
            applicationCommands: () => "/cmds",
            applicationGuildCommands: () => "/guild-cmds",
          };
        }
        return class { constructor() { return anyBuilder(); } };
      },
    }),
  };

  try {
    return fn(built);
  } finally {
    if (prevCache) (require_.cache as any)[discordJsPath] = prevCache;
    else delete (require_.cache as any)[discordJsPath];
  }
}

import { createTestDiscordWsHubBridge } from "../helpers/discord-ws-hub-harness.ts";

describe("scripts/pidash-discord standalone helpers", () => {
  it("aborts standalone startup when another active Discord bot or PiDash owns the same config", () => {
    const tmp = makeTmpDir("discord-standalone-dup-");
    const piDir = path.join(tmp, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    const envFile = path.join(piDir, "discord.env");
    fs.writeFileSync(
      envFile,
      "DISCORD_BOT_TOKEN=file-tok\nDISCORD_GUILD_ID=guild-dup\nDISCORD_ALLOWED_USERS=u1\n", // pragma: allowlist secret — synthetic test fixture
      "utf8",
    );

    // 1. Active discord-bot.lock owned by a live process with the same guildId
    fs.writeFileSync(
      path.join(piDir, DISCORD_BOT_LOCKFILE_NAME),
      JSON.stringify({ pid: process.pid, mode: "pidash", guildId: "guild-dup", envFile }),
      "utf8",
    );
    assert.throws(
      () => startStandaloneDiscordBot({ homeDir: tmp, env: { HOME: tmp }, wsHub: createTestDiscordWsHubBridge({ homeDir: tmp }).bridge }),
      /Refusing to start standalone Discord bot/,
    );

    // 2. Active pidash.lock owned by a live PiDash daemon
    fs.unlinkSync(path.join(piDir, DISCORD_BOT_LOCKFILE_NAME));
    fs.writeFileSync(
      path.join(piDir, "pidash.lock"),
      JSON.stringify({ pid: process.pid, port: 19190, bind: "127.0.0.1" }),
      "utf8",
    );
    assert.throws(
      () => startStandaloneDiscordBot({ homeDir: tmp, env: { HOME: tmp }, wsHub: createTestDiscordWsHubBridge({ homeDir: tmp }).bridge }),
      /Refusing to start standalone Discord bot/,
    );

    // 3. Explicit allowDuplicate bypasses the guard for tests
    withMockedDiscordJs({}, () => {
      const handle = startStandaloneDiscordBot({
        homeDir: tmp,
        env: { HOME: tmp },
        allowDuplicate: true,
        wsHub: createTestDiscordWsHubBridge({ homeDir: tmp }).bridge,
      });
      try {
        assert.equal(handle.getStatus().enabled, true);
      } finally {
        handle.stop?.();
      }
    });
  });
});
