/**
 * Single-behavior integration tests for `session.reload` + `POST /api/reload` (#1897).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";
import { buildPodmanRunArgs } from "../../../scripts/podman-peer-image.mjs";
import {
  createWsHubTokenLifecycle,
  runPodmanReloadCycle,
} from "../../../scripts/coms-peer-supervisor.mjs";
import {
  handlePidashBrowserSessionReload,
  SUBAGENT_READ_ONLY_REASON,
} from "../../../scripts/pidash-session-state.ts";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { WS_HUB_PEER_RELOAD_EXIT_CODE } from "../../../extensions/shared/ws-hub-protocol.ts";
import {
  publishWorkloadSources,
  publishWsHubClient,
  resetSessionBridge,
  type WorkloadAgent,
} from "../../../extensions/shared/session-bridge.ts";
import { registerWsHub } from "../../../extensions/ws-hub/index.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { isolatedChildEnv } from "../helpers/isolated-env.ts";

const servers: PiWsServerHandle[] = [];
const clients: WsHubClient[] = [];
const rawSockets: WebSocket[] = [];
const tmpDirs: string[] = [];
const childProcs: ReturnType<typeof spawn>[] = [];
const envCleanups: Array<() => void> = [];

function withSavedEnv(overrides: Record<string, string | undefined>): void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  envCleanups.push(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function startHub(opts: StartPiWsServerOptions = {}): Promise<PiWsServerHandle> {
  const handle = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: null,
    comsQueuePath: null,
    ...opts,
  });
  servers.push(handle);
  return handle;
}

async function connectPeerClient(
  port: number,
  hello: {
    sessionId: string;
    project: string;
    cwd: string;
    cname?: string;
    supervised?: boolean;
    subagentChild?: boolean;
    machine?: string;
  },
  opts: { token?: string } = {},
): Promise<WsHubClient> {
  const client = createWsHubClient({
    url: `ws://127.0.0.1:${port}/ws/peer`,
    hello,
    token: opts.token,
    reconnect: false,
  });
  clients.push(client);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("peer welcome timeout")), 4000);
    client.onWelcome(() => {
      clearTimeout(t);
      resolve();
    });
    client.connect();
  });
  return client;
}

function httpJson(
  port: number,
  method: string,
  pathname: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? null : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (payload !== null && !hasContentType) headers["Content-Type"] = "application/json";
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

function createFakePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: any) => any>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ message: any; opts?: any }> = [];
  const sentUserMessages: Array<{ content: string; opts?: any }> = [];
  const bus = new Map<string, Array<(data: unknown) => void>>();

  const pi: any = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: any) => any }) {
      commands.set(name, spec.handler);
    },
    registerTool(spec: any) {
      tools.set(spec.name, spec);
    },
    registerFlag() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getAllTools() {
      return Array.from(tools.values());
    },
    getActiveTools() {
      return Array.from(tools.keys());
    },
    setActiveTools() {},
    sendMessage(message: any, opts?: any) {
      sentMessages.push({ message, opts });
    },
    sendUserMessage(content: string, opts?: any) {
      sentUserMessages.push({ content, opts });
    },
    events: {
      on(ev: string, fn: (data: unknown) => void) {
        const list = bus.get(ev) ?? [];
        list.push(fn);
        bus.set(ev, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx !== -1) list.splice(idx, 1);
        };
      },
      emit(ev: string, data: unknown) {
        for (const fn of bus.get(ev) ?? []) fn(data);
      },
    },
  };

  return {
    pi,
    commands,
    tools,
    sentMessages,
    sentUserMessages,
    async emit(event: string, evObj: any, ctx?: any) {
      let lastResult: any;
      for (const fn of handlers.get(event) ?? []) {
        const res = await fn(evObj, ctx);
        if (res !== undefined) lastResult = res;
      }
      return lastResult;
    },
  };
}

afterEach(async () => {
  const noticeMap = (globalThis as Record<symbol, unknown>)[Symbol.for("pi.wsHub.reloadNotice")];
  if (noticeMap instanceof Map) noticeMap.clear();
  for (const fn of envCleanups.splice(0).reverse()) fn();
  for (const proc of childProcs.splice(0)) {
    try { proc.kill("SIGKILL"); } catch {}
  }
  for (const ws of rawSockets.splice(0)) {
    try { ws.close(); } catch {}
  }
  for (const c of clients.splice(0)) {
    try { c.close(); } catch {}
  }
  for (const s of servers.splice(0)) {
    try { await s.stop(); } catch {}
  }
  resetSessionBridge({ all: true });
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("pi-ws-server session.reload (#1897)", () => {
  it("POST /api/reload rejects invalid Host header with 403", async () => {
    const hub = await startHub();
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { Host: "evil.example.com" },
      body: { name: "alpha" },
    });
    assert.equal(res.status, 403);
  });

  it("POST /api/reload rejects unauthenticated non-loopback request with 401", async () => {
    const hub = await startHub({ isLocalClient: () => false });
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { name: "alpha" },
    });
    assert.equal(res.status, 401);
  });

  it("POST /api/reload rejects disallowed Origin header with 403", async () => {
    const hub = await startHub();
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { Origin: "https://evil.example.com" },
      body: { name: "alpha" },
    });
    assert.equal(res.status, 403);
  });

  it("POST /api/reload rejects text/plain CSRF POST with 415", async () => {
    const hub = await startHub();
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ name: "alpha" }),
    });
    assert.equal(res.status, 415);
  });

  it("POST /api/reload rejects peer-role bearer token with 403", async () => {
    const hub = await startHub();
    const peerToken = hub.tokenStore.mint({ role: "peer", label: "podman:alpha@proj-a" });
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { Authorization: `Bearer ${peerToken.token}` },
      body: { name: "alpha" },
    });
    assert.equal(res.status, 403);
  });

  it("session.reload RPC rejects token-authenticated peer callers with forbidden", async () => {
    const hub = await startHub();
    const hostPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-host-1",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "host",
    });
    let hostReloaded = false;
    hostPeer.handleRpc("session", "reload", async () => {
      hostReloaded = true;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const peerToken = hub.tokenStore.mint({ role: "peer", label: "sandbox", machine: "box-1" });
    const sandboxPeer = await connectPeerClient(
      hub.port,
      {
        sessionId: "sess-sandbox-1",
        project: "proj-a",
        cwd: "/workspace",
        cname: "sandbox",
        machine: "box-1",
      },
      { token: peerToken.token },
    );

    await assert.rejects(
      () => sandboxPeer.rpc("session", "reload", { sessionId: "sess-host-1", force: true }),
      (err: any) => err?.code === "forbidden",
    );
    await assert.rejects(
      () => sandboxPeer.rpc("session", "reload", { force: true }, { targetSessionId: "sess-host-1" }),
      (err: any) => err?.code === "forbidden",
    );
    assert.equal(hostReloaded, false);
  });

  it("session.reload RPC rejects supervised peer callers with forbidden", async () => {
    const hub = await startHub();
    const hostPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-host-2",
      project: "proj-a",
      cwd: "/tmp/proj-a",
    });
    let hostReloaded = false;
    hostPeer.handleRpc("session", "reload", async () => {
      hostReloaded = true;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const supervisedPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-supervised-caller",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "worker",
      supervised: true,
    });

    await assert.rejects(
      () => supervisedPeer.rpc("session", "reload", { sessionId: "sess-host-2" }),
      (err: any) => err?.code === "forbidden",
    );
    assert.equal(hostReloaded, false);
  });

  it("reloadSessions enforces project alongside sessionId", async () => {
    const hub = await startHub();
    const peer = await connectPeerClient(hub.port, {
      sessionId: "sess-proj-check",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "alpha",
      supervised: true,
    });
    let called = 0;
    peer.handleRpc("session", "reload", async () => {
      called += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const wrongProj = await hub.sessionsHandler.reloadSessions({
      sessionId: "sess-proj-check",
      project: "proj-b",
    });
    assert.equal(wrongProj.results.length, 0);
    assert.equal(called, 0);

    const rightProj = await hub.sessionsHandler.reloadSessions({
      sessionId: "sess-proj-check",
      project: "proj-a",
    });
    assert.equal(rightProj.results.length, 1);
    assert.equal(rightProj.results[0].reloaded, true);
    assert.equal(called, 1);
  });

  it("reloadSessions skips subagentChild sessions when reloading with all: true or project selector", async () => {
    const hub = await startHub();
    const regularPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-regular-1",
      project: "proj-sub",
      cwd: "/tmp/proj-sub",
      cname: "alpha",
      supervised: true,
    });
    const childPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-child-1",
      project: "proj-sub",
      cwd: "/tmp/proj-sub",
      cname: "child-worker",
      subagentChild: true,
    });

    let regularCalls = 0;
    let childCalls = 0;
    regularPeer.handleRpc("session", "reload", async () => {
      regularCalls += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    childPeer.handleRpc("session", "reload", async () => {
      childCalls += 1;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const byAll = await hub.sessionsHandler.reloadSessions({ all: true });
    assert.equal(byAll.ok, true);
    assert.deepEqual(
      byAll.results.map((r) => r.sessionId),
      ["sess-regular-1"],
    );

    const byProject = await hub.sessionsHandler.reloadSessions({ project: "proj-sub" });
    assert.equal(byProject.ok, true);
    assert.deepEqual(
      byProject.results.map((r) => r.sessionId),
      ["sess-regular-1"],
    );

    const byName = await hub.sessionsHandler.reloadSessions({ name: "child-worker" });
    assert.equal(byName.ok, true);
    assert.deepEqual(byName.results, []);

    assert.equal(regularCalls, 2);
    assert.equal(childCalls, 0);
  });

  it("reloadSessions refuses direct sessionId reload targeting a subagentChild", async () => {
    const hub = await startHub();
    const childPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-child-direct",
      project: "proj-sub",
      cwd: "/tmp/proj-sub",
      subagentChild: true,
    });

    let childCalls = 0;
    childPeer.handleRpc("session", "reload", async () => {
      childCalls += 1;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const res = await hub.sessionsHandler.reloadSessions({ sessionId: "sess-child-direct" });
    assert.equal(res.ok, false);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].sessionId, "sess-child-direct");
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].reloaded, false);
    assert.equal(res.results[0].reason, "subagent_read_only");
    assert.equal(childCalls, 0);
  });

  it("interactive ws-hub session dispatches /ws-reload on agent_end without writing reload.flag", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-reload-idle-");
    const { pi, sentUserMessages, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(pi, { reloadDispatchDelayMs: 5, stopProcessFn: () => false });
    let idle = false;
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => idle,
      sessionManager: { getSessionId: () => "sess-interactive-idle" },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);
    await emit("agent_start", {}, ctx);

    await httpJson(hub.port, "POST", "/api/reload", {
      body: { sessionId: "sess-interactive-idle" },
    });

    idle = true;
    await emit("agent_end", {}, ctx);
    assert.equal(sentUserMessages.length, 1);
    assert.equal(sentUserMessages[0].content, "/ws-reload");
    assert.equal(sentUserMessages[0].opts?.deliverAs, "followUp");
    assert.equal(fs.existsSync(path.join(cwd, ".pi", "run", "reload.flag")), false);

    await emit("session_shutdown", {}, ctx);
  });

  it("supervised ws-hub peer exits with WS_HUB_PEER_RELOAD_EXIT_CODE on session.reload", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-reload-supervised-");
    const { pi, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: "1",
      PI_PEER_CNAME: "pod-worker",
      PI_PEER_PROJECT: "proj-r",
    });

    const exitCodes: number[] = [];
    registerWsHub(pi, {
      reloadDispatchDelayMs: 5,
      stopProcessFn: () => false,
      onSupervisedReloadExit: (code) => exitCodes.push(code),
    });
    const ctx = {
      cwd,
      hasUI: true,
      mode: "rpc",
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-sup-1" },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { name: "pod-worker" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].mode, "supervisor-restart");
    assert.equal(res.body.results[0].reloaded, true);

    await sleep(50);
    assert.deepEqual(exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    await emit("session_shutdown", {}, ctx);
  });

  it("unsupervised RPC ws-hub session does NOT exit with code 75 on session.reload", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-reload-unsup-rpc-");
    const { pi, sentUserMessages, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
      PI_COMS_SUPERVISED: undefined,
    });

    const exitCodes: number[] = [];
    registerWsHub(pi, {
      reloadDispatchDelayMs: 5,
      stopProcessFn: () => false,
      onSupervisedReloadExit: (code) => exitCodes.push(code),
    });
    const ctx = {
      cwd,
      hasUI: false,
      mode: "rpc",
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-unsup-rpc-1" },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { sessionId: "sess-unsup-rpc-1" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].mode, "reload");

    await sleep(50);
    assert.deepEqual(exitCodes, []);
    assert.equal(sentUserMessages.length, 1);
    assert.equal(sentUserMessages[0].content, "/ws-reload");
    await emit("session_shutdown", {}, ctx);
  });

  it("runPodmanReloadCycle re-prepares agent dir, re-mints WS token, and launches replacement with PI_PEER_CONTINUE=1", async () => {
    const cwd = makeTmpDir("pi-podman-cycle-");
    const steps: string[] = [];
    let launchedArgs: string[] = [];

    const result = await runPodmanReloadCycle({
      containerName: "pi-peer-proj-worker-1234",
      cname: "worker",
      project: "proj-r",
      removeOwnContainer: () => {
        steps.push("remove");
        return true;
      },
      revokeWsToken: () => {
        steps.push("revoke");
      },
      preserveSessionAndCheckOwner: () => {
        steps.push("owner");
        return { owned: true, preservedSessionId: {} };
      },
      prepareAgentDir: () => {
        steps.push("prepareAgentDir");
        return { agentDir: cwd };
      },
      mintWsToken: async () => {
        steps.push("mintToken");
        return { wsHubTarget: { port: 19192 }, mintedWsToken: { tokenId: "tok-2", token: "secret-2" } };
      },
      buildRunArgs: ({ isReload, resumeSession, continueSession, agentMounts, wsAuth }) => {
        steps.push("buildArgs");
        return buildPodmanRunArgs({
          containerName: "pi-peer-proj-worker-1234",
          imageTag: "localhost/pi-peer:latest",
          uid: 1000,
          gid: 1000,
          selinuxEnforcing: false,
          cpus: 2,
          memory: "2g",
          pidsLimit: 256,
          piConfigDir: cwd,
          agentDir: agentMounts.agentDir,
          entrypointPath: path.join(cwd, "entrypoint.sh"),
          gitconfigSeedPath: path.join(cwd, "gitconfig"),
          workspacePath: cwd,
          comsDir: cwd,
          cname: "worker",
          project: "proj-r",
          ...(resumeSession ? { session: resumeSession } : {}),
          ...(isReload && continueSession ? { continueSession: true } : {}),
          wsHubPort: wsAuth.wsHubTarget.port,
          wsHubTokenEnv: true,
        });
      },
      launchContainer: async ({ runArgs }) => {
        steps.push("launch");
        launchedArgs = runArgs;
        return "cid-new-123456";
      },
      retryDelayMs: 0,
    });

    assert.equal(result.ok, true);
    assert.equal(result.continueSession, true);
    assert.equal(result.cid, "cid-new-123456");
    assert.deepEqual(steps, ["remove", "revoke", "owner", "prepareAgentDir", "mintToken", "buildArgs", "launch"]);
    assert.ok(launchedArgs.includes("PI_PEER_CONTINUE=1"));
  });

  it("runPodmanReloadCycle retries container removal once and aborts cleanly if removal fails", async () => {
    let removeCalls = 0;
    let launchCalls = 0;
    let revokeCalls = 0;
    const logged: string[] = [];

    const result = await runPodmanReloadCycle({
      containerName: "pi-peer-stuck-1234",
      cname: "stuck",
      project: "proj-r",
      removeOwnContainer: () => {
        removeCalls += 1;
        return false;
      },
      revokeWsToken: () => {
        revokeCalls += 1;
      },
      preserveSessionAndCheckOwner: () => ({ owned: true, preservedSessionId: {} }),
      prepareAgentDir: () => ({ agentDir: "/tmp" }),
      mintWsToken: async () => ({ wsHubTarget: null, mintedWsToken: null }),
      buildRunArgs: () => [],
      launchContainer: async () => {
        launchCalls += 1;
        return "should-not-launch";
      },
      retryDelayMs: 1,
      sleepFn: async () => {},
      logger: {
        warn: (ev: string) => logged.push(`warn:${ev}`),
        error: (ev: string) => logged.push(`error:${ev}`),
        info: (ev: string) => logged.push(`info:${ev}`),
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, "container_remove_failed");
    assert.equal(removeCalls, 2);
    assert.equal(revokeCalls, 1);
    assert.equal(launchCalls, 0);
    assert.deepEqual(logged, [
      "warn:podman_peer_reload_remove_retry",
      "error:podman_peer_reload_remove_failed",
    ]);
  });

  it("createWsHubTokenLifecycle awaits in-flight mint on shutdown and immediately revokes the freshly minted token", async () => {
    let shuttingDown = false;
    let mintedCallbackCalls = 0;
    const revoked: Array<{ target: any; tokenId: string }> = [];
    const target = { port: 19192, bind: "0.0.0.0" };

    let resolveMint!: (val: { tokenId: string; token: string } | null) => void;
    let mintStarted!: () => void;
    const mintStartedPromise = new Promise<void>((resolve) => {
      mintStarted = resolve;
    });

    const lifecycle = createWsHubTokenLifecycle({
      resolveTarget: async () => target,
      mintToken: () => {
        mintStarted();
        return new Promise((resolve) => {
          resolveMint = resolve;
        });
      },
      revokeToken: async (revTarget, tokenId) => {
        revoked.push({ target: revTarget, tokenId });
        return true;
      },
      isShuttingDown: () => shuttingDown,
      onTokenMinted: () => {
        mintedCallbackCalls += 1;
      },
      containerName: "pi-peer-race-1234",
    });

    const ensurePromise = lifecycle.ensureToken();
    await mintStartedPromise;

    shuttingDown = true;
    let revokeSettled = false;
    const revokePromise = lifecycle.revokeIfNeeded(2_000).then((ok) => {
      revokeSettled = true;
      return ok;
    });

    // Give microtasks a turn: revokeIfNeeded must wait for the in-flight mint before settling.
    await Promise.resolve();
    assert.equal(revokeSettled, false);

    resolveMint({ tokenId: "tok-race-99", token: "sec-race-99" });

    const [ensureResult, revokeResult] = await Promise.all([ensurePromise, revokePromise]);
    assert.equal(ensureResult, null);
    assert.equal(revokeResult, true);
    assert.equal(mintedCallbackCalls, 0);
    assert.deepEqual(revoked, [{ target, tokenId: "tok-race-99" }]);
    assert.deepEqual(lifecycle.getState(), { wsHubTarget: null, mintedWsToken: null });
  });

  it("coms-peer-supervisor restarts native peer with --continue after exit code 75", async () => {
    const cwd = makeTmpDir("pi-sup-restart-cwd-");
    const fakeBinDir = makeTmpDir("pi-fake-bin-");
    const homeDir = makeTmpDir("pi-sup-home-");
    const logPath = path.join(fakeBinDir, "invocations.jsonl");
    const fakePiPath = path.join(fakeBinDir, "pi");
    fs.writeFileSync(
      fakePiPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const countFile = ${JSON.stringify(logPath)};
let count = 0;
if (fs.existsSync(countFile)) count = fs.readFileSync(countFile, "utf8").trim().split("\\n").filter(Boolean).length;
fs.appendFileSync(countFile, JSON.stringify({ run: count + 1, args }) + "\\n");
if (count === 0) {
  setTimeout(() => process.exit(${WS_HUB_PEER_RELOAD_EXIT_CODE}), 40);
} else {
  // End with the supervisor, so a failed test leaves no process behind.
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 200);
}
`,
      { mode: 0o755 },
    );
    const supervisorScript = path.resolve("scripts/coms-peer-supervisor.mjs");
    const sup = spawn(
      process.execPath,
      [supervisorScript, "reload-native", "--project", "proj-sup", "--cwd", cwd],
      {
        env: isolatedChildEnv(homeDir, {
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          PI_COMS_DIR: path.join(homeDir, ".pi", "coms"),
        }),
        stdio: "ignore",
      },
    );
    childProcs.push(sup);

    const deadline = Date.now() + 5000;
    let lines: Array<{ run: number; args: string[] }> = [];
    while (Date.now() < deadline) {
      if (fs.existsSync(logPath)) {
        lines = fs
          .readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        if (lines.length >= 2) break;
      }
      await sleep(40);
    }
    assert.equal(lines.length, 2, "supervisor should restart child once after exit code 75");
    assert.equal(lines[0].args.includes("--continue"), false);
    assert.equal(lines[1].args.includes("--continue"), true);
    const exited = once(sup, "exit", { signal: AbortSignal.timeout(10_000) });
    sup.kill("SIGTERM");
    await exited;
  });

  it("/reload-peers command refuses execution inside supervised COMS peer sessions", async () => {
    withSavedEnv({
      PI_COMS_SUPERVISED_PEER: "1",
    });

    const { pi, commands } = createFakePi();
    registerComs(pi, {
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });

    const notices: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd: "/tmp/proj-c",
      hasUI: true,
      ui: { notify(msg: string, level: string) { notices.push({ msg, level }); } },
      sessionManager: { getSessionId: () => "sess-sup-cmd" },
    };

    const cmd = commands.get("reload-peers");
    assert.ok(cmd, "/reload-peers command should be registered");
    await cmd!("all", ctx);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].level, "warning");
    assert.match(notices[0].msg, /Refused: \/reload-peers is blocked/);
  });

  it("PiDash browser session-reload rejects non-loopback client when bound to loopback", () => {
    const sent: any[] = [];
    let postCalled = false;

    handlePidashBrowserSessionReload({
      ws: { send: (raw) => sent.push(JSON.parse(raw)) },
      parsed: { type: "session-reload", sessionId: "sess-1", requestId: "req-nonloop" },
      listenAddress: "127.0.0.1",
      remoteAddress: "192.168.1.50",
      piClients: new Map(),
      postReload: async () => {
        postCalled = true;
        return { ok: true, results: [] };
      },
    });

    assert.equal(postCalled, false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "session-reload-result");
    assert.equal(sent[0].requestId, "req-nonloop");
    assert.equal(sent[0].ok, false);
    assert.match(sent[0].message, /restricted to localhost/);
  });
});

describe("session.reload async subagent deferral (#2013)", () => {
  async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await sleep(15);
    }
  }

  function makeRunningAgent(
    id: string,
    overrides: Partial<WorkloadAgent> = {},
  ): WorkloadAgent {
    return {
      id,
      agent: "worker",
      task: `async task ${id}`,
      status: "running",
      startedAt: Date.now(),
      ...overrides,
    };
  }

  async function setupAsyncReloadSession(opts: {
    sessionId: string;
    mode: "supervised" | "interactive";
    agents?: WorkloadAgent[];
    idle?: boolean;
    reloadDispatchDelayMs?: number;
    pendingReloadPollMs?: number;
    pendingReloadIdleGraceMs?: number;
  }) {
    const hub = await startHub();
    const cwd = makeTmpDir(`pi-ws-reload-async-${opts.sessionId}-`);
    const { pi, commands, sentUserMessages, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: opts.mode === "supervised" ? "1" : undefined,
      PI_COMS_SUPERVISED: undefined,
      ...(opts.mode === "supervised"
        ? { PI_PEER_CNAME: opts.sessionId, PI_PEER_PROJECT: "proj-async" }
        : {}),
    });

    const exitCodes: number[] = [];
    registerWsHub(pi, {
      reloadDispatchDelayMs: opts.reloadDispatchDelayMs ?? 5,
      pendingReloadPollMs: opts.pendingReloadPollMs ?? 15,
      pendingReloadIdleGraceMs: opts.pendingReloadIdleGraceMs ?? 25,
      stopProcessFn: () => false,
      ...(opts.mode === "supervised"
        ? { onSupervisedReloadExit: (code) => exitCodes.push(code) }
        : {}),
    });

    let agents: WorkloadAgent[] = [...(opts.agents ?? [])];
    let idle = opts.idle ?? true;
    let reloadCalled = false;
    const unregisterWorkload = publishWorkloadSources(
      { agents: () => agents, crons: () => [] },
      opts.sessionId,
    );
    const ctx = {
      cwd,
      hasUI: true,
      mode: opts.mode === "supervised" ? "rpc" : "tui",
      isIdle: () => idle,
      sessionManager: { getSessionId: () => opts.sessionId },
      ...(opts.mode === "interactive"
        ? {
            waitForIdle: async () => {},
            reload: async () => {
              reloadCalled = true;
              return true;
            },
          }
        : {}),
    };

    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);

    return {
      hub,
      ctx,
      commands,
      sentUserMessages,
      exitCodes,
      emit,
      setAgents(next: WorkloadAgent[]) {
        agents = next;
      },
      setIdle(next: boolean) {
        idle = next;
      },
      isReloadCalled() {
        return reloadCalled;
      },
      async cleanup() {
        unregisterWorkload();
        await emit("session_shutdown", {}, ctx);
      },
    };
  }

  it("dispatches queued supervised reload exit 75 once running non-fireAndForget async subagent finishes", async () => {
    const sessionId = "sess-async-sup-finish";
    const running = makeRunningAgent("async-job-2");
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      agents: [running],
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].queued, true);

      session.setAgents([{ ...running, status: "complete", delivered: true }]);
      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });

  it("keeps queued supervised reload pending across agent_end while a non-fireAndForget async subagent is still running", async () => {
    const sessionId = "sess-async-sup-agent-end";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      idle: false,
      agents: [makeRunningAgent("async-job-3")],
    });

    try {
      await session.emit("agent_start", {}, session.ctx);

      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].queued, true);
      assert.equal(res.body.results[0].mode, "supervisor-restart");

      session.setIdle(true);
      await session.emit("agent_end", {}, session.ctx);
      await sleep(80);
      assert.deepEqual(session.exitCodes, []);

      session.setIdle(false);
      await session.emit("agent_start", {}, session.ctx);
      session.setAgents([]);
      session.setIdle(true);
      await session.emit("agent_end", {}, session.ctx);

      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });

  it("requeues scheduled supervised reload exit if an async subagent starts during reloadDispatchDelayMs", async () => {
    const sessionId = "sess-async-sup-requeue-delay";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      reloadDispatchDelayMs: 60,
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].queued, false);
      assert.equal(res.body.results[0].mode, "supervisor-restart");

      session.setAgents([makeRunningAgent("async-job-delay-race")]);
      await sleep(100);
      assert.deepEqual(session.exitCodes, []);

      session.setAgents([]);
      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });

  it("requeues /ws-reload command and re-arms watch when an async subagent starts before command execution", async () => {
    const sessionId = "sess-async-tui-cmd-requeue";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "interactive",
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].queued, false);
      assert.equal(res.body.results[0].mode, "reload");

      await waitUntil(() => session.sentUserMessages.length === 1);
      assert.equal(session.sentUserMessages[0].content, "/ws-reload");

      session.setAgents([makeRunningAgent("async-job-cmd-race")]);
      const wsReloadHandler = session.commands.get("ws-reload");
      assert.ok(wsReloadHandler, "/ws-reload command should be registered");
      await wsReloadHandler!("", session.ctx);
      assert.equal(session.isReloadCalled(), false);

      session.setAgents([]);
      await waitUntil(() => session.sentUserMessages.length >= 2);
      assert.equal(session.sentUserMessages.length, 2);
      assert.equal(session.sentUserMessages[1].content, "/ws-reload");
      assert.equal(session.sentUserMessages[1].opts?.deliverAs, "followUp");
    } finally {
      await session.cleanup();
    }
  });

  it("bypasses running non-fireAndForget async subagents when session.reload has force: true", async () => {
    const sessionId = "sess-async-force";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      agents: [makeRunningAgent("async-job-force")],
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId, force: true },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results.length, 1);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].reloaded, true);
      assert.equal(res.body.results[0].queued, false);
      assert.equal(res.body.results[0].mode, "supervisor-restart");

      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });
});

describe("session.reload self / --self and includeSessionId (#2045)", () => {
  function setupComsReloadHarness(
    hubPort: number,
    client: Awaited<ReturnType<typeof connectPeerClient>>,
    sessionId?: string,
    cwd = "/tmp/proj-c",
  ) {
    withSavedEnv({
      ...(sessionId === undefined ? { PI_SESSION_ID: undefined } : {}),
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const { pi, tools, commands } = createFakePi();
    registerComs(pi, {
      wsHubUrl: `ws://127.0.0.1:${hubPort}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    publishWsHubClient(() => client, sessionId);

    const notices: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd,
      hasUI: true,
      ui: {
        notify(msg: string, level: string) {
          notices.push({ msg, level });
        },
      },
      sessionManager: sessionId ? { getSessionId: () => sessionId } : {},
    };

    const reloadTool = tools.get("coms_peer_reload");
    assert.ok(reloadTool, "coms_peer_reload tool should be registered");
    const reloadCmd = commands.get("reload-peers");
    assert.ok(reloadCmd, "/reload-peers command should be registered");

    return { reloadTool, reloadCmd: reloadCmd!, ctx, notices };
  }

  it("coms_peer_reload with mistyped name + self: true fails without reloading caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-typo-tool-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "lead",
    });
    const alphaPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-typo-tool-alpha",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "alpha",
      supervised: true,
    });

    const reloaded: string[] = [];
    selfClient.handleRpc("session", "reload", async () => {
      reloaded.push("lead");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    alphaPeer.handleRpc("session", "reload", async () => {
      reloaded.push("alpha");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-typo-tool-caller");
    const toolRes = await reloadTool.execute("t-typo-self", { name: "typo", self: true }, undefined, undefined, ctx);
    assert.equal(toolRes.details.ok, false);
    assert.equal(toolRes.isError, true);
    assert.deepEqual(reloaded, []);
  });

  it("coms_peer_reload with { self: true } fails when current session ID cannot be resolved", async () => {
    const hub = await startHub();
    const peer = await connectPeerClient(hub.port, {
      sessionId: "sess-err-missing-sid-peer",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    let reloadRpcCalls = 0;
    peer.handleRpc("session", "reload", async () => {
      reloadRpcCalls += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, peer, undefined);
    for (const params of [{ self: true }, { all: true, self: true }]) {
      const res = await reloadTool.execute("t-err-missing-sid", params, undefined, undefined, ctx);
      assert.equal(res.details.ok, false);
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /Cannot resolve current session ID to reload self\./);
    }
    assert.equal(reloadRpcCalls, 0);
  });

  it("POST /api/reload with includeSessionId deduplicates a named session already matching all", async () => {
    const hub = await startHub();
    const unnamedPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-dedup-unnamed",
      project: "proj-dedup",
      cwd: "/tmp/proj-dedup",
    });
    const namedPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-dedup-named",
      project: "proj-dedup",
      cwd: "/tmp/proj-dedup",
      cname: "alpha",
      supervised: true,
    });

    const counts = new Map<string, number>([
      ["sess-dedup-unnamed", 0],
      ["sess-dedup-named", 0],
    ]);
    for (const [id, client] of [
      ["sess-dedup-unnamed", unnamedPeer],
      ["sess-dedup-named", namedPeer],
    ] as const) {
      client.handleRpc("session", "reload", async () => {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return { ok: true, reloaded: true, mode: "reload" };
      });
    }

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: {
        all: true,
        project: "proj-dedup",
        includeSessions: false,
        includeSessionId: "sess-dedup-named",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(
      res.body.results.map((r: any) => r.sessionId),
      ["sess-dedup-named"],
    );
    assert.equal(counts.get("sess-dedup-named"), 1);
    assert.equal(counts.get("sess-dedup-unnamed"), 0);
  });

  it("reloadSessions with includeSessionId settles peer reloads before dispatching to self", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-order-self",
      project: "proj-order",
      cwd: "/tmp/proj-order",
      cname: "caller",
    });
    const slowPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-order-peer",
      project: "proj-order",
      cwd: "/tmp/proj-order",
      cname: "worker",
      supervised: true,
    });

    const events: string[] = [];
    slowPeer.handleRpc("session", "reload", async () => {
      events.push("peer:start");
      await new Promise((r) => setTimeout(r, 40));
      events.push("peer:end");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    selfPeer.handleRpc("session", "reload", async () => {
      events.push("self:start");
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const res = await hub.sessionsHandler.reloadSessions({
      all: true,
      project: "proj-order",
      includeSessionId: "sess-order-self",
    });
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.results.map((r) => r.sessionId),
      ["sess-order-peer", "sess-order-self"],
    );
    assert.deepEqual(events, ["peer:start", "peer:end", "self:start"]);
  });

  it("handlePidashBrowserSessionReload refuses subagentChild includeSessionId", () => {
    const subSent: any[] = [];
    let subPostCalled = false;
    const piClients = new Map<string, any>([
      [
        "sess-browser-subagent",
        {
          session: { sessionId: "sess-browser-subagent", subagentChild: true },
        },
      ],
    ]);

    handlePidashBrowserSessionReload({
      ws: { send: (raw) => subSent.push(JSON.parse(raw)) },
      parsed: {
        type: "session-reload",
        all: true,
        includeSessionId: "sess-browser-subagent",
        requestId: "req-inc-subagent",
      },
      listenAddress: "127.0.0.1",
      remoteAddress: "127.0.0.1",
      piClients,
      postReload: async () => {
        subPostCalled = true;
        return { ok: true, results: [] };
      },
    });

    assert.equal(subPostCalled, false);
    assert.equal(subSent.length, 1);
    assert.equal(subSent[0].type, "session-reload-result");
    assert.equal(subSent[0].requestId, "req-inc-subagent");
    assert.equal(subSent[0].ok, false);
    assert.equal(subSent[0].sessionId, "sess-browser-subagent");
    assert.equal(subSent[0].message, SUBAGENT_READ_ONLY_REASON);
  });
});

describe("coms_peer_reload self-reload guard & post-reload continuation (#2071)", () => {
  function setupComsGuardHarness(
    hubPort: number,
    client: Awaited<ReturnType<typeof connectPeerClient>>,
    sessionId: string,
    cwd = "/tmp/proj-2071",
  ) {
    withSavedEnv({
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const { pi, tools, commands, emit } = createFakePi();
    registerComs(pi, {
      wsHubUrl: `ws://127.0.0.1:${hubPort}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    publishWsHubClient(() => client, sessionId);

    const notices: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      ui: {
        notify(msg: string, level: string) {
          notices.push({ msg, level });
        },
      },
      sessionManager: { getSessionId: () => sessionId },
    };

    const reloadTool = tools.get("coms_peer_reload");
    assert.ok(reloadTool, "coms_peer_reload tool should be registered");
    const reloadCmd = commands.get("reload-peers");
    assert.ok(reloadCmd, "/reload-peers command should be registered");

    return { reloadTool, reloadCmd: reloadCmd!, emit, ctx, notices };
  }

  it("coms_peer_reload(self: true) blocks subsequent tool calls in the same turn while queued", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-block",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    selfClient.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: true,
      mode: "reload",
    }));

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-block");
    assert.equal(await emit("tool_call", { toolName: "bash" }, ctx), undefined);

    await reloadTool.execute("t-2071-blk", { self: true }, undefined, undefined, ctx);

    const bashDecision = await emit("tool_call", { toolName: "bash" }, ctx);
    assert.equal(bashDecision?.block, true);
    assert.match(bashDecision?.reason ?? "", /Self-reload is queued for this session/);

    const codemodeDecision = await emit("tool_call", { toolName: "codemode" }, ctx);
    assert.equal(codemodeDecision?.block, true);
  });

  it("self-reload tool_call guard clears on agent_end", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-agent-end",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    selfClient.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: true,
      mode: "reload",
    }));

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-agent-end");
    await reloadTool.execute("t-2071-ae", { self: true }, undefined, undefined, ctx);
    assert.equal((await emit("tool_call", { toolName: "read" }, ctx))?.block, true);

    await emit("agent_end", {}, ctx);
    assert.equal(await emit("tool_call", { toolName: "read" }, ctx), undefined);
  });

  it("coms_peer_reload({ self: true }) does not arm same-turn guard when reload fails", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-fail",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    selfClient.handleRpc("session", "reload", async () => ({
      ok: false,
      reloaded: false,
      queued: true,
      reason: "reload_unsupported",
    }));

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-fail");
    const res = await reloadTool.execute("t-2071-fail", { self: true }, undefined, undefined, ctx);

    assert.equal(res.details.ok, false);
    assert.equal(res.details.selfQueued, undefined);
    assert.equal(await emit("tool_call", { toolName: "bash" }, ctx), undefined);
  });

  it("coms_peer_reload({ all: true, self: true }) forwards continueAfterReload exclusively to caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-fanout-self",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    const otherPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-fanout-peer",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
      cname: "worker-fanout",
      supervised: true,
    });

    const receivedBySession = new Map<string, Record<string, unknown> | undefined>();
    selfClient.handleRpc("session", "reload", async (params) => {
      receivedBySession.set("sess-2071-fanout-self", params);
      return { ok: true, reloaded: true, queued: true, mode: "reload" };
    });
    otherPeer.handleRpc("session", "reload", async (params) => {
      receivedBySession.set("sess-2071-fanout-peer", params);
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-fanout-self");
    const res = await reloadTool.execute("t-2071-fanout", { all: true, self: true }, undefined, undefined, ctx);

    assert.equal(res.details.ok, true);
    assert.equal(res.details.selfQueued, true);
    assert.equal(receivedBySession.get("sess-2071-fanout-self")?.continueAfterReload, true);
    assert.equal(receivedBySession.get("sess-2071-fanout-peer")?.continueAfterReload, undefined);
  });

  it("ws-hub sends followUp continuation once on reload session_start after agent-initiated self reload", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-2071-cont-");
    const sessionId = "sess-2071-cont-live";
    const oldHarness = createFakePi();
    const newHarness = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(oldHarness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    let idle = false;
    const oldCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => idle,
      waitForIdle: async () => {},
      sessionManager: { getSessionId: () => sessionId },
      reload: async () => {
        await oldHarness.emit("session_shutdown", {}, oldCtx);
        registerWsHub(newHarness.pi, {
          reloadDispatchDelayMs: 5,
          selfReloadContinuationDelayMs: 10,
          stopProcessFn: () => false,
        });
        await newHarness.emit("session_start", { reason: "reload" }, newCtx);
        return true;
      },
    };
    const newCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => sessionId },
    };

    await oldHarness.emit("session_start", { reason: "startup" }, oldCtx);
    await sleep(100);
    await oldHarness.emit("agent_start", {}, oldCtx);

    const reloadRes = await hub.sessionsHandler.reloadSessions({
      sessionId,
      continueSessionId: sessionId,
    });
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.results[0]?.queued, true);

    idle = true;
    await oldHarness.emit("agent_end", {}, oldCtx);
    assert.equal(oldHarness.sentUserMessages.length, 1);
    assert.equal(oldHarness.sentUserMessages[0].content, "/ws-reload");

    const wsReloadCmd = oldHarness.commands.get("ws-reload");
    assert.ok(wsReloadCmd, "/ws-reload should be registered");
    await wsReloadCmd!("", oldCtx);

    await sleep(50);
    const contMsgs = newHarness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(contMsgs.length, 1);
    assert.deepEqual(contMsgs[0].opts, { triggerTurn: true, deliverAs: "followUp" });
    assert.deepEqual(contMsgs[0].message.details, { source: "coms_peer_reload", triggerTurn: true });
    assert.equal(contMsgs[0].message.content, "Runtime reloaded — continue pending work on the new code.");

    // Subsequent manual /reload must not re-fire the consumed marker.
    await newHarness.emit("session_start", { reason: "reload" }, newCtx);
    await sleep(50);
    const contMsgsAfterManual = newHarness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(contMsgsAfterManual.length, 1);

    await newHarness.emit("session_shutdown", {}, newCtx);
  });
});
