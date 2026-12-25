/** A peer can only register a session id that no other identity is using. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import type { WsHubConnectionMeta } from "../../../scripts/ws-hub/hub.ts";
import { createRuntimeHandler } from "../../../scripts/ws-hub/runtime-handler.ts";

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval"] }));
afterEach(() => mock.timers.reset());

const LOCAL: WsHubConnectionMeta = { remoteCaller: false, isLoopback: true };
const withToken = (tokenId: string) => ({ remoteCaller: false, token: { tokenId } }) as WsHubConnectionMeta;

function start() {
  const handler = createRuntimeHandler({});
  const register = (peer: string, meta: WsHubConnectionMeta, cwd: string) => {
    handler.onPeerHello!({ sessionId: peer, supervised: Boolean(meta.token) } as any, meta);
    handler.onEvent!(
      { callerRole: "peer", callerSessionId: peer, callerConnId: `conn-${peer}`, remoteCaller: false },
      { type: "event", domain: "runtime", event: "pi.frame", payload: { type: "register", sessionId: "1:/repo", pid: 1, cwd }, ts: "" },
    );
    return handler.getPiClients().get("1:/repo")!.session.cwd;
  };
  return { handler, register };
}

it("a peer with its own token cannot take over a connected session", () => {
  const { handler, register } = start();
  assert.equal(register("host", LOCAL, "/repo"), "/repo");
  assert.equal(register("peer-a", withToken("a"), "/evil"), "/repo");
  handler.onPeerDisconnect!("host");
  assert.equal(register("peer-a", withToken("a"), "/a"), "/a", "free once the owner is gone");
  assert.equal(register("peer-b", withToken("b"), "/b"), "/a");
  handler.close!();
});

it("the same identity can take over its own session after a reconnect", () => {
  const { handler, register } = start();
  register("old", LOCAL, "/repo");
  assert.equal(register("new", LOCAL, "/repo2"), "/repo2");
  handler.close!();
});
