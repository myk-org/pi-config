/**
 * #1481 — Unit tests for coms-wrapper PiDash bridge (`pidash:coms-peers-request`,
 * `pidash:coms-kill`, tab-isolated `allPeers`) and dreaming PiDash bridge (`pidash:memory-dream-request`).
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createComsPeerRuntime, type ComsPeerRuntime } from "../../../extensions/coms/coms-p2p.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { registerDreaming } from "../../../extensions/orchestrator/dreaming.ts";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

let wsServer: PiWsServerHandle;
let wsPeerUrl = "";
const seededClients: WsHubClient[] = [];
const comsEnvRestorers: Array<() => void> = [];

before(async () => {
  wsServer = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
  wsPeerUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
});

after(async () => {
  await wsServer?.stop();
});

afterEach(() => {
  for (const c of seededClients.splice(0)) c.close();
  for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
});

type Handler = (data: unknown) => any;

function createFakePi(flags?: Map<string, any>) {
  const listeners = new Map<string, Handler[]>();
  const lifecycle = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const emitted: Array<{ channel: string; data: any }> = [];
  const messages: any[] = [];
  const pi: any = {
    registerCommand: () => {},
    registerTool: () => {},
    registerFlag: () => {},
    registerMessageRenderer: () => {},
    registerShortcut: () => {},
    getFlag: (name: string) => flags?.get(name),
    appendEntry: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    sendMessage: (msg: any) => { messages.push(msg); },
    on: (name: string, fn: (ev: any, ctx: any) => any) => {
      const list = lifecycle.get(name) ?? [];
      list.push(fn);
      lifecycle.set(name, list);
    },
    events: {
      emit: (channel: string, data: unknown) => {
        emitted.push({ channel, data });
      },
      on: (channel: string, fn: Handler) => {
        const list = listeners.get(channel) ?? [];
        list.push(fn);
        listeners.set(channel, list);
        return () => {
          listeners.set(channel, (listeners.get(channel) ?? []).filter((h) => h !== fn));
        };
      },
    },
  };
  return {
    pi,
    emitted,
    messages,
    fireEvent: (channel: string, data?: unknown) => {
      for (const h of [...(listeners.get(channel) ?? [])]) h(data);
    },
    fireEventAsync: async (channel: string, data?: unknown) => {
      for (const h of [...(listeners.get(channel) ?? [])]) await h(data);
    },
    fireLifecycle: async (name: string, ev: any = {}, ctx: any = {}) => {
      for (const h of [...(lifecycle.get(name) ?? [])]) await h(ev, ctx);
    },
    shutdown: async (ev: any = { reason: "quit" }, ctx: any = {}) => {
      for (const h of lifecycle.get("session_shutdown") ?? []) await h(ev, ctx);
    },
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`waitUntil timed out after ${timeoutMs}ms`);
}

async function bootActiveQueuePeer(workspace: string, sessionId: string) {
  const comsDir = join(workspace, "coms");
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
  comsEnvRestorers.push(withIsolatedComsEnv(comsDir));

  const flags = new Map<string, any>([
    ["cname", "receiver"],
    ["project", "test-proj"],
  ]);
  const fake = createFakePi(flags);
  const runtime: ComsPeerRuntime = createComsPeerRuntime(fake.pi, {
    deferred: false,
    comsDir,
    sessionId,
    wsHubUrl: wsPeerUrl,
    allowSubagentChild: true,
    registerSignalHandlers: false,
  });

  const ctx = {
    cwd: workspace,
    model: { id: "test-model" },
    hasUI: false,
    ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
    },
  };
  await fake.fireLifecycle("session_start", {}, ctx);
  const self = runtime.getSelf();
  assert.ok(self?.endpoint, "peer registered on pi-ws-server");
  return { fake, runtime, comsDir, endpoint: self.endpoint, sessionId: self.sessionId };
}

async function createPromptSender(senderSession: string, senderName: string, cwd: string) {
  const received: any[] = [];
  const client = createWsHubClient({
    url: wsPeerUrl,
    hello: { sessionId: senderSession, project: "test-proj", cwd, cname: senderName, capabilities: ["session", "coms"] },
    reconnect: false,
  });
  client.handleRpc("coms", "reply", async (params) => {
    received.push(params);
    return { ok: true };
  });
  const welcomed = new Promise<void>((resolve) => { client.onWelcome(() => resolve()); });
  client.connect();
  await welcomed;
  await client.rpc("coms", "register", {
    coms_session_id: senderSession,
    name: senderName,
    project: "test-proj",
    purpose: "",
    model: "test-model",
    color: "#88c0d0",
    pid: process.pid,
    endpoint: `ws-hub://${senderSession}`,
    cwd,
    started_at: new Date().toISOString(),
    explicit: false,
  });

  const sendPrompt = (targetSessionId: string, msgId: string, prompt: string) =>
    client.rpc(
      "coms",
      "send",
      {
        type: "prompt",
        msg_id: msgId,
        sender_session: senderSession,
        sender_name: senderName,
        sender_endpoint: `ws-hub://${senderSession}`,
        sender_cwd: cwd,
        prompt,
        hops: 0,
        timestamp: new Date().toISOString(),
        targetSessionId,
      },
      { targetSessionId, msgId },
    );

  const close = () => {
    client.close();
  };

  return { received, sendPrompt, close };
}

async function seedLivePeer(project: string, name: string, pid: number): Promise<void> {
  const sid = `sid-${project}-${name}-${Math.random().toString(36).slice(2, 8)}`;
  const client = createWsHubClient({
    url: wsPeerUrl,
    hello: { sessionId: sid, project, cwd: `/tmp/${project}`, cname: name, capabilities: ["session", "coms"] },
    reconnect: false,
  });
  seededClients.push(client);
  const welcomed = new Promise<void>((resolve) => { client.onWelcome(() => resolve()); });
  client.connect();
  await welcomed;
  await client.rpc("coms", "register", {
    coms_session_id: sid,
    name,
    purpose: `work-${name}`,
    project,
    model: "gemini-4-neon",
    color: "#00bcd4",
    pid,
    endpoint: `ws-hub://${sid}`,
    cwd: `/tmp/${project}`,
    started_at: new Date().toISOString(),
    explicit: false,
  });
}

describe("coms-wrapper PiDash bridge (#1481)", () => {
  it("refuses pidash:coms-kill for an unsupervised peer", async () => {
    const dir = makeTempDir("coms-bridge-kill-unsup-");
    const fake = createFakePi();
    try {
      const ownProj = process.cwd().replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");
      await seedLivePeer(ownProj, "human-session", process.pid);

      registerComs(fake.pi, { comsDir: dir, wsHubUrl: wsPeerUrl, allowSubagentChild: true, registerSignalHandlers: false });
      await fake.fireEventAsync("pidash:coms-kill", {
        requestId: "kill-unsup",
        name: "human-session",
        project: ownProj,
      });

      const evt = [...fake.emitted].reverse().find((e) => e.channel === "pidash:coms-kill-result");
      assert.ok(evt);
      assert.equal(evt!.data.requestId, "kill-unsup");
      assert.equal(evt!.data.ok, false);
      assert.equal(evt!.data.killed, 0);
    } finally {
      await fake.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses ambiguous pidash:coms-revive across projects when scope is all (#1843)", async () => {
    const dir = makeTempDir("coms-bridge-revive-ambig-");
    const fake = createFakePi();
    try {
      const { upsertWsHubSupervisionRecord } = await import("../../../extensions/coms/coms-registry.ts");
      await upsertWsHubSupervisionRecord(
        { cname: "dup", project: "proj-a", cwd: dir, exitedAt: new Date().toISOString() },
        { wsHubUrl: wsPeerUrl },
      );
      await upsertWsHubSupervisionRecord(
        { cname: "dup", project: "proj-b", cwd: dir, exitedAt: new Date().toISOString() },
        { wsHubUrl: wsPeerUrl },
      );

      registerComs(fake.pi, { comsDir: dir, wsHubUrl: wsPeerUrl, allowSubagentChild: true, registerSignalHandlers: false });
      await fake.fireEventAsync("pidash:coms-revive", { requestId: "revive-ambig", name: "dup", scope: "all" });

      const evt = [...fake.emitted].reverse().find((e) => e.channel === "pidash:coms-revive-result");
      assert.ok(evt);
      assert.equal(evt!.data.requestId, "revive-ambig");
      assert.equal(evt!.data.ok, false);
      assert.match(String(evt!.data.message ?? ""), /Multiple stopped peers named "dup"/);
    } finally {
      await fake.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors explicit project qualifier on pidash:coms-revive even when another project has a live peer (#1843)", async () => {
    const dir = makeTempDir("coms-bridge-revive-proj-");
    const fake = createFakePi();
    try {
      await seedLivePeer("other-proj", "shared-name", process.pid);

      registerComs(fake.pi, { comsDir: dir, wsHubUrl: wsPeerUrl, allowSubagentChild: true, registerSignalHandlers: false });
      await fake.fireEventAsync("pidash:coms-revive", {
        requestId: "revive-proj",
        name: "shared-name",
        project: "target-proj",
        scope: "all",
      });

      const evt = [...fake.emitted].reverse().find((e) => e.channel === "pidash:coms-revive-result");
      assert.ok(evt);
      assert.equal(evt!.data.requestId, "revive-proj");
      assert.equal(evt!.data.ok, false);
      assert.match(String(evt!.data.message ?? ""), /No stopped supervised peer named "shared-name"/);
    } finally {
      await fake.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("coms-p2p PiDash queue bridge (#1481)", () => {
  it("cancels a queued inbound message on pidash:coms-queue-kill and re-emits updated pidash:coms-queue", async () => {
    const dir = makeTempDir("coms-queue-kill-real-");
    let peer: Awaited<ReturnType<typeof bootActiveQueuePeer>> | null = null;
    let sender: Awaited<ReturnType<typeof createPromptSender>> | null = null;
    try {
      peer = await bootActiveQueuePeer(dir, "sess-qkill-real");
      sender = await createPromptSender("sess-sender", "coordinator", dir);

      await sender.sendPrompt(peer.sessionId, "msg-active", "Active work");
      await waitUntil(() => peer!.fake.messages.some((m) => m?.details?.msg_id === "msg-active"));
      await sender.sendPrompt(peer.sessionId, "msg-queued", "Queued work to cancel");

      await peer.fake.fireEventAsync("pidash:coms-queue-kill", {
        requestId: "qkill-ok-1",
        msg_id: "msg-queued",
      });

      const resultEvt = [...peer.fake.emitted].reverse().find((e) => e.channel === "pidash:coms-queue-kill-result");
      assert.ok(resultEvt, "pidash:coms-queue-kill-result emitted");
      assert.equal(resultEvt!.data.requestId, "qkill-ok-1");
      assert.equal(resultEvt!.data.ok, true);
      assert.equal(resultEvt!.data.msg_id, "msg-queued");
      assert.equal(resultEvt!.data.sender_name, "coordinator");

      const queueEvt = [...peer.fake.emitted].reverse().find((e) => e.channel === "pidash:coms-queue");
      assert.ok(queueEvt, "pidash:coms-queue re-emitted");
      assert.equal(queueEvt!.data.active, true);
      assert.deepEqual(
        queueEvt!.data.items.map((i: any) => i.msg_id),
        ["msg-active"],
      );
    } finally {
      sender?.close();
      if (peer) await peer.runtime.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dreaming PiDash bridge (#1481)", () => {
  it("keeps dreamInFlight across session_start and ignores stale onComplete callbacks", async () => {
    const dir = makeTempDir("dream-bridge-inflight-");
    const fake = createFakePi();
    let spawned = 0;
    const onCompletes: Array<() => void> = [];
    try {
      withSubagentChildEnv(undefined, () => {
        registerDreaming(fake.pi, (_agent, _task, _cwd, _agents, opts) => {
          spawned++;
          if (opts?.onComplete) onCompletes.push(opts.onComplete);
          return { started: true, id: `dream-job-${spawned}` };
        });
      });

      fake.fireEvent("pidash:memory-dream-request", { cwd: dir, requestId: "req-1" });
      assert.equal(spawned, 1);

      // Switching sessions while a dream worker is still running must not start a competing dream.
      await fake.fireLifecycle("session_start", { reason: "new" }, { cwd: dir, mode: "interactive" });
      fake.fireEvent("pidash:memory-dream-request", { cwd: dir, requestId: "req-2" });
      const secondEvt = [...fake.emitted].reverse().find((e) => e.channel === "pidash:memory-dream-result");
      assert.equal(spawned, 1, "does not spawn a competing dream across session_start");
      assert.equal(secondEvt?.data.ok, false);
      assert.equal(secondEvt?.data.inFlight, true);
      assert.equal(secondEvt?.data.id, "dream-job-1");

      // Completing worker 1 allows worker 2 to start; re-firing worker 1's onComplete must not clear worker 2's guard.
      onCompletes[0]?.();
      fake.fireEvent("pidash:memory-dream-request", { cwd: dir, requestId: "req-3" });
      assert.equal(spawned, 2);
      onCompletes[0]?.();
      fake.fireEvent("pidash:memory-dream-request", { cwd: dir, requestId: "req-4" });
      const fourthEvt = [...fake.emitted].reverse().find((e) => e.channel === "pidash:memory-dream-result");
      assert.equal(spawned, 2, "stale onComplete from dream-job-1 does not clear dream-job-2 guard");
      assert.equal(fourthEvt?.data.inFlight, true);
      assert.equal(fourthEvt?.data.id, "dream-job-2");
    } finally {
      await fake.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
