/**
 * Regression tests for Issue #2001:
 * Automatic `coms-p2p` (and `pidash`) rebind when `ws-hub` replaces its shared `WsHubClient`
 * (e.g. after `/pi-ws restart` or `daemon_manage({ name: "pi-ws", action: "restart" })`).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  startPiWsServer,
  type PiWsServerHandle,
} from "../../../scripts/pi-ws-server.ts";
import {
  createWsHubClient,
  type WsHubClient,
} from "../../../extensions/shared/ws-hub-client.ts";
import {
  createComsPeerRuntime,
  type ComsPeerRuntime,
} from "../../../extensions/coms/coms-p2p.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { registerWsHub } from "../../../extensions/ws-hub/index.ts";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import {
  notifyWsHubClientChanged,
  onWsHubClientChanged,
  publishWsHubClient,
  publishedWsHubClient,
  resetSessionBridge,
} from "../../../extensions/shared/session-bridge.ts";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";

const servers: PiWsServerHandle[] = [];
const runtimes: ComsPeerRuntime[] = [];
const clients: WsHubClient[] = [];
const tmpDirs: string[] = [];
const extraCleanups: Array<() => void | Promise<void>> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function startServer(): Promise<PiWsServerHandle> {
  const handle = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: null,
  });
  servers.push(handle);
  return handle;
}

function nextWelcome(client: WsHubClient, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("welcome timeout"));
    }, timeoutMs);
    timer.unref?.();
    const off = client.onWelcome(() => {
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

async function waitFor(fn: () => boolean | Promise<boolean>, label = "condition", timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`Timed out waiting for ${label} (${timeoutMs}ms)`);
}

function httpJson(
  port: number,
  method: string,
  urlPath: string,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: urlPath, method, agent: false },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { data += chunk; });
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: data });
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function createFakePi() {
  const emitter = new EventEmitter();
  const lifecycle = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  const activeTools = new Set<string>();

  const pi: any = {
    events: {
      on(event: string, fn: (...args: any[]) => void) {
        emitter.on(event, fn);
        return () => { emitter.off(event, fn); };
      },
      once(event: string, fn: (...args: any[]) => void) {
        emitter.once(event, fn);
        return () => { emitter.off(event, fn); };
      },
      emit(event: string, data?: unknown) {
        emitter.emit(event, data);
      },
    },
    on(event: string, fn: (...args: any[]) => any) {
      let arr = lifecycle.get(event);
      if (!arr) {
        arr = [];
        lifecycle.set(event, arr);
      }
      arr.push(fn);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    registerFlag() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getFlag() { return undefined; },
    getAllTools() { return [...tools.values()]; },
    getActiveTools() { return [...activeTools]; },
    setActiveTools(next: string[]) {
      activeTools.clear();
      for (const n of next) activeTools.add(n);
    },
    sendMessage(msg: any, opts?: any) {
      sentMessages.push({ msg, opts });
    },
    sendUserMessage(content: any, opts?: any) {
      sentMessages.push({ msg: { role: "user", content }, opts });
    },
  };

  async function fire(event: string, payload: any, ctx: any): Promise<void> {
    for (const fn of lifecycle.get(event) ?? []) {
      await fn(payload, ctx);
    }
  }

  return { pi, emitter, lifecycle, commands, tools, sentMessages, fire };
}

function makeCtx(cwd: string, sessionId: string, mode: "tui" | "rpc" = "tui"): any {
  return {
    cwd,
    hasUI: mode === "tui",
    mode,
    isIdle: () => true,
    model: { id: "claude-sonnet-4", provider: "anthropic", name: "Claude Sonnet" },
    getContextUsage: () => ({ percent: 12 }),
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => path.join(cwd, `${sessionId}.jsonl`),
      getEntries: () => [],
      getLeafId: () => null,
      getEntryCount: () => 0,
    },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      setTheme: () => ({ success: true }),
      setTitle() {},
    },
  };
}

function wrapClientWithLeakTracker(inner: WsHubClient) {
  let activeSubscriptions = 0;
  let totalAttachments = 0;

  const track = (off: () => void): (() => void) => {
    totalAttachments++;
    activeSubscriptions++;
    let undone = false;
    return () => {
      if (undone) return;
      undone = true;
      activeSubscriptions--;
      off();
    };
  };

  const proxy: WsHubClient = {
    connect: () => inner.connect(),
    close: () => inner.close(),
    isConnected: () => inner.isConnected(),
    getSessionId: () => inner.getSessionId(),
    getCapabilities: () => inner.getCapabilities(),
    addCapabilities: (d) => inner.addCapabilities(d),
    send: (m) => inner.send(m),
    emitEvent: (d, e, p, s) => inner.emitEvent(d, e, p, s),
    updateSession: (p) => inner.updateSession(p),
    rpc: (d, m, p, o) => inner.rpc(d, m, p, o),
    handleRpc: (d, m, fn) => track(inner.handleRpc(d, m, fn)),
    onEvent: (fn) => track(inner.onEvent(fn)),
    onWelcome: (fn) => track(inner.onWelcome(fn)),
    onClose: (fn) => inner.onClose(fn),
    onDisconnect: (fn) => inner.onDisconnect(fn),
  };

  return {
    client: proxy,
    activeSubscriptions: () => activeSubscriptions,
    totalAttachments: () => totalAttachments,
  };
}

interface RestartedScenario {
  project: string;
  leadSessionId: string;
  activePort: number;
  firstHubClient: WsHubClient;
  secondHubClient: WsHubClient;
  lead: ReturnType<typeof createFakePi>;
  leadCtx: any;
  leadRuntime: ComsPeerRuntime;
  worker2: { rt: ComsPeerRuntime; pi: ReturnType<typeof createFakePi>; ctx: any };
}

/**
 * Shared fixture: boots lead (with real ws-hub + registerComs) and beta-worker on server #1,
 * triggers `/pi-ws restart` onto server #2, waits for auto-rebind, and reconnects beta-worker.
 */
async function setupRestartedLeadAndWorker(): Promise<RestartedScenario> {
  const tmp = makeTmpDir("coms-rebind-e2e-");
  const comsDir = path.join(tmp, "coms");
  const restoreEnv = withIsolatedComsEnv(comsDir);
  extraCleanups.push(restoreEnv);

  let activeServer = await startServer();
  let activePort = activeServer.port;
  const leadSessionId = "sess-alpha-lead-2001";
  const workerSessionId = "sess-beta-worker-2001";
  const project = "rebind-demo";

  const lead = createFakePi();
  const leadCtx = makeCtx(tmp, leadSessionId, "tui");
  let serverStopped = false;

  registerWsHub(lead.pi, {
    probeHealthFn: async () => {
      if (serverStopped) return null;
      return {
        ok: true,
        status: "ok",
        service: "pi-ws-server",
        port: activePort,
        bind: "127.0.0.1",
        pid: process.pid,
        sessions: 0,
        peers: 0,
        clients: 0,
        domains: ["session", "coms", "runtime", "task", "diff", "confirm", "machines"],
        protocolVersion: 1,
      };
    },
    stopProcessFn: () => {
      serverStopped = true;
      return true;
    },
    spawnDaemonFn: () => {
      void startServer().then((nextServer) => {
        activeServer = nextServer;
        activePort = nextServer.port;
        serverStopped = false;
      });
    },
    startupWaitSeconds: 5,
  });

  const comsRegistration = registerComs(lead.pi, {
    comsDir,
    registerSignalHandlers: false,
  });
  const leadRuntime = comsRegistration.runtime;
  runtimes.push(leadRuntime);
  extraCleanups.push(() => lead.fire("session_shutdown", { reason: "test" }, leadCtx));

  await lead.fire("session_start", { reason: "startup" }, leadCtx);
  await waitFor(() => Boolean(publishedWsHubClient(leadSessionId)?.isConnected()), "ws-hub initial connect");
  const firstHubClient = publishedWsHubClient(leadSessionId)!;

  await leadRuntime.start(leadCtx, {
    origin: "tool",
    flags: {
      project,
      cname: "alpha-lead",
      purpose: "Lead orchestrator for restart recovery",
    },
  });

  const startWorkerOnPort = async (port: number) => {
    const workerPi = createFakePi();
    const workerCtx = makeCtx(tmp, workerSessionId, "rpc");
    const workerRt = createComsPeerRuntime(workerPi.pi, {
      deferred: true,
      comsDir,
      sessionId: workerSessionId,
      wsHubUrl: `ws://127.0.0.1:${port}/ws/peer`,
      registerSignalHandlers: false,
    });
    runtimes.push(workerRt);
    await workerRt.start(workerCtx, {
      origin: "tool",
      flags: { project, cname: "beta-worker", purpose: "Worker peer" },
    });
    return { rt: workerRt, pi: workerPi, ctx: workerCtx };
  };

  const worker1 = await startWorkerOnPort(activePort);
  await waitFor(async () => {
    const res = await httpJson(activePort, "GET", `/api/coms/peers?project=${project}`);
    const names = (res.body?.peers ?? []).map((p: any) => p.name);
    return names.includes("alpha-lead") && names.includes("beta-worker");
  }, "both peers visible on server #1");

  await worker1.rt.stop({ reason: "restart_sim" });
  const oldServer = activeServer;
  const piWsCmd = lead.commands.get("pi-ws");
  assert.ok(piWsCmd, "/pi-ws command registered");

  const restartPromise = piWsCmd.handler("restart", leadCtx);
  await new Promise((r) => setTimeout(r, 50));
  await oldServer.stop();
  await restartPromise;

  await waitFor(() => {
    const current = publishedWsHubClient(leadSessionId);
    return Boolean(current && current !== firstHubClient && current.isConnected());
  }, "ws-hub replacement client connected");
  const secondHubClient = publishedWsHubClient(leadSessionId)!;

  await waitFor(async () => {
    const res = await httpJson(activePort, "GET", `/api/coms/peers?project=${project}`);
    const self = (res.body?.peers ?? []).find((p: any) => p.coms_session_id === leadSessionId);
    return Boolean(self && self.name === "alpha-lead");
  }, "alpha-lead auto re-registered on server #2");

  const worker2 = await startWorkerOnPort(activePort);
  await waitFor(async () => {
    const res = await httpJson(activePort, "GET", `/api/coms/peers?project=${project}`);
    const names = (res.body?.peers ?? []).map((p: any) => p.name);
    return names.includes("alpha-lead") && names.includes("beta-worker");
  }, "both peers visible on server #2");

  return {
    project,
    leadSessionId,
    activePort,
    firstHubClient,
    secondHubClient,
    lead,
    leadCtx,
    leadRuntime,
    worker2,
  };
}

afterEach(async () => {
  while (extraCleanups.length > 0) {
    const fn = extraCleanups.pop()!;
    try { await fn(); } catch {}
  }
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    try { await rt.stop({ reason: "test_cleanup" }); } catch {}
  }
  while (clients.length > 0) {
    const c = clients.pop()!;
    try { c.close(); } catch {}
  }
  while (servers.length > 0) {
    const s = servers.pop()!;
    try { await s.stop(); } catch {}
  }
  resetSessionBridge({ all: true });
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("ws-hub shared client replacement and coms-p2p auto-rebind (#2001)", () => {
  it("isolates onWsHubClientChanged notifications per session key", () => {
    const seenA: Array<WsHubClient | null> = [];
    const seenB: Array<WsHubClient | null> = [];
    const fake1 = { isConnected: () => true, getSessionId: () => "sess-a" } as unknown as WsHubClient;
    const fake2 = { isConnected: () => true, getSessionId: () => "sess-a" } as unknown as WsHubClient;

    const unsubA = onWsHubClientChanged((c) => seenA.push(c), "sess-a");
    const unsubB = onWsHubClientChanged((c) => seenB.push(c), "sess-b");

    const unpubA = publishWsHubClient(() => fake1, "sess-a");
    notifyWsHubClientChanged(null, "sess-a");
    notifyWsHubClientChanged(fake2, "sess-a");
    unpubA();

    assert.deepEqual(seenA, [fake1, null, fake2, null]);
    assert.deepEqual(seenB, []);

    unsubA();
    unsubB();
  });

  it("stops delivering notifications after idempotent unsubscribe", () => {
    const seen: Array<WsHubClient | null> = [];
    const fake = { isConnected: () => true, getSessionId: () => "sess-unsub" } as unknown as WsHubClient;

    const unsub = onWsHubClientChanged((c) => seen.push(c), "sess-unsub");
    const unpub = publishWsHubClient(() => fake, "sess-unsub");
    unsub();
    unsub();

    notifyWsHubClientChanged(null, "sess-unsub");
    notifyWsHubClientChanged(fake, "sess-unsub");
    unpub();

    assert.deepEqual(seen, [fake]);
    assert.equal(publishedWsHubClient("sess-unsub"), null);
  });

  it("does not notify a new session listener with an older session's client on publishWsHubClient", () => {
    const seenNew: Array<WsHubClient | null> = [];
    const oldSessionClient = {
      isConnected: () => true,
      getSessionId: () => "sess-old",
    } as unknown as WsHubClient;

    const unsubNew = onWsHubClientChanged((c) => seenNew.push(c), "sess-new");
    const unpub = publishWsHubClient(() => oldSessionClient, "sess-new");

    assert.deepEqual(seenNew, []);
    unsubNew();
    unpub();
  });

  it("re-registers lead with preserved cname and purpose after /pi-ws restart", async () => {
    const s = await setupRestartedLeadAndWorker();

    assert.notEqual(s.secondHubClient, s.firstHubClient);
    assert.equal(s.firstHubClient.isConnected(), false);
    assert.equal(s.leadRuntime.getWsHubClient(), s.secondHubClient);
    assert.equal(s.leadRuntime.getSelf()?.name, "alpha-lead");

    const res = await httpJson(s.activePort, "GET", `/api/coms/peers?project=${s.project}`);
    const self = (res.body?.peers ?? []).find((p: any) => p.coms_session_id === s.leadSessionId);
    assert.equal(self?.name, "alpha-lead");
    assert.equal(self?.purpose, "Lead orchestrator for restart recovery");
  });

  it("lists rebound peers through coms_peers after /pi-ws restart", async () => {
    const s = await setupRestartedLeadAndWorker();
    const comsPeersTool = s.lead.tools.get("coms_peers");
    assert.ok(comsPeersTool, "coms_peers tool registered");

    const peersRes = await comsPeersTool.execute("call-peers", { project: s.project }, undefined, undefined, s.leadCtx);
    const peersText = peersRes?.content?.[0]?.text ?? "";
    assert.match(peersText, /alpha-lead/);
    assert.match(peersText, /beta-worker/);
    assert.match(peersText, /Lead orchestrator for restart recovery/);
  });

  it("delivers outbound coms_send messages after /pi-ws restart", async () => {
    const s = await setupRestartedLeadAndWorker();
    const comsSendTool = s.lead.tools.get("coms_send");
    assert.ok(comsSendTool, "coms_send tool registered");

    const postSend = await comsSendTool.execute(
      "call-post",
      { target: "beta-worker", prompt: "hello after restart" },
      undefined,
      undefined,
      s.leadCtx,
    );
    assert.equal(postSend?.isError, undefined);
    await waitFor(
      () => s.worker2.pi.sentMessages.some((m) => String(m.msg?.content ?? "").includes("hello after restart")),
      "worker2 received post-restart prompt",
    );
  });

  it("delivers inbound coms_send messages to the rebound peer after /pi-ws restart", async () => {
    const s = await setupRestartedLeadAndWorker();
    const workerSendTool = s.worker2.pi.tools.get("coms_send");
    assert.ok(workerSendTool, "worker coms_send tool registered");

    const inboundSend = await workerSendTool.execute(
      "call-inbound",
      { target: "alpha-lead", prompt: "replying back on new hub" },
      undefined,
      undefined,
      s.worker2.ctx,
    );
    assert.equal(inboundSend?.isError, undefined);
    await waitFor(
      () => s.lead.sentMessages.some((m) => String(m.msg?.content ?? "").includes("replying back on new hub")),
      "lead received inbound prompt on rebound WsHubClient",
    );
  });

  it("detaches old handlers cleanly across repeated restarts without duplicate RPC execution", async () => {
    const tmp = makeTmpDir("coms-rebind-repeat-");
    const comsDir = path.join(tmp, "coms");
    const restoreEnv = withIsolatedComsEnv(comsDir);
    extraCleanups.push(restoreEnv);

    const server = await startServer();
    const sessionId = "sess-repeat-2001";
    const callerSid = "sess-repeat-caller-2001";
    const project = "repeat-proj";

    const mkTrackedClient = async () => {
      const raw = createWsHubClient({
        url: `ws://127.0.0.1:${server.port}/ws/peer`,
        hello: { sessionId, project, cwd: tmp, capabilities: ["session"] },
        reconnect: false,
      });
      clients.push(raw);
      const tracked = wrapClientWithLeakTracker(raw);
      const w = nextWelcome(raw);
      raw.connect();
      await w;
      return tracked;
    };

    const callerClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: { sessionId: callerSid, project, cwd: tmp, capabilities: ["session", "coms"] },
      reconnect: false,
    });
    clients.push(callerClient);
    const callerWelcome = nextWelcome(callerClient);
    callerClient.connect();
    await callerWelcome;

    const tracked1 = await mkTrackedClient();
    let currentClient: WsHubClient | null = tracked1.client;
    const unpub = publishWsHubClient(() => currentClient, sessionId);
    extraCleanups.push(unpub);

    const lead = createFakePi();
    const ctx = makeCtx(tmp, sessionId, "tui");
    const rt = createComsPeerRuntime(lead.pi, {
      deferred: true,
      comsDir,
      sessionId,
      registerSignalHandlers: false,
    });
    runtimes.push(rt);

    await rt.start(ctx, {
      origin: "tool",
      flags: { project, cname: "steady-lead", purpose: "Keep exact identity" },
    });

    let activeTracker = tracked1;
    for (let i = 0; i < 3; i++) {
      activeTracker.client.close();
      currentClient = null;
      notifyWsHubClientChanged(null, sessionId);
      assert.equal(activeTracker.activeSubscriptions(), 0, `cycle ${i + 1}: old client subscriptions must be detached`);

      const nextTracker = await mkTrackedClient();
      currentClient = nextTracker.client;
      notifyWsHubClientChanged(nextTracker.client, sessionId);
      // Redundant duplicate lifecycle notifications for the same client must be idempotent no-ops
      const attachmentsAfterFirst = nextTracker.totalAttachments();
      lead.pi.events.emit("ws-hub:client-changed", { sessionKey: sessionId, client: nextTracker.client });
      lead.pi.events.emit("ws-hub:client-ready", { sessionKey: sessionId, client: nextTracker.client, sessionId });
      assert.equal(nextTracker.totalAttachments(), attachmentsAfterFirst, `cycle ${i + 1}: duplicate signals must not re-attach`);
      assert.equal(rt.getWsHubClient(), nextTracker.client);

      await waitFor(async () => {
        const res = await httpJson(server.port, "GET", `/api/coms/peers?project=${project}`);
        const self = (res.body?.peers ?? []).find((p: any) => p.coms_session_id === sessionId);
        return Boolean(self && self.name === "steady-lead" && self.purpose === "Keep exact identity");
      }, `cycle ${i + 1} re-register`);

      // Verify observable RPC handling through the rebound client
      const pong = await callerClient.rpc<any>(
        "coms",
        "ping",
        { sender_session: callerSid, sender_endpoint: `ws-hub://${callerSid}` },
        { targetSessionId: sessionId },
      );
      assert.equal(pong?.type, "pong");

      activeTracker = nextTracker;
    }

    await rt.stop({ reason: "stop" });
    assert.equal(activeTracker.activeSubscriptions(), 0, "stopped runtime must release active client subscriptions");

    const postStopTracker = await mkTrackedClient();
    currentClient = postStopTracker.client;
    notifyWsHubClientChanged(postStopTracker.client, sessionId);
    lead.pi.events.emit("ws-hub:client-changed", { sessionKey: sessionId, client: postStopTracker.client });
    assert.equal(postStopTracker.totalAttachments(), 0, "stopped runtime must ignore future clients");
  });

  it("ignores unscoped and cross-session client-change events", async () => {
    const tmp = makeTmpDir("coms-rebind-isolation-");
    const comsDir = path.join(tmp, "coms");
    const restoreEnv = withIsolatedComsEnv(comsDir);
    extraCleanups.push(restoreEnv);

    const server = await startServer();
    const ownSid = "sess-own-2001";
    const otherSid = "sess-other-2001";
    const project = "isolation-proj";

    const ownClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: { sessionId: ownSid, project, cwd: tmp, capabilities: ["session"] },
      reconnect: false,
    });
    const otherClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: { sessionId: otherSid, project, cwd: tmp, capabilities: ["session"] },
      reconnect: false,
    });
    clients.push(ownClient, otherClient);
    await Promise.all([
      (async () => { const w = nextWelcome(ownClient); ownClient.connect(); await w; })(),
      (async () => { const w = nextWelcome(otherClient); otherClient.connect(); await w; })(),
    ]);

    const unpubOwn = publishWsHubClient(() => ownClient, ownSid);
    extraCleanups.push(unpubOwn);

    const lead = createFakePi();
    const ctx = makeCtx(tmp, ownSid, "tui");
    const rt = createComsPeerRuntime(lead.pi, {
      deferred: true,
      comsDir,
      sessionId: ownSid,
      registerSignalHandlers: false,
    });
    runtimes.push(rt);
    await rt.start(ctx, {
      origin: "tool",
      flags: { project, cname: "own-lead", purpose: "Must stay bound to own session" },
    });

    // Unscoped event, mismatched sessionKey event, and mismatched client sessionId must all be ignored
    lead.pi.events.emit("ws-hub:client-ready", { client: otherClient });
    lead.pi.events.emit("ws-hub:client-ready", { sessionKey: otherSid, client: otherClient, sessionId: otherSid });
    notifyWsHubClientChanged(otherClient, ownSid);

    assert.equal(rt.getWsHubClient(), ownClient);
    assert.equal(rt.getSelf()?.sessionId, ownSid);
  });

  it("lazily rebinds when assertWsHubConnected observes a newer publishedWsHubClient without a signal", async () => {
    const tmp = makeTmpDir("coms-rebind-lazy-");
    const comsDir = path.join(tmp, "coms");
    const restoreEnv = withIsolatedComsEnv(comsDir);
    extraCleanups.push(restoreEnv);

    const server1 = await startServer();
    const server2 = await startServer();
    const sessionId = "sess-lazy-2001";
    const workerSid = "sess-lazy-worker-2001";
    const project = "lazy-proj";

    const client1 = createWsHubClient({
      url: `ws://127.0.0.1:${server1.port}/ws/peer`,
      hello: { sessionId, project, cwd: tmp, capabilities: ["session"] },
      reconnect: false,
    });
    clients.push(client1);
    const w1 = nextWelcome(client1);
    client1.connect();
    await w1;

    let published: WsHubClient | null = client1;
    const unpub = publishWsHubClient(() => published, sessionId);
    extraCleanups.push(unpub);

    const lead = createFakePi();
    const ctx = makeCtx(tmp, sessionId, "tui");
    const rt = createComsPeerRuntime(lead.pi, {
      deferred: true,
      comsDir,
      sessionId,
      registerSignalHandlers: false,
    });
    runtimes.push(rt);
    await rt.start(ctx, {
      origin: "tool",
      flags: { project, cname: "lazy-lead", purpose: "Lazy rebind check" },
    });

    const workerPi = createFakePi();
    const workerCtx = makeCtx(tmp, workerSid, "rpc");
    const workerRt = createComsPeerRuntime(workerPi.pi, {
      deferred: true,
      comsDir,
      sessionId: workerSid,
      wsHubUrl: `ws://127.0.0.1:${server2.port}/ws/peer`,
      registerSignalHandlers: false,
    });
    runtimes.push(workerRt);
    await workerRt.start(workerCtx, {
      origin: "tool",
      flags: { project, cname: "lazy-worker", purpose: "Target peer" },
    });

    client1.close();
    const client2 = createWsHubClient({
      url: `ws://127.0.0.1:${server2.port}/ws/peer`,
      hello: { sessionId, project, cwd: tmp, capabilities: ["session"] },
      reconnect: false,
    });
    clients.push(client2);
    const w2 = nextWelcome(client2);
    client2.connect();
    await w2;
    published = client2;

    const sendTool = lead.tools.get("coms_send");
    assert.ok(sendTool);
    const res = await sendTool.execute("call-lazy", { target: "lazy-worker", prompt: "via lazy rebind" }, undefined, undefined, ctx);
    assert.equal(res?.isError, undefined);

    await waitFor(
      () => workerPi.sentMessages.some((m) => String(m.msg?.content ?? "").includes("via lazy rebind")),
      "lazy-worker received message via lazy rebind",
    );
    const peersRes = await httpJson(server2.port, "GET", `/api/coms/peers?project=${project}`);
    const self = (peersRes.body?.peers ?? []).find((p: any) => p.coms_session_id === sessionId);
    assert.equal(self?.name, "lazy-lead");
    assert.equal(self?.purpose, "Lazy rebind check");
  });

  it("rebinds pidash shared WsHubClient adapter when ws-hub replaces the client", async () => {
    const tmp = makeTmpDir("pidash-rebind-");
    const server1 = await startServer();
    const server2 = await startServer();
    const sessionId = "sess-pidash-rebind-2001";

    const client1 = createWsHubClient({
      url: `ws://127.0.0.1:${server1.port}/ws/peer`,
      hello: { sessionId, project: "pidash-rebind", cwd: tmp, capabilities: ["session"] },
      reconnect: false,
    });
    clients.push(client1);
    const w1 = nextWelcome(client1);
    client1.connect();
    await w1;

    let currentShared: WsHubClient | null = client1;
    const unpub = publishWsHubClient(() => currentShared, sessionId);
    extraCleanups.push(unpub);

    const pidashPi = createFakePi();
    const ctx = makeCtx(tmp, sessionId, "tui");
    registerPidash(pidashPi.pi, {
      probeHealthFn: async () => true,
      fetchGitStatus: async () => ({ branch: "dev", dirty: false, changes: 0 }),
      fetchWorktreeSummary: async () => ({ worktreeCount: 1, worktreeDirtyCount: 0, inLinkedWorktree: false }),
      periodicStatusTickMs: 60_000,
    });
    extraCleanups.push(() => pidashPi.fire("session_shutdown", { reason: "test" }, ctx));

    await pidashPi.fire("session_start", { reason: "startup" }, ctx);
    await waitFor(async () => {
      const res = await httpJson(server1.port, "GET", "/api/sessions");
      const s = (res.body?.sessions ?? []).find((item: any) => item.sessionId === sessionId);
      return Boolean(s?.capabilities?.includes("runtime"));
    }, "pidash runtime capability on server1");

    client1.close();
    const client2 = createWsHubClient({
      url: `ws://127.0.0.1:${server2.port}/ws/peer`,
      hello: { sessionId, project: "pidash-rebind", cwd: tmp, capabilities: ["session"] },
      reconnect: false,
    });
    clients.push(client2);
    const w2 = nextWelcome(client2);
    client2.connect();
    await w2;
    currentShared = client2;
    notifyWsHubClientChanged(client2, sessionId);
    pidashPi.pi.events.emit("ws-hub:client-ready", { sessionKey: sessionId, client: client2, sessionId });

    await waitFor(async () => {
      const res = await httpJson(server2.port, "GET", "/api/sessions");
      const s = (res.body?.sessions ?? []).find((item: any) => item.sessionId === sessionId);
      return Boolean(s?.capabilities?.includes("runtime"));
    }, "pidash re-attached runtime capability on server2");
  });
});
