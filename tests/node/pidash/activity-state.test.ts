/** Pidash activity state protocol: Pi 0.84.4 prompt lifecycle events. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  initialActivityState,
  shouldAcceptActivityEvent,
} from "../../../extensions/pidash/activity-state.ts";

describe("pidash activity state", () => {
  it("rejects replayed activity events after a reconnect", () => {
    const current = { ...initialActivityState(), activity: "waiting_for_input" as const, sequence: 8 };
    assert.equal(shouldAcceptActivityEvent(current, { type: "agent_end", sequence: 7 }), false);
    assert.equal(shouldAcceptActivityEvent(current, { type: "agent_end", sequence: 9 }), true);
  });
});
