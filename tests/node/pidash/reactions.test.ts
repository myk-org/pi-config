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
  reactionAction,
  sessionForChannel,
} from "../../../extensions/pidash/discord-session-routing.ts";

describe("reaction emoji mapping", () => {
  it("maps stop", () => {
    assert.equal(reactionAction("⏹"), "stop");
    assert.equal(reactionAction("🛑"), "stop");
  });

  it("maps retry", () => {
    assert.equal(reactionAction("🔁"), "retry");
  });

  it("maps delete", () => {
    assert.equal(reactionAction("🗑"), "delete");
    assert.equal(reactionAction("🗑️"), "delete");
  });

  it("ignores anything else", () => {
    for (const emoji of ["👍", "🎉", "🔥", "", "stop"]) {
      assert.equal(reactionAction(emoji), null, `${emoji} must do nothing`);
    }
  });
});

describe("session for a reacted channel", () => {
  const targets = {
    "1:/repo-a": { channelId: "thread-a", threadId: "thread-a" },
    "2:/repo-b": { channelId: "thread-b", threadId: null },
  };

  it("resolves a retained thread", () => {
    assert.equal(sessionForChannel(targets, null, null, "thread-a"), "1:/repo-a");
  });

  it("resolves a channel without a thread", () => {
    assert.equal(sessionForChannel(targets, null, null, "thread-b"), "2:/repo-b");
  });

  it("falls back to the watched session's current target", () => {
    assert.equal(sessionForChannel({}, "3:/repo-c", "guild-chan", "guild-chan"), "3:/repo-c");
  });

  it("prefers the current watch when two sessions share a channel", () => {
    // Qodo 9ee29f3e: retained targets used to win, so ⏹ on the newest message
    // aborted the session the user had already switched away from.
    const shared = { "1:/old": { channelId: "shared-chan", threadId: null } };
    assert.equal(sessionForChannel(shared, "2:/new", "shared-chan", "shared-chan"), "2:/new");
  });

  it("resolves nothing for an unrelated channel", () => {
    assert.equal(sessionForChannel(targets, "3:/repo-c", "guild-chan", "someone-elses-channel"), null);
  });
});

describe("reaction ownership", () => {
  const state = {
    watchedSessionId: "1:/mine",
    target: { channelId: "guild-chan", threadId: null },
    targets: { "2:/other": { channelId: "thread-b", threadId: "thread-b" } },
  };

  it("owns its current channel", () => {
    assert.equal(ownsChannel(state, "guild-chan"), true);
  });

  it("owns a retained thread", () => {
    assert.equal(ownsChannel(state, "thread-b"), true);
  });

  it("does not own a channel belonging to nobody", () => {
    assert.equal(ownsChannel(state, "someone-elses-channel"), false);
  });

  it("owns the watched session", () => {
    assert.equal(ownsSession(state, "1:/mine"), true);
  });

  it("owns a retained target session", () => {
    assert.equal(ownsSession(state, "2:/other"), true);
  });

  it("does not own a session it never watched", () => {
    assert.equal(ownsSession(state, "3:/stranger"), false);
  });
});
