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
  SESSION_BRIDGE_SYMBOL,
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

function wrapClientWithHandlerSpies(inner: WsHubClient) {
  let rpcAttached = 0;
  let rpcDetached = 0;
  let eventAttached = 0;
  let eventDetached = 0;
  let welcomeAttached = 0;
  let welcomeDetached = 0;
  const activeRpcMethods = new Map<string, number>();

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
    handleRpc: (d, m, fn) => {
      rpcAttached++;
      const key = `${d}:${m}`;
      activeRpcMethods.set(key, (activeRpcMethods.get(key) ?? 0) + 1);
      let undone = false;
      const off = inner.handleRpc(d, m, fn);
      return () => {
        if (undone) return;
        undone = true;
        rpcDetached++;
        const next = (activeRpcMethods.get(key) ?? 1) - 1;
        if (next <= 0) activeRpcMethods.delete(key);
        else activeRpcMethods.set(key, next);
        off();
      };
    },
    onEvent: (fn) => {
      eventAttached++;
      let undone = false;
      const off = inner.onEvent(fn);
      return () => {
        if (undone) return;
        undone = true;
        eventDetached++;
        off();
      };
    },
    onWelcome: (fn) => {
      welcomeAttached++;
      let undone = false;
      const off = inner.onWelcome(fn);
      return () => {
        if (undone) return;
        undone = true;
        welcomeDetached++;
        off();
      };
    },
    onClose: (fn) => inner.onClose(fn),
    onDisconnect: (fn) => inner.onDisconnect(fn),
  };

  return {
    client: proxy,
    stats: () => ({
      rpcAttached,
      rpcDetached,
      rpcActive: rpcAttached - rpcDetached,
      eventAttached,
      eventDetached,
      eventActive: eventAttached - eventDetached,
      welcomeAttached,
      welcomeDetached,
      welcomeActive: welcomeAttached - welcomeDetached,
      activeRpcMethods: Object.fromEntries(activeRpcMethods.entries()),
    }),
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
  it("session-bridge onWsHubClientChanged isolates sessions and prunes empty slots on unsubscribe", () => {
    const seenA: Array<WsHubClient | null> = [];
    const seenB: Array<WsHubClient | null> = [];
    const fake1 = { isConnected: () => true } as unknown as WsHubClient;
    const fake2 = { isConnected: () => true } as unknown as WsHubClient;

    const unsubA = onWsHubClientChanged((c) => seenA.push(c), "sess-a");
    const unsubB = onWsHubClientChanged((c) => seenB.push(c), "sess-b");

    const unpubA1 = publishWsHubClient(() => fake1, "sess-a");
    notifyWsHubClientChanged(null, "sess-a");
    notifyWsHubClientChanged(fake2, "sess-a");
    unpubA1();

    assert.deepEqual(seenA, [fake1, null, fake2, null]);
    assert.deepEqual(seenB, []);

    unsubA();
    unsubA(); // idempotent
    unsubB();
    assert.equal((globalThis as Record<symbol, unknown>)[SESSION_BRIDGE_SYMBOL], undefined);
  });

  it("rebinds coms-p2p after /pi-ws restart, preserving cname/purpose and restoring coms_peers + coms_send", async () => {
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
        // Start a brand-new server on a fresh port synchronously scheduled via microtask;
        // waitForDaemon polls probeHealthFn until serverStopped flips back to false.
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

    // Boot ws-hub on server #1
    await lead.fire("session_start", { reason: "startup" }, leadCtx);
    await waitFor(() => Boolean(publishedWsHubClient(leadSessionId)?.isConnected()), "ws-hub initial connect");
    const firstHubClient = publishedWsHubClient(leadSessionId)!;

    // Start coms on lead using the shared ws-hub client with explicit cname + purpose
    await leadRuntime.start(leadCtx, {
      origin: "tool",
      flags: {
        project,
        cname: "alpha-lead",
        purpose: "Lead orchestrator for restart recovery",
      },
    });
    assert.equal(leadRuntime.getWsHubClient(), firstHubClient);

    // Boot second peer ("beta-worker") directly against server #1
    const startWorkerOnPort = async (port: number) => {
      const workerPi = createFakePi();
      const workerCtx = makeCtx(tmp, workerSessionId, "rpc");
      const receivedPrompts: string[] = [];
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
      return {
        rt: workerRt,
        pi: workerPi,
        ctx: workerCtx,
        prompts: receivedPrompts,
      };
    };

    const worker1 = await startWorkerOnPort(activePort);
    const comsPeersTool = lead.tools.get("coms_peers");
    const comsSendTool = lead.tools.get("coms_send");
    assert.ok(comsPeersTool, "coms_peers tool registered");
    assert.ok(comsSendTool, "coms_send tool registered");

    // Verify BEFORE restart: coms_peers sees both peers and coms_send succeeds
    await waitFor(async () => {
      const res = await httpJson(activePort, "GET", `/api/coms/peers?project=${project}`);
      const names = (res.body?.peers ?? []).map((p: any) => p.name);
      return names.includes("alpha-lead") && names.includes("beta-worker");
    }, "both peers visible on server #1");

    const preSend = await comsSendTool.execute("call-pre", { target: "beta-worker", prompt: "hello before restart" }, undefined, undefined, leadCtx);
    assert.equal(preSend?.isError, undefined);
    await waitFor(
      () => worker1.pi.sentMessages.some((m) => String(m.msg?.content ?? "").includes("hello before restart")),
      "worker1 received pre-restart prompt",
    );

    // Stop old worker1 & old server #1 as part of real `/pi-ws restart`
    await worker1.rt.stop({ reason: "restart_sim" });
    const oldServer = activeServer;
    const piWsCmd = lead.commands.get("pi-ws");
    assert.ok(piWsCmd, "/pi-ws command registered");

    // Execute REAL `/pi-ws restart` (closes firstHubClient, spawns server #2, creates new WsHubClient!)
    const restartPromise = piWsCmd.handler("restart", leadCtx);
    // Close old server #1 after disconnectClient runs
    await new Promise((r) => setTimeout(r, 50));
    await oldServer.stop();
    await restartPromise;

    // Wait for ws-hub's brand-new WsHubClient to connect to server #2 and coms-p2p to auto-rebind
    await waitFor(() => {
      const current = publishedWsHubClient(leadSessionId);
      return Boolean(current && current !== firstHubClient && current.isConnected());
    }, "ws-hub replacement client connected");
    const secondHubClient = publishedWsHubClient(leadSessionId)!;
    assert.notEqual(secondHubClient, firstHubClient, "ws-hub should have created a brand-new WsHubClient");
    assert.equal(firstHubClient.isConnected(), false, "old WsHubClient must stay closed");

    // Without calling coms_stop / coms_start / reload, lead must auto-rebind and re-register on server #2
    await waitFor(async () => {
      const res = await httpJson(activePort, "GET", `/api/coms/peers?project=${project}`);
      const self = (res.body?.peers ?? []).find((p: any) => p.coms_session_id === leadSessionId);
      return Boolean(self && self.name === "alpha-lead" && self.purpose === "Lead orchestrator for restart recovery");
    }, "alpha-lead auto re-registered on server #2 with preserved cname and purpose");

    assert.equal(leadRuntime.getWsHubClient(), secondHubClient, "coms runtime rebound to secondHubClient");
    assert.equal(leadRuntime.getSelf()?.name, "alpha-lead");

    // Reconnect beta-worker onto server #2
    const worker2 = await startWorkerOnPort(activePort);
    await waitFor(async () => {
      const res = await httpJson(activePort, "GET", `/api/coms/peers?project=${project}`);
      const names = (res.body?.peers ?? []).map((p: any) => p.name);
      return names.includes("alpha-lead") && names.includes("beta-worker");
    }, "both peers visible on server #2");

    // Verify coms_peers tool sees both peers after restart
    const peersRes = await comsPeersTool.execute("call-peers", { project }, undefined, undefined, leadCtx);
    const peersText = peersRes?.content?.[0]?.text ?? "";
    assert.match(peersText, /alpha-lead/);
    assert.match(peersText, /beta-worker/);
    assert.match(peersText, /Lead orchestrator for restart recovery/);

    // Verify coms_send tool succeeds after restart (does NOT throw "pi-ws-server is not running")
    const postSend = await comsSendTool.execute("call-post", { target: "beta-worker", prompt: "hello after restart" }, undefined, undefined, leadCtx);
    assert.equal(postSend?.isError, undefined);
    await waitFor(
      () => worker2.pi.sentMessages.some((m) => String(m.msg?.content ?? "").includes("hello after restart")),
      "worker2 received post-restart prompt",
    );

    // Verify inbound RPC delivery on lead's rebound client also works (beta-worker -> alpha-lead)
    const workerSendTool = worker2.pi.tools.get("coms_send");
    assert.ok(workerSendTool, "worker coms_send tool registered");
    const inboundSend = await workerSendTool.execute(
      "call-inbound",
      { target: "alpha-lead", prompt: "replying back on new hub" },
      undefined,
      undefined,
      worker2.ctx,
    );
    assert.equal(inboundSend?.isError, undefined);
    await waitFor(
      () => lead.sentMessages.some((m) => String(m.msg?.content ?? "").includes("replying back on new hub")),
      "lead received inbound prompt on rebound WsHubClient",
    );
  });

  it("unsubscribes old handlers cleanly across repeated restarts with zero duplicate handlers or leaks", async () => {
    const tmp = makeTmpDir("coms-rebind-repeat-");
    const comsDir = path.join(tmp, "coms");
    const restoreEnv = withIsolatedComsEnv(comsDir);
    extraCleanups.push(restoreEnv);

    const server = await startServer();
    const sessionId = "sess-repeat-2001";
    const project = "repeat-proj";

    const mkSpiedClient = async () => {
      const raw = createWsHubClient({
        url: `ws://127.0.0.1:${server.port}/ws/peer`,
        hello: { sessionId, project, cwd: tmp, capabilities: ["session"] },
        reconnect: false,
      });
      clients.push(raw);
      const spied = wrapClientWithHandlerSpies(raw);
      const w = nextWelcome(raw);
      raw.connect();
      await w;
      return spied;
    };

    const spied1 = await mkSpiedClient();
    let currentClient: WsHubClient | null = spied1.client;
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

    assert.equal(spied1.stats().rpcActive, 9);
    assert.equal(spied1.stats().eventActive, 1);
    assert.equal(spied1.stats().welcomeActive, 1);

    // Perform 3 consecutive client replacements
    const previousSpies = [spied1];
    let activeSpy = spied1;
    for (let i = 0; i < 3; i++) {
      activeSpy.client.close();
      currentClient = null;
      notifyWsHubClientChanged(null, sessionId);
      assert.equal(activeSpy.stats().rpcActive, 0, `cycle ${i + 1}: old RPC handlers must be detached`);
      assert.equal(activeSpy.stats().eventActive, 0, `cycle ${i + 1}: old event listener must be detached`);
      assert.equal(activeSpy.stats().welcomeActive, 0, `cycle ${i + 1}: old welcome listener must be detached`);

      const nextSpy = await mkSpiedClient();
      currentClient = nextSpy.client;
      notifyWsHubClientChanged(nextSpy.client, sessionId);
      // Duplicate signal emission for the same client must be an idempotent no-op
      lead.pi.events.emit("ws-hub:client-changed", { sessionKey: sessionId, client: nextSpy.client });
      lead.pi.events.emit("ws-hub:client-ready", { client: nextSpy.client, sessionId });

      assert.equal(rt.getWsHubClient(), nextSpy.client);
      assert.equal(nextSpy.stats().rpcActive, 9, `cycle ${i + 1}: exactly 9 RPC handlers attached`);
      assert.equal(nextSpy.stats().eventActive, 1, `cycle ${i + 1}: exactly 1 event listener attached`);
      assert.equal(nextSpy.stats().welcomeActive, 1, `cycle ${i + 1}: exactly 1 welcome listener attached`);
      for (const [method, count] of Object.entries(nextSpy.stats().activeRpcMethods)) {
        assert.equal(count, 1, `cycle ${i + 1}: duplicate handler for ${method}`);
      }

      await waitFor(async () => {
        const res = await httpJson(server.port, "GET", `/api/coms/peers?project=${project}`);
        const self = (res.body?.peers ?? []).find((p: any) => p.coms_session_id === sessionId);
        return Boolean(self && self.name === "steady-lead" && self.purpose === "Keep exact identity");
      }, `cycle ${i + 1} re-register`);

      activeSpy = nextSpy;
      previousSpies.push(nextSpy);
    }

    // Stop runtime and verify clean teardown + no resurrection on subsequent client changes
    await rt.stop({ reason: "stop" });
    assert.equal(activeSpy.stats().rpcActive, 0);
    assert.equal(activeSpy.stats().eventActive, 0);
    assert.equal(activeSpy.stats().welcomeActive, 0);

    const postStopSpy = await mkSpiedClient();
    currentClient = postStopSpy.client;
    notifyWsHubClientChanged(postStopSpy.client, sessionId);
    lead.pi.events.emit("ws-hub:client-changed", { sessionKey: sessionId, client: postStopSpy.client });
    assert.equal(postStopSpy.stats().rpcAttached, 0, "stopped runtime must not attach to future clients");
    assert.equal(postStopSpy.stats().eventAttached, 0);
    assert.equal(postStopSpy.stats().welcomeAttached, 0);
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

    // Connect a worker onto server2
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

    // Close client1 and silently swap published getter to connected client2 WITHOUT any event/notify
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

    // Calling coms_send triggers assertWsHubConnected -> syncSharedWsHubClient -> lazy rebind + register + send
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

  it("pidash rebinds its shared WsHubClient adapter when ws-hub replaces the client", async () => {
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

    // Simulate /pi-ws restart: close client1 and publish client2 on server2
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
    pidashPi.pi.events.emit("ws-hub:client-ready", { client: client2, sessionId });

    await waitFor(async () => {
      const res = await httpJson(server2.port, "GET", "/api/sessions");
      const s = (res.body?.sessions ?? []).find((item: any) => item.sessionId === sessionId);
      return Boolean(s?.capabilities?.includes("runtime"));
    }, "pidash re-attached runtime capability on server2");
  });
});
