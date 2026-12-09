/**
 * Unit tests for `coms_local_queue` LLM tool (#1384) and queue overlay (#1392).
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

import { createComsPeerRuntime, type ComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface TestPeer {
  tools: Map<string, any>;
  handlers: Map<string, Function>;
  messages: any[];
  runtime: ComsPeerRuntime;
  shutdown: () => Promise<void>;
  endpoint: string;
}

const startedPeers: TestPeer[] = [];
const activeServers: net.Server[] = [];
const activeSockets: net.Socket[] = [];
const comsEnvRestorers: Array<() => void> = [];

afterEach(async () => {
  for (const sock of activeSockets.splice(0)) { try { sock.destroy(); } catch { /* ignore */ } }
  for (const srv of activeServers.splice(0)) { try { srv.close(); } catch { /* ignore */ } }
  for (const peer of startedPeers.splice(0)) { try { await peer.shutdown(); } catch { /* ignore */ } }
  for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
});

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) { if (pred()) return; await new Promise((r) => setTimeout(r, 15)); }
  assert.fail(`waitUntil timed out after ${timeoutMs}ms`);
}

const textOf = (result: any): string => (result?.content ?? []).map((c: any) => c.text ?? "").join("\n");

function makeWorkspace() {
  const workspace = makeTempDir("coms-local-queue-");
  const comsDir = join(workspace, "coms");
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
  comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
  return { workspace, comsDir };
}

async function bootPeer(opts: { name: string; sessionId: string; project: string; cwd: string; comsDir: string }): Promise<TestPeer> {
  const tools = new Map<string, any>(), handlers = new Map<string, Function>(), messages: any[] = [];
  const flags = new Map<string, any>([["cname", opts.name], ["project", opts.project]]);
  let runtime!: ComsPeerRuntime;
  const fakePi: any = {
    registerFlag: () => {}, getFlag: (n: string) => flags.get(n), registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => {}, registerMessageRenderer: () => {}, getActiveTools: () => [], getAllTools: () => [],
    setActiveTools: () => {}, on: (e: string, h: Function) => handlers.set(e, h), sendMessage: (m: any) => messages.push(m),
    events: { on: () => () => {}, emit: () => {} },
  };
  withSubagentChildEnv(undefined, () => {
    runtime = createComsPeerRuntime(fakePi, { deferred: false, comsDir: opts.comsDir, sessionId: opts.sessionId, registerSignalHandlers: false });
  });
  const ctx = { cwd: opts.cwd, model: { id: "test-model" }, hasUI: false, ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager: { getSessionId: () => opts.sessionId, getBranch: () => [] } };
  const peer: TestPeer = { tools, handlers, messages, get runtime() { return runtime; }, shutdown: async () => { await handlers.get("session_shutdown")?.(); }, endpoint: "" };
  startedPeers.push(peer);
  await handlers.get("session_start")!({}, ctx);
  peer.endpoint = JSON.parse(readFileSync(runtime.getSelf()!.registryFile, "utf-8")).endpoint;
  return peer;
}

async function createSenderServer(endpoint: string, senderSession: string, senderName: string, cwd: string) {
  const received: any[] = [];
  const srv = net.createServer((sock) => {
    activeSockets.push(sock);
    let buf = "";
    sock.on("data", (c) => {
      buf += c.toString("utf-8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const env = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        received.push(env);
        try { sock.write(JSON.stringify({ type: "ack", msg_id: env.msg_id ?? "" }) + "\n"); } catch { /* ignore */ }
      }
    });
  });
  activeServers.push(srv);
  await new Promise<void>((res, rej) => { srv.once("error", rej); srv.listen(endpoint, () => res()); });
  const sendPrompt = (receiverEndpoint: string, msgId: string, prompt: string) =>
    new Promise<any>((res, rej) => {
      const sock = net.createConnection({ path: receiverEndpoint });
      activeSockets.push(sock);
      let buf = "";
      sock.on("connect", () => sock.write(JSON.stringify({ type: "prompt", msg_id: msgId, sender_session: senderSession, sender_name: senderName, sender_endpoint: endpoint, sender_cwd: cwd, prompt, hops: 0, timestamp: new Date().toISOString() }) + "\n"));
      sock.on("data", (c) => { buf += c.toString("utf-8"); const nl = buf.indexOf("\n"); if (nl !== -1) { sock.destroy(); res(JSON.parse(buf.slice(0, nl))); } });
      sock.on("error", rej);
    });
  return { received, sendPrompt };
}

describe("coms_local_queue tool & overlay (#1384, #1392)", () => {
  it("reports inactive/empty/missing-id states, lists processing+pending, and kills pending notifying sender", async () => {
    const inactiveTools = new Map<string, any>();
    withSubagentChildEnv(undefined, () => {
      createComsPeerRuntime({ registerFlag() {}, getFlag() {}, registerTool: (t: any) => inactiveTools.set(t.name, t), registerCommand() {}, registerMessageRenderer() {}, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {}, on() {}, sendMessage() {}, events: { on: () => () => {}, emit() {} } } as any, { deferred: true, allowSubagentChild: true, registerSignalHandlers: false });
    });
    assert.equal(inactiveTools.get("coms_local_queue").defaultActive, false);
    assert.match(textOf(await inactiveTools.get("coms_local_queue").execute("c0", { action: "list" })), /coms not active/i);

    const { workspace, comsDir } = makeWorkspace();
    const peer = await bootPeer({ name: "receiver", sessionId: "sess-lq", project: "test-proj", cwd: workspace, comsDir });
    const sender = await createSenderServer(join(comsDir, "sender-lq.sock"), "sess-sender", "coordinator", workspace);

    assert.deepEqual((await peer.tools.get("coms_local_queue").execute("c1", { action: "list" })).details.items, []);
    assert.equal((await peer.tools.get("coms_local_queue").execute("c2", { action: "kill" })).details.killed, false);
    assert.equal((await peer.tools.get("coms_local_queue").execute("c3", { action: "kill", msg_id: "missing" })).details.killed, false);

    await sender.sendPrompt(peer.endpoint, "msg-first", "Task one");
    await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === "msg-first"));
    await sender.sendPrompt(peer.endpoint, "msg-second", "Task two");

    const listRes = await peer.tools.get("coms_local_queue").execute("c4", { action: "list" });
    assert.equal(listRes.details.items.length, 2);
    assert.match(textOf(listRes), /msg-first \| processing.*msg-second \| pending/s);

    const killRes = await peer.tools.get("coms_local_queue").execute("c5", { action: "kill", msg_id: "msg-second" });
    assert.equal(killRes.details.killed, true);
    await waitUntil(() => sender.received.some((e) => e.type === "response" && e.msg_id === "msg-second"));
    assert.equal(sender.received.find((e) => e.msg_id === "msg-second").error, "killed_by_user");
    assert.equal((await peer.tools.get("coms_local_queue").execute("c6", { action: "list" })).details.items.length, 1);
  });

  it("drains next queued message after active kill (mid-turn on agent_end vs immediately when idle) and keeps new arrivals queued behind", async () => {
    const { workspace, comsDir } = makeWorkspace();
    const peer = await bootPeer({ name: "receiver", sessionId: "sess-kill-active", project: "test-proj", cwd: workspace, comsDir });
    const sender = await createSenderServer(join(comsDir, "sender-active.sock"), "sess-sender", "coordinator", workspace);

    // 1. Mid-turn kill waits for agent_end, then drains msg-2, and msg-3 queues behind msg-2
    await sender.sendPrompt(peer.endpoint, "msg-1", "Active");
    await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === "msg-1"));
    await peer.handlers.get("agent_start")?.({}, {});
    await sender.sendPrompt(peer.endpoint, "msg-2", "Queued");

    assert.equal((await peer.tools.get("coms_local_queue").execute("k1", { action: "kill", msg_id: "msg-1" })).details.killed, true);
    assert.equal(peer.messages.some((m) => m?.details?.msg_id === "msg-2"), false);
    await peer.handlers.get("agent_end")?.({ messages: [] }, { cwd: workspace, hasUI: false, ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager: { getSessionId: () => "sess-kill-active", getBranch: () => [] } });
    await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === "msg-2"));

    await sender.sendPrompt(peer.endpoint, "msg-3", "Late");
    const items = (await peer.tools.get("coms_local_queue").execute("l1", { action: "list" })).details.items;
    assert.deepEqual(items.map((i: any) => [i.msg_id, i.status]), [["msg-2", "processing"], ["msg-3", "pending"]]);

    // 2. Idle active kill drains msg-3 immediately
    assert.equal((await peer.tools.get("coms_local_queue").execute("k2", { action: "kill", msg_id: "msg-2" })).details.killed, true);
    await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === "msg-3"));
  });

  it("sends one response when killing a bundled secondary and kills Space-selected rows in queue overlay", async () => {
    const { workspace, comsDir } = makeWorkspace();
    const peer = await bootPeer({ name: "receiver", sessionId: "sess-kill-bnd", project: "test-proj", cwd: workspace, comsDir });
    const sender = await createSenderServer(join(comsDir, "sender-bnd.sock"), "sess-sender", "coordinator", workspace);

    // 1. Bundled secondary kill sends single killed_by_user response even after primary turn_end
    await sender.sendPrompt(peer.endpoint, "msg-0", "Init");
    await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === "msg-0"));
    await sender.sendPrompt(peer.endpoint, "msg-bp", "Primary");
    await sender.sendPrompt(peer.endpoint, "msg-bs", "Secondary");
    await peer.tools.get("coms_local_queue").execute("k0", { action: "kill", msg_id: "msg-0" });
    await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === "msg-bp"));
    await peer.handlers.get("message_start")?.({ message: { role: "custom", ...peer.messages.find((m) => m?.details?.msg_id === "msg-bp") } });
    assert.equal((await peer.tools.get("coms_local_queue").execute("kbs", { action: "kill", msg_id: "msg-bs" })).details.killed, true);
    await peer.handlers.get("turn_end")?.(
      { type: "turn_end", turnIndex: 0, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] }, toolResults: [] },
      { cwd: workspace, hasUI: false, ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager: { getSessionId: () => "sess-kill-bnd", getBranch: () => [] } },
    );
    await waitUntil(() => sender.received.some((e) => e.type === "response" && e.msg_id === "msg-bp"));
    const secResps = sender.received.filter((e) => e.type === "response" && e.msg_id === "msg-bs");
    assert.equal(secResps.length, 1);
    assert.equal(secResps[0].error, "killed_by_user");

    // 2. Queue overlay multi-select kill
    await sender.sendPrompt(peer.endpoint, "q-1", "First");
    await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === "q-1"));
    await peer.handlers.get("agent_start")?.({}, {});
    await sender.sendPrompt(peer.endpoint, "q-2", "Second");
    await sender.sendPrompt(peer.endpoint, "q-3", "Third");

    await peer.runtime.openQueueOverlay("", {
      hasUI: true,
      ui: {
        notify() {},
        custom: async (factory: any) => new Promise((resolve) => {
          const comp = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, { matches: () => false }, resolve);
          for (const key of ["j", " ", "j", " ", "x", "\x1b"]) comp.handleInput(key);
          comp.dispose?.();
        }),
      },
    } as any);
    await waitUntil(() => sender.received.some((e) => e.msg_id === "q-2") && sender.received.some((e) => e.msg_id === "q-3"));
    assert.deepEqual((await peer.tools.get("coms_local_queue").execute("lq", { action: "list" })).details.items.map((i: any) => i.msg_id), ["q-1"]);
  });
});
