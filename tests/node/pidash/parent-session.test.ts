import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type PiClient, registerPidashSession } from "../../../scripts/pidash-session-state.ts";

const FOLDER = "/home/dev/project";
const MAIN = { pid: 100, cwd: FOLDER };
const PEER = { sessionId: "peer", pid: 7, cwd: "/home/dev/sandbox", supervisedPeer: true, container: true, parentSessionId: `100:${FOLDER}` };

function register(...sessions: object[]): (id: string) => string | undefined {
  const clients = new Map<string, PiClient>();
  for (const session of sessions) registerPidashSession(clients, { send() {} }, session, () => {});
  return (id) => clients.get(id)?.session.parentSessionId;
}

describe("parent of a peer that knows it by process id and folder", () => {
  const remote = { ...MAIN, sessionId: "main", remote: true, machine: "desk" };

  it("finds a parent on another machine than the hub, whoever connects first", () => {
    assert.equal(register(remote, PEER)("peer"), "main");
    assert.equal(register(PEER, remote)("peer"), "main");
  });

  it("prefers a session on the machine of the hub", () => {
    assert.equal(register(remote, { ...MAIN, sessionId: "own" }, PEER)("peer"), "own");
  });

  it("finds none when sessions on two machines match", () => {
    const other = { ...remote, sessionId: "other", machine: "server" };
    assert.equal(register(remote, other, PEER)("peer"), PEER.parentSessionId);
  });

  it("never takes another peer or a subagent", () => {
    assert.equal(register({ ...remote, supervisedPeer: true }, PEER)("peer"), PEER.parentSessionId);
    assert.equal(register({ ...remote, subagentChild: true }, PEER)("peer"), PEER.parentSessionId);
  });
});
