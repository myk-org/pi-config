/**
 * #924 coms enhancements — priority queue insertion, drain bundling, steer cap,
 * broadcast aggregation, and busy formatting.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  STEER_CAP_PER_TURN,
  insertInboundByPriority,
  shouldAcceptSteer,
  selectSenderBundle,
} from "../../../extensions/coms/coms-shared.js";

const entry = (msg_id: string, sender_session: string, priority = false) => ({ msg_id, sender_session, priority });

describe("coms enhancements pure helpers (#924)", () => {
	it("inserts priorities ahead of non-priorities without mutating input and bundles without jumping foreign priorities", () => {
		const orig: Array<{ msg_id: string; priority?: boolean }> = [{ msg_id: "a" }, { msg_id: "b" }];
		assert.deepEqual(insertInboundByPriority(orig, { msg_id: "c" }).map((e) => e.msg_id), ["a", "b", "c"]);
		assert.deepEqual(insertInboundByPriority(orig, { msg_id: "u1", priority: true }).map((e) => e.msg_id), ["u1", "a", "b"]);
		assert.deepEqual(insertInboundByPriority([{ msg_id: "u1", priority: true }, { msg_id: "a" }], { msg_id: "u2", priority: true }).map((e) => e.msg_id), ["u1", "u2", "a"]);
		assert.equal(orig.length, 2);

		assert.deepEqual(selectSenderBundle([entry("a1", "A"), entry("b1", "B"), entry("a2", "A")]).map((e) => e.msg_id), ["a1", "a2"]);
		assert.deepEqual(selectSenderBundle([entry("pA", "A", true), entry("pB", "B", true), entry("oA", "A")]).map((e) => e.msg_id), ["pA"]);
		assert.deepEqual(selectSenderBundle([entry("a1", "A"), entry("a2", "A", true), entry("b1", "B")]).map((e) => e.msg_id), ["a1", "a2"]);
		assert.deepEqual(selectSenderBundle([]), []);
	});

	it("enforces the steer cap", () => {
		assert.equal(shouldAcceptSteer(STEER_CAP_PER_TURN - 1), true);
		assert.equal(shouldAcceptSteer(STEER_CAP_PER_TURN), false);
	});
});
