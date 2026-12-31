/**
 * Reaction shortcuts and session<->channel resolution.
 *
 * A reaction is a one-tap action on a phone, so the mapping must be exact: a
 * stray emoji does nothing, a reaction on an unrelated message touches no
 * session, and a user can only act on their own targets.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ownsChannel,
  ownsSession,
  sessionForChannel,
} from "../../../extensions/pidash/discord-session-routing.ts";

describe("session for a reacted channel", () => {
  it("prefers the current watch when two sessions share a channel", () => {
    // Qodo 9ee29f3e: retained targets used to win, so ⏹ on the newest message
    // aborted the session the user had already switched away from.
    const shared = { "1:/old": { channelId: "shared-chan", threadId: null } };
    assert.equal(sessionForChannel(shared, "2:/new", "shared-chan", "shared-chan"), "2:/new");
  });
});

describe("reaction ownership", () => {
  const state = {
    watchedSessionId: "1:/mine",
    target: { channelId: "guild-chan", threadId: null },
    targets: { "2:/other": { channelId: "thread-b", threadId: "thread-b" } },
  };

  it("does not own a channel belonging to nobody", () => {
    assert.equal(ownsChannel(state, "someone-elses-channel"), false);
  });

  it("does not own a session it never watched", () => {
    assert.equal(ownsSession(state, "3:/stranger"), false);
  });
});
