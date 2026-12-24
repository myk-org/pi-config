/** Injected context that the model can still see, read from a real Pi session (issue #2094). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import { deliveredKeys, visibleMessages } from "../../../extensions/shared/visible-context.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("visibleMessages", () => {
  it("returns injected messages with their details until compaction removes them", () => {
    const sessionManager = SessionManager.inMemory(makeTempDir("visible-context-"));
    sessionManager.appendCustomMessageEntry("trail-turn-context", "note", false, { notes: ["abc"] });
    const keptId = sessionManager.appendMessage({ role: "user", content: "next", timestamp: 0 });
    const keys = () => visibleMessages({ sessionManager }).flatMap((message) => deliveredKeys(message, "notes"));
    assert.deepEqual(keys(), ["abc"]);

    sessionManager.appendCompaction("summary", keptId, 1000);
    assert.deepEqual(keys(), []);
  });

  it("returns nothing when the transcript cannot be read", () => {
    const sessionManager = { buildSessionProjection: () => { throw new Error("broken"); } };
    assert.deepEqual(visibleMessages({ sessionManager }), []);
  });
});
