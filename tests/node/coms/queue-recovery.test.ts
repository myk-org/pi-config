import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildQueuePreview,
  clearLocalQueue,
  clearRpcQueue,
  previewRpcQueue,
  rpcQueueSnapshot,
  type QueueRecoveryItem,
} from "../../../extensions/coms/queue-recovery.js";

const now = Date.parse("2026-03-01T00:00:10.000Z");
const items: QueueRecoveryItem[] = [
  { id: "one", sender: "alice", target: "bob", queuedAt: "2026-03-01T00:00:00.000Z", position: 1, deliveryState: "queued" },
  { id: "two", sender: "alice", target: "bob", queuedAt: "2026-03-01T00:00:05.000Z", position: 2, deliveryState: "timed_out" },
];
const rpcPreview = (steering = ["steering"], followUp = ["follow-up"]) => ({ steering, followUp });

function atomicProvider(initial = rpcPreview()) {
  let current = initial, clearCalls = 0;
  return {
    provider: {
      previewQueue: async () => current,
      clearQueueIfSnapshot: async (expected: string) => { clearCalls++; return rpcQueueSnapshot(current) === expected ? current : { outcome: "stale_preview" }; },
    },
    setCurrent: (v: ReturnType<typeof rpcPreview>) => { current = v; },
    get clearCalls() { return clearCalls; },
  };
}

describe("queue recovery local & RPC contracts", () => {
  it("builds body-free local previews, preserves FIFO positions on clear/partial clear, and hashes RPC queues unambiguously", () => {
    const preview = buildQueuePreview("local", items, now);
    assert.equal(preview.outcome, "supported");
    assert.equal(preview.items[0].ageMs, 10_000);
    assert.equal("body" in preview.items[0], false);

    assert.deepEqual(clearLocalQueue(items, ["one"]).untouched.map((i) => [i.id, i.position]), [["two", 2]]);
    const partial = clearLocalQueue(items, ["one", "gone"]);
    assert.equal(partial.outcome, "partial");
    assert.deepEqual(partial.cleared.map((i) => i.id), ["one"]);
    assert.deepEqual(partial.untouched.map((i) => i.id), ["two"]);

    // Collision-resistant, boundary-framed sha256 digest
    const d1 = rpcQueueSnapshot(rpcPreview(["jYM91QWw"], []));
    const d2 = rpcQueueSnapshot(rpcPreview(["WbVUq2c1"], []));
    assert.notEqual(d1, d2);
    assert.match(d1 ?? "", /^sha256:[a-f0-9]{64}$/);
    assert.notEqual(rpcQueueSnapshot(rpcPreview(["a", "bc"], [])), rpcQueueSnapshot(rpcPreview(["ab", "c"], [])));
  });

  it("handles RPC preview errors, body-free metadata, token expiry/eviction/reuse, stale snapshots, and atomic clear", async () => {
    assert.equal((await previewRpcQueue(undefined)).outcome, "unavailable");
    assert.equal((await previewRpcQueue({ clearQueueIfSnapshot: async () => ({}), previewQueue: async () => ({ steering: "wrong", followUp: [] }) })).outcome, "malformed");
    assert.equal((await previewRpcQueue({ clearQueueIfSnapshot: async () => ({}), previewQueue: async () => { throw new Error("pipe"); } })).outcome, "unavailable");

    const meta = await previewRpcQueue({ clearQueueIfSnapshot: async () => ({}), previewQueue: async () => rpcPreview(["secret steer"], ["secret fu"]) });
    assert.deepEqual(meta.items.map((i) => i.id), ["steering-1", "follow_up-1"]);
    assert.equal(JSON.stringify(meta).includes("secret"), false);

    // Expiry & per-provider eviction
    const host = atomicProvider();
    const expired = await previewRpcQueue(host.provider, now);
    assert.equal((await clearRpcQueue(host.provider, expired.previewId, now + 5 * 60 * 1000)).outcome, "invalid_preview");
    const previews = await Promise.all(Array.from({ length: 21 }, (_, i) => previewRpcQueue(host.provider, now + i)));
    assert.equal((await clearRpcQueue(host.provider, previews[0].previewId, now + 21)).outcome, "invalid_preview");
    for (const bad of [undefined, "", "fabricated"]) {
      assert.equal((await clearRpcQueue(host.provider, bad as string)).outcome, "invalid_preview");
    }
    assert.equal(host.clearCalls, 0);

    // Unavailable / stale / malformed-after-clear / thrown / success + reuse rejection
    assert.equal((await clearRpcQueue(undefined, "p1")).outcome, "unavailable");
    const pStale = await previewRpcQueue(host.provider);
    host.setCurrent(rpcPreview(["changed"]));
    assert.equal((await clearRpcQueue(host.provider, pStale.previewId)).outcome, "stale_preview");

    const okHost = atomicProvider(rpcPreview(["s1"], ["f1", "f2"]));
    const pOk = await previewRpcQueue(okHost.provider);
    const okRes = await clearRpcQueue(okHost.provider, pOk.previewId);
    assert.equal(okRes.outcome, "success");
    assert.deepEqual(okRes.cleared.map((i) => i.id), ["steering-1", "follow_up-1", "follow_up-2"]);
    assert.equal((await clearRpcQueue(okHost.provider, pOk.previewId)).outcome, "invalid_preview");

    const indet = { previewQueue: async () => rpcPreview(["s1"], ["f1"]), clearQueueIfSnapshot: async () => ({ steering: "wrong", followUp: [] }) };
    assert.equal((await clearRpcQueue(indet, (await previewRpcQueue(indet)).previewId)).outcome, "indeterminate");
    const boom = { previewQueue: async () => rpcPreview(), clearQueueIfSnapshot: async () => { throw new Error("broken pipe"); } };
    assert.equal((await clearRpcQueue(boom, (await previewRpcQueue(boom)).previewId)).outcome, "failure");
  });
});
