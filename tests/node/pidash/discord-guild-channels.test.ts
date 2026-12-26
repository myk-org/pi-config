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
  createMirroredPromptTracker,
  createTurnReactionTracker,
  createTurnWorkThreadManager,
  DEFAULT_ACTIVE_CATEGORY_NAME,
  DEFAULT_ARCHIVE_CATEGORY_NAME,
  DEFAULT_ASK_CHANNEL_NAME,
  DEFAULT_ASK_CHANNEL_TOPIC,
  DEFAULT_PR_CHANNEL_NAME,
  DEFAULT_PR_CHANNEL_TOPIC,
  DEFAULT_WORK_STARTER_TEXT,
  deriveProjectName,
  deriveSessionChannelBaseName,
  disambiguateChannelName,
  DISCORD_CATEGORY_CHANNEL_LIMIT,
  DISCORD_CHANNEL_NAME_LIMIT,
  DISCORD_TOPIC_LIMIT,
  encodeSessionTopic,
  extractMentionUserIds,
  formatAskUserMirrorBody,
  formatBackfillMessages,
  formatSessionHeaderCard,
  formatSettledPromptBody,
  formatSubagentThreadName,
  formatWorkStarterDone,
  formatWorkThreadName,
  formatWorkThreadThinking,
  isAskChannelTopic,
  isPermissionOverwriteError,
  isPrChannelTopic,
  isWorkThreadName,
  planWorkThreadToolResult,
  parseSessionTopic,
  planArchivePrune,
  planCategoryPositions,
  planSessionChannelPositions,
  REACTION_ABORT,
  REACTION_ERROR,
  REACTION_SUCCESS,
  REACTION_WORKING,
  sanitizeChannelSlug,
  sessionHeaderFingerprint,
  shortSessionHash,
  shouldSkipSubagentThread,
  type GuildChannelPort,
  type GuildChannelRecord,
  type PermissionOverwriteSpec,
  type SessionBackfillTurn,
  type SessionHeaderCardPayload,
} from "../../../extensions/pidash/discord-guild-channels.ts";
import {
  buildDiffEmbed,
  buildErrorEmbed,
  buildPromptEmbed,
  buildSessionHeaderEmbed,
  buildStatusEmbed,
  computeContextPercent,
  DISCORD_EMBED_COLORS,
  formatDiscordTimestamp,
  splitPromptForEmbed,
} from "../../../extensions/pidash/discord-format.ts";
import type {
  PersistedGuildAskChannel,
  PersistedGuildChannel,
  PersistedGuildPrChannel,
  PersistedGuildSubagent,
} from "../../../extensions/shared/chat/chat-state.ts";

// ── Pure planner tests ───────────────────────────────────────────────────────

describe("deriveProjectName", () => {
  it("uses projectRoot basename when present", () => {
    assert.equal(
      deriveProjectName({
        sessionId: "1:/home/user/git/pi-config/.worktrees/wt-1",
        cwd: "/home/user/git/pi-config/.worktrees/wt-1",
        projectRoot: "/home/user/git/pi-config",
      }),
      "pi-config",
    );
  });

  it("uses the last __ segment of projectSlug or comsProject for Podman sandbox peers", () => {
    assert.equal(
      deriveProjectName({
        sessionId: "2:/home/user/.pi/sandboxes/pi-peer-home__user__git__pi-config-pr-1807/workspace",
        cwd: "/home/user/.pi/sandboxes/pi-peer-home__user__git__pi-config-pr-1807/workspace",
        comsProject: "home__user__git__pi-config",
        comsName: "pr-1807-cwd-boundary",
        supervisedPeer: true,
      }),
      "pi-config",
    );
  });

  it("strips .worktrees suffix from cwd when projectRoot and slugs are absent", () => {
    assert.equal(
      deriveProjectName({
        sessionId: "3:/home/user/git/example-repo/.worktrees/fix-bug",
        cwd: "/home/user/git/example-repo/.worktrees/fix-bug",
      }),
      "example-repo",
    );
  });

  it("never returns workspace for an unattributed Podman sandbox path", () => {
    assert.equal(
      deriveProjectName({
        sessionId: "4:/home/user/.pi/sandboxes/pi-peer-foo/workspace",
        cwd: "/home/user/.pi/sandboxes/pi-peer-foo/workspace",
      }),
      DEFAULT_ACTIVE_CATEGORY_NAME,
    );
  });
});

describe("deriveSessionChannelBaseName", () => {
  it("uses supervised COMS peer cname instead of sandbox workspace", () => {
    assert.equal(
      deriveSessionChannelBaseName(
        {
          sessionId: "1:/home/user/.pi/sandboxes/pi-peer-foo/workspace",
          cwd: "/home/user/.pi/sandboxes/pi-peer-foo/workspace",
          name: "I had to start new session error",
          comsProject: "home__user__git__pi-config",
          comsName: "pr-1807-cwd-boundary",
          supervisedPeer: true,
        },
        "pi-config",
      ),
      "pr-1807-cwd-boundary",
    );
  });

  it("strips the trailing 8-hex hash when extracting peer cname from an exact project-slug containerName", () => {
    assert.equal(
      deriveSessionChannelBaseName(
        {
          sessionId: "2b:/home/user/.pi/sandboxes/pi-peer-home__user__git__pi-config-worker-12345678/workspace",
          cwd: "/home/user/.pi/sandboxes/pi-peer-home__user__git__pi-config-worker-12345678/workspace",
          comsProject: "home__user__git__pi-config",
          containerName: "pi-peer-home__user__git__pi-config-worker-12345678",
          supervisedPeer: true,
        },
        "pi-config",
      ),
      "worker",
    );
  });

  it("extracts peer cname from Podman containerName when comsName is missing", () => {
    assert.equal(
      deriveSessionChannelBaseName(
        {
          sessionId: "2:/home/user/.pi/sandboxes/pi-peer-home__user__git__pi-config-pr-1808/workspace",
          cwd: "/home/user/.pi/sandboxes/pi-peer-home__user__git__pi-config-pr-1808/workspace",
          comsProject: "home__user__git__pi-config",
          containerName: "pi-peer-home__user__git__pi-config-pr-1808-always-codemode",
          supervisedPeer: true,
        },
        "pi-config",
      ),
      "pr-1808-always-codemode",
    );
  });

  it("uses the worktree directory name for linked worktree sessions", () => {
    assert.equal(
      deriveSessionChannelBaseName(
        {
          sessionId: "3:/home/user/git/pi-config/.worktrees/issue-1810-discord-server-channels",
          cwd: "/home/user/git/pi-config/.worktrees/issue-1810-discord-server-channels",
          name: "Some long first prompt text that must never be a channel name",
          gitBranch: "feat/issue-1810-discord-server-channels",
        },
        "pi-config",
      ),
      "issue-1810-discord-server-channels",
    );
  });

  it("uses projectName or comsName for main repo sessions and ignores gitBranch and prompt text", () => {
    assert.equal(
      deriveSessionChannelBaseName(
        {
          sessionId: "4:/home/user/git/pi-config",
          cwd: "/home/user/git/pi-config",
          name: "I had to start new session error error message",
          comsName: "pi-config",
          gitBranch: "stage",
        },
        "pi-config",
      ),
      "pi-config",
    );
  });

  it("uses projectName when comsName and gitBranch are absent on a main repo session", () => {
    assert.equal(
      deriveSessionChannelBaseName(
        {
          sessionId: "5:/home/user/git/example-repo",
          cwd: "/home/user/git/example-repo",
          name: "check whats need to be tested last release",
          gitBranch: "main",
        },
        "example-repo",
      ),
      "example-repo",
    );
  });
});

describe("session header card and history backfill helpers", () => {
  it("formats a concise Session Header card with project, branch, model, cwd, and state", () => {
    const header = formatSessionHeaderCard(
      { cwd: "/git/pi-config", gitBranch: "stage", model: "gemini-4-neon", working: true },
      "pi-config",
    );
    assert.ok(header.includes("**pi-config**"));
    assert.ok(header.includes("working"));
    assert.ok(header.includes("`stage`"));
    assert.ok(header.includes("`gemini-4-neon`"));
    assert.ok(header.includes("`/git/pi-config`"));
  });

  it("formats only the last 10 user/assistant turns into Discord-safe 2000-char chunks", () => {
    const turns: SessionBackfillTurn[] = Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: `turn-${i + 1} ${"x".repeat(250)}`,
    }));
    const chunks = formatBackfillMessages(turns, 10);
    const joined = chunks.join("\n\n");
    assert.equal(joined.includes("turn-1 "), false);
    assert.equal(joined.includes("turn-4 "), false);
    assert.equal(joined.includes("turn-5 "), true);
    assert.equal(joined.includes("turn-14 "), true);
    assert.ok(chunks.every((c) => c.length <= 2000));
  });

  it("identifies background Dream workers for subagent thread exclusion", () => {
    assert.equal(shouldSkipSubagentThread({ subagentName: "Dream", subagentAgent: "worker" }), true);
    assert.equal(shouldSkipSubagentThread({ subagentName: "dream consolidation", subagentAgent: "worker" }), true);
    assert.equal(shouldSkipSubagentThread({ subagentName: "check", subagentAgent: "dream" }), true);
    assert.equal(shouldSkipSubagentThread({ subagentName: "Push fixes", subagentAgent: "docs-fetcher", disablePidash: true }), true);
    assert.equal(shouldSkipSubagentThread({ subagentName: "Push fixes", subagentAgent: "docs-fetcher" }), false);
  });
});

describe("PiDash 1:1 sidebar ordering planners", () => {
  it("plans alphabetical category position updates only for out-of-order categories", () => {
    const updates = planCategoryPositions([
      { id: "c-root", name: "sample-repo", position: 0 },
      { id: "c-app", name: "example-app-main", position: 1 },
      { id: "c-pi", name: "pi-config", position: 2 },
    ]);
    assert.deepEqual(updates, [
      { channelId: "c-app", position: 0 },
      { channelId: "c-pi", position: 1 },
      { channelId: "c-root", position: 2 },
    ]);

    const alreadyOrdered = planCategoryPositions([
      { id: "c-app", name: "example-app-main", position: 0 },
      { id: "c-pi", name: "pi-config", position: 1 },
      { id: "c-root", name: "sample-repo", position: 2 },
    ]);
    assert.deepEqual(alreadyOrdered, []);
  });

  it("plans main session first followed by peers alphabetically inside a project category", () => {
    const updates = planSessionChannelPositions([
      { id: "ch-peer-b", name: "pr-1810-discord-channels", position: 0, isPeerOrWorktree: true },
      { id: "ch-peer-a", name: "pr-1807-cwd-boundary", position: 1, isPeerOrWorktree: true },
      { id: "ch-main", name: "pi-config", position: 2, isPeerOrWorktree: false },
    ]);
    // ch-peer-a is already at target index 1, so only out-of-order channels emit updates
    assert.deepEqual(updates, [
      { channelId: "ch-main", position: 0 },
      { channelId: "ch-peer-b", position: 2 },
    ]);
  });
});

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

  it("formats Work Thread names within 100 characters", () => {
    assert.equal(formatWorkThreadName("Check PR 1812\n  CI status"), "Work: Check PR 1812 CI status");
    assert.ok(formatWorkThreadName("x".repeat(200)).length <= 100);
    assert.match(formatWorkThreadName("", new Date(2026, 11, 16, 8, 7)), /^Work · 08:07$/);
    assert.equal(formatWorkStarterDone(1), "⚙️ Done (1 tool call)");
    assert.equal(formatWorkStarterDone(4), "⚙️ Done (4 tool calls)");
  });

  it("creates no Work Thread for a turn with zero tool calls", async () => {
    const h = makeWorkHarness();
    h.manager.recordAnchor("s1", "ch-1", "msg-1", "Say hello");
    await h.manager.finishTurn("s1");

    assert.equal(h.startedFromMessage.length, 0);
    assert.equal(h.startedWithStarter.length, 0);
    assert.equal(h.editedMessages.length, 0);
  });

  it("lazily attaches one Work Thread to the prompt message on the first tool call", async () => {
    const h = makeWorkHarness();
    h.manager.recordAnchor("s1", "ch-1", "msg-1", "Fix discord tests");

    await Promise.all([
      h.manager.postToolLine("s1", "ch-1", "🔧 **read** — `a.ts`"),
      h.manager.postToolLine("s1", "ch-1", "🔧 **bash** — `npm test`"),
    ]);

    assert.equal(h.startedFromMessage.length, 1);
    assert.equal(h.startedFromMessage[0]?.messageId, "msg-1");
    assert.equal(h.startedFromMessage[0]?.name, "Work: Fix discord tests");
    assert.equal(h.channelMessages.length, 0);
    assert.equal(h.threadMessages.length, 2);
    assert.equal(h.manager.isWorkThread("wt-1"), true);
  });

  it("uses a starter message when no anchor exists and updates it on finishTurn", async () => {
    const h = makeWorkHarness();
    await h.manager.postToolLine("s1", "ch-1", "🔧 **read** — `a.ts`");
    await h.manager.postToolLine("s1", "ch-1", "🔧 **edit** — `a.ts`");
    await h.manager.finishTurn("s1");

    assert.equal(h.startedWithStarter.length, 1);
    assert.equal(h.startedWithStarter[0]?.starterText, DEFAULT_WORK_STARTER_TEXT);
    assert.deepEqual(h.editedMessages, [
      { channelId: "ch-1", messageId: "starter-1", text: "⚙️ Done (2 tool calls)" },
    ]);
  });

  it("starts a fresh Work Thread on the next turn after finishTurn", async () => {
    const h = makeWorkHarness();
    h.manager.recordAnchor("s1", "ch-1", "msg-1", "Turn 1");
    await h.manager.postToolLine("s1", "ch-1", "🔧 **read** — `a.ts`");
    await h.manager.finishTurn("s1");

    h.manager.recordAnchor("s1", "ch-1", "msg-2", "Turn 2");
    await h.manager.postToolLine("s1", "ch-1", "🔧 **bash** — `pytest`");

    assert.equal(h.startedFromMessage.length, 2);
    assert.equal(h.startedFromMessage[0]?.threadId, "wt-1");
    assert.equal(h.startedFromMessage[1]?.threadId, "wt-2");
    assert.equal(h.threadMessages[0]?.threadId, "wt-1");
    assert.equal(h.threadMessages[1]?.threadId, "wt-2");
  });

  it("falls back to inline channel posts when Work Thread creation fails", async () => {
    const h = makeWorkHarness({ failFromMessage: true, failStarter: true });
    h.manager.recordAnchor("s1", "ch-1", "msg-1", "Run check");
    await h.manager.postToolLine("s1", "ch-1", "🔧 **bash** — `npm test`");
    await h.manager.postToolLine("s1", "ch-1", "🔧 **read** — `log.txt`");

    assert.equal(h.threadMessages.length, 0);
    assert.equal(h.channelMessages.length, 2);
  });

  it("finalizes a starter message even when thread posts fail inline", async () => {
    const edited: Array<{ channelId: string; messageId: string; text: string }> = [];
    const inline: string[] = [];
    const manager = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-1" }),
      sendStarterAndStartThread: async () => ({ messageId: "starter-1", threadId: "wt-1" }),
      sendThreadMessage: async () => { throw new Error("thread send failed"); },
      sendChannelMessage: async (_ch, text) => { inline.push(text); },
      editChannelMessage: async (channelId, messageId, text) => {
        edited.push({ channelId, messageId, text });
        return true;
      },
    });

    await manager.postToolLine("s1", "ch-1", "🔧 **bash** — `ls`", 0);
    await manager.finishTurn("s1", 0);

    assert.deepEqual(inline, ["🔧 **bash** — `ls`"]);
    assert.deepEqual(edited, [{ channelId: "ch-1", messageId: "starter-1", text: "⚙️ Done" }]);
  });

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

  it("does not bind a channel that is deleted while it is being reused", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-demo", name: "demo", type: "category", parentId: null },
      { id: "ch-old", name: "demo", type: "text", parentId: "cat-demo", topic: null },
    ];
    channels[1]!.topic = encodeSessionTopic("s1", "/work/other");
    let created: () => void = () => {};
    const replaced = new Promise<void>((resolve) => { created = resolve; });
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
      setChannelTopic: async () => {
        channels.splice(1, 1);
        manager.onChannelGone("ch-old");
      },
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      isSessionLive: () => true,
      onChannelBound: (_sid, channelId) => {
        assert.notEqual(channelId, "ch-old");
        created();
      },
    });
    assert.equal(await manager.ensureSessionChannel({ sessionId: "s1", cwd: "/work/demo", projectRoot: "/work/demo" }), null);
    await replaced;
    assert.equal(manager.channelIdForSession("s1"), "ch-new");
    manager.dispose();
  });

  it("retries empty channel backfill after an earlier silent send failure", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
      { id: "ch-empty", name: "pi-config", type: "text", parentId: "cat-pi", topic: encodeSessionTopic("s-bf", "/work/pi-config") },
    ];
    let attempts = 0;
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
      getRecentSessionMessages: () => [{ role: "user", text: "hi" }],
      sendSilentChannelMessage: async (_ch, text) => {
        attempts += 1;
        if (attempts === 1) return false;
        delivered.push(text);
        return true;
      },
      isSessionLive: () => true,
    });

    const desc = { sessionId: "s-bf", cwd: "/work/pi-config", projectRoot: "/work/pi-config" };
    await manager.ensureSessionChannel(desc);
    assert.equal(delivered.length, 0);

    await manager.ensureSessionChannel(desc);
    assert.equal(delivered.length, 2);
    manager.dispose();
  });

  it("disables a delayed prompt message whose settled entry was already pruned", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const tracker = createMirroredPromptTracker({
      maxSettled: 1,
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
    });

    const k1 = tracker.register({ sessionId: "s1", promptId: "p1", ttlMs: 0 });
    await tracker.settle(k1, "answered");
    const k2 = tracker.register({ sessionId: "s2", promptId: "p2", ttlMs: 0 });
    await tracker.settle(k2, "answered");

    // k1 was evicted by maxSettled=1; a late in-flight message for k1 must still be disabled
    await tracker.attachMessage(k1, { channelId: "ch-ask", messageId: "m-late", body: "Approve?" });
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0]?.messageId, "m-late");
    tracker.dispose();
  });

  it("extracts sorted deduplicated valid snowflake IDs for #ask-user mentions", () => {
    assert.deepEqual(
      extractMentionUserIds(["222222222222222222", "not-a-snowflake", "111111111111111111", " 222222222222222222 ", ""]),
      ["111111111111111111", "222222222222222222"],
    );
  });

  it("prefixes #ask-user mirror body with <@userId> mentions", () => {
    const text = formatAskUserMirrorBody({
      projectName: "pi-config",
      channelName: "pi-config",
      sessionChannelId: "999",
      mentionUserIds: ["222", "111"],
      body: "Approve?",
    });
    assert.equal(text, "<@111> <@222> **[pi-config / #pi-config]** <#999>\nApprove?");
  });

  it("omits <@userId> mentions when no valid user IDs are provided", () => {
    const text = formatAskUserMirrorBody({
      projectName: "pi-config",
      channelName: "pi-config",
      sessionChannelId: "999",
      mentionUserIds: ["invalid-id"],
      body: "Approve?",
    });
    assert.equal(text, "**[pi-config / #pi-config]** <#999>\nApprove?");
  });

  it("finalizes starter message when clearSession disconnects an in-progress turn", async () => {
    const edited: Array<{ channelId: string; messageId: string; text: string }> = [];
    const manager = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-1" }),
      sendStarterAndStartThread: async () => ({ messageId: "starter-1", threadId: "wt-1" }),
      sendThreadMessage: async () => {},
      sendChannelMessage: async () => {},
      editChannelMessage: async (channelId, messageId, text) => {
        edited.push({ channelId, messageId, text });
        return true;
      },
    });

    await manager.postToolLine("s1", "ch-1", "🔧 **bash** — `ls`", 0);
    manager.clearSession("s1");
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(edited, [{ channelId: "ch-1", messageId: "starter-1", text: "⚙️ Done (1 tool call)" }]);
  });

  it("resumes failed backfill history chunks without duplicating an already-sent header", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
      { id: "ch-partial", name: "pi-config", type: "text", parentId: "cat-pi", topic: encodeSessionTopic("s-part", "/work/pi-config") },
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
      getRecentSessionMessages: () => [{ role: "user", text: "turn one" }],
      sendSilentChannelMessage: async (_ch, text) => {
        calls += 1;
        // Header succeeds on attempt 1, history chunk fails on attempt 1, then succeeds on attempt 2
        if (calls === 2) return false;
        delivered.push(text);
        return true;
      },
      isSessionLive: () => true,
    });

    const desc = { sessionId: "s-part", cwd: "/work/pi-config", projectRoot: "/work/pi-config" };
    await manager.ensureSessionChannel(desc);
    assert.equal(delivered.length, 1);

    await manager.ensureSessionChannel(desc);
    assert.equal(delivered.length, 2);
    assert.match(delivered[1] ?? "", /turn one/);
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

  it("identifies Work Thread names without matching watch thread names", () => {
    assert.equal(isWorkThreadName("Work: Fix discord tests"), true);
    assert.equal(isWorkThreadName("Work · 09:05"), true);
    assert.equal(isWorkThreadName("pi · alpha"), false);
    assert.equal(isWorkThreadName("Workshop discussion"), false);
  });

  it("sweeps persisted archived mappings and an already-empty Pi Archive category on delete-mode startup", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-archive", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
      { id: "ch-stale-archived", name: "pr-1807-cwd-boundary", type: "text", parentId: "cat-archive", topic: null },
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
      deleteChannel: async (id) => {
        deleted.push(id);
        const idx = channels.findIndex((c) => c.id === id);
        if (idx >= 0) channels.splice(idx, 1);
      },
      isSessionLive: () => false,
      initialMappings: {
        "dead-peer-1": {
          channelId: "ch-stale-archived",
          channelName: "pr-1807-cwd-boundary",
          guildId: "g1",
          cwd: "/work/pi-config",
          projectName: "pi-config",
          categoryId: "cat-archive",
          status: "archived",
          updatedAt: 1,
        },
      },
    });

    await manager.reconcileActiveSessions([]);

    assert.deepEqual(deleted, ["ch-stale-archived", "cat-archive"]);
    assert.equal(manager.getStatusSnapshot().archiveCategoryId, null);
    assert.equal(manager.getMappings()["dead-peer-1"], undefined);
    manager.dispose();
  });
});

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
  it("auto-creates a per-project category with a project-named private text channel at position 0", async () => {
    const fake = createFakeGuildPort({ allowedUsers: ["u1"], liveSessions: new Set(["10:/work/pi-config"]) });
    const mgr = createGuildChannelManager(fake.port);

    const created = await mgr.ensureSessionChannel({
      sessionId: "10:/work/pi-config",
      cwd: "/work/pi-config",
      projectRoot: "/work/pi-config",
      name: "first user prompt must be ignored",
      gitBranch: "stage",
    });

    assert.ok(created);
    assert.equal(created.channelName, "pi-config");
    assert.equal(created.projectName, "pi-config");
    assert.equal(created.status, "active");
    const cat = fake.channels.find((c) => c.type === "category" && c.name === "pi-config");
    const ch = fake.channels.find((c) => c.id === created.channelId);
    assert.ok(cat);
    assert.equal(created.categoryId, cat.id);
    assert.equal(ch?.position, 0);
    assert.equal(fake.createdOverwrites[0]?.[0]?.deny?.[0], "ViewChannel");
    assert.equal(mgr.sessionIdForChannel(created.channelId), "10:/work/pi-config");
    mgr.dispose();
  });

  it("shows in the category and the header card that a session is remote", async () => {
    const sessionId = "20:/work/pi-config";
    const fake = createFakeGuildPort({ liveSessions: new Set([sessionId]) });
    const mgr = createGuildChannelManager(fake.port);
    const session = { sessionId, cwd: "/work/pi-config", projectRoot: "/work/pi-config" };
    const local = await mgr.ensureSessionChannel(session);
    // The hub learns the machine while the session runs.
    const remote = { ...session, remote: true, machine: "Build-Host" };
    await mgr.updateSessionHeaderCard(remote);
    const channel = fake.channels.find((c) => c.id === local?.channelId);
    const category = () => fake.channels.find((c) => c.id === channel?.parentId)?.name;
    for (let i = 0; i < 50 && category() !== "pi-config [remote]"; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([category(), channel?.name], ["pi-config [remote]", "pi-config"]);
    const again = await mgr.ensureSessionChannel({ ...session, sessionId: "22:/work/pi-config" });
    assert.equal(fake.channels.find((c) => c.id === again?.categoryId)?.name, "pi-config", "the local one stays in its own category");
    const long = await mgr.ensureSessionChannel({ ...remote, sessionId: "21:/work/long", projectRoot: `/work/${"x".repeat(120)}` });
    assert.match(fake.channels.find((c) => c.id === long?.categoryId)!.name, /^x{91} \[remote\]$/);
    mgr.dispose();
    const fixed = createGuildChannelManager({ ...createFakeGuildPort({ liveSessions: new Set([sessionId]) }).port, createCategory: async () => { throw new Error("no permission"); } });
    assert.equal((await fixed.ensureSessionChannel(remote))?.channelName, "pi-config-remote-build-host", "without the category the name says it");
    fixed.dispose();
    assert.match(buildSessionHeaderEmbed({ projectName: "pi-config", state: "idle", remote: true, machine: "build-host" }).title!, /pi-config · 🌐 remote \(build-host\) — Idle/);
  });

  it("backfills silent Session Header and last 10 turns on a newly created channel", async () => {
    const fake = createFakeGuildPort({
      liveSessions: new Set(["10:/work/pi-config"]),
      recentMessages: {
        "10:/work/pi-config": [
          { role: "user", text: "Check tests" },
          { role: "assistant", text: "All tests pass." },
        ],
      },
    });
    const mgr = createGuildChannelManager(fake.port);

    const created = await mgr.ensureSessionChannel({
      sessionId: "10:/work/pi-config",
      cwd: "/work/pi-config",
      projectRoot: "/work/pi-config",
      gitBranch: "stage",
      model: "gemini-4-neon",
    });

    assert.ok(created);
    const msgs = fake.silentMessages.filter((m) => m.channelId === created.channelId);
    assert.equal(msgs.length, 2);
    assert.ok(msgs[0]?.text.includes("`stage`"));
    assert.ok(msgs[1]?.text.includes("**You:** Check tests"));
    assert.ok(msgs[1]?.text.includes("**Assistant:** All tests pass."));
    mgr.dispose();
  });

  it("skips backfill on restart when a reused session channel already has messages", async () => {
    const fake = createFakeGuildPort({
      initialChannels: [
        { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
        { id: "ch-existing", name: "pi-config", type: "text", parentId: "cat-pi", position: 0, topic: "pi-session:10:/work/pi-config | cwd:/work/pi-config" },
      ],
      nonEmptyChannelIds: new Set(["ch-existing"]),
      liveSessions: new Set(["10:/work/pi-config"]),
      recentMessages: {
        "10:/work/pi-config": [{ role: "user", text: "Already posted" }],
      },
    });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.ensureSessionChannel({
      sessionId: "10:/work/pi-config",
      cwd: "/work/pi-config",
      projectRoot: "/work/pi-config",
      gitBranch: "main",
    });

    assert.equal(fake.silentMessages.length, 0);
    mgr.dispose();
  });

  it("sweeps leftover archived session channels and empty default Pi Archive on delete-mode startup", async () => {
    const fake = createFakeGuildPort({
      cleanupMode: "delete",
      initialChannels: [
        { id: "cat-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "ch-dead", name: "old-peer", type: "text", parentId: "cat-arch", topic: "pi-session:99:/dead | cwd:/dead" },
      ],
      liveSessions: new Set(),
    });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.reconcileActiveSessions([]);

    assert.equal(fake.deletedIds.includes("ch-dead"), true);
    assert.equal(fake.deletedIds.includes("cat-arch"), true);
    mgr.dispose();
  });

  it("preserves explicit DISCORD_ARCHIVE_CATEGORY_ID during delete-mode startup sweep", async () => {
    const fake = createFakeGuildPort({
      cleanupMode: "delete",
      archiveCategoryId: "cat-explicit-arch",
      initialChannels: [
        { id: "cat-explicit-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "ch-dead", name: "old-peer", type: "text", parentId: "cat-explicit-arch", topic: "pi-session:99:/dead | cwd:/dead" },
      ],
      liveSessions: new Set(),
    });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.reconcileActiveSessions([]);

    assert.equal(fake.deletedIds.includes("ch-dead"), true);
    assert.equal(fake.deletedIds.includes("cat-explicit-arch"), false);
    mgr.dispose();
  });

  it("groups main, worktree, and Podman COMS peer sessions under one shared project category", async () => {
    const fake = createFakeGuildPort({
      liveSessions: new Set(["1:/git/pi-config", "2:/git/pi-config/.worktrees/wt-a", "3:/sandboxes/p/workspace"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const main = await mgr.ensureSessionChannel({
      sessionId: "1:/git/pi-config",
      cwd: "/git/pi-config",
      projectRoot: "/git/pi-config",
      gitBranch: "main",
    });
    const wt = await mgr.ensureSessionChannel({
      sessionId: "2:/git/pi-config/.worktrees/wt-a",
      cwd: "/git/pi-config/.worktrees/wt-a",
      projectRoot: "/git/pi-config",
      gitBranch: "feat/wt-a",
    });
    const peer = await mgr.ensureSessionChannel({
      sessionId: "3:/sandboxes/p/workspace",
      cwd: "/sandboxes/p/workspace",
      comsProject: "home__user__git__pi-config",
      comsName: "pr-1807-cwd-boundary",
      supervisedPeer: true,
    });

    assert.ok(main && wt && peer);
    assert.equal(main.channelName, "pi-config");
    assert.equal(wt.channelName, "wt-a");
    assert.equal(peer.channelName, "pr-1807-cwd-boundary");
    assert.equal(main.categoryId, wt.categoryId);
    assert.equal(main.categoryId, peer.categoryId);
    assert.equal(fake.channels.filter((c) => c.type === "category" && c.name === "pi-config").length, 1);
    mgr.dispose();
  });

  it("keeps all active sessions in the single explicit DISCORD_CATEGORY_ID override", async () => {
    const fake = createFakeGuildPort({
      activeCategoryId: "cat-explicit",
      initialChannels: [
        { id: "cat-explicit", name: "My Custom Category", type: "category", parentId: null },
      ],
      liveSessions: new Set(["1:/git/pi-config", "2:/git/example-repo"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const s1 = await mgr.ensureSessionChannel({ sessionId: "1:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    const s2 = await mgr.ensureSessionChannel({ sessionId: "2:/git/example-repo", cwd: "/git/example-repo", gitBranch: "main" });

    assert.equal(s1?.categoryId, "cat-explicit");
    assert.equal(s2?.categoryId, "cat-explicit");
    assert.equal(s1?.channelName, "pi-config");
    assert.equal(s2?.channelName, "example-repo");
    assert.equal(fake.channels.filter((c) => c.type === "category").length, 1);
    mgr.dispose();
  });

  it("cleans up an empty auto-created project category after its last channel is archived", async () => {
    const fake = createFakeGuildPort({
      cleanupMode: "archive",
      reconnectGraceMs: 0,
      liveSessions: new Set(["80:/git/example-repo"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const ch = await mgr.ensureSessionChannel({
      sessionId: "80:/git/example-repo",
      cwd: "/git/example-repo",
      projectRoot: "/git/example-repo",
      gitBranch: "main",
    });
    assert.ok(ch?.categoryId);
    const projectCatId = ch.categoryId;

    fake.liveSessions.delete("80:/git/example-repo");
    mgr.onSessionDisconnected("80:/git/example-repo");
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(fake.deletedIds.includes(projectCatId));
    assert.equal(fake.channels.some((c) => c.id === projectCatId), false);
    mgr.dispose();
  });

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

  it("re-homes and renames a legacy flat-category prompt-named channel into its project category", async () => {
    const fake = createFakeGuildPort({
      initialChannels: [
        { id: "cat-legacy", name: DEFAULT_ACTIVE_CATEGORY_NAME, type: "category", parentId: null },
        {
          id: "ch-bad",
          name: "i-had-to-start-new-session-error",
          type: "text",
          parentId: "cat-legacy",
          topic: "pi-session:90:/git/pi-config | cwd:/git/pi-config",
        },
      ],
      liveSessions: new Set(["90:/git/pi-config"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.reconcileActiveSessions([
      {
        sessionId: "90:/git/pi-config",
        cwd: "/git/pi-config",
        projectRoot: "/git/pi-config",
        gitBranch: "main",
        name: "I had to start new session error",
      },
    ]);

    const projectCat = fake.channels.find((c) => c.type === "category" && c.name === "pi-config");
    assert.ok(projectCat);
    assert.deepEqual(fake.moves, [{ channelId: "ch-bad", parentId: projectCat.id }]);
    assert.deepEqual(fake.renames, [{ channelId: "ch-bad", name: "pi-config" }]);
    assert.ok(fake.deletedIds.includes("cat-legacy"));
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
      gitBranch: "main",
    });

    assert.ok(created);
    assert.equal(created.channelName, "repo");
    assert.equal(created.projectName, "repo");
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

  it("assigns distinct channel names when two sessions from the same repo connect concurrently", async () => {
    const fake = createFakeGuildPort();
    const mgr = createGuildChannelManager(fake.port);

    const [r1, r2] = await Promise.all([
      mgr.ensureSessionChannel({ sessionId: "31:/work/same", cwd: "/work/same", gitBranch: "main" }),
      mgr.ensureSessionChannel({ sessionId: "32:/work/same", cwd: "/work/same", gitBranch: "main" }),
    ]);

    assert.ok(r1 && r2);
    assert.notEqual(r1.channelName, r2.channelName);
    assert.equal(r1.channelName, "same");
    assert.equal(r2.channelName, `same-${shortSessionHash("32:/work/same")}`);
    mgr.dispose();
  });

  it("moves a rediscovered archived channel back to its project category on reconcile", async () => {
    const fake = createFakeGuildPort({
      initialChannels: [
        { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
        { id: "cat-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        {
          id: "ch-existing",
          name: "main",
          type: "text",
          parentId: "cat-arch",
          topic: "pi-session:40:/work/pi-config | cwd:/work/pi-config",
        },
        { id: "ch-ask", name: DEFAULT_ASK_CHANNEL_NAME, type: "text", parentId: null, topic: DEFAULT_ASK_CHANNEL_TOPIC },
        { id: "ch-pr", name: DEFAULT_PR_CHANNEL_NAME, type: "text", parentId: null, position: 1, topic: DEFAULT_PR_CHANNEL_TOPIC },
      ],
      liveSessions: new Set(["40:/work/pi-config"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.reconcileActiveSessions([
      { sessionId: "40:/work/pi-config", cwd: "/work/pi-config", gitBranch: "main" },
    ]);

    assert.equal(fake.channels.filter((c) => c.type === "text" && c.id !== "ch-ask" && c.id !== "ch-pr").length, 1);
    assert.deepEqual(fake.moves, [{ channelId: "ch-existing", parentId: "cat-pi" }]);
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

  it("creates a channel only for a new session that stays", async () => {
    const fake = createFakeGuildPort({ cleanupMode: "delete", liveSessions: new Set(["70:/work/brief", "71:/work/stays"]) });
    const mgr = createGuildChannelManager(fake.port);

    mgr.onSessionConnected({ sessionId: "70:/work/brief", cwd: "/work/brief" });
    mgr.onSessionConnected({ sessionId: "71:/work/stays", cwd: "/work/stays" });
    mgr.onSessionDisconnected("70:/work/brief");
    assert.equal(mgr.channelIdForSession("71:/work/stays"), null);
    await fake.fireAllTimers();

    assert.deepEqual(Object.keys(mgr.getMappings()), ["71:/work/stays"]);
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

  it("preserves mid-flight disconnect cleanup when a stale ensureSessionChannel call arrives for a dead session", async () => {
    const fake = createFakeGuildPort({ cleanupMode: "archive", reconnectGraceMs: 15_000, liveSessions: new Set(["57:/work/race"]) });
    fake.pauseList();
    const mgr = createGuildChannelManager(fake.port);

    const creating = mgr.ensureSessionChannel({ sessionId: "57:/work/race", cwd: "/work/race", gitBranch: "main" });
    fake.liveSessions.delete("57:/work/race");
    mgr.onSessionDisconnected("57:/work/race");
    // Stale reconcile call while session is no longer live must not clear the pending disconnect
    const staleJoin = mgr.ensureSessionChannel({ sessionId: "57:/work/race", cwd: "/work/race", gitBranch: "main" });
    fake.resumeList();

    await Promise.all([creating, staleJoin]);
    assert.equal(fake.timers.size, 1);
    mgr.dispose();
  });

  it("applies updated peer descriptor after an in-flight channel creation finishes", async () => {
    const fake = createFakeGuildPort({ liveSessions: new Set(["58:/work/pi-config"]) });
    fake.pauseList();
    const mgr = createGuildChannelManager(fake.port);

    const first = mgr.ensureSessionChannel({
      sessionId: "58:/work/pi-config",
      cwd: "/work/pi-config",
      projectRoot: "/work/pi-config",
      gitBranch: "main",
    });
    // update_info arrives mid-creation with supervised peer cname
    const second = mgr.ensureSessionChannel({
      sessionId: "58:/work/pi-config",
      cwd: "/work/pi-config",
      projectRoot: "/work/pi-config",
      comsName: "pr-1810-peer",
      supervisedPeer: true,
      gitBranch: "main",
    });
    fake.resumeList();

    await Promise.all([first, second]);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(fake.renames.some((r) => r.name === "pr-1810-peer"));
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

    assert.equal(fake.deletedIds.includes("old-1"), true);
    assert.equal(fake.deletedIds.includes("old-2"), false);
    assert.equal(fake.deletedIds.includes(ch.channelId), false);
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
    assert.deepEqual(delFake.deletedIds, [delCh.channelId, delCh.categoryId]);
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
  it("formats subagent thread names as agent middot displayName within 100 chars", () => {
    assert.equal(
      formatSubagentThreadName({ subagentAgent: "docs-fetcher", subagentName: "Push fixes" }),
      "docs-fetcher · Push fixes",
    );
    assert.equal(
      formatSubagentThreadName({ subagentAgent: "worker", subagentName: "worker" }),
      "worker",
    );
    const long = formatSubagentThreadName({ subagentAgent: "test-runner", subagentName: "x".repeat(120) });
    assert.ok(long.length <= DISCORD_CHANNEL_NAME_LIMIT);
  });

  it("creates a public subagent thread under its parent session channel and streams progress", async () => {
    const fake = createFakeGuildPort({ liveSessions: new Set(["10:/git/pi-config"]) });
    const mgr = createGuildChannelManager(fake.port);

    const parent = await mgr.ensureSessionChannel({
      sessionId: "10:/git/pi-config",
      cwd: "/git/pi-config",
      projectRoot: "/git/pi-config",
      gitBranch: "main",
    });
    assert.ok(parent);

    const sub = await mgr.ensureSubagentThread({
      sessionId: "sub-1",
      parentSessionId: "10:/git/pi-config",
      subagentAgent: "docs-fetcher",
      subagentName: "Push fixes",
    });
    assert.ok(sub?.threadId);
    assert.equal(sub.parentChannelId, parent.channelId);
    assert.equal(sub.threadName, "docs-fetcher · Push fixes");
    assert.equal(mgr.isSubagentThread(sub.threadId), true);

    await mgr.forwardSubagentProgress("sub-1", "🔧 **bash** — `git push`");
    assert.deepEqual(fake.sentMessages, [{ channelId: sub.threadId, text: "🔧 **bash** — `git push`" }]);
    mgr.dispose();
  });

  it("auto-archives the subagent thread when the subagent completes", async () => {
    const fake = createFakeGuildPort({ liveSessions: new Set(["10:/git/pi-config"]) });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.ensureSessionChannel({ sessionId: "10:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    const sub = await mgr.ensureSubagentThread({
      sessionId: "sub-2",
      parentSessionId: "10:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Status digest",
    });
    assert.ok(sub?.threadId);

    await mgr.onSubagentRemoved("sub-2");
    assert.deepEqual(fake.archivedThreads, [sub.threadId]);
    assert.equal(mgr.getStatusSnapshot().mappedSubagents[0]?.status, "archived");
    assert.equal(mgr.isSubagentThread(sub.threadId), true);
    mgr.dispose();
  });

  it("falls back to compact parent channel start/finish lines when Create Public Threads is denied", async () => {
    const fake = createFakeGuildPort({
      failPublicThread: true,
      liveSessions: new Set(["10:/git/pi-config"]),
    });
    const mgr = createGuildChannelManager(fake.port);

    const parent = await mgr.ensureSessionChannel({ sessionId: "10:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    assert.ok(parent);

    const sub = await mgr.ensureSubagentThread({
      sessionId: "sub-3",
      parentSessionId: "10:/git/pi-config",
      subagentAgent: "test-runner",
      subagentName: "unit tests",
    });
    assert.equal(sub?.status, "fallback");
    assert.equal(sub?.threadId, null);
    assert.equal(fake.warnings.length, 1);

    // Intermediate progress does not spam the parent channel in fallback mode
    await mgr.forwardSubagentProgress("sub-3", "🔧 **bash** — `npm test`");
    await mgr.onSubagentRemoved("sub-3");

    assert.equal(fake.sentMessages.length, 2);
    assert.match(fake.sentMessages[0]?.text ?? "", /started/);
    assert.match(fake.sentMessages[1]?.text ?? "", /finished/);
    mgr.dispose();
  });

  it("queues a subagent that connects before its parent channel exists and creates its thread once parent binds", async () => {
    const fake = createFakeGuildPort({ liveSessions: new Set(["11:/git/pi-config"]) });
    const mgr = createGuildChannelManager(fake.port);

    const early = await mgr.ensureSubagentThread({
      sessionId: "sub-early",
      parentSessionId: "11:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Early child",
    });
    assert.equal(early, null);

    const parent = await mgr.ensureSessionChannel({ sessionId: "11:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    assert.ok(parent);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(fake.createdThreads.length, 1);
    assert.equal(fake.createdThreads[0]?.parentChannelId, parent.channelId);
    assert.equal(fake.createdThreads[0]?.threadName, "worker · Early child");
    mgr.dispose();
  });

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

  it("unarchives a subagent thread and resumes progress when the child reconnects", async () => {
    const fake = createFakeGuildPort({ liveSessions: new Set(["13:/git/pi-config"]) });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.ensureSessionChannel({ sessionId: "13:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    const sub = await mgr.ensureSubagentThread({
      sessionId: "sub-reconn",
      parentSessionId: "13:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Reconnect test",
    });
    assert.ok(sub?.threadId);

    await mgr.onSubagentRemoved("sub-reconn");
    assert.equal(mgr.getStatusSnapshot().mappedSubagents[0]?.status, "archived");

    const resumed = await mgr.ensureSubagentThread({
      sessionId: "sub-reconn",
      parentSessionId: "13:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Reconnect test",
    });
    assert.equal(resumed?.status, "active");
    assert.deepEqual(fake.unarchivedThreads, [sub.threadId]);

    await mgr.forwardSubagentProgress("sub-reconn", "🔧 **bash** — `echo back`");
    assert.ok(fake.sentMessages.some((m) => m.channelId === sub.threadId && m.text.includes("echo back")));
    mgr.dispose();
  });

  it("recreates the subagent thread when unarchiving a deleted thread fails on reconnect", async () => {
    const fake = createFakeGuildPort({ liveSessions: new Set(["14:/git/pi-config"]) });
    fake.port.unarchiveThread = async () => {
      throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
    };
    const mgr = createGuildChannelManager(fake.port);

    await mgr.ensureSessionChannel({ sessionId: "14:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    const first = await mgr.ensureSubagentThread({
      sessionId: "sub-deleted",
      parentSessionId: "14:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Deleted thread test",
    });
    assert.ok(first?.threadId);

    await mgr.onSubagentRemoved("sub-deleted");

    const recreated = await mgr.ensureSubagentThread({
      sessionId: "sub-deleted",
      parentSessionId: "14:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Deleted thread test",
    });
    assert.ok(recreated?.threadId);
    assert.notEqual(recreated.threadId, first.threadId);
    assert.equal(recreated.status, "active");
    assert.equal(mgr.isSubagentThread(first.threadId), false);
    assert.equal(mgr.isSubagentThread(recreated.threadId), true);
    mgr.dispose();
  });

  it("aborts in-flight subagent removal when the child reconnects mid-archive", async () => {
    const fake = createFakeGuildPort({ liveSessions: new Set(["15:/git/pi-config"]) });
    let entered = false;
    let markArchiveEntered: () => void = () => {};
    const archiveEntered = new Promise<void>((resolve) => {
      markArchiveEntered = () => {
        entered = true;
        resolve();
      };
    });
    let releaseArchive: () => void = () => {};
    fake.port.archiveThread = async () => {
      markArchiveEntered();
      await new Promise<void>((resolve) => { releaseArchive = resolve; });
    };
    const mgr = createGuildChannelManager(fake.port);

    await mgr.ensureSessionChannel({ sessionId: "15:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    const sub = await mgr.ensureSubagentThread({
      sessionId: "sub-race",
      parentSessionId: "15:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Race test",
    });
    assert.ok(sub?.threadId);

    const removing = mgr.onSubagentRemoved("sub-race");
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        archiveEntered,
        removing.then(() => {
          if (!entered) {
            throw new Error("onSubagentRemoved completed before entering archiveThread");
          }
        }),
        new Promise<never>((_resolve, reject) => {
          waitTimer = setTimeout(() => reject(new Error("timed out waiting for archiveThread")), 2000);
        }),
      ]);
      const reconnecting = mgr.ensureSubagentThread({
        sessionId: "sub-race",
        parentSessionId: "15:/git/pi-config",
        subagentAgent: "worker",
        subagentName: "Race test",
      });
      releaseArchive();
      await Promise.all([removing, reconnecting]);
    } finally {
      if (waitTimer !== undefined) clearTimeout(waitTimer);
      releaseArchive();
    }

    assert.equal(mgr.getStatusSnapshot().mappedSubagents.find((s) => s.sessionId === "sub-race")?.status, "active");
    await mgr.forwardSubagentProgress("sub-race", "🔧 **bash** — `still alive`");
    assert.ok(fake.sentMessages.some((m) => m.channelId === sub.threadId && m.text.includes("still alive")));
    mgr.dispose();
  });
  it("skips creating a thread for background Dream subagent workers", async () => {
    const fake = createFakeGuildPort({ liveSessions: new Set(["16:/git/pi-config"]) });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.ensureSessionChannel({ sessionId: "16:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    const dream = await mgr.ensureSubagentThread({
      sessionId: "sub-dream",
      parentSessionId: "16:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Dream",
    });

    assert.equal(dream, null);
    assert.equal(fake.createdThreads.length, 0);
    mgr.dispose();
  });
});

describe("dedicated #ask-user channel (#1813)", () => {
  it("recognizes pi-ask-user topic marker", () => {
    assert.equal(isAskChannelTopic(DEFAULT_ASK_CHANNEL_TOPIC), true);
    assert.equal(isAskChannelTopic("pi-ask-user"), true);
    assert.equal(isAskChannelTopic("pi-session:1:/repo | cwd:/repo"), false);
    assert.equal(isAskChannelTopic(null), false);
  });

  it("formats mirrored prompt body with project name, channel name, and jump link", () => {
    const body = formatAskUserMirrorBody({
      projectName: "pi-config",
      channelName: "main",
      sessionChannelId: "ch-42",
      body: "Approve command?",
    });
    assert.equal(body, "**[pi-config / #main]** <#ch-42>\nApprove command?");
  });

  it("formats mirrored prompt body cleanly on cold start without a session channel", () => {
    const body = formatAskUserMirrorBody({
      projectName: "pi-config",
      channelName: null,
      sessionChannelId: null,
      body: "Approve command?",
    });
    assert.equal(body, "**[pi-config]**\nApprove command?");
  });

  it("caps settled prompt body within Discord's 2000-character limit", () => {
    const settled = formatSettledPromptBody("x".repeat(2050), "answered");
    assert.ok(settled.length <= 2000);
    assert.ok(settled.endsWith("\n\n✅ Answered"));
  });

  it("auto-creates a private #ask-user channel with pi-ask-user topic on ensureAskChannel", async () => {
    const fake = createFakeGuildPort({ allowedUsers: ["u1"] });
    const mgr = createGuildChannelManager(fake.port);

    const ask = await mgr.ensureAskChannel();
    assert.ok(ask);
    assert.equal(ask.channelName, DEFAULT_ASK_CHANNEL_NAME);
    assert.equal(mgr.getAskChannelId(), ask.channelId);
    assert.equal(mgr.isAskChannel(ask.channelId), true);
    assert.equal(fake.createdOverwrites[0]?.[0]?.deny?.[0], "ViewChannel");
    const created = fake.channels.find((c) => c.id === ask.channelId);
    assert.equal(created?.parentId, null);
    assert.equal(isAskChannelTopic(created?.topic), true);
    mgr.dispose();
  });

  it("reuses existing #ask-user channel by topic marker on restart without duplicating", async () => {
    const fake = createFakeGuildPort({
      allowedUsers: ["u1"],
      initialChannels: [
        { id: "ch-ask-existing", name: "ask-user", type: "text", parentId: null, topic: DEFAULT_ASK_CHANNEL_TOPIC },
      ],
    });
    const mgr = createGuildChannelManager(fake.port);

    const ask = await mgr.ensureAskChannel();
    assert.equal(ask?.channelId, "ch-ask-existing");
    assert.equal(fake.channels.filter((c) => c.type === "text").length, 1);
    assert.equal(fake.appliedOverwrites[0]?.channelId, "ch-ask-existing");
    assert.equal(fake.appliedOverwrites[0]?.overwrites[0]?.deny?.[0], "ViewChannel");
    mgr.dispose();
  });

  it("reuses explicit DISCORD_ASK_CHANNEL_ID override with private overwrites", async () => {
    const fake = createFakeGuildPort({
      askChannelId: "ch-custom-ask",
      allowedUsers: ["u1"],
      initialChannels: [
        { id: "ch-custom-ask", name: "approvals", type: "text", parentId: null, topic: "My custom topic" },
      ],
    });
    const mgr = createGuildChannelManager(fake.port);

    const ask = await mgr.ensureAskChannel();
    assert.equal(ask?.channelId, "ch-custom-ask");
    assert.equal(ask?.channelName, "approvals");
    assert.equal(fake.appliedOverwrites[0]?.channelId, "ch-custom-ask");
    mgr.dispose();
  });

  it("excludes #ask-user from archive category pruning", () => {
    const channels: GuildChannelRecord[] = [
      { id: "ch-ask", name: "ask-user", type: "text", parentId: "cat-arch", topic: DEFAULT_ASK_CHANNEL_TOPIC, createdTimestamp: 1 },
      { id: "ch-old", name: "old", type: "text", parentId: "cat-arch", topic: "pi-session:1:/old", createdTimestamp: 2 },
    ];
    const prune = planArchivePrune(channels, 2, 1);
    assert.deepEqual(prune.toDelete.map((c) => c.id), ["ch-old"]);
  });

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
  it("auto-creates private #pr-ready at position 1 with pi-pr-ready topic", async () => {
    const fake = createFakeGuildPort({ allowedUsers: ["u1"] });
    const mgr = createGuildChannelManager(fake.port);

    const pr = await mgr.ensurePrChannel();
    assert.ok(pr);
    assert.equal(pr.channelName, DEFAULT_PR_CHANNEL_NAME);
    assert.equal(mgr.getPrChannelId(), pr.channelId);
    assert.equal(mgr.isPrChannel(pr.channelId), true);
    assert.equal(fake.createdOverwrites[0]?.[0]?.deny?.[0], "ViewChannel");
    const created = fake.channels.find((c) => c.id === pr.channelId);
    assert.equal(created?.parentId, null);
    assert.equal(created?.position, 1);
    assert.equal(isPrChannelTopic(created?.topic), true);
    mgr.dispose();
  });

  it("reuses existing #pr-ready channel by topic marker across restarts", async () => {
    const fake = createFakeGuildPort({
      allowedUsers: ["u1"],
      initialChannels: [
        { id: "ch-pr-existing", name: "pr-ready", type: "text", parentId: null, position: 1, topic: DEFAULT_PR_CHANNEL_TOPIC },
      ],
    });
    const mgr = createGuildChannelManager(fake.port);

    const pr = await mgr.ensurePrChannel();
    assert.equal(pr?.channelId, "ch-pr-existing");
    assert.equal(fake.channels.filter((c) => c.type === "text").length, 1);
    assert.equal(fake.appliedOverwrites[0]?.channelId, "ch-pr-existing");
    mgr.dispose();
  });

  it("reuses explicit DISCORD_PR_CHANNEL_ID override", async () => {
    const fake = createFakeGuildPort({
      prChannelId: "ch-custom-pr",
      allowedUsers: ["u1"],
      initialChannels: [
        { id: "ch-custom-pr", name: "merge-queue", type: "text", parentId: null, position: 1, topic: "Custom topic" },
      ],
    });
    const mgr = createGuildChannelManager(fake.port);

    const pr = await mgr.ensurePrChannel();
    assert.equal(pr?.channelId, "ch-custom-pr");
    assert.equal(pr?.channelName, "merge-queue");
    mgr.dispose();
  });

  it("ignores explicit DISCORD_PR_CHANNEL_ID when it points to a session channel or #ask-user", async () => {
    const fake = createFakeGuildPort({
      prChannelId: "ch-session",
      allowedUsers: ["u1"],
      initialChannels: [
        { id: "ch-session", name: "pi-config", type: "text", parentId: null, topic: "pi-session:1:/repo" },
        { id: "ch-ask", name: "ask-user", type: "text", parentId: null, topic: DEFAULT_ASK_CHANNEL_TOPIC },
      ],
    });
    const mgr = createGuildChannelManager(fake.port);

    const pr = await mgr.ensurePrChannel();
    assert.ok(pr);
    assert.notEqual(pr.channelId, "ch-session");
    assert.equal(mgr.isPrChannel("ch-session"), false);
    assert.equal(mgr.isPrChannel("ch-ask"), false);
    mgr.dispose();
  });

  it("retries creating #pr-ready without overwrites when ManageRoles returns 50013", async () => {
    const fake = createFakeGuildPort({
      allowedUsers: ["u1"],
      failOverwrites: true,
    });
    const mgr = createGuildChannelManager(fake.port);

    const pr = await mgr.ensurePrChannel();
    assert.ok(pr);
    assert.equal(pr.channelName, DEFAULT_PR_CHANNEL_NAME);
    assert.equal(fake.channels.length, 1);
    assert.ok(fake.warnings.some((w) => w.includes("#pr-ready creation with private overwrites failed")));
    mgr.dispose();
  });

  it("still returns existing #pr-ready when applyChannelOverwrites throws 50013", async () => {
    const fake = createFakeGuildPort({
      allowedUsers: ["u1"],
      failApplyOverwrites: true,
      initialChannels: [
        { id: "ch-pr-existing", name: "pr-ready", type: "text", parentId: null, position: 1, topic: DEFAULT_PR_CHANNEL_TOPIC },
      ],
    });
    const mgr = createGuildChannelManager(fake.port);

    const pr = await mgr.ensurePrChannel();
    assert.equal(pr?.channelId, "ch-pr-existing");
    assert.ok(fake.warnings.some((w) => w.includes("#pr-ready overwrite enforcement failed")));
    mgr.dispose();
  });

  it("skips creating #pr-ready when prAlertsEnabled is false", async () => {
    const fake = createFakeGuildPort({ prAlertsEnabled: false });
    const mgr = createGuildChannelManager(fake.port);

    const pr = await mgr.ensurePrChannel();
    assert.equal(pr, null);
    assert.equal(mgr.getPrChannelId(), null);
    assert.equal(fake.channels.length, 0);
    mgr.dispose();
  });

  it("excludes #pr-ready from archive category pruning", () => {
    const channels: GuildChannelRecord[] = [
      { id: "ch-pr", name: "pr-ready", type: "text", parentId: "cat-arch", topic: DEFAULT_PR_CHANNEL_TOPIC, createdTimestamp: 1 },
      { id: "ch-old", name: "old", type: "text", parentId: "cat-arch", topic: "pi-session:1:/old", createdTimestamp: 2 },
    ];
    const prune = planArchivePrune(channels, 2, 1);
    assert.deepEqual(prune.toDelete.map((c) => c.id), ["ch-old"]);
  });

  it("preserves #pr-ready during /cleanup", async () => {
    const fake = createFakeGuildPort({
      initialChannels: [
        { id: "cat-arch", name: DEFAULT_ARCHIVE_CATEGORY_NAME, type: "category", parentId: null },
        { id: "ch-pr", name: "pr-ready", type: "text", parentId: "cat-arch", topic: DEFAULT_PR_CHANNEL_TOPIC, createdTimestamp: 1 },
        { id: "ch-old", name: "old", type: "text", parentId: "cat-arch", topic: "pi-session:1:/old", createdTimestamp: 2 },
      ],
    });
    const mgr = createGuildChannelManager(fake.port);
    const cleaned = await mgr.cleanupArchived();
    assert.equal(cleaned.deleted, 1);
    assert.equal(fake.deletedIds.includes("ch-pr"), false);
    mgr.dispose();
  });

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

  it("expires pending mirrored prompts when the TTL timer fires", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    let onTimer: (() => void) | null = null;
    let expiredCallbackFired = false;
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
      setTimer: (fn) => {
        onTimer = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });

    const key = tracker.register({
      sessionId: "s1",
      promptId: "p3",
      ttlMs: 5_000,
      onExpire: () => { expiredCallbackFired = true; },
    });
    await tracker.attachMessage(key, { channelId: "ch-sess", messageId: "m-1", body: "Q" });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-2", body: "Ask Q" });

    (onTimer as (() => void) | null)?.();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(expiredCallbackFired, true);
    assert.equal(disabled.length, 2);
    assert.ok(disabled.every((d) => d.content.includes("⏱ Expired")));
    tracker.dispose();
  });
});

describe("createMirroredPromptTracker #ask-user clearing (#1831)", () => {
  it("deletes deleteOnSettle mirror on TUI settlement while keeping session message edited", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const deleted: Array<{ channelId: string; messageId: string }> = [];
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
      deleteMessage: async (channelId, messageId) => {
        deleted.push({ channelId, messageId });
        return true;
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-tui", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-sess", messageId: "m-sess", body: "Approve deploy?", deleteOnSettle: false });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask", body: "<@123> Approve deploy?", deleteOnSettle: true });

    const count = await tracker.settleForSession("s1", "p-tui", "answered_in_tui");
    assert.equal(count, 1);
    assert.deepEqual(deleted, [{ channelId: "ch-ask", messageId: "m-ask" }]);
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0]?.channelId, "ch-sess");
    assert.equal(disabled[0]?.messageId, "m-sess");
    assert.ok(disabled[0]?.content.includes("✅ Answered in TUI"));
    tracker.dispose();
  });

  it("awaits waitBeforeDelete ack before deleting #ask-user mirror", async () => {
    const events: string[] = [];
    let releaseAck!: () => void;
    const ackPromise = new Promise<void>((resolve) => {
      releaseAck = () => {
        events.push("ack-complete");
        resolve();
      };
    });

    const tracker = createMirroredPromptTracker({
      disableMessage: async (_channelId, messageId) => {
        events.push(`edit:${messageId}`);
      },
      deleteMessage: async (_channelId, messageId) => {
        events.push(`delete:${messageId}`);
        return true;
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-ack", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-sess", messageId: "m-sess", body: "Deploy?", deleteOnSettle: false });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask", body: "<@123> Deploy?", deleteOnSettle: true });

    const settlePromise = tracker.settle(key, "answered", { waitBeforeDelete: ackPromise });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.includes("delete:m-ask"), false, "must not delete mirror before ack finishes");

    releaseAck();
    await settlePromise;
    assert.ok(events.indexOf("ack-complete") < events.indexOf("delete:m-ask"));
    assert.ok(events.includes("edit:m-sess"));
    tracker.dispose();
  });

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

  it("falls back to disabling controls in place when mirror delete returns false", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
      deleteMessage: async () => false,
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-false", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask", body: "<@123> Approve?", deleteOnSettle: true });

    await tracker.settle(key, "cancelled");
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0]?.messageId, "m-ask");
    assert.ok(disabled[0]?.content.includes("❌ Cancelled"));
    tracker.dispose();
  });

  it("deletes deleteOnSettle mirror on cancel settlement", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const deleted: Array<{ channelId: string; messageId: string }> = [];
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
      deleteMessage: async (channelId, messageId) => {
        deleted.push({ channelId, messageId });
        return true;
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-cancel", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-sess", messageId: "m-sess", body: "Cancel me?", deleteOnSettle: false });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask", body: "<@123> Cancel me?", deleteOnSettle: true });

    await tracker.settle(key, "cancelled");
    assert.deepEqual(deleted, [{ channelId: "ch-ask", messageId: "m-ask" }]);
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0]?.messageId, "m-sess");
    assert.ok(disabled[0]?.content.includes("❌ Cancelled"));
    tracker.dispose();
  });

  it("deletes deleteOnSettle mirror on TTL expiry", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const deleted: Array<{ channelId: string; messageId: string }> = [];
    let onTimer: (() => void) | null = null;
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
      deleteMessage: async (channelId, messageId) => {
        deleted.push({ channelId, messageId });
        return true;
      },
      setTimer: (fn) => {
        onTimer = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-exp", ttlMs: 5_000 });
    await tracker.attachMessage(key, { channelId: "ch-sess", messageId: "m-sess", body: "Expire?", deleteOnSettle: false });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask", body: "<@123> Expire?", deleteOnSettle: true });

    (onTimer as (() => void) | null)?.();
    await new Promise((r) => setTimeout(r, 15));

    assert.deepEqual(deleted, [{ channelId: "ch-ask", messageId: "m-ask" }]);
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0]?.messageId, "m-sess");
    assert.ok(disabled[0]?.content.includes("⏱ Expired"));
    tracker.dispose();
  });

  it("deletes late-arriving deleteOnSettle mirror attached after settlement", async () => {
    const disabled: Array<{ channelId: string; messageId: string; content: string }> = [];
    const deleted: Array<{ channelId: string; messageId: string }> = [];
    const tracker = createMirroredPromptTracker({
      disableMessage: async (channelId, messageId, content) => {
        disabled.push({ channelId, messageId, content });
      },
      deleteMessage: async (channelId, messageId) => {
        deleted.push({ channelId, messageId });
        return true;
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-late", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-sess", messageId: "m-sess", body: "Late?", deleteOnSettle: false });
    await tracker.settle(key, "answered_in_tui");
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask-late", body: "<@123> Late?", deleteOnSettle: true });

    assert.deepEqual(deleted, [{ channelId: "ch-ask", messageId: "m-ask-late" }]);
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0]?.messageId, "m-sess");
    tracker.dispose();
  });

  it("logs warn when deleteMessage throws before falling back to disableMessage", async () => {
    const warnings: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    const disabled: Array<{ messageId: string }> = [];
    const tracker = createMirroredPromptTracker({
      disableMessage: async (_channelId, messageId) => {
        disabled.push({ messageId });
      },
      deleteMessage: async () => {
        throw new Error("Missing Permissions");
      },
      log: {
        debug: () => {},
        info: () => {},
        warn: (msg, ctx) => warnings.push({ msg, ctx }),
        error: () => {},
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-warn", ttlMs: 60_000 });
    await tracker.attachMessage(key, { channelId: "ch-ask", messageId: "m-ask", body: "<@123> Warn?", deleteOnSettle: true });

    await tracker.settle(key, "answered");
    assert.equal(disabled.length, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.msg, /failed to delete mirrored prompt message/i);
    tracker.dispose();
  });

  it("awaits retained waitBeforeDelete ack before deleting a late-arriving mirror", async () => {
    const events: string[] = [];
    let releaseAck!: () => void;
    const ackPromise = new Promise<void>((resolve) => {
      releaseAck = () => {
        events.push("ack-complete");
        resolve();
      };
    });

    const tracker = createMirroredPromptTracker({
      disableMessage: async () => {},
      deleteMessage: async (_channelId, messageId) => {
        events.push(`delete:${messageId}`);
        return true;
      },
    });

    const key = tracker.register({ sessionId: "s1", promptId: "p-late-ack", ttlMs: 60_000 });
    const settlePromise = tracker.settle(key, "answered", { waitBeforeDelete: ackPromise });
    const lateAttachPromise = tracker.attachMessage(key, {
      channelId: "ch-ask",
      messageId: "m-ask-fast-click",
      body: "<@123> Fast click?",
      deleteOnSettle: true,
    });

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.includes("delete:m-ask-fast-click"), false, "late attach must not delete before ack completes");

    releaseAck();
    await Promise.all([settlePromise, lateAttachPromise]);
    assert.deepEqual(events, ["ack-complete", "delete:m-ask-fast-click"]);
    tracker.dispose();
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

    const sentByChannel = new Map<string, Array<{ id: string; content?: string; embeds?: any[]; components?: any[]; allowedMentions?: any; flags?: number }>>();
    const editedMessages: Array<{ channelId: string; messageId: string; content: string; embeds?: any[]; components?: any[]; allowedMentions?: any }> = [];
    const deletedMessages: Array<{ channelId: string; messageId: string }> = [];
    const pinnedMessages: Array<{ channelId: string; messageId: string }> = [];
    const reactionEvents: Array<{ op: "add" | "remove"; channelId: string; messageId: string; emoji: string }> = [];
    const restPuts: Array<{ route: string; body: unknown }> = [];
    const guildChannelsMap = new Map<string, any>();
    let seq = 500;

    function makeChannelObj(data: { id: string; name: string; type: number; parentId?: string | null; topic?: string | null }) {
      const messagesById = new Map<string, any>();
      const registerMessage = (msgId: string) => {
        const msgObj: any = {
          id: msgId,
          pin: async () => {
            pinnedMessages.push({ channelId: ch.id, messageId: msgId });
          },
          react: async (emoji: string) => {
            reactionEvents.push({ op: "add", channelId: ch.id, messageId: msgId, emoji });
          },
          reactions: {
            cache: {
              get: (emoji: string) => ({
                users: {
                  remove: async () => {
                    reactionEvents.push({ op: "remove", channelId: ch.id, messageId: msgId, emoji });
                  },
                },
              }),
            },
          },
          edit: async (patch: any) => {
            editedMessages.push({
              channelId: ch.id,
              messageId: msgId,
              content: String(patch?.content ?? ""),
              embeds: patch?.embeds,
              components: patch?.components,
              allowedMentions: patch?.allowedMentions,
            });
          },
          delete: async () => {
            deletedMessages.push({ channelId: ch.id, messageId: msgId });
            messagesById.delete(msgId);
          },
          startThread: async (opts: any) => {
            const th = makeChannelObj({ id: `thread-${++seq}`, name: opts.name, type: 11, parentId: ch.id });
            th.setArchived = async () => {};
            guildChannelsMap.set(th.id, th);
            return th;
          },
        };
        messagesById.set(msgId, msgObj);
        return msgObj;
      };
      const ch: any = {
        id: data.id,
        name: data.name,
        type: data.type,
        parentId: data.parentId ?? null,
        topic: data.topic ?? null,
        guildId: "guild-99",
        createdTimestamp: Date.now() + seq,
        isTextBased: () => data.type === 0 || data.type === 11,
        send: async (payload: any) => {
          const msgId = `msg-${++seq}`;
          const list = sentByChannel.get(ch.id) ?? [];
          list.push({ id: msgId, ...payload });
          sentByChannel.set(ch.id, list);
          return registerMessage(msgId);
        },
        sendTyping: async () => {},
        messages: {
          fetch: async (id: string) => messagesById.get(id) ?? registerMessage(id),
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
          if (name === "REST") {
            return class {
              setToken() { return this; }
              get = async (route: string) => route === "/cmds" ? [{ name: "board" }, { name: "notify" }] : [];
              put = async (route: string, payload: { body?: unknown }) => { restPuts.push({ route, body: payload?.body }); };
            };
          }
          if (name === "Routes") return { applicationCommands: () => "/cmds", applicationGuildCommands: () => "/gcmds" };
          if (name === "GatewayIntentBits" || name === "Partials") {
            return new Proxy({}, { get: (_e, key) => String(key) });
          }
          return class { constructor() { return anyBuilder(); } };
        },
      }),
    };

    const prevAskDelay = process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    try {
      const envFile = path.join(tmp, "discord.env");
      const stateFile = path.join(tmp, "discord-state.json");
      fs.writeFileSync(envFile, "");
      process.env.HOME = tmp;
      process.env.PIDASH_DISCORD_ENV_FILE = envFile;
      process.env.PIDASH_DISCORD_STATE_FILE = stateFile;
      process.env.DISCORD_BOT_TOKEN = "secret-token";
      process.env.DISCORD_ALLOWED_USERS = "allowed-user,123456789012345678";
      process.env.DISCORD_ALLOW_ALL = "false";
      process.env.DISCORD_GUILD_ID = "guild-99";
      process.env.DISCORD_CHANNEL_CLEANUP = "archive";
      process.env.PI_DISCORD_ASK_DELAY_MINUTES = "0";

      const { setupDiscordBot } = await import(`../../../extensions/pidash/discord-bot.ts?guild-test=${Date.now()}`);
      const { createTestDiscordWsHubBridge } = await import("../helpers/discord-ws-hub-harness.ts");
      const sentToPi: Array<{ sessionId: string; payload: any }> = [];
      const piEventHooks: Array<(sessionId: string, event: any) => void> = [];
      const wsHarness = createTestDiscordWsHubBridge({
        piEventHooks,
        sessions: [{ sessionId: "101:/work/alpha", cwd: "/work/alpha", model: "claude" }],
        onRpc: (rpc) => {
          const sid = rpc.targetSessionId ?? String(rpc.params.sessionId ?? "");
          if (rpc.domain === "runtime" && rpc.method === "prompt") {
            sentToPi.push({ sessionId: sid, payload: { type: "prompt", ...rpc.params } });
          } else if (rpc.domain === "runtime" && rpc.method === "abort") {
            sentToPi.push({ sessionId: sid, payload: { type: "pidash-command", command: "abort", ...rpc.params } });
          } else if (rpc.domain === "runtime" && rpc.method === "uiResponse") {
            sentToPi.push({ sessionId: sid, payload: { ...rpc.params } });
          } else {
            sentToPi.push({ sessionId: sid, payload: { type: "pidash-command", ...rpc.params } });
          }
        },
      });

      const handle = setupDiscordBot({
        wsHub: wsHarness.bridge,
        allowDuplicate: true,
      });
      try {

      assert.ok(clientInstance);
      for (const listener of clientInstance.listeners("ready")) {
        await listener(clientInstance);
      }

      // Stale global slash commands (e.g. legacy /board, /notify) are cleared on startup
      assert.ok(
        restPuts.some((p) => p.route === "/cmds" && Array.isArray(p.body) && p.body.length === 0),
        "expected stale global slash commands to be cleared with PUT []",
      );
      assert.ok(
        restPuts.some((p) => p.route === "/gcmds" && Array.isArray(p.body) && p.body.length > 0),
        "expected guild slash commands to be registered on DISCORD_GUILD_ID",
      );

      const status = handle.getStatus();
      assert.equal(status.enabled, true);
      assert.equal(status.mode, "guild");
      assert.equal(status.guildId, "guild-99");
      assert.equal(status.mappedSessions.length, 1);
      assert.equal(status.mappedSessions[0]?.projectName, "alpha");
      assert.equal(status.mappedSessions[0]?.channelName, "alpha");
      assert.ok(status.mappedSessions[0]?.categoryId);
      assert.ok(status.askChannelId);
      assert.equal(status.askChannelName, "ask-user");
      const alphaChannelId = status.mappedSessions[0]!.channelId;
      const askChannelId = status.askChannelId!;
      const headerMessageId = status.mappedSessions[0]!.headerMessageId;
      assert.ok(headerMessageId, "expected live Session Header Card message ID persisted on status");
      assert.ok(
        pinnedMessages.some((p) => p.channelId === alphaChannelId && p.messageId === headerMessageId),
        "expected Session Header Card to be pinned on channel creation",
      );
      const headerMsg = (sentByChannel.get(alphaChannelId) ?? []).find((m) => m.id === headerMessageId);
      assert.equal(headerMsg?.embeds?.[0]?.color, DISCORD_EMBED_COLORS.idle);
      assert.deepEqual(headerMsg?.components, [], "pinned Session Header Card must be status-only with components: []");

      // Subagent session_connected must NEVER create a channel
      for (const hook of piEventHooks) {
        hook("102:/work/sub", {
          type: "session_connected",
          session: { sessionId: "102:/work/sub", cwd: "/work/sub", subagentChild: true },
        });
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(handle.getStatus().mappedSessions.length, 1);

      // Streaming tool announcement routes into a lazy per-turn Work Thread under #alpha even with 0 watched users
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", { type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } });
      }
      await new Promise((r) => setTimeout(r, 15));
      const workThread = [...guildChannelsMap.values()].find((c) => c.type === 11 && c.parentId === alphaChannelId);
      assert.ok(workThread, "expected lazy per-turn Work Thread under #alpha");
      assert.ok((sentByChannel.get(workThread.id) ?? []).some((m) => String(m.content).includes("bash")));
      assert.ok(!(sentByChannel.get(alphaChannelId) ?? []).some((m) => String(m.content).includes("bash")));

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

      // Authorized user message in #alpha routes directly without /watch and receives ⏳ → ✅ status reactions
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
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sentToPi.length, 1);
      assert.equal(sentToPi[0]?.payload.type, "prompt");
      assert.equal(sentToPi[0]?.payload.text, "run tests please");
      assert.ok(
        reactionEvents.some((r) => r.op === "add" && r.messageId === "m-auth" && r.emoji === REACTION_WORKING),
        "expected ⏳ working reaction on user prompt message",
      );

      // Allowed user reacting 🛑 on active user prompt message immediately aborts; unauthorized user is ignored
      const sendsBeforeAbortReaction = sentToPi.length;
      for (const listener of clientInstance.listeners("messageReactionAdd")) {
        await listener(
          { emoji: { name: REACTION_ABORT }, message: { id: "m-auth", channelId: alphaChannelId, guildId: "guild-99", author: { id: "allowed-user" } } },
          { id: "intruder", bot: false },
        );
      }
      assert.equal(sentToPi.length, sendsBeforeAbortReaction, "unauthorized 🛑 reaction must not abort");
      for (const listener of clientInstance.listeners("messageReactionAdd")) {
        await listener(
          { emoji: { name: REACTION_ABORT }, message: { id: "m-auth", channelId: alphaChannelId, guildId: "guild-99", author: { id: "allowed-user" } } },
          { id: "allowed-user", bot: false },
        );
      }
      assert.equal(sentToPi.at(-1)?.payload.command, "abort", "allowed user 🛑 reaction must abort active turn");

      // Completing turn cleanly swaps ⏳ → ✅
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", { type: "agent_end" });
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        reactionEvents.some((r) => r.op === "remove" && r.messageId === "m-auth" && r.emoji === REACTION_WORKING),
        "expected ⏳ removed on turn end",
      );
      assert.ok(
        reactionEvents.some((r) => r.op === "add" && r.messageId === "m-auth" && r.emoji === REACTION_SUCCESS),
        "expected ✅ added on clean turn completion",
      );

      // Aborted turn (`turn_end` with `stopReason: "aborted"`) swaps ⏳ → ❌ without posting a spurious red error embed
      const errCountBeforeAbort = (sentByChannel.get(alphaChannelId) ?? []).filter(
        (m) => m.embeds?.[0]?.color === DISCORD_EMBED_COLORS.error,
      ).length;
      for (const listener of clientInstance.listeners("messageCreate")) {
        await listener({
          id: "m-aborted",
          author: { id: "allowed-user", bot: false },
          channelId: alphaChannelId,
          guildId: "guild-99",
          content: "long task to abort",
          attachments: new Map(),
          reply: async () => {},
        });
      }
      await new Promise((r) => setTimeout(r, 15));
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", { type: "agent_start" });
        hook("101:/work/alpha", { type: "turn_end", message: { role: "assistant", stopReason: "aborted" } });
        hook("101:/work/alpha", { type: "agent_end" });
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        reactionEvents.some((r) => r.op === "add" && r.messageId === "m-aborted" && r.emoji === REACTION_ERROR),
        "expected ❌ added on aborted turn",
      );
      assert.equal(
        reactionEvents.some((r) => r.op === "add" && r.messageId === "m-aborted" && r.emoji === REACTION_SUCCESS),
        false,
        "aborted turn must never receive ✅",
      );
      assert.equal(
        (sentByChannel.get(alphaChannelId) ?? []).filter((m) => m.embeds?.[0]?.color === DISCORD_EMBED_COLORS.error).length,
        errCountBeforeAbort,
        "deliberate abort must not spam a red error embed",
      );

      // Long prompt whose overflow prefix chunk fails to send must NOT post interactive controls in that channel
      const alphaChObj = guildChannelsMap.get(alphaChannelId);
      const origAlphaSend = alphaChObj.send;
      const alphaSentBeforeFailedPrefix = (sentByChannel.get(alphaChannelId) ?? []).length;
      alphaChObj.send = async (payload: any) => {
        if (!payload?.embeds) throw new Error("Simulated Discord 500 on prefix chunk");
        return origAlphaSend(payload);
      };
      try {
        for (const hook of piEventHooks) {
          hook("101:/work/alpha", {
            type: "extension_ui_request",
            id: "req-long-fail",
            method: "confirm",
            title: `Approve massive plan?\n${"A".repeat(4200)}`,
          });
        }
        await new Promise((r) => setTimeout(r, 25));
      } finally {
        alphaChObj.send = origAlphaSend;
      }
      assert.equal(
        (sentByChannel.get(alphaChannelId) ?? []).length,
        alphaSentBeforeFailedPrefix,
        "must not post interactive prompt embed in session channel after a prefix chunk failed",
      );
      // Dismiss the test prompt cleanly so subsequent prompts are unaffected
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", { type: "ui-dismiss", id: "req-long-fail" });
      }
      await new Promise((r) => setTimeout(r, 15));

      // /status replies ephemerally with a color-coded Embed (green idle) and <t:UNIX:R>
      const statusReplies: any[] = [];
      for (const listener of clientInstance.listeners("interactionCreate")) {
        await listener({
          user: { id: "allowed-user", username: "alice" },
          guildId: "guild-99",
          channelId: alphaChannelId,
          commandName: "status",
          isChatInputCommand: () => true,
          isRepliable: () => true,
          reply: async (p: any) => statusReplies.push(p),
        });
      }
      assert.equal(statusReplies[0]?.ephemeral, true);
      assert.equal(statusReplies[0]?.embeds?.[0]?.color, DISCORD_EMBED_COLORS.idle);
      assert.ok(statusReplies[0]?.embeds?.[0]?.fields?.some((f: any) => f.name === "Updated" && /<t:\d+:R>/.test(f.value)));

      // Session error event posts a red error embed with <t:UNIX:R>, suppresses duplicate within 5s, and posts distinct errors
      const errCountBefore = (sentByChannel.get(alphaChannelId) ?? []).filter(
        (m) => m.embeds?.[0]?.color === DISCORD_EMBED_COLORS.error,
      ).length;
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", { type: "error", error: "provider rate limit" });
        hook("101:/work/alpha", { type: "error", error: "provider rate limit" });
      }
      await new Promise((r) => setTimeout(r, 15));
      const errMsgsAfterDup = (sentByChannel.get(alphaChannelId) ?? []).filter(
        (m) => m.embeds?.[0]?.color === DISCORD_EMBED_COLORS.error,
      );
      assert.equal(errMsgsAfterDup.length, errCountBefore + 1, "duplicate error text within 5s must be suppressed");
      const errMsg = errMsgsAfterDup.at(-1)!;
      assert.match(String(errMsg.embeds?.[0]?.description ?? ""), /provider rate limit/);
      assert.match(String(errMsg.embeds?.[0]?.description ?? ""), /<t:\d+:R>/);

      for (const hook of piEventHooks) {
        hook("101:/work/alpha", { type: "error", error: "context window exceeded" });
      }
      await new Promise((r) => setTimeout(r, 15));
      const errMsgsAfterDistinct = (sentByChannel.get(alphaChannelId) ?? []).filter(
        (m) => m.embeds?.[0]?.color === DISCORD_EMBED_COLORS.error,
      );
      assert.equal(errMsgsAfterDistinct.length, errCountBefore + 2, "distinct error text must still post a red embed");

      // Interactive ask_user prompt delivers as amber embeds to BOTH #alpha and #ask-user (cold-start parity),
      // and answering from #ask-user resolves once and disables controls in #alpha.
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", {
          type: "extension_ui_request",
          id: "req-1",
          method: "confirm",
          title: "Deploy?",
        });
      }
      await new Promise((r) => setTimeout(r, 25));
      const hasPromptText = (m: any, needle: string) =>
        String(m.content ?? "").includes(needle) || String(m.embeds?.[0]?.description ?? "").includes(needle);
      const sessionPromptMsg = (sentByChannel.get(alphaChannelId) ?? []).find((m) => hasPromptText(m, "Deploy?"));
      const askPromptMsg = (sentByChannel.get(askChannelId) ?? []).find((m) => hasPromptText(m, "Deploy?"));
      assert.ok(sessionPromptMsg, "expected prompt embed in session channel");
      assert.ok(askPromptMsg, "expected mirrored prompt embed in #ask-user");
      assert.equal(sessionPromptMsg.embeds?.[0]?.color, DISCORD_EMBED_COLORS.prompt);
      assert.equal(askPromptMsg.embeds?.[0]?.color, DISCORD_EMBED_COLORS.prompt);
      assert.match(String(sessionPromptMsg.embeds?.[0]?.description ?? ""), /<t:\d+:R>/);
      assert.ok(String(askPromptMsg.content).includes(`<#${alphaChannelId}>`));
      assert.ok(String(askPromptMsg.content).startsWith("<@123456789012345678> "));
      assert.deepEqual(askPromptMsg.allowedMentions, { parse: [], users: ["123456789012345678"] });
      assert.equal(String(sessionPromptMsg.content ?? "").includes("<@123456789012345678>"), false);
      assert.deepEqual(sessionPromptMsg.allowedMentions, { parse: [] });

      const buttonAcks: string[] = [];
      for (const listener of clientInstance.listeners("interactionCreate")) {
        await listener({
          user: { id: "allowed-user", username: "alice" },
          guildId: "guild-99",
          channelId: askChannelId,
          message: { id: askPromptMsg.id },
          customId: "answer:req-1:yes",
          isButton: () => true,
          isStringSelectMenu: () => false,
          isRepliable: () => true,
          update: async (p: any) => buttonAcks.push(String(p.content)),
        });
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        sentToPi.filter((s) => s.payload.type === "extension_ui_response" && s.payload.id === "req-1").length,
        1,
      );
      assert.equal(buttonAcks[0], "Answer sent.");
      assert.ok(
        deletedMessages.some((d) => d.channelId === askChannelId && d.messageId === askPromptMsg.id),
        "expected #ask-user mirror message to be deleted after #ask-user answer",
      );
      assert.ok(
        editedMessages.some(
          (e) =>
            e.channelId === alphaChannelId &&
            e.messageId === sessionPromptMsg.id &&
            (e.content.includes("✅ Answered") || String(e.embeds?.[0]?.title ?? "").includes("✅ Answered")) &&
            Array.isArray(e.components) &&
            e.components.length === 0,
        ),
        "expected session channel prompt controls to be disabled after #ask-user answer",
      );

      // Second click on the session channel button must not double-answer
      const staleAcks: string[] = [];
      for (const listener of clientInstance.listeners("interactionCreate")) {
        await listener({
          user: { id: "allowed-user", username: "alice" },
          guildId: "guild-99",
          channelId: alphaChannelId,
          message: { id: sessionPromptMsg.id },
          customId: "answer:req-1:yes",
          isButton: () => true,
          isStringSelectMenu: () => false,
          isRepliable: () => true,
          update: async (p: any) => staleAcks.push(String(p.content)),
        });
      }
      assert.equal(
        sentToPi.filter((s) => s.payload.type === "extension_ui_response" && s.payload.id === "req-1").length,
        1,
      );
      assert.equal(staleAcks[0], "That prompt is no longer waiting.");

      // TUI dismiss (`ui-dismiss`) edits the session channel message and deletes the #ask-user mirror
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", {
          type: "extension_ui_request",
          id: "req-tui",
          method: "confirm",
          title: "Run migration?",
        });
      }
      await new Promise((r) => setTimeout(r, 25));
      const tuiSessMsg = (sentByChannel.get(alphaChannelId) ?? []).find((m) => hasPromptText(m, "Run migration?"));
      const tuiAskMsg = (sentByChannel.get(askChannelId) ?? []).find((m) => hasPromptText(m, "Run migration?"));
      assert.ok(tuiSessMsg && tuiAskMsg);
      for (const hook of piEventHooks) {
        hook("101:/work/alpha", { type: "ui-dismiss", id: "req-tui" });
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(editedMessages.some((e) => e.messageId === tuiSessMsg.id && String(e.embeds?.[0]?.title ?? e.content).includes("✅ Answered in TUI")));
      assert.ok(deletedMessages.some((d) => d.channelId === askChannelId && d.messageId === tuiAskMsg.id));
      assert.equal(editedMessages.some((e) => e.messageId === tuiAskMsg.id), false);

      // Plain text message typed in #ask-user must NOT route to any session
      const askPlainReplies: string[] = [];
      const sendsBeforeAskPlain = sentToPi.length;
      for (const listener of clientInstance.listeners("messageCreate")) {
        await listener({
          id: "m-ask-plain",
          author: { id: "allowed-user", bot: false },
          channelId: askChannelId,
          guildId: "guild-99",
          content: "hello random prompt",
          attachments: new Map(),
          reply: async (text: string) => askPlainReplies.push(text),
        });
      }
      assert.equal(sentToPi.length, sendsBeforeAskPlain);
      assert.match(askPlainReplies[0] ?? "", /attached buttons/i);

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

      // Nested read-only subagent thread rejects inbound messages without forwarding prompts
      for (const hook of piEventHooks) {
        hook("sub-101", {
          type: "subagent_connected",
          session: {
            sessionId: "sub-101",
            parentSessionId: "101:/work/alpha",
            subagentChild: true,
            subagentAgent: "worker",
            subagentName: "Status check",
          },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      const subThreadId = handle.getStatus().mappedSubagents[0]?.threadId;
      assert.ok(subThreadId);

      const readOnlyReplies: string[] = [];
      const sendsBefore = sentToPi.length;
      for (const listener of clientInstance.listeners("messageCreate")) {
        await listener({
          id: "m-readonly",
          author: { id: "allowed-user", bot: false },
          channelId: subThreadId,
          guildId: "guild-99",
          content: "try to steer subagent",
          attachments: new Map(),
          reply: async (text: string) => readOnlyReplies.push(text),
        });
      }
      assert.equal(sentToPi.length, sendsBefore);
      assert.match(readOnlyReplies[0] ?? "", /read-only/i);
      } finally {
        handle.stop?.();
      }
    } finally {
      if (prevAskDelay === undefined) delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
      else process.env.PI_DISCORD_ASK_DELAY_MINUTES = prevAskDelay;
      if (previousCache) (require_.cache as any)[discordJsPath] = previousCache;
      else delete (require_.cache as any)[discordJsPath];
    }
  });
});

// ── Issue #1828 focused single-behavior unit tests ───────────────────────────

describe("Discord embeds & <t:UNIX:R> formatting (#1828)", () => {
  it("formats epoch ms, ISO strings, and Dates into Discord native <t:UNIX:R> timestamps", () => {
    assert.equal(formatDiscordTimestamp(1_750_000_123_999), "<t:1750000123:R>");
    assert.equal(formatDiscordTimestamp("2025-06-15T12:00:00.000Z", "f"), "<t:1749988800:f>");
    assert.equal(formatDiscordTimestamp(new Date(1_700_000_000_000)), "<t:1700000000:R>");
    assert.equal(formatDiscordTimestamp(null), null);
    assert.equal(formatDiscordTimestamp("not-a-date"), null);
    assert.equal(formatDiscordTimestamp(0), null);
  });

  it("computes context percentage matching PiDash InfoBar (input + cacheRead + cacheWrite)", () => {
    assert.equal(
      computeContextPercent({ input: 500, cacheRead: 249_500, cacheWrite: 0 }, 1_000_000),
      25,
    );
    assert.equal(computeContextPercent({ input: 100, cacheRead: 234 }, 1000), 33.4);
    assert.equal(computeContextPercent(null, 200_000), null);
    assert.equal(computeContextPercent({ input: 100 }, 0), null);
  });

  it("renders color-coded Session Header Embeds for idle, busy, and ended states with <t:UNIX:R>", () => {
    const idle = buildSessionHeaderEmbed({
      projectName: "pi-config",
      state: "idle",
      gitBranch: "main",
      model: "gemini-4-neon",
      cwd: "/git/pi-config",
      contextPercent: 42.3,
      openTasks: 2,
      startedAt: 1_750_000_000_000,
      updatedAt: 1_750_000_600_000,
    });
    assert.equal(idle.color, DISCORD_EMBED_COLORS.idle);
    assert.ok(idle.title?.includes("pi-config"));
    assert.ok(idle.fields?.some((f) => f.name === "Context" && f.value === "42.3%"));
    assert.ok(idle.fields?.some((f) => f.name === "Open Tasks" && f.value === "2"));
    assert.ok(idle.fields?.some((f) => f.name === "Started" && f.value === "<t:1750000000:R>"));
    assert.ok(idle.fields?.some((f) => f.name === "Updated" && f.value === "<t:1750000600:R>"));

    const busy = buildSessionHeaderEmbed({ projectName: "pi-config", state: "busy" });
    assert.equal(busy.color, DISCORD_EMBED_COLORS.busy);

    const ended = buildSessionHeaderEmbed({ projectName: "pi-config", state: "ended" });
    assert.equal(ended.color, DISCORD_EMBED_COLORS.ended);
  });

  it("renders amber prompt embeds, red error embeds, tasks embeds, and diff embeds with <t:UNIX:R>", () => {
    const prompt = buildPromptEmbed({
      body: "Approve deploy?",
      projectName: "pi-config",
      channelName: "main",
      sessionChannelId: "ch-1",
      createdAt: 1_750_000_000_000,
    });
    assert.equal(prompt.color, DISCORD_EMBED_COLORS.prompt);
    assert.ok(prompt.description?.includes("Approve deploy?"));
    assert.ok(prompt.description?.includes("<t:1750000000:R>"));

    const settled = buildPromptEmbed({
      body: "Approve deploy?",
      createdAt: 1_750_000_000_000,
      outcome: "cancelled",
      settledAt: 1_750_000_060_000,
    });
    assert.equal(settled.color, DISCORD_EMBED_COLORS.error);
    assert.ok(settled.title?.includes("❌ Cancelled"));
    assert.ok(settled.description?.includes("<t:1750000060:R>"));

    const err = buildErrorEmbed({ title: "RPC Error", message: "boom", timestamp: 1_750_000_000_000 });
    assert.equal(err.color, DISCORD_EMBED_COLORS.error);
    assert.ok(err.description?.includes("boom"));
    assert.ok(err.description?.includes("<t:1750000000:R>"));


    const diff = buildDiffEmbed({
      sessionName: "pi-config",
      url: "http://192.168.1.5:19191",
      branch: "feat/1828",
      updatedAt: 1_750_000_000_000,
    });
    assert.equal(diff.color, DISCORD_EMBED_COLORS.info);
    assert.ok(diff.description?.includes("http://192.168.1.5:19191"));
    assert.ok(diff.description?.includes("<t:1750000000:R>"));

    const loopbackDiff = buildDiffEmbed({
      sessionName: "pi-config",
      url: null,
      unavailableReason: "loopback",
      updatedAt: 1_750_000_000_000,
    });
    assert.equal(loopbackDiff.color, DISCORD_EMBED_COLORS.ended);
    assert.match(loopbackDiff.description ?? "", /loopback/i);
    assert.equal((loopbackDiff.description ?? "").includes("http://"), false);

    const status = buildStatusEmbed({
      sessionName: "pi-config",
      state: "busy",
      model: "gemini-4-neon",
      thinkingLevel: "high",
      branch: "feat/1828",
      cwd: "/git/pi-config",
      contextPercent: 51.2,
      openTasks: 3,
      startedAt: 1_750_000_000_000,
      updatedAt: 1_750_000_120_000,
    });
    assert.equal(status.color, DISCORD_EMBED_COLORS.busy);
    assert.ok(status.fields?.some((f) => f.name === "Context" && f.value === "51.2%"));
    assert.ok(status.fields?.some((f) => f.name === "Started" && f.value === "<t:1750000000:R>"));
  });

  it("splits long prompts into prefix chunks plus an embed body so amber embeds are never lost", () => {
    const longBody = Array.from({ length: 120 }, (_, i) => `line-${i}: ${"x".repeat(40)}`).join("\n");
    const split = splitPromptForEmbed(longBody);
    assert.ok(split.prefixChunks.length >= 1);
    assert.ok(split.embedBody.length > 0 && split.embedBody.length <= 2000);
    assert.ok(split.prefixChunks.every((c) => c.length <= 2000));
    const embed = buildPromptEmbed({ body: split.embedBody, createdAt: 1_750_000_000_000 });
    assert.equal(embed.color, DISCORD_EMBED_COLORS.prompt);
  });

  it("ignores updatedAt in sessionHeaderFingerprint so unchanged refreshes skip edits", () => {
    const a = sessionHeaderFingerprint({
      projectName: "pi-config",
      state: "idle",
      gitBranch: "main",
      model: "claude",
      contextPercent: 12.3,
      openTasks: 1,
    });
    const b = sessionHeaderFingerprint({
      projectName: "pi-config",
      state: "idle",
      gitBranch: "main",
      model: "claude",
      contextPercent: 12.3,
      openTasks: 1,
    });
    const c = sessionHeaderFingerprint({
      projectName: "pi-config",
      state: "busy",
      gitBranch: "main",
      model: "claude",
      contextPercent: 12.3,
      openTasks: 1,
    });
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

describe("live pinned Session Header Card lifecycle (#1828)", () => {
  it("pins header card on creation (fail-soft on pin error), persists headerMessageId, and debounces in-place edits", async () => {
    const channels: GuildChannelRecord[] = [];
    const sentCards: SessionHeaderCardPayload[] = [];
    const editedCards: Array<{ channelId: string; messageId: string; card: SessionHeaderCardPayload }> = [];
    let pinAttempts = 0;
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    let persisted: Record<string, PersistedGuildChannel> = {};

    const mgr = createGuildChannelManager({
      guildId: "g-hdr",
      cleanupMode: "keep",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot-1",
      listGuildChannels: async () => channels.map((c) => ({ ...c })),
      createCategory: async (name) => {
        const cat: GuildChannelRecord = { id: `cat-${channels.length + 1}`, name, type: "category", parentId: null };
        channels.push(cat);
        return cat;
      },
      createTextChannel: async ({ name, parentId, topic }) => {
        const ch: GuildChannelRecord = { id: `ch-${channels.length + 1}`, name, type: "text", parentId, topic };
        channels.push(ch);
        return ch;
      },
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      sendHeaderCard: async (_ch, card) => {
        sentCards.push(card);
        return "hdr-msg-1";
      },
      editHeaderCard: async (channelId, messageId, card) => {
        editedCards.push({ channelId, messageId, card });
        return "ok";
      },
      pinChannelMessage: async () => {
        pinAttempts += 1;
        throw new Error("Missing Permissions: Manage Messages");
      },
      headerUpdateDebounceMs: 2500,
      setTimer: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry as any;
      },
      clearTimer: (handle: any) => {
        if (handle) handle.cleared = true;
      },
      isSessionLive: () => true,
      onMappingsChanged: (m) => { persisted = m; },
    });

    const baseDesc = {
      sessionId: "s-hdr",
      cwd: "/git/pi-config",
      projectRoot: "/git/pi-config",
      gitBranch: "main",
      model: "claude",
      working: false,
      contextPercent: 10,
      openTasks: 1,
    };

    const mapping = await mgr.ensureSessionChannel(baseDesc);
    assert.equal(mapping?.headerMessageId, "hdr-msg-1");
    assert.equal(persisted["s-hdr"]?.headerMessageId, "hdr-msg-1");
    assert.equal(pinAttempts, 1, "must attempt to pin and fail-soft when Manage Messages is missing");
    assert.equal(sentCards.length, 1);
    assert.equal(sentCards[0]?.state, "idle");

    // Unchanged state must not schedule an edit
    await mgr.updateSessionHeaderCard(baseDesc);
    assert.equal(timers.length, 0, "no-op refresh must not schedule an edit");

    // Rapid state changes coalesce into a single debounced edit carrying the latest values
    await mgr.updateSessionHeaderCard({ ...baseDesc, working: true, contextPercent: 20 });
    await mgr.updateSessionHeaderCard({ ...baseDesc, working: true, contextPercent: 35.5, openTasks: 3 });
    assert.equal(timers.length, 1, "rapid updates must coalesce under one debounce timer");
    assert.equal(editedCards.length, 0, "edit must wait for debounce window");

    timers[0]!.fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(editedCards.length, 1);
    assert.equal(editedCards[0]?.messageId, "hdr-msg-1");
    assert.equal(editedCards[0]?.card.state, "busy");
    assert.ok(editedCards[0]?.card.embed.fields?.some((f) => f.name === "Context" && f.value === "35.5%"));
    assert.ok(editedCards[0]?.card.embed.fields?.some((f) => f.name === "Open Tasks" && f.value === "3"));

    // Disconnect updates the pinned card to gray `ended`
    mgr.onSessionDisconnected("s-hdr");
    const lastTimer = timers.at(-1);
    assert.ok(lastTimer && !lastTimer.cleared);
    lastTimer.fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(editedCards.at(-1)?.card.state, "ended");
    assert.equal(editedCards.at(-1)?.card.ended, true);
    mgr.dispose();
  });

  it("clears persisted headerMessageId when Discord reports the header message was deleted (not_found)", async () => {
    let persisted: Record<string, PersistedGuildChannel> = {};
    const mgr = createGuildChannelManager({
      guildId: "g-nf",
      cleanupMode: "keep",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot-1",
      listGuildChannels: async () => [],
      createCategory: async (name) => ({ id: "c1", name, type: "category", parentId: null }),
      createTextChannel: async ({ name, parentId, topic }) => ({ id: "ch1", name, type: "text", parentId, topic }),
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      editHeaderCard: async () => "not_found",
      headerUpdateDebounceMs: 0,
      isSessionLive: () => true,
      initialMappings: {
        "s-nf": {
          channelId: "ch1",
          channelName: "pi-config",
          guildId: "g-nf",
          projectName: "pi-config",
          headerMessageId: "deleted-msg-1",
          status: "active",
          updatedAt: Date.now(),
        },
      },
      onMappingsChanged: (m) => { persisted = m; },
    });

    await mgr.updateSessionHeaderCard({ sessionId: "s-nf", cwd: "/git/pi-config", working: true }, { immediate: true });
    assert.equal(persisted["s-nf"]?.headerMessageId, undefined);
    mgr.dispose();
  });
});

describe("createTurnReactionTracker (#1828)", () => {
  it("transitions ⏳ → ✅ on clean completion and serializes rapid finish after add", async () => {
    const ops: string[] = [];
    let releaseAdd!: () => void;
    const addGate = new Promise<void>((r) => { releaseAdd = r; });

    const tracker = createTurnReactionTracker({
      addReaction: async (_ch, _msg, emoji) => {
        if (emoji === REACTION_WORKING) await addGate;
        ops.push(`add:${emoji}`);
      },
      removeOwnReaction: async (_ch, _msg, emoji) => {
        ops.push(`remove:${emoji}`);
      },
    });

    const trackP = tracker.trackPrompt("s1", "ch-1", "msg-1", 0);
    assert.equal(tracker.resolveAbortSession("ch-1", "msg-1"), "s1");
    const finishP = tracker.finishTurn("s1", 0);
    releaseAdd();
    await Promise.all([trackP, finishP]);

    assert.deepEqual(ops, [`add:${REACTION_WORKING}`, `remove:${REACTION_WORKING}`, `add:${REACTION_SUCCESS}`]);
    assert.equal(tracker.resolveAbortSession("ch-1", "msg-1"), null);
  });

  it("transitions ⏳ → ❌ when markError is recorded during the turn", async () => {
    const ops: string[] = [];
    const tracker = createTurnReactionTracker({
      addReaction: async (_ch, _msg, emoji) => { ops.push(`add:${emoji}`); },
      removeOwnReaction: async (_ch, _msg, emoji) => { ops.push(`remove:${emoji}`); },
    });

    await tracker.trackPrompt("s1", "ch-1", "msg-err", 1);
    tracker.markError("s1", 1);
    await tracker.finishTurn("s1", 1);

    assert.deepEqual(ops, [`add:${REACTION_WORKING}`, `remove:${REACTION_WORKING}`, `add:${REACTION_ERROR}`]);
  });

  it("fails soft when Add Reactions permission is missing and logs a warning", async () => {
    const warnings: string[] = [];
    const tracker = createTurnReactionTracker({
      addReaction: async () => { throw new Error("Missing Permissions: Add Reactions"); },
      removeOwnReaction: async () => { throw new Error("Missing Permissions"); },
      log: {
        debug: () => {},
        info: () => {},
        warn: (msg) => { warnings.push(msg); },
        error: () => {},
      },
    });

    await assert.doesNotReject(async () => {
      await tracker.trackPrompt("s1", "ch-1", "msg-perm", 2);
      await tracker.finishTurn("s1", 2);
    });
    assert.equal(tracker.hasActiveTurn("s1"), false);
    assert.ok(warnings.length >= 2, "recoverable reaction failures must log at warn level");
  });

  it("marks the active later turn ❌ without tainting an earlier completing turn ✅", async () => {
    const ops: string[] = [];
    const tracker = createTurnReactionTracker({
      addReaction: async (_ch, msgId, emoji) => { ops.push(`${msgId}:add:${emoji}`); },
      removeOwnReaction: async (_ch, msgId, emoji) => { ops.push(`${msgId}:remove:${emoji}`); },
    });

    await tracker.trackPrompt("s1", "ch-1", "msg-turn-0", 0);
    await tracker.trackPrompt("s1", "ch-1", "msg-turn-1", 1);
    // Error occurs on turn 1 (even without explicit turnId, newest unfinished turn is targeted)
    tracker.markError("s1");
    await tracker.finishTurn("s1", 0);
    await tracker.finishTurn("s1", 1);

    assert.ok(ops.includes(`msg-turn-0:add:${REACTION_SUCCESS}`), "turn 0 must still get ✅");
    assert.ok(ops.includes(`msg-turn-1:add:${REACTION_ERROR}`), "turn 1 must get ❌");
  });
});

describe("Session Header Card edge cases from Qodo review (#1828)", () => {
  it("cancels a superseded pending debounce edit when the session returns to its published state", async () => {
    const edited: SessionHeaderCardPayload[] = [];
    const timers: Array<{ fn: () => void; cleared: boolean }> = [];
    const mgr = createGuildChannelManager({
      guildId: "g-rev",
      cleanupMode: "keep",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot-1",
      listGuildChannels: async () => [],
      createCategory: async (name) => ({ id: "c1", name, type: "category", parentId: null }),
      createTextChannel: async ({ name, parentId, topic }) => ({ id: "ch1", name, type: "text", parentId, topic }),
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      sendHeaderCard: async () => "hdr-1",
      editHeaderCard: async (_ch, _msg, card) => {
        edited.push(card);
        return "ok";
      },
      headerUpdateDebounceMs: 2500,
      setTimer: (fn) => {
        const entry = { fn, cleared: false };
        timers.push(entry);
        return entry as any;
      },
      clearTimer: (h: any) => { if (h) h.cleared = true; },
      isSessionLive: () => true,
    });

    const idleDesc = { sessionId: "s-rev", cwd: "/git/pi-config", working: false, model: "claude" };
    await mgr.ensureSessionChannel(idleDesc);

    // idle -> busy -> idle within debounce window
    await mgr.updateSessionHeaderCard({ ...idleDesc, working: true });
    assert.equal(timers.length, 1);
    assert.equal(timers[0]!.cleared, false);

    await mgr.updateSessionHeaderCard(idleDesc);
    assert.equal(timers[0]!.cleared, true, "returning to last published state must cancel pending debounce timer");
    // Even if timer callback were invoked, pending card was cleared
    timers[0]!.fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(edited.length, 0, "superseded busy card must never be published");
    mgr.dispose();
  });

  it("posts and pins a live header card for an existing non-empty channel without headerMessageId and recreates on not_found", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
      { id: "ch-legacy", name: "pi-config", type: "text", parentId: "cat-pi", topic: encodeSessionTopic("s-leg", "/git/pi-config") },
    ];
    let seq = 0;
    const pinned: string[] = [];
    const warnings: string[] = [];
    let persisted: Record<string, PersistedGuildChannel> = {};

    const mgr = createGuildChannelManager({
      guildId: "g-leg",
      cleanupMode: "keep",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot-1",
      listGuildChannels: async () => channels.map((c) => ({ ...c })),
      createCategory: async (name) => ({ id: `cat-${name}`, name, type: "category", parentId: null }),
      createTextChannel: async ({ name, parentId, topic }) => ({ id: `ch-${name}`, name, type: "text", parentId, topic }),
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      hasChannelMessages: async () => true, // non-empty legacy channel
      sendHeaderCard: async () => `hdr-new-${++seq}`,
      editHeaderCard: async () => "not_found",
      pinChannelMessage: async (_ch, msgId) => { pinned.push(msgId); },
      headerUpdateDebounceMs: 0,
      isSessionLive: () => true,
      onMappingsChanged: (m) => { persisted = m; },
      log: { debug: () => {}, info: () => {}, warn: (msg) => { warnings.push(msg); }, error: () => {} },
    });

    const mapped = await mgr.ensureSessionChannel({ sessionId: "s-leg", cwd: "/git/pi-config", working: false });
    assert.equal(mapped?.headerMessageId, "hdr-new-1", "existing non-empty channel must gain a pinned header card");
    assert.deepEqual(pinned, ["hdr-new-1"]);

    // Subsequent edit hitting 404/not_found recreates and pins a replacement card
    await mgr.updateSessionHeaderCard({ sessionId: "s-leg", cwd: "/git/pi-config", working: true }, { immediate: true });
    assert.equal(persisted["s-leg"]?.headerMessageId, "hdr-new-2");
    assert.deepEqual(pinned, ["hdr-new-1", "hdr-new-2"]);
    assert.ok(warnings.some((w) => w.includes("not found")));
    mgr.dispose();
  });

  it("captures mid-flight state updates during initial channel creation so the posted header card is not stale", async () => {
    const sentCards: SessionHeaderCardPayload[] = [];
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => { releaseCreate = r; });

    const mgr = createGuildChannelManager({
      guildId: "g-race",
      cleanupMode: "keep",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot-1",
      listGuildChannels: async () => [],
      createCategory: async (name) => ({ id: "c1", name, type: "category", parentId: null }),
      createTextChannel: async ({ name, parentId, topic }) => {
        await createGate;
        return { id: "ch1", name, type: "text", parentId, topic };
      },
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      sendHeaderCard: async (_ch, card) => {
        sentCards.push(card);
        return "hdr-race-1";
      },
      editHeaderCard: async () => "ok",
      headerUpdateDebounceMs: 0,
      isSessionLive: () => true,
    });

    const ensureP = mgr.ensureSessionChannel({
      sessionId: "s-race",
      cwd: "/git/pi-config",
      working: false,
      contextPercent: 5,
    });
    await new Promise((r) => setImmediate(r));
    // Early turn updates state while channel creation is still in flight
    await mgr.updateSessionHeaderCard({
      sessionId: "s-race",
      cwd: "/git/pi-config",
      working: true,
      contextPercent: 48.2,
    });
    releaseCreate();
    await ensureP;

    assert.equal(sentCards.length, 1);
    assert.equal(sentCards[0]?.state, "busy");
    assert.ok(sentCards[0]?.embed.fields?.some((f) => f.name === "Context" && f.value === "48.2%"));
    mgr.dispose();
  });

  it("retries failed header card pins on later reuse and stops retrying once pinned", async () => {
    const channels: GuildChannelRecord[] = [
      { id: "cat-pi", name: "pi-config", type: "category", parentId: null },
      { id: "ch-existing", name: "pi-config", type: "text", parentId: "cat-pi", topic: encodeSessionTopic("s-pin", "/git/pi-config") },
    ];
    const pinCalls: Array<{ channelId: string; messageId: string }> = [];
    const warnings: string[] = [];
    let attempt = 0;

    const mgr = createGuildChannelManager({
      guildId: "g-repin",
      cleanupMode: "keep",
      allowedUsers: new Set(["u1"]),
      allowAll: false,
      getBotUserId: () => "bot-1",
      listGuildChannels: async () => channels.map((c) => ({ ...c })),
      createCategory: async (name) => ({ id: `cat-${name}`, name, type: "category", parentId: null }),
      createTextChannel: async ({ name, parentId, topic }) => ({ id: `ch-${name}`, name, type: "text", parentId, topic }),
      moveChannelToCategory: async () => {},
      deleteChannel: async () => {},
      hasChannelMessages: async () => true,
      sendHeaderCard: async () => "hdr-unexpected",
      editHeaderCard: async () => "ok",
      pinChannelMessage: async (channelId, messageId) => {
        pinCalls.push({ channelId, messageId });
        attempt += 1;
        if (attempt === 1) throw new Error("DiscordAPIError[50013]: Missing Permissions");
        if (attempt === 2) return false;
        return true;
      },
      headerUpdateDebounceMs: 0,
      isSessionLive: () => true,
      initialMappings: {
        "s-pin": {
          channelId: "ch-existing",
          channelName: "pi-config",
          guildId: "g-repin",
          projectName: "pi-config",
          categoryId: "cat-pi",
          headerMessageId: "hdr-persisted-1",
          status: "active",
          updatedAt: Date.now(),
        },
      },
      log: { debug: () => {}, info: () => {}, warn: (msg) => { warnings.push(msg); }, error: () => {} },
    });

    const desc = { sessionId: "s-pin", cwd: "/git/pi-config", projectRoot: "/git/pi-config", working: false };
    // Attempt 1 throws -> fail-soft + warning; Attempt 2 returns false -> still retriable
    await mgr.reconcileActiveSessions([desc]);
    await mgr.ensureSessionChannel(desc);
    // Attempt 3 succeeds -> cached in pinEnsuredHeaders; Attempt 4 skips REST call
    await mgr.ensureSessionChannel(desc);
    await mgr.ensureSessionChannel(desc);

    assert.equal(pinCalls.length, 3, "must retry after throw/false and stop once pin succeeds");
    assert.deepEqual(pinCalls[0], { channelId: "ch-existing", messageId: "hdr-persisted-1" });
    assert.ok(
      warnings.some((w) => w.includes("Pin Messages")),
      "pin failure warning must mention Pin Messages permission",
    );
    mgr.dispose();
  });

  it("skips REST message.pin() when an existing persisted header card is already pinned on reconcile", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-repin-skip-"));
    const savedEnv = { ...process.env };
    const require_ = createRequire(import.meta.url);
    const discordJsPath = require_.resolve("discord.js");
    const previousCache = (require_.cache as any)[discordJsPath];
    const pinCalls: string[] = [];

    try {
      const headerEdits: Array<{ id: string; patch: any }> = [];

      const catRec = { id: "cat-1", name: "alpha", type: 4, parentId: null, guildId: "guild-repin" };
      const mkMsg = (id: string, pinned: boolean) => ({
        id,
        pinned,
        pin: async () => { pinCalls.push(id); },
        edit: async (patch: any) => { headerEdits.push({ id, patch }); },
      });
      const existingMsgs = new Map<string, any>([
        ["hdr-already-pinned", mkMsg("hdr-already-pinned", true)],
        ["hdr-unpinned", mkMsg("hdr-unpinned", false)],
      ]);
      const mkTextCh = (id: string, name: string, sid: string) => ({
        id,
        name,
        type: 0,
        parentId: "cat-1",
        topic: encodeSessionTopic(sid, `/work/${name}`),
        guildId: "guild-repin",
        position: 0,
        isTextBased: () => true,
        messages: {
          fetch: async (arg: any) =>
            typeof arg === "string" ? existingMsgs.get(arg) ?? null : { size: 1 },
        },
        permissionOverwrites: { set: async () => {} },
        setParent: async () => {},
        setPosition: async () => {},
        setTopic: async () => {},
      });
      const chPinned = mkTextCh("ch-pinned", "alpha", "1:/work/alpha");
      const chUnpinned = mkTextCh("ch-unpinned", "beta", "2:/work/beta");
      const chAsk = {
        id: "ch-ask",
        name: "ask-user",
        type: 0,
        parentId: null,
        topic: DEFAULT_ASK_CHANNEL_TOPIC,
        guildId: "guild-repin",
        position: 0,
        isTextBased: () => true,
        permissionOverwrites: { set: async () => {} },
        setPosition: async () => {},
        setTopic: async () => {},
      };
      const channelsMap = new Map<string, any>([
        [catRec.id, catRec],
        [chPinned.id, chPinned],
        [chUnpinned.id, chUnpinned],
        [chAsk.id, chAsk],
      ]);

      let clientInstance: any = null;
      function anyBuilder(): any {
        return new Proxy({}, { get: (_t, key) => (key === "toJSON" ? () => ({ name: "cmd" }) : () => anyBuilder()) });
      }
      class StubClient extends EventEmitter {
        user = { id: "bot-repin", tag: "pi-bot#0001" };
        guilds = {
          cache: new Map(),
          fetch: async () => ({
            id: "guild-repin",
            channels: {
              fetch: async () => channelsMap,
              create: async (o: any) => {
                const c = { id: `new-${o.name}`, name: o.name, type: o.type, parentId: o.parent ?? null, topic: o.topic ?? null, guildId: "guild-repin", isTextBased: () => false };
                channelsMap.set(c.id, c);
                return c;
              },
            },
          }),
        };
        channels = { fetch: async (id: string) => channelsMap.get(id) ?? null };
        constructor() { super(); clientInstance = this; }
        login = async () => {};
        destroy = () => {};
      }
      (require_.cache as any)[discordJsPath] = {
        id: discordJsPath,
        filename: discordJsPath,
        loaded: true,
        exports: new Proxy({}, {
          get: (_t, name) => {
            if (name === "Client") return StubClient;
            if (name === "ChannelType") return { GuildText: 0, GuildCategory: 4 };
            if (name === "OverwriteType") return { Role: 0, Member: 1 };
            if (name === "PermissionsBitField") return { Flags: { ViewChannel: 1n, SendMessages: 2n, ReadMessageHistory: 4n } };
            if (name === "MessageFlags") return { SuppressNotifications: 4096, Ephemeral: 64 };
            if (name === "REST") return class { setToken() { return this; } get = async () => []; put = async () => {}; };
            if (name === "Routes") return { applicationCommands: () => "/cmds", applicationGuildCommands: () => "/gcmds" };
            if (name === "GatewayIntentBits" || name === "Partials") return new Proxy({}, { get: (_e, key) => String(key) });
            return class { constructor() { return anyBuilder(); } };
          },
        }),
      };

      const envFile = path.join(tmp, "discord.env");
      const stateFile = path.join(tmp, "discord-state.json");
      fs.writeFileSync(envFile, "");
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          version: 2,
          users: {},
          guildAskChannel: { channelId: "ch-ask", channelName: "ask-user", guildId: "guild-repin", updatedAt: Date.now() },
          guildChannels: {
            "1:/work/alpha": {
              channelId: "ch-pinned",
              channelName: "alpha",
              projectName: "alpha",
              categoryId: "cat-1",
              headerMessageId: "hdr-already-pinned",
              guildId: "guild-repin",
              status: "active",
              updatedAt: Date.now(),
            },
            "2:/work/beta": {
              channelId: "ch-unpinned",
              channelName: "beta",
              projectName: "alpha",
              categoryId: "cat-1",
              headerMessageId: "hdr-unpinned",
              guildId: "guild-repin",
              status: "active",
              updatedAt: Date.now(),
            },
          },
        }),
      );
      process.env.HOME = tmp;
      process.env.PIDASH_DISCORD_ENV_FILE = envFile;
      process.env.PIDASH_DISCORD_STATE_FILE = stateFile;
      process.env.DISCORD_BOT_TOKEN = "tok";
      process.env.DISCORD_ALLOWED_USERS = "u1";
      process.env.DISCORD_ALLOW_ALL = "false";
      process.env.DISCORD_GUILD_ID = "guild-repin";

      const { setupDiscordBot } = await import(`../../../extensions/pidash/discord-bot.ts?repin-test=${Date.now()}`);
      const { createTestDiscordWsHubBridge } = await import("../helpers/discord-ws-hub-harness.ts");
      const wsHarness = createTestDiscordWsHubBridge({
        sessions: [
          { sessionId: "1:/work/alpha", cwd: "/work/alpha", projectRoot: "/work/alpha" },
          { sessionId: "2:/work/beta", cwd: "/work/beta", projectRoot: "/work/alpha" },
        ],
      });
      const handle = setupDiscordBot({
        wsHub: wsHarness.bridge,
        allowDuplicate: true,
      });
      try {
      for (const listener of clientInstance.listeners("ready")) {
        await listener(clientInstance);
      }

      assert.deepEqual(pinCalls, ["hdr-unpinned"], "must skip message.pin() when pinned === true and pin when pinned === false");
      // Existing pinned cards receive explicit `components: []` on edit so legacy buttons are stripped cleanly
      await new Promise((r) => setTimeout(r, 2600));
      const legacyCardEdit = headerEdits.find((e) => e.id === "hdr-already-pinned");
      assert.ok(legacyCardEdit, "expected existing pinned header card to be edited on reconcile");
      assert.deepEqual(
        legacyCardEdit.patch?.components,
        [],
        "editHeaderCard must pass explicit components: [] to strip legacy buttons from already-posted pinned cards",
      );
      } finally {
        handle.stop?.();
      }
    } finally {
      if (previousCache) (require_.cache as any)[discordJsPath] = previousCache;
      else delete (require_.cache as any)[discordJsPath];
      Object.assign(process.env, savedEnv);
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) delete process.env[key];
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("auto-archives a per-turn Work Thread after in-flight tool sends and starter-message edit settle", async () => {
    const events: string[] = [];
    let releaseToolSend!: () => void;
    const toolSendGate = new Promise<void>((r) => { releaseToolSend = r; });

    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-direct" }),
      sendStarterAndStartThread: async () => {
        events.push("start-thread");
        return { messageId: "starter-9", threadId: "wt-9" };
      },
      sendThreadMessage: async () => {
        await toolSendGate;
        events.push("send-tool");
      },
      sendChannelMessage: async () => {},
      editChannelMessage: async (_ch, _msg, text) => {
        events.push(`edit:${text}`);
        return true;
      },
      archiveThread: async (threadId, reason) => {
        events.push(`archive:${threadId}:${reason}`);
      },
    });

    const toolP = mgr.postToolLine("s1", "ch-1", "🔧 **bash** — `ls`", 0);
    await new Promise((r) => setImmediate(r));
    const finishP = mgr.finishTurn("s1", 0);
    releaseToolSend();
    await Promise.all([toolP, finishP]);

    assert.deepEqual(events, [
      "start-thread",
      "send-tool",
      "edit:⚙️ Done (1 tool call)",
      "archive:wt-9:pi turn completed",
    ]);
  });

  it("fails soft and logs a warning when archiving a Work Thread fails (missing Manage Threads)", async () => {
    const warnings: string[] = [];
    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-err" }),
      sendStarterAndStartThread: async () => ({ messageId: "starter-err", threadId: "wt-err" }),
      sendThreadMessage: async () => {},
      sendChannelMessage: async () => {},
      editChannelMessage: async () => true,
      archiveThread: async () => {
        throw new Error("DiscordAPIError[50013]: Missing Permissions (Manage Threads)");
      },
      log: { debug: () => {}, info: () => {}, warn: (msg) => { warnings.push(msg); }, error: () => {} },
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "run build", 0);
    await mgr.postToolLine("s1", "ch-1", "🔧 **bash** — `npm run build`", 0);
    await assert.doesNotReject(async () => {
      await mgr.finishTurn("s1", 0);
    });
    assert.ok(
      warnings.some((w) => w.includes("Manage Threads")),
      "Work Thread archive failure must log a warning mentioning Manage Threads",
    );
  });

  it("waits for in-flight tool sends before editing starter and archiving on clearSession disconnect", async () => {
    const events: string[] = [];
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((r) => { releaseSend = r; });

    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-disc" }),
      sendStarterAndStartThread: async () => {
        events.push("start");
        return { messageId: "starter-disc", threadId: "wt-disc" };
      },
      sendThreadMessage: async () => {
        await sendGate;
        events.push("send-tool");
      },
      sendChannelMessage: async () => {},
      editChannelMessage: async (_ch, _msg, text) => {
        events.push(`edit:${text}`);
        return true;
      },
      archiveThread: async (threadId, reason) => {
        events.push(`archive:${threadId}:${reason}`);
      },
    });

    const toolP = mgr.postToolLine("s1", "ch-1", "🔧 **bash** — `echo hi`", 0);
    await new Promise((r) => setImmediate(r));
    mgr.clearSession("s1");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(events, ["start"], "must not edit or archive while tool send is still in flight");

    releaseSend();
    await toolP;
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(events, [
      "start",
      "send-tool",
      "edit:⚙️ Done (1 tool call)",
      "archive:wt-disc:pi session disconnected",
    ]);
  });

  it("formats successful inline tool results with a check icon inside a code fence", () => {
    const plan = planWorkThreadToolResult({
      toolName: "bash",
      output: "ok 12 tests passed",
      isError: false,
    }, { env: {} });

    assert.equal(plan.kind, "inline");
    if (plan.kind === "inline") {
      assert.match(plan.text, /^✅ \*\*bash\*\*\n```\nok 12 tests passed\n```$/);
    }
  });

  it("formats failing tool results with a cross icon inside a code fence", () => {
    const plan = planWorkThreadToolResult({
      toolName: "bash",
      output: "exit code 1",
      isError: true,
    }, { env: {} });

    assert.equal(plan.kind, "inline");
    if (plan.kind === "inline") {
      assert.match(plan.text, /^❌ \*\*bash\*\*\n```\nexit code 1\n```$/);
    }
  });

  it("widens the code fence when tool output contains triple backticks", () => {
    const plan = planWorkThreadToolResult({
      toolName: "read",
      output: "```ts\nconst x = 1;\n```",
      isError: false,
    }, { env: {} });

    assert.equal(plan.kind, "inline");
    if (plan.kind === "inline") {
      assert.match(plan.text, /^✅ \*\*read\*\*\n````\n```ts\nconst x = 1;\n```\n````$/);
    }
  });

  it("plans an output.txt attachment when tool output exceeds Discord inline limit", () => {
    const largeOutput = "line of output\n".repeat(250);
    const plan = planWorkThreadToolResult({
      toolName: "bash",
      output: largeOutput,
      isError: false,
    }, { env: {} });

    assert.equal(plan.kind, "attachment");
    if (plan.kind === "attachment") {
      assert.equal(plan.attachment.filename, "output.txt");
      assert.ok(plan.attachment.preview.length <= 2000);
      assert.match(plan.attachment.preview, /Full output attached as `output\.txt`/);
      assert.equal(plan.attachment.content.toString("utf-8"), largeOutput.trimEnd());
    }
  });

  it("plans a changes.diff attachment when large tool output is a unified diff", () => {
    const largeDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,200 @@",
      ...Array.from({ length: 200 }, (_, i) => `+const line${i} = ${i};`),
    ].join("\n");
    const plan = planWorkThreadToolResult({
      toolName: "bash",
      output: largeDiff,
      isError: false,
    }, { env: {} });

    assert.equal(plan.kind, "attachment");
    if (plan.kind === "attachment") {
      assert.equal(plan.attachment.filename, "changes.diff");
      assert.match(plan.attachment.preview, /```diff\n/);
      assert.match(plan.attachment.preview, /Full output attached as `changes\.diff`/);
    }
  });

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

  it("condenses long thinking blocks within the Work Thread character limit", () => {
    const longThought = "Step by step reasoning about the architecture. ".repeat(60);
    const formatted = formatWorkThreadThinking(longThought, { env: {} });

    assert.ok(formatted);
    assert.ok(formatted.startsWith("💭 **Thinking**\n> "));
    assert.ok(formatted.length <= 1200);
    assert.match(formatted, /condensed — \d+ chars total/);
  });

  it("routes tool results strictly into the turn Work Thread without posting to the main channel", async () => {
    const threadMessages: Array<{ threadId: string; text: string }> = [];
    const channelMessages: Array<{ channelId: string; text: string }> = [];
    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-res-1" }),
      sendStarterAndStartThread: async () => ({ messageId: "st-1", threadId: "wt-res-1" }),
      sendThreadMessage: async (threadId, text) => { threadMessages.push({ threadId, text }); },
      sendChannelMessage: async (channelId, text) => { channelMessages.push({ channelId, text }); },
      editChannelMessage: async () => true,
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "Run tests", 0);
    await mgr.postToolLine("s1", "ch-1", "🔧 **bash** — `npm test`", 0);
    await mgr.postToolResult("s1", "ch-1", { toolName: "bash", output: "PASS", isError: false }, 0);

    assert.equal(channelMessages.length, 0);
    assert.equal(threadMessages.length, 2);
    assert.equal(threadMessages[1]?.threadId, "wt-res-1");
    assert.match(threadMessages[1]?.text ?? "", /^✅ \*\*bash\*\*\n```\nPASS\n```$/);
  });

  it("uploads large tool outputs as attachments inside the turn Work Thread", async () => {
    const attachments: Array<{ threadId: string; filename: string; bytes: number }> = [];
    const channelMessages: string[] = [];
    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-att-1" }),
      sendStarterAndStartThread: async () => ({ messageId: "st-1", threadId: "wt-att-1" }),
      sendThreadMessage: async () => {},
      sendThreadAttachment: async (threadId, plan) => {
        attachments.push({ threadId, filename: plan.filename, bytes: plan.bytes });
        return true;
      },
      sendChannelMessage: async (_ch, text) => { channelMessages.push(text); },
      editChannelMessage: async () => true,
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "Inspect logs", 0);
    await mgr.postToolResult("s1", "ch-1", { toolName: "bash", output: "x".repeat(3000), isError: false }, 0);

    assert.equal(channelMessages.length, 0);
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0]?.threadId, "wt-att-1");
    assert.equal(attachments[0]?.filename, "output.txt");
  });

  it("falls back to a bounded excerpt inside the Work Thread when attachment upload fails", async () => {
    const threadMessages: string[] = [];
    const channelMessages: string[] = [];
    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-att-fail" }),
      sendStarterAndStartThread: async () => ({ messageId: "st-1", threadId: "wt-att-fail" }),
      sendThreadMessage: async (_threadId, text) => { threadMessages.push(text); },
      sendThreadAttachment: async () => false,
      sendChannelMessage: async (_ch, text) => { channelMessages.push(text); },
      editChannelMessage: async () => true,
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "Inspect logs", 0);
    await mgr.postToolResult("s1", "ch-1", { toolName: "bash", output: "y".repeat(3000), isError: false }, 0);

    assert.equal(channelMessages.length, 0);
    assert.equal(threadMessages.length, 1);
    assert.ok((threadMessages[0]?.length ?? 0) <= 2000);
    assert.match(threadMessages[0] ?? "", /attachment unavailable/);
  });

  it("never posts tool results to the main channel when Work Thread creation fails", async () => {
    const channelMessages: string[] = [];
    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => { throw new Error("Missing Permissions"); },
      sendStarterAndStartThread: async () => { throw new Error("Missing Permissions"); },
      sendThreadMessage: async () => {},
      sendChannelMessage: async (_ch, text) => { channelMessages.push(text); },
      editChannelMessage: async () => true,
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "Run check", 0);
    await mgr.postToolLine("s1", "ch-1", "🔧 **bash** — `npm test`", 0);
    await mgr.postToolResult("s1", "ch-1", { toolName: "bash", output: "verbose output", isError: false }, 0);

    assert.deepEqual(channelMessages, ["🔧 **bash** — `npm test`"]);
  });

  it("never creates a Work Thread for a 0-tool turn with thinking only", async () => {
    let startedThreads = 0;
    const channelMessages: string[] = [];
    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => { startedThreads += 1; return { threadId: "wt-none" }; },
      sendStarterAndStartThread: async () => { startedThreads += 1; return { messageId: "st-none", threadId: "wt-none" }; },
      sendThreadMessage: async () => {},
      sendChannelMessage: async (_ch, text) => { channelMessages.push(text); },
      editChannelMessage: async () => true,
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "Simple question", 0);
    await mgr.postThinking("s1", "ch-1", "Just answering directly without tools.", 0);
    await mgr.finishTurn("s1", 0);

    assert.equal(startedThreads, 0);
    assert.equal(channelMessages.length, 0);
  });

  it("flushes buffered pre-tool thinking blocks into the Work Thread once the first tool call opens it", async () => {
    const threadMessages: Array<{ threadId: string; text: string }> = [];
    const channelMessages: string[] = [];
    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-think-1" }),
      sendStarterAndStartThread: async () => ({ messageId: "st-1", threadId: "wt-think-1" }),
      sendThreadMessage: async (threadId, text) => { threadMessages.push({ threadId, text }); },
      sendChannelMessage: async (_ch, text) => { channelMessages.push(text); },
      editChannelMessage: async () => true,
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "Explain bug", 0);
    await mgr.postThinking("s1", "ch-1", "Checking the reducer logic first.", 0);
    await mgr.postToolLine("s1", "ch-1", "🔧 **read** — `reducer.ts`", 0);

    assert.equal(channelMessages.length, 0);
    assert.equal(threadMessages.length, 2);
    assert.equal(threadMessages[0]?.threadId, "wt-think-1");
    assert.match(threadMessages[0]?.text ?? "", /^💭 \*\*Thinking\*\*\n> Checking the reducer logic first\.$/);
    assert.equal(threadMessages[1]?.text, "🔧 **read** — `reducer.ts`");
  });

  it("never posts thinking blocks to the main channel when Work Thread creation fails", async () => {
    const channelMessages: string[] = [];
    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => { throw new Error("Missing Permissions"); },
      sendStarterAndStartThread: async () => { throw new Error("Missing Permissions"); },
      sendThreadMessage: async () => {},
      sendChannelMessage: async (_ch, text) => { channelMessages.push(text); },
      editChannelMessage: async () => true,
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "Explain bug", 0);
    await mgr.postThinking("s1", "ch-1", "Internal chain of thought", 0);
    await mgr.postToolLine("s1", "ch-1", "🔧 **read** — `a.ts`", 0);

    assert.deepEqual(channelMessages, ["🔧 **read** — `a.ts`"]);
  });

  it("waits for in-flight tool result attachments before finishTurn edits starter or archives", async () => {
    const events: string[] = [];
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((r) => { releaseUpload = r; });

    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => ({ threadId: "wt-wait-1" }),
      sendStarterAndStartThread: async () => {
        events.push("start");
        return { messageId: "starter-wait", threadId: "wt-wait-1" };
      },
      sendThreadMessage: async () => { events.push("send-line"); },
      sendThreadAttachment: async () => {
        await uploadGate;
        events.push("upload-result");
        return true;
      },
      sendChannelMessage: async () => {},
      editChannelMessage: async (_ch, _msg, text) => {
        events.push(`edit:${text}`);
        return true;
      },
      archiveThread: async (threadId, reason) => {
        events.push(`archive:${threadId}:${reason}`);
      },
    });

    await mgr.postToolLine("s1", "ch-1", "🔧 **bash** — `cat big.log`", 0);
    const resultP = mgr.postToolResult("s1", "ch-1", { toolName: "bash", output: "z".repeat(3000), isError: false }, 0);
    await new Promise((r) => setImmediate(r));
    const finishP = mgr.finishTurn("s1", 0);
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(events, ["start", "send-line"], "must not edit or archive while attachment upload is in flight");
    releaseUpload();
    await Promise.all([resultP, finishP]);

    assert.deepEqual(events, [
      "start",
      "send-line",
      "upload-result",
      "edit:⚙️ Done (1 tool call)",
      "archive:wt-wait-1:pi turn completed",
    ]);
  });

  it("waits for in-flight thinking posts before clearSession archives the Work Thread", async () => {
    const events: string[] = [];
    let releaseThinking!: () => void;
    const thinkingGate = new Promise<void>((r) => { releaseThinking = r; });

    const mgr = createTurnWorkThreadManager({
      startThreadFromMessage: async () => {
        events.push("start");
        return { threadId: "wt-think-disc" };
      },
      sendStarterAndStartThread: async () => ({ messageId: "st-x", threadId: "wt-think-disc" }),
      sendThreadMessage: async (_threadId, text) => {
        if (text.startsWith("💭")) {
          await thinkingGate;
          events.push("send-thinking");
          return;
        }
        events.push("send-tool");
      },
      sendChannelMessage: async () => {},
      editChannelMessage: async () => true,
      archiveThread: async (threadId, reason) => {
        events.push(`archive:${threadId}:${reason}`);
      },
    });

    mgr.recordAnchor("s1", "ch-1", "prompt-1", "Think", 0);
    await mgr.postToolLine("s1", "ch-1", "🔧 **read** — `a.ts`", 0);
    const thinkP = mgr.postThinking("s1", "ch-1", "Working through edge cases", 0);
    await new Promise((r) => setImmediate(r));
    mgr.clearSession("s1");
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(events, ["start", "send-tool"], "must not archive while thinking send is in flight");
    releaseThinking();
    await thinkP;
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(events, [
      "start",
      "send-tool",
      "send-thinking",
      "archive:wt-think-disc:pi session disconnected",
    ]);
  });
});

describe("setupDiscordBot #ask-user mirror clearing (#1831)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-ask-clear-"));
  const savedEnv = { ...process.env };

  after(() => {
    Object.assign(process.env, savedEnv);
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function bootGuildHarness(opts: {
    onDelete?: (channelId: string, messageId: string) => Promise<void>;
  } = {}) {
    const require_ = createRequire(import.meta.url);
    const discordJsPath = require_.resolve("discord.js");
    const previousCache = (require_.cache as any)[discordJsPath];

    const sentByChannel = new Map<string, Array<{ id: string; content?: string; embeds?: any[]; components?: any[]; allowedMentions?: any }>>();
    const editedMessages: Array<{ channelId: string; messageId: string; content: string; embeds?: any[]; components?: any[]; allowedMentions?: any }> = [];
    const deletedMessages: Array<{ channelId: string; messageId: string }> = [];
    const guildChannelsMap = new Map<string, any>();
    let seq = 800;

    function makeChannelObj(data: { id: string; name: string; type: number; parentId?: string | null; topic?: string | null }) {
      const messagesById = new Map<string, any>();
      const ch: any = {
        id: data.id,
        name: data.name,
        type: data.type,
        parentId: data.parentId ?? null,
        topic: data.topic ?? null,
        guildId: "guild-1831",
        createdTimestamp: Date.now() + seq,
        isTextBased: () => data.type === 0 || data.type === 11,
        send: async (payload: any) => {
          const msgId = `msg-${++seq}`;
          const list = sentByChannel.get(ch.id) ?? [];
          list.push({ id: msgId, ...payload });
          sentByChannel.set(ch.id, list);
          const msgObj = {
            id: msgId,
            pin: async () => {},
            edit: async (patch: any) => {
              editedMessages.push({
                channelId: ch.id,
                messageId: msgId,
                content: String(patch?.content ?? ""),
                embeds: patch?.embeds,
                components: patch?.components,
                allowedMentions: patch?.allowedMentions,
              });
            },
            delete: async () => {
              if (opts.onDelete) await opts.onDelete(ch.id, msgId);
              deletedMessages.push({ channelId: ch.id, messageId: msgId });
              messagesById.delete(msgId);
            },
          };
          messagesById.set(msgId, msgObj);
          return msgObj;
        },
        sendTyping: async () => {},
        messages: {
          fetch: async (id: string) => messagesById.get(id) ?? { edit: async () => {} },
        },
        permissionOverwrites: { set: async () => {} },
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
      user = { id: "bot-1831", tag: "pi-bot#1831" };
      guilds = {
        cache: new Map(),
        fetch: async (id: string) => {
          if (id !== "guild-1831") throw new Error("Unknown Guild");
          return {
            id: "guild-1831",
            channels: {
              fetch: async () => guildChannelsMap,
              create: async (cOpts: any) => {
                const rec = makeChannelObj({
                  id: `ch-${++seq}`,
                  name: cOpts.name,
                  type: cOpts.type,
                  parentId: cOpts.parent ?? null,
                  topic: cOpts.topic ?? null,
                });
                guildChannelsMap.set(rec.id, rec);
                return rec;
              },
            },
          };
        },
      };
      channels = { fetch: async (id: string) => guildChannelsMap.get(id) ?? null };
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

    const runDir = fs.mkdtempSync(path.join(tmp, "run-"));
    const envFile = path.join(runDir, "discord.env");
    const stateFile = path.join(runDir, "discord-state.json");
    fs.writeFileSync(envFile, "");
    process.env.HOME = runDir;
    process.env.PIDASH_DISCORD_ENV_FILE = envFile;
    process.env.PIDASH_DISCORD_STATE_FILE = stateFile;
    process.env.DISCORD_BOT_TOKEN = "secret-token";
    process.env.DISCORD_ALLOWED_USERS = "allowed-user,123456789012345678";
    process.env.DISCORD_ALLOW_ALL = "false";
    process.env.DISCORD_GUILD_ID = "guild-1831";
    process.env.DISCORD_CHANNEL_CLEANUP = "archive";
    process.env.PI_DISCORD_ASK_DELAY_MINUTES = "0";

    const { setupDiscordBot } = await import(`../../../extensions/pidash/discord-bot.ts?ask-clear=${Date.now()}-${Math.random()}`);
    const { createTestDiscordWsHubBridge } = await import("../helpers/discord-ws-hub-harness.ts");
    const sentToPi: Array<{ sessionId: string; payload: any }> = [];
    const piEventHooks: Array<(sessionId: string, event: any) => void> = [];
    const wsHarness = createTestDiscordWsHubBridge({
      piEventHooks,
      sessions: [{ sessionId: "201:/work/beta", cwd: "/work/beta", model: "claude" }],
      onRpc: (rpc) => {
        const sid = rpc.targetSessionId ?? String(rpc.params.sessionId ?? "");
        if (rpc.domain === "runtime" && rpc.method === "prompt") {
          sentToPi.push({ sessionId: sid, payload: { type: "prompt", ...rpc.params } });
        } else if (rpc.domain === "runtime" && rpc.method === "uiResponse") {
          sentToPi.push({ sessionId: sid, payload: { ...rpc.params } });
        } else {
          sentToPi.push({ sessionId: sid, payload: { type: "pidash-command", ...rpc.params } });
        }
      },
    });
    const handle = setupDiscordBot({
      wsHub: wsHarness.bridge,
      allowDuplicate: true,
    });
    for (const listener of clientInstance.listeners("ready")) {
      await listener(clientInstance);
    }
    const status = handle.getStatus();
    const sessionChannelId = status.mappedSessions[0]!.channelId;
    const askChannelId = status.askChannelId!;

    const cleanup = () => {
      handle.stop?.();
      if (previousCache) (require_.cache as any)[discordJsPath] = previousCache;
      else delete (require_.cache as any)[discordJsPath];
    };

    return {
      clientInstance,
      piEventHooks,
      guildChannelsMap,
      sentByChannel,
      editedMessages,
      deletedMessages,
      sentToPi,
      sessionChannelId,
      askChannelId,
      cleanup,
    };
  }

  const hasPromptText = (m: any, needle: string) =>
    String(m.content ?? "").includes(needle) || String(m.embeds?.[0]?.description ?? "").includes(needle);
  const settledText = (e: any) => String(e.embeds?.[0]?.title ?? e.content ?? "");

  it("acks #ask-user button click cleanly before deleting the mirror message", async () => {
    const order: string[] = [];
    const harness = await bootGuildHarness({
      onDelete: async (_channelId, messageId) => {
        order.push(`delete:${messageId}`);
      },
    });
    try {
      for (const hook of harness.piEventHooks) {
        hook("201:/work/beta", { type: "extension_ui_request", id: "req-btn", method: "confirm", title: "Ship release?" });
      }
      await new Promise((r) => setTimeout(r, 25));
      const sessMsg = (harness.sentByChannel.get(harness.sessionChannelId) ?? []).find((m) => hasPromptText(m, "Ship release?"));
      const askMsg = (harness.sentByChannel.get(harness.askChannelId) ?? []).find((m) => hasPromptText(m, "Ship release?"));
      assert.ok(sessMsg && askMsg);

      let releaseAck!: () => void;
      const ackGate = new Promise<void>((resolve) => { releaseAck = resolve; });
      const listenerRun = Promise.all(
        harness.clientInstance.listeners("interactionCreate").map((listener: any) =>
          listener({
            user: { id: "allowed-user", username: "alice" },
            guildId: "guild-1831",
            channelId: harness.askChannelId,
            message: { id: askMsg.id },
            customId: "answer:req-btn:yes",
            isButton: () => true,
            isStringSelectMenu: () => false,
            isRepliable: () => true,
            update: async () => {
              order.push("ack:start");
              await ackGate;
              order.push("ack:done");
            },
          }),
        ),
      );

      await new Promise((r) => setTimeout(r, 15));
      // Simulate fast Pi ui-dismiss arriving while Discord interaction ack is still in flight
      for (const hook of harness.piEventHooks) {
        hook("201:/work/beta", { type: "ui-dismiss", id: "req-btn" });
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(order.includes(`delete:${askMsg.id}`), false, "mirror delete must wait for interaction ack");

      releaseAck();
      await listenerRun;

      assert.deepEqual(order, ["ack:start", "ack:done", `delete:${askMsg.id}`]);
      assert.ok(
        harness.editedMessages.some(
          (e) => e.channelId === harness.sessionChannelId && e.messageId === sessMsg.id && settledText(e).includes("✅ Answered") && Array.isArray(e.components) && e.components.length === 0,
        ),
      );
    } finally {
      harness.cleanup();
    }
  });

  it("falls back to disabled no-mention edit when #ask-user mirror delete fails", async () => {
    const harness = await bootGuildHarness({
      onDelete: async () => {
        throw new Error("Missing Permissions");
      },
    });
    try {
      for (const hook of harness.piEventHooks) {
        hook("201:/work/beta", { type: "extension_ui_request", id: "req-fail-del", method: "confirm", title: "Fallback test?" });
      }
      await new Promise((r) => setTimeout(r, 25));
      const askMsg = (harness.sentByChannel.get(harness.askChannelId) ?? []).find((m) => hasPromptText(m, "Fallback test?"));
      assert.ok(askMsg);

      for (const hook of harness.piEventHooks) {
        hook("201:/work/beta", { type: "ui-dismiss", id: "req-fail-del" });
      }
      await new Promise((r) => setTimeout(r, 25));

      const fallbackEdit = harness.editedMessages.find(
        (e) => e.channelId === harness.askChannelId && e.messageId === askMsg.id,
      );
      assert.ok(fallbackEdit, "expected fallback in-place edit on delete error");
      assert.deepEqual(fallbackEdit.components, []);
      assert.deepEqual(fallbackEdit.allowedMentions, { parse: [], users: [] });
      assert.ok(settledText(fallbackEdit).includes("✅ Answered in TUI"));
    } finally {
      harness.cleanup();
    }
  });

  it("skips fallback edit when #ask-user mirror delete returns Discord 10008 Unknown Message", async () => {
    const harness = await bootGuildHarness({
      onDelete: async () => {
        const err: any = new Error("Unknown Message");
        err.code = 10008;
        throw err;
      },
    });
    try {
      for (const hook of harness.piEventHooks) {
        hook("201:/work/beta", { type: "extension_ui_request", id: "req-10008", method: "confirm", title: "Already gone?" });
      }
      await new Promise((r) => setTimeout(r, 25));
      const sessMsg = (harness.sentByChannel.get(harness.sessionChannelId) ?? []).find((m) => hasPromptText(m, "Already gone?"));
      const askMsg = (harness.sentByChannel.get(harness.askChannelId) ?? []).find((m) => hasPromptText(m, "Already gone?"));
      assert.ok(sessMsg && askMsg);

      for (const hook of harness.piEventHooks) {
        hook("201:/work/beta", { type: "ui-dismiss", id: "req-10008" });
      }
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(harness.editedMessages.some((e) => e.messageId === sessMsg.id && settledText(e).includes("✅ Answered in TUI")));
      assert.equal(harness.editedMessages.some((e) => e.messageId === askMsg.id), false);
    } finally {
      harness.cleanup();
    }
  });

  it("deletes #ask-user mirror on session-channel cancellation while editing session copy", async () => {
    const harness = await bootGuildHarness();
    try {
      for (const hook of harness.piEventHooks) {
        hook("201:/work/beta", { type: "extension_ui_request", id: "req-cancel", method: "confirm", title: "Cancel prompt?" });
      }
      await new Promise((r) => setTimeout(r, 25));
      const sessMsg = (harness.sentByChannel.get(harness.sessionChannelId) ?? []).find((m) => hasPromptText(m, "Cancel prompt?"));
      const askMsg = (harness.sentByChannel.get(harness.askChannelId) ?? []).find((m) => hasPromptText(m, "Cancel prompt?"));
      assert.ok(sessMsg && askMsg);

      for (const listener of harness.clientInstance.listeners("messageCreate")) {
        await listener({
          id: "m-cancel-cmd",
          author: { id: "allowed-user", bot: false },
          channelId: harness.sessionChannelId,
          guildId: "guild-1831",
          content: "/cancel",
          attachments: new Map(),
          reply: async () => {},
        });
      }
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(harness.deletedMessages.some((d) => d.channelId === harness.askChannelId && d.messageId === askMsg.id));
      assert.ok(
        harness.editedMessages.some(
          (e) => e.channelId === harness.sessionChannelId && e.messageId === sessMsg.id && settledText(e).includes("❌ Cancelled") && Array.isArray(e.components) && e.components.length === 0,
        ),
      );
    } finally {
      harness.cleanup();
    }
  });

  it("reuses existing active subagent thread across reconnect under a new sessionId without creating duplicates", async () => {
    const liveSessions = new Set<string>(["15:/git/pi-config", "sub-old"]);
    const fake = createFakeGuildPort({ liveSessions });
    const mgr = createGuildChannelManager(fake.port);

    await mgr.ensureSessionChannel({ sessionId: "15:/git/pi-config", cwd: "/git/pi-config", gitBranch: "main" });
    const first = await mgr.ensureSubagentThread({
      sessionId: "sub-old",
      parentSessionId: "15:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Code review",
    });
    assert.ok(first?.threadId);
    assert.equal(fake.createdThreads.length, 1);

    // Previous subagent session disconnects and reconnects with a new sessionId
    liveSessions.delete("sub-old");
    liveSessions.add("sub-new");
    const second = await mgr.ensureSubagentThread({
      sessionId: "sub-new",
      parentSessionId: "15:/git/pi-config",
      subagentAgent: "worker",
      subagentName: "Code review",
    });
    assert.equal(second?.threadId, first.threadId);
    assert.equal(fake.createdThreads.length, 1, "must reuse existing active thread instead of creating duplicate");
    mgr.dispose();
  });

  it("does not reuse or archive unrelated active Work Threads from prior turns when starting a new turn", async () => {
    const harness = await bootGuildHarness();
    try {
      const archivedIds: string[] = [];
      const priorThread1 = {
        id: "th-existing-1",
        name: "Work: Prior turn alpha",
        parentId: harness.sessionChannelId,
        guildId: "guild-1831",
        archived: false,
        isTextBased: () => true,
        send: async (p: any) => {
          const list = harness.sentByChannel.get("th-existing-1") ?? [];
          list.push(p);
          harness.sentByChannel.set("th-existing-1", list);
          return { id: "m-th-1" };
        },
        setArchived: async () => { archivedIds.push("th-existing-1"); },
      };
      const priorThread2 = {
        id: "th-prior-2",
        name: "Work: Prior turn beta",
        parentId: harness.sessionChannelId,
        guildId: "guild-1831",
        archived: false,
        setArchived: async () => { archivedIds.push("th-prior-2"); },
      };
      harness.guildChannelsMap.set(priorThread1.id, priorThread1);
      harness.guildChannelsMap.set(priorThread2.id, priorThread2);
      const sessionCh = harness.guildChannelsMap.get(harness.sessionChannelId);
      const starterSendsBefore = (harness.sentByChannel.get(harness.sessionChannelId) ?? []).length;
      sessionCh.threads = {
        fetchActive: async () => ({
          threads: new Map([
            [priorThread1.id, priorThread1],
            [priorThread2.id, priorThread2],
          ]),
        }),
      };

      for (const hook of harness.piEventHooks) {
        hook("201:/work/beta", { type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } });
      }
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(
        (harness.sentByChannel.get(harness.sessionChannelId) ?? []).length > starterSendsBefore,
        "must post a fresh starter message instead of hijacking an unrelated prior Work Thread",
      );
      assert.equal(
        (harness.sentByChannel.get("th-existing-1") ?? []).length,
        0,
        "must not write current-turn tool calls into an unrelated prior Work Thread",
      );
      assert.deepEqual(archivedIds, [], "must not silently archive unrelated active Work Threads");
    } finally {
      harness.cleanup();
    }
  });
});
