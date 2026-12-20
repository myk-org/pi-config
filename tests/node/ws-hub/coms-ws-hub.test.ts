/**
 * Real-contract integration tests for COMS & Confirmation bridge over `pi-ws-server` (#1891).
 *
 * Zero mocks: drives real `startPiWsServer({ port: 0 })`, real `createComsPeerRuntime`,
 * real `attachWsHubConfirmBridge` + `createParentConfirmBridgeUi`, and real `buildPodmanRunArgs`.
 */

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
  fetchWsHubComsPeers,
  isWsHubEndpoint,
} from "../../../extensions/coms/coms-registry.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import {
  CONFIRM_BRIDGE_SOCK_ENV,
  CONFIRM_BRIDGE_TOKEN_ENV,
  attachWsHubConfirmBridge,
  createParentConfirmBridgeUi,
} from "../../../extensions/orchestrator/subagent-confirm-bridge.ts";
import { buildPodmanRunArgs } from "../../../scripts/podman-peer-image.mjs";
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

describe("COMS & Confirm bridge over pi-ws-server (#1891)", () => {
  it("routes coms_peers (incl. when inactive & include_explicit), coms_send, and auto-captured replies over pi-ws-server without UDS sockets", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-send-");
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

    // Consolidated coms_peers works even from an inactive session, returns session_id/model/status, and honors include_explicit.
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

  it("delivers mid-turn steer=true and returns a terminal steered receipt over pi-ws-server", async () => {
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

  it("preserves durable priority-FIFO queue and idempotent msg_id dedup across pi-ws-server restarts", async () => {
    const tmp = makeTmpDir("coms-ws-durable-");
    const queuePath = path.join(tmp, "ws-hub-queue.json");
    const first = await startServer({ comsQueuePath: queuePath });
    const port = first.port;

    const sender = createWsHubClient({
      url: `ws://127.0.0.1:${port}/ws/peer`,
      hello: { sessionId: "dur-sender", project: "demo", cwd: tmp, cname: "dur-sender" },
    });
    clients.push(sender);
    sender.connect();
    await nextWelcome(sender);

    const r1 = await sender.rpc<any>("coms", "send", {
      msg_id: "m-normal-1",
      targetSessionId: "dur-target",
      prompt: "first normal",
      sender_name: "dur-sender",
    });
    assert.equal(r1.delivery, "queued");
    assert.equal(r1.deduplicated, false);

    // Duplicate retry before restart must deduplicate.
    const dup1 = await sender.rpc<any>("coms", "send", {
      msg_id: "m-normal-1",
      targetSessionId: "dur-target",
      prompt: "first normal",
      sender_name: "dur-sender",
    });
    assert.equal(dup1.deduplicated, true);

    await sender.rpc("coms", "send", {
      msg_id: "m-normal-2",
      targetSessionId: "dur-target",
      prompt: "second normal",
      sender_name: "dur-sender",
    });
    await sender.rpc("coms", "send", {
      msg_id: "m-urgent",
      targetSessionId: "dur-target",
      prompt: "urgent priority",
      sender_name: "dur-sender",
      priority: true,
    });

    sender.close();
    await first.stop();

    // Restart pi-ws-server on the same durable queue file.
    const second = await startServer({ port, comsQueuePath: queuePath });
    const sender2 = createWsHubClient({
      url: `ws://127.0.0.1:${second.port}/ws/peer`,
      hello: { sessionId: "dur-sender", project: "demo", cwd: tmp, cname: "dur-sender" },
    });
    clients.push(sender2);
    sender2.connect();
    await nextWelcome(sender2);

    // Dedup survives server restart.
    const dupAfterRestart = await sender2.rpc<any>("coms", "send", {
      msg_id: "m-normal-1",
      targetSessionId: "dur-target",
      prompt: "first normal",
      sender_name: "dur-sender",
    });
    assert.equal(dupAfterRestart.deduplicated, true);

    // Connect offline target peer and assert priority-FIFO flush order.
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

  it("broadcasts to all non-explicit project peers and supports queue inspect/edit/prioritize/clear over pi-ws-server", async () => {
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

    // Queue two more prompts onto busy w1, then inspect, edit, prioritize, and clear them over WS hub.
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
    const localAfter = w1.runtime.listLocalInboundQueue();
    const pendingItems = localAfter.filter((i) => i.status === "pending");
    assert.equal(pendingItems[0]?.msg_id, q2.details.msg_id);
    assert.equal(pendingItems[0]?.prompt, "queued two edited");

    const cleared = await hub.tools.get("coms_queue_clear").execute("qc", { target: "w1", preview_id: previewId });
    assert.equal(cleared.details.affected, 2);
    assert.equal(w1.runtime.listLocalInboundQueue().filter((i) => i.status === "pending").length, 0);
    assert.ok(q1.details.msg_id);
  });

  it("enforces constant-time shutdown token on /api/coms/shutdown and runs ctx.shutdown() on supervised RPC peers", async () => {
    const server = await startServer();
    const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    const workspace = makeTmpDir("coms-ws-shut-");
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
    process.env.PI_COMS_SHUTDOWN_TOKEN = "secret-shutdown-token-12345";
    process.env.PI_COMS_INSTANCE_ID = "inst-ws-shutdown-1";

    const peer = await bootWsPeer({
      name: "worker-rpc",
      sessionId: "ws-shut-1",
      project: "demo",
      cwd: workspace,
      comsDir,
      wsHubUrl: wsUrl,
      mode: "rpc",
    });

    const bad = await httpJson(server.port, "POST", "/api/coms/shutdown", {
      body: { instanceId: "inst-ws-shutdown-1", shutdownToken: "wrong-token" },
    });
    assert.equal(bad.status, 403);
    assert.equal(peer.shutdownCalls(), 0);

    const good = await httpJson(server.port, "POST", "/api/coms/shutdown", {
      body: { instanceId: "inst-ws-shutdown-1", shutdownToken: "secret-shutdown-token-12345", reason: "supervisor_SIGTERM" },
    });
    assert.equal(good.status, 200);
    assert.equal(good.body.ok, true);
    await waitFor(() => peer.shutdownCalls() === 1);
  });

  it("forwards confirm.request/confirm.response through pi-ws-server and fails closed on bad token or disconnect", async () => {
    const server = await startServer();
    const base = `ws://127.0.0.1:${server.port}`;

    const parentClient = createWsHubClient({
      url: `${base}/ws/peer`,
      hello: { sessionId: "parent-tui-1", project: "demo", cwd: "/tmp/parent", capabilities: ["session", "confirm"] },
    });
    clients.push(parentClient);

    const fakeParentPi: any = {
      events: new EventEmitter(),
      on() {},
    };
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
    const bridgedUi: any = {
      select: async (_ctx: any, _title: string, opts: string[]) => opts[0],
    };

    attachWsHubConfirmBridge(parentClient, fakeParentPi, {
      getLiveCtx: () => liveParentCtx,
      bridgedUi,
      parentEnv: {},
    });
    parentClient.connect();
    await nextWelcome(parentClient);

    const issued = await parentClient.rpc<{ confirmToken: string; tokenId: string }>("confirm", "issue_token", {
      agentName: "git-expert",
      mode: "async",
      cwd: "/tmp/parent",
    });
    assert.ok(issued.confirmToken);

    const childUi = createParentConfirmBridgeUi({
      env: {
        PI_SUBAGENT_CHILD: "1",
        [CONFIRM_BRIDGE_SOCK_ENV]: `${base}/ws/client`,
        [CONFIRM_BRIDGE_TOKEN_ENV]: issued.confirmToken,
      },
      selectTimeoutMs: 5_000,
    })!;
    assert.ok(childUi);

    const picked = await childUi.select("Allow git push?", ["Allow once", "Deny"]);
    assert.equal(picked, "Allow once");
    await childUi.notify("Pushed branch", "info");
    assert.ok(notifications.some((n) => n.includes("git-expert") && n.includes("Pushed branch")));

    // Wrong token fails closed.
    const badUi = createParentConfirmBridgeUi({
      env: {
        PI_SUBAGENT_CHILD: "1",
        [CONFIRM_BRIDGE_SOCK_ENV]: `${base}/ws/client`,
        [CONFIRM_BRIDGE_TOKEN_ENV]: "f".repeat(64),
      },
      selectTimeoutMs: 3_000,
    })!;
    assert.equal(await badUi.select("Allow?", ["Yes", "No"]), undefined);

    // Parent disconnect revokes token and fails closed.
    parentClient.close();
    await waitFor(() => server.confirmHandler.activeTokenCount() === 0);
    assert.equal(await childUi.select("After disconnect?", ["Yes", "No"]), undefined);
  });

  it("configures Podman containers for host.containers.internal + bearer token and retires COMS socket bind mounts", async () => {
    const server = await startServer();
    const peerToken = server.tokenStore.mint({ role: "peer", label: "podman:w1" });

    // Without bearer token, host.containers.internal on /ws/peer is rejected (403).
    assert.equal(
      await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/peer`, {
        Host: `host.containers.internal:${server.port}`,
      }),
      403,
    );
    // With minted peer bearer token, host.containers.internal on /ws/peer upgrades (101).
    assert.equal(
      await upgradeStatus(`ws://127.0.0.1:${server.port}/ws/peer`, {
        Host: `host.containers.internal:${server.port}`,
        Authorization: `Bearer ${peerToken.token}`,
      }),
      101,
    );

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

    // Legacy COMS UDS socket & project registry mounts are retired when pi-ws-server is active.
    assert.equal(argv.some((a: string) => a.includes("/tmp/coms/sockets")), false);
    assert.equal(argv.some((a: string) => a.includes("/tmp/coms/projects/demo")), false);
    // Podman container receives host.containers.internal target and env-inherited PI_WS_TOKEN (secret never in argv).
    assert.ok(argv.includes("PI_WS_HOST=host.containers.internal"));
    assert.ok(argv.includes(`PI_WS_PORT=${server.port}`));
    assert.ok(argv.includes(`PI_WS_URL=ws://host.containers.internal:${server.port}/ws/peer`));
    assert.ok(argv.includes("PI_WS_TOKEN"));
    assert.equal(argv.some((a: string) => a.includes(peerToken.token)), false);
  });
});
