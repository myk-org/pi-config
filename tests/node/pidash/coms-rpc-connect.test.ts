/**
 * Supervised COMS RPC peers connect to pidash so all peers appear in the Coms sidebar (#1470).
 * Run with: npx tsx --test tests/node/pidash/coms-rpc-connect.test.ts
 */
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  RPC_PERIODIC_STATUS_INTERVAL_MS,
  TUI_PERIODIC_STATUS_INTERVAL_MS,
  getPeriodicStatusPolicy,
  isPidashConnectableCtx,
  registerPidash,
  resolveComsRegistrationIdentity,
  shouldPublishPeriodicGitStatus,
} from "../../../extensions/pidash/pidash.ts";
import { registerPidiff } from "../../../extensions/pidiff/pidiff.ts";
import { setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import {
  authorizeSupervisedPeerBrowserAccess,
  buildSessionUpdatedBroadcast,
  handlePidashBrowserMessage,
  handlePidashBrowserWatch,
  registerPidashSession,
  shouldDeliverSupervisedPeerBroadcast,
  type PiClient,
} from "../../../scripts/pidash-session-state.ts";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { useMessageHandler } from "../../../extensions/pidash/pidash-ui/src/hooks/useMessageHandler.ts";
import { mergeSessionUpdate } from "../../../extensions/pidash/pidash-ui/src/hooks/useSessions.ts";
import type { ChatMessage } from "../../../extensions/pidash/pidash-ui/src/types.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { installReactDomShim } from "./react-dom-shim.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

function createHarness(flags: Record<string, unknown> = {}) {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  const events = new EventEmitter();
  const pi = {
    events,
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
      (handlers.get(name) ?? handlers.set(name, []).get(name)!).push(handler);
    },
    registerCommand: () => {},
    getThinkingLevel: () => "medium",
    getFlag: (name: string) => flags[name],
  } as unknown as ExtensionAPI;
  const emitPi = (name: string, event: unknown, ctx: unknown) => {
    for (const h of handlers.get(name) ?? []) h(event, ctx);
  };
  return { pi, events, emitPi };
}

const makeCtx = (mode: string, overrides: Record<string, unknown> = {}) => ({
  mode,
  hasUI: mode === "tui",
  cwd: process.cwd(),
  model: null,
  sessionManager: { getEntries: () => [], getSessionFile: () => "" },
  ...overrides,
});

function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[key];
  else process.env[key] = prev;
}

async function listenHttp(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

async function closeServer(server: Server, sockets?: WebSocketServer): Promise<void> {
  if (sockets) {
    for (const c of sockets.clients) c.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
}

function unwrapRuntimeFrame(raw: Buffer): Record<string, unknown> {
  const outer = JSON.parse(raw.toString()) as Record<string, unknown>;
  if (outer.type === "event" && outer.domain === "runtime" && outer.event === "pi.frame" && outer.payload && typeof outer.payload === "object") {
    return outer.payload as Record<string, unknown>;
  }
  return outer;
}

function waitForFrame(sockets: WebSocketServer, predicate: (p: Record<string, unknown>) => boolean, timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
    timer.unref();
    const attach = (socket: { on: (ev: string, fn: (raw: Buffer) => void) => void }) => {
      socket.on("message", (raw) => {
        const parsed = unwrapRuntimeFrame(raw);
        if (predicate(parsed)) { clearTimeout(timer); resolve(parsed); }
      });
    };
    for (const existing of sockets.clients) attach(existing);
    sockets.on("connection", attach);
  });
}

describe("isPidashConnectableCtx & registration identity (#1470)", () => {
  it("accepts tui and supervised rpc, and rejects unsupervised rpc, print/json, subagent tui/rpc, null, and stale ctx", () => {
    assert.equal(isPidashConnectableCtx({ mode: "tui", hasUI: true }, {}), true);
    assert.equal(isPidashConnectableCtx({ mode: "rpc", hasUI: false }, { PI_COMS_SUPERVISED_PEER: "1" }), true);
    assert.equal(isPidashConnectableCtx({ mode: "rpc", hasUI: false }, {}), false);
    assert.equal(isPidashConnectableCtx({ mode: "print", hasUI: false }, { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(isPidashConnectableCtx({ mode: "json", hasUI: false }, { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(isPidashConnectableCtx({ mode: "tui", hasUI: true }, { PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(isPidashConnectableCtx({ mode: "rpc", hasUI: false }, { PI_COMS_SUPERVISED_PEER: "1", PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(isPidashConnectableCtx(null, { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(isPidashConnectableCtx({ get mode(): string { throw new Error("stale"); } }, { PI_COMS_SUPERVISED_PEER: "1" }), false);

    assert.deepEqual(
      resolveComsRegistrationIdentity({ comsIdentityKnown: false, comsIdentityName: undefined, comsIdentityPurpose: undefined, comsIdentityProject: undefined, comsFlag: false, cnameFlag: "foo", purposeFlag: "bar", projectFlag: "proj", env: {} }),
      { comsName: undefined, comsPurpose: undefined, comsProject: undefined },
    );
    assert.deepEqual(
      resolveComsRegistrationIdentity({ comsIdentityKnown: true, comsIdentityName: undefined, comsIdentityPurpose: undefined, comsIdentityProject: undefined, comsFlag: true, cnameFlag: "foo", purposeFlag: "bar", projectFlag: "proj", env: { PI_COMS_SUPERVISED_PEER: "1" } }),
      { comsName: null, comsPurpose: null, comsProject: null },
    );
  });

  it("populates coms flags for supervised rpc, omits them for non-COMS tui, and preserves null clear across stop+reconnect", async () => {
    const dir = makeTempDir("pidash-coms-reg-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    const hRpc = createHarness({ coms: true, cname: "worker-1", purpose: "reviews", project: "pi-config" });
    const hTui = createHarness({ coms: false, cname: "named-tui", project: "my-proj" });
    const hStop = createHarness({ coms: true, cname: "lead", purpose: "coord", project: "pi-config" });

    try {
      const port = await listenHttp(server);
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: port }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;

      process.env.PI_COMS_SUPERVISED_PEER = "1";
      registerPidash(hRpc.pi);
      const rpcRegP = waitForFrame(sockets, (p) => p.type === "register" && p.comsName === "worker-1");
      hRpc.emitPi("session_start", { reason: "startup" }, makeCtx("rpc"));
      const rpcReg = await rpcRegP;
      assert.equal(rpcReg.comsProject, "pi-config");
      assert.equal(rpcReg.supervisedPeer, true);

      delete process.env.PI_COMS_SUPERVISED_PEER;
      registerPidash(hTui.pi);
      const tuiRegP = waitForFrame(sockets, (p) => p.type === "register" && p.comsName === undefined);
      hTui.emitPi("session_start", { reason: "startup" }, makeCtx("tui"));
      const tuiReg = await tuiRegP;
      assert.equal(tuiReg.comsProject, undefined);

      registerPidash(hStop.pi, { reconnectPollIntervalMs: 30 });
      const stopCtx = makeCtx("tui", { cwd: "/tmp/stop-peer-cwd" });
      const stopReg1 = waitForFrame(sockets, (p) => p.type === "register" && p.cwd === stopCtx.cwd && p.comsName === "lead");
      hStop.emitPi("session_start", { reason: "startup" }, stopCtx);
      await stopReg1;

      const updP = waitForFrame(sockets, (p) => p.type === "update_info" && p.comsName === null);
      hStop.events.emit("pidash:coms-identity", { name: null, purpose: null });
      assert.equal((await updP).comsProject, null);

      const secondRegP = new Promise<Record<string, unknown>>((resolve, reject) => {
        const onConn = (socket: import("ws").WebSocket) => {
          socket.on("message", (raw) => {
            const parsed = unwrapRuntimeFrame(raw as Buffer);
            if (parsed.type === "register" && parsed.cwd === stopCtx.cwd) {
              clearTimeout(t);
              sockets.off("connection", onConn);
              resolve(parsed);
            }
          });
        };
        const t = setTimeout(() => {
          sockets.off("connection", onConn);
          reject(new Error("stopped peer did not reconnect"));
        }, 3000);
        t.unref();
        sockets.on("connection", onConn);
      });
      for (const c of sockets.clients) c.terminate();
      hStop.emitPi("tool_result", { toolName: "read" }, stopCtx);
      const reg2 = await secondRegP;
      assert.equal(reg2.comsName, null);
      assert.equal(reg2.comsPurpose, null);
      assert.equal(reg2.comsProject, null);

      const sessions = new Map<string, PiClient>();
      registerPidashSession(sessions, { send: () => {} }, { sessionId: "s-1", pid: 42, cwd: "/repo", comsName: "lead", comsProject: "pi-config" }, () => {});
      const reconnected = registerPidashSession(sessions, { send: () => {} }, { sessionId: "s-1", pid: 42, cwd: "/repo", comsName: null, comsPurpose: null, comsProject: null }, () => {});
      assert.equal(reconnected.session.comsName, undefined);
      assert.equal(reconnected.session.comsProject, undefined);
    } finally {
      hRpc.emitPi("session_shutdown", {}, makeCtx("rpc"));
      hTui.emitPi("session_shutdown", {}, makeCtx("tui"));
      hStop.emitPi("session_shutdown", {}, makeCtx("tui"));
      await closeServer(server, sockets);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("snapshots PI_PEER_CNAME and PI_PEER_PURPOSE into the initial PiDash register frame", async () => {
    const dir = makeTempDir("pidash-env-purpose-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    const prevCname = process.env.PI_PEER_CNAME;
    const prevProject = process.env.PI_PEER_PROJECT;
    const prevPurpose = process.env.PI_PEER_PURPOSE;
    const hEnv = createHarness({ coms: true, cname: "env-worker", project: "pi-config" });

    try {
      const port = await listenHttp(server);
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: port }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";
      process.env.PI_PEER_CNAME = "env-worker";
      process.env.PI_PEER_PROJECT = "pi-config";
      process.env.PI_PEER_PURPOSE = "--model";

      registerPidash(hEnv.pi);
      const regP = waitForFrame(sockets, (p) => p.type === "register" && p.comsName === "env-worker");
      hEnv.emitPi("session_start", { reason: "startup" }, makeCtx("rpc"));
      const reg = await regP;
      assert.equal(reg.comsPurpose, "--model");
      assert.equal(reg.comsProject, "pi-config");
    } finally {
      hEnv.emitPi("session_shutdown", {}, makeCtx("rpc"));
      await closeServer(server, sockets);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      restoreEnv("PI_PEER_CNAME", prevCname);
      restoreEnv("PI_PEER_PROJECT", prevProject);
      restoreEnv("PI_PEER_PURPOSE", prevPurpose);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pidash supervised rpc reconnect paths (#1470)", () => {
  it("reconnects supervised rpc peer via tool_result and periodic reconnect poller", async () => {
    const dir = makeTempDir("pidash-rpc-reconn-");
    const probe = createServer();
    const port = await listenHttp(probe);
    await closeServer(probe);

    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    const hPoll = createHarness({ coms: true, cname: "peer-poll", project: "pi-config" });
    const hTr = createHarness({ coms: true, cname: "peer-tr", project: "pi-config" });
    const ctx = makeCtx("rpc");

    try {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: port }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";

      registerPidash(hPoll.pi, { reconnectPollIntervalMs: 30 });
      hPoll.emitPi("session_start", { reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 80));

      const pollRegP = waitForFrame(sockets, (p) => p.type === "register" && p.comsName === "peer-poll");
      await listenHttp(server, port);
      assert.equal((await pollRegP).supervisedPeer, true);

      registerPidash(hTr.pi);
      const trRegP = waitForFrame(sockets, (p) => p.type === "register" && p.comsName === "peer-tr");
      hTr.emitPi("tool_result", { toolName: "read" }, ctx);
      assert.equal((await trRegP).supervisedPeer, true);
    } finally {
      hPoll.emitPi("session_shutdown", {}, ctx);
      hTr.emitPi("session_shutdown", {}, ctx);
      await closeServer(server, sockets);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips pidash and pidiff connections for unsupervised rpc and non-connectable modes", async () => {
    const dir = makeTempDir("pidash-skip-modes-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    let connections = 0;
    sockets.on("connection", () => { connections++; });
    const cleanups: Array<() => void> = [];

    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
      const port = await listenHttp(server);
      mkdirSync(join(dir, ".pi", "run"), { recursive: true });
      writeFileSync(join(dir, ".pi", "run", "pidiff.port"), String(port));
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: port, pidiff_enable: true }));
      setGlobalSettingsPath(join(dir, "settings.json"));

      const cases: Array<{ mode: string; child?: string; sup?: string; pidiff?: boolean }> = [
        { mode: "rpc", child: "1", sup: "1" },
        { mode: "print", sup: "1" },
        { mode: "json", sup: "1" },
        { mode: "rpc" },
        { mode: "rpc", pidiff: true },
      ];
      for (const c of cases) {
        restoreEnv("PI_SUBAGENT_CHILD", c.child);
        restoreEnv("PI_COMS_SUPERVISED_PEER", c.sup);
        const h = createHarness();
        const ctx = makeCtx(c.mode, { cwd: dir });
        if (c.pidiff) registerPidiff(h.pi);
        else registerPidash(h.pi, { reconnectPollIntervalMs: 25 });
        h.emitPi("session_start", { reason: "startup" }, ctx);
        h.emitPi("tool_result", { toolName: "read" }, ctx);
        cleanups.push(() => h.emitPi("session_shutdown", {}, ctx));
      }
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(connections, 0);
    } finally {
      for (const fn of cleanups) fn();
      await closeServer(server, sockets);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("supervised peer browser authorization (#1470)", () => {
  function makeServerFixture(supervisedPeer: boolean) {
    const sessions = new Map<string, PiClient>();
    const piSent: Record<string, unknown>[] = [];
    const client = registerPidashSession(
      sessions,
      { send: (raw: string) => piSent.push(JSON.parse(raw)) },
      { sessionId: "peer-1", pid: 100, cwd: "/repo", comsName: "worker-1", comsProject: "pi-config", supervisedPeer },
      () => {},
    );
    const browserSent: Record<string, unknown>[] = [];
    const browserWs = { send: (raw: string) => browserSent.push(JSON.parse(raw)) };
    return { sessions, client, piSent, browserWs, browserSent };
  }

  it("enforces localhost-only watch, prompts, UI responses, commands, worktrees, and broadcasts for supervised peers", () => {
    const sup = makeServerFixture(true);
    assert.equal(handlePidashBrowserWatch({ ws: sup.browserWs, watchId: "peer-1", client: sup.client, remoteAddress: "127.0.0.1" }), "peer-1");
    assert.equal(sup.browserSent[0]?.type, "session_snapshot");

    sup.browserSent.length = 0;
    assert.equal(handlePidashBrowserWatch({ ws: sup.browserWs, watchId: "peer-1", client: sup.client, remoteAddress: "192.168.1.42" }), null);
    assert.equal(sup.browserSent[0]?.type, "watch_denied");

    for (const parsed of [
      { type: "prompt", sessionId: "peer-1", text: "run shell" },
      { type: "extension_ui_response", sessionId: "peer-1", id: "req-1", confirmed: true },
      { type: "pidash-command", sessionId: "peer-1", command: "abort" },
    ]) {
      assert.equal(handlePidashBrowserMessage({ ws: sup.browserWs, parsed, piClients: sup.sessions, watchedSessionId: "peer-1", remoteAddress: "10.0.0.5" }), false);
    }
    sup.browserSent.length = 0;
    assert.equal(handlePidashBrowserMessage({ ws: sup.browserWs, parsed: { type: "pidash-command", sessionId: "peer-1", command: "worktrees-list", requestId: "r-1" }, piClients: sup.sessions, watchedSessionId: "peer-1", remoteAddress: "192.168.1.99" }), false);
    assert.equal(sup.browserSent[0]?.type, "worktrees-list");
    assert.equal(typeof sup.browserSent[0]?.error, "string");
    assert.equal(sup.piSent.length, 0);

    assert.equal(handlePidashBrowserMessage({ ws: sup.browserWs, parsed: { type: "prompt", sessionId: "peer-1", text: "ok" }, piClients: sup.sessions, watchedSessionId: "peer-1", remoteAddress: "::1" }), true);
    assert.equal(authorizeSupervisedPeerBrowserAccess({ targetSession: { supervisedPeer: true }, remoteAddress: undefined }).allowed, false);
    assert.equal(shouldDeliverSupervisedPeerBroadcast({ session: { supervisedPeer: true }, remoteAddress: "127.0.0.1" }), true);
    assert.equal(shouldDeliverSupervisedPeerBroadcast({ session: { supervisedPeer: true }, remoteAddress: "192.168.1.42" }), false);
    assert.equal(shouldDeliverSupervisedPeerBroadcast({ session: { supervisedPeer: true }, remoteAddress: undefined }), false);

    // Interactive TUI sessions remain LAN-accessible
    const tui = makeServerFixture(false);
    assert.equal(handlePidashBrowserWatch({ ws: tui.browserWs, watchId: "peer-1", client: tui.client, remoteAddress: "192.168.1.42" }), "peer-1");
    assert.equal(shouldDeliverSupervisedPeerBroadcast({ session: { supervisedPeer: undefined }, remoteAddress: "192.168.1.42" }), true);

    // Non-loopback configured listenAddress grants LAN clients full watch, control, settings, worktree, and broadcast access
    const lanSup = makeServerFixture(true);
    assert.equal(
      handlePidashBrowserWatch({ ws: lanSup.browserWs, watchId: "peer-1", client: lanSup.client, remoteAddress: "192.168.1.42", listenAddress: "192.168.10.198" }),
      "peer-1",
    );
    assert.equal(lanSup.browserSent[0]?.type, "session_snapshot");
    for (const parsed of [
      { type: "prompt", sessionId: "peer-1", text: "run shell" },
      { type: "extension_ui_response", sessionId: "peer-1", id: "req-1", confirmed: true },
      { type: "pidash-command", sessionId: "peer-1", command: "abort" },
      { type: "pidash-command", sessionId: "peer-1", command: "settings-set", scope: "global", key: "dco", value: true },
      { type: "pidash-command", sessionId: "peer-1", command: "worktrees-remove", paths: ["/repo/wt"], requestId: "r-lan" },
    ]) {
      assert.equal(
        handlePidashBrowserMessage({ ws: lanSup.browserWs, parsed, piClients: lanSup.sessions, watchedSessionId: "peer-1", remoteAddress: "192.168.1.42", listenAddress: "0.0.0.0" }),
        true,
      );
    }
    assert.equal(
      shouldDeliverSupervisedPeerBroadcast({ session: { supervisedPeer: true }, remoteAddress: "192.168.1.42", listenAddress: "0.0.0.0" }),
      true,
    );
  });

  it("clears COMS metadata via explicit nulls and renders watch_denied notice only for the matching sessionId", async () => {
    const base: SessionInfo = { sessionId: "s-1", pid: 1, cwd: "/repo", branch: "main", model: "m", startedAt: "now", lastActivity: 0, active: true, comsName: "lead", comsPurpose: "c", comsProject: "p" };
    const wire = JSON.parse(JSON.stringify(buildSessionUpdatedBroadcast(base, { comsName: null, comsPurpose: null, comsProject: null })));
    assert.equal(wire.session.comsProject, null);
    const merged = mergeSessionUpdate(base, { sessionId: "s-1", comsName: null as any, comsPurpose: null as any, comsProject: null as any });
    assert.equal("comsProject" in merged, false);

    const { container } = installReactDomShim();
    let emit: (ev: Record<string, unknown>) => void = () => {};
    let latestMessages: ChatMessage[] = [];
    const notifications = { permission: "denied" as NotificationPermission, supported: false, preferences: { enabled: false, sound: false, sessionEnd: false, awaitingInput: false }, setPreference: () => {}, requestPermission: () => {} } as any;
    function Probe() {
      latestMessages = useMessageHandler((h) => { emit = h as any; return () => {}; }, { ...base, sessionId: "peer-1", supervisedPeer: true }, notifications, () => {}).messages;
      return null;
    }
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => emit({ type: "watch_denied", sessionId: "other-peer", reason: "wrong" }));
      assert.equal(latestMessages.length, 0);
      await act(async () => emit({ type: "watch_denied", sessionId: "peer-1", reason: "localhost clients only" }));
      assert.equal(latestMessages.length, 1);
      assert.match(latestMessages[0].text, /localhost clients/);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("supervised peer periodic status scaling (#1470)", () => {
  it("applies RPC polling policy, drops superseded scanSeq, and coalesces shared checkout scans across peers", async () => {
    const rpcPolicy = getPeriodicStatusPolicy({ mode: "rpc", hasUI: false }, { PI_COMS_SUPERVISED_PEER: "1" });
    const tuiPolicy = getPeriodicStatusPolicy({ mode: "tui", hasUI: true }, {});
    assert.equal(rpcPolicy.intervalMs, RPC_PERIODIC_STATUS_INTERVAL_MS);
    assert.equal(rpcPolicy.pollWorktrees, false);
    assert.equal(tuiPolicy.intervalMs, TUI_PERIODIC_STATUS_INTERVAL_MS);
    assert.equal(tuiPolicy.pollWorktrees, true);

    assert.equal(shouldPublishPeriodicGitStatus({ shuttingDown: false, connected: true, sameSocket: true, startEpoch: 2, currentEpoch: 2, scanSeq: 3, currentScanSeq: 4, lastGitStatus: { branch: "main", dirty: true, changes: 5 }, nextGitStatus: { branch: "main", dirty: false, changes: 0 } }), false);
    assert.equal(shouldPublishPeriodicGitStatus({ shuttingDown: false, connected: true, sameSocket: true, startEpoch: 2, currentEpoch: 2, scanSeq: 4, currentScanSeq: 4, lastGitStatus: { branch: "main", dirty: false, changes: 0 }, nextGitStatus: { branch: "main", dirty: true, changes: 5 } }), true);

    const dir = makeTempDir("pidash-multi-peer-perf-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    let gitCalls = 0;
    let wtCalls = 0;
    const peers = [createHarness({ coms: true, cname: "peer-a", project: "p" }), createHarness({ coms: true, cname: "peer-b", project: "p" })];
    const sharedCtx = makeCtx("rpc", { cwd: dir });

    try {
      const port = await listenHttp(server);
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: port }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";

      let regs = 0;
      const allReg = new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout")), 3000);
        t.unref();
        sockets.on("connection", (s) => s.on("message", (r) => {
          if (unwrapRuntimeFrame(r as Buffer).type === "register" && ++regs === peers.length) { clearTimeout(t); resolve(); }
        }));
      });
      const fetchGitStatus = async () => { gitCalls++; await new Promise((r) => setTimeout(r, 15)); return { branch: "main", dirty: false, changes: 0 }; };
      const fetchWorktreeSummary = async () => { wtCalls++; return { worktreeCount: 2, worktreeDirtyCount: 1, inLinkedWorktree: false }; };
      for (const p of peers) {
        registerPidash(p.pi, { periodicStatusTickMs: 25, rpcStatusIntervalMs: 500, fetchGitStatus, fetchWorktreeSummary });
        p.emitPi("session_start", { reason: "startup" }, sharedCtx);
      }
      await allReg;
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(wtCalls, 0);
      assert.equal(gitCalls, 1);
    } finally {
      for (const p of peers) p.emitPi("session_shutdown", {}, sharedCtx);
      await closeServer(server, sockets);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throttles RPC git polls, invalidates cache on session switch/shutdown+new, and drops stale switch scans", async () => {
    const dir = makeTempDir("pidash-rpc-cache-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    let currentChanges = 0;
    const fetchGitStatus = async () => ({ branch: "main", dirty: currentChanges > 0, changes: currentChanges });
    const first = createHarness({ coms: true, cname: "peer-new", project: "pi-config" });
    const second = createHarness({ coms: true, cname: "peer-new", project: "pi-config" });
    const ctx = makeCtx("rpc", { cwd: dir });

    try {
      const port = await listenHttp(server);
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: port }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";

      registerPidash(first.pi, { periodicStatusTickMs: 25, rpcStatusIntervalMs: 5000, fetchGitStatus });
      const reg1P = waitForFrame(sockets, (p) => p.type === "register");
      first.emitPi("session_start", { reason: "startup" }, ctx);
      assert.equal((await reg1P).gitDirty, false);

      currentChanges = 3;
      const switchUpdP = waitForFrame(sockets, (p) => p.type === "update_info" && p.gitChanges === 3, 2000);
      first.emitPi("session_start", { reason: "resume" }, ctx);
      assert.equal((await switchUpdP).gitChanges, 3);

      currentChanges = 4;
      first.emitPi("session_shutdown", { reason: "new" }, ctx);
      for (const c of sockets.clients) c.terminate();

      registerPidash(second.pi, { periodicStatusTickMs: 25, rpcStatusIntervalMs: 60_000, fetchGitStatus });
      const reg2P = waitForFrame(sockets, (p) => p.type === "register" && p.gitChanges === 4, 2000);
      second.emitPi("session_start", { reason: "new" }, ctx);
      assert.equal((await reg2P).gitChanges, 4);
    } finally {
      first.emitPi("session_shutdown", {}, ctx);
      second.emitPi("session_shutdown", {}, ctx);
      await closeServer(server, sockets);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
