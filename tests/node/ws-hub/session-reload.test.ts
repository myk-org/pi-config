/**
 * Single-behavior integration tests for `session.reload` + `POST /api/reload` (#1897).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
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
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { WS_HUB_PEER_RELOAD_EXIT_CODE } from "../../../extensions/shared/ws-hub-protocol.ts";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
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

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHttpOk(port: number, pathname: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpJson(port, "GET", pathname);
      if (res.status === 200) return;
    } catch {}
    await sleep(50);
  }
  throw new Error(`Timed out waiting for http://127.0.0.1:${port}${pathname}`);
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
  hello: { sessionId: string; project: string; cwd: string; cname?: string; supervised?: boolean },
): Promise<WsHubClient> {
  const client = createWsHubClient({
    url: `ws://127.0.0.1:${port}/ws/peer`,
    hello,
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

async function connectClient(port: number): Promise<WsHubClient> {
  const client = createWsHubClient({
    url: `ws://127.0.0.1:${port}/ws/client`,
    reconnect: false,
  });
  clients.push(client);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("client welcome timeout")), 4000);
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

function createFakePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: any) => any>();
  const tools = new Map<string, any>();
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
    getActiveTools() {
      return Array.from(tools.keys());
    },
    setActiveTools() {},
    sendMessage() {},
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
    sentUserMessages,
    async emit(event: string, evObj: any, ctx: any) {
      for (const fn of handlers.get(event) ?? []) {
        await fn(evObj, ctx);
      }
    },
  };
}

afterEach(async () => {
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

  it("POST /api/reload rejects missing target selector with 400", async () => {
    const hub = await startHub();
    const res = await httpJson(hub.port, "POST", "/api/reload", { body: {} });
    assert.equal(res.status, 400);
  });

  it("POST /api/reload targets a single peer by name", async () => {
    const hub = await startHub();
    const alpha = await connectPeerClient(hub.port, {
      sessionId: "sess-alpha",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "alpha",
      supervised: true,
    });
    const beta = await connectPeerClient(hub.port, {
      sessionId: "sess-beta",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "beta",
      supervised: true,
    });

    const received: string[] = [];
    alpha.handleRpc("session", "reload", async (params) => {
      received.push(`alpha:${Boolean(params?.force)}`);
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    });
    beta.handleRpc("session", "reload", async () => {
      received.push("beta");
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    });

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { name: "alpha", force: true },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].sessionId, "sess-alpha");
    assert.equal(res.body.results[0].cname, "alpha");
    assert.equal(res.body.results[0].reloaded, true);
    assert.deepEqual(received, ["alpha:true"]);
  });

  it("session.reload RPC with all:true excludes excludeSessionId", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-self",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "orchestrator",
    });
    const peer1 = await connectPeerClient(hub.port, {
      sessionId: "sess-p1",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "worker-1",
      supervised: true,
    });
    const peer2 = await connectPeerClient(hub.port, {
      sessionId: "sess-p2",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "worker-2",
      supervised: true,
    });

    let selfCalled = false;
    selfPeer.handleRpc("session", "reload", async () => {
      selfCalled = true;
      return { ok: true, reloaded: true, mode: "reload" };
    });
    peer1.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: true,
      mode: "supervisor-restart",
    }));
    peer2.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: false,
      mode: "supervisor-restart",
    }));

    const client = await connectClient(hub.port);
    const resp = await client.rpc<{ ok: boolean; results: any[] }>("session", "reload", {
      all: true,
      excludeSessionId: "sess-self",
    });

    assert.equal(resp.ok, true);
    assert.equal(selfCalled, false);
    assert.equal(resp.results.length, 2);
    const byId = new Map(resp.results.map((r) => [r.sessionId, r]));
    assert.equal(byId.get("sess-p1")?.queued, true);
    assert.equal(byId.get("sess-p2")?.queued, false);
    assert.equal(byId.get("sess-p2")?.reloaded, true);
  });

  it("interactive ws-hub session queues session.reload while busy", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-reload-busy-");
    const { pi, sentUserMessages, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(pi, { reloadDispatchDelayMs: 5 });
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => false,
      sessionManager: { getSessionId: () => "sess-interactive-busy" },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);
    await emit("agent_start", {}, ctx);

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { sessionId: "sess-interactive-busy" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].queued, true);
    assert.equal(res.body.results[0].mode, "reload");
    assert.equal(sentUserMessages.length, 0);

    await emit("session_shutdown", {}, ctx);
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

    registerWsHub(pi, { reloadDispatchDelayMs: 5 });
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

  it("/ws-reload command invokes ctx.reload() when idle", async () => {
    const { pi, commands } = createFakePi();

    withSavedEnv({
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
    });

    registerWsHub(pi, { reloadDispatchDelayMs: 5 });
    let reloadCalled = false;
    const ctx = {
      cwd: makeTmpDir("pi-ws-reload-cmd-"),
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      waitForIdle: async () => {},
      reload: async () => {
        reloadCalled = true;
        return true;
      },
      sessionManager: { getSessionId: () => "sess-cmd-1" },
    };

    const wsReloadHandler = commands.get("ws-reload");
    assert.ok(wsReloadHandler, "/ws-reload command should be registered");
    await wsReloadHandler!("", ctx);
    assert.equal(reloadCalled, true);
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

  it("buildPodmanRunArgs sets PI_PEER_CONTINUE=1 when continueSession is true", () => {
    const cwd = makeTmpDir("pi-podman-continue-");
    const podmanArgs = buildPodmanRunArgs({
      containerName: "pi-peer-test-1234",
      imageTag: "localhost/pi-peer:latest",
      uid: 1000,
      gid: 1000,
      selinuxEnforcing: false,
      cpus: 2,
      memory: "2g",
      pidsLimit: 256,
      piConfigDir: cwd,
      agentDir: cwd,
      entrypointPath: path.join(cwd, "entrypoint.sh"),
      gitconfigSeedPath: path.join(cwd, "gitconfig"),
      workspacePath: cwd,
      comsDir: cwd,
      cname: "pod-worker",
      project: "proj-r",
      continueSession: true,
    });
    assert.ok(podmanArgs.includes("PI_PEER_CONTINUE=1"));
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
  setInterval(() => {}, 1000);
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
    sup.kill("SIGTERM");
  });

  it("coms_peer_reload tool reloads connected peers excluding caller session", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-caller",
      project: "proj-c",
      cwd: "/tmp/proj-c",
      cname: "lead",
    });
    const targetPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-target",
      project: "proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    const reloads: string[] = [];
    selfPeer.handleRpc("session", "reload", async () => {
      reloads.push("lead");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    targetPeer.handleRpc("session", "reload", async () => {
      reloads.push("helper");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    withSavedEnv({
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const { pi, tools } = createFakePi();
    registerComs(pi, {
      wsHubUrl: `ws://127.0.0.1:${hub.port}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    publishWsHubClient(() => selfPeer, "sess-caller");

    const ctx = {
      cwd: "/tmp/proj-c",
      hasUI: true,
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "sess-caller" },
    };

    const reloadTool = tools.get("coms_peer_reload");
    assert.ok(reloadTool, "coms_peer_reload tool should be registered");
    const toolRes = await reloadTool.execute("t1", { all: true }, undefined, undefined, ctx);
    assert.equal(toolRes.details.ok, true);
    assert.deepEqual(reloads, ["helper"]);
  });

  it("/reload-peers command dispatches session.reload for named peer", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-caller",
      project: "proj-c",
      cwd: "/tmp/proj-c",
      cname: "lead",
    });
    const targetPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-target",
      project: "proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    const reloads: string[] = [];
    targetPeer.handleRpc("session", "reload", async () => {
      reloads.push("helper");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    withSavedEnv({
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const { pi, commands } = createFakePi();
    registerComs(pi, {
      wsHubUrl: `ws://127.0.0.1:${hub.port}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    publishWsHubClient(() => selfPeer, "sess-cmd-caller");

    const ctx = {
      cwd: "/tmp/proj-c",
      hasUI: true,
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "sess-cmd-caller" },
    };

    const cmd = commands.get("reload-peers");
    assert.ok(cmd, "/reload-peers command should be registered");
    await cmd!("helper", ctx);
    assert.deepEqual(reloads, ["helper"]);
  });

  it("PiDash browser session-reload routes through pi-ws-server POST /api/reload", async () => {
    const hub = await startHub();
    const peer = await connectPeerClient(hub.port, {
      sessionId: "sess-pidash-1",
      project: "proj-ui",
      cwd: "/tmp/proj-ui",
      cname: "ui-peer",
      supervised: true,
    });
    let reloadCount = 0;
    peer.handleRpc("session", "reload", async () => {
      reloadCount += 1;
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    });

    const pidashPort = await getFreePort();
    const homeDir = makeTmpDir("pi-pidash-reload-home-");
    const pidashProc = spawn(
      process.execPath,
      ["--import", "tsx", path.resolve("scripts/pidash-server.ts")],
      {
        env: isolatedChildEnv(homeDir, {
          PI_PIDASH_PORT: String(pidashPort),
          PI_PIDASH_BIND: "127.0.0.1",
          PI_WS_URL: `http://127.0.0.1:${hub.port}`,
        }),
        stdio: "ignore",
      },
    );
    childProcs.push(pidashProc);
    await waitForHttpOk(pidashPort, "/api/health");

    const browserWs = new WebSocket(`ws://127.0.0.1:${pidashPort}/ws/browser`);
    rawSockets.push(browserWs);
    await new Promise<void>((resolve, reject) => {
      browserWs.once("open", () => resolve());
      browserWs.once("error", reject);
    });

    const resultPromise = new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("session-reload-result timeout")), 4000);
      browserWs.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "session-reload-result") {
          clearTimeout(t);
          resolve(msg);
        }
      });
    });

    browserWs.send(
      JSON.stringify({
        type: "session-reload",
        sessionId: "sess-pidash-1",
        requestId: "req-1",
      }),
    );

    const msg = await resultPromise;
    assert.equal(msg.ok, true);
    assert.equal(msg.requestId, "req-1");
    assert.equal(msg.results.length, 1);
    assert.equal(reloadCount, 1);
  });
});
