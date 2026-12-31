import "../helpers/memory-machine.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shouldAnnouncePeerLeft } from "../../../extensions/coms/coms-shared.js";

describe("presence leaving", () => {
  it("announces a departure unless a peer with the same name is live", () => {
    assert.equal(shouldAnnouncePeerLeft([], "peerx"), true);
    assert.equal(shouldAnnouncePeerLeft([{ name: "someone-else" }], "peerx"), true);
    assert.equal(shouldAnnouncePeerLeft([{ name: "peerx" }], "peerx"), false);
  });
});
