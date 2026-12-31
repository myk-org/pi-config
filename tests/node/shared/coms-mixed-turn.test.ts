import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isUserMessageDuringInbound, computeMixedTurn } from "../../../extensions/coms/mixed-turn.js";

describe("a turn with a user message and an inbound message (#741)", () => {
	it("notices only a user message during an inbound turn", () => {
		assert.equal(isUserMessageDuringInbound(true, "user"), true);
		assert.equal(isUserMessageDuringInbound(true, "assistant"), false);
		assert.equal(isUserMessageDuringInbound(false, "user"), false);
	});

	it("is mixed when either order happened", () => {
		assert.equal(computeMixedTurn(false, true), true);
		assert.equal(computeMixedTurn(true, false), true);
		assert.equal(computeMixedTurn(false, false), false);
	});
});
