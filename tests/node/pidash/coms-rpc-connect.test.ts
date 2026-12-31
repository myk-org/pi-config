
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  isPidashConnectableCtx,
  registerPidash,
  resolveComsRegistrationIdentity,
} from "../../../extensions/pidash/pidash.ts";
import { setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import {
  authorizeSupervisedPeerBrowserAccess,
  handlePidashBrowserMessage,
  registerPidashSession,
  shouldDeliverSupervisedPeerBroadcast,
  type PiClient,
} from "../../../scripts/pidash-session-state.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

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
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidash_port: port }));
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
    assert.equal(shouldDeliverSupervisedPeerBroadcast({ session: { supervisedPeer: undefined }, remoteAddress: "192.168.1.42" }), true);

    // Non-loopback configured listenAddress grants LAN clients full watch, control, settings, worktree, and broadcast access
    const lanSup = makeServerFixture(true);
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
});
