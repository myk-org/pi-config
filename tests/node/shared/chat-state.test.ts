/**
 * Discord watch state on disk.
 *
 * The state file is attacker-adjacent input (a user-writable JSON) and a restart
 * depends on it, so everything read back is coerced: wrong types are dropped
 * instead of reaching the bot.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { migrateState, MAX_LAST_PROMPT_CHARS } from "../../../extensions/shared/chat/chat-state.ts";

const NOW = 1_767_000_000_000;

function stateWith(lastPrompts: unknown) {
  return migrateState({
    version: 2,
    users: {
      u1: { watchedSessionId: "1:/repo", responseChannelId: null, lastPrompts, updatedAt: NOW },
    },
  }, NOW);
}

describe("private reply subscriptions", () => {
  it("drops destinations other than the known DM", () => {
    const state = migrateState({ users: { u1: { watchedSessionId: "s1", dmChannelId: "dm1", dmTargets: { s1: "guild", s2: 42, s3: "dm1" }, updatedAt: NOW } } }, NOW);
    assert.deepEqual(state.users.u1?.dmTargets, { s3: "dm1" });
  });

  it("preserves explicit mute during hydration", () => {
    const state = migrateState({ users: { u1: { watchedSessionId: "s1", deliveryMuted: true, updatedAt: NOW } } }, NOW);
    assert.equal(state.users.u1?.deliveryMuted, true);
  });

  it("preserves only true question-only flags", () => {
    const state = migrateState({ users: { u1: { watchedSessionId: "s1", promptOnlyTargets: { s1: true, s2: "true", s3: false }, updatedAt: NOW } } }, NOW);
    assert.deepEqual(state.users.u1?.promptOnlyTargets, { s1: true });
  });
});

describe("remembered prompts", () => {
  it("keeps several sessions apart", () => {
    const stored = stateWith({
      "1:/a": { text: "first", hadImages: false, truncated: false },
      "2:/b": { text: "second", hadImages: true, truncated: false },
    }).users.u1?.lastPrompts;
    assert.equal(stored?.["1:/a"]?.text, "first");
    assert.equal(stored?.["2:/b"]?.text, "second");
    assert.equal(stored?.["2:/b"]?.hadImages, true);
  });

  it("drops damaged values", () => {
    for (const value of [42, null, { text: 7 }, {}]) assert.equal(stateWith({ a: value }).users.u1?.lastPrompts?.a, undefined);
  });

  it("marks a capped prompt as truncated", () => {
    const long = "x".repeat(MAX_LAST_PROMPT_CHARS * 3);
    const entry = stateWith({ "1:/repo": { text: long, hadImages: false, truncated: false } }).users.u1?.lastPrompts?.["1:/repo"];
    assert.equal(entry?.truncated, true, "a retry must know it cannot reproduce the original");
  });
});
