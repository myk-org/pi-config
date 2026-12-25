/** What a browser on another machine is told about subagent sessions. */
import assert from "node:assert/strict";
import { it } from "node:test";
import type { WsHubEventInput } from "../../../scripts/ws-hub/hub.ts";
import { createRuntimeHandler } from "../../../scripts/ws-hub/runtime-handler.ts";

it("subagent events do not show local paths to a remote viewer", () => {
  const events: WsHubEventInput[] = [];
  const handler = createRuntimeHandler({ broadcastEvent: (event) => events.push(event), cleanupIntervalMs: 1_000_000 });
  try {
    const ctx = { callerRole: "peer", callerSessionId: "peer1", callerConnId: "c1", remoteCaller: false } as const;
    const send = (payload: unknown) => handler.onEvent!(ctx, { type: "event", domain: "runtime", event: "pi.frame", payload, ts: "" });
    send({ type: "register", sessionId: "sub1", pid: 4242, cwd: "/home/dev/project", sessionFile: "/home/dev/.pi/s.jsonl", subagentChild: true, parentSessionId: "p1" });
    send({ type: "replay_complete" });
    send({ type: "agent_end" });
    handler.onPeerDisconnect!("peer1");

    for (const name of ["runtime.subagent_connected", "runtime.subagent_event", "runtime.subagent_removed"]) {
      const event = events.find((entry) => entry.event === name);
      assert.ok(event, name);
      assert.equal(event.filterForClient!({ remoteCaller: false }), "full");
      const seen = JSON.stringify(event.filterForClient!({ remoteCaller: true }));
      assert.match(seen, /"sessionId":"sub1"/, name);
      assert.doesNotMatch(seen, /\/home\/dev|4242/, name);
    }
  } finally {
    handler.close!();
  }
});
