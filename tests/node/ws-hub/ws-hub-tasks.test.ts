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
import { createSessionTaskRpcHandlers } from "../../../extensions/pitasks/index.ts";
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

  const targetPeer = await startPeer("remote-worker", peerDir, "target-pi-sid", "target-coms-sid");
  const senderPeer = await startPeer("lead", senderDir, "sender-pi-sid", "sender-coms-sid");

  // Strip task_store_path & point target cwd to an unreachable path so any disk access fails.
  const targetRegPath = path.join(comsDir, "projects", "test-proj", "agents", `${targetPeer.self.sessionId}.json`);
  const targetReg = JSON.parse(fs.readFileSync(targetRegPath, "utf8"));
  targetReg.cwd = "/nonexistent/remote-container-only";
  targetReg.task_store_path = null;
  fs.writeFileSync(targetRegPath, JSON.stringify(targetReg, null, 2));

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

  it("broadcasts task.changed events for task RPC mutations", async () => {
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
    assert.equal((await updatedEventP).sessionId, sessionId);

    const deletedEventP = nextEvent(
      subscriber,
      (ev) => ev.domain === "task" && ev.event === "task.changed" && (ev.payload as any)?.action === "delete",
    );
    await subscriber.rpc("task", "delete", { taskId: "1" }, { targetSessionId: sessionId });
    assert.equal((await deletedEventP).sessionId, sessionId);
  });

  it("serves GET /api/tasks filtered by session or assignee", async () => {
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

    const apiAll = await httpJson(server.port, "GET", `/api/tasks?session=${sessionId}`);
    assert.equal(apiAll.status, 200);
    assert.equal(apiAll.body.total, 2);
    assert.equal(apiAll.body.inProgress, 1);
    assert.equal(apiAll.body.userPending, 1);
    assert.equal(apiAll.body.tasks[0].project, "pi-config");

    const apiUser = await httpJson(server.port, "GET", "/api/tasks?assignee=user");
    assert.equal(apiUser.status, 200);
    assert.equal(apiUser.body.total, 1);
    assert.equal(apiUser.body.tasks[0].assignee, "user");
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
      "/nonexistent/cwd",
      undefined,
      senderWs,
    );
    assert.equal(count, 1);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].subject, "Auto RPC task");
    assert.equal(store.list()[0].createdBy.session, "sender-coms");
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
});
