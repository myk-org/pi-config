import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { after, describe, it } from "node:test";

import {
  buildPrivateChannelOverwrites,
  createGuildChannelManager,
  DEFAULT_ACTIVE_CATEGORY_NAME,
  DEFAULT_ARCHIVE_CATEGORY_NAME,
  disambiguateChannelName,
  DISCORD_CATEGORY_CHANNEL_LIMIT,
  DISCORD_CHANNEL_NAME_LIMIT,
  DISCORD_TOPIC_LIMIT,
  encodeSessionTopic,
  isPermissionOverwriteError,
  parseSessionTopic,
  planArchivePrune,
  sanitizeChannelSlug,
  shortSessionHash,
  type GuildChannelPort,
  type GuildChannelRecord,
  type PermissionOverwriteSpec,
} from "../../../extensions/pidash/discord-guild-channels.ts";
import type { PersistedGuildChannel } from "../../../extensions/shared/chat/chat-state.ts";

// ── Pure planner tests ───────────────────────────────────────────────────────

describe("sanitizeChannelSlug", () => {
  it("normalizes mixed punctuation into lowercase hyphenated slugs", () => {
    assert.equal(sanitizeChannelSlug("  My Repo__Name!!  "), "my-repo-name");
  });

  it("falls back to pi-session when input has no valid slug characters", () => {
    assert.equal(sanitizeChannelSlug("---___---"), "pi-session");
    assert.equal(sanitizeChannelSlug(""), "pi-session");
  });

  it("caps slug length to 100 characters without leaving a trailing dash", () => {
    const longSlug = sanitizeChannelSlug(`${"a".repeat(99)}-bbb`);
    assert.ok(longSlug.length <= DISCORD_CHANNEL_NAME_LIMIT);
    assert.ok(!longSlug.endsWith("-"));
  });
});

describe("disambiguateChannelName", () => {
  it("keeps the clean base slug when no channel uses it", () => {
    assert.equal(disambiguateChannelName("pi-config", "100:/work/pi-config", []), "pi-config");
  });

  it("appends a deterministic session hash suffix on collision", () => {
    const s2 = "200:/home/user/worktrees/pi-config";
    const first = disambiguateChannelName("pi-config", s2, ["pi-config"]);
    const second = disambiguateChannelName("pi-config", s2, ["pi-config"]);
    assert.equal(first, `pi-config-${shortSessionHash(s2)}`);
    assert.equal(second, first);
  });

  it("keeps disambiguated channel names within Discord's 100-character limit", () => {
    const s2 = "200:/home/user/worktrees/pi-config";
    const longBase = "x".repeat(120);
    const bounded = disambiguateChannelName(longBase, s2, [sanitizeChannelSlug(longBase)]);
    assert.ok(bounded.length <= DISCORD_CHANNEL_NAME_LIMIT);
    assert.ok(bounded.endsWith(`-${shortSessionHash(s2)}`));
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

  it("omits cwd segment when cwd is absent", () => {
    const withoutCwd = encodeSessionTopic("42:/repo", null);
    assert.equal(withoutCwd, "pi-session:42:/repo");
    assert.deepEqual(parseSessionTopic(withoutCwd), { sessionId: "42:/repo", cwd: null });
  });

  it("caps long topics to 1024 characters while preserving sessionId", () => {
    const longCwd = `/${"segment/".repeat(200)}`;
    const capped = encodeSessionTopic("99:/short", longCwd);
    assert.ok(capped.length <= DISCORD_TOPIC_LIMIT);
    assert.equal(parseSessionTopic(capped)?.sessionId, "99:/short");
  });

  it("returns null for unrelated or empty topics", () => {
    assert.equal(parseSessionTopic("ordinary channel topic"), null);
    assert.equal(parseSessionTopic(null), null);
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

  it("returns empty overwrites when allowAll is enabled", () => {
    assert.deepEqual(
      buildPrivateChannelOverwrites({
        guildId: "guild-1",
        botUserId: "bot-9",
        allowedUsers: new Set(["u-1"]),
        allowAll: true,
      }),
      [],
    );
  });

  it("returns empty overwrites when allowedUsers is empty", () => {
    assert.deepEqual(
      buildPrivateChannelOverwrites({
        guildId: "guild-1",
        botUserId: "bot-9",
        allowedUsers: new Set(),
        allowAll: false,
      }),
      [],
    );
  });
});

describe("isPermissionOverwriteError", () => {
  it("detects Discord Missing Permissions errors", () => {
    assert.equal(isPermissionOverwriteError({ code: 50013, message: "Missing Permissions" }), true);
    assert.equal(isPermissionOverwriteError({ status: 403 }), true);
    assert.equal(isPermissionOverwriteError(new Error("Missing ManageRoles permission")), true);
    assert.equal(isPermissionOverwriteError(new Error("Network timeout")), false);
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

  it("reports blocked when category is full of non-Pi channels", () => {
    const nonPiOnly: GuildChannelRecord[] = [
      { id: "200", name: "a", type: "text", parentId: "arch", topic: "manual", createdTimestamp: 1 },
      { id: "201", name: "b", type: "text", parentId: "arch", topic: null, createdTimestamp: 2 },
    ];
    const blocked = planArchivePrune(nonPiOnly, 2, 1);
    assert.equal(blocked.blocked, true);
    assert.deepEqual(blocked.toDelete, []);
  });
});

// ── In-memory GuildChannelPort coordinator tests ─────────────────────────────

function createFakeGuildPort(opts: {
  cleanupMode?: "archive" | "delete" | "keep";
  allowedUsers?: string[];
  allowAll?: boolean;
  initialChannels?: GuildChannelRecord[];
  initialMappings?: Record<string, PersistedGuildChannel>;
  liveSessions?: Set<string>;
  failOverwrites?: boolean;
  failDeleteIds?: Set<string>;
  reconnectGraceMs?: number;
  maxChannelsPerCategory?: number;
} = {}) {
  const channels: GuildChannelRecord[] = [...(opts.initialChannels ?? [])];
  const liveSessions = opts.liveSessions ?? new Set<string>();
  const createdOverwrites: Array<PermissionOverwriteSpec[] | undefined> = [];
  const appliedOverwrites: Array<{ channelId: string; overwrites: PermissionOverwriteSpec[] }> = [];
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
    createTextChannel: async ({ name, parentId, topic, permissionOverwrites }) => {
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
        topic,
        createdTimestamp: ++nowMs,
      };
      channels.push(rec);
      return { ...rec };
    },
    applyChannelOverwrites: async (channelId, overwrites) => {
      appliedOverwrites.push({ channelId, overwrites });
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
  it("auto-creates Pi Sessions category with a private text channel for a top-level session", async () => {
    const fake = createFakeGuildPort({ allowedUsers: ["u1"], liveSessions: new Set(["10:/work/pi-config"]) });
    const mgr = createGuildChannelManager(fake.port);

    const created = await mgr.ensureSessionChannel({
      sessionId: "10:/work/pi-config",
      cwd: "/work/pi-config",
    });

    assert.ok(created);
    assert.equal(created.channelName, "pi-config");
    assert.equal(created.status, "active");
    assert.equal(fake.channels.filter((c) => c.type === "category" && c.name === DEFAULT_ACTIVE_CATEGORY_NAME).length, 1);
    assert.equal(fake.createdOverwrites[0]?.[0]?.deny?.[0], "ViewChannel");
    assert.equal(mgr.sessionIdForChannel(created.channelId), "10:/work/pi-config");
    mgr.dispose();
  });

  it("skips subagentChild sessions without creating channels", async () => {
    const fake = createFakeGuildPort();
    const mgr = createGuildChannelManager(fake.port);

    const res = await mgr.ensureSessionChannel({
      sessionId: "99:/work/sub",
      cwd: "/work/sub",
      subagentChild: true,
    });

    assert.equal(res, null);
    assert.equal(fake.channels.length, 0);
    mgr.dispose();
  });

  it("retries channel creation without overwrites when ManageRoles is missing", async () => {
    const fake = createFakeGuildPort({ failOverwrites: true, allowedUsers: ["u1"] });
    const mgr = createGuildChannelManager(fake.port);

    const created = await mgr.ensureSessionChannel({
      sessionId: "20:/work/repo",
      cwd: "/work/repo",
    });

    assert.ok(created);
    assert.equal(created.channelName, "repo");
    assert.equal(fake.createdOverwrites.length, 2);
    assert.ok((fake.createdOverwrites[0]?.length ?? 0) > 0);
    assert.equal(fake.createdOverwrites[1], undefined);
    assert.ok(fake.warnings.some((w) => /overwrites/i.test(w)));
    mgr.dispose();
  });

  it("re-applies private permission overwrites when reusing an existing channel", async () => {
    const fake = createFakeGuildPort({
      allowedUsers: ["u1"],
      initialChannels: [
        { id: "cat-active", name: DEFAULT_ACTIVE_CATEGORY_NAME, type: "category", parentId: null },
        {
          id: "ch-reused",
          name: "pi-config",
          type: "text",
          parentId: "cat-active",
          topic: "pi-session:41:/work/pi-config | cwd:/work/pi-config",
        },
      ],
      liveSessions: new Set(["41:/work/pi-config"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const reused = await mgr.ensureSessionChannel({
      sessionId: "41:/work/pi-config",
      cwd: "/work/pi-config",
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

  it("assigns distinct channel names when two sessions from the same repo connect concurrently", async () => {
    const fake = createFakeGuildPort();
    const mgr = createGuildChannelManager(fake.port);

    const [r1, r2] = await Promise.all([
      mgr.ensureSessionChannel({ sessionId: "31:/work/same", cwd: "/work/same" }),
      mgr.ensureSessionChannel({ sessionId: "32:/work/same", cwd: "/work/same" }),
    ]);

    assert.ok(r1 && r2);
    assert.notEqual(r1.channelName, r2.channelName);
    assert.equal(r1.channelName, "same");
    assert.equal(r2.channelName, `same-${shortSessionHash("32:/work/same")}`);
    mgr.dispose();
  });

  it("moves a rediscovered archived channel back to the active category on reconcile", async () => {
    const fake = createFakeGuildPort({
      initialChannels: [
        { id: "cat-active", name: DEFAULT_ACTIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "cat-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        {
          id: "ch-existing",
          name: "pi-config",
          type: "text",
          parentId: "cat-arch",
          topic: "pi-session:40:/work/pi-config | cwd:/work/pi-config",
        },
      ],
      liveSessions: new Set(["40:/work/pi-config"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.reconcileActiveSessions([
      { sessionId: "40:/work/pi-config", cwd: "/work/pi-config" },
    ]);

    assert.equal(fake.channels.filter((c) => c.type === "text").length, 1);
    assert.deepEqual(fake.moves, [{ channelId: "ch-existing", parentId: "cat-active" }]);
    assert.equal(mgr.channelIdForSession("40:/work/pi-config"), "ch-existing");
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

  it("schedules cleanup when a session disconnects while its first channel is still being created", async () => {
    const fake = createFakeGuildPort({ cleanupMode: "archive", reconnectGraceMs: 15_000 });
    fake.pauseList();
    const mgr = createGuildChannelManager(fake.port);

    const creating = mgr.ensureSessionChannel({ sessionId: "55:/work/brief", cwd: "/work/brief" });
    mgr.onSessionDisconnected("55:/work/brief");
    fake.resumeList();

    await creating;
    assert.equal(fake.timers.size, 1);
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

  it("prunes oldest archived Pi channel before archiving when archive category hits cap", async () => {
    const fake = createFakeGuildPort({
      cleanupMode: "archive",
      maxChannelsPerCategory: 2,
      initialChannels: [
        { id: "cat-active", name: DEFAULT_ACTIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "cat-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "old-1", name: "old-a", type: "text", parentId: "cat-arch", topic: "pi-session:1:/old-a", createdTimestamp: 10 },
        { id: "old-2", name: "old-b", type: "text", parentId: "cat-arch", topic: "pi-session:2:/old-b", createdTimestamp: 20 },
      ],
      liveSessions: new Set(["60:/work/fresh"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const ch = await mgr.ensureSessionChannel({ sessionId: "60:/work/fresh", cwd: "/work/fresh" });
    assert.ok(ch);

    fake.liveSessions.delete("60:/work/fresh");
    mgr.onSessionDisconnected("60:/work/fresh");
    await fake.fireAllTimers();

    assert.deepEqual(fake.deletedIds, ["old-1"]);
    assert.ok(fake.moves.some((m) => m.channelId === ch.channelId && m.parentId === "cat-arch"));
    assert.equal(mgr.getStatusSnapshot().mappedSessions.find((m) => m.sessionId === "60:/work/fresh")?.status, "archived");
    mgr.dispose();
  });

  it("leaves channel kept when archive prune deletion fails at category cap", async () => {
    const fake = createFakeGuildPort({
      cleanupMode: "archive",
      maxChannelsPerCategory: 2,
      failDeleteIds: new Set(["old-1"]),
      initialChannels: [
        { id: "cat-active", name: DEFAULT_ACTIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "cat-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "old-1", name: "old-a", type: "text", parentId: "cat-arch", topic: "pi-session:1:/old-a", createdTimestamp: 10 },
        { id: "old-2", name: "old-b", type: "text", parentId: "cat-arch", topic: "pi-session:2:/old-b", createdTimestamp: 20 },
      ],
      liveSessions: new Set(["61:/work/full"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const ch = await mgr.ensureSessionChannel({ sessionId: "61:/work/full", cwd: "/work/full" });
    assert.ok(ch);

    fake.liveSessions.delete("61:/work/full");
    mgr.onSessionDisconnected("61:/work/full");
    await fake.fireAllTimers();

    assert.equal(fake.moves.length, 0);
    assert.equal(mgr.getStatusSnapshot().mappedSessions.find((m) => m.sessionId === "61:/work/full")?.status, "kept");
    mgr.dispose();
  });

  it("deletes session channel after grace window in delete cleanup mode", async () => {
    const delFake = createFakeGuildPort({ cleanupMode: "delete", liveSessions: new Set(["70:/del"]) });
    const delMgr = createGuildChannelManager(delFake.port);
    const delCh = await delMgr.ensureSessionChannel({ sessionId: "70:/del", cwd: "/del" });
    assert.ok(delCh);
    delFake.liveSessions.delete("70:/del");
    delMgr.onSessionDisconnected("70:/del");
    await delFake.fireAllTimers();
    assert.deepEqual(delFake.deletedIds, [delCh.channelId]);
    assert.equal(delMgr.sessionIdForChannel(delCh.channelId), null);
    delMgr.dispose();
  });

  it("retains channel mapping when deleteChannel fails transiently", async () => {
    const failIds = new Set<string>();
    const fake = createFakeGuildPort({ cleanupMode: "delete", failDeleteIds: failIds, liveSessions: new Set(["72:/del-err"]) });
    const mgr = createGuildChannelManager(fake.port);
    const ch = await mgr.ensureSessionChannel({ sessionId: "72:/del-err", cwd: "/del-err" });
    assert.ok(ch);
    failIds.add(ch.channelId);

    fake.liveSessions.delete("72:/del-err");
    mgr.onSessionDisconnected("72:/del-err");
    await fake.fireAllTimers();

    assert.equal(mgr.sessionIdForChannel(ch.channelId), "72:/del-err");
    assert.equal(mgr.getStatusSnapshot().mappedSessions[0]?.status, "kept");
    mgr.dispose();
  });

  it("marks channel kept immediately in keep cleanup mode", async () => {
    const keepFake = createFakeGuildPort({ cleanupMode: "keep", liveSessions: new Set(["71:/keep"]) });
    const keepMgr = createGuildChannelManager(keepFake.port);
    const keepCh = await keepMgr.ensureSessionChannel({ sessionId: "71:/keep", cwd: "/keep" });
    assert.ok(keepCh);
    keepFake.liveSessions.delete("71:/keep");
    keepMgr.onSessionDisconnected("71:/keep");
    assert.equal(keepFake.timers.size, 0);
    assert.equal(keepFake.deletedIds.length, 0);
    assert.equal(keepMgr.getStatusSnapshot().mappedSessions[0]?.status, "kept");
    keepMgr.dispose();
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

    const res = await mgr.cleanupArchived();
    assert.equal(res.deleted, 1);
    assert.equal(res.failed, 0);
    assert.deepEqual(res.channelNames, ["done-1"]);
    assert.deepEqual(fake.deletedIds, ["ch-arch-1"]);
    mgr.dispose();
  });
});

// ── End-to-end bot wiring in dedicated guild mode ────────────────────────────

describe("setupDiscordBot dedicated guild channel mode wiring", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-guild-bot-"));
  const savedEnv = { ...process.env };

  after(() => {
    Object.assign(process.env, savedEnv);
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("direct-routes prompts, streaming, interactive approvals, and server-pinned /cleanup in guild mode", async () => {
    const require_ = createRequire(import.meta.url);
    const discordJsPath = require_.resolve("discord.js");
    const previousCache = (require_.cache as any)[discordJsPath];

    const sentByChannel = new Map<string, Array<{ content?: string; components?: any[] }>>();
    const guildChannelsMap = new Map<string, any>();
    let seq = 500;

    function makeChannelObj(data: { id: string; name: string; type: number; parentId?: string | null; topic?: string | null }) {
      const ch: any = {
        id: data.id,
        name: data.name,
        type: data.type,
        parentId: data.parentId ?? null,
        topic: data.topic ?? null,
        guildId: "guild-99",
        createdTimestamp: Date.now() + seq,
        isTextBased: () => data.type === 0,
        send: async (payload: any) => {
          const list = sentByChannel.get(ch.id) ?? [];
          list.push(payload);
          sentByChannel.set(ch.id, list);
          return { id: `msg-${++seq}`, edit: async () => {} };
        },
        sendTyping: async () => {},
        messages: {
          fetch: async () => ({ edit: async () => {} }),
        },
        permissionOverwrites: {
          set: async () => {},
        },
        setParent: async (parentId: string | null) => { ch.parentId = parentId; },
        setTopic: async (topic: string) => { ch.topic = topic; },
        delete: async () => { guildChannelsMap.delete(ch.id); },
      };
      return ch;
    }

    let clientInstance: any = null;
    function anyBuilder(): any {
      return new Proxy({}, { get: (_t, key) => (key === "toJSON" ? () => ({ name: "cmd" }) : () => anyBuilder()) });
    }

    class StubDiscordClient extends EventEmitter {
      user = { id: "bot-99", tag: "pi-bot#0001" };
      guilds = {
        cache: new Map(),
        fetch: async (id: string) => {
          if (id !== "guild-99") throw new Error("Unknown Guild");
          return {
            id: "guild-99",
            channels: {
              fetch: async () => guildChannelsMap,
              create: async (opts: any) => {
                const rec = makeChannelObj({
                  id: `ch-${++seq}`,
                  name: opts.name,
                  type: opts.type,
                  parentId: opts.parent ?? null,
                  topic: opts.topic ?? null,
                });
                guildChannelsMap.set(rec.id, rec);
                return rec;
              },
            },
          };
        },
      };
      channels = {
        fetch: async (id: string) => guildChannelsMap.get(id) ?? null,
      };
      constructor() {
        super();
        clientInstance = this;
      }
      login = async () => {};
      destroy = () => {};
    }

    (require_.cache as any)[discordJsPath] = {
      id: discordJsPath,
      filename: discordJsPath,
      loaded: true,
      exports: new Proxy({}, {
        get: (_t, name) => {
          if (name === "Client") return StubDiscordClient;
          if (name === "ChannelType") return { GuildText: 0, GuildCategory: 4 };
          if (name === "OverwriteType") return { Role: 0, Member: 1 };
          if (name === "PermissionsBitField") return { Flags: { ViewChannel: 1n, SendMessages: 2n, ReadMessageHistory: 4n } };
          if (name === "MessageFlags") return { SuppressNotifications: 4096, IsComponentsV2: 32768, Ephemeral: 64 };
          if (name === "REST") return class { setToken() { return this; } get = async () => []; put = async () => {}; };
          if (name === "Routes") return { applicationCommands: () => "/cmds", applicationGuildCommands: () => "/gcmds" };
          if (name === "GatewayIntentBits" || name === "Partials") {
            return new Proxy({}, { get: (_e, key) => String(key) });
          }
          return class { constructor() { return anyBuilder(); } };
        },
      }),
    };

    try {
      const envFile = path.join(tmp, "discord.env");
      const stateFile = path.join(tmp, "discord-state.json");
      fs.writeFileSync(envFile, "");
      process.env.HOME = tmp;
      process.env.PIDASH_DISCORD_ENV_FILE = envFile;
      process.env.PIDASH_DISCORD_STATE_FILE = stateFile;
      process.env.DISCORD_BOT_TOKEN = "secret-token";
      process.env.DISCORD_ALLOWED_USERS = "allowed-user";
      process.env.DISCORD_ALLOW_ALL = "false";
      process.env.DISCORD_GUILD_ID = "guild-99";
      process.env.DISCORD_CHANNEL_CLEANUP = "archive";

      const { setupDiscordBot } = await import(`../../../extensions/pidash/discord-bot.ts?guild-test=${Date.now()}`);
      const sentToPi: Array<{ sessionId: string; payload: any }> = [];
      const piClients = new Map<string, any>([
        ["101:/work/alpha", {
          session: { sessionId: "101:/work/alpha", cwd: "/work/alpha", active: true, model: "claude" },
          ws: { send: (raw: string) => sentToPi.push({ sessionId: "101:/work/alpha", payload: JSON.parse(raw) }) },
          replaying: false,
        }],
      ]);
      const piEventHooks: Array<(sessionId: string, event: any) => void> = [];

      const handle = setupDiscordBot({
        piClients,
        piEventHooks,
        getActiveSessions: () => [...piClients.values()].map((c) => c.session),
      });

      assert.ok(clientInstance);
      for (const listener of clientInstance.listeners("ready")) {
        await listener(clientInstance);
      }

      const status = handle.getStatus();
      assert.equal(status.enabled, true);
      assert.equal(status.mode, "guild");
      assert.equal(status.guildId, "guild-99");
      assert.equal(status.mappedSessions.length, 1);
      assert.equal(status.mappedSessions[0]?.channelName, "alpha");
      const alphaChannelId = status.mappedSessions[0]!.channelId;

      // Subagent session_connected must NEVER create a channel
      for (const hook of piEventHooks) {
        hook("102:/work/sub", {
          type: "session_connected",
          session: { sessionId: "102:/work/sub", cwd: "/work/sub", subagentChild: true },
        });
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(handle.getStatus().mappedSessions.length, 1);

      // Streaming tool announcement reaches #alpha even with 0 watched users
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", { type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } });
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.ok((sentByChannel.get(alphaChannelId) ?? []).some((m) => String(m.content).includes("bash")));

      // Unauthorized user message in #alpha is rejected fail-closed
      const unauthReplies: string[] = [];
      for (const listener of clientInstance.listeners("messageCreate")) {
        await listener({
          id: "m-unauth",
          author: { id: "intruder", bot: false },
          channelId: alphaChannelId,
          guildId: "guild-99",
          content: "rm -rf /",
          attachments: new Map(),
          reply: async (text: string) => unauthReplies.push(text),
        });
      }
      assert.equal(sentToPi.length, 0);
      assert.equal(unauthReplies[0], "Not authorized.");

      // Authorized user message in #alpha routes directly without /watch
      for (const listener of clientInstance.listeners("messageCreate")) {
        await listener({
          id: "m-auth",
          author: { id: "allowed-user", bot: false },
          channelId: alphaChannelId,
          guildId: "guild-99",
          content: "run tests please",
          attachments: new Map(),
          reply: async () => {},
        });
      }
      assert.equal(sentToPi.length, 1);
      assert.equal(sentToPi[0]?.payload.type, "prompt");
      assert.equal(sentToPi[0]?.payload.text, "run tests please");

      // Interactive ask_user prompt delivers to #alpha and can be answered by button click
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", {
          type: "extension_ui_request",
          id: "req-1",
          method: "confirm",
          title: "Deploy?",
        });
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.ok((sentByChannel.get(alphaChannelId) ?? []).some((m) => String(m.content).includes("Deploy?")));

      const buttonAcks: string[] = [];
      for (const listener of clientInstance.listeners("interactionCreate")) {
        await listener({
          user: { id: "allowed-user", username: "alice" },
          guildId: "guild-99",
          channelId: alphaChannelId,
          customId: "answer:req-1:yes",
          isButton: () => true,
          isStringSelectMenu: () => false,
          isRepliable: () => true,
          update: async (p: any) => buttonAcks.push(String(p.content)),
        });
      }
      assert.ok(sentToPi.some((s) => s.payload.type === "extension_ui_response" && s.payload.id === "req-1" && s.payload.confirmed === true));
      assert.equal(buttonAcks[0], "Answer sent.");

      // /cleanup in another guild is rejected (strictly pinned to DISCORD_GUILD_ID)
      const wrongGuildReplies: string[] = [];
      for (const listener of clientInstance.listeners("interactionCreate")) {
        await listener({
          user: { id: "allowed-user", username: "alice" },
          guildId: "other-guild",
          channelId: "other-ch",
          commandName: "cleanup",
          isChatInputCommand: () => true,
          isRepliable: () => true,
          reply: async (p: any) => wrongGuildReplies.push(String(p.content)),
        });
      }
      assert.match(wrongGuildReplies[0] ?? "", /configured Pi Discord server/);

      // /cleanup invoked from a DM (guildId === null) is also rejected
      const dmCleanupReplies: string[] = [];
      for (const listener of clientInstance.listeners("interactionCreate")) {
        await listener({
          user: { id: "allowed-user", username: "alice" },
          guildId: null,
          channelId: "dm-ch",
          commandName: "cleanup",
          isChatInputCommand: () => true,
          isRepliable: () => true,
          reply: async (p: any) => dmCleanupReplies.push(String(p.content)),
        });
      }
      assert.match(dmCleanupReplies[0] ?? "", /configured Pi Discord server/);
    } finally {
      if (previousCache) (require_.cache as any)[discordJsPath] = previousCache;
      else delete (require_.cache as any)[discordJsPath];
    }
  });
});
