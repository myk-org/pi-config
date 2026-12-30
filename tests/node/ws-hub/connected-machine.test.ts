/** Sessions and subagents on another machine than the hub, without a network (#2378). */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { createComsHandler, createConfirmHandler } from "../../../scripts/ws-hub/coms-handler.ts";
import { createWsHub } from "../../../scripts/ws-hub/hub.ts";
import { createMachinesHandler } from "../../../scripts/ws-hub/machines-handler.ts";
import { createRuntimeHandler } from "../../../scripts/ws-hub/runtime-handler.ts";
import { createSessionsHandler } from "../../../scripts/ws-hub/sessions-handler.ts";
import {
  authorizePidashBrowserSettingsMutation,
  buildSettingsRpcSessionBinding,
  buildSettingsRpcTargetBinding,
  mintSettingsRpcAuth,
} from "../../../extensions/orchestrator/settings-authority.js";
import { testPidashBrowserProof, testTuiSettingsProof } from "../helpers/settings-auth.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeSocket(onFrame: (msg: any, reply: (msg: unknown) => void) => void = () => {}) {
  const sent: any[] = [];
  const socket: any = new EventEmitter();
  const receive = (msg: unknown) => socket.emit("message", JSON.stringify(msg));
  Object.assign(socket, {
    readyState: 1,
    close: () => {},
    send: (raw: string) => { const msg = JSON.parse(raw); sent.push(msg); onFrame(msg, receive); },
  });
  return { socket, sent, receive };
}

const rpc = (msgId: string, domain: string, method: string, params = {}, extra = {}) => ({ type: "rpc.request", msgId, domain, method, params, ...extra });

describe("a session of a connected machine", () => {
  it("recognizes the peer that it started when the peer joins; other peers do not see the start id", async () => {
    const hub = createWsHub();
    hub.registerHandler(createComsHandler({ hub, queueStorePath: null, isPidAlive: () => true, isSupervisorAlive: () => true }));
    const join = (sessionId: string, tokenId: string, supervised: boolean, extra = {}, remoteCaller = true) => {
      const peer = fakeSocket();
      const token = { tokenId, role: "peer" as const, label: tokenId, remote: true, createdAt: "2026-01-01T00:00:00Z", ...extra };
      hub.attachPeerSocket(peer.socket, { remoteCaller, isLoopback: false, token, remoteMachine: null });
      peer.receive({ type: "hello", protocolVersion: 1, sessionId, project: "demo", cwd: "/home/dev/demo", hostname: "desk", supervised });
      return peer;
    };
    const session = join("main", "static-hub-token", false);
    const other = join("other", "tok_1", true);
    const podmanPeer = join("podman", "tok_3", true, { remote: undefined, originMachine: "desk" }, false);
    const started = join("started", "tok_2", true);
    started.receive(rpc("register", "coms", "register", { name: "worker", project: "demo", instance_id: "start-1" }));
    await settle();

    const seen = (peer: typeof session) => peer.sent.find((msg) => msg.event === "coms.peer.joined")?.payload.peer;
    assert.equal(seen(session)?.instance_id, "start-1");
    for (const peer of [other, podmanPeer]) {
      assert.equal(seen(peer)?.name, "worker");
      assert.equal(seen(peer)?.instance_id, undefined);
    }
    hub.close();
  });
});

describe("settings changes between a connected machine and the hub", () => {
  const hubKey = "key file of the hub";
  const connect = (hub: ReturnType<typeof createWsHub>, sessionId: string, tokenId: string, supervised = false, onFrame?: Parameters<typeof fakeSocket>[0]) => {
    const peer = fakeSocket(onFrame);
    const token = { tokenId, role: "peer" as const, label: tokenId, remote: true, createdAt: "2026-01-01T00:00:00Z" };
    hub.attachPeerSocket(peer.socket, { remoteCaller: true, isLoopback: false, token, remoteMachine: null });
    peer.receive({ type: "hello", protocolVersion: 1, sessionId, project: "demo", cwd: "/home/dev/demo", hostname: "desk", supervised, capabilities: ["runtime"] });
    return { ...peer, secret: peer.sent.find((msg) => msg.type === "welcome").sessionSecret as string };
  };

  it("lets its session enable a machine, but not a peer or a session with another key", async () => {
    const hub = createWsHub();
    const sessionsHandler = createSessionsHandler();
    let machines: any[] = [{
      alias: "build-host", host: "192.0.2.10", port: 22, user: "dev", backend: "podman",
      maxPeers: 2, enabled: false, tokenHash: "0".repeat(64), createdAt: "2026-01-01T00:00:00Z",
    }];
    hub.registerHandler(sessionsHandler);
    hub.registerHandler(createMachinesHandler({
      sessionsHandler,
      settingsAuthSecret: hubKey,
      isEnabled: () => true,
      loadMachines: () => machines,
      saveMachines: (next) => { machines = next; return { ok: true }; },
    }));
    const enable = async (peer: ReturnType<typeof connect>, sessionId: string, secret: string) => {
      const msgId = `${sessionId}-${secret === peer.secret}`;
      peer.receive(rpc(msgId, "machines", "set_enabled", {
        alias: "build-host",
        enabled: true,
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof(), {
          action: "machines.set_enabled", binding: buildSettingsRpcSessionBinding(sessionId), secret,
        }),
      }));
      for (let i = 0; i < 20 && !peer.sent.some((msg) => msg.msgId === msgId); i++) await settle();
      return peer.sent.find((msg) => msg.msgId === msgId);
    };

    const session = connect(hub, "main", "static-hub-token");
    const peer = connect(hub, "worker", "tok_1", true);
    assert.equal((await enable(peer, "worker", peer.secret)).ok, false);
    assert.equal((await enable(session, "main", peer.secret)).ok, false);
    assert.equal(machines[0].enabled, false);
    assert.equal((await enable(session, "main", session.secret)).ok, true);
    assert.equal(machines[0].enabled, true);
    hub.close();
  });

  it("signs a change from PiDash again, so that the session on the other machine can check it", async () => {
    const hub = createWsHub();
    const runtime = createRuntimeHandler({ settingsAuthSecret: hubKey, cleanupIntervalMs: 1_000_000 });
    hub.registerHandler(runtime);
    const session = connect(hub, "main", "static-hub-token", false, (msg, reply) => {
      if (msg.type === "rpc.request") reply({ type: "rpc.response", msgId: msg.msgId, ok: true, result: {} });
    });
    session.receive({ type: "event", domain: "runtime", event: "pi.frame", ts: "2026-01-01T00:00:00Z", payload: { type: "register", sessionId: "main", pid: 1, cwd: "/home/dev/demo" } });
    await settle();
    const pidash = fakeSocket();
    hub.attachClientSocket(pidash.socket, { remoteCaller: false, isLoopback: true, token: null, remoteMachine: null });
    const binding = buildSettingsRpcTargetBinding("main", "project", "dco");
    pidash.receive(rpc("set", "runtime", "command", {
      sessionId: "main", command: "settings-set", scope: "project", key: "dco", value: true,
      _settingsAuth: mintSettingsRpcAuth(testPidashBrowserProof(), { action: "runtime.command.settings-set", binding, secret: hubKey }),
    }));
    for (let i = 0; i < 20 && !pidash.sent.some((msg) => msg.msgId === "set"); i++) await settle();
    assert.deepEqual(pidash.sent.find((msg) => msg.msgId === "set")?.error, undefined);

    const message = session.sent.find((msg) => msg.method === "peer.message").params.message;
    const check = (secret: string) => authorizePidashBrowserSettingsMutation({ proofToken: message._settingsAuth, binding, secret, env: {} }).ok;
    assert.equal(check(hubKey), false);
    assert.equal(check(session.secret), true);
    runtime.close?.();
    hub.close();
  });
});

describe("a client with the token of a subagent", () => {
  it("reaches its parent with a prompt, and can do and hear nothing else", async () => {
    const hub = createWsHub();
    const confirm = createConfirmHandler({ hub });
    hub.registerHandler(confirm);

    const parent = fakeSocket((msg, reply) => {
      if (msg.type === "rpc.request" && msg.method === "prompt") {
        reply({ type: "rpc.response", msgId: msg.msgId, ok: true, result: { ok: true, value: "Allow once" } });
      }
    });
    hub.attachPeerSocket(parent.socket, { remoteCaller: false, isLoopback: true, token: null, remoteMachine: null });
    parent.receive({ type: "hello", protocolVersion: 1, sessionId: "parent", project: "demo", cwd: "/home/dev/demo" });
    parent.receive(rpc("issue", "confirm", "issue_token", { agentName: "worker", mode: "async" }));
    await settle();
    const { confirmToken, tokenId } = parent.sent.find((msg) => msg.msgId === "issue").result;
    assert.equal(confirm.isActiveToken(confirmToken), true);
    assert.equal(confirm.isActiveToken("0".repeat(64)), false);

    const child = fakeSocket();
    hub.attachClientSocket(child.socket, { remoteCaller: true, isLoopback: false, token: null, remoteMachine: null, confirmOnly: true });
    const answer = async (frame: any) => {
      child.receive(frame);
      await settle();
      return child.sent.find((msg) => msg.msgId === frame.msgId);
    };

    const prompt = { confirmToken, type: "select", title: "Run it?", options: ["Allow once", "Deny"] };
    assert.equal((await answer(rpc("ask", "confirm", "request", prompt))).result.value, "Allow once");
    for (const frame of [
      rpc("revoke", "confirm", "revoke_token", { tokenId }),
      rpc("sessions", "session", "list"),
      rpc("direct", "confirm", "request", prompt, { targetSessionId: "parent" }),
    ]) {
      assert.equal((await answer(frame)).error.code, "unauthorized", frame.msgId);
    }

    const heard = child.sent.length;
    hub.broadcastEvent({ domain: "session", event: "session.joined", payload: { cwd: "/home/dev/other" } });
    assert.equal(child.sent.length, heard);

    parent.receive(rpc("end", "confirm", "revoke_token", { tokenId }));
    await settle();
    assert.equal(confirm.isActiveToken(confirmToken), false);
    hub.close();
  });
});
