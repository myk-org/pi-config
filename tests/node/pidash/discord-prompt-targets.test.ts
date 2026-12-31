/**
 * Cross-session Discord prompts: where a question goes, when to nudge, and which thread mappings
 * may be evicted. Pure decisions, asserted without a Discord client.
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ensurePromptTarget, resolveInboundSession } from "../../../extensions/pidash/discord-session-routing.ts";

describe("ensurePromptTarget (the wiring, with Discord injected)", () => {
  const guildChannel = { guildId: "g1", threads: { create: async () => ({ id: "thread-new" }) } };
  const deps = (over: any = {}) => ({
    fetchChannel: async (id: string) => (id === "guild-chan" ? guildChannel : Promise.reject(new Error("gone"))),
    createThread: async () => "thread-new",
    persist: () => { calls.persist++; },
    inFlight: new Map(),
    maxThreads: 5,
    truncate: (t: string) => t,
    ...over,
  });
  let calls: { persist: number };
  beforeEach(() => { calls = { persist: 0 }; });

  it("evicts the thread AND the target mapping, never a session waiting on an answer", async () => {
    const threads: Record<string, string> = { old1: "t1", waiting: "t2" };
    const state = { responseChannelId: "guild-chan", threads, targets: { old1: { channelId: "t1", threadId: "t1" } }, pendingPrompts: { waiting: { id: "q" } } };
    await ensurePromptTarget(deps({ maxThreads: 2 }), state, { userId: "u", sessionId: "s3", name: "proj" });
    assert.equal(state.threads.old1, undefined, "the oldest mapping is evicted");
    assert.equal(state.targets.old1, undefined, "and its target with it");
    assert.equal(state.threads.waiting, "t2", "a session waiting on an answer keeps its thread");
  });
});

describe("resolveInboundSession", () => {
  const live = (...ids: string[]) => (id: string) => ids.includes(id);

  it("prefers the thread's session", () => {
    const r = resolveInboundSession({ channelId: "ch", threadSessionId: "s1", watchedSessionId: "s2", isLive: live("s1", "s2") });
    assert.deepEqual([r.sessionId, r.source], ["s1", "thread"]);
  });

  it("never routes to a dead target", () => {
    const r = resolveInboundSession({ channelId: "ch", targets: { s3: { channelId: "ch" } }, isLive: live() });
    assert.deepEqual([r.sessionId, r.source], [null, "none"]);
  });

  it("keeps a disconnected thread's message on that thread's session", () => {
    // Spilling it into the live watch would deliver a thread's text to another agent.
    const r = resolveInboundSession({ channelId: "ch", threadSessionId: "gone", watchedSessionId: "s2", isLive: live("s2") });
    assert.deepEqual([r.sessionId, r.source], ["gone", "thread"]);
  });

  it("keeps the watched session ahead of a channel that only carries output", () => {
    const r = resolveInboundSession({
      channelId: "ch",
      watchedSessionId: "s2",
      targets: { s3: { channelId: "ch", threadId: null } },
      isLive: live("s2", "s3"),
    });
    assert.deepEqual([r.sessionId, r.source], ["s2", "watch"]);
  });

  it("refuses two live sessions delivering into one channel", () => {
    const r = resolveInboundSession({ channelId: "ch", targets: { a: { channelId: "ch" }, b: { channelId: "ch" } }, isLive: live("a", "b") });
    assert.equal(r.ambiguous, true);
    assert.equal(r.sessionId, null);
  });
});
