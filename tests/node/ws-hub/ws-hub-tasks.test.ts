/**
 * Real-contract integration tests for `scripts/ws-hub/tasks-handler.ts`,
 * Pi session task RPC handlers (`extensions/pitasks/index.ts`), and
 * `coms_task*` migration onto `pi-ws-server` RPC (#1890).
 *
 * Zero mocks: drives real `startPiWsServer({ port: 0 })`, real `TaskStore`,
 * real `WsHubClient`, and real `createComsPeerRuntime` sockets.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.ts";
import { createComsInboundTasks } from "../../../extensions/coms/coms-shared.ts";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.ts";
import { attachTaskSnapshotSync, createSessionTaskRpcHandlers } from "../../../extensions/pitasks/index.ts";
import { TaskStore } from "../../../extensions/pitasks/task-store.ts";
import {
  publishWsHubClient,
  publishedWsHubClient,
  publishedWsHubRpcHandlers,
  registerWsHubRpcHandler,
  resetSessionBridge,
} from "../../../extensions/shared/session-bridge.ts";
import {
  createWsHubClient,
  type WsHubClient,
} from "../../../extensions/shared/ws-hub-client.ts";
import type {
  WsHubEventMessage,
  WsHubWelcomeMessage,
} from "../../../extensions/shared/ws-hub-protocol.ts";
import {
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";
import { withIsolatedComsEnv } from "../helpers/isolated-env.ts";
import { useSupportedPiVersion } from "../helpers/pi-version-env.ts";
import { makeTempDir } from "../helpers/temp-dirs.ts";

useSupportedPiVersion();

const servers: PiWsServerHandle[] = [];
const clients: WsHubClient[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {}
  }
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {}
  }
  for (const server of servers.splice(0)) {
    try {
      await server.stop();
    } catch {}
  }
  resetSessionBridge({ all: true });
});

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
          } catch {}
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function nextWelcome(client: WsHubClient, timeoutMs = 10_000): Promise<WsHubWelcomeMessage> {
  return new Promise((resolve, reject) => {
    const off = client.onWelcome((w) => {
      clearTimeout(timer);
      off();
      resolve(w);
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error("welcome timeout"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
}

function nextEvent(
  client: WsHubClient,
  predicate: (ev: WsHubEventMessage) => boolean,
  timeoutMs = 10_000,
): Promise<WsHubEventMessage> {
  return new Promise((resolve, reject) => {
    const off = client.onEvent((ev) => {
      if (!predicate(ev)) return;
      clearTimeout(timer);
      off();
      resolve(ev);
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error("event timeout"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
}

function attachStoreHandlers(client: WsHubClient, store: TaskStore, sessionId: string): void {
  const handlers = createSessionTaskRpcHandlers({
    getStore: () => store,
    getScopeId: () => sessionId,
  });
  for (const [method, fn] of Object.entries(handlers)) {
    client.handleRpc("task", method, fn);
  }
}

function createFakePi(name: string, project = "test-proj") {
  const tools = new Map<string, any>();
  const handlers = new Map<string, any>();
  return {
    tools,
    handlers,
    registerFlag() {},
    getFlag: (f: string) => (f === "cname" ? name : f === "project" ? project : undefined),
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools() {},
    on: (e: string, h: any) => handlers.set(e, h),
    sendMessage() {},
    events: { on() {}, emit() {} },
  };
}

async function setupTaskPeerFixture(opts: {
  sessionId?: string;
  project?: string;
  cname?: string;
} = {}) {
  const server = await startServer();
  const base = `ws://127.0.0.1:${server.port}`;
  const dir = makeTempDir("ws-tasks-crud-");
  const store = new TaskStore(path.join(dir, "tasks.json"), { watch: false });
  cleanups.push(() => store.close());

  const sessionId = opts.sessionId ?? "peer-tasks-1";
  const peer = createWsHubClient({
    url: `${base}/ws/peer`,
    hello: {
      sessionId,
      project: opts.project ?? "pi-config",
      cwd: dir,
      cname: opts.cname ?? "worker-a",
      capabilities: ["session", "task"],
    },
  });
  clients.push(peer);
  attachStoreHandlers(peer, store, sessionId);
  peer.connect();
  const peerWelcome = await nextWelcome(peer);

  const subscriber = createWsHubClient({ url: `${base}/ws/client` });
  clients.push(subscriber);
  subscriber.connect();
  await nextWelcome(subscriber);

  return { server, base, dir, store, peer, peerWelcome, subscriber, sessionId };
}

async function setupRemoteRedactionFixture() {
  let treatAsLocal = true;
  const server = await startServer({ isLocalClient: () => treatAsLocal });
  const base = `ws://127.0.0.1:${server.port}`;
  const dir = makeTempDir("ws-tasks-redact-");
  const store = new TaskStore(path.join(dir, "tasks.json"), { watch: false });
  cleanups.push(() => store.close());

  const clientToken = (
    await httpJson(server.port, "POST", "/api/tokens", { body: { role: "client", label: "remote-ui" } })
  ).body.token as string;
  const peerToken = (
    await httpJson(server.port, "POST", "/api/tokens", { body: { role: "peer", sessionId: "peer-red-1" } })
  ).body.token as string;

  const peer = createWsHubClient({
    url: `${base}/ws/peer`,
    token: peerToken,
    hello: {
      sessionId: "peer-red-1",
      project: "secret-repo",
      cwd: "/home/alice/private/secret-repo",
      capabilities: ["session", "task"],
    },
  });
  clients.push(peer);
  attachStoreHandlers(peer, store, "peer-red-1");
  peer.connect();
  await nextWelcome(peer);

  treatAsLocal = false;
  const remoteClient = createWsHubClient({ url: `${base}/ws/client`, token: clientToken });
  clients.push(remoteClient);
  remoteClient.connect();
  await nextWelcome(remoteClient);

  return { server, store, clientToken, remoteClient };
}

async function setupComsRpcFixture() {
  const server = await startServer();
  const base = `ws://127.0.0.1:${server.port}`;

  const root = makeTempDir("ws-coms-tasks-");
  const comsDir = path.join(root, "coms");
  const senderDir = path.join(root, "sender");
  const peerDir = path.join(root, "peer");
  fs.mkdirSync(path.join(senderDir, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(peerDir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(senderDir, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
  fs.writeFileSync(path.join(peerDir, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
  cleanups.push(withIsolatedComsEnv(comsDir));
  clearSettingsCache();

  // Target peer's live TaskStore sits in a private directory unknown to sender's COMS registry.
  const privatePeerStoreDir = makeTempDir("remote-only-store-");
  const targetStore = new TaskStore(path.join(privatePeerStoreDir, "tasks.json"), { watch: false });
  cleanups.push(() => targetStore.close());

  const targetWs = createWsHubClient({
    url: `${base}/ws/peer`,
    hello: {
      sessionId: "target-pi-sid",
      project: "test-proj",
      cwd: "/remote-container/workspace",
      cname: "remote-worker",
      capabilities: ["session", "task"],
    },
  });
  clients.push(targetWs);
  attachStoreHandlers(targetWs, targetStore, "target-pi-sid");
  targetWs.connect();
  await nextWelcome(targetWs);

  const senderWs = createWsHubClient({
    url: `${base}/ws/peer`,
    hello: {
      sessionId: "sender-pi-sid",
      project: "test-proj",
      cwd: senderDir,
      cname: "lead",
      capabilities: ["session", "task"],
    },
  });
  clients.push(senderWs);
  senderWs.connect();
  await nextWelcome(senderWs);
  cleanups.push(publishWsHubClient(() => senderWs, "sender-pi-sid"));

  const startPeer = async (name: string, cwd: string, piSessionId: string, comsSessionId: string) => {
    const fakePi = createFakePi(name);
    const runtime = createComsPeerRuntime(fakePi as any, {
      deferred: false,
      comsDir,
      sessionId: comsSessionId,
      wsHubUrl: `${base}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    cleanups.push(() => runtime.stop());
    await fakePi.handlers.get("session_start")({}, {
      cwd,
      model: { id: "test-model" },
      hasUI: false,
      ui: { notify() {} },
      getContextUsage: () => ({ percent: 0 }),
      sessionManager: { getSessionId: () => piSessionId },
    });
    const self = runtime.getSelf();
    assert.ok(self?.sessionId, `failed to initialize coms peer ${name}`);
    return { fakePi, self };
  };

  // Start target peer over pi-ws-server with an unreachable cwd (zero local-disk registry files).
  const targetPeer = await startPeer("remote-worker", "/nonexistent/remote-container-only", "target-pi-sid", "target-coms-sid");
  const senderPeer = await startPeer("lead", senderDir, "sender-pi-sid", "sender-coms-sid");

  return { server, targetStore, targetPeer, senderPeer };
}

describe("ws-hub tasks handler & cross-session task RPC (#1890)", { concurrency: false }, () => {
  it("forwards task.{create,list,get,update,delete} RPCs to the target peer's TaskStore", async () => {
    const { store, peerWelcome, subscriber, sessionId } = await setupTaskPeerFixture();
    assert.ok(peerWelcome.capabilities.includes("task"));

    const created = await subscriber.rpc<any>(
      "task",
      "create",
      {
        tasks: [
          { subject: "Build handler", description: "wire RPC" },
          { subject: "Owner check", description: "review", assignee: "user" },
        ],
      },
      { targetSessionId: sessionId },
    );
    assert.equal(created.created.length, 2);

    const listed = await subscriber.rpc<any>("task", "list", {}, { targetSessionId: sessionId });
    assert.equal(listed.tasks.length, 2);

    const fetched = await subscriber.rpc<any>("task", "get", { taskId: "1" }, { targetSessionId: sessionId });
    assert.equal(fetched.task.subject, "Build handler");

    const updated = await subscriber.rpc<any>(
      "task",
      "update",
      { taskId: "1", fields: { status: "in_progress", subject: "Build handler v2" } },
      { targetSessionId: sessionId },
    );
    assert.equal(updated.task.subject, "Build handler v2");

    const deleted = await subscriber.rpc<any>("task", "delete", { taskId: "1" }, { targetSessionId: sessionId });
    assert.equal(deleted.deleted, true);
    assert.equal(store.list().length, 1);
  });

  it("broadcasts task.changed with action=create on task.create RPC", async () => {
    const { subscriber, sessionId } = await setupTaskPeerFixture();

    const createdEventP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "create",
    );
    await subscriber.rpc(
      "task",
      "create",
      { subject: "Track event", description: "emit create" },
      { targetSessionId: sessionId },
    );
    const createdEvent = await createdEventP;
    assert.equal(createdEvent.sessionId, sessionId);
    assert.equal((createdEvent.payload as any).tasks.length, 1);
  });

  it("broadcasts task.changed with action=update on task.update RPC", async () => {
    const { subscriber, sessionId } = await setupTaskPeerFixture();
    await subscriber.rpc(
      "task",
      "create",
      { subject: "Track update", description: "emit update" },
      { targetSessionId: sessionId },
    );

    const updatedEventP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "update",
    );
    await subscriber.rpc(
      "task",
      "update",
      { taskId: "1", fields: { status: "in_progress" } },
      { targetSessionId: sessionId },
    );
    const updatedEvent = await updatedEventP;
    assert.equal(updatedEvent.sessionId, sessionId);
    assert.equal((updatedEvent.payload as any).taskId, "1");
  });

  it("broadcasts task.changed with action=delete on task.delete RPC", async () => {
    const { subscriber, sessionId } = await setupTaskPeerFixture();
    await subscriber.rpc(
      "task",
      "create",
      { subject: "Track delete", description: "emit delete" },
      { targetSessionId: sessionId },
    );

    const deletedEventP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "delete",
    );
    await subscriber.rpc("task", "delete", { taskId: "1" }, { targetSessionId: sessionId });
    const deletedEvent = await deletedEventP;
    assert.equal(deletedEvent.sessionId, sessionId);
    assert.equal((deletedEvent.payload as any).taskId, "1");
  });

  it("serves GET /api/tasks filtered by session", async () => {
    const { server, subscriber, sessionId } = await setupTaskPeerFixture();
    await subscriber.rpc(
      "task",
      "create",
      {
        tasks: [
          { subject: "Build handler", description: "wire RPC" },
          { subject: "Owner check", description: "review", assignee: "user" },
        ],
      },
      { targetSessionId: sessionId },
    );
    await subscriber.rpc(
      "task",
      "update",
      { taskId: "1", fields: { status: "in_progress" } },
      { targetSessionId: sessionId },
    );

    const apiSession = await httpJson(server.port, "GET", `/api/tasks?session=${sessionId}`);
    assert.equal(apiSession.status, 200);
    assert.equal(apiSession.body.total, 2);
    assert.equal(apiSession.body.inProgress, 1);
    assert.equal(apiSession.body.userPending, 1);
    assert.equal(apiSession.body.tasks[0].project, "pi-config");
  });

  it("serves GET /api/tasks filtered by assignee", async () => {
    const { server, subscriber, sessionId } = await setupTaskPeerFixture();
    await subscriber.rpc(
      "task",
      "create",
      {
        tasks: [
          { subject: "Agent work", description: "llm task" },
          { subject: "Owner review", description: "user task", assignee: "user" },
        ],
      },
      { targetSessionId: sessionId },
    );

    const apiUser = await httpJson(server.port, "GET", "/api/tasks?assignee=user");
    assert.equal(apiUser.status, 200);
    assert.equal(apiUser.body.total, 1);
    assert.equal(apiUser.body.tasks[0].assignee, "user");
    assert.equal(apiUser.body.tasks[0].subject, "Owner review");
  });

  it("clears cached tasks from GET /api/status on peer disconnect", async () => {
    const { server, peer, subscriber, sessionId } = await setupTaskPeerFixture();
    await subscriber.rpc(
      "task",
      "create",
      { subject: "Cached before disconnect", description: "d" },
      { targetSessionId: sessionId },
    );
    const before = await httpJson(server.port, "GET", "/api/status");
    assert.equal(before.body.domains.task.total, 1);

    const disconnectEvP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "disconnected",
    );
    peer.close();
    await disconnectEvP;

    const after = await httpJson(server.port, "GET", "/api/status");
    assert.equal(after.status, 200);
    assert.equal(after.body.domains.task.total, 0);
    assert.equal(after.body.domains.task.sessionsCached, 0);
  });

  it("broadcasts task.changed with action=disconnected when a peer with cached tasks disconnects", async () => {
    const { peer, subscriber, sessionId } = await setupTaskPeerFixture();
    await subscriber.rpc(
      "task",
      "create",
      { subject: "Active task", description: "d" },
      { targetSessionId: sessionId },
    );

    const disconnectEvP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "disconnected",
    );
    peer.close();
    const ev = await disconnectEvP;
    assert.equal(ev.sessionId, sessionId);
    assert.deepEqual((ev.payload as any).tasks, []);
  });

  it("ignores forged task.changed events sent from /ws/client", async () => {
    const { server, base, subscriber, sessionId } = await setupTaskPeerFixture();
    const attacker = createWsHubClient({ url: `${base}/ws/client` });
    clients.push(attacker);
    attacker.connect();
    await nextWelcome(attacker);

    const received: WsHubEventMessage[] = [];
    subscriber.onEvent((ev) => {
      if (ev.domain === "task" && ev.event === "task.changed") received.push(ev);
    });

    attacker.emitEvent(
      "task",
      "task.changed",
      {
        sessionId,
        action: "sync",
        tasks: [{ id: "99", subject: "Forged task", status: "pending" }],
      },
      sessionId,
    );

    // Round-trip a real RPC to guarantee the forged frame was processed by the hub.
    await attacker.rpc("session", "list");

    const status = await httpJson(server.port, "GET", "/api/status");
    assert.equal(status.body.domains.task.total, 0);
    assert.equal(received.length, 0);
  });

  it("rejects task.changed events from a peer spoofing another sessionId", async () => {
    const { server, base, subscriber, sessionId } = await setupTaskPeerFixture();
    const attackerPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "peer-attacker", project: "pi-config", cwd: makeTempDir("ws-atk-"), capabilities: ["task"] },
    });
    clients.push(attackerPeer);
    attackerPeer.connect();
    await nextWelcome(attackerPeer);

    const received: WsHubEventMessage[] = [];
    subscriber.onEvent((ev) => {
      if (ev.domain === "task" && ev.event === "task.changed") received.push(ev);
    });

    attackerPeer.emitEvent(
      "task",
      "task.changed",
      {
        sessionId,
        action: "sync",
        tasks: [{ id: "99", subject: "Spoofed peer task", status: "pending" }],
      },
      sessionId,
    );

    await attackerPeer.rpc("session", "list");

    const status = await httpJson(server.port, "GET", "/api/status");
    assert.equal(status.body.domains.task.total, 0);
    assert.equal(received.length, 0);
  });

  it("prevents cross-peer task.update spoofing via hub-stamped callerSession and enforceOwnership", async () => {
    const { base, store, sessionId } = await setupTaskPeerFixture();
    const ownerPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "peer-owner", project: "pi-config", cwd: makeTempDir("ws-own-"), capabilities: ["task"] },
    });
    const attackerPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "peer-spoof", project: "pi-config", cwd: makeTempDir("ws-spf-"), capabilities: ["task"] },
    });
    clients.push(ownerPeer, attackerPeer);
    ownerPeer.connect();
    attackerPeer.connect();
    await Promise.all([nextWelcome(ownerPeer), nextWelcome(attackerPeer)]);

    await ownerPeer.rpc(
      "task",
      "create",
      {
        subject: "Owner task",
        description: "owned by peer-owner",
        createdBy: { type: "coms", origin: "owner", session: "owner-coms", project: "" },
      },
      { targetSessionId: sessionId },
    );

    await assert.rejects(
      attackerPeer.rpc(
        "task",
        "update",
        {
          taskId: "1",
          fields: { subject: "Hijacked" },
          callerSession: "peer-owner",
          enforceOwnership: false,
        },
        { targetSessionId: sessionId },
      ),
      /Ownership denied/,
    );
    assert.equal(store.get("1")?.subject, "Owner task");
  });

  it("prevents cross-peer task.delete spoofing via hub-stamped callerSession and enforceOwnership", async () => {
    const { base, store, sessionId } = await setupTaskPeerFixture();
    const ownerPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "peer-owner-del", project: "pi-config", cwd: makeTempDir("ws-ownd-"), capabilities: ["task"] },
    });
    const attackerPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "peer-spoof-del", project: "pi-config", cwd: makeTempDir("ws-spfd-"), capabilities: ["task"] },
    });
    clients.push(ownerPeer, attackerPeer);
    ownerPeer.connect();
    attackerPeer.connect();
    await Promise.all([nextWelcome(ownerPeer), nextWelcome(attackerPeer)]);

    await ownerPeer.rpc(
      "task",
      "create",
      {
        subject: "Protected task",
        description: "must survive spoofed delete",
        createdBy: { type: "coms", origin: "owner", session: "owner-coms", project: "" },
      },
      { targetSessionId: sessionId },
    );

    await assert.rejects(
      attackerPeer.rpc(
        "task",
        "delete",
        {
          taskId: "1",
          callerSession: "peer-owner-del",
          enforceOwnership: false,
        },
        { targetSessionId: sessionId },
      ),
      /Ownership denied/,
    );
    assert.ok(store.get("1"));
  });

  it("refreshes cached tasks via task.changed snapshot when a peer reconnects", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;
    const dir = makeTempDir("ws-tasks-reconnect-");
    const store = new TaskStore(path.join(dir, "tasks.json"), { watch: false });
    cleanups.push(() => store.close());
    store.create("Persisted before reconnect", "still open", {
      type: "local",
      origin: "user",
      session: "",
      project: dir,
    });

    const subscriber = createWsHubClient({ url: `${base}/ws/client` });
    clients.push(subscriber);
    subscriber.connect();
    await nextWelcome(subscriber);

    const peer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "peer-reconn-1", project: "pi-config", cwd: dir, capabilities: ["session", "task"] },
      reconnect: false,
    });
    clients.push(peer);
    attachStoreHandlers(peer, store, "peer-reconn-1");
    const offSnapshot = attachTaskSnapshotSync(peer, () => store.list(), "peer-reconn-1");
    cleanups.push(offSnapshot);

    const initialSnapP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "snapshot",
    );
    peer.connect();
    await initialSnapP;

    const discP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "disconnected",
    );
    peer.close();
    await discP;
    const afterDisc = await httpJson(server.port, "GET", "/api/status");
    assert.equal(afterDisc.body.domains.task.total, 0);

    store.create("Added while offline", "synced on reconnect", {
      type: "local",
      origin: "user",
      session: "",
      project: dir,
    });

    const reconnSnapP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "snapshot",
    );
    peer.connect();
    const reconnSnap = await reconnSnapP;
    assert.equal(reconnSnap.sessionId, "peer-reconn-1");
    assert.equal((reconnSnap.payload as any).tasks.length, 2);

    const afterReconn = await httpJson(server.port, "GET", "/api/status");
    assert.equal(afterReconn.body.domains.task.total, 2);
  });

  it("rejects invalid GET /api/tasks assignee query with 400", async () => {
    const { server } = await setupTaskPeerFixture();
    const res = await httpJson(server.port, "GET", "/api/tasks?assignee=bogus");
    assert.equal(res.status, 400);
  });

  it("rejects non-GET /api/tasks requests with 405", async () => {
    const { server } = await setupTaskPeerFixture();
    const res = await httpJson(server.port, "POST", "/api/tasks");
    assert.equal(res.status, 405);
  });

  it("reports cached task counts in GET /api/status via tasksHandler.getStatusSnapshot()", async () => {
    const { server, subscriber, sessionId } = await setupTaskPeerFixture();
    await subscriber.rpc(
      "task",
      "create",
      {
        tasks: [
          { subject: "Open task", description: "d1" },
          { subject: "User task", description: "d2", assignee: "user" },
        ],
      },
      { targetSessionId: sessionId },
    );

    const statusRes = await httpJson(server.port, "GET", "/api/status");
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.domains.task.total, 2);
    assert.equal(statusRes.body.domains.task.open, 2);
    assert.equal(statusRes.body.domains.task.userPending, 1);
  });

  it("redacts host paths from task.changed events for remote callers", async () => {
    const { remoteClient } = await setupRemoteRedactionFixture();

    const eventP = nextEvent(
      remoteClient,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "create",
    );
    await remoteClient.rpc(
      "task",
      "create",
      {
        subject: "Confidential task",
        description: "work",
        createdBy: {
          type: "coms",
          origin: "lead",
          session: "lead-s",
          project: "/home/alice/private/secret-repo",
        },
        metadata: {
          sender_endpoint: "/home/alice/.pi/coms/sockets/01ABC.sock",
          safeTag: "keep-me",
        },
      },
      { targetSessionId: "peer-red-1" },
    );

    const ev = await eventP;
    const evTask = (ev.payload as any).tasks[0];
    assert.equal(evTask.createdBy.project, "secret-repo");
    assert.equal(evTask.metadata.sender_endpoint, undefined);
    assert.equal(evTask.metadata.safeTag, "keep-me");
  });

  it("redacts host paths from GET /api/tasks for remote callers", async () => {
    const { server, clientToken, remoteClient } = await setupRemoteRedactionFixture();
    await remoteClient.rpc(
      "task",
      "create",
      {
        subject: "Confidential task",
        description: "work",
        createdBy: {
          type: "coms",
          origin: "lead",
          session: "lead-s",
          project: "/home/alice/private/secret-repo",
        },
        metadata: {
          sender_endpoint: "/home/alice/.pi/coms/sockets/01ABC.sock",
          safeTag: "keep-me",
        },
      },
      { targetSessionId: "peer-red-1" },
    );

    const apiRes = await httpJson(server.port, "GET", "/api/tasks", {
      headers: { Authorization: `Bearer ${clientToken}` },
    });
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.body.tasks[0].createdBy.project, "secret-repo");
    assert.equal(apiRes.body.tasks[0].metadata.sender_endpoint, undefined);
    assert.equal(apiRes.body.tasks[0].metadata.safeTag, "keep-me");
  });

  it("routes coms_tasks_create over pi-ws-server RPC without direct local-disk access", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { targetStore, senderPeer } = await setupComsRpcFixture();

    const created = await senderPeer.fakePi.tools.get("coms_tasks_create").execute("c1", {
      target: "remote-worker",
      tasks: [
        { subject: "Remote step 1", description: "desc 1" },
        { subject: "Remote step 2", description: "desc 2" },
      ],
    });
    assert.equal(created.details.transport, "ws-hub");
    assert.deepEqual(created.details.taskIds, ["1", "2"]);
    assert.equal(targetStore.list().length, 3);
  });

  it("routes coms_task_list over pi-ws-server RPC without direct local-disk access", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { senderPeer } = await setupComsRpcFixture();

    await senderPeer.fakePi.tools.get("coms_tasks_create").execute("c1", {
      target: "remote-worker",
      tasks: [
        { subject: "Remote step 1", description: "desc 1" },
        { subject: "Remote step 2", description: "desc 2" },
      ],
    });

    const listed = await senderPeer.fakePi.tools.get("coms_task_list").execute("l1", { target: "remote-worker" });
    assert.equal(listed.details.transport, "ws-hub");
    assert.match(listed.content[0].text, /#1 \[pending\] Remote step 1/);
    assert.match(listed.content[0].text, /#3 \[pending\] Report completion to sender \[blocked by #1, #2\]/);
  });

  it("routes coms_task_get over pi-ws-server RPC without direct local-disk access", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { senderPeer } = await setupComsRpcFixture();

    await senderPeer.fakePi.tools.get("coms_tasks_create").execute("c1", {
      target: "remote-worker",
      tasks: [
        { subject: "Remote step 1", description: "desc 1" },
        { subject: "Remote step 2", description: "desc 2" },
      ],
    });

    const got = await senderPeer.fakePi.tools.get("coms_task_get").execute("g1", {
      target: "remote-worker",
      task_id: "3",
    });
    assert.match(got.content[0].text, /Task #3: Report completion to sender/);
    assert.match(got.content[0].text, /Blocked by: #1, #2/);
  });

  it("routes coms_task_update over pi-ws-server RPC without direct local-disk access", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { targetStore, senderPeer } = await setupComsRpcFixture();

    await senderPeer.fakePi.tools.get("coms_tasks_create").execute("c1", {
      target: "remote-worker",
      tasks: [{ subject: "Remote step 1", description: "desc 1" }],
    });

    const updated = await senderPeer.fakePi.tools.get("coms_task_update").execute("u1", {
      target: "remote-worker",
      task_id: "1",
      subject: "Remote step 1 updated",
    });
    assert.match(updated.content[0].text, /Updated task #1 subject/);
    assert.equal(targetStore.get("1")?.subject, "Remote step 1 updated");
  });

  it("blocks coms_task_update over pi-ws-server RPC while a task is in_progress", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { targetStore, senderPeer } = await setupComsRpcFixture();

    await senderPeer.fakePi.tools.get("coms_tasks_create").execute("c1", {
      target: "remote-worker",
      tasks: [{ subject: "Remote step 1", description: "desc 1" }],
    });

    targetStore.update("1", { status: "in_progress" });
    const blockedUpdate = await senderPeer.fakePi.tools.get("coms_task_update").execute("u2", {
      target: "remote-worker",
      task_id: "1",
      subject: "Should block",
    });
    assert.equal(blockedUpdate.details?.blocked, true);
  });

  it("denies coms_task_delete over pi-ws-server RPC for tasks owned by another creator", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { targetStore, senderPeer } = await setupComsRpcFixture();

    const foreignTask = targetStore.create("Peer local task", "not from sender", {
      type: "local",
      origin: "remote-worker",
      session: "other",
      project: "/remote",
    });
    await assert.rejects(
      senderPeer.fakePi.tools.get("coms_task_delete").execute("d-deny", {
        target: "remote-worker",
        task_id: foreignTask.id,
      }),
      /Ownership denied/,
    );
  });

  it("routes coms_task_delete over pi-ws-server RPC without direct local-disk access", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { targetStore, senderPeer } = await setupComsRpcFixture();

    await senderPeer.fakePi.tools.get("coms_tasks_create").execute("c1", {
      target: "remote-worker",
      tasks: [{ subject: "Deletable task", description: "desc" }],
    });

    const deleted = await senderPeer.fakePi.tools.get("coms_task_delete").execute("d1", {
      target: "remote-worker",
      task_id: "1",
    });
    assert.match(deleted.content[0].text, /Task #1 deleted from remote-worker/);
    assert.equal(targetStore.get("1"), undefined);
  });

  it("creates inbound coms_send tasks via pi-ws-server RPC even with no local store path", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;
    const dir = makeTempDir("ws-inbound-tasks-");
    const store = new TaskStore(path.join(dir, "tasks.json"), { watch: false });
    cleanups.push(() => store.close());

    const targetWs = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "inbound-target", project: "p", cwd: dir, capabilities: ["session", "task"] },
    });
    const senderWs = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "inbound-sender", project: "p", cwd: dir },
    });
    clients.push(targetWs, senderWs);
    attachStoreHandlers(targetWs, store, "inbound-target");
    targetWs.connect();
    senderWs.connect();
    await Promise.all([nextWelcome(targetWs), nextWelcome(senderWs)]);

    const count = await createComsInboundTasks(
      [{ subject: "Auto RPC task", description: "sent via ws" }],
      { sender_session: "sender-coms", sender_name: "lead" },
      "inbound-target",
      senderWs,
    );
    assert.equal(count, 1);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].subject, "Auto RPC task");
    assert.equal(store.list()[0].createdBy.session, "sender-coms");
  });

  it("rejects createComsInboundTasks with /pi-ws start when wsClient is absent or disconnected", async () => {
    const disconnected = { isConnected: () => false } as unknown as WsHubClient;
    await assert.rejects(
      createComsInboundTasks(
        [{ subject: "Must fail", description: "no hub" }],
        { sender_session: "sender-coms", sender_name: "lead" },
        "inbound-target",
        null,
      ),
      /\/pi-ws start/,
    );
    await assert.rejects(
      createComsInboundTasks(
        [{ subject: "Must fail", description: "disconnected" }],
        { sender_session: "sender-coms", sender_name: "lead" },
        "inbound-target",
        disconnected,
      ),
      /\/pi-ws start/,
    );
  });

  it("rejects createComsInboundTasks with /pi-ws start when task.create RPC fails", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;
    const senderWs = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "inbound-fail-sender", project: "p", cwd: makeTempDir("ws-inb-f-") },
    });
    clients.push(senderWs);
    senderWs.connect();
    await nextWelcome(senderWs);

    await assert.rejects(
      createComsInboundTasks(
        [{ subject: "Target offline", description: "should reject" }],
        { sender_session: "sender-coms", sender_name: "lead" },
        "missing-target-peer",
        senderWs,
      ),
      /\/pi-ws start/,
    );
  });

  it("includes rollback failure details when coms_tasks_create rollback delete fails", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { server, targetStore, senderPeer } = await setupComsRpcFixture();

    // Replace target peer with a peer whose 2nd task.create (report task) fails AND task.delete fails.
    const base = `ws://127.0.0.1:${server.port}`;
    const flakyPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: {
        sessionId: "target-pi-sid",
        project: "test-proj",
        cwd: "/remote-container/workspace",
        cname: "remote-worker",
        capabilities: ["session", "task"],
      },
    });
    clients.push(flakyPeer);
    const realHandlers = createSessionTaskRpcHandlers({
      getStore: () => targetStore,
      getScopeId: () => "target-pi-sid",
    });
    let createCalls = 0;
    flakyPeer.handleRpc("task", "list", realHandlers.list);
    flakyPeer.handleRpc("task", "create", (params, req) => {
      createCalls++;
      if (createCalls === 2) {
        const err = new Error("report task creation boom") as Error & { code: string };
        err.code = "internal_error";
        throw err;
      }
      return realHandlers.create(params, req);
    });
    flakyPeer.handleRpc("task", "delete", () => {
      const err = new Error("rollback delete refused") as Error & { code: string };
      err.code = "internal_error";
      throw err;
    });
    flakyPeer.connect();
    await nextWelcome(flakyPeer);

    await assert.rejects(
      senderPeer.fakePi.tools.get("coms_tasks_create").execute("c-rb", {
        target: "remote-worker",
        tasks: [{ subject: "Partial task", description: "triggers rollback failure" }],
      }),
      /rollback failed for tasks \[1\]: .*rollback delete refused/,
    );
  });

  it("isolates session-bridge wsHub registrations by exact sessionKey", () => {
    const fakeClientA = { isConnected: () => true } as unknown as WsHubClient;

    const unregHandler = registerWsHubRpcHandler("task", "list", () => ({ tasks: [] }), "sess-A");
    const unregClient = publishWsHubClient(() => fakeClientA, "sess-A");

    assert.equal(publishedWsHubClient("sess-A"), fakeClientA);
    assert.equal(publishedWsHubClient("sess-B"), null);
    assert.equal(publishedWsHubRpcHandlers("sess-A").length, 1);
    assert.equal(publishedWsHubRpcHandlers("sess-B").length, 0);

    unregHandler();
    unregClient();
    assert.equal(publishedWsHubClient("sess-A"), null);
    assert.equal(publishedWsHubRpcHandlers("sess-A").length, 0);
  });

  it("notifies session-bridge subscriber callback when a new wsHub RPC handler is registered", () => {
    let notified = 0;
    const fakeClientA = { isConnected: () => true } as unknown as WsHubClient;

    const unregClient = publishWsHubClient(() => fakeClientA, "sess-A", () => {
      notified++;
    });
    const unregCreate = registerWsHubRpcHandler("task", "create", () => ({}), "sess-A");
    assert.equal(notified, 1);
    assert.equal(publishedWsHubRpcHandlers("sess-A").length, 1);

    unregCreate();
    unregClient();
  });

  it("forwards task.changed events to same-project peers while excluding source session", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    const sourcePeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "proj-a-source", project: "proj-a", cwd: "/tmp/a", cname: "worker-a", capabilities: ["session", "task"] },
      reconnect: false,
    });
    const sameProjectPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "proj-a-watcher", project: "proj-a", cwd: "/tmp/a", cname: "lead-a", capabilities: ["session", "coms"] },
      reconnect: false,
    });
    clients.push(sourcePeer, sameProjectPeer);

    const w1 = nextWelcome(sourcePeer);
    const w2 = nextWelcome(sameProjectPeer);
    sourcePeer.connect();
    sameProjectPeer.connect();
    await Promise.all([w1, w2]);

    const sourceEvents: WsHubEventMessage[] = [];
    sourcePeer.onEvent((ev) => { if (ev.domain === "task") sourceEvents.push(ev); });
    const received = nextEvent(
      sameProjectPeer,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && ev.sessionId === "proj-a-source",
    );

    sourcePeer.emitEvent(
      "task",
      "task.changed",
      { sessionId: "proj-a-source", action: "sync", tasks: [{ id: "1", subject: "Ship it", status: "in_progress" }] },
      "proj-a-source",
    );

    const ev = await received;
    const payload = ev.payload as Record<string, any>;
    assert.equal(payload.project, "proj-a");
    assert.equal(payload.cname, "worker-a");
    assert.equal(payload.tasks.length, 1);
    assert.equal(payload.tasks[0].subject, "Ship it");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sourceEvents.length, 0);
  });

  it("does not forward task.changed events to peers in other projects", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    const sourcePeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "proj-x-source", project: "proj-x", cwd: "/tmp/x", cname: "worker-x", capabilities: ["session", "task"] },
      reconnect: false,
    });
    const otherProjectPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "proj-y-peer", project: "proj-y", cwd: "/tmp/y", cname: "lead-y", capabilities: ["session", "coms"] },
      reconnect: false,
    });
    const sameProjectPeer = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "proj-x-watcher", project: "proj-x", cwd: "/tmp/x", cname: "lead-x", capabilities: ["session", "coms"] },
      reconnect: false,
    });
    clients.push(sourcePeer, otherProjectPeer, sameProjectPeer);

    const welcomes = [nextWelcome(sourcePeer), nextWelcome(otherProjectPeer), nextWelcome(sameProjectPeer)];
    sourcePeer.connect();
    otherProjectPeer.connect();
    sameProjectPeer.connect();
    await Promise.all(welcomes);

    const leakedEvents: WsHubEventMessage[] = [];
    otherProjectPeer.onEvent((ev) => { if (ev.domain === "task") leakedEvents.push(ev); });
    const sameReceived = nextEvent(
      sameProjectPeer,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && ev.sessionId === "proj-x-source",
    );

    sourcePeer.emitEvent(
      "task",
      "task.changed",
      { sessionId: "proj-x-source", action: "snapshot", tasks: [{ id: "1", subject: "Secret proj-x task", status: "pending" }] },
      "proj-x-source",
    );

    await sameReceived;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(leakedEvents.length, 0);
  });
});
