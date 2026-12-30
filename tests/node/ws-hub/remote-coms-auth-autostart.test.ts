/**
 * Regression tests for #2073:
 * 1. Remote machine (`pirm_...`) and static hub (`pi_ws_hub_token`) authorization on
 *    peer-facing COMS HTTP routes (`/api/coms/peers` + `/api/coms/autostart/*`) while
 *    keeping client routes strictly blocked.
 * 2. Honest HTTP 401/403 bearer-rejection surfacing in `coms_peers` instead of lying
 *    that `pi-ws-server` is not running.
 * 3. `coms_auto_start` startup race wait, delayed `ws-hub` connect retry, `/pi-ws restart`
 *    retry, explicit `coms_stop` guard, and duplicate-start deduplication.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import WebSocket from "ws";

import { registerComs, type RegisteredComs } from "../../../extensions/coms/coms-wrapper.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import {
  mintRemoteMachineToken,
  resolveHubProbeUrlForRemote,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.js";
import {
  publishWsHubClient,
  publishedWsHubClient,
  resetSessionBridge,
} from "../../../extensions/shared/session-bridge.js";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { registerWsHub } from "../../../extensions/ws-hub/index.js";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.js";
import {
  mintHostPiWsPeerToken,
  resolveHostPiWsTarget,
  revokeHostPiWsPeerToken,
} from "../../../scripts/podman-peer-image.mjs";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

useSupportedPiVersion();

const cleanupFns: Array<() => Promise<void> | void> = [];
const savedEnv: Record<string, string | undefined> = {};

function setTestEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    try {
      await cleanupFns.pop()!();
    } catch {
      /* ignore */
    }
  }
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
    delete savedEnv[key];
  }
  clearSettingsCache();
  resetSessionBridge({ all: true });
  delete (globalThis as any).__piConfigSessionId;
});

function makeMachine(overrides: Partial<RemoteMachineRecord> = {}): {
  machine: RemoteMachineRecord;
  plaintextToken: string;
} {
  const { plaintextToken, tokenHash } = mintRemoteMachineToken();
  const now = new Date().toISOString();
  return {
    plaintextToken,
    machine: {
      alias: overrides.alias ?? "build-host",
      host: overrides.host ?? "127.0.0.1",
      port: overrides.port ?? 22,
      user: overrides.user ?? "peer",
      backend: overrides.backend ?? "podman",
      maxPeers: overrides.maxPeers ?? 4,
      enabled: overrides.enabled ?? true,
      tokenHash,
      createdAt: now,
      ...overrides,
    },
  };
}

function httpRequest(
  port: number,
  method: "GET" | "POST" | "DELETE",
  urlPath: string,
  opts?: { body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = opts?.body !== undefined ? JSON.stringify(opts.body) : null;
    const headers: Record<string, string> = { ...(opts?.headers ?? {}) };
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload, "utf8"));
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers,
        agent: false,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
        });
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : {} });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: { raw } });
          }
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function tryWsUpgrade(
  port: number,
  wsPath: "/ws/peer" | "/ws/client",
  token?: string,
): Promise<{ ok: true; ws: WebSocket } | { ok: false; status: number }> {
  return new Promise((resolve, reject) => {
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, { headers });
    let settled = false;
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, ws });
    });
    ws.once("unexpected-response", (_req, res) => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: res.statusCode ?? 0 });
    });
    ws.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
}

function createEventedFakePi(flags: Record<string, unknown> = {}) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<Function>>();
  const eventListeners = new Map<string, Set<Function>>();
  const customEntries: any[] = [];
  const flagStore = new Map<string, unknown>(Object.entries(flags));
  let activeTools: string[] = ["read", "bash"];

  const pi: any = {
    registerFlag(name: string, opts?: { default?: unknown }) {
      if (!flagStore.has(name) && opts && "default" in opts) flagStore.set(name, opts.default);
    },
    getFlag: (name: string) => flagStore.get(name),
    registerTool(tool: any) {
      tools.set(tool.name, tool);
      if (tool.defaultActive !== false && !activeTools.includes(tool.name)) activeTools.push(tool.name);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerShortcut() {},
    registerMessageRenderer() {},
    getAllTools: () => [...tools.values()],
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => {
      activeTools = [...next];
    },
    on(event: string, handler: Function) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry: (customType: string, data: any) => customEntries.push({ type: "custom", customType, data }),
    sendMessage() {},
    events: {
      emit(name: string, payload?: unknown) {
        const listeners = eventListeners.get(name);
        if (!listeners) return;
        for (const fn of [...listeners]) {
          try {
            fn(payload);
          } catch {
            /* ignore */
          }
        }
      },
      on(name: string, fn: Function) {
        let listeners = eventListeners.get(name);
        if (!listeners) {
          listeners = new Set<Function>();
          eventListeners.set(name, listeners);
        }
        listeners.add(fn);
        return () => {
          listeners?.delete(fn);
        };
      },
    },
  };

  const fire = async (event: string, evt: any, ctx: any) => {
    for (const fn of handlers.get(event) ?? []) {
      await fn(evt, ctx);
    }
  };

  return { pi, tools, commands, fire, customEntries };
}

function makeSessionCtx(cwd: string, sessionId: string, entries: any[] = []) {
  return {
    cwd,
    mode: "tui",
    hasUI: true,
    model: { id: "test-model" },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      setTheme: () => ({ success: true }),
      setTitle() {},
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => entries,
      getBranch: () => [],
    },
  };
}

function makeWorkspace(dirName: string, extraSettings: Record<string, unknown> = {}) {
  const root = makeTempDir("rem-coms-2073-");
  cleanupFns.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, dirName);
  const comsDir = path.join(root, "coms");
  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".pi", "pi-config-settings.json"),
    JSON.stringify({ coms_dir: comsDir, ...extraSettings }),
  );
  cleanupFns.push(withIsolatedComsEnv(comsDir));
  clearSettingsCache();
  return { root, workspace, comsDir };
}

async function startRemoteAuthServer(opts: {
  machines: RemoteMachineRecord[];
  hubToken?: string;
  bind?: string;
}): Promise<PiWsServerHandle> {
  const tmp = makeTempDir("pi-ws-2073-");
  cleanupFns.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const server = await startPiWsServer({
    port: 0,
    bind: opts.bind ?? "127.0.0.1",
    lockfilePath: null,
    comsQueuePath: null,
    tokenStorePath: path.join(tmp, "tokens.json"),
    isLocalClient: () => false,
    ...(opts.hubToken ? { hubToken: opts.hubToken } : {}),
    machinesOptions: {
      isEnabled: () => true,
      loadMachines: () => opts.machines,
    },
  });
  cleanupFns.push(() => server.stop());
  return server;
}

async function openPeerSession(
  port: number,
  token: string,
  sessionId: string,
  opts?: { project?: string; cwd?: string; supervised?: boolean },
): Promise<{ client: WsHubClient; sessionId: string; sessionSecret: string }> {
  const client = createWsHubClient({
    url: `ws://127.0.0.1:${port}/ws/peer`,
    token,
    hello: {
      sessionId,
      project: opts?.project ?? "demo",
      cwd: opts?.cwd ?? "/remote/demo",
      supervised: opts?.supervised === true,
      pid: process.pid,
      capabilities: ["session", "coms"],
    },
    reconnect: false,
  });
  cleanupFns.push(() => client.close());
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
    client.onWelcome(() => {
      clearTimeout(t);
      resolve();
    });
    client.connect();
  });
  const secret = client.getSessionSecret?.();
  assert.equal(typeof secret, "string");
  return { client, sessionId, sessionSecret: secret! };
}

describe("pi-ws-server remote COMS HTTP route authorization (#2073)", { concurrency: false }, () => {
  it("authorizes pirm_ remote-machine bearer token on GET /api/coms/peers", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });

    const res = await httpRequest(server.port, "GET", "/api/coms/peers", {
      headers: { Authorization: `Bearer ${rec.plaintextToken}` },
    });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.peers));
  });

  it("authorizes pirm_ remote-machine bearer token on /api/coms/autostart lease lifecycle", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const peer = await openPeerSession(server.port, rec.plaintextToken, "remote-main-2073-pirm");
    const headers = { Authorization: `Bearer ${rec.plaintextToken}` };
    const identity = { sessionId: peer.sessionId, sessionSecret: peer.sessionSecret };

    const acq = await httpRequest(server.port, "POST", "/api/coms/autostart/acquire", {
      headers,
      body: { project: "remote-proj", ownerPid: process.pid, ttlMs: 10_000, ...identity },
    });
    assert.equal(acq.status, 200);
    assert.equal(acq.body.ok, true);
    assert.equal(acq.body.acquired, true);
    assert.equal(typeof acq.body.token, "string");

    const ren = await httpRequest(server.port, "POST", "/api/coms/autostart/renew", {
      headers,
      body: { project: "remote-proj", token: acq.body.token, ttlMs: 10_000, ...identity },
    });
    assert.equal(ren.status, 200);
    assert.equal(ren.body.renewed, true);

    const rel = await httpRequest(server.port, "POST", "/api/coms/autostart/release", {
      headers,
      body: { project: "remote-proj", token: acq.body.token, ...identity },
    });
    assert.equal(rel.status, 200);
    assert.equal(rel.body.released, true);
  });

  it("rejects remote-machine bearer token on /api/coms/autostart without session-bound proof", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });

    const res = await httpRequest(server.port, "POST", "/api/coms/autostart/acquire", {
      headers: { Authorization: `Bearer ${rec.plaintextToken}` },
      body: { project: "remote-proj", ownerPid: process.pid, ttlMs: 10_000 },
    });
    assert.equal(res.status, 403);
    assert.match(String(res.body.error), /session-bound identity/i);
  });

  it("rejects supervised remote session proof on /api/coms/autostart", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const peer = await openPeerSession(server.port, rec.plaintextToken, "remote-sup-http-2073", {
      supervised: true,
    });

    const res = await httpRequest(server.port, "POST", "/api/coms/autostart/acquire", {
      headers: { Authorization: `Bearer ${rec.plaintextToken}` },
      body: {
        project: "remote-proj",
        ownerPid: process.pid,
        ttlMs: 10_000,
        sessionId: peer.sessionId,
        sessionSecret: peer.sessionSecret,
      },
    });
    assert.equal(res.status, 403);
    assert.match(String(res.body.error), /supervised peers/i);
  });

  it("authorizes static pi_ws_hub_token on GET /api/coms/peers", async () => {
    const hubToken = "pihub_static_coms_peers_2073"; // pragma: allowlist secret
    const server = await startRemoteAuthServer({ machines: [], hubToken });

    const res = await httpRequest(server.port, "GET", "/api/coms/peers", {
      headers: { Authorization: `Bearer ${hubToken}` },
    });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.peers));
  });

  it("authorizes static pi_ws_hub_token on /api/coms/autostart lease lifecycle", async () => {
    const hubToken = "pihub_static_coms_autostart_2073"; // pragma: allowlist secret
    const server = await startRemoteAuthServer({ machines: [], hubToken });
    const peer = await openPeerSession(server.port, hubToken, "remote-main-2073-static");
    const headers = { Authorization: `Bearer ${hubToken}` };
    const identity = { sessionId: peer.sessionId, sessionSecret: peer.sessionSecret };

    const acq = await httpRequest(server.port, "POST", "/api/coms/autostart/acquire", {
      headers,
      body: { project: "static-proj", ownerPid: process.pid, ttlMs: 10_000, ...identity },
    });
    assert.equal(acq.status, 200);
    assert.equal(acq.body.acquired, true);

    const rel = await httpRequest(server.port, "POST", "/api/coms/autostart/release", {
      headers,
      body: { project: "static-proj", token: acq.body.token, ...identity },
    });
    assert.equal(rel.status, 200);
    assert.equal(rel.body.released, true);
  });

  it("authorizes non-loopback Host header on /api/coms/autostart/acquire with bearer token", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine], bind: "0.0.0.0" });
    const peer = await openPeerSession(server.port, rec.plaintextToken, "remote-main-2073-host");

    const acq = await httpRequest(server.port, "POST", "/api/coms/autostart/acquire", {
      headers: {
        Host: `hub.tailnet.ts.net:${server.port}`,
        Authorization: `Bearer ${rec.plaintextToken}`,
      },
      body: {
        project: "dns-proj",
        ownerPid: process.pid,
        ttlMs: 10_000,
        sessionId: peer.sessionId,
        sessionSecret: peer.sessionSecret,
      },
    });
    assert.equal(acq.status, 200);
    assert.equal(acq.body.acquired, true);
  });

  it("rejects an old session secret after the socket rebinds to a new session id", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/peer`, {
      headers: { Authorization: `Bearer ${rec.plaintextToken}` },
    });
    cleanupFns.push(() => ws.close());
    const messages: any[] = [];
    const wakeups: Array<() => void> = [];
    ws.on("message", (raw) => {
      try {
        messages.push(JSON.parse(String(raw)));
      } catch {
        /* ignore */
      }
      for (const wake of wakeups.splice(0)) wake();
    });
    const nextWelcome = (): Promise<any> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
        const check = () => {
          const idx = messages.findIndex((m) => m?.type === "welcome");
          if (idx < 0) {
            wakeups.push(check);
            return;
          }
          const [welcome] = messages.splice(idx, 1);
          clearTimeout(timer);
          resolve(welcome);
        };
        check();
      });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const sendHello = (sessionId: string) => {
      ws.send(
        JSON.stringify({
          type: "hello",
          protocolVersion: 1,
          sessionId,
          project: "rebind-proj",
          cwd: "/remote/rebind",
          supervised: false,
          pid: process.pid,
          capabilities: ["session", "coms"],
        }),
      );
    };

    sendHello("old-session-2073");
    const oldWelcome = await nextWelcome();
    assert.equal(typeof oldWelcome.sessionSecret, "string");

    sendHello("new-session-2073");
    const newWelcome = await nextWelcome();
    assert.equal(typeof newWelcome.sessionSecret, "string");
    assert.notEqual(newWelcome.sessionSecret, oldWelcome.sessionSecret);

    const rejected = await httpRequest(server.port, "POST", "/api/coms/autostart/acquire", {
      headers: { Authorization: `Bearer ${rec.plaintextToken}` },
      body: {
        project: "rebind-proj",
        ownerPid: process.pid,
        ttlMs: 10_000,
        sessionId: "old-session-2073",
        sessionSecret: oldWelcome.sessionSecret,
      },
    });
    assert.equal(rejected.status, 403);

    const accepted = await httpRequest(server.port, "POST", "/api/coms/autostart/acquire", {
      headers: { Authorization: `Bearer ${rec.plaintextToken}` },
      body: {
        project: "rebind-proj",
        ownerPid: process.pid,
        ttlMs: 10_000,
        sessionId: "new-session-2073",
        sessionSecret: newWelcome.sessionSecret,
      },
    });
    assert.equal(accepted.status, 200);
  });

  it("authorizes direct non-supervised remote /ws/peer session for coms.autostart.acquire RPC", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId: "remote-main-2073",
        project: "demo",
        cwd: "/remote/demo",
        supervised: false,
        pid: process.pid,
        capabilities: ["session", "coms"],
      },
      reconnect: false,
    });
    cleanupFns.push(() => client.close());
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
      client.onWelcome(() => {
        clearTimeout(t);
        resolve();
      });
      client.connect();
    });

    const acq = await client.rpc<{ ok: boolean; acquired: boolean; token?: string }>("coms", "autostart.acquire", {
      project: "demo",
      ownerPid: process.pid,
      ttlMs: 10_000,
    });
    assert.equal(acq.ok, true);
    assert.equal(acq.acquired, true);
    assert.equal(typeof acq.token, "string");

    const rel = await client.rpc<{ ok: boolean; released: boolean }>("coms", "autostart.release", {
      project: "demo",
      token: acq.token,
    });
    assert.equal(rel.released, true);
  });

  it("rejects supervised remote /ws/peer session on coms.autostart.acquire RPC", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId: "remote-sup-2073",
        project: "demo",
        cwd: "/remote/demo",
        supervised: true,
        pid: process.pid,
        capabilities: ["session", "coms"],
      },
      reconnect: false,
    });
    cleanupFns.push(() => client.close());
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
      client.onWelcome(() => {
        clearTimeout(t);
        resolve();
      });
      client.connect();
    });

    await assert.rejects(
      client.rpc("coms", "autostart.acquire", { project: "demo", ownerPid: process.pid, ttlMs: 10_000 }),
      /restricted to local interactive sessions/i,
    );
  });

  it("blocks pirm_ remote-machine token on /ws/client", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });

    const res = await tryWsUpgrade(server.port, "/ws/client", rec.plaintextToken);
    assert.deepEqual(res, { ok: false, status: 401 });
  });

  it("blocks static pi_ws_hub_token on /ws/client", async () => {
    const hubToken = "pihub_static_block_wsclient_2073"; // pragma: allowlist secret
    const server = await startRemoteAuthServer({ machines: [], hubToken });

    const res = await tryWsUpgrade(server.port, "/ws/client", hubToken);
    assert.deepEqual(res, { ok: false, status: 401 });
  });

});

describe("a connected machine works like the machine of the hub (#2378)", { concurrency: false }, () => {
  const HUB_TOKEN = "pihub_static_2378"; // pragma: allowlist secret
  /** No process of this machine has it. */
  const FOREIGN_PID = 2 ** 30;

  async function startHubWithBothTokens(host = "127.0.0.1") {
    const rec = makeMachine({ alias: "build-host", host, enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine], hubToken: HUB_TOKEN });
    const call = (method: "GET" | "POST" | "DELETE", route: string, token: string, body?: Record<string, unknown>) =>
      httpRequest(server.port, method, route, { headers: { Authorization: `Bearer ${token}` }, ...(body ? { body } : {}) });
    return { server, call, machineToken: rec.plaintextToken };
  }

  it("creates, lists and revokes the tokens of its peers, and nothing more", async () => {
    const { server, call, machineToken } = await startHubWithBothTokens();
    for (const token of [HUB_TOKEN, machineToken]) {
      const minted = await call("POST", "/api/tokens", token, { role: "peer", machine: "box-1" });
      assert.equal(minted.status, 201);
      assert.equal((await call("GET", "/api/tokens", token)).status, 200);
      assert.equal((await call("POST", "/api/tokens", token, { role: "client" })).status, 403);
      const client = server.tokenStore.mint({ role: "client", label: "ui" });
      assert.equal((await call("DELETE", `/api/tokens/${client.tokenId}`, token)).status, 403);
      assert.equal((await call("DELETE", `/api/tokens/${minted.body.tokenId}`, token)).status, 200);
    }
    assert.equal((await httpRequest(server.port, "GET", "/api/tokens")).status, 403);
  });

  it("notes which machine started a peer, whatever the peer says", async () => {
    const origin = async ({ server, call }: Awaited<ReturnType<typeof startHubWithBothTokens>>, name: string, token: string) => {
      const minted = await call("POST", "/api/tokens", token, { role: "peer", machine: `box-${name}`, hostname: "desk.example.com", originMachine: "liar" });
      const peer = await openPeerSession(server.port, minted.body.token, name, { supervised: true });
      await peer.client.rpc("coms", "register", { name, project: "demo", originMachine: "liar" });
      for (const route of ["/api/sessions", "/api/peers", "/api/agents"]) {
        assert.equal((await call("GET", route, minted.body.token)).status, 403, route);
      }
      const row = async (as: string) => (await call("GET", "/api/coms/peers", as)).body.peers.find((p: { name: string }) => p.name === name);
      const full = await row(token);
      const redacted = await row(minted.body.token);
      assert.equal(path.isAbsolute(full.cwd), true);
      assert.notEqual(redacted.cwd, full.cwd, "a peer does not see full paths");
      return full;
    };
    const known = await startHubWithBothTokens();
    const own = await origin(known, "by-machine", known.machineToken);
    assert.equal(own.originMachine, "build-host");
    assert.equal(own.supervised, true);
    assert.equal((await origin(known, "by-hub-token", HUB_TOKEN)).originMachine, "build-host");
    const unknown = await startHubWithBothTokens("192.0.2.10");
    assert.equal((await origin(unknown, "by-hostname", HUB_TOKEN)).originMachine, "desk.example.com");
  });

  it("reloads a new peer in its own session, not in the one of an earlier peer with its name", async () => {
    const { server, call } = await startHubWithBothTokens();
    const record = { cname: "again", project: "demo", sandbox: "podman", pid: FOREIGN_PID, cwd: "/w", piSessionId: "old-session" };
    await call("POST", "/api/coms/supervision", HUB_TOKEN, { record });
    const { body: minted } = await call("POST", "/api/tokens", HUB_TOKEN, { role: "peer", machine: "box-1" });
    const peer = await openPeerSession(server.port, minted.token, "again-1", { supervised: true });
    await peer.client.rpc("coms", "register", { name: "again", project: "demo", pi_session_id: "new-session" });
    const { records } = (await call("GET", "/api/coms/supervision", HUB_TOKEN)).body;
    assert.equal(records[0].piSessionId, "new-session");
  });

  it("gives the token of a peer none of these rights, also when its name copies one of a machine", async () => {
    const { server, call } = await startHubWithBothTokens();
    for (const remote of [undefined, true]) {
      const peer = server.tokenStore.mint({ role: "peer", machine: "build-host", label: "machine:build-host", remote });
      for (const [method, route] of [["GET", "/api/tokens"], ["POST", "/api/tokens"], ["POST", "/api/reload"], ["POST", "/api/coms/shutdown"], ["POST", "/api/coms/slots/reserve"], ["POST", "/api/coms/supervision"]] as const) {
        const res = await call(method, route, peer.token, method === "POST" ? { role: "peer", name: "x" } : undefined);
        assert.ok(res.status === 401 || res.status === 403, `${method} ${route} (remote: ${remote}): ${res.status}`);
      }
    }
  });

  it("keeps a reservation although its process does not run on the machine of the hub", async () => {
    const { call } = await startHubWithBothTokens();
    const reserve = (name: string) => call("POST", "/api/coms/slots/reserve", HUB_TOKEN, { name, project: "demo", ownerPid: FOREIGN_PID });
    const first = await reserve("one");
    assert.equal(first.body.allowed, true);
    assert.equal((await reserve("two")).body.activeCount, first.body.activeCount + 1);
  });

  it("lets its sessions reserve slots and reload, but not its supervised peers", async () => {
    const { server, machineToken } = await startHubWithBothTokens();
    for (const [name, token] of [["static", HUB_TOKEN], ["machine", machineToken]] as const) {
      const main = await openPeerSession(server.port, token, `main-${name}`);
      main.client.handleRpc("session", "reload", async () => ({ ok: true, reloaded: true, mode: "reload" }));
      const slot = await main.client.rpc<{ allowed: boolean }>("coms", "slot.reserve", { name: `peer-${name}`, project: "demo", ownerPid: FOREIGN_PID });
      assert.equal(slot.allowed, true);
      const res = await main.client.rpc<{ results: Array<{ reloaded: boolean }> }>("session", "reload", { sessionId: `main-${name}` });
      assert.equal(res.results[0].reloaded, true);

      const worker = await openPeerSession(server.port, token, `worker-${name}`, { supervised: true });
      await assert.rejects(worker.client.rpc("coms", "slot.reserve", { name: "x", project: "demo" }), /restricted to local interactive sessions/);
      await assert.rejects(worker.client.rpc("session", "reload", { sessionId: `main-${name}` }), /not authorized to reload/);
      await assert.rejects(worker.client.rpc("machines", "probe", { alias: "build-host" }), /not authorized|Only trusted/);
    }
  });

  it("starts local peers through the remote hub with the token of the settings, and never through a local hub", async () => {
    const { server, call } = await startHubWithBothTokens();
    const home = makeTempDir("pi-remote-hub-home-");
    cleanupFns.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const globalSettingsPath = path.join(home, "settings.json");
    const lockfilePath = path.join(home, "pi-ws-server.lock");
    fs.writeFileSync(lockfilePath, JSON.stringify({ pid: process.pid, port: server.port, bind: "127.0.0.1" }));
    const resolveTarget = (settings: Record<string, unknown>) => {
      fs.writeFileSync(globalSettingsPath, JSON.stringify(settings));
      return resolveHostPiWsTarget({ env: {}, homeDir: home, lockfilePath, globalSettingsPath });
    };

    const target = await resolveTarget({ pi_ws_remote_url: `ws://127.0.0.1:${server.port}`, pi_ws_remote_token: HUB_TOKEN });
    assert.equal(target?.remote, true);
    const minted = await mintHostPiWsPeerToken(target, { machine: "box-1" });
    assert.ok(minted?.token);
    assert.equal(await revokeHostPiWsPeerToken(target, minted.tokenId), true);
    assert.deepEqual((await call("GET", "/api/tokens", HUB_TOKEN)).body.tokens, []);

    assert.equal((await resolveTarget({}))?.remote, undefined, "without a remote hub the local one is used");
    await server.stop();
    assert.equal(await resolveTarget({ pi_ws_remote_url: `ws://127.0.0.1:${server.port}` }), null);
  });

  it("tells pool machines the address of the remote hub", () => {
    const resolve = (remoteUrl: string) => resolveHubProbeUrlForRemote({ bind: "127.0.0.1", port: 1, remoteUrl });
    const hub = resolve("wss://hub.example.com");
    assert.equal(hub.ok && hub.wsPeerUrl, "wss://hub.example.com:443/ws/peer");
    const plain = resolve("ws://[2001:db8::1]:19192/ws/peer");
    assert.equal(plain.ok && plain.probeUrl, "http://[2001:db8::1]:19192/api/health");
    assert.equal(resolve("ws://127.0.0.1:19192").ok, false, "a tunnel on this machine is of no use to others");
  });
});

describe("coms_peers HTTP 401/403 error surfacing (#2073)", { concurrency: false }, () => {
  it("surfaces HTTP 401 bearer rejection honestly in coms_peers", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("auth-401-repo", { coms_auto_start: false });
    const fake = createEventedFakePi();
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId: "sess-401",
      wsHubUrl: `ws://127.0.0.1:${server.port}/ws/peer`,
      wsHubToken: "pirm_invalid_token_2073", // pragma: allowlist secret
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));
    await fake.fire("session_start", { reason: "startup" }, makeSessionCtx(workspace, "sess-401", fake.customEntries));

    await assert.rejects(
      fake.tools.get("coms_peers").execute("call-401", { project: "*" }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /HTTP 401/);
        assert.match(err.message, /Invalid or unauthorized bearer token/i);
        assert.match(err.message, /pi_ws_remote_token/);
        assert.equal(err.message.includes("is not running"), false);
        return true;
      },
    );
  });

  it("surfaces HTTP 403 disabled-machine rejection honestly in coms_peers", async () => {
    const disabled = makeMachine({ alias: "paused-box", host: "127.0.0.1", enabled: false });
    const server = await startRemoteAuthServer({ machines: [disabled.machine] });
    const { workspace, comsDir } = makeWorkspace("auth-403-repo", { coms_auto_start: false });
    const fake = createEventedFakePi();
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId: "sess-403",
      wsHubUrl: `ws://127.0.0.1:${server.port}/ws/peer`,
      wsHubToken: disabled.plaintextToken,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));
    await fake.fire("session_start", { reason: "startup" }, makeSessionCtx(workspace, "sess-403", fake.customEntries));

    await assert.rejects(
      fake.tools.get("coms_peers").execute("call-403", { project: "*" }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /HTTP 403/);
        assert.match(err.message, /paused-box.*disabled/i);
        assert.equal(err.message.includes("is not running"), false);
        return true;
      },
    );
  });

  it("prefers connected published wsHubClient RPC over HTTP fallback in coms_peers", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("rpc-pref-repo", { coms_auto_start: false });
    const sessionId = "sess-rpc-pref";

    // Point HTTP env to a dead port so any HTTP fallback would fail; only the published WS RPC can succeed.
    setTestEnv("PI_WS_URL", "ws://127.0.0.1:1/ws/peer");
    setTestEnv("PI_WS_TOKEN", "pirm_wrong_http_token"); // pragma: allowlist secret

    const wsClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId,
        project: "rpc-pref-repo",
        cwd: workspace,
        supervised: false,
        pid: process.pid,
        capabilities: ["session", "coms"],
      },
      reconnect: false,
    });
    cleanupFns.push(() => wsClient.close());
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
      wsClient.onWelcome(() => {
        clearTimeout(t);
        resolve();
      });
      wsClient.connect();
    });
    const unpub = publishWsHubClient(() => wsClient, sessionId);
    cleanupFns.push(unpub);

    const fake = createEventedFakePi();
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));
    await fake.fire("session_start", { reason: "startup" }, makeSessionCtx(workspace, sessionId, fake.customEntries));

    const res = await fake.tools.get("coms_peers").execute("call-rpc", { project: "*" });
    assert.match(String(res.content?.[0]?.text ?? ""), /No peers/i);
  });
});

describe("coms_auto_start delayed ws-hub readiness & reconnect retry (#2073)", { concurrency: false }, () => {
  it("waits briefly for published ws-hub client readiness during startup auto-start", async () => {
    setTestEnv("PI_SUBAGENT_CHILD", undefined);
    setTestEnv("PI_COMS_SUPERVISED_PEER", undefined);
    setTestEnv("PI_COMS_AUTO_START", undefined);

    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("wait-ready-repo");
    const sessionId = "sess-wait-ready";

    let publishedClient: WsHubClient | null = null;
    const unpub = publishWsHubClient(
      () => publishedClient,
      sessionId,
      undefined,
      async () => {
        await new Promise((r) => setTimeout(r, 80));
        const client = createWsHubClient({
          url: `ws://127.0.0.1:${server.port}/ws/peer`,
          token: rec.plaintextToken,
          hello: {
            sessionId,
            project: "wait-ready-repo",
            cwd: workspace,
            supervised: false,
            pid: process.pid,
            capabilities: ["session", "coms"],
          },
          reconnect: false,
        });
        cleanupFns.push(() => client.close());
        publishedClient = client;
        client.connect();
        return client;
      },
    );
    cleanupFns.push(unpub);

    const fake = createEventedFakePi();
    const reg: RegisteredComs = registerComs(fake.pi, {
      comsDir,
      sessionId,
      autoStartWsWaitMs: 1_500,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    const ctx = makeSessionCtx(workspace, sessionId, fake.customEntries);
    await fake.fire("session_start", { reason: "startup" }, ctx);

    assert.equal(reg.runtime.isActive(), true);
    assert.equal(reg.runtime.getSelf()?.name, "wait-ready-repo");
  });

  it("retries coms_auto_start automatically when ws-hub connects after startup race", async () => {
    setTestEnv("PI_SUBAGENT_CHILD", undefined);
    setTestEnv("PI_COMS_SUPERVISED_PEER", undefined);
    setTestEnv("PI_COMS_AUTO_START", undefined);

    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("late-connect-repo");
    const sessionId = "sess-late-connect";

    const fake = createEventedFakePi();
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId,
      autoStartWsWaitMs: 50,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    const ctx = makeSessionCtx(workspace, sessionId, fake.customEntries);
    // Start before ws-hub has published or connected anything.
    await fake.fire("session_start", { reason: "startup" }, ctx);
    assert.equal(reg.runtime.isActive(), false);

    // Later ws-hub publishes and connects its client.
    const lateClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId,
        project: "late-connect-repo",
        cwd: workspace,
        supervised: false,
        pid: process.pid,
        capabilities: ["session", "coms"],
      },
      reconnect: false,
    });
    cleanupFns.push(() => lateClient.close());
    const unpub = publishWsHubClient(() => lateClient, sessionId);
    cleanupFns.push(unpub);
    lateClient.connect();

    await waitFor(() => reg.runtime.isActive(), "deferred coms_auto_start activation");
    assert.equal(reg.runtime.getSelf()?.name, "late-connect-repo");
  });

  it("retries coms_auto_start automatically after /pi-ws restart reconnects", async () => {
    setTestEnv("PI_SUBAGENT_CHILD", undefined);
    setTestEnv("PI_COMS_SUPERVISED_PEER", undefined);
    setTestEnv("PI_COMS_AUTO_START", undefined);

    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("restart-retry-repo");
    // pi_ws_remote_url and pi_ws_remote_token are global-only keys (env-backed via PI_WS_REMOTE_*).
    setTestEnv("PI_WS_REMOTE_URL", `ws://127.0.0.1:${server.port}/ws/peer`);
    setTestEnv("PI_WS_REMOTE_TOKEN", "pirm_bad_initial_token"); // pragma: allowlist secret
    clearSettingsCache();
    const sessionId = "sess-restart-retry";
    const fake = createEventedFakePi();

    // Register coms BEFORE ws-hub to mirror real extension load order race.
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId,
      autoStartWsWaitMs: 100,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));
    registerWsHub(fake.pi, {
      startupWaitSeconds: 2,
      probeHealthFn: async () => null,
      spawnDaemonFn: () => {
        throw new Error("unexpected local daemon spawn in remote-hub mode");
      },
      stopProcessFn: () => false,
    });

    const ctx = makeSessionCtx(workspace, sessionId, fake.customEntries);
    cleanupFns.push(() => fake.fire("session_shutdown", { reason: "test" }, ctx));

    await fake.fire("session_start", { reason: "startup" }, ctx);
    assert.equal(reg.runtime.isActive(), false);

    // Fix remote token and run /pi-ws restart.
    setTestEnv("PI_WS_REMOTE_TOKEN", rec.plaintextToken);
    clearSettingsCache();

    const piWsCmd = fake.commands.get("pi-ws");
    assert.ok(piWsCmd, "/pi-ws command registered");
    await piWsCmd.handler("restart", ctx);

    await waitFor(
      () => Boolean(publishedWsHubClient(sessionId)?.isConnected()) && reg.runtime.isActive(),
      "coms_auto_start after /pi-ws restart",
    );
    assert.equal(reg.runtime.getSelf()?.name, "restart-retry-repo");
  });

  it("does not re-start coms on ws-hub reconnect after explicit coms_stop", async () => {
    setTestEnv("PI_SUBAGENT_CHILD", undefined);
    setTestEnv("PI_COMS_SUPERVISED_PEER", undefined);
    setTestEnv("PI_COMS_AUTO_START", undefined);

    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("explicit-stop-repo");
    const sessionId = "sess-explicit-stop";

    const fake = createEventedFakePi();
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId,
      autoStartWsWaitMs: 50,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    const ctx = makeSessionCtx(workspace, sessionId, fake.customEntries);
    await fake.fire("session_start", { reason: "startup" }, ctx);
    assert.equal(reg.runtime.isActive(), false);

    // User explicitly stops coms before ws-hub finishes connecting.
    await fake.tools.get("coms_stop").execute("stop-1", {}, undefined, undefined, ctx);

    const lateClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId,
        project: "explicit-stop-repo",
        cwd: workspace,
        supervised: false,
        pid: process.pid,
        capabilities: ["session", "coms"],
      },
      reconnect: false,
    });
    cleanupFns.push(() => lateClient.close());
    const unpub = publishWsHubClient(() => lateClient, sessionId);
    cleanupFns.push(unpub);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
      lateClient.onWelcome(() => {
        clearTimeout(t);
        resolve();
      });
      lateClient.connect();
    });
    fake.pi.events.emit("ws-hub:connected", { sessionKey: sessionId, sessionId, client: lateClient });
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(reg.runtime.isActive(), false);
  });

  it("deduplicates concurrent ws-hub readiness events during deferred coms_auto_start", async () => {
    setTestEnv("PI_SUBAGENT_CHILD", undefined);
    setTestEnv("PI_COMS_SUPERVISED_PEER", undefined);
    setTestEnv("PI_COMS_AUTO_START", undefined);

    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("dedup-retry-repo");
    const sessionId = "sess-dedup-retry";

    const fake = createEventedFakePi();
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId,
      autoStartWsWaitMs: 50,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    const ctx = makeSessionCtx(workspace, sessionId, fake.customEntries);
    await fake.fire("session_start", { reason: "startup" }, ctx);
    assert.equal(reg.runtime.isActive(), false);

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId,
        project: "dedup-retry-repo",
        cwd: workspace,
        supervised: false,
        pid: process.pid,
        capabilities: ["session", "coms"],
      },
      reconnect: false,
    });
    cleanupFns.push(() => client.close());
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
      client.onWelcome(() => {
        clearTimeout(t);
        resolve();
      });
      client.connect();
    });

    const unpub = publishWsHubClient(() => client, sessionId);
    cleanupFns.push(unpub);
    // Fire all readiness events back-to-back in the same tick.
    fake.pi.events.emit("ws-hub:client-changed", { sessionKey: sessionId, sessionId, client });
    fake.pi.events.emit("ws-hub:client-ready", { sessionKey: sessionId, sessionId, client });
    fake.pi.events.emit("ws-hub:connected", { sessionKey: sessionId, sessionId, client });

    await waitFor(() => reg.runtime.isActive(), "deduplicated deferred auto-start");
    assert.equal(reg.runtime.getSelf()?.name, "dedup-retry-repo");
    const peersRes = await httpRequest(server.port, "GET", "/api/coms/peers", {
      headers: { Authorization: `Bearer ${rec.plaintextToken}` },
    });
    const matching = (peersRes.body.peers ?? []).filter((p: any) => p.name === "dedup-retry-repo");
    assert.equal(matching.length, 1);
  });

  it("stops an in-flight auto-start activation when coms_stop is called", async () => {
    setTestEnv("PI_SUBAGENT_CHILD", undefined);
    setTestEnv("PI_COMS_SUPERVISED_PEER", undefined);
    setTestEnv("PI_COMS_AUTO_START", undefined);

    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("stop-during-start-repo");
    const sessionId = "sess-stop-during-start";

    const hubClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId,
        project: "stop-during-start-repo",
        cwd: workspace,
        supervised: false,
        pid: process.pid,
        capabilities: ["session", "coms"],
      },
      reconnect: false,
    });
    cleanupFns.push(() => hubClient.close());
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
      hubClient.onWelcome(() => {
        clearTimeout(t);
        resolve();
      });
      hubClient.connect();
    });
    const unpub = publishWsHubClient(() => hubClient, sessionId);
    cleanupFns.push(unpub);

    const fake = createEventedFakePi();
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId,
      autoStartWsWaitMs: 50,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    let releaseStart!: () => void;
    const startGate = new Promise<void>((r) => {
      releaseStart = r;
    });
    let notifyStartCalled!: () => void;
    const startCalled = new Promise<void>((r) => {
      notifyStartCalled = r;
    });
    const runtimeAny = reg.runtime as any;
    const originalStart = runtimeAny.start.bind(reg.runtime);
    runtimeAny.start = async (...args: any[]) => {
      notifyStartCalled();
      await startGate;
      return originalStart(...args);
    };

    const ctx = makeSessionCtx(workspace, sessionId, fake.customEntries);
    const sessionStartPromise = fake.fire("session_start", { reason: "startup" }, ctx);
    await startCalled;

    const stopPromise = fake.tools.get("coms_stop").execute("stop-inflight", {}, undefined, undefined, ctx);
    releaseStart();
    await Promise.all([sessionStartPromise, stopPromise]);

    assert.equal(reg.runtime.isActive(), false);
    const lastState = [...fake.customEntries].reverse().find((e) => e.customType === "coms-state");
    assert.equal(lastState?.data?.extra?.stoppedByUser, true);
  });

  it("starts a fresh auto-start attempt for a newer session epoch", async () => {
    setTestEnv("PI_SUBAGENT_CHILD", undefined);
    setTestEnv("PI_COMS_SUPERVISED_PEER", undefined);
    setTestEnv("PI_COMS_AUTO_START", undefined);

    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startRemoteAuthServer({ machines: [rec.machine] });
    const { workspace, comsDir } = makeWorkspace("new-epoch-repo");
    const sessionId = "sess-new-epoch";

    const hubClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId,
        project: "new-epoch-repo",
        cwd: workspace,
        supervised: false,
        pid: process.pid,
        capabilities: ["session", "coms"],
      },
      reconnect: false,
    });
    cleanupFns.push(() => hubClient.close());
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("welcome timeout")), 3_000);
      hubClient.onWelcome(() => {
        clearTimeout(t);
        resolve();
      });
      hubClient.connect();
    });
    const unpub = publishWsHubClient(() => hubClient, sessionId);
    cleanupFns.push(unpub);

    const fake = createEventedFakePi();
    const reg = registerComs(fake.pi, {
      comsDir,
      sessionId,
      autoStartWsWaitMs: 50,
      registerSignalHandlers: false,
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    let releaseFirstStart!: () => void;
    const firstStartGate = new Promise<void>((r) => {
      releaseFirstStart = r;
    });
    let notifyFirstStart!: () => void;
    const firstStartCalled = new Promise<void>((r) => {
      notifyFirstStart = r;
    });
    const runtimeAny = reg.runtime as any;
    const originalStart = runtimeAny.start.bind(reg.runtime);
    let startCalls = 0;
    runtimeAny.start = async (...args: any[]) => {
      startCalls++;
      if (startCalls === 1) {
        notifyFirstStart();
        await firstStartGate;
      }
      return originalStart(...args);
    };

    const ctx = makeSessionCtx(workspace, sessionId, fake.customEntries);
    const firstStart = fake.fire("session_start", { reason: "startup" }, ctx);
    await firstStartCalled;

    const secondStart = fake.fire("session_start", { reason: "new" }, ctx);
    releaseFirstStart();
    await Promise.all([firstStart, secondStart]);

    await waitFor(() => reg.runtime.isActive(), "new-epoch auto-start");
    assert.equal(reg.runtime.getSelf()?.name, "new-epoch-repo");
  });
});
