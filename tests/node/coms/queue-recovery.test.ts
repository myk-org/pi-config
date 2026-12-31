import "../helpers/memory-machine.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildQueuePreview,
  clearLocalQueue,
  type QueueRecoveryItem,
} from "../../../extensions/coms/queue-recovery.js";

const now = Date.parse("2026-03-01T00:00:10.000Z");
const items: QueueRecoveryItem[] = [
  { id: "one", sender: "alice", target: "bob", queuedAt: "2026-03-01T00:00:00.000Z", position: 1, deliveryState: "queued" },
  { id: "two", sender: "alice", target: "bob", queuedAt: "2026-03-01T00:00:05.000Z", position: 2, deliveryState: "timed_out" },
];

describe("queue recovery", () => {
  it("builds body-free local previews and preserves FIFO positions on clear and partial clear", () => {
    const preview = buildQueuePreview("local", items, now);
    assert.equal(preview.outcome, "supported");
    assert.equal(preview.items[0].ageMs, 10_000);
    assert.equal("body" in preview.items[0], false);

    assert.deepEqual(clearLocalQueue(items, ["one"]).untouched.map((i) => [i.id, i.position]), [["two", 2]]);
    const partial = clearLocalQueue(items, ["one", "gone"]);
    assert.equal(partial.outcome, "partial");
    assert.deepEqual(partial.cleared.map((i) => i.id), ["one"]);
    assert.deepEqual(partial.untouched.map((i) => i.id), ["two"]);
  });
});
