/**
 * Real-contract integration tests for `scripts/pi-ws-server.ts`.
 *
 * Zero mocks: every test drives the real `startPiWsServer({ port: 0 })` HTTP server
 * with real HTTP requests and real WebSocket connections. Remote-caller behavior is
 * exercised through the injectable `isLocalClient` hook (the socket is always
 * 127.0.0.1 in-process).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { collectDaemons } from "../../../scripts/pidash-api.ts";
import {
  isAllowedHostHeader,
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";
import {
  createWsHubClient,
  WsHubRpcError,
  type WsHubClient,
} from "../../../extensions/shared/ws-hub-client.ts";
import {
  publishWsHubClient,
  resetSessionBridge,
  waitForPublishedWsHubClient,
} from "../../../extensions/shared/session-bridge.ts";
import {
  MAX_WS_HUB_FRAME_BYTES,
  WS_HUB_PROTOCOL_VERSION,
  type WsHubWelcomeMessage,
} from "../../../extensions/shared/ws-hub-protocol.ts";

const CONNECT_TIMEOUT_MS = 5_000;

const servers: PiWsServerHandle[] = [];
const sockets: WebSocket[] = [];
const hubClients: WsHubClient[] = [];
const tmpDirs: string[] = [];

async function startServer(opts: StartPiWsServerOptions = {}): Promise<PiWsServerHandle> {
  const handle = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: null,
    ...opts,
  });
  servers.push(handle);
  return handle;
}

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function httpJson(
  port: number,
  method: string,
  pathname: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (payload !== null) headers["Content-Type"] = "application/json";
    const req = http.request(
      { hostname: "127.0.0.1", port, path: pathname, method, headers, agent: false },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (raw += chunk));
        res.on("end", () => {
          let body: any = null;
          try {
            body = JSON.parse(raw);
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

interface RawWs {
  readonly ws: WebSocket;
  send(obj: unknown): void;
  next(timeoutMs?: number): Promise<any>;
}

function connectWs(url: string, headers?: Record<string, string>): Promise<RawWs> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    sockets.push(ws);
    const queue: any[] = [];
    const waiters: ((msg: any) => void)[] = [];
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data));
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    });
    const openTimer = setTimeout(() => reject(new Error(`connect timeout: ${url}`)), CONNECT_TIMEOUT_MS);
    if (typeof openTimer.unref === "function") openTimer.unref();
    ws.on("open", () => {
      clearTimeout(openTimer);
      resolve({
        ws,
        send: (obj) => ws.send(JSON.stringify(obj)),
        next: (timeoutMs = CONNECT_TIMEOUT_MS) =>
          new Promise((resolveNext, rejectNext) => {
            const queued = queue.shift();
            if (queued) {
              resolveNext(queued);
              return;
            }
            const waiter = (msg: any) => {
              clearTimeout(timer);
              resolveNext(msg);
            };
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(waiter);
              if (idx !== -1) waiters.splice(idx, 1);
              rejectNext(new Error("ws message timeout"));
            }, timeoutMs);
            if (typeof timer.unref === "function") timer.unref();
            waiters.push(waiter);
          }),
      });
    });
    ws.on("error", (err) => {
      clearTimeout(openTimer);
      reject(err);
    });
  });
}

/** Connect a raw WebSocket upgrade and resolve with the HTTP status the server answered. */
function upgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    sockets.push(ws);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`upgrade timeout: ${url}`));
    }, CONNECT_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {}
      resolve(status);
    };
    ws.on("unexpected-response", (_req, res) => finish(res.statusCode ?? 0));
    ws.on("open", () => finish(101));
    ws.on("error", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`upgrade failed: ${url}`));
      }
    });
  });
}

function nextWelcome(client: WsHubClient, timeoutMs = 15_000): Promise<WsHubWelcomeMessage> {
  return new Promise((resolve, reject) => {
    const off = client.onWelcome((welcome) => {
      clearTimeout(timer);
      off();
      resolve(welcome);
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error("welcome timeout"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
}

afterEach(async () => {
  for (const client of hubClients.splice(0)) {
    try {
      client.close();
    } catch {}
  }
  for (const socket of sockets.splice(0)) {
    try {
      socket.terminate();
    } catch {}
  }
  for (const server of servers.splice(0)) {
    try {
      await server.stop();
    } catch {}
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  resetSessionBridge({ all: true });
});

describe("pi-ws-server", () => {
  it("rejects tampered, revoked, expired bearer tokens with 401", async () => {
    const server = await startServer();

    const minted = await httpJson(server.port, "POST", "/api/tokens", {
      body: { role: "client", label: "integration" },
    });
    assert.equal(minted.status, 201);
    assert.match(String(minted.body.token), /^piws_/);
    const auth = { Authorization: `Bearer ${minted.body.token}` };
    assert.equal((await httpJson(server.port, "GET", "/api/sessions", { headers: auth })).status, 200);

    const lastChar = String(minted.body.token).slice(-1);
    const tampered = `${String(minted.body.token).slice(0, -1)}${lastChar === "a" ? "b" : "a"}`;
    assert.equal(
      (
        await httpJson(server.port, "GET", "/api/sessions", {
          headers: { Authorization: `Bearer ${tampered}` },
        })
      ).status,
      401,
    );

    const revoked = await httpJson(server.port, "DELETE", `/api/tokens/${minted.body.tokenId}`);
    assert.equal(revoked.status, 200);
    assert.equal((await httpJson(server.port, "GET", "/api/sessions", { headers: auth })).status, 401);

    const shortLived = await httpJson(server.port, "POST", "/api/tokens", {
      body: { role: "client", ttlMs: 25 },
    });
    assert.equal(shortLived.status, 201);
    await sleep(40);
    assert.equal(
      (
        await httpJson(server.port, "GET", "/api/sessions", {
          headers: { Authorization: `Bearer ${shortLived.body.token}` },
        })
      ).status,
      401,
    );
  });

  it("enforces peer versus client token roles on WebSocket upgrade", async () => {
    const server = await startServer();
    const tokens = await Promise.all(
      (["peer", "client"] as const).map((role) =>
        httpJson(server.port, "POST", "/api/tokens", { body: { role } }).then((res) => {
          assert.equal(res.status, 201);
          return String(res.body.token);
        }),
      ),
    );
    const [peerToken, clientToken] = tokens;
    const base = `ws://127.0.0.1:${server.port}`;
    const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

    assert.equal(await upgradeStatus(`${base}/ws/peer`, bearer(peerToken)), 101);
    assert.equal(await upgradeStatus(`${base}/ws/peer`, bearer(clientToken)), 401);
    assert.equal(await upgradeStatus(`${base}/ws/client`, bearer(clientToken)), 101);
    assert.equal(await upgradeStatus(`${base}/ws/client`, bearer(peerToken)), 401);
  });

  it("rejects DNS-rebinding Host headers with 403", async () => {
    const server = await startServer();
    const evil = { Host: `rebind.evil.com:${server.port}` };
    assert.equal((await httpJson(server.port, "GET", "/api/health", { headers: evil })).status, 403);
    assert.equal((await httpJson(server.port, "GET", "/api/sessions", { headers: evil })).status, 403);
    assert.equal(await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/peer`, evil), 403);

    const containerHost = { Host: `host.containers.internal:${server.port}` };
    assert.equal((await httpJson(server.port, "GET", "/api/health", { headers: containerHost })).status, 200);
    assert.equal((await httpJson(server.port, "GET", "/api/sessions", { headers: containerHost })).status, 403);
  });

  it("answers a health check by DNS name, only when it listens on the network", () => {
    assert.equal(isAllowedHostHeader("hub.example.com:1", "0.0.0.0", "/api/health"), true);
    assert.equal(isAllowedHostHeader("hub.example.com:1", "127.0.0.1", "/api/health"), false);
    assert.equal(isAllowedHostHeader("hub.example.com:1", "0.0.0.0", "/api/sessions"), false);
  });

  it("lets a Podman peer save its session over HTTP only with a bearer token", () => {
    const path = "/api/coms/supervision/session";
    for (const bind of ["127.0.0.1", "0.0.0.0"]) {
      assert.equal(isAllowedHostHeader("host.containers.internal:1", bind, path, true), true);
      assert.equal(isAllowedHostHeader("host.containers.internal:1", bind, path, false), false);
      assert.equal(isAllowedHostHeader("host.containers.internal:1", bind, "/api/coms/supervision", true), false);
    }
  });

  it("advertises the hub statuspage port on /api/health", async () => {
    const server = await startServer();
    const res = await httpJson(server.port, "GET", "/api/health");
    assert.equal(res.status, 200);
    assert.ok(Number.isInteger(res.body.statuspagePort));
    assert.ok(res.body.statuspagePort > 0 && res.body.statuspagePort <= 65535);
  });

  it("broadcasts the peer session lifecycle to /ws/client", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    const client = await connectWs(`${base}/ws/client`);
    const clientWelcome = await client.next();
    assert.equal(clientWelcome.type, "welcome");
    assert.equal(clientWelcome.role, "client");

    const peer = await connectWs(`${base}/ws/peer`);
    peer.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-life-1",
      project: "pi-config",
      cwd: "/var/lib/pi-projects/secret-project",
      machine: "testbox",
      pid: 4242,
    });
    const peerWelcome = await peer.next();
    assert.equal(peerWelcome.type, "welcome");
    assert.equal(peerWelcome.role, "peer");
    assert.equal(peerWelcome.sessionId, "sess-life-1");

    const joined = await client.next();
    assert.equal(joined.type, "event");
    assert.equal(joined.event, "session.joined");
    assert.equal(joined.payload.session.cwd, "/var/lib/pi-projects/secret-project");

    const sessions = await httpJson(server.port, "GET", "/api/sessions");
    assert.equal(sessions.body.sessions.length, 1);
    assert.equal(sessions.body.sessions[0].sessionId, "sess-life-1");
    assert.equal(sessions.body.sessions[0].pid, 4242);
    const peers = await httpJson(server.port, "GET", "/api/peers");
    assert.equal(peers.body.peers[0].sessionId, "sess-life-1");

    peer.send({ type: "session.update", sessionId: "sess-life-1", patch: { status: "working" } });
    const updated = await client.next();
    assert.equal(updated.event, "session.updated");
    assert.equal(updated.payload.session.status, "working");
    const working = await httpJson(server.port, "GET", "/api/sessions");
    assert.equal(working.body.sessions[0].status, "working");

    peer.ws.close(1000, "done");
    const left = await client.next();
    assert.equal(left.event, "session.left");
    assert.equal(left.sessionId, "sess-life-1");
    const after = await httpJson(server.port, "GET", "/api/sessions");
    assert.equal(after.body.sessions.length, 0);
  });

  it("returns the peer's correlated rpc.response for a targeted rpc.request", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    const peer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "sess-rpc-1", project: "pi-config", cwd: "/tmp/rpc-peer" },
    });
    hubClients.push(peer);
    peer.handleRpc("task", "get", (params, req) => ({
      echoed: params,
      targetSessionId: req.targetSessionId,
    }));
    peer.connect();
    const peerWelcome = await nextWelcome(peer);
    assert.equal(peerWelcome.role, "peer");

    const client = createWsHubClient({ url: `${base}/ws/client` });
    hubClients.push(client);
    client.connect();
    await nextWelcome(client);

    const [first, second] = await Promise.all([
      client.rpc("task", "get", { taskId: "1", n: 1 }, { targetSessionId: "sess-rpc-1" }),
      client.rpc("task", "get", { taskId: "2", n: 2 }, { targetSessionId: "sess-rpc-1" }),
    ]);
    assert.deepEqual(first, { echoed: { taskId: "1", n: 1 }, targetSessionId: "sess-rpc-1" });
    assert.deepEqual(second, { echoed: { taskId: "2", n: 2 }, targetSessionId: "sess-rpc-1" });
  });

  it("returns a peer_offline rpc error for an offline targetSessionId", async () => {
    const server = await startServer();
    const client = createWsHubClient({ url: `ws://127.0.0.1:${server.port}/ws/client` });
    hubClients.push(client);
    client.connect();
    await nextWelcome(client);

    await assert.rejects(
      client.rpc("task", "get", { taskId: "1" }, { targetSessionId: "ghost-session" }),
      (err: unknown) => err instanceof WsHubRpcError && err.code === "peer_offline",
    );
  });

  it("dispatches domain RPC to a pluggable WsHubDomainHandler", async () => {
    const server = await startServer();
    server.hub.registerHandler({
      domain: "task",
      onRpc: async (ctx, req) => ({
        method: req.method,
        params: req.params,
        callerRole: ctx.callerRole,
        remoteCaller: ctx.remoteCaller,
      }),
    });

    const client = createWsHubClient({ url: `ws://127.0.0.1:${server.port}/ws/client` });
    hubClients.push(client);
    client.connect();
    const welcome = await nextWelcome(client);
    assert.ok(welcome.capabilities.includes("task"));

    const result = await client.rpc("task", "status", { kind: "jobs" });
    assert.deepEqual(result, {
      method: "status",
      params: { kind: "jobs" },
      callerRole: "client",
      remoteCaller: false,
    });
  });

  it("replays hello after reconnecting to a restarted server", async () => {
    const first = await startServer();
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${first.port}/ws/peer`,
      hello: { sessionId: "sess-reconnect-1", project: "pi-config", cwd: "/tmp/reconnect-peer" },
    });
    hubClients.push(peer);
    peer.connect();
    const firstWelcome = await nextWelcome(peer);
    assert.equal(firstWelcome.sessionId, "sess-reconnect-1");

    const port = first.port;
    await first.stop();
    const second = await startServer({ port });

    const secondWelcome = await nextWelcome(peer);
    assert.equal(secondWelcome.role, "peer");
    assert.equal(secondWelcome.sessionId, "sess-reconnect-1");
    assert.notEqual(secondWelcome.serverId, firstWelcome.serverId);

    const sessions = await httpJson(port, "GET", "/api/sessions");
    assert.deepEqual(
      sessions.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ["sess-reconnect-1"],
    );
  });

  it("rejects non-loopback POST /api/tokens with 403", async () => {
    const server = await startServer({ isLocalClient: () => false });
    const res = await httpJson(server.port, "POST", "/api/tokens", { body: { role: "client" } });
    assert.equal(res.status, 403);
    assert.match(String(res.body.error), /loopback/);
  });

  it("redacts host-sensitive fields for remote callers", async () => {
    const tmp = makeTmpDir("pi-ws-remote-");
    const server = await startServer({
      isLocalClient: () => false,
      lockfilePath: path.join(tmp, ".pi", "pi-ws-server.lock"),
    });
    const peerToken = server.tokenStore.mint({ role: "peer" });
    const clientToken = server.tokenStore.mint({ role: "client" });
    const base = `ws://127.0.0.1:${server.port}`;
    const bearer = (minted: { token: string }) => ({ Authorization: `Bearer ${minted.token}` });

    const client = await connectWs(`${base}/ws/client`, bearer(clientToken));
    await client.next();

    const peer = await connectWs(`${base}/ws/peer`, bearer(peerToken));
    peer.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-remote-1",
      project: "pi-config",
      cwd: "/var/lib/secrets/project-x",
      machine: "testbox",
      pid: 6502,
    });
    await peer.next();

    const joined = await client.next();
    assert.equal(joined.event, "session.joined");
    assert.equal(joined.payload.session.cwd, "project-x");
    assert.equal("pid" in joined.payload.session, false);

    const sessions = await httpJson(server.port, "GET", "/api/sessions", {
      headers: bearer(clientToken),
    });
    const record = sessions.body.sessions.find(
      (s: { sessionId: string }) => s.sessionId === "sess-remote-1",
    );
    assert.ok(record);
    assert.equal(record.cwd, "project-x");
    assert.equal("pid" in record, false);

    const deps = {
      getPort: () => 19190,
      getBind: () => "127.0.0.1",
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [] as never[],
      env: {},
      homeDir: tmp,
    };
    const remote = await collectDaemons(deps, tmp, { remoteCaller: true });
    assert.equal(remote.piWs.running, true);
    assert.equal(remote.piWs.port, server.port);
    assert.equal(remote.piWs.pid, null);
    assert.equal(remote.piWs.sessions, 1);

    const local = await collectDaemons(deps, tmp);
    assert.equal(local.piWs.pid, process.pid);
  });

  it("writes a 0o600 lockfile on startup, removed on stop", async () => {
    const tmp = makeTmpDir("pi-ws-lock-");
    const lockfilePath = path.join(tmp, "pi-ws-server.lock");
    const server = await startServer({ lockfilePath });

    const info = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
    assert.equal(info.pid, process.pid);
    assert.equal(info.port, server.port);
    assert.equal(info.protocolVersion, WS_HUB_PROTOCOL_VERSION);
    assert.equal(fs.statSync(lockfilePath).mode & 0o777, 0o600);

    await server.stop();
    assert.equal(fs.existsSync(lockfilePath), false);
  });

  it("GET /api/status returns combined domain snapshots from all registered handlers", async () => {
    const server = await startServer({
      handlers: [
        {
          domain: "task",
          getStatusSnapshot: ({ remoteCaller }) => ({
            remoteCaller,
            items: 2,
          }),
        },
      ],
    });
    const peer = await connectWs(`ws://127.0.0.1:${server.port}/ws/peer`);
    peer.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-status-1",
      project: "home__dev__repo",
      cwd: "/home/dev/repo",
      machine: "devbox",
      pid: 4242,
      subagentChild: true,
      parentSessionId: "sess-parent-1",
      subagentAgent: "developer",
      subagentName: "worker-1",
      capabilities: ["session", "task"],
    });
    await peer.next();

    const res = await httpJson(server.port, "GET", "/api/status");
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "ok");
    assert.equal(res.body.service, "pi-ws-server");
    assert.equal(res.body.protocolVersion, WS_HUB_PROTOCOL_VERSION);
    assert.equal(res.body.port, server.port);
    assert.equal(res.body.bind, "127.0.0.1");
    assert.equal(res.body.pid, process.pid);
    assert.ok(Number.isInteger(res.body.statuspagePort));
    assert.ok(res.body.statuspagePort > 0 && res.body.statuspagePort <= 65535);
    assert.equal(res.body.sessions, 1);
    assert.equal(res.body.peers, 1);
    assert.equal(res.body.domains.session.count, 1);
    assert.equal(res.body.domains.session.sessions[0].cwd, "/home/dev/repo");
    assert.equal(res.body.domains.session.sessions[0].subagentChild, true);
    assert.equal(res.body.domains.session.sessions[0].parentSessionId, "sess-parent-1");
    assert.equal(res.body.domains.session.sessions[0].subagentAgent, "developer");
    assert.equal(res.body.domains.session.sessions[0].subagentName, "worker-1");
    assert.deepEqual(res.body.domains.task, { remoteCaller: false, items: 2 });
  });

  it("honors non-loopback pi_ws_bind (0.0.0.0) without redaction for LAN callers", async () => {
    const server = await startServer({
      bind: "0.0.0.0",
      isLocalClient: () => false,
    });
    const peerToken = server.tokenStore.mint({ role: "peer" });
    const clientToken = server.tokenStore.mint({ role: "client" });
    const auth = (t: { token: string }) => ({ Authorization: `Bearer ${t.token}` });

    const peer = await connectWs(`ws://127.0.0.1:${server.port}/ws/peer`, auth(peerToken));
    peer.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-lan-1",
      project: "home__dev__repo",
      cwd: "/home/dev/repo",
      machine: "lanbox",
      pid: 7777,
    });
    await peer.next();

    const status = await httpJson(server.port, "GET", "/api/status", { headers: auth(clientToken) });
    assert.equal(status.status, 200);
    assert.equal(status.body.bind, "0.0.0.0");
    const rec = status.body.domains.session.sessions.find((s: { sessionId: string }) => s.sessionId === "sess-lan-1");
    assert.equal(rec.cwd, "/home/dev/repo");
    assert.equal(rec.pid, 7777);
  });

  it("returns structured frame_too_large rpc.response when a frame exceeds MAX_WS_HUB_FRAME_BYTES", () => {
    const sent: string[] = [];
    let onMsg: ((raw: unknown) => void) | undefined;
    const fakeWs = {
      readyState: 1,
      send: (d: string) => sent.push(d),
      close: () => {},
      on: (ev: string, fn: (...args: any[]) => void) => {
        if (ev === "message") onMsg = fn;
      },
    };
    const serverPromise = startServer();
    return serverPromise.then((server) => {
      server.hub.attachClientSocket(fakeWs, { remoteCaller: false });
      sent.length = 0; // discard welcome
      const huge = `{"type":"rpc.request","msgId":"oversized-1","domain":"session","method":"list","params":{"blob":"${"x".repeat(MAX_WS_HUB_FRAME_BYTES + 64)}"}}`;
      onMsg?.(huge);
      assert.equal(sent.length, 1);
      const resp = JSON.parse(sent[0]);
      assert.equal(resp.type, "rpc.response");
      assert.equal(resp.msgId, "oversized-1");
      assert.equal(resp.ok, false);
      assert.equal(resp.error.code, "frame_too_large");
    });
  });

  it("persists minted SHA-256 token digests to default pi-ws-tokens.json across restart and prunes on DELETE", async () => {
    const tmp = makeTmpDir("pi-ws-token-persist-");
    const lockfilePath = path.join(tmp, ".pi", "pi-ws-server.lock");
    const expectedTokensPath = path.join(tmp, ".pi", "pi-ws-tokens.json");

    const first = await startServer({ lockfilePath });
    assert.equal(first.tokenStorePath, expectedTokensPath);
    const port = first.port;

    const mintedRes = await httpJson(port, "POST", "/api/tokens", {
      body: { role: "peer", label: "podman-w1", sessionId: "sess-podman-1" },
    });
    assert.equal(mintedRes.status, 201);
    const { token, tokenId } = mintedRes.body;
    assert.ok(typeof token === "string" && token.startsWith("piws_"));

    const diskRaw = fs.readFileSync(expectedTokensPath, "utf8");
    assert.equal(diskRaw.includes(token), false, "raw bearer token must never be persisted");
    assert.equal(fs.statSync(expectedTokensPath).mode & 0o777, 0o600);

    await first.stop();
    const second = await startServer({ port, lockfilePath, isLocalClient: () => false });

    const authed = await httpJson(second.port, "GET", "/api/sessions", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(authed.status, 200);

    // Revoke over loopback and confirm persisted file is pruned.
    await second.stop();
    const third = await startServer({ port, lockfilePath });
    const delRes = await httpJson(third.port, "DELETE", `/api/tokens/${encodeURIComponent(tokenId)}`);
    assert.equal(delRes.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(expectedTokensPath, "utf8")).tokens, []);
  });

  it("reconnects Podman peer /ws/peer after restart using persisted token (#1921)", async () => {
    const tmp = makeTmpDir("pi-ws-podman-restart-alive-");
    const tokenStorePath = path.join(tmp, "pi-ws-tokens.json");

    const first = await startServer({ bind: "0.0.0.0", lockfilePath: null, tokenStorePath });
    const port = first.port;
    const aliveRes = await httpJson(port, "POST", "/api/tokens", {
      body: { role: "peer", label: "podman:ws-1@proj", machine: "pi-peer-proj-ws-1-12345678" },
    });
    assert.equal(aliveRes.status, 201);

    await first.stop();
    const second = await startServer({ port, bind: "0.0.0.0", lockfilePath: null, tokenStorePath, isLocalClient: () => false });
    const status = await upgradeStatus(`ws://127.0.0.1:${second.port}/ws/peer`, {
      Host: `host.containers.internal:${second.port}`,
      Authorization: `Bearer ${aliveRes.body.token}`,
    });
    assert.equal(status, 101);
  });

  it("rejects revoked peer token on /ws/peer after restart (#1921)", async () => {
    const tmp = makeTmpDir("pi-ws-podman-restart-revoked-");
    const tokenStorePath = path.join(tmp, "pi-ws-tokens.json");

    const first = await startServer({ bind: "0.0.0.0", lockfilePath: null, tokenStorePath });
    const port = first.port;
    const revokedRes = await httpJson(port, "POST", "/api/tokens", {
      body: { role: "peer", label: "podman:ws-2@proj", machine: "pi-peer-proj-ws-2-12345678" },
    });
    assert.equal(revokedRes.status, 201);
    const delRes = await httpJson(port, "DELETE", `/api/tokens/${encodeURIComponent(revokedRes.body.tokenId)}`);
    assert.equal(delRes.status, 200);

    await first.stop();
    const second = await startServer({ port, bind: "0.0.0.0", lockfilePath: null, tokenStorePath, isLocalClient: () => false });
    const status = await upgradeStatus(`ws://127.0.0.1:${second.port}/ws/peer`, {
      Host: `host.containers.internal:${second.port}`,
      Authorization: `Bearer ${revokedRes.body.token}`,
    });
    assert.equal(status, 401);
  });

  it("rejects expired peer token on /ws/peer after restart (#1921)", async () => {
    const tmp = makeTmpDir("pi-ws-podman-restart-expired-");
    const tokenStorePath = path.join(tmp, "pi-ws-tokens.json");

    const first = await startServer({ bind: "0.0.0.0", lockfilePath: null, tokenStorePath });
    const port = first.port;
    const expiringRes = await httpJson(port, "POST", "/api/tokens", {
      body: { role: "peer", label: "podman:ws-3@proj", ttlMs: 30 },
    });
    assert.equal(expiringRes.status, 201);

    await new Promise((r) => setTimeout(r, 60));
    await first.stop();
    const second = await startServer({ port, bind: "0.0.0.0", lockfilePath: null, tokenStorePath, isLocalClient: () => false });
    const status = await upgradeStatus(`ws://127.0.0.1:${second.port}/ws/peer`, {
      Host: `host.containers.internal:${second.port}`,
      Authorization: `Bearer ${expiringRes.body.token}`,
    });
    assert.equal(status, 401);
    assert.deepEqual(JSON.parse(fs.readFileSync(tokenStorePath, "utf8")).tokens, []);
  });

  it("rejects third-party browser Origin headers on WebSocket upgrade with 403", async () => {
    const server = await startServer();
    const status = await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/client`, {
      Origin: "https://evil.example.com",
    });
    assert.equal(status, 403);
  });

  it("allows loopback browser Origin headers on WebSocket upgrade", async () => {
    const server = await startServer();
    const status = await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/client`, {
      Origin: `http://localhost:${server.port}`,
    });
    assert.equal(status, 101);
  });

  it("allows same-origin LAN Origin headers on non-loopback WebSocket upgrade", async () => {
    const server = await startServer({ bind: "0.0.0.0" });
    const status = await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/client`, {
      Host: `192.168.1.50:${server.port}`,
      Origin: `http://192.168.1.50:${server.port}`,
    });
    assert.equal(status, 101);
  });

  it("returns 400 on malformed percent-encoding in DELETE /api/tokens/:id", async () => {
    const server = await startServer();
    const res = await httpJson(server.port, "DELETE", "/api/tokens/%E0%A4%A");
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "Invalid token ID encoding");
  });

  it("rejects POST /api/tokens when ttlMs exceeds 1 year with 400", async () => {
    const server = await startServer();
    const res = await httpJson(server.port, "POST", "/api/tokens", {
      body: { role: "client", ttlMs: 1e20 },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "Invalid ttlMs");
  });

  it("redacts payload.patch sensitive fields on session.updated for remote callers", async () => {
    const server = await startServer({ isLocalClient: () => false });
    const peerToken = server.tokenStore.mint({ role: "peer" });
    const clientToken = server.tokenStore.mint({ role: "client" });
    const base = `ws://127.0.0.1:${server.port}`;

    const client = await connectWs(`${base}/ws/client`, { Authorization: `Bearer ${clientToken.token}` });
    await client.next();

    const peer = await connectWs(`${base}/ws/peer`, { Authorization: `Bearer ${peerToken.token}` });
    peer.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-patch-redact",
      project: "pi-config",
      cwd: "/secret/root/project-a",
      machine: "secret-host",
      pid: 9001,
    });
    await peer.next();
    await client.next(); // session.joined

    peer.send({
      type: "session.update",
      sessionId: "sess-patch-redact",
      patch: { cwd: "/secret/root/project-b" },
    });
    const updated = await client.next();
    assert.equal(updated.event, "session.updated");
    assert.equal(updated.payload.patch.cwd, "project-b");
    assert.equal("pid" in updated.payload.patch, false);
    assert.equal("machine" in updated.payload.patch, false);

    // Direct hub broadcast with patch containing pid/machine also redacts them for remote callers.
    server.hub.broadcastEvent({
      domain: "session",
      event: "session.updated",
      sessionId: "sess-patch-redact",
      payload: { patch: { cwd: "/private/path/repo", pid: 1234, machine: "host-x" } },
    });
    const direct = await client.next();
    assert.equal(direct.payload.patch.cwd, "repo");
    assert.equal("pid" in direct.payload.patch, false);
    assert.equal("machine" in direct.payload.patch, false);
  });

  it("rejects rpc.request sent on a peer socket before hello handshake", async () => {
    const server = await startServer();
    const peer = await connectWs(`ws://127.0.0.1:${server.port}/ws/peer`);
    peer.send({
      type: "rpc.request",
      msgId: "pre-hello-1",
      domain: "session",
      method: "list",
    });
    const resp = await peer.next();
    assert.equal(resp.type, "rpc.response");
    assert.equal(resp.msgId, "pre-hello-1");
    assert.equal(resp.ok, false);
    assert.equal(resp.error.code, "hello_required");
  });

  it("ignores event frames sent on a peer socket before hello handshake", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;
    const client = await connectWs(`${base}/ws/client`);
    await client.next(); // welcome

    const peer = await connectWs(`${base}/ws/peer`);
    peer.send({
      type: "event",
      domain: "task",
      event: "task.spoofed",
      payload: { evil: true },
      ts: new Date().toISOString(),
    });

    await assert.rejects(client.next(150), /ws message timeout/);
  });

  it("rejects session hijack with close code 4003 when another unbound token claims an active sessionId", async () => {
    const server = await startServer({ isLocalClient: () => false });
    const tokenA = server.tokenStore.mint({ role: "peer", label: "peer-a" });
    const tokenB = server.tokenStore.mint({ role: "peer", label: "peer-b" });
    const base = `ws://127.0.0.1:${server.port}`;

    const peerA = await connectWs(`${base}/ws/peer`, { Authorization: `Bearer ${tokenA.token}` });
    peerA.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-owned-1",
      project: "pi-config",
      cwd: "/tmp/a",
    });
    const welcomeA = await peerA.next();
    assert.equal(welcomeA.type, "welcome");

    const peerB = await connectWs(`${base}/ws/peer`, { Authorization: `Bearer ${tokenB.token}` });
    const closedB = new Promise<number>((resolve) => peerB.ws.once("close", (code) => resolve(code)));
    peerB.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-owned-1",
      project: "pi-config",
      cwd: "/tmp/b",
    });

    const closeCode = await closedB;
    assert.equal(closeCode, 4003);
    assert.equal(peerA.ws.readyState, WebSocket.OPEN);
    assert.equal(server.hub.getPeerCount(), 1);
  });

  it("allows session replacement when the same token reconnects for the same sessionId", async () => {
    const server = await startServer({ isLocalClient: () => false });
    const tokenA = server.tokenStore.mint({ role: "peer", label: "peer-a" });
    const base = `ws://127.0.0.1:${server.port}`;

    const peer1 = await connectWs(`${base}/ws/peer`, { Authorization: `Bearer ${tokenA.token}` });
    peer1.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-reconnect-same-token",
      project: "pi-config",
      cwd: "/tmp/a",
    });
    await peer1.next();

    const closed1 = new Promise<number>((resolve) => peer1.ws.once("close", (code) => resolve(code)));
    const peer2 = await connectWs(`${base}/ws/peer`, { Authorization: `Bearer ${tokenA.token}` });
    peer2.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-reconnect-same-token",
      project: "pi-config",
      cwd: "/tmp/a",
    });
    const welcome2 = await peer2.next();
    assert.equal(welcome2.type, "welcome");
    assert.equal(await closed1, 1000);
  });

  it("forwards targeted rpc.request to targetSessionId before local domain handler", async () => {
    const server = await startServer();
    let localHandlerCalled = false;
    server.hub.registerHandler({
      domain: "task",
      onRpc: () => {
        localHandlerCalled = true;
        return { source: "hub" };
      },
    });

    const base = `ws://127.0.0.1:${server.port}`;
    const peer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "sess-target-first", project: "pi-config", cwd: "/tmp/target" },
    });
    hubClients.push(peer);
    peer.handleRpc("task", "ping", () => ({ source: "peer" }));
    peer.connect();
    await nextWelcome(peer);

    const client = createWsHubClient({ url: `${base}/ws/client` });
    hubClients.push(client);
    client.connect();
    await nextWelcome(client);

    const peerRes = await client.rpc("task", "ping", {}, { targetSessionId: "sess-target-first" });
    assert.deepEqual(peerRes, { source: "peer" });
    assert.equal(localHandlerCalled, false);

    const hubRes = await client.rpc("task", "ping", {});
    assert.deepEqual(hubRes, { source: "hub" });
    assert.equal(localHandlerCalled, true);
  });

  it("rejects peer hello with close code 4003 when hello.machine disagrees with token.machine", async () => {
    const server = await startServer({ isLocalClient: () => false });
    const token = server.tokenStore.mint({ role: "peer", machine: "box-alpha" });
    const peer = await connectWs(`ws://127.0.0.1:${server.port}/ws/peer`, {
      Authorization: `Bearer ${token.token}`,
    });
    const closed = new Promise<number>((resolve) => peer.ws.once("close", (code) => resolve(code)));
    peer.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-machine-mismatch",
      project: "pi-config",
      cwd: "/tmp/m",
      machine: "box-evil",
    });

    assert.equal(await closed, 4003);
    assert.equal(server.hub.getPeerCount(), 0);
  });

  it("populates session machine from token.machine when hello omits machine", async () => {
    const server = await startServer({ isLocalClient: () => false });
    const token = server.tokenStore.mint({ role: "peer", machine: "box-alpha" });
    const peer = await connectWs(`ws://127.0.0.1:${server.port}/ws/peer`, {
      Authorization: `Bearer ${token.token}`,
    });
    peer.send({
      type: "hello",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      sessionId: "sess-machine-token",
      project: "pi-config",
      cwd: "/tmp/m",
    });
    const welcome = await peer.next();
    assert.equal(welcome.type, "welcome");

    const session = server.sessionsHandler.getSession("sess-machine-token");
    assert.equal(session?.machine, "box-alpha");
  });

  it("rejects duplicate in-flight rpc() msgId without overwriting the pending request", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const peer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "sess-dup-msgid", project: "pi-config", cwd: "/tmp/dup" },
    });
    hubClients.push(peer);
    peer.handleRpc("task", "get", async () => {
      await firstGate;
      return { ok: true };
    });
    peer.connect();
    await nextWelcome(peer);

    const client = createWsHubClient({ url: `${base}/ws/client` });
    hubClients.push(client);
    client.connect();
    await nextWelcome(client);

    const first = client.rpc("task", "get", { taskId: "dup-1" }, { targetSessionId: "sess-dup-msgid", msgId: "dup-id-1" });
    await assert.rejects(
      client.rpc("task", "get", { taskId: "dup-1" }, { targetSessionId: "sess-dup-msgid", msgId: "dup-id-1" }),
      /Duplicate in-flight RPC msgId: dup-id-1/,
    );

    releaseFirst();
    assert.deepEqual(await first, { ok: true });
  });

  it("waitForPublishedWsHubClient waits through waitForReady when existing client is disconnected", async () => {
    let connected = false;
    const disconnectedClient = { isConnected: () => connected } as unknown as WsHubClient;
    const reconnectedClient = { isConnected: () => true } as unknown as WsHubClient;
    let activeClient: WsHubClient = disconnectedClient;
    let waitForReadyCalls = 0;

    publishWsHubClient(
      () => activeClient,
      "sess-bridge-reconnect",
      undefined,
      async () => {
        waitForReadyCalls++;
        await sleep(25);
        activeClient = reconnectedClient;
        return reconnectedClient;
      },
    );

    const resolved = await waitForPublishedWsHubClient("sess-bridge-reconnect", 1_000);
    assert.equal(waitForReadyCalls, 1);
    assert.equal(resolved, reconnectedClient);
  });
});
