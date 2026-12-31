import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildPrivateChannelOverwrites,
  createGuildChannelManager,
  createMirroredPromptTracker,
  createTurnWorkThreadManager,
  DEFAULT_ACTIVE_CATEGORY_NAME,
  DEFAULT_ARCHIVE_CATEGORY_NAME,
  DEFAULT_ASK_CHANNEL_TOPIC,
  DEFAULT_PR_CHANNEL_TOPIC,
  DISCORD_CATEGORY_CHANNEL_LIMIT,
  encodeSessionTopic,
  planWorkThreadToolResult,
  parseSessionTopic,
  planArchivePrune,
  type GuildChannelPort,
  type GuildChannelRecord,
  type PermissionOverwriteSpec,
  type SessionBackfillTurn,
} from "../../../extensions/pidash/discord-guild-channels.ts";
import type {
  PersistedGuildAskChannel,
  PersistedGuildChannel,
  PersistedGuildPrChannel,
  PersistedGuildSubagent,
} from "../../../extensions/shared/chat/chat-state.ts";

describe("per-turn Work Thread routing", () => {
  function makeWorkHarness(opts: { failFromMessage?: boolean; failStarter?: boolean } = {}) {
    let nextThread = 1;
    let nextStarter = 1;
    const startedFromMessage: Array<{ channelId: string; messageId: string; name: string; threadId: string }> = [];
    const startedWithStarter: Array<{ channelId: string; starterText: string; name: string; messageId: string; threadId: string }> = [];
    const threadMessages: Array<{ threadId: string; text: string }> = [];
    const channelMessages: Array<{ channelId: string; text: string }> = [];
    const editedMessages: Array<{ channelId: string; messageId: string; text: string }> = [];

    const manager = createTurnWorkThreadManager({
      startThreadFromMessage: async (channelId, messageId, name) => {
        if (opts.failFromMessage) throw new Error("Missing Permissions");
        const threadId = `wt-${nextThread++}`;
        startedFromMessage.push({ channelId, messageId, name, threadId });
        return { threadId };
      },
      sendStarterAndStartThread: async (channelId, starterText, name) => {
        if (opts.failStarter) throw new Error("Missing Permissions");
        const messageId = `starter-${nextStarter++}`;
        const threadId = `wt-${nextThread++}`;
        startedWithStarter.push({ channelId, starterText, name, messageId, threadId });
        return { messageId, threadId };
      },
      sendThreadMessage: async (threadId, text) => {
        threadMessages.push({ threadId, text });
      },
      sendChannelMessage: async (channelId, text) => {
        channelMessages.push({ channelId, text });
      },
      editChannelMessage: async (channelId, messageId, text) => {
        editedMessages.push({ channelId, messageId, text });
        return true;
      },
      now: () => new Date("2026-12-16T09:05:00Z"),
    });

    return { manager, startedFromMessage, startedWithStarter, threadMessages, channelMessages, editedMessages };
  }

  it("isolates queued previous-turn work from a newer turn anchor", async () => {
    const h = makeWorkHarness();
    h.manager.recordAnchor("s1", "ch-1", "msg-1", "Turn 1", 0);
    h.manager.recordAnchor("s1", "ch-1", "msg-2", "Turn 2", 1);

    // Earlier turn's queued tool + finishTurn arrive after Turn 2's anchor was already recorded
    await h.manager.postToolLine("s1", "ch-1", "🔧 **read** — `old.ts`", 0);
    await h.manager.finishTurn("s1", 0);
    await h.manager.postToolLine("s1", "ch-1", "🔧 **bash** — `new.sh`", 1);

    assert.equal(h.startedFromMessage.length, 2);
    assert.equal(h.startedFromMessage[0]?.messageId, "msg-1");
    assert.equal(h.startedFromMessage[1]?.messageId, "msg-2");
    assert.equal(h.threadMessages[0]?.threadId, "wt-1");
    assert.equal(h.threadMessages[1]?.threadId, "wt-2");
  });

  it("skips deleting a live channel when a stale archived mapping points to it", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
      { id: "ch-live", name: "pi-config", type: "text", parentId: "cat-pi", topic: encodeSessionTopic("live-sess", "/work/pi-config") },
    ];
    const deleted: string[] = [];
    const manager = createGuildChannelManager({
      guildId: "g1",
      cleanupMode: "delete",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot1",
      listGuildChannels: async () => channels.map((c) => ({ ...c })),
      createCategory: async (name) => {
        const rec: GuildChannelRecord = { id: `cat-${name}`, name, type: "category", parentId: null };
        channels.push(rec);
        return rec;
      },
      createTextChannel: async ({ name, parentId, topic }) => {
        const rec: GuildChannelRecord = { id: `ch-${name}`, name, type: "text", parentId, topic: topic ?? null };
        channels.push(rec);
        return rec;
      },
      moveChannelToCategory: async () => {},
      deleteChannel: async (id) => { deleted.push(id); },
      isSessionLive: (sid) => sid === "live-sess",
      initialMappings: {
        "stale-dead-sess": {
          channelId: "ch-live",
          channelName: "pi-config",
          guildId: "g1",
          cwd: "/work/pi-config",
          projectName: "pi-config",
          categoryId: "cat-pi",
          status: "archived",
          updatedAt: 1,
        },
      },
    });

    await manager.reconcileActiveSessions([
      { sessionId: "live-sess", cwd: "/work/pi-config", projectRoot: "/work/pi-config" },
    ]);

    assert.deepEqual(deleted, []);
    assert.equal(manager.channelIdForSession("live-sess"), "ch-live");
    assert.equal(manager.getMappings()["stale-dead-sess"], undefined);
    manager.dispose();
  });

  it("drops the mapping of a channel that was deleted in Discord, and makes a new channel on the next connect", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-demo", name: "demo", type: "category", parentId: null },
      { id: "ch-old", name: "demo", type: "text", parentId: "cat-demo", topic: encodeSessionTopic("s1", "/work/demo") },
    ];
    const bound: Array<[string, string | null]> = [];
    const session = { sessionId: "s1", cwd: "/work/demo", projectRoot: "/work/demo" };
    const manager = createGuildChannelManager({
      guildId: "g1",
      cleanupMode: "delete",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot1",
      listGuildChannels: async () => channels.map((c) => ({ ...c })),
      createCategory: async () => assert.fail("the category exists"),
      createTextChannel: async ({ name, parentId, topic }) => {
        const rec: GuildChannelRecord = { id: "ch-new", name, type: "text", parentId, topic: topic ?? null };
        channels.push(rec);
        return rec;
      },
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      isSessionLive: () => true,
      onChannelBound: (sid, channelId) => bound.push([sid, channelId]),
    });
    await manager.ensureSessionChannel(session);
    assert.equal(manager.channelIdForSession("s1"), "ch-old");

    channels.splice(1, 1);
    assert.equal(manager.onChannelGone("ch-old"), true);
    assert.equal(manager.onChannelGone("ch-old"), false);
    assert.equal(manager.hasActiveChannel("s1"), false);
    assert.deepEqual(bound.at(-1), ["s1", null]);

    await manager.ensureSessionChannel(session);
    assert.equal(manager.channelIdForSession("s1"), "ch-new");
    manager.dispose();
  });

  it("preserves snapshotted backfill chunks on retry when newer session turns arrive", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
      { id: "ch-snap", name: "pi-config", type: "text", parentId: "cat-pi", topic: encodeSessionTopic("s-snap", "/work/pi-config") },
    ];
    let currentTurns: SessionBackfillTurn[] = [
      { role: "user", text: `first-turn-${"a".repeat(1200)}` },
      { role: "assistant", text: `second-turn-${"b".repeat(1200)}` },
    ];
    let calls = 0;
    const delivered: string[] = [];
    const manager = createGuildChannelManager({
      guildId: "g1",
      cleanupMode: "delete",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot1",
      listGuildChannels: async () => channels.map((c) => ({ ...c })),
      createCategory: async (name) => ({ id: `cat-${name}`, name, type: "category", parentId: null }),
      createTextChannel: async ({ name, parentId, topic }) => ({ id: `ch-${name}`, name, type: "text", parentId, topic: topic ?? null }),
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      hasChannelMessages: async () => delivered.length > 0,
      getRecentSessionMessages: () => currentTurns,
      sendSilentChannelMessage: async (_ch, text) => {
        calls += 1;
        // Header (1) + chunk 0 (2) succeed; chunk 1 (3) fails on attempt 1
        if (calls === 3) return false;
        delivered.push(text);
        return true;
      },
      isSessionLive: () => true,
    });

    const desc = { sessionId: "s-snap", cwd: "/work/pi-config", projectRoot: "/work/pi-config" };
    await manager.ensureSessionChannel(desc);
    assert.equal(delivered.length, 2);

    // Mutate live history window before retry — retry must still finish the snapshotted second chunk
    currentTurns = [{ role: "user", text: "brand-new-turn-only" }];
    await manager.ensureSessionChannel(desc);
    assert.equal(delivered.length, 3);
    assert.match(delivered[2] ?? "", /second-turn-/);
    manager.dispose();
  });
});

describe("session topic codec", () => {
  it("round-trips sessionId and cwd containing spaces", () => {
    const topic = encodeSessionTopic("1234:/home/user/My Repo", "/home/user/My Repo");
    assert.equal(topic, "pi-session:1234:/home/user/My Repo | cwd:/home/user/My Repo");
    assert.deepEqual(parseSessionTopic(topic), {
      sessionId: "1234:/home/user/My Repo",
      cwd: "/home/user/My Repo",
    });
  });
});

describe("buildPrivateChannelOverwrites", () => {
  it("denies @everyone ViewChannel and grants bot plus sorted allowed users access", () => {
    const overwrites = buildPrivateChannelOverwrites({
      guildId: "guild-1",
      botUserId: "bot-9",
      allowedUsers: new Set(["u-2", "u-1"]),
      allowAll: false,
    });
    assert.deepEqual(overwrites, [
      { id: "guild-1", type: "role", deny: ["ViewChannel"] },
      { id: "bot-9", type: "member", allow: ["ViewChannel", "SendMessages", "ReadMessageHistory"] },
      { id: "u-1", type: "member", allow: ["ViewChannel", "SendMessages", "ReadMessageHistory"] },
      { id: "u-2", type: "member", allow: ["ViewChannel", "SendMessages", "ReadMessageHistory"] },
    ]);
  });
});

describe("planArchivePrune", () => {
  it("selects oldest Pi-managed archived channel while skipping non-Pi channels", () => {
    const channels: GuildChannelRecord[] = [
      { id: "100", name: "manual", type: "text", parentId: "arch", topic: "team notes", createdTimestamp: 1 },
      { id: "101", name: "old-pi", type: "text", parentId: "arch", topic: "pi-session:1:/a", createdTimestamp: 2 },
      { id: "102", name: "new-pi", type: "text", parentId: "arch", topic: "pi-session:2:/b", createdTimestamp: 3 },
    ];
    const plan = planArchivePrune(channels, 3, 1);
    assert.equal(plan.blocked, false);
    assert.deepEqual(plan.toDelete.map((c) => c.id), ["101"]);
  });

  it("skips channels belonging to currently live sessions", () => {
    const channels: GuildChannelRecord[] = [
      { id: "101", name: "reconnected", type: "text", parentId: "arch", topic: "pi-session:1:/live", createdTimestamp: 1 },
      { id: "102", name: "stale", type: "text", parentId: "arch", topic: "pi-session:2:/dead", createdTimestamp: 2 },
    ];
    const plan = planArchivePrune(channels, 2, 1, (sid) => sid === "1:/live");
    assert.equal(plan.blocked, false);
    assert.deepEqual(plan.toDelete.map((c) => c.id), ["102"]);
  });
});

// ── In-memory GuildChannelPort coordinator tests ─────────────────────────────

function createFakeGuildPort(opts: {
  activeCategoryId?: string | null;
  archiveCategoryId?: string | null;
  askChannelId?: string | null;
  prChannelId?: string | null;
  prAlertsEnabled?: boolean;
  cleanupMode?: "archive" | "delete" | "keep";
  allowedUsers?: string[];
  allowAll?: boolean;
  initialChannels?: GuildChannelRecord[];
  initialMappings?: Record<string, PersistedGuildChannel>;
  initialSubagents?: Record<string, PersistedGuildSubagent>;
  initialAskChannel?: PersistedGuildAskChannel | null;
  initialPrChannel?: PersistedGuildPrChannel | null;
  liveSessions?: Set<string>;
  nonEmptyChannelIds?: Set<string>;
  recentMessages?: Record<string, SessionBackfillTurn[]>;
  failOverwrites?: boolean;
  failApplyOverwrites?: boolean;
  failPublicThread?: boolean;
  failDeleteIds?: Set<string>;
  reconnectGraceMs?: number;
  maxChannelsPerCategory?: number;
} = {}) {
  const channels: GuildChannelRecord[] = [...(opts.initialChannels ?? [])];
  const liveSessions = opts.liveSessions ?? new Set<string>();
  const nonEmptyChannelIds = opts.nonEmptyChannelIds ?? new Set<string>();
  const createdOverwrites: Array<PermissionOverwriteSpec[] | undefined> = [];
  const appliedOverwrites: Array<{ channelId: string; overwrites: PermissionOverwriteSpec[] }> = [];
  const renames: Array<{ channelId: string; name: string }> = [];
  const positionUpdates: Array<{ channelId: string; position: number }> = [];
  const createdThreads: Array<{ parentChannelId: string; threadId: string; threadName: string; starterMessage: string }> = [];
  const sentMessages: Array<{ channelId: string; text: string }> = [];
  const silentMessages: Array<{ channelId: string; text: string }> = [];
  const archivedThreads: string[] = [];
  const unarchivedThreads: string[] = [];
  const persistedSubagents: Array<Record<string, PersistedGuildSubagent>> = [];
  const persistedAskChannels: Array<PersistedGuildAskChannel | null> = [];
  const persistedPrChannels: Array<PersistedGuildPrChannel | null> = [];
  const deletedIds: string[] = [];
  const moves: Array<{ channelId: string; parentId: string | null }> = [];
  const boundEvents: Array<{ sessionId: string; channelId: string | null }> = [];
  const persistedSnapshots: Array<Record<string, PersistedGuildChannel>> = [];
  const warnings: string[] = [];
  let nextId = 1000;
  let nowMs = 1_750_000_000_000;
  let timerSeq = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let listDelayResolve: (() => void) | null = null;
  let listDelayPromise: Promise<void> | null = null;

  const port: GuildChannelPort = {
    guildId: "guild-1",
    activeCategoryId: opts.activeCategoryId ?? null,
    archiveCategoryId: opts.archiveCategoryId ?? null,
    askChannelId: opts.askChannelId ?? null,
    prChannelId: opts.prChannelId ?? null,
    prAlertsEnabled: opts.prAlertsEnabled,
    cleanupMode: opts.cleanupMode ?? "archive",
    allowedUsers: new Set(opts.allowedUsers ?? ["user-1"]),
    allowAll: opts.allowAll ?? false,
    getBotUserId: () => "bot-1",
    listGuildChannels: async () => {
      if (listDelayPromise) await listDelayPromise;
      return channels.map((c) => ({ ...c }));
    },
    createCategory: async (name) => {
      const rec: GuildChannelRecord = {
        id: String(++nextId),
        name,
        type: "category",
        parentId: null,
        createdTimestamp: ++nowMs,
      };
      channels.push(rec);
      return { ...rec };
    },
    createTextChannel: async ({ name, parentId, position, topic, permissionOverwrites }) => {
      createdOverwrites.push(permissionOverwrites);
      if (opts.failOverwrites && permissionOverwrites && permissionOverwrites.length > 0) {
        const err = Object.assign(new Error("Missing Permissions (ManageRoles)"), { code: 50013 });
        throw err;
      }
      const rec: GuildChannelRecord = {
        id: String(++nextId),
        name,
        type: "text",
        parentId,
        position: typeof position === "number" ? position : channels.length,
        topic,
        createdTimestamp: ++nowMs,
      };
      channels.push(rec);
      return { ...rec };
    },
    applyChannelOverwrites: async (channelId, overwrites) => {
      appliedOverwrites.push({ channelId, overwrites });
      if (opts.failApplyOverwrites && overwrites.length > 0) {
        const err = Object.assign(new Error("Missing Permissions (ManageRoles)"), { code: 50013 });
        throw err;
      }
    },
    setChannelPosition: async (channelId, position) => {
      positionUpdates.push({ channelId, position });
      const ch = channels.find((c) => c.id === channelId);
      if (ch) ch.position = position;
    },
    renameChannel: async (channelId, name) => {
      renames.push({ channelId, name });
      const ch = channels.find((c) => c.id === channelId);
      if (ch) ch.name = name;
    },
    hasChannelMessages: async (channelId) => nonEmptyChannelIds.has(channelId),
    getRecentSessionMessages: (sessionId, limit) => (opts.recentMessages?.[sessionId] ?? []).slice(-limit),
    sendSilentChannelMessage: async (channelId, text) => {
      silentMessages.push({ channelId, text });
      nonEmptyChannelIds.add(channelId);
    },
    createPublicThread: async (parentChannelId, { starterMessage, threadName }) => {
      if (opts.failPublicThread) {
        throw Object.assign(new Error("Missing Permissions (CreatePublicThreads)"), { code: 50013 });
      }
      const threadId = `thread-${++nextId}`;
      createdThreads.push({ parentChannelId, threadId, threadName, starterMessage });
      return { threadId };
    },
    sendChannelMessage: async (channelId, text) => {
      sentMessages.push({ channelId, text });
    },
    archiveThread: async (threadId) => {
      archivedThreads.push(threadId);
    },
    unarchiveThread: async (threadId) => {
      unarchivedThreads.push(threadId);
    },
    moveChannelToCategory: async (channelId, parentId) => {
      moves.push({ channelId, parentId });
      const ch = channels.find((c) => c.id === channelId);
      if (ch) ch.parentId = parentId;
    },
    setChannelTopic: async (channelId, topic) => {
      const ch = channels.find((c) => c.id === channelId);
      if (ch) ch.topic = topic;
    },
    deleteChannel: async (channelId) => {
      if (opts.failDeleteIds?.has(channelId)) {
        throw new Error("Transient Discord 503");
      }
      deletedIds.push(channelId);
      const idx = channels.findIndex((c) => c.id === channelId);
      if (idx >= 0) channels.splice(idx, 1);
    },
    isSessionLive: (sid) => liveSessions.has(sid),
    initialMappings: opts.initialMappings,
    onMappingsChanged: (m) => persistedSnapshots.push(m),
    initialSubagents: opts.initialSubagents,
    onSubagentsChanged: (s) => persistedSubagents.push(s),
    initialAskChannel: opts.initialAskChannel ?? null,
    onAskChannelChanged: (a) => persistedAskChannels.push(a),
    initialPrChannel: opts.initialPrChannel ?? null,
    onPrChannelChanged: (p) => persistedPrChannels.push(p),
    onChannelBound: (sessionId, channelId) => boundEvents.push({ sessionId, channelId }),
    reconnectGraceMs: opts.reconnectGraceMs ?? 15_000,
    maxChannelsPerCategory: opts.maxChannelsPerCategory ?? DISCORD_CATEGORY_CHANNEL_LIMIT,
    now: () => ++nowMs,
    setTimer: (fn, ms) => {
      const id = timerSeq++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
    log: {
      debug: () => {},
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: () => {},
    },
  };

  return {
    port,
    channels,
    liveSessions,
    createdOverwrites,
    appliedOverwrites,
    renames,
    positionUpdates,
    createdThreads,
    sentMessages,
    silentMessages,
    archivedThreads,
    unarchivedThreads,
    persistedSubagents,
    persistedAskChannels,
    deletedIds,
    moves,
    boundEvents,
    persistedSnapshots,
    warnings,
    timers,
    pauseList: () => {
      listDelayPromise = new Promise<void>((resolve) => { listDelayResolve = resolve; });
    },
    resumeList: () => {
      listDelayResolve?.();
      listDelayResolve = null;
      listDelayPromise = null;
    },
    fireAllTimers: async () => {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, t] of entries) t.fn();
      await new Promise((resolve) => setTimeout(resolve, 15));
    },
  };
}

describe("createGuildChannelManager lifecycle", () => {
  it("never deletes an explicit DISCORD_CATEGORY_ID when its last channel is deleted", async () => {
    const fake = createFakeGuildPort({
      activeCategoryId: "cat-explicit",
      cleanupMode: "delete",
      reconnectGraceMs: 0,
      initialChannels: [{ id: "cat-explicit", name: "Fixed", type: "category", parentId: null }],
      liveSessions: new Set(["81:/git/example-repo"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const ch = await mgr.ensureSessionChannel({ sessionId: "81:/git/example-repo", cwd: "/git/example-repo", gitBranch: "main" });
    assert.ok(ch);

    fake.liveSessions.delete("81:/git/example-repo");
    mgr.onSessionDisconnected("81:/git/example-repo");
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(fake.deletedIds.includes("cat-explicit"), false);
    assert.equal(fake.channels.some((c) => c.id === "cat-explicit"), true);
    mgr.dispose();
  });

  it("re-applies private permission overwrites when reusing an existing channel", async () => {
    const fake = createFakeGuildPort({
      allowedUsers: ["u1"],
      initialChannels: [
        { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
        {
          id: "ch-reused",
          name: "main",
          type: "text",
          parentId: "cat-pi",
          topic: "pi-session:41:/work/pi-config | cwd:/work/pi-config",
        },
      ],
      liveSessions: new Set(["41:/work/pi-config"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const reused = await mgr.ensureSessionChannel({
      sessionId: "41:/work/pi-config",
      cwd: "/work/pi-config",
      gitBranch: "main",
    });

    assert.equal(reused?.channelId, "ch-reused");
    assert.equal(fake.appliedOverwrites.length, 1);
    assert.equal(fake.appliedOverwrites[0]?.channelId, "ch-reused");
    assert.equal(fake.appliedOverwrites[0]?.overwrites[0]?.deny?.[0], "ViewChannel");
    mgr.dispose();
  });

  it("deduplicates concurrent ensureSessionChannel calls for the same session", async () => {
    const fake = createFakeGuildPort();
    fake.pauseList();
    const mgr = createGuildChannelManager(fake.port);

    const p1 = mgr.ensureSessionChannel({ sessionId: "30:/work/app", cwd: "/work/app" });
    const p2 = mgr.ensureSessionChannel({ sessionId: "30:/work/app", cwd: "/work/app" });
    fake.resumeList();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(r1 && r2);
    assert.equal(r1.channelId, r2.channelId);
    assert.equal(fake.channels.filter((c) => c.type === "text").length, 1);
    mgr.dispose();
  });

  it("cancels the reconnect grace timer when a session reconnects during /reload", async () => {
    const fake = createFakeGuildPort({ cleanupMode: "archive", reconnectGraceMs: 15_000, liveSessions: new Set(["50:/work/demo"]) });
    const mgr = createGuildChannelManager(fake.port);

    const ch = await mgr.ensureSessionChannel({ sessionId: "50:/work/demo", cwd: "/work/demo" });
    assert.ok(ch);

    fake.liveSessions.delete("50:/work/demo");
    mgr.onSessionDisconnected("50:/work/demo");
    assert.equal(fake.timers.size, 1);

    fake.liveSessions.add("50:/work/demo");
    const reused = await mgr.ensureSessionChannel({ sessionId: "50:/work/demo", cwd: "/work/demo" });
    assert.equal(reused?.channelId, ch.channelId);
    assert.equal(fake.timers.size, 0);
    assert.equal(fake.moves.length, 0);
    mgr.dispose();
  });

  it("does not delete a pre-existing unrelated empty Pi Sessions category on startup", async () => {
    const fake = createFakeGuildPort({
      initialChannels: [
        { id: "cat-user-owned", name: DEFAULT_ACTIVE_CATEGORY_NAME, type: "category", parentId: null },
      ],
      liveSessions: new Set(["59:/git/example-repo"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.reconcileActiveSessions([{ sessionId: "59:/git/example-repo", cwd: "/git/example-repo", gitBranch: "main" }]);

    assert.equal(fake.deletedIds.includes("cat-user-owned"), false);
    assert.equal(fake.channels.some((c) => c.id === "cat-user-owned"), true);
    mgr.dispose();
  });

  it("aborts in-flight archive cleanup if the session reconnects mid-cleanup", async () => {
    const fake = createFakeGuildPort({ cleanupMode: "archive", reconnectGraceMs: 0, liveSessions: new Set(["56:/work/flap"]) });
    const mgr = createGuildChannelManager(fake.port);

    const ch = await mgr.ensureSessionChannel({ sessionId: "56:/work/flap", cwd: "/work/flap" });
    assert.ok(ch);

    fake.pauseList();
    fake.liveSessions.delete("56:/work/flap");
    mgr.onSessionDisconnected("56:/work/flap");
    // Reconnect before archive listing resolves
    fake.liveSessions.add("56:/work/flap");
    const reconnected = mgr.ensureSessionChannel({ sessionId: "56:/work/flap", cwd: "/work/flap" });
    fake.resumeList();
    await reconnected;

    assert.equal(mgr.hasActiveChannel("56:/work/flap"), true);
    assert.equal(mgr.getStatusSnapshot().mappedSessions.find((m) => m.sessionId === "56:/work/flap")?.status, "active");
    mgr.dispose();
  });

  it("cleanupArchived deletes only archived Pi channels", async () => {
    const fake = createFakeGuildPort({
      initialChannels: [
        { id: "cat-active", name: DEFAULT_ACTIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "cat-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "ch-live", name: "live", type: "text", parentId: "cat-active", topic: "pi-session:1:/live" },
        { id: "ch-arch-1", name: "done-1", type: "text", parentId: "cat-arch", topic: "pi-session:2:/done-1" },
        { id: "ch-manual", name: "manual", type: "text", parentId: "cat-arch", topic: "do not delete" },
      ],
      liveSessions: new Set(["1:/live"]),
    });
    const mgr = createGuildChannelManager(fake.port);
    await mgr.reconcileActiveSessions([{ sessionId: "1:/live", cwd: "/live" }]);
    // Legacy empty "Pi Sessions" category was cleaned up during reconciliation; measure cleanupArchived deletions only.
    fake.deletedIds.length = 0;

    const res = await mgr.cleanupArchived();
    assert.equal(res.deleted, 1);
    assert.equal(res.failed, 0);
    assert.deepEqual(res.channelNames, ["done-1"]);
    assert.deepEqual(fake.deletedIds, ["ch-arch-1"]);
    mgr.dispose();
  });
});

describe("Level 3 read-only subagent threads", () => {
  it("reuses persisted subagent threads across bot restarts without creating duplicates", async () => {
    const fake = createFakeGuildPort({
      liveSessions: new Set(["12:/git/pi-config"]),
      initialSubagents: {
        "sub-persisted": {
          parentSessionId: "12:/git/pi-config",
          parentChannelId: "ch-parent",
          guildId: "guild-1",
          threadId: "th-existing",
          threadName: "worker · Existing",
          status: "active",
          updatedAt: 1000,
        },
      },
    });
    const mgr = createGuildChannelManager(fake.port);

    const restored = await mgr.ensureSubagentThread({
      sessionId: "sub-persisted",
      parentSessionId: "12:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Existing",
    });

    assert.equal(restored?.threadId, "th-existing");
    assert.equal(fake.createdThreads.length, 0);
    assert.equal(mgr.isSubagentThread("th-existing"), true);
    mgr.dispose();
  });
});

describe("dedicated #ask-user channel (#1813)", () => {
  it("preserves #ask-user during /cleanup", async () => {
    const fake = createFakeGuildPort({
      initialChannels: [
        { id: "cat-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "ch-ask", name: "ask-user", type: "text", parentId: "cat-arch", topic: DEFAULT_ASK_CHANNEL_TOPIC, createdTimestamp: 1 },
        { id: "ch-old", name: "old", type: "text", parentId: "cat-arch", topic: "pi-session:1:/old", createdTimestamp: 2 },
      ],
    });
    const mgr = createGuildChannelManager(fake.port);
    const cleaned = await mgr.cleanupArchived();
    assert.equal(cleaned.deleted, 1);
    assert.equal(fake.deletedIds.includes("ch-ask"), false);
    mgr.dispose();
  });
});

describe("dedicated #pr-ready channel (#1827)", () => {
  it("refuses to delete #pr-ready on session disconnect", async () => {
    const fake = createFakeGuildPort({
      cleanupMode: "delete",
      prChannelId: "ch-pr",
      initialChannels: [
        { id: "ch-pr", name: "pr-ready", type: "text", parentId: null, topic: DEFAULT_PR_CHANNEL_TOPIC },
      ],
      initialMappings: {
        "s-bogus": {
          channelId: "ch-pr",
          channelName: "pr-ready",
          guildId: "guild-1",
          status: "active",
          updatedAt: 1_750_000_000_000,
        },
      },
    });
    const mgr = createGuildChannelManager(fake.port);
    mgr.onSessionDisconnected("s-bogus");
    await fake.fireAllTimers();
    assert.equal(fake.deletedIds.includes("ch-pr"), false);
    mgr.dispose();
  });
});

describe("createMirroredPromptTracker (#1813)", () => {
  it("disables every mirrored prompt message once on settlement", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p1", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-sess", messageId: "m-sess", body: "Session prompt" });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask", body: "Ask prompt" });

    const ok = await tracker.settle(key, "answered");
    assert.equal(ok, true);
    assert.equal(disabled.length, 2);
    assert.ok(disabled.some((d) => d.messageId === "m-sess" && d.content.includes("✅ Answered")));
    assert.ok(disabled.some((d) => d.messageId === "m-ask" && d.content.includes("✅ Answered")));
    // Second settle is a no-op (prevents double settlement)
    assert.equal(await tracker.settle(key, "answered"), false);
    tracker.dispose();
  });

  it("immediately disables a late-arriving message attached after settlement", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p2", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-sess", messageId: "m-sess", body: "Session prompt" });
    await tracker.settle(key, "answered_in_tui");
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask-late", body: "Late ask prompt" });

    assert.equal(disabled.length, 2);
    assert.ok(disabled[1]?.messageId === "m-ask-late" && disabled[1]?.content.includes("✅ Answered in TUI"));
    tracker.dispose();
  });
});

describe("createMirroredPromptTracker #ask-user clearing (#1831)", () => {
  it("falls back to disabling controls in place when mirror delete throws", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
      deleteMessage: async () => {
        throw new Error("Missing Permissions");
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-err", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask", body: "<@123> Approve?", deleteOnSettle: true });

    await tracker.settle(key, "answered");
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0]?.messageId, "m-ask");
    assert.ok(disabled[0]?.content.includes("✅ Answered"));
    tracker.dispose();
  });
});

describe("Session Header Card edge cases from Qodo review (#1828)", () => {
  it("redacts credentials before planning Work Thread tool results", () => {
    const fakeSecret = `ghp_${"Q".repeat(40)}`;
    const plan = planWorkThreadToolResult({
      toolName: "bash",
      output: `token=${fakeSecret}`,
      isError: false,
    }, { env: {} });

    assert.equal(plan.kind, "inline");
    if (plan.kind === "inline") {
      assert.doesNotMatch(plan.text, /ghp_Q+/);
      assert.match(plan.text, /\[REDACTED:GHTOKEN\]/);
    }
  });
});
