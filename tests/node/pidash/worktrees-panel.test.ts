/** #1427 — which PR links PiDash accepts. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isSafePrUrl,
} from "../../../extensions/pidash/pidash-ui/src/lib/worktrees-panel-helpers.ts";

describe("worktrees-panel-helpers", () => {
  it("isSafePrUrl accepts https URLs and rejects unsafe schemes or whitespace", () => {
    assert.equal(isSafePrUrl("https://github.com/myk-org/pi-config/pull/1427"), true);
    assert.equal(isSafePrUrl("javascript:alert(1)"), false);
    assert.equal(isSafePrUrl("http://github.com/myk-org/pi-config/pull/1427"), false);
    assert.equal(isSafePrUrl("https://github.com/a b"), false);
    assert.equal(isSafePrUrl(undefined), false);
  });
});
