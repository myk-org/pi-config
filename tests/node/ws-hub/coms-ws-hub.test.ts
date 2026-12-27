/**
 * Real-contract integration tests for COMS & Confirmation bridge over `pi-ws-server` (#1891).
 *
 * Zero mocks: drives real `startPiWsServer({ port: 0 })`, real `createComsPeerRuntime`,
 * real `createSubagentConfirmBridgeServer` + `createParentConfirmBridgeUi`, and real `buildPodmanRunArgs`.
 */

import { loadScores } from "../../../extensions/orchestrator/memory-scoring.js";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import {
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";
import {
  createWsHubClient,
  type WsHubClient,
} from "../../../extensions/shared/ws-hub-client.ts";
import {
  createComsPeerRuntime,
  type ComsPeerRuntime,
} from "../../../extensions/coms/coms-p2p.ts";
import {
  WS_HUB_ENDPOINT_PREFIX,
  acquireWsHubAutostartLease,
  fetchWsHubComsPeers,
  isWsHubEndpoint,
  releaseWsHubAutostartLease,
  renewWsHubAutostartLease,
} from "../../../extensions/coms/coms-registry.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { registerWsHub } from "../../../extensions/ws-hub/index.ts";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import {
  CONFIRM_BRIDGE_URL_ENV,
  CONFIRM_BRIDGE_TOKEN_ENV,
  createSubagentConfirmBridgeServer,
  createParentConfirmBridgeUi,
} from "../../../extensions/orchestrator/subagent-confirm-bridge.ts";
import {
  buildPodmanRunArgs,
  revokeHostPiWsPeerToken,
  validatePodmanWsHubBind,
} from "../../../scripts/podman-peer-image.mjs";
import { createComsHandler } from "../../../scripts/ws-hub/coms-handler.ts";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";

const servers: PiWsServerHandle[] = [];
const runtimes: ComsPeerRuntime[] = [];
const clients: WsHubClient[] = [];
const sockets: WebSocket[] = [];
const tmpDirs: string[] = [];
const envRestorers: Array<() => void> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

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

function nextWelcome(client: WsHubClient, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const off = client.onWelcome(() => {
      clearTimeout(timer);
      off();
      resolve();
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error("welcome timeout"));
    }, timeoutMs);
    timer.unref?.();
  });
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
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
        res.on("data", (c: string) => (raw += c));
        res.on("end", () => {
          let body: any = null;
          try { body = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function upgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    sockets.push(ws);
    let settled = false;
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch {}
      resolve(status);
    };
    ws.on("unexpected-response", (_req, res) => finish(res.statusCode ?? 0));
    ws.on("open", () => finish(101));
    ws.on("error", () => {
      if (!settled) {
        settled = true;
        reject(new Error(`upgrade failed: ${url}`));
      }
    });
  });
}

interface FakePeerHarness {
  runtime: ComsPeerRuntime;
  tools: Map<string, any>;
  sentMessages: Array<{ msg: any; opts: any }>;
  emit: (event: string, payload: any) => Promise<void>;
  ctx: any;
  shutdownCalls: () => number;
}

async function bootWsPeer(opts: {
  name: string;
  sessionId: string;
  project: string;
  cwd: string;
  comsDir: string;
  wsHubUrl: string;
  explicit?: boolean;
  mode?: "tui" | "rpc";
}): Promise<FakePeerHarness> {
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  const branchEntries: any[] = [];
  let shutdownCount = 0;

  const pi: any = {
    events: new EventEmitter(),
    on(event: string, fn: (ev: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    registerFlag() {},
    getFlag() { return undefined; },
    sendMessage(msg: any, sendOpts?: any) {
      sentMessages.push({ msg, opts: sendOpts });
    },
    sendUserMessage(content: any, sendOpts?: any) {
      sentMessages.push({ msg: { customType: "user", content }, opts: sendOpts });
    },
  };

  const ctx: any = {
    cwd: opts.cwd,
    hasUI: false,
    mode: opts.mode ?? "tui",
    model: { provider: "test", id: "test-model" },
    isIdle: () => true,
    shutdown: () => { shutdownCount++; },
    getContextUsage: () => ({ percent: 12 }),
    sessionManager: {
      getSessionId: () => `pi-${opts.sessionId}`,
      getBranch: () => branchEntries,
      getEntries: () => branchEntries,
      getSessionFile: () => "",
    },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
    },
  };

  const runtime = createComsPeerRuntime(pi, {
    deferred: true,
    comsDir: opts.comsDir,
    sessionId: opts.sessionId,
    wsHubUrl: opts.wsHubUrl,
    allowSubagentChild: true,
    registerSignalHandlers: false,
  });
  runtimes.push(runtime);

  const self = await runtime.start(ctx, {
    flags: {
      cname: opts.name,
      project: opts.project,
      explicit: opts.explicit,
    },
    sessionId: opts.sessionId,
    wsHubUrl: opts.wsHubUrl,
  });
  assert.ok(self, `peer ${opts.name} failed to start`);

  const emit = async (event: string, payload: any) => {
    if (event === "agent_end" && Array.isArray(payload?.messages)) {
      for (const m of payload.messages) {
        branchEntries.push({ type: "message", message: m });
      }
    }
    for (const fn of handlers.get(event) ?? []) {
      await fn(payload, ctx);
    }
  };

  return { runtime, tools, sentMessages, emit, ctx, shutdownCalls: () => shutdownCount };
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try { await rt.stop({ reason: "stop" }); } catch {}
  }
  for (const c of clients.splice(0)) {
    try { c.close(); } catch {}
  }
  for (const s of sockets.splice(0)) {
    try { s.terminate(); } catch {}
  }
  for (const srv of servers.splice(0)) {
    try { await srv.stop(); } catch {}
  }
  for (const restore of envRestorers.splice(0).reverse()) {
    try { restore(); } catch {}
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

async function connectPeerClient(
  port: number,
  sessionId: string,
  opts: { name?: string; project?: string; cwd?: string; register?: boolean } = {},
): Promise<WsHubClient> {
  const name = opts.name ?? sessionId;
  const project = opts.project ?? "demo";
  const cwd = opts.cwd ?? "/tmp/coms-test";
  const client = createWsHubClient({
    url: `ws://127.0.0.1:${port}/ws/peer`,
    hello: { sessionId, project, cwd, cname: name },
  });
  clients.push(client);
  client.connect();
  await nextWelcome(client);
  if (opts.register !== false) {
    await client.rpc("coms", "register", { name, project, cwd });
  }
  return client;
}

describe("COMS & Confirm bridge over pi-ws-server (#1891)", () => {
  it("lists live peers via coms_peers even when local COMS is inactive", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-peers-");
    const comsDir = path.join(workspace, "coms");
    const prevWsUrl = process.env.PI_WS_URL;
    envRestorers.push(withIsolatedComsEnv(comsDir), () => {
      if (prevWsUrl === undefined) delete process.env.PI_WS_URL; else process.env.PI_WS_URL = prevWsUrl;
    });
    process.env.PI_WS_URL = wsUrl;

    const sender = await bootWsPeer({ name: "alpha", sessionId: "ws-alpha", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });
    const receiver = await bootWsPeer({ name: "beta", sessionId: "ws-beta", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });
    await bootWsPeer({ name: "secret-peer", sessionId: "ws-secret", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl, explicit: true });

    assert.equal(sender.tools.has("coms_list"), false);
    assert.equal(sender.runtime.getSelf()?.endpoint, `${WS_HUB_ENDPOINT_PREFIX}ws-alpha`);
    assert.equal(isWsHubEndpoint(receiver.runtime.getSelf()?.endpoint), true);
    assert.equal(fs.existsSync(path.join(comsDir, "sockets")), false);

    const observerTools = new Map<string, any>();
    const observerPi: any = {
      events: new EventEmitter(),
      on() {},
      registerTool(t: any) { observerTools.set(t.name, t); },
      registerCommand() {},
      registerShortcut() {},
      registerMessageRenderer() {},
      registerFlag() {},
      getFlag() { return undefined; },
      getActiveTools: () => [...observerTools.keys()],
      setActiveTools() {},
    };
    const obs = registerComs(observerPi, { comsDir, allowSubagentChild: true, registerSignalHandlers: false });
    runtimes.push(obs.runtime);
    assert.equal(observerTools.has("coms_list"), false);

    const defaultPeers = await observerTools.get("coms_peers").execute("p1", { project: "demo" });
    assert.match(defaultPeers.content[0].text, /beta/);
    assert.match(defaultPeers.content[0].text, /id:ws-beta/);
    assert.match(defaultPeers.content[0].text, /model:test\/test-model/);
    assert.doesNotMatch(defaultPeers.content[0].text, /secret-peer/);

    const withExplicit = await observerTools.get("coms_peers").execute("p2", { project: "demo", include_explicit: true });
    assert.match(withExplicit.content[0].text, /secret-peer/);

    const hubFetched = await fetchWsHubComsPeers({ project: "demo", wsHubUrl: wsUrl });
    assert.equal(hubFetched?.length, 3);
  });

  it("delivers coms_send prompts with auto-captured replies over pi-ws-server", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-send-");
    const comsDir = path.join(workspace, "coms");
    envRestorers.push(withIsolatedComsEnv(comsDir));

    const sender = await bootWsPeer({ name: "alpha", sessionId: "ws-alpha-s", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });
    const receiver = await bootWsPeer({ name: "beta", sessionId: "ws-beta-s", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });

    const sendRes = await sender.tools.get("coms_send").execute("c2", { target: "beta", prompt: "ping over ws" });
    assert.equal(sendRes.details.target, "beta");

    await waitFor(() => receiver.sentMessages.some((m) => m.msg.customType === "coms-inbound"));
    const inbound = receiver.sentMessages.find((m) => m.msg.customType === "coms-inbound")!;
    await receiver.emit("message_start", { message: { role: "custom", customType: "coms-inbound", details: inbound.msg.details } });
    await receiver.emit("agent_end", {
      messages: [{ role: "assistant", content: [{ type: "text", text: "pong over ws" }] }],
    });

    await waitFor(() => sender.sentMessages.some((m) => m.msg.customType === "coms-response"));
    const reply = sender.sentMessages.find((m) => m.msg.customType === "coms-response")!;
    assert.match(String(reply.msg.content), /pong over ws/);
  });

  it("delivers mid-turn steer=true with a terminal steered receipt", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-steer-");
    const comsDir = path.join(workspace, "coms");
    envRestorers.push(withIsolatedComsEnv(comsDir));

    const sender = await bootWsPeer({ name: "lead", sessionId: "ws-lead", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });
    const worker = await bootWsPeer({ name: "worker", sessionId: "ws-worker", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });

    await sender.tools.get("coms_send").execute("s1", { target: "worker", prompt: "start long task" });
    await waitFor(() => worker.sentMessages.some((m) => m.msg.customType === "coms-inbound"));

    const steerRes = await sender.tools.get("coms_send").execute("s2", {
      target: "worker",
      prompt: "use port 8080 instead",
      steer: true,
    });
    assert.ok(steerRes.details.msg_id);
    await waitFor(() => worker.sentMessages.some((m) => m.msg.details?.steer === true));

    await waitFor(async () => {
      const getRes = await sender.tools.get("coms_get").execute("s3", { msg_id: steerRes.details.msg_id });
      return getRes.details.status === "complete" && getRes.details.error === "steered";
    });
    const getRes = await sender.tools.get("coms_get").execute("s3", { msg_id: steerRes.details.msg_id });
    assert.equal(getRes.details.status, "complete");
    assert.equal(getRes.details.error, "steered");
  });

  it("preserves durable priority-FIFO queue order across pi-ws-server restarts", async () => {
    const tmp = makeTmpDir("coms-ws-durable-");
    const queuePath = path.join(tmp, "ws-hub-queue.json");
    const first = await startServer({ comsQueuePath: queuePath });
    const port = first.port;

    // Register dur-target once so it is a known peer, then disconnect it offline.
    const initialTarget = await connectPeerClient(port, "dur-target", { cwd: tmp });
    initialTarget.close();
    await waitFor(() => !first.hub.isPeerConnected("dur-target"));

    const sender = await connectPeerClient(port, "dur-sender", { cwd: tmp });

    const r1 = await sender.rpc<any>("coms", "send", {
      msg_id: "m-normal-1",
      targetSessionId: "dur-target",
      prompt: "first normal",
    });
    assert.equal(r1.delivery, "queued");
    assert.equal(r1.deduplicated, false);

    await sender.rpc("coms", "send", {
      msg_id: "m-normal-2",
      targetSessionId: "dur-target",
      prompt: "second normal",
    });
    await sender.rpc("coms", "send", {
      msg_id: "m-urgent",
      targetSessionId: "dur-target",
      prompt: "urgent priority",
      priority: true,
    });

    sender.close();
    await first.stop();

    const second = await startServer({ port, comsQueuePath: queuePath });
    const receivedOrder: string[] = [];
    const target = createWsHubClient({
      url: `ws://127.0.0.1:${second.port}/ws/peer`,
      hello: { sessionId: "dur-target", project: "demo", cwd: tmp, cname: "dur-target" },
    });
    clients.push(target);
    target.handleRpc("coms", "deliver", (params) => {
      receivedOrder.push(String(params?.msg_id));
      return { ok: true };
    });
    target.connect();
    await nextWelcome(target);
    await target.rpc("coms", "register", { name: "dur-target", project: "demo", cwd: tmp });

    await waitFor(() => receivedOrder.length === 3);
    assert.deepEqual(receivedOrder, ["m-urgent", "m-normal-1", "m-normal-2"]);
  });

  it("deduplicates retried msg_id across pi-ws-server restarts", async () => {
    const tmp = makeTmpDir("coms-ws-dedup-");
    const queuePath = path.join(tmp, "ws-hub-queue.json");
    const first = await startServer({ comsQueuePath: queuePath });
    const port = first.port;

    const target = await connectPeerClient(port, "dedup-target", { cwd: tmp });
    target.close();
    await waitFor(() => !first.hub.isPeerConnected("dedup-target"));

    const sender = await connectPeerClient(port, "dedup-sender", { cwd: tmp });
    const firstSend = await sender.rpc<any>("coms", "send", {
      msg_id: "m-dup-1",
      targetSessionId: "dedup-target",
      prompt: "idempotent payload",
    });
    assert.equal(firstSend.deduplicated, false);

    const dupBeforeRestart = await sender.rpc<any>("coms", "send", {
      msg_id: "m-dup-1",
      targetSessionId: "dedup-target",
      prompt: "idempotent payload",
    });
    assert.equal(dupBeforeRestart.deduplicated, true);

    sender.close();
    await first.stop();

    const second = await startServer({ port, comsQueuePath: queuePath });
    const sender2 = await connectPeerClient(second.port, "dedup-sender", { cwd: tmp });
    const dupAfterRestart = await sender2.rpc<any>("coms", "send", {
      msg_id: "m-dup-1",
      targetSessionId: "dedup-target",
      prompt: "idempotent payload",
    });
    assert.equal(dupAfterRestart.deduplicated, true);
  });

  it("broadcasts to all non-explicit same-project peers", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-bcast-");
    const comsDir = path.join(workspace, "coms");
    envRestorers.push(withIsolatedComsEnv(comsDir));

    const hub = await bootWsPeer({ name: "hub", sessionId: "ws-hub-1", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });
    const w1 = await bootWsPeer({ name: "w1", sessionId: "ws-w1", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });
    const w2 = await bootWsPeer({ name: "w2", sessionId: "ws-w2", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });
    const exp = await bootWsPeer({ name: "hidden", sessionId: "ws-exp", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl, explicit: true });

    const bcast = await hub.tools.get("coms_broadcast").execute("b1", { targets: ["*"], prompt: "sync now" });
    assert.equal(bcast.details.sent, 2);
    assert.equal(bcast.details.failed, 0);
    await waitFor(() =>
      w1.sentMessages.some((m) => m.msg.customType === "coms-inbound") &&
      w2.sentMessages.some((m) => m.msg.customType === "coms-inbound"),
    );
    assert.equal(exp.sentMessages.filter((m) => m.msg.customType === "coms-inbound").length, 0);
  });

  it("supports queue inspect, edit, prioritize, and clear over pi-ws-server", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-qmanage-");
    const comsDir = path.join(workspace, "coms");
    envRestorers.push(withIsolatedComsEnv(comsDir));

    const hub = await bootWsPeer({ name: "hub", sessionId: "ws-hub-q", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });
    const w1 = await bootWsPeer({ name: "w1", sessionId: "ws-w1-q", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });

    await hub.tools.get("coms_send").execute("q0", { target: "w1", prompt: "active prompt" });
    await waitFor(() => w1.sentMessages.some((m) => m.msg.customType === "coms-inbound"));

    const q1 = await hub.tools.get("coms_send").execute("q1", { target: "w1", prompt: "queued one" });
    const q2 = await hub.tools.get("coms_send").execute("q2", { target: "w1", prompt: "queued two" });

    const inspect = await hub.tools.get("coms_queue_inspect").execute("qi", { target: "w1" });
    assert.equal(inspect.details.items.length, 2);
    const previewId = inspect.details.previewId as string;

    await hub.tools.get("coms_queue_edit").execute("qe", {
      target: "w1",
      msg_id: q2.details.msg_id,
      new_content: "queued two edited",
    });
    await hub.tools.get("coms_queue_prioritize").execute("qp", {
      target: "w1",
      msg_id: q2.details.msg_id,
    });
    const pendingItems = w1.runtime.listLocalInboundQueue().filter((i) => i.status === "pending");
    assert.equal(pendingItems[0]?.msg_id, q2.details.msg_id);
    assert.equal(pendingItems[0]?.prompt, "queued two edited");

    const cleared = await hub.tools.get("coms_queue_clear").execute("qc", { target: "w1", preview_id: previewId });
    assert.equal(cleared.details.affected, 2);
    assert.equal(w1.runtime.listLocalInboundQueue().filter((i) => i.status === "pending").length, 0);
    assert.ok(q1.details.msg_id);
  });

  it("rejects /api/coms/shutdown with an invalid shutdown token", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-shut-bad-");
    const comsDir = path.join(workspace, "coms");
    const prevSup = process.env.PI_COMS_SUPERVISED_PEER;
    const prevTok = process.env.PI_COMS_SHUTDOWN_TOKEN;
    const prevInst = process.env.PI_COMS_INSTANCE_ID;
    envRestorers.push(withIsolatedComsEnv(comsDir), () => {
      if (prevSup === undefined) delete process.env.PI_COMS_SUPERVISED_PEER; else process.env.PI_COMS_SUPERVISED_PEER = prevSup;
      if (prevTok === undefined) delete process.env.PI_COMS_SHUTDOWN_TOKEN; else process.env.PI_COMS_SHUTDOWN_TOKEN = prevTok;
      if (prevInst === undefined) delete process.env.PI_COMS_INSTANCE_ID; else process.env.PI_COMS_INSTANCE_ID = prevInst;
    });

    process.env.PI_COMS_SUPERVISED_PEER = "1";
    process.env.PI_COMS_SHUTDOWN_TOKEN = "secret-shutdown-token-bad";
    process.env.PI_COMS_INSTANCE_ID = "inst-ws-shutdown-bad";

    const peer = await bootWsPeer({
      name: "worker-rpc-bad",
      sessionId: "ws-shut-bad",
      project: "demo",
      cwd: workspace,
      comsDir,
      wsHubUrl: wsUrl,
      mode: "rpc",
    });

    const bad = await httpJson(server.port, "POST", "/api/coms/shutdown", {
      body: { instanceId: "inst-ws-shutdown-bad", shutdownToken: "wrong-token" },
    });
    assert.equal(bad.status, 403);
    assert.equal(peer.shutdownCalls(), 0);
  });

  it("runs ctx.shutdown() on supervised RPC peers with a valid shutdown token", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-shut-ok-");
    const comsDir = path.join(workspace, "coms");
    const prevSup = process.env.PI_COMS_SUPERVISED_PEER;
    const prevTok = process.env.PI_COMS_SHUTDOWN_TOKEN;
    const prevInst = process.env.PI_COMS_INSTANCE_ID;
    envRestorers.push(withIsolatedComsEnv(comsDir), () => {
      if (prevSup === undefined) delete process.env.PI_COMS_SUPERVISED_PEER; else process.env.PI_COMS_SUPERVISED_PEER = prevSup;
      if (prevTok === undefined) delete process.env.PI_COMS_SHUTDOWN_TOKEN; else process.env.PI_COMS_SHUTDOWN_TOKEN = prevTok;
      if (prevInst === undefined) delete process.env.PI_COMS_INSTANCE_ID; else process.env.PI_COMS_INSTANCE_ID = prevInst;
    });

    process.env.PI_COMS_SUPERVISED_PEER = "1";
    process.env.PI_COMS_SHUTDOWN_TOKEN = "secret-shutdown-token-ok";
    process.env.PI_COMS_INSTANCE_ID = "inst-ws-shutdown-ok";

    const peer = await bootWsPeer({
      name: "worker-rpc-ok",
      sessionId: "ws-shut-ok",
      project: "demo",
      cwd: workspace,
      comsDir,
      wsHubUrl: wsUrl,
      mode: "rpc",
    });

    const good = await httpJson(server.port, "POST", "/api/coms/shutdown", {
      body: { instanceId: "inst-ws-shutdown-ok", shutdownToken: "secret-shutdown-token-ok", reason: "supervisor_SIGTERM" },
    });
    assert.equal(good.status, 200);
    assert.equal(good.body.ok, true);
    await waitFor(() => peer.shutdownCalls() === 1);
  });

  it("forwards confirm.request select and notify prompts to the interactive parent TUI", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    const parentClient = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "parent-tui-1", project: "demo", cwd: "/tmp/parent", capabilities: ["session", "confirm"] },
    });
    clients.push(parentClient);

    const notifications: string[] = [];
    const liveParentCtx: any = {
      cwd: "/tmp/parent",
      hasUI: true,
      mode: "tui",
      ui: {
        notify: (msg: string) => notifications.push(msg),
        select: async (_title: string, opts: string[]) => opts[0],
      },
    };
    createSubagentConfirmBridgeServer({ events: new EventEmitter(), on() {} } as any, {
      wsClient: parentClient,
      getLiveCtx: () => liveParentCtx,
      bridgedUi: { select: async (_ctx: any, _title: string, opts: string[]) => opts[0] } as any,
      parentEnv: {},
    });
    parentClient.connect();
    await nextWelcome(parentClient);

    const issued = await parentClient.rpc<{ confirmToken: string; tokenId: string }>("confirm", "issue_token", {
      agentName: "docs-fetcher",
      mode: "async",
      cwd: "/tmp/parent",
    });
    const childUi = createParentConfirmBridgeUi({
      env: {
        PI_SUBAGENT_CHILD: "1",
        [CONFIRM_BRIDGE_URL_ENV]: `${base}/ws/client`,
        [CONFIRM_BRIDGE_TOKEN_ENV]: issued.confirmToken,
      },
      selectTimeoutMs: 5_000,
    })!;

    assert.equal(await childUi.select("Allow git push?", ["Allow once", "Deny"]), "Allow once");
    await childUi.notify("Pushed branch", "info");
    assert.ok(notifications.some((n) => n.includes("docs-fetcher") && n.includes("Pushed branch")));
  });

  it("fails closed when confirm.request uses an invalid token", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    const badUi = createParentConfirmBridgeUi({
      env: {
        PI_SUBAGENT_CHILD: "1",
        [CONFIRM_BRIDGE_URL_ENV]: `${base}/ws/client`,
        [CONFIRM_BRIDGE_TOKEN_ENV]: "f".repeat(64),
      },
      selectTimeoutMs: 3_000,
    })!;
    assert.equal(await badUi.select("Allow?", ["Yes", "No"]), undefined);
  });

  it("revokes confirm tokens when the parent session disconnects", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    const parentClient = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "parent-tui-disc", project: "demo", cwd: "/tmp/parent", capabilities: ["session", "confirm"] },
    });
    clients.push(parentClient);
    parentClient.connect();
    await nextWelcome(parentClient);

    const issued = await parentClient.rpc<{ confirmToken: string; tokenId: string }>("confirm", "issue_token", {
      agentName: "docs-fetcher",
      mode: "async",
      cwd: "/tmp/parent",
    });
    const childUi = createParentConfirmBridgeUi({
      env: {
        PI_SUBAGENT_CHILD: "1",
        [CONFIRM_BRIDGE_URL_ENV]: `${base}/ws/client`,
        [CONFIRM_BRIDGE_TOKEN_ENV]: issued.confirmToken,
      },
      selectTimeoutMs: 3_000,
    })!;

    parentClient.close();
    await waitFor(() => server.confirmHandler.activeTokenCount() === 0);
    assert.equal(await childUi.select("After disconnect?", ["Yes", "No"]), undefined);
  });

  it("rejects host.containers.internal /ws/peer upgrades without a bearer token", async () => {
    const server = await startServer();
    assert.equal(
      await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/peer`, {
        Host: `host.containers.internal:${server.port}`,
      }),
      403,
    );
  });

  it("accepts host.containers.internal /ws/peer upgrades with a minted peer bearer token", async () => {
    const server = await startServer();
    const peerToken = server.tokenStore.mint({ role: "peer", label: "podman:w1" });
    assert.equal(
      await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/peer`, {
        Host: `host.containers.internal:${server.port}`,
        Authorization: `Bearer ${peerToken.token}`,
      }),
      101,
    );
  });

  it("configures Podman run args for host.containers.internal without legacy COMS socket mounts", async () => {
    const server = await startServer();
    const peerToken = server.tokenStore.mint({ role: "peer", label: "podman:w1" });

    const argv = buildPodmanRunArgs({
      containerName: "pi-peer-demo-w1-deadbeef",
      imageTag: "localhost/pi-peer:test",
      piConfigDir: "/opt/src/pi-config",
      agentDir: "/tmp/agent",
      entrypointPath: "/opt/src/pi-config/scripts/podman-peer-entrypoint.sh",
      gitconfigSeedPath: "/tmp/gitconfig.seed",
      workspacePath: "/tmp/workspace",
      comsDir: "/tmp/coms",
      cname: "w1",
      project: "demo",
      wsHubPort: server.port,
      wsHubTokenEnv: true,
      env: { PI_WS_TOKEN: peerToken.token },
    });

    assert.equal(argv.some((a: string) => a.includes("/tmp/coms/sockets")), false);
    assert.equal(argv.some((a: string) => a.includes("/tmp/coms/projects/demo")), false);
    assert.ok(argv.includes("PI_WS_HOST=host.containers.internal"));
    assert.ok(argv.includes(`PI_WS_PORT=${server.port}`));
    assert.ok(argv.includes(`PI_WS_URL=ws://host.containers.internal:${server.port}/ws/peer`));
    assert.ok(argv.includes("PI_WS_TOKEN"));
    assert.equal(argv.some((a: string) => a.includes(peerToken.token)), false);
  });

  // ── Focused regression tests for PR #1909 review fixes ────────────────

  it("returns queue_full when offline sender reply queue reaches MAX_QUEUE_PER_PEER", async () => {
    const server = await startServer();
    const sender = await connectPeerClient(server.port, "rep-sender");
    const target = await connectPeerClient(server.port, "rep-target");
    target.handleRpc("coms", "deliver", () => ({ ok: true }));

    // Send 501 messages to establish reply routes, then disconnect sender so replies buffer.
    for (let i = 0; i < 501; i++) {
      await sender.rpc("coms", "send", {
        msg_id: `rep-msg-${i}`,
        targetSessionId: "rep-target",
        prompt: `p-${i}`,
      });
    }
    sender.close();
    await waitFor(() => !server.hub.isPeerConnected("rep-sender"));

    for (let i = 0; i < 500; i++) {
      const okRes = await target.rpc<any>("coms", "reply", {
        msg_id: `rep-msg-${i}`,
        response: `ans-${i}`,
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.queued, true);
    }

    const overflow = await target.rpc<any>("coms", "reply", {
      msg_id: "rep-msg-500",
      response: "ans-500",
    });
    assert.equal(overflow.ok, false);
    assert.equal(overflow.queued, false);
    assert.equal(overflow.reason, "queue_full");
  });

  it("deduplicates duplicate msg_id delivery on recipient coms-p2p runtime", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-recv-dedup-");
    const comsDir = path.join(workspace, "coms");
    envRestorers.push(withIsolatedComsEnv(comsDir));

    const receiver = await bootWsPeer({ name: "recv-dup", sessionId: "ws-recv-dup", project: "demo", cwd: workspace, comsDir, wsHubUrl: wsUrl });

    const payload = {
      msg_id: "dup-deliver-1",
      sender_session: "ws-sender-x",
      sender_name: "sender-x",
      sender_cwd: workspace,
      sender_endpoint: `${WS_HUB_ENDPOINT_PREFIX}ws-sender-x`,
      hops: 0,
      prompt: "run once only",
      origin: "peer",
    };

    const firstAck = await server.hub.invokePeerRpc<any>("ws-recv-dup", "coms", "deliver", payload, 5_000);
    assert.equal(firstAck.ok, true);
    assert.notEqual(firstAck.deduplicated, true);

    // Simulate reconnect flush re-delivering the exact same msg_id after a delivery timeout.
    const secondAck = await server.hub.invokePeerRpc<any>("ws-recv-dup", "coms", "deliver", payload, 5_000);
    assert.equal(secondAck.ok, true);
    assert.equal(secondAck.deduplicated, true);

    const inboundMsgs = receiver.sentMessages.filter((m) => m.msg.customType === "coms-inbound");
    assert.equal(inboundMsgs.length, 1);
  });

  it("rejects loopback pi-ws-server bind addresses for Podman peers with an actionable error", () => {
    const v4 = validatePodmanWsHubBind({ bind: "127.0.0.1", port: 8420 });
    assert.equal(v4.ok, false);
    assert.match(v4.error ?? "", /pi_ws_bind/);
    assert.match(v4.error ?? "", /0\.0\.0\.0/);

    const v6 = validatePodmanWsHubBind({ bind: "::1", port: 8420 });
    assert.equal(v6.ok, false);

    assert.equal(validatePodmanWsHubBind({ bind: "0.0.0.0", port: 8420 }).ok, true);
    assert.equal(validatePodmanWsHubBind({ bind: "192.168.1.50", port: 8420 }).ok, true);
    assert.equal(validatePodmanWsHubBind(null).ok, true);
  });

  it("propagates persist_failed when durable queue file write fails", async () => {
    const tmp = makeTmpDir("coms-ws-persist-fail-");
    // Pointing comsQueuePath to an existing directory makes atomic rename over it fail deterministically (EISDIR).
    const unwritableFilePath = path.join(tmp, "queue-is-a-dir");
    fs.mkdirSync(unwritableFilePath);

    const server = await startServer({ comsQueuePath: unwritableFilePath });
    const target = await connectPeerClient(server.port, "pf-target", { cwd: tmp });
    target.close();
    await waitFor(() => !server.hub.isPeerConnected("pf-target"));

    const sender = await connectPeerClient(server.port, "pf-sender", { cwd: tmp });
    await assert.rejects(
      () =>
        sender.rpc("coms", "send", {
          msg_id: "m-persist-fail",
          targetSessionId: "pf-target",
          prompt: "must not falsely queue",
        }),
      /persist_failed|Failed to persist/i,
    );
    assert.equal(server.comsHandler.getQueuedCount("pf-target"), 0);
    assert.equal(server.comsHandler.getSeenRecord("m-persist-fail"), null);
  });

  it("preserves concurrently enqueued messages while flushing durable queue across await boundaries", async () => {
    let connected = false;
    const delivered: string[] = [];
    let notifyFirstInFlight!: () => void;
    const firstInFlight = new Promise<void>((r) => { notifyFirstInFlight = r; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const fakeHub: any = {
      isPeerConnected: (sid: string) => sid === "flush-target" && connected,
      invokePeerRpc: async (_sid: string, _domain: string, _method: string, params: any) => {
        const id = String(params?.msg_id);
        if (id === "m-flush-1") {
          notifyFirstInFlight();
          await firstGate;
        }
        delivered.push(id);
        return { ok: true };
      },
      broadcastEvent() {},
      broadcastEventToPeers() {},
    };
    const handler = createComsHandler({ hub: fakeHub, queueStorePath: null });

    const rpcCtx = (callerSessionId: string): any => ({
      callerRole: "peer",
      callerSessionId,
      remoteCaller: false,
      broadcastEvent() {},
      callPeerRpc: async () => ({}),
      forwardToPeer: async () => ({}),
    });

    // Register target, then disconnect so m-flush-1 enters the durable queue.
    await handler.onRpc!(
      rpcCtx("flush-target"),
      { type: "rpc.request", msgId: "reg", domain: "coms", method: "register", params: { name: "flush-target", project: "demo" } },
    );
    handler.onPeerDisconnect?.("flush-target");

    await handler.onRpc!(
      rpcCtx("flush-sender"),
      { type: "rpc.request", msgId: "s1", domain: "coms", method: "send", params: { msg_id: "m-flush-1", targetSessionId: "flush-target", prompt: "first" } },
    );

    // Reconnect and trigger flushQueuesForPeer via register; pause inside invokePeerRpc for m-flush-1.
    connected = true;
    await handler.onRpc!(
      rpcCtx("flush-target"),
      { type: "rpc.request", msgId: "reg2", domain: "coms", method: "register", params: { name: "flush-target", project: "demo" } },
    );
    await firstInFlight;

    // While flush is awaiting m-flush-1, enqueue m-flush-2 (which replaces the array in `queues`).
    connected = false;
    await handler.onRpc!(
      rpcCtx("flush-sender"),
      { type: "rpc.request", msgId: "s2", domain: "coms", method: "send", params: { msg_id: "m-flush-2", targetSessionId: "flush-target", prompt: "second" } },
    );
    connected = true;
    releaseFirst();

    await waitFor(() => delivered.length === 2);
    assert.deepEqual(delivered, ["m-flush-1", "m-flush-2"]);
    assert.equal(handler.getQueuedCount("flush-target"), 0);
  });

  it("delivers a message and a reply that a busy peer answered too late on the next heartbeat", async () => {
    let busy = true;
    const delivered: Array<{ method: string; msg_id: string; buffered_offline?: boolean }> = [];
    const fakeHub: any = {
      isPeerConnected: () => true,
      invokePeerRpc: async (_sid: string, _domain: string, method: string, params: any, timeoutMs: number) => {
        if (busy) assert.ok(timeoutMs < 15_000, `${method} must answer before the caller's 15 s limit`);
        if (busy) throw Object.assign(new Error("timeout"), { code: "timeout" });
        delivered.push({ method, msg_id: params.msg_id, buffered_offline: params.buffered_offline });
        return { ok: true };
      },
      broadcastEvent() {},
      broadcastEventToPeers() {},
    };
    const handler = createComsHandler({ hub: fakeHub, queueStorePath: null });
    const rpc = (callerSessionId: string, method: string, params: Record<string, unknown>) =>
      handler.onRpc!({ callerRole: "peer", callerSessionId, remoteCaller: false } as any, {
        type: "rpc.request", msgId: method, domain: "coms", method, params,
      }) as Promise<any>;
    await rpc("busy-peer", "register", { name: "busy-peer", project: "demo" });
    await rpc("other-peer", "register", { name: "other-peer", project: "demo" });

    const sent = await rpc("other-peer", "send", { msg_id: "late-msg", targetSessionId: "busy-peer", prompt: "hello" });
    assert.equal(sent.delivery, "queued");
    const replied = await rpc("other-peer", "reply", { msg_id: "late-reply", targetSessionId: "busy-peer", response: "done" });
    assert.equal(replied.queued, true);

    busy = false;
    await rpc("busy-peer", "heartbeat", {});
    await waitFor(() => delivered.length === 2);
    assert.deepEqual(delivered, [
      { method: "deliver", msg_id: "late-msg", buffered_offline: undefined },
      { method: "reply", msg_id: "late-reply", buffered_offline: true },
    ]);
    assert.equal(handler.getQueuedCount("busy-peer"), 0);
  });

  it("rejects coms.send from non-peer /ws/client callers", async () => {
    const server = await startServer();
    await connectPeerClient(server.port, "auth-target");

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/client`,
    });
    clients.push(client);
    client.connect();
    await nextWelcome(client);

    await assert.rejects(
      () =>
        client.rpc("coms", "send", {
          targetSessionId: "auth-target",
          sender_session: "spoofed-peer",
          prompt: "unauthorized",
        }),
      /unauthorized|authenticated \/ws\/peer/i,
    );
  });

  it("derives coms.send sender_session strictly from authenticated callerSessionId", async () => {
    const server = await startServer();
    const receivedSenders: string[] = [];
    const target = await connectPeerClient(server.port, "strict-target");
    target.handleRpc("coms", "deliver", (params) => {
      receivedSenders.push(String(params?.sender_session));
      return { ok: true };
    });

    const sender = await connectPeerClient(server.port, "real-sender");
    await sender.rpc("coms", "send", {
      targetSessionId: "strict-target",
      sender_session: "impersonated-peer",
      sender_endpoint: "ws-hub://impersonated-peer",
      prompt: "hello",
    });
    assert.deepEqual(receivedSenders, ["real-sender"]);
  });

  it("rejects coms.reply from a peer that is not the recorded route target", async () => {
    const server = await startServer();
    const sender = await connectPeerClient(server.port, "route-sender");
    const target = await connectPeerClient(server.port, "route-target");
    const attacker = await connectPeerClient(server.port, "route-attacker");
    target.handleRpc("coms", "deliver", () => ({ ok: true }));

    await sender.rpc("coms", "send", {
      msg_id: "routed-msg-1",
      targetSessionId: "route-target",
      prompt: "confidential",
    });

    await assert.rejects(
      () =>
        attacker.rpc("coms", "reply", {
          msg_id: "routed-msg-1",
          response: "spoofed reply",
        }),
      /unauthorized|not authorized to reply/i,
    );
  });

  it("rejects coms.card.update spoofing another peer's session id", async () => {
    const server = await startServer();
    await connectPeerClient(server.port, "victim-peer", { name: "victim" });
    const attacker = await connectPeerClient(server.port, "attacker-peer", { name: "attacker" });

    // Attacker tries to overwrite victim's card by passing victim's coms_session_id in params.
    await attacker.rpc("coms", "card.update", {
      coms_session_id: "victim-peer",
      purpose: "hijacked-purpose",
    });

    const peers = server.comsHandler.getPeers();
    const victim = peers.find((p) => p.coms_session_id === "victim-peer");
    const atk = peers.find((p) => p.coms_session_id === "attacker-peer");
    assert.equal(victim?.purpose, "");
    assert.equal(atk?.purpose, "hijacked-purpose");
  });

  it("rejects offline queuing for unknown targetSessionId that never registered", async () => {
    const server = await startServer();
    const sender = await connectPeerClient(server.port, "unk-sender");

    await assert.rejects(
      () =>
        sender.rpc("coms", "send", {
          msg_id: "m-unknown-1",
          targetSessionId: "never-registered-peer",
          prompt: "spray",
        }),
      /unknown_target|unknown peer session/i,
    );
    assert.equal(server.comsHandler.getQueuedCount("never-registered-peer"), 0);
  });

  it("prunes persisted durable queue entries older than 24h TTL on startup", async () => {
    const tmp = makeTmpDir("coms-ws-ttl-");
    const queuePath = path.join(tmp, "ws-hub-queue.json");
    const nowMs = Date.now();
    const expiredIso = new Date(nowMs - 25 * 60 * 60 * 1_000).toISOString();
    const freshIso = new Date(nowMs - 60 * 1_000).toISOString();

    fs.writeFileSync(
      queuePath,
      JSON.stringify({
        version: 1,
        queues: {
          "ttl-target": [
            {
              msg_id: "m-expired",
              targetSessionId: "ttl-target",
              sender_session: "ttl-sender",
              sender_name: "ttl-sender",
              sender_cwd: tmp,
              sender_endpoint: "ws-hub://ttl-sender",
              hops: 0,
              prompt: "stale",
              origin: "peer",
              queued_at: expiredIso,
              timestamp: expiredIso,
            },
            {
              msg_id: "m-fresh",
              targetSessionId: "ttl-target",
              sender_session: "ttl-sender",
              sender_name: "ttl-sender",
              sender_cwd: tmp,
              sender_endpoint: "ws-hub://ttl-sender",
              hops: 0,
              prompt: "fresh",
              origin: "peer",
              queued_at: freshIso,
              timestamp: freshIso,
            },
          ],
        },
        replyQueues: {},
        seenMsgIds: [],
        replyRoutes: [],
        knownPeers: [{ sessionId: "ttl-target", lastSeenAt: nowMs }],
      }),
    );

    const server = await startServer({ comsQueuePath: queuePath });
    assert.equal(server.comsHandler.getQueuedCount("ttl-target"), 1);
  });

  it("caps distinct offline target queues at MAX_OFFLINE_TARGETS", async () => {
    const nowMs = Date.now();
    const fakeHub: any = {
      isPeerConnected: () => false,
      invokePeerRpc: async () => { throw new Error("offline"); },
      broadcastEvent() {},
      broadcastEventToPeers() {},
    };
    const handler = createComsHandler({ hub: fakeHub, queueStorePath: null, now: () => nowMs });

    const rpcCtx = (callerSessionId: string): any => ({
      callerRole: "peer",
      callerSessionId,
      remoteCaller: false,
      broadcastEvent() {},
      callPeerRpc: async () => ({}),
      forwardToPeer: async () => ({}),
    });

    // Register 201 peers, then disconnect them so all 201 are known offline targets.
    for (let i = 0; i < 201; i++) {
      const sid = `cap-target-${i}`;
      await handler.onRpc!(
        rpcCtx(sid),
        { type: "rpc.request", msgId: `reg-${i}`, domain: "coms", method: "register", params: { name: sid, project: "cap" } },
      );
      handler.onPeerDisconnect?.(sid);
    }

    for (let i = 0; i < 200; i++) {
      const res: any = await handler.onRpc!(
        rpcCtx("cap-sender"),
        {
          type: "rpc.request",
          msgId: `s-${i}`,
          domain: "coms",
          method: "send",
          params: { targetSessionId: `cap-target-${i}`, prompt: "hi" },
        },
      );
      assert.equal(res.delivery, "queued");
    }

    await assert.rejects(
      async () =>
        await handler.onRpc!(
          rpcCtx("cap-sender"),
          {
            type: "rpc.request",
            msgId: "s-200",
            domain: "coms",
            method: "send",
            params: { targetSessionId: "cap-target-200", prompt: "overflow" },
          },
        ),
      /offline_targets_limit|Offline target queue limit/i,
    );
  });

  it("revokes minted peer bearer tokens on pi-ws-server via revokeHostPiWsPeerToken", async () => {
    const server = await startServer();
    const minted = server.tokenStore.mint({ role: "peer", label: "podman:revoke-test" });

    assert.equal(
      await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/peer`, {
        Host: `host.containers.internal:${server.port}`,
        Authorization: `Bearer ${minted.token}`,
      }),
      101,
    );

    const revoked = await revokeHostPiWsPeerToken(
      { probeHost: "127.0.0.1", port: server.port },
      minted.tokenId,
    );
    assert.equal(revoked, true);

    assert.equal(
      await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/peer`, {
        Host: `host.containers.internal:${server.port}`,
        Authorization: `Bearer ${minted.token}`,
      }),
      401,
    );
  });

  async function connectRegisteredWsHubPeer(opts: {
    tmpPrefix: string;
    sessionId: string;
    tokenLabel: string;
    tokenMachine: string;
    containerName?: string;
  }): Promise<{ client: WsHubClient; welcome: any; record: any }> {
    const tmp = makeTmpDir(opts.tmpPrefix);
    const server = await startServer();
    const minted = server.tokenStore.mint({
      role: "peer",
      label: opts.tokenLabel,
      machine: opts.tokenMachine,
    });

    const envKeys = [
      "PI_WS_URL",
      "PI_WS_TOKEN",
      "PI_COMS_CONTAINER_NAME",
      "PI_PODMAN_PEER",
      "PI_COMS_SUPERVISED_PEER",
      "PI_SUBAGENT_CHILD",
      "PI_ONESHOT",
    ] as const;
    const savedEnv: Record<string, string | undefined> = {};
    for (const key of envKeys) savedEnv[key] = process.env[key];

    const handlers = new Map<string, (...args: any[]) => any>();
    const pi: any = {
      events: new EventEmitter(),
      on: (ev: string, fn: (...args: any[]) => any) => handlers.set(ev, fn),
      registerCommand: () => {},
      registerTool: () => {},
      sendMessage: () => {},
    };

    envRestorers.push(() => {
      try { handlers.get("session_shutdown")?.(); } catch {}
      resetSessionBridge({ all: true });
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    process.env.PI_WS_URL = `ws://127.0.0.1:${server.port}/ws/peer`;
    process.env.PI_WS_TOKEN = minted.token;
    if (opts.containerName === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
    else process.env.PI_COMS_CONTAINER_NAME = opts.containerName;
    delete process.env.PI_PODMAN_PEER;
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_ONESHOT;

    const connected = new Promise<{ client: WsHubClient; welcome: any }>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("welcome timeout (possible 4003 Token machine mismatch)"));
      }, 5_000);
      timer.unref?.();
      pi.events.once("ws-hub:client-ready", ({ client }: { client: WsHubClient }) => {
        const off = client.onWelcome((welcome) => {
          clearTimeout(timer);
          off();
          resolve({ client, welcome });
        });
      });
    });

    registerWsHub(pi, { stopProcessFn: () => false });

    await handlers.get("session_start")?.(
      { reason: "startup" },
      {
        cwd: tmp,
        hasUI: false,
        mode: "rpc",
        ui: { notify: () => {} },
        sessionManager: { getSessionId: () => opts.sessionId },
      },
    );

    const { client, welcome } = await connected;
    const sessionsRes = await httpJson(server.port, "GET", "/api/sessions");
    assert.equal(sessionsRes.status, 200);
    const record = (sessionsRes.body?.sessions ?? []).find((s: any) => s.sessionId === opts.sessionId);
    assert.ok(record, `connected peer ${opts.sessionId} should appear in /api/sessions`);
    return { client, welcome, record };
  }

  it("completes hello -> welcome with PI_COMS_CONTAINER_NAME when bearer token pins machine (#1918)", async () => {
    const containerName = "pi-peer-demo-worker-1918";
    const sessionId = "podman-peer-1918";
    assert.notEqual(containerName, os.hostname());

    const { client, welcome, record } = await connectRegisteredWsHubPeer({
      tmpPrefix: "coms-ws-podman-machine-",
      sessionId,
      tokenLabel: "podman:worker@demo",
      tokenMachine: containerName,
      containerName,
    });

    assert.equal(welcome.sessionId, sessionId);
    assert.equal(client.isConnected(), true);
    assert.equal(record.machine, containerName);
    assert.equal(record.backend, "podman");
  });

  it("falls back to os.hostname() and native backend when PI_COMS_CONTAINER_NAME is unset (#1918)", async () => {
    const sessionId = "native-peer-unset-1918";
    const { client, welcome, record } = await connectRegisteredWsHubPeer({
      tmpPrefix: "coms-ws-native-unset-",
      sessionId,
      tokenLabel: "native:worker@unset",
      tokenMachine: os.hostname(),
    });

    assert.equal(welcome.sessionId, sessionId);
    assert.equal(client.isConnected(), true);
    assert.equal(record.machine, os.hostname());
    assert.equal(record.backend, "native");
  });

  it("falls back to os.hostname() and native backend when PI_COMS_CONTAINER_NAME is whitespace-only (#1918)", async () => {
    const sessionId = "native-peer-whitespace-1918";
    const { client, welcome, record } = await connectRegisteredWsHubPeer({
      tmpPrefix: "coms-ws-native-whitespace-",
      sessionId,
      tokenLabel: "native:worker@whitespace",
      tokenMachine: os.hostname(),
      containerName: "   \t  ",
    });

    assert.equal(welcome.sessionId, sessionId);
    assert.equal(client.isConnected(), true);
    assert.equal(record.machine, os.hostname());
    assert.equal(record.backend, "native");
  });
});

describe("COMS spawn slots, waitlists, autostart leases & supervision on pi-ws-server (#1934)", () => {
  let server: PiWsServerHandle | null = null;
  const openClients: WsHubClient[] = [];

  afterEach(async () => {
    while (openClients.length > 0) {
      try { openClients.pop()!.close(); } catch { /* ignore */ }
    }
    if (server) {
      await server.stop();
      server = null;
    }
  });

  async function connectSession(port: number, sessionId: string, name: string, project = "demo"): Promise<WsHubClient> {
    const client = createWsHubClient({
      url: `ws://127.0.0.1:${port}/ws/peer`,
      hello: { sessionId, project, cwd: "/repo", cname: name, capabilities: ["session", "coms"] },
      reconnect: false,
    });
    openClients.push(client);
    const welcomed = new Promise<void>((resolve) => { client.onWelcome(() => resolve()); });
    client.connect();
    await welcomed;
    return client;
  }

  it("enforces maxConcurrentPeers atomically on slot.reserve", async () => {
    server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    const spawner = await connectSession(server.port, "s-spawner", "spawner");
    const waiter = await connectSession(server.port, "s-waiter", "waiter");

    const first = await spawner.rpc<any>("coms", "slot.reserve", {
      name: "peer-1",
      project: "demo",
      maxConcurrentPeers: 1,
    });
    assert.equal(first.allowed, true);
    assert.equal(first.activeCount, 1);

    const capped = await waiter.rpc<any>("coms", "slot.reserve", {
      name: "peer-2",
      project: "demo",
      maxConcurrentPeers: 1,
    });
    assert.equal(capped.allowed, false);
    assert.match(capped.message, /1\/1 active: peer-1/);
  });

  it("releases uncommitted spawn slots on disconnect waking waiters via coms.slot.released", async () => {
    server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    const spawner = await connectSession(server.port, "s-spawner-disc", "spawner");
    const waiter = await connectSession(server.port, "s-waiter-disc", "waiter");

    const releasedEvents: any[] = [];
    waiter.onEvent((ev) => {
      if (ev.domain === "coms" && ev.event === "coms.slot.released") releasedEvents.push(ev.payload);
    });

    await spawner.rpc("coms", "slot.reserve", { name: "peer-1", project: "demo", maxConcurrentPeers: 1 });
    await waiter.rpc("coms", "waiter.register", {
      token: "w-1",
      sessionId: "s-waiter-disc",
      pending: [{ name: "peer-2", project: "demo" }],
    });

    const snapBefore = await httpJson(server.port, "GET", "/api/coms/peers");
    assert.equal(snapBefore.body.activeSupervisedPeers, 1);
    assert.equal(snapBefore.body.spawnWaiters, 1);
    assert.equal(snapBefore.body.waitingForSlot, true);

    spawner.close();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && releasedEvents.length === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(releasedEvents.length >= 1, "expected coms.slot.released wakeup event on disconnect");
    assert.equal(releasedEvents[0].activeSupervisedPeers, 0);

    const retry = await waiter.rpc<any>("coms", "slot.reserve", {
      name: "peer-2",
      project: "demo",
      maxConcurrentPeers: 1,
    });
    assert.equal(retry.allowed, true);
  });

  it("prevents peers from releasing another session's spawn slot by name or token", async () => {
    server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    const owner = await connectSession(server.port, "s-owner", "owner");
    const other = await connectSession(server.port, "s-other", "other");

    const reserved = await owner.rpc<any>("coms", "slot.reserve", {
      name: "peer-owned",
      project: "demo",
      maxConcurrentPeers: 1,
    });
    assert.equal(reserved.allowed, true);

    await assert.rejects(
      () => other.rpc("coms", "slot.release", { token: reserved.slot.token }),
      /Cannot release another session's spawn slot/,
    );
    const byName = await other.rpc<any>("coms", "slot.release", { name: "peer-owned", project: "demo" });
    assert.equal(byName.released, 0);

    const snap = await httpJson(server.port, "GET", "/api/coms/peers");
    assert.equal(snap.body.activeSupervisedPeers, 1);
  });

  it("blocks supervised peer-token callers from altering other peers' supervision state", async () => {
    const tmpDir = makeTmpDir("coms-hub-auth-sup-");
    server = await startPiWsServer({
      port: 0,
      lockfilePath: null,
      comsQueuePath: null,
      tokenStorePath: path.join(tmpDir, "tokens.json"),
    });

    await httpJson(server.port, "POST", "/api/coms/supervision", {
      body: { record: { cname: "victim", project: "demo", pid: 1001, childPid: 1002 } },
    });
    await httpJson(server.port, "POST", "/api/coms/supervision", {
      body: { record: { cname: "attacker", project: "demo", pid: 2001, childPid: 2002, container: "pi-peer-demo-attacker-12345678" } },
    });

    const minted = await httpJson(server.port, "POST", "/api/tokens", {
      body: { role: "peer", label: "podman:attacker@demo", machine: "pi-peer-demo-attacker-12345678" },
    });
    const peerClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: minted.body.token,
      hello: { sessionId: "s-attacker", project: "demo", cwd: "/repo", cname: "attacker", supervised: true, capabilities: ["session", "coms"] },
      reconnect: false,
    });
    openClients.push(peerClient);
    await new Promise<void>((resolve) => { peerClient.onWelcome(() => resolve()); peerClient.connect(); });
    await peerClient.rpc("coms", "register", {
      name: "attacker",
      project: "demo",
      model: "m",
      cwd: "/repo",
      supervised: true,
    });

    await assert.rejects(
      () => peerClient.rpc("coms", "supervision.upsert", { record: { cname: "victim", project: "demo", pid: 9999 } }),
      /restricted to local interactive sessions/,
    );
    await assert.rejects(
      () => peerClient.rpc("coms", "supervision.mark_stopped", { name: "victim", project: "demo" }),
      /restricted to local interactive sessions/,
    );
    await assert.rejects(
      () => peerClient.rpc("coms", "supervision.set_session", { name: "victim", project: "demo", piSessionId: "hijacked" }),
      /may only persist their own revive session ID/,
    );

    // Self-only HTTP fallback with matching peer token succeeds for attacker, 403 for victim
    const selfHttp = await httpJson(server.port, "POST", "/api/coms/supervision/session", {
      headers: { Authorization: `Bearer ${minted.body.token}` },
      body: { name: "attacker", project: "demo", piSessionId: "own-sess-ok" },
    });
    assert.equal(selfHttp.status, 200);
    assert.equal(selfHttp.body.updated, true);

    const victimHttp = await httpJson(server.port, "POST", "/api/coms/supervision/session", {
      headers: { Authorization: `Bearer ${minted.body.token}` },
      body: { name: "victim", project: "demo", piSessionId: "hijacked" },
    });
    assert.equal(victimHttp.status, 403);
  });

  it("makes the memory changes of a remote peer in its project, and only there", async () => {
    const tmpDir = makeTmpDir("coms-hub-memory-");
    server = await startPiWsServer({
      port: 0, lockfilePath: null, comsQueuePath: null, tokenStorePath: path.join(tmpDir, "tokens.json"),
      isLocalClient: (req) => !req.headers.authorization,
    });
    const mint = async (label: string) =>
      (await httpJson(server!.port, "POST", "/api/tokens", { body: { scope: "peer", role: "peer", label } })).body.token;
    const record = { cname: "far", project: "demo", cwd: "/remote/ws", sourceCwd: tmpDir, machine: "build-host", remote: true, instanceId: "i1" };
    assert.equal((await httpJson(server.port, "POST", "/api/coms/supervision", { body: { record } })).status, 200);
    // A quote that the peer says it has verified does not count here.
    const text = "Run the slow checks in parallel on the build host";
    const change = { op: "add", input: { category: "lesson", text, supportQuote: text, provenanceContext: { userMessages: [{ text }] } } };
    const post = (token: string) =>
      httpJson(server!.port, "POST", "/api/coms/memory", { headers: { Authorization: `Bearer ${token}` }, body: { name: "far", project: "demo", change } });

    assert.equal((await post(await mint("remote-rex:build-host:other@demo"))).status, 403);
    assert.deepEqual((await post(await mint("remote-rex:build-host:far@demo"))).body, { ok: true, applied: true });
    const topics = path.join(tmpDir, ".pi/memory/topics");
    assert.match(fs.readdirSync(topics).map((file) => fs.readFileSync(path.join(topics, file), "utf8")).join(""), /Run the slow checks in parallel/);
    const [entry] = Object.values(loadScores(tmpDir).entries);
    assert.ok(entry);
    assert.notEqual(entry.supportVerified, true);

    // The same check guards the user's logins.
    const logins = async (label: string, list: unknown) =>
      (await httpJson(server!.port, "POST", "/api/coms/logins", {
        headers: { Authorization: `Bearer ${await mint(label)}` }, body: { name: "far", project: "demo", logins: list },
      }));
    assert.equal((await logins("remote-rex:build-host:other@demo", [])).status, 403);
    assert.equal((await logins("remote-rex:build-host:far@demo", [{ file: "../mcp.json", key: "a", expires: 1 }])).status, 400);
    assert.deepEqual((await logins("remote-rex:build-host:far@demo", [])).body, { ok: true, logins: [] });
  });

  it("blocks non-loopback authenticated clients from COMS coordination mutations even when bound to 0.0.0.0", async () => {
    const tmpDir = makeTmpDir("coms-hub-nonloopback-");
    server = await startPiWsServer({
      port: 0,
      bind: "0.0.0.0",
      lockfilePath: null,
      comsQueuePath: null,
      tokenStorePath: path.join(tmpDir, "tokens.json"),
      isLocalClient: (req) => !req.headers.authorization,
    });

    const minted = await httpJson(server.port, "POST", "/api/tokens", {
      body: { role: "client", label: "remote-browser" },
    });
    assert.equal(minted.status, 201);

    const remoteClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/client`,
      token: minted.body.token,
      hello: { sessionId: "remote-ui-1", project: "demo", cwd: "/repo", capabilities: ["session", "coms"] },
      reconnect: false,
    });
    openClients.push(remoteClient);
    await new Promise<void>((resolve) => { remoteClient.onWelcome(() => resolve()); remoteClient.connect(); });

    await assert.rejects(
      () => remoteClient.rpc("coms", "slot.reserve", { name: "p-remote", project: "demo", maxConcurrentPeers: 1 }),
      /restricted to local interactive sessions/,
    );
    await assert.rejects(
      () => remoteClient.rpc("coms", "supervision.upsert", { record: { cname: "victim", project: "demo", pid: 999 } }),
      /restricted to local interactive sessions/,
    );
  });

  it("allows Podman peers to persist revive session IDs despite container-vs-host PID mismatch", async () => {
    const tmpDir = makeTmpDir("coms-hub-podman-revive-");
    server = await startPiWsServer({
      port: 0,
      lockfilePath: null,
      comsQueuePath: null,
      tokenStorePath: path.join(tmpDir, "tokens.json"),
    });

    await httpJson(server.port, "POST", "/api/coms/supervision", {
      body: {
        record: {
          cname: "pod-peer",
          project: "demo",
          pid: 5001,
          childPid: 5002,
          sandbox: "podman",
          container: "pi-peer-demo-pod-peer-deadbeef",
        },
      },
    });
    await httpJson(server.port, "POST", "/api/coms/supervision", {
      body: {
        record: {
          cname: "native-peer",
          project: "demo",
          pid: 6001,
          childPid: 6002,
          sandbox: "native",
        },
      },
    });

    // Podman peer sends container PID (1) while host recorded childPid 5002 -> must still persist.
    const podRes = await httpJson(server.port, "POST", "/api/coms/supervision/session", {
      body: { name: "pod-peer", project: "demo", piSessionId: "podman-sess-123", expectedChildPid: 1 },
    });
    assert.equal(podRes.status, 200);
    assert.equal(podRes.body.updated, true);

    // Native peer with mismatched childPid must still be rejected.
    const nativeMismatch = await httpJson(server.port, "POST", "/api/coms/supervision/session", {
      body: { name: "native-peer", project: "demo", piSessionId: "wrong-sess", expectedChildPid: 9999 },
    });
    assert.equal(nativeMismatch.status, 200);
    assert.equal(nativeMismatch.body.updated, false);
  });

  it("renews and releases per-project autostart leases via renewWsHubAutostartLease client helper", async () => {
    server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    const opts = { wsHubUrl: `ws://127.0.0.1:${server.port}/ws/peer` };

    const acquired = await acquireWsHubAutostartLease({ project: "proj-client", ownerPid: process.pid, ttlMs: 5_000 }, opts);
    assert.ok(acquired && acquired.acquired && acquired.token);

    const renewed = await renewWsHubAutostartLease(
      { project: "proj-client", token: acquired.token, ttlMs: 8_000 },
      opts,
    );
    assert.equal(renewed, true);

    const wrongToken = await renewWsHubAutostartLease(
      { project: "proj-client", token: "wrong-token", ttlMs: 8_000 },
      opts,
    );
    assert.equal(wrongToken, false);

    const released = await releaseWsHubAutostartLease({ project: "proj-client", token: acquired.token }, opts);
    assert.equal(released, true);
  });

  it("wakes waiters via coms.slot.released when a spawn slot lease expires", async () => {
    server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    const waiter = await connectSession(server.port, "s-waiter-exp", "waiter");

    const releasedEvents: any[] = [];
    waiter.onEvent((ev) => {
      if (ev.domain === "coms" && ev.event === "coms.slot.released") releasedEvents.push(ev.payload);
    });

    await httpJson(server.port, "POST", "/api/coms/slots/reserve", {
      body: { name: "short-lived", project: "demo", ownerPid: process.pid, ttlMs: 1_000 },
    });

    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline && releasedEvents.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(releasedEvents.length >= 1, "expected coms.slot.released upon slot lease expiry");
    assert.equal(releasedEvents[0].reason, "slot_expired");
  });

  it("coordinates per-project autostart leases with renewal exclusively via pi-ws-server", async () => {
    server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    const a = await httpJson(server.port, "POST", "/api/coms/autostart/acquire", {
      body: { project: "proj-x", ownerPid: process.pid, ttlMs: 5_000 },
    });
    assert.equal(a.status, 200);
    assert.equal(a.body.acquired, true);
    assert.ok(a.body.token);

    const renewed = await httpJson(server.port, "POST", "/api/coms/autostart/renew", {
      body: { project: "proj-x", token: a.body.token, ttlMs: 8_000 },
    });
    assert.equal(renewed.body.renewed, true);

    const b = await httpJson(server.port, "POST", "/api/coms/autostart/acquire", {
      body: { project: "proj-x", ownerPid: process.pid, ttlMs: 5_000 },
    });
    assert.equal(b.status, 200);
    assert.equal(b.body.acquired, false);

    // Different project is independent
    const other = await httpJson(server.port, "POST", "/api/coms/autostart/acquire", {
      body: { project: "proj-y", ownerPid: process.pid },
    });
    assert.equal(other.body.acquired, true);

    // Release unblocks proj-x
    const rel = await httpJson(server.port, "POST", "/api/coms/autostart/release", {
      body: { project: "proj-x", token: a.body.token },
    });
    assert.equal(rel.body.released, true);

    const c = await httpJson(server.port, "POST", "/api/coms/autostart/acquire", {
      body: { project: "proj-x", ownerPid: process.pid },
    });
    assert.equal(c.body.acquired, true);
  });

  it("persists supervision records and revive piSessionId across pi-ws-server restarts", async () => {
    const tmpDir = makeTmpDir("coms-hub-sup-persist-");
    const queuePath = path.join(tmpDir, "ws-hub-queue.json");
    server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: queuePath });

    const up = await httpJson(server.port, "POST", "/api/coms/supervision", {
      body: {
        record: {
          cname: "worker-revive",
          project: "demo",
          pid: 42424,
          childPid: 42425,
          cwd: "/tmp/repo",
          provider: "google",
          model: "gemini-4-neon",
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    assert.equal(up.status, 200);
    assert.equal(up.body.owned, true);

    const sessRes = await httpJson(server.port, "POST", "/api/coms/supervision/session", {
      body: {
        name: "worker-revive",
        project: "demo",
        piSessionId: "pi-sess-revive-777",
        expectedChildPid: 42425,
      },
    });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.body.updated, true);

    // Mark exited while preserving piSessionId
    const exitUp = await httpJson(server.port, "POST", "/api/coms/supervision", {
      body: {
        record: {
          cname: "worker-revive",
          project: "demo",
          pid: 42424,
          childPid: 42425,
          cwd: "/tmp/repo",
          exitedAt: "2026-01-01T00:05:00.000Z",
          exitCode: 0,
        },
        checkOwnerPid: 42424,
        preserveSession: true,
      },
    });
    assert.equal(exitUp.body.owned, true);
    assert.equal(exitUp.body.record.piSessionId, "pi-sess-revive-777");

    // Restart hub from persisted store and verify revive metadata survives
    await server.stop();
    server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: queuePath });
    const afterRestart = await httpJson(server.port, "GET", "/api/coms/peers?project=demo");
    assert.equal(afterRestart.status, 200);
    const rec = afterRestart.body.supervisionRecords.find((r: any) => r.cname === "worker-revive");
    assert.ok(rec);
    assert.equal(rec.piSessionId, "pi-sess-revive-777");
    assert.equal(rec.exitCode, 0);
  });

  it("redacts supervision records for non-loopback callers", async () => {
    const tmpDir = makeTmpDir("coms-hub-redact-sup-");
    const tokenStorePath = path.join(tmpDir, "tokens.json");
    server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      comsQueuePath: null,
      tokenStorePath,
      isLocalClient: (req) => req.headers["x-test-remote"] !== "1",
    });

    await httpJson(server.port, "POST", "/api/coms/supervision", {
      body: {
        record: {
          cname: "secret-peer",
          project: "demo",
          pid: 12345,
          childPid: 12346,
          cwd: "/home/alice/private/repo",
          piSessionId: "secret-pi-sess",
          wsTokenId: "tok_secret_id",
          parentSessionId: "99:/home/alice/private/repo",
        },
      },
    });
    const minted = await httpJson(server.port, "POST", "/api/tokens", {
      body: { role: "client", label: "remote-ui" },
    });
    assert.equal(minted.status, 201);

    const remoteRes = await httpJson(server.port, "GET", "/api/coms/peers", {
      headers: { Authorization: `Bearer ${minted.body.token}`, "x-test-remote": "1" },
    });
    assert.equal(remoteRes.status, 200);
    const rec = remoteRes.body.supervisionRecords[0];
    assert.equal(rec.pid, 0);
    assert.equal(rec.childPid, null);
    assert.equal(rec.cwd, "repo");
    assert.equal("piSessionId" in rec, false);
    assert.equal("wsTokenId" in rec, false);
    assert.equal("parentSessionId" in rec, false);
  });

  it("redacts spawn slots and waiters for non-loopback callers", async () => {
    const tmpDir = makeTmpDir("coms-hub-redact-slots-");
    const tokenStorePath = path.join(tmpDir, "tokens.json");
    server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      comsQueuePath: null,
      tokenStorePath,
      isLocalClient: (req) => req.headers["x-test-remote"] !== "1",
    });

    await httpJson(server.port, "POST", "/api/coms/slots/reserve", {
      body: { name: "pending-peer", project: "demo", ownerPid: process.pid },
    });
    await httpJson(server.port, "POST", "/api/coms/waiters/register", {
      body: {
        token: "w-redact",
        sessionId: "sess-secret",
        ownerPid: process.pid,
        pending: [{ name: "blocked", project: "demo", cwd: "/home/alice/private/repo" }],
      },
    });

    const minted = await httpJson(server.port, "POST", "/api/tokens", {
      body: { role: "client", label: "remote-ui" },
    });
    assert.equal(minted.status, 201);

    const remoteRes = await httpJson(server.port, "GET", "/api/coms/peers", {
      headers: { Authorization: `Bearer ${minted.body.token}`, "x-test-remote": "1" },
    });
    assert.equal(remoteRes.status, 200);
    assert.equal(remoteRes.body.spawnSlots[0].ownerPid, 0);
    assert.equal(remoteRes.body.waiters[0].ownerPid, 0);
    assert.equal("sessionId" in remoteRes.body.waiters[0], false);
    assert.equal(remoteRes.body.waiters[0].pending[0].cwd, "repo");
  });
});
