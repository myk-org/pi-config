import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type MemoryChange, shareMemoryChange } from "../../../extensions/orchestrator/memory-share.js";

const change = (text: string): MemoryChange => ({ op: "remove", category: "lesson", text });

describe("shareMemoryChange", () => {
  it("sends the changes of a remote peer in order", async () => {
    const sent: string[] = [];
    const post = async (params: { name: string; project: string; change: object }) => {
      if (sent.length === 0) await new Promise((resolve) => setImmediate(resolve));
      sent.push(`${params.name}@${params.project} ${(params.change as { text: string }).text}`);
      return "applied" as const;
    };
    const env = { PI_REMOTE_MACHINE: "build-host", PI_PEER_CNAME: "far", PI_PEER_PROJECT: "demo" };
    await Promise.all([shareMemoryChange(change("a"), { env, post }), shareMemoryChange(change("b"), { env, post })]);
    assert.deepEqual(sent, ["far@demo a", "far@demo b"]);
  });

  it("keeps a change until the hub is back, but not one that the hub refuses", async () => {
    const answers = ["unreachable", "unreachable", "unreachable", "unreachable", "applied", "refused"] as const;
    let calls = 0;
    const options = { env: { PI_REMOTE_MACHINE: "build-host", PI_PEER_CNAME: "far" }, post: async () => answers[calls++]!, wait: async () => {} };
    await shareMemoryChange(change("a"), options);
    assert.equal(calls, 5);
    await shareMemoryChange(change("b"), options);
    assert.equal(calls, 6);
  });

  it("sends nothing from any other session", async () => {
    await shareMemoryChange(change("a"), { env: { PI_PEER_CNAME: "near" }, post: async () => assert.fail("sent") });
  });
});
