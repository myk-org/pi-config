/** Sessions and subagents on another machine than the hub, without a network (#2378). */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { createComsHandler, createConfirmHandler } from "../../../scripts/ws-hub/coms-handler.ts";
import { createWsHub } from "../../../scripts/ws-hub/hub.ts";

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
    const join = (sessionId: string, tokenId: string, supervised: boolean) => {
      const peer = fakeSocket();
      const token = { tokenId, role: "peer" as const, label: tokenId, remote: true, createdAt: "2026-01-01T00:00:00Z" };
      hub.attachPeerSocket(peer.socket, { remoteCaller: true, isLoopback: false, token, remoteMachine: null });
      peer.receive({ type: "hello", protocolVersion: 1, sessionId, project: "demo", cwd: "/home/dev/demo", hostname: "desk", supervised });
      return peer;
    };
    const session = join("main", "static-hub-token", false);
    const other = join("other", "tok_1", true);
    const started = join("started", "tok_2", true);
    started.receive(rpc("register", "coms", "register", { name: "worker", project: "demo", instance_id: "start-1" }));
    await settle();

    const seen = (peer: typeof session) => peer.sent.find((msg) => msg.event === "coms.peer.joined")?.payload.peer;
    assert.equal(seen(session)?.instance_id, "start-1");
    assert.equal(seen(other)?.name, "worker");
    assert.equal(seen(other)?.instance_id, undefined);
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
