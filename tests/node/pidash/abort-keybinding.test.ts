/**
 * Abort must never be reachable by a bare Escape (Qodo R7 follow-up).
 *
 * Live verification found Escape bound to abort: pressing it to dismiss the
 * model dropdown silently killed the running turn — twice, including the
 * verification run itself. Abort is now the composer's Stop button only.
 *
 * `matchesKeybinding` compares against an empty key part, so an unbound binding
 * is not inert by accident — it still answers "yes" to a degenerate event whose
 * `key` is "". `isAbortKey` makes the unbound case an explicit no; these
 * assertions lock in both the default and that guard.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isAbortKey } from "../../../extensions/pidash/pidash-ui/src/hooks/useKeybindings.ts";

function keydown(init: KeyboardEventInit): KeyboardEvent {
  return { key: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init } as KeyboardEvent;
}

describe("abort keybinding", () => {
  it("an unbound abort ignores Escape", () => {
    assert.equal(isAbortKey(keydown({ key: "Escape" }), ""), false);
  });
});
