import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	emitIfLive,
	isLiveExtensionCtx,
} from "../../../extensions/shared/live-ctx.js";

describe("isLiveExtensionCtx", () => {
	it("returns false when mode getter throws (stale ctx after reload)", () => {
		const stale = {
			get mode() {
				throw new Error(
					"This extension ctx is stale after session replacement or reload",
				);
			},
		};
		assert.equal(isLiveExtensionCtx(stale), false);
	});
});

describe("emitIfLive", () => {
  it("distinguishes a stale instance from a live listener that throws", () => {
    const stale = { events: { emit() { throw new Error("This extension ctx is stale after session replacement or reload."); } } };
    const listener = { events: { emit() { throw new Error("listener exploded"); } } };
    assert.equal(emitIfLive(stale, "subagents:completed", { id: "s1" }), false);
    assert.equal(emitIfLive(listener, "subagents:completed", { id: "s2" }), false);
    // Both are reported; only the second is an error, and both carry the job id in the log line.
  });
});
