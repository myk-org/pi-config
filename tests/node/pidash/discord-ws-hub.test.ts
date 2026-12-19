/**
 * Real-contract unit & integration tests for `extensions/pidash/discord-ws-hub.ts`
 * and standalone exports in `scripts/pidash-discord.ts`.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  createWsHubDiscordBridge,
  fetchPiWsJson,
  inferWsHubRpcDomain,
  mapWsHubRecordToDiscordSession,
  resolvePiWsHubTarget,
  type PiWsHubTarget,
  type WsHubDiscordBridge,
} from "../../../extensions/pidash/discord-ws-hub.ts";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import type { WsHubSessionRecord } from "../../../extensions/shared/ws-hub-protocol.ts";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import {
  parseStandaloneDiscordCliArgs,
  startStandaloneDiscordBot,
} from "../../../scripts/pidash-discord.ts";

const servers: PiWsServerHandle[] = [];
const peerClients: WsHubClient[] = [];
const bridges: WsHubDiscordBridge[] = [];
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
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

describe("mapWsHubRecordToDiscordSession & inferWsHubRpcDomain", () => {
  it("maps WsHubSessionRecord to the Discord session shape", () => {
    const rec: WsHubSessionRecord = {
      sessionId: "sess-1",
      project: "pi-config",
      cwd: "/tmp/repo",
      cname: "worker-1",
      purpose: "discord migration",
      machine: "devbox",
      backend: "podman",
      supervised: true,
      branch: "feat/ws-discord",
      model: "claude-sonnet",
      status: "working",
      capabilities: ["session", "task", "confirm"],
      connectedAt: "2026-04-18T10:00:00.000Z",
      lastSeenAt: "2026-04-18T10:05:00.000Z",
    };
    const mapped = mapWsHubRecordToDiscordSession(rec);
    assert.equal(mapped.sessionId, "sess-1");
    assert.equal(mapped.id, "sess-1");
    assert.equal(mapped.name, "worker-1");
    assert.equal(mapped.cwd, "/tmp/repo");
    assert.equal(mapped.project, "pi-config");
    assert.equal(mapped.projectRoot, "/tmp/repo");
    assert.equal(mapped.comsName, "worker-1");
    assert.equal(mapped.comsProject, "pi-config");
    assert.equal(mapped.purpose, "discord migration");
    assert.equal(mapped.branch, "feat/ws-discord");
    assert.equal(mapped.model, "claude-sonnet");
    assert.equal(mapped.active, true);
    assert.equal(mapped.working, true);
    assert.equal(mapped.waitingForInput, false);
    assert.equal(mapped.supervisedPeer, true);
    assert.equal(mapped.backend, "podman");
    assert.equal(mapped.machine, "devbox");
    assert.deepEqual(mapped.capabilities, ["session", "task", "confirm"]);
    assert.equal(mapped.lastActivity, Date.parse("2026-04-18T10:05:00.000Z"));
    assert.equal(mapped.source, "pi-ws-server");
  });

  it("infers RPC domains from command/type prefixes", () => {
    assert.equal(inferWsHubRpcDomain({ command: "tasks-list" }), "task");
    assert.equal(inferWsHubRpcDomain({ type: "tasks-create" }), "task");
    assert.equal(inferWsHubRpcDomain({ command: "coms-send" }), "coms");
    assert.equal(inferWsHubRpcDomain({ type: "diff-open" }), "diff");
    assert.equal(inferWsHubRpcDomain({ type: "extension_ui_response" }), "confirm");
    assert.equal(inferWsHubRpcDomain({ type: "ui-dismiss" }), "confirm");
    assert.equal(inferWsHubRpcDomain({ command: "abort" }), "session");
    assert.equal(inferWsHubRpcDomain({}), "session");
  });
});

describe("createWsHubDiscordBridge live integration", () => {
  it("enforces bearer auth, hydrates pre-existing peer, forwards RPC + events, and falls back on method_not_found", async () => {
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: () => false,
    });
    servers.push(server);

    const clientToken = server.tokenStore.mint({ role: "client", label: "discord-test" });
    const peerToken = server.tokenStore.mint({ role: "peer", label: "peer-test" });
    const httpBase = `http://127.0.0.1:${server.port}`;

    // Unauthenticated requests are rejected with 401 (isLocalClient always false).
    const unauth = await fetchPiWsJson({ httpBase, token: undefined }, "/api/sessions");
    assert.equal(unauth.ok, false);
    assert.equal(unauth.status, 401);

    // Connect a live peer session to pi-ws-server.
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: peerToken.token,
      reconnect: false,
      hello: {
        sessionId: "peer-s1",
        project: "demo-proj",
        cwd: "/tmp/demo-proj",
        cname: "alpha",
        branch: "main",
        model: "test-model",
        capabilities: ["session", "task", "confirm"],
      },
    });
    peerClients.push(peer);

    const receivedRpcCalls: Array<{ domain: string; method: string; params: any }> = [];
    peer.handleRpc("task", "tasks-list", (params) => {
      receivedRpcCalls.push({ domain: "task", method: "tasks-list", params });
      return { tasks: [{ id: "1", status: "pending", subject: "Ship task 1" }] };
    });
    peer.handleRpc("confirm", "respond", (params) => {
      receivedRpcCalls.push({ domain: "confirm", method: "respond", params });
      return { ok: true };
    });

    let peerWelcomed = false;
    peer.onWelcome(() => { peerWelcomed = true; });
    peer.connect();
    await waitFor(() => peerWelcomed, 3000, "peer welcome");

    // Minted client token authenticates /api/sessions and sees the live peer.
    const authSessions = await fetchPiWsJson<{ sessions: WsHubSessionRecord[] }>(
      { httpBase, token: clientToken.token },
      "/api/sessions",
    );
    assert.equal(authSessions.ok, true);
    if (authSessions.ok) {
      assert.equal(authSessions.data.sessions.some((s) => s.sessionId === "peer-s1"), true);
    }

    // Set up fallback piClients with extra viewState + capture fallback sends.
    const fallbackSent: any[] = [];
    const fallbackPiClients = new Map<string, any>([
      [
        "peer-s1",
        {
          ws: { send: (raw: string) => fallbackSent.push(JSON.parse(raw)) },
          session: {
            sessionId: "peer-s1",
            cwd: "/tmp/demo-proj",
            active: true,
            supportsImages: true,
            diffPort: 19999,
          },
          viewState: { messages: [{ role: "user", text: "hi" }], tokens: { input: 10, output: 5 } },
          replaying: false,
        },
      ],
      [
        "legacy-only",
        {
          ws: { send: (raw: string) => fallbackSent.push(JSON.parse(raw)) },
          session: { sessionId: "legacy-only", cwd: "/tmp/legacy", active: true },
        },
      ],
    ]);

    const events: Array<{ sessionId: string; event: any }> = [];
    const piEventHooks: Array<(sessionId: string, event: any) => void> = [
      (sessionId, event) => events.push({ sessionId, event }),
    ];

    // Minted client token also authenticates the /ws/client bridge connection.
    const bridge = createWsHubDiscordBridge({
      url: httpBase,
      token: clientToken.token,
      fallbackPiClients,
      piEventHooks,
      reconnect: false,
    });
    bridges.push(bridge);
    bridge.start();

    await waitFor(() => bridge.isConnected() && Boolean(bridge.getClient("peer-s1")?.session?.source === "pi-ws-server"), 3000, "bridge welcome + sessions");

    // Session enrichment from fallbackPiClients preserves viewState/supportsImages/diffPort.
    const enriched = bridge.getClient("peer-s1");
    assert.equal(enriched.session.source, "pi-ws-server");
    assert.equal(enriched.session.supportsImages, true);
    assert.equal(enriched.session.diffPort, 19999);
    assert.equal(enriched.viewState.messages.length, 1);
    assert.equal(Boolean(enriched.ws), true);

    // Merged clients includes both ws-hub and fallback-only sessions.
    const merged = bridge.getMergedClients();
    assert.equal(merged.has("peer-s1"), true);
    assert.equal(merged.has("legacy-only"), true);
    assert.equal(bridge.getActiveSessions().length, 2);

    // Pre-existing peer hydrates on welcome with a session_connected hook.
    assert.equal(events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "session_connected"), true);

    // RPC command handled by peer emits correlated requestId event to piEventHooks.
    const cmdOk = bridge.sendCommand("peer-s1", { command: "tasks-list", requestId: "req-42" });
    assert.equal(cmdOk, true);
    await waitFor(
      () => receivedRpcCalls.some((c) => c.domain === "task" && c.method === "tasks-list"),
      3000,
      "tasks-list rpc.request at peer",
    );
    await waitFor(
      () => events.some((e) => e.sessionId === "peer-s1" && e.event?.requestId === "req-42"),
      3000,
      "tasks-list rpc response event",
    );
    const taskEvent = events.find((e) => e.event?.requestId === "req-42")!;
    assert.equal(taskEvent.event.type, "tasks-list");
    assert.equal(taskEvent.event.tasks.length, 1);

    // UI response routes via confirm.respond RPC to peer.
    assert.equal(bridge.sendUiResponse("peer-s1", { type: "extension_ui_response", id: "q1", value: "yes" }), true);
    await waitFor(() => receivedRpcCalls.some((c) => c.domain === "confirm" && c.method === "respond"), 3000, "confirm respond rpc");

    // Prompt RPC gets method_not_found from sessionsHandler and falls back cleanly to fallbackPiClients.
    assert.equal(bridge.sendPrompt("peer-s1", { text: "hello via fallback" }), true);
    await waitFor(() => fallbackSent.some((m) => m.type === "prompt" && m.text === "hello via fallback"), 3000, "prompt fallback send");

    // Legacy-only session (not in wsSessions) sends directly to fallbackPiClients.
    assert.equal(bridge.sendCommand("legacy-only", { command: "abort" }), true);
    assert.equal(fallbackSent.some((m) => m.type === "pidash-command" && m.sessionId === "legacy-only" && m.command === "abort"), true);

    // Status update transitions emit session_updated + agent_start / agent_end.
    peer.updateSession({ status: "working" });
    await waitFor(() => events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "agent_start"), 3000, "agent_start");
    assert.equal(events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "session_updated"), true);
    peer.updateSession({ status: "idle" });
    await waitFor(() => events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "agent_end"), 3000, "agent_end");

    // Peer-emitted confirm event wins the type precedence contract even when the
    // payload carries its own nested `type` field.
    peer.send({
      type: "event",
      domain: "confirm",
      event: "extension_ui_request",
      sessionId: "peer-s1",
      payload: { type: "extension_ui_response", id: "ui-9", method: "confirm", title: "Proceed?" },
      ts: new Date().toISOString(),
    });
    await waitFor(() => events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "extension_ui_request" && e.event?.id === "ui-9"), 3000, "forwarded ui request (type precedence)");

    // Peer disconnect emits session_removed and drops the session from getActiveSessions().
    // The fallback entry mirrors the same live session, so it goes away with the peer.
    fallbackPiClients.delete("peer-s1");
    peer.close();
    await waitFor(() => events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "session_removed"), 3000, "session_removed");
    assert.deepEqual(
      bridge.getActiveSessions().map((s: any) => s.sessionId),
      ["legacy-only"],
    );
  });

  it("falls back to fallbackPiClients when pi-ws-server disconnects mid-session", async () => {
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: () => false,
    });
    servers.push(server);

    const clientToken = server.tokenStore.mint({ role: "client", label: "discord-fallback" });

    const fallbackSent: any[] = [];
    const fallbackPiClients = new Map<string, any>([
      [
        "s-fb",
        {
          ws: { send: (raw: string) => fallbackSent.push(JSON.parse(raw)) },
          session: { sessionId: "s-fb", cwd: "/tmp/fb", active: true },
        },
      ],
    ]);

    const bridge = createWsHubDiscordBridge({
      url: `http://127.0.0.1:${server.port}`,
      token: clientToken.token,
      fallbackPiClients,
      reconnect: false,
    });
    bridges.push(bridge);
    bridge.start();
    await waitFor(() => bridge.isConnected(), 3000, "bridge connect");

    await server.stop();
    await waitFor(() => !bridge.isConnected(), 3000, "bridge disconnect after server stop");

    // With pi-ws-server disconnected, commands and prompts fall back cleanly
    // to fallbackPiClients without throwing.
    assert.doesNotThrow(() => {
      assert.equal(bridge.sendCommand("s-fb", { command: "abort" }), true);
      assert.equal(bridge.sendPrompt("s-fb", { text: "fallback prompt" }), true);
    });
    assert.equal(fallbackSent.some((m) => m.type === "pidash-command" && m.sessionId === "s-fb" && m.command === "abort"), true);
    assert.equal(fallbackSent.some((m) => m.type === "prompt" && m.text === "fallback prompt"), true);
  });
});

describe("scripts/pidash-discord standalone helpers", () => {
  it("parses standalone CLI flags", () => {
    const parsed = parseStandaloneDiscordCliArgs([
      "node",
      "scripts/pidash-discord.ts",
      "--ws-url",
      "http://127.0.0.1:19192",
      "--ws-port=19222",
      "--ws-bind",
      "0.0.0.0",
      "--ws-lockfile=/tmp/test.lock",
    ]);
    assert.deepEqual(parsed, {
      wsUrl: "http://127.0.0.1:19192",
      wsPort: 19222,
      wsBind: "0.0.0.0",
      wsLockfile: "/tmp/test.lock",
    });
  });

  it("returns disabled handle cleanly when discord.env is absent", () => {
    const tmp = makeTmpDir("discord-standalone-");
    const prevHome = process.env.HOME;
    const prevToken = process.env.DISCORD_BOT_TOKEN;
    const prevGuild = process.env.DISCORD_GUILD_ID;
    const prevEnvFile = process.env.PIDASH_DISCORD_ENV_FILE;
    try {
      process.env.HOME = tmp;
      delete process.env.DISCORD_BOT_TOKEN;
      delete process.env.DISCORD_GUILD_ID;
      delete process.env.PIDASH_DISCORD_ENV_FILE;

      const handle = startStandaloneDiscordBot({ homeDir: tmp, wsHub: false });
      const status = handle.getStatus();
      assert.equal(status.enabled, false);
      assert.equal(status.mode, "disabled");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
      else process.env.DISCORD_BOT_TOKEN = prevToken;
      if (prevGuild === undefined) delete process.env.DISCORD_GUILD_ID;
      else process.env.DISCORD_GUILD_ID = prevGuild;
      if (prevEnvFile === undefined) delete process.env.PIDASH_DISCORD_ENV_FILE;
      else process.env.PIDASH_DISCORD_ENV_FILE = prevEnvFile;
    }
  });
});
