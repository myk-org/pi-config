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
  setupDiscordBot,
} from "../../../extensions/pidash/discord-bot.ts";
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

  it("honors explicit opts > env > lockfile > default precedence", () => {
    const tmp = makeTmpDir("ws-target-prec-");
    const lockPath = path.join(tmp, "pi-ws-server.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port: 19321, bind: "127.0.0.1" }), "utf8");

    // env.PI_WS_PORT / PI_WS_BIND override lockfile
    const envWins = resolvePiWsHubTarget({
      lockfilePath: lockPath,
      homeDir: tmp,
      env: { PI_WS_PORT: "19444", PI_WS_BIND: "0.0.0.0" },
    });
    assert.equal(envWins.port, 19444);
    assert.equal(envWins.bind, "0.0.0.0");

    // explicit opts.port / opts.bind override env and lockfile
    const optsWin = resolvePiWsHubTarget({
      lockfilePath: lockPath,
      homeDir: tmp,
      port: 19555,
      bind: "::1",
      env: { PI_WS_PORT: "19444", PI_WS_BIND: "0.0.0.0" },
    });
    assert.equal(optsWin.port, 19555);
    assert.equal(optsWin.bind, "::1");
    assert.equal(optsWin.httpBase, "http://[::1]:19555");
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
      pid: 4242,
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
    assert.equal(mapped.pid, 4242);
    assert.equal(mapped.backend, "podman");
    assert.equal(mapped.machine, "devbox");
    assert.deepEqual(mapped.capabilities, ["session", "task", "confirm"]);
    assert.equal(mapped.lastActivity, Date.parse("2026-04-18T10:05:00.000Z"));
    assert.equal(mapped.source, "pi-ws-server");
  });

  it("infers RPC domains aligned with integrated pi-ws-server handlers", () => {
    assert.equal(inferWsHubRpcDomain({ command: "tasks-list" }), "task");
    assert.equal(inferWsHubRpcDomain({ type: "tasks-create" }), "task");
    assert.equal(inferWsHubRpcDomain({ command: "task.list" }), "task");
    assert.equal(inferWsHubRpcDomain({ command: "task-op" }), "runtime");
    assert.equal(inferWsHubRpcDomain({ command: "coms.send" }), "coms");
    assert.equal(inferWsHubRpcDomain({ command: "coms-send" }), "runtime");
    assert.equal(inferWsHubRpcDomain({ type: "diff.status" }), "diff");
    assert.equal(inferWsHubRpcDomain({ command: "confirm.response" }), "confirm");
    assert.equal(inferWsHubRpcDomain({ command: "session.list" }), "session");
    assert.equal(inferWsHubRpcDomain({ type: "extension_ui_response" }), "runtime");
    assert.equal(inferWsHubRpcDomain({ command: "abort" }), "runtime");
    assert.equal(inferWsHubRpcDomain({}), "runtime");
  });
});

describe("createWsHubDiscordBridge live integration", () => {
  it("enforces bearer auth, hydrates peer, routes task/runtime RPCs + events, and falls back on peer_offline", async () => {
    const server = await startPiWsServer({
      port: 0,
      bind: "0.0.0.0",
      lockfilePath: null,
      // Treat `/ws/peer` as a local host Pi session while enforcing bearer auth on client/HTTP requests.
      isLocalClient: (req) => req.url === "/ws/peer",
    });
    servers.push(server);
    const runtimeStub = attachTestRuntimeDomain(server);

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
        capabilities: ["session", "runtime", "task", "confirm"],
      },
    });
    peerClients.push(peer);

    const receivedRpcCalls: Array<{ domain: string; method: string; params: any }> = [];
    const peerMessages: any[] = [];
    peer.handleRpc("task", "list", (params) => {
      receivedRpcCalls.push({ domain: "task", method: "list", params });
      return { tasks: [{ id: "1", status: "pending", subject: "Ship task 1" }] };
    });
    peer.handleRpc("runtime", "peer.message", (params) => {
      receivedRpcCalls.push({ domain: "runtime", method: "peer.message", params });
      if (params?.message) peerMessages.push(params.message);
      return { ok: true };
    });
    peer.handleRpc("runtime", "prompt", (params) => {
      receivedRpcCalls.push({ domain: "runtime", method: "prompt", params });
      peerMessages.push({ type: "prompt", ...params });
      return { ok: true };
    });
    peer.handleRpc("runtime", "abort", (params) => {
      receivedRpcCalls.push({ domain: "runtime", method: "abort", params });
      peerMessages.push({ type: "pidash-command", command: "abort", ...params });
      return { ok: true };
    });
    peer.handleRpc("runtime", "command", (params) => {
      receivedRpcCalls.push({ domain: "runtime", method: "command", params });
      peerMessages.push({ type: "pidash-command", ...params });
      return { ok: true };
    });
    peer.handleRpc("runtime", "uiResponse", (params) => {
      receivedRpcCalls.push({ domain: "runtime", method: "uiResponse", params });
      peerMessages.push({ type: "extension_ui_response", ...params });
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

    const events: Array<{ sessionId: string; event: any }> = [];
    const piEventHooks: Array<(sessionId: string, event: any) => void> = [
      (sessionId, event) => events.push({ sessionId, event }),
    ];

    // Minted client token also authenticates the /ws/client bridge connection (zero fallbackPiClients).
    const bridge = createWsHubDiscordBridge({
      url: httpBase,
      token: clientToken.token,
      piEventHooks,
      reconnect: false,
    });
    bridges.push(bridge);
    bridge.start();

    await waitFor(() => bridge.isConnected() && Boolean(bridge.getClient("peer-s1")?.session?.source === "pi-ws-server"), 3000, "bridge welcome + sessions");

    const clientView = bridge.getClient("peer-s1");
    assert.equal(clientView.session.source, "pi-ws-server");
    assert.equal(Boolean(clientView.ws), true);

    const merged = bridge.getMergedClients();
    assert.equal(merged.has("peer-s1"), true);
    assert.equal(bridge.getActiveSessions().length, 1);

    // Pre-existing peer hydrates on welcome with a session_connected hook.
    assert.equal(events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "session_connected"), true);

    // `tasks-list` routes via `task.list` through tasks-handler and emits correlated requestId event.
    assert.equal(bridge.sendCommand("peer-s1", { command: "tasks-list", requestId: "req-42" }), true);
    await waitFor(
      () => receivedRpcCalls.some((c) => c.domain === "task" && c.method === "list"),
      3000,
      "task.list rpc.request at peer",
    );
    await waitFor(
      () => events.some((e) => e.sessionId === "peer-s1" && e.event?.requestId === "req-42"),
      3000,
      "tasks-list rpc response event",
    );
    const taskEvent = events.find((e) => e.event?.requestId === "req-42")!;
    assert.equal(taskEvent.event.type, "tasks-list");
    assert.equal(taskEvent.event.tasks.length, 1);

    // Unknown session (not registered on pi-ws-server) returns false cleanly (zero fallback).
    assert.equal(bridge.sendCommand("unknown-session", { command: "abort" }), false);

    // Once the peer registers with runtime-handler (PiDash UI off), prompt/abort/command/uiResponse
    // all route 1:1 through runtime-handler -> peer.message.
    peer.send({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "peer-s1",
      payload: { type: "register", sessionId: "peer-s1", cwd: "/tmp/demo-proj", name: "alpha" },
      ts: new Date().toISOString(),
    });
    await waitFor(() => runtimeStub.registered.has("peer-s1"), 3000, "runtime-handler register");

    assert.equal(bridge.sendPrompt("peer-s1", { text: "hello via runtime", delivery: "steer" }), true);
    await waitFor(
      () => peerMessages.some((m) => m.type === "prompt" && m.text === "hello via runtime" && m.delivery === "steer"),
      3000,
      "runtime.prompt delivered to peer",
    );

    assert.equal(bridge.sendCommand("peer-s1", { command: "abort" }), true);
    await waitFor(
      () => peerMessages.some((m) => m.type === "pidash-command" && m.command === "abort"),
      3000,
      "runtime.abort delivered to peer",
    );

    assert.equal(bridge.sendCommand("peer-s1", { command: "set-model", modelId: "m-2" }), true);
    await waitFor(
      () => peerMessages.some((m) => m.type === "pidash-command" && m.command === "set-model" && m.modelId === "m-2"),
      3000,
      "runtime.command delivered to peer",
    );

    assert.equal(bridge.sendUiResponse("peer-s1", { type: "extension_ui_response", id: "q1", value: "yes" }), true);
    await waitFor(
      () => peerMessages.some((m) => m.type === "extension_ui_response" && m.id === "q1" && m.value === "yes"),
      3000,
      "runtime.uiResponse delivered to peer",
    );

    // Peer-emitted runtime frames unwrap cleanly to piEventHooks (even with PiDash UI off).
    peer.send({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "peer-s1",
      payload: { type: "extension_ui_request", id: "ui-rt-1", method: "confirm", title: "Deploy?" },
      ts: new Date().toISOString(),
    });
    await waitFor(
      () => events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "extension_ui_request" && e.event?.id === "ui-rt-1"),
      3000,
      "runtime.watcher_frame unwrapped",
    );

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
    peer.close();
    await waitFor(() => events.some((e) => e.sessionId === "peer-s1" && e.event?.type === "session_removed"), 3000, "session_removed");
    assert.deepEqual(bridge.getActiveSessions(), []);
  });

  it("fails closed (returns false without throwing) when pi-ws-server disconnects mid-session", async () => {
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: () => false,
    });
    servers.push(server);

    const clientToken = server.tokenStore.mint({ role: "client", label: "discord-fail-closed" });

    const bridge = createWsHubDiscordBridge({
      url: `http://127.0.0.1:${server.port}`,
      token: clientToken.token,
      reconnect: false,
    });
    bridges.push(bridge);
    bridge.start();
    await waitFor(() => bridge.isConnected(), 3000, "bridge connect");

    await server.stop();
    await waitFor(() => !bridge.isConnected(), 3000, "bridge disconnect after server stop");

    assert.doesNotThrow(() => {
      assert.equal(bridge.sendCommand("s-missing", { command: "abort" }), false);
      assert.equal(bridge.sendPrompt("s-missing", { text: "disconnected prompt" }), false);
      assert.equal(bridge.sendUiResponse("s-missing", { type: "extension_ui_response", id: "q1" }), false);
    });
  });

  it("never emits session_connected or top-level watcher frames for subagentChild peers (only subagent_connected)", async () => {
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: () => true,
    });
    servers.push(server);
    attachTestRuntimeDomain(server);

    const events: Array<{ sessionId: string; event: any }> = [];
    const bridge = createWsHubDiscordBridge({
      url: `http://127.0.0.1:${server.port}`,
      piEventHooks: [(sessionId, event) => events.push({ sessionId, event })],
      reconnect: false,
    });
    bridges.push(bridge);
    bridge.start();
    await waitFor(() => bridge.isConnected(), 3000, "bridge connect");

    const subagentPeer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      reconnect: false,
      hello: {
        sessionId: "2273981:/tmp/pi-config",
        project: "pi-config",
        cwd: "/tmp/pi-config",
        subagentChild: true,
        parentSessionId: "parent-1",
        subagentAgent: "ts-expert",
        subagentName: "fix-bug",
        capabilities: ["session", "runtime"],
      },
    });
    peerClients.push(subagentPeer);

    let welcomed = false;
    subagentPeer.onWelcome(() => { welcomed = true; });
    subagentPeer.connect();
    await waitFor(() => welcomed, 3000, "subagent peer welcome");

    subagentPeer.send({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "2273981:/tmp/pi-config",
      payload: {
        type: "register",
        sessionId: "2273981:/tmp/pi-config",
        cwd: "/tmp/pi-config",
        subagentChild: true,
        parentSessionId: "parent-1",
        subagentAgent: "ts-expert",
        subagentName: "fix-bug",
      },
      ts: new Date().toISOString(),
    });
    subagentPeer.send({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "2273981:/tmp/pi-config",
      payload: { type: "message_start", message: { role: "user", content: "subagent task" } },
      ts: new Date().toISOString(),
    });

    await waitFor(
      () => events.some((e) => e.sessionId === "2273981:/tmp/pi-config" && e.event?.type === "subagent_connected"),
      3000,
      "subagent_connected hook",
    );
    await sleep(50);

    assert.equal(events.some((e) => e.event?.type === "session_connected"), false);
    assert.equal(events.some((e) => e.event?.type === "message_start"), false);
    assert.equal(bridge.getActiveSessions().some((s) => s.sessionId === "2273981:/tmp/pi-config"), false);
    assert.equal(bridge.getClient("2273981:/tmp/pi-config")?.session?.subagentChild, true);
    assert.equal(bridge.getClient("2273981:/tmp/pi-config")?.session?.parentSessionId, "parent-1");
  });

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
    await waitFor(() => bridge.isConnected(), 3000, "bridge connect");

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
    await waitFor(() => welcomed, 3000, "peer welcome");
    await waitFor(() => Boolean(bridge.getClient("peer-long")), 3000, "bridge session joined");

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
      4000,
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
      4000,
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
      3000,
      "live turn delivered after replay",
    );
  });

  it("clears entry.replaying on cached entries upon disconnect so live turns resume after reconnect", async () => {
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: () => true,
    });
    servers.push(server);
    attachTestRuntimeDomain(server);

    const liveEvents: Array<{ sessionId: string; event: any }> = [];
    const warnings: Array<{ msg: string; payload: any }> = [];
    const bridge = createWsHubDiscordBridge({
      url: `http://127.0.0.1:${server.port}`,
      piEventHooks: [(sessionId, event) => liveEvents.push({ sessionId, event })],
      reconnect: false,
      log: {
        debug: () => {},
        info: () => {},
        warn: (msg: string, payload?: any) => warnings.push({ msg, payload }),
        error: () => {},
      },
    });
    bridges.push(bridge);
    bridge.start();
    await waitFor(() => bridge.isConnected(), 3000, "bridge connect");

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      reconnect: false,
      hello: {
        sessionId: "peer-replay-disc",
        project: "pi-config",
        cwd: "/tmp/pi-config",
        capabilities: ["session", "runtime"],
      },
    });
    peerClients.push(peer);
    let welcomed = false;
    peer.onWelcome(() => { welcomed = true; });
    peer.connect();
    await waitFor(() => welcomed, 3000, "peer welcome");
    await waitFor(() => Boolean(bridge.getClient("peer-replay-disc")), 3000, "bridge session joined");

    // Start replay and do NOT send replay_end before hub drops.
    peer.send({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "peer-replay-disc",
      payload: { type: "replay_start" },
      ts: new Date().toISOString(),
    });
    await waitFor(() => bridge.getClient("peer-replay-disc")?.replaying === true, 3000, "entry.replaying true");

    // Stop server to trigger onDisconnect while entry.replaying is true.
    await server.stop();
    await waitFor(() => !bridge.isConnected(), 3000, "bridge disconnect");
    await waitFor(() => bridge.getClient("peer-replay-disc")?.replaying === false, 3000, "entry.replaying cleared");

    // Outage warning includes /pi-ws start guidance.
    assert.ok(
      warnings.some((w) => String(w.payload?.hint ?? "").includes("/pi-ws start")),
      `expected warn with /pi-ws start guidance, got: ${JSON.stringify(warnings)}`,
    );

    // refreshSessions while hub is down also warns with /pi-ws start.
    const warnCountBefore = warnings.length;
    await bridge.refreshSessions();
    assert.ok(
      warnings.slice(warnCountBefore).some((w) => String(w.payload?.hint ?? "").includes("/pi-ws start")),
      "expected refreshSessions outage warn with /pi-ws start",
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

describe("setupDiscordBot wsHub isolation and thread scoping", () => {
  it("never falls back to piClients or getActiveSessions when wsHub init fails", () => {
    const tmp = makeTmpDir("discord-no-fallback-");
    const piClients = new Map<string, any>([
      ["legacy-s1", { session: { sessionId: "legacy-s1", active: true, cwd: "/work" }, ws: { send: () => { throw new Error("must not send to legacy piClients"); } }, replaying: false }],
    ]);
    let legacyGetActiveCalled = false;

    withMockedDiscordJs({}, () => {
      const handle = setupDiscordBot({
        piClients,
        getActiveSessions: () => {
          legacyGetActiveCalled = true;
          return [{ sessionId: "legacy-s1", active: true, cwd: "/work" }];
        },
        homeDir: tmp,
        env: {
          HOME: tmp,
          DISCORD_BOT_TOKEN: "tok",
          DISCORD_GUILD_ID: "g-1",
          DISCORD_ALLOWED_USERS: "u-1",
          // Invalid protocol forces wsBridge init failure
          PI_WS_URL: "ftp://invalid-hub:19192",
        },
        wsHub: { url: "ftp://invalid-hub:19192", reconnect: false },
      });
      try {
        const status = handle.getStatus();
        assert.equal(status.enabled, true);
        assert.equal(legacyGetActiveCalled, false);
        assert.deepEqual(status.mappedSessions, []);
      } finally {
        handle.stop?.();
      }
    });
  });

  it("never wires opts.piEventHooks simultaneously with wsHub", () => {
    const tmp = makeTmpDir("discord-no-double-hooks-");
    const externalHooks: Array<(sessionId: string, event: any) => void> = [];
    const bridgeHooks: Array<(sessionId: string, event: any) => void> = [];
    const fakeBridge: WsHubDiscordBridge = {
      getClient: () => undefined,
      getMergedClients: () => new Map(),
      getActiveSessions: () => [],
      sendCommand: () => false,
      sendPrompt: () => false,
      sendUiResponse: () => false,
      start: () => {},
      stop: () => {},
      isConnected: () => false,
      refreshSessions: async () => [],
      getTarget: () => resolvePiWsHubTarget({ homeDir: tmp, env: {} }),
      wsClient: {} as WsHubClient,
      piEventHooks: bridgeHooks,
    };

    withMockedDiscordJs({}, () => {
      const handle = setupDiscordBot({
        piEventHooks: externalHooks,
        wsHub: fakeBridge,
        homeDir: tmp,
        env: {
          HOME: tmp,
          DISCORD_BOT_TOKEN: "tok",
          DISCORD_GUILD_ID: "g-1",
          DISCORD_ALLOWED_USERS: "u-1",
        },
      });
      try {
        assert.equal(externalHooks.length, 0, "opts.piEventHooks must not receive listeners when wsHub is active");
        assert.ok(bridgeHooks.length > 0, "wsHub.piEventHooks must receive the Discord bot listeners");
      } finally {
        handle.stop?.();
      }
    });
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
    const handle = startStandaloneDiscordBot({
      homeDir: tmp,
      env: { HOME: tmp },
      wsHub: false,
    });
    const status = handle.getStatus();
    assert.equal(status.enabled, false);
    assert.equal(status.mode, "disabled");
  });

  it("forwards env and homeDir into Discord config resolution without mutating process.env", () => {
    const tmp = makeTmpDir("discord-standalone-env-");
    const prevGuild = process.env.DISCORD_GUILD_ID;
    const prevToken = process.env.DISCORD_BOT_TOKEN;
    const envDir = path.join(tmp, ".pi");
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(
      path.join(envDir, "discord.env"),
      "DISCORD_BOT_TOKEN=file-tok\nDISCORD_GUILD_ID=guild-from-homedir\nDISCORD_ALLOWED_USERS=u1\n", // pragma: allowlist secret — synthetic test fixture
      "utf8",
    );

    withMockedDiscordJs({}, () => {
      const handle = startStandaloneDiscordBot({
        homeDir: tmp,
        env: { HOME: tmp },
        wsHub: false,
      });
      try {
        const status = handle.getStatus();
        assert.equal(status.enabled, true);
        assert.equal(status.guildId, "guild-from-homedir");
        assert.equal(process.env.DISCORD_GUILD_ID, prevGuild);
        assert.equal(process.env.DISCORD_BOT_TOKEN, prevToken);
      } finally {
        handle.stop?.();
      }
    });
  });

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
      () => startStandaloneDiscordBot({ homeDir: tmp, env: { HOME: tmp }, wsHub: false }),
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
      () => startStandaloneDiscordBot({ homeDir: tmp, env: { HOME: tmp }, wsHub: false }),
      /Refusing to start standalone Discord bot/,
    );

    // 3. Explicit allowDuplicate bypasses the guard for tests
    withMockedDiscordJs({}, () => {
      const handle = startStandaloneDiscordBot({
        homeDir: tmp,
        env: { HOME: tmp },
        allowDuplicate: true,
        wsHub: false,
      });
      try {
        assert.equal(handle.getStatus().enabled, true);
      } finally {
        handle.stop?.();
      }
    });
  });
});
