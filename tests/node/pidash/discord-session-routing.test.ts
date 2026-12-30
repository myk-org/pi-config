/**
 * Direct port-and-adapter tests for the deep Discord session-routing module.
 *
 * Exercises `createDiscordSessionRouter` and `requestSessionEvent` against an
 * in-memory `DiscordRoutingPort` with zero discord.js or filesystem dependency:
 * hydration/allowlist pruning, inbound message/interaction routing, prompt-target
 * lifecycle, watch switching/disconnect, reaction shortcuts, and unified RPC.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  createDiscordSessionRouter,
  requestSessionEvent,
  type DiscordRoutingPort,
  type DiscordRuntimeUserState,
  type RoutingLogger,
  type RoutingSessionRecord,
} from "../../../extensions/pidash/discord-session-routing.ts";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  parseSettingInput,
  resolveSetting,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.ts";
import { emptyState, type PersistedDiscordState } from "../../../extensions/shared/chat/chat-state.ts";

interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  data?: Record<string, unknown>;
}

interface InMemoryHarness {
  port: DiscordRoutingPort;
  persistedWrites: PersistedDiscordState[];
  sentTexts: Array<{ channelId: string; text: string }>;
  commands: Array<{ sessionId: string; payload: Record<string, unknown> }>;
  prompts: Array<{ sessionId: string; payload: { text: string; images?: unknown[] } }>;
  hooks: Array<(sessionId: string, event: any) => void>;
  clearedTyping: DiscordRuntimeUserState[];
  logs: LogEntry[];
  channels: Map<string, any>;
  liveSessions: Map<string, RoutingSessionRecord>;
  setNow(value: number): void;
}

function createInMemoryPort(opts: {
  initialState?: PersistedDiscordState;
  allowedUsers?: string[];
  allowAll?: boolean;
  liveSessions?: RoutingSessionRecord[];
  channels?: Record<string, any>;
  maxThreads?: number;
  createThread?: (parentChannelId: string, name: string, reason: string) => Promise<string>;
  hasSendPermissions?: (channel: any) => boolean;
  sendCommand?: (sessionId: string, payload: Record<string, unknown>) => boolean;
  portOverrides?: Partial<DiscordRoutingPort>;
  now?: number;
} = {}): InMemoryHarness {
  let clock = opts.now ?? 1_000_000;
  let threadCounter = 0;
  const persistedWrites: PersistedDiscordState[] = [];
  const sentTexts: Array<{ channelId: string; text: string }> = [];
  const commands: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
  const prompts: Array<{ sessionId: string; payload: { text: string; images?: unknown[] } }> = [];
  const hooks: Array<(sessionId: string, event: any) => void> = [];
  const clearedTyping: DiscordRuntimeUserState[] = [];
  const logs: LogEntry[] = [];
  const channels = new Map<string, any>(Object.entries(opts.channels ?? {}));
  const liveSessions = new Map<string, RoutingSessionRecord>(
    (opts.liveSessions ?? []).map((s) => [s.sessionId, s]),
  );
  const allowed = new Set(opts.allowedUsers ?? ["u1"]);

  const log: RoutingLogger = {
    debug: (message, data) => logs.push({ level: "debug", message, data }),
    info: (message, data) => logs.push({ level: "info", message, data }),
    warn: (message, data) => logs.push({ level: "warn", message, data }),
    error: (message, data) => logs.push({ level: "error", message, data }),
  };

  const port: DiscordRoutingPort = {
    fetchChannel: async (channelId) => {
      if (!channels.has(channelId)) throw new Error(`unknown channel ${channelId}`);
      return channels.get(channelId);
    },
    hasSendPermissions: opts.hasSendPermissions,
    createThread: opts.createThread ?? (async (_parent, _name, _reason) => {
      threadCounter += 1;
      const id = `thread-${threadCounter}`;
      channels.set(id, { id, guildId: "g1", isTextBased: () => true, send: async () => ({ id: "m1" }) });
      return id;
    }),
    sendText: async (channelId, text) => {
      sentTexts.push({ channelId, text });
      return `msg-${sentTexts.length}`;
    },
    clearTyping: (state) => {
      clearedTyping.push(state);
    },
    listLiveSessions: () => [...liveSessions.values()].map((s) => ({
      sessionId: s.sessionId,
      lastActivity: s.lastActivity ?? 0,
    })),
    isSessionLive: (sessionId) => liveSessions.has(sessionId),
    getSession: (sessionId) => liveSessions.get(sessionId) ?? null,
    getActiveSessions: () => [...liveSessions.values()],
    sendCommand: opts.sendCommand ?? ((sessionId, payload) => {
      if (!liveSessions.has(sessionId)) return false;
      commands.push({ sessionId, payload });
      return true;
    }),
    sendPrompt: (sessionId, payload) => {
      if (!liveSessions.has(sessionId)) return false;
      prompts.push({ sessionId, payload });
      return true;
    },
    subscribeEvents: (hook) => {
      hooks.push(hook);
      return () => {
        const idx = hooks.indexOf(hook);
        if (idx >= 0) hooks.splice(idx, 1);
      };
    },
    readPersistedState: () => opts.initialState
      ? JSON.parse(JSON.stringify(opts.initialState)) as PersistedDiscordState
      : emptyState(),
    writePersistedState: (state) => {
      persistedWrites.push(JSON.parse(JSON.stringify(state)) as PersistedDiscordState);
    },
    isUserAllowed: (userId) => Boolean(opts.allowAll) || allowed.has(userId),
    maxThreads: opts.maxThreads,
    log,
    now: () => clock,
    ...(opts.portOverrides ?? {}),
  };

  return {
    port,
    persistedWrites,
    sentTexts,
    commands,
    prompts,
    hooks,
    clearedTyping,
    logs,
    channels,
    liveSessions,
    setNow: (value: number) => { clock = value; },
  };
}

describe("discord session router: startup hydration", () => {
  it("drops persisted users removed from the allowlist", () => {
    const initial = emptyState();
    initial.users.u1 = { watchedSessionId: "s1", responseChannelId: "dm-u1", updatedAt: 100 };
    initial.users.removed = { watchedSessionId: "s2", responseChannelId: "dm-removed", updatedAt: 100 };
    const harness = createInMemoryPort({ initialState: initial, allowedUsers: ["u1"] });
    const router = createDiscordSessionRouter(harness.port);

    assert.equal(router.runtime.has("u1"), true);
    assert.equal(router.runtime.has("removed"), false);
    assert.equal(harness.persistedWrites.length, 1);
    assert.equal(harness.persistedWrites[0]!.users.removed, undefined);
  });

  it("excludes prompt-only threads from hydrated output targets", () => {
    const initial = emptyState();
    initial.users.u1 = {
      watchedSessionId: "s1",
      responseChannelId: "dm-u1",
      threads: { s1: "t1", s2: "t2" },
      promptOnlyTargets: { s2: true },
      updatedAt: 100,
    };
    const harness = createInMemoryPort({ initialState: initial });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");

    assert.deepEqual(state.targets?.s1, { channelId: "t1", threadId: "t1" });
    assert.equal(state.targets?.s2, undefined);
  });

  it("does not hydrate legacy dmTargets or DM responseChannelId on startup (dedicated server mode only)", () => {
    const initial = emptyState();
    initial.users.u1 = {
      watchedSessionId: "s1",
      responseChannelId: "dm-u1",
      dmChannelId: "dm-u1",
      dmTargets: { s3: "dm-u1" },
      updatedAt: 100,
    };
    const harness = createInMemoryPort({ initialState: initial });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");

    assert.equal(state.responseChannelId, null);
    assert.equal(state.target, null);
    assert.equal(state.targets?.s1, undefined);
    assert.equal(state.targets?.s3, undefined);
  });

  it("purges legacy v1 non-guild responseChannelId and thread targets via purgeNonGuildTargets", async () => {
    const initial = emptyState();
    initial.users.u1 = {
      watchedSessionId: "s1",
      responseChannelId: "legacy-dm-no-dmChannelId",
      threads: { s2: "foreign-guild-thread", s3: "valid-guild-thread" },
      updatedAt: 100,
    };
    const harness = createInMemoryPort({ initialState: initial });
    const router = createDiscordSessionRouter(harness.port);

    const purged = await router.purgeNonGuildTargets(async (id) => id === "valid-guild-thread");
    const state = router.userState("u1");

    assert.ok(purged > 0);
    assert.equal(state.responseChannelId, null);
    assert.equal(state.target, null);
    assert.equal(state.targets?.s1, undefined);
    assert.equal(state.threads?.s2, undefined);
    assert.equal(state.targets?.s2, undefined);
    assert.equal(state.threads?.s3, "valid-guild-thread");
    assert.deepEqual(state.targets?.s3, { channelId: "valid-guild-thread", threadId: "valid-guild-thread" });
  });
});

describe("discord session router: watch switching and disconnect", () => {
  it("creates a guild thread when switching watch in a thread-capable channel", async () => {
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "1:/repo", cwd: "/work/repo", model: "claude" }],
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");

    const res = await router.switchWatch(state, {
      userId: "u1",
      guildId: "g1",
      channelId: "guild-chan",
      canCreateThread: true,
    }, "1:/repo");

    assert.equal(res.ok, true);
    assert.equal(res.threadId, "thread-1");
    assert.equal(state.watchedSessionId, "1:/repo");
    assert.equal(state.threads?.["1:/repo"], "thread-1");
    assert.deepEqual(state.targets?.["1:/repo"], { channelId: "thread-1", threadId: "thread-1" });
    assert.equal(harness.sentTexts.length, 1);
    assert.equal(harness.sentTexts[0]!.channelId, "thread-1");
  });

  it("falls back to the session's dedicated private channel (not the arbitrary command channel) when thread creation fails", async () => {
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "1:/repo", cwd: "/work/repo", model: "claude" }],
      createThread: async () => { throw new Error("Missing Permissions"); },
      portOverrides: {
        getGuildChannelId: (sid) => (sid === "1:/repo" ? "dedicated-private-ch" : null),
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");

    const res = await router.switchWatch(state, {
      userId: "u1",
      guildId: "g1",
      channelId: "public-general",
      canCreateThread: true,
    }, "1:/repo");

    assert.equal(res.ok, true);
    assert.equal(res.threadId, null);
    assert.equal(state.responseChannelId, "dedicated-private-ch");
    assert.deepEqual(state.target, { channelId: "dedicated-private-ch", threadId: null });
    assert.deepEqual(state.targets?.["1:/repo"], { channelId: "dedicated-private-ch", threadId: null });
    assert.match(res.ackText, /<#dedicated-private-ch>/);
  });

  it("fails closed without exposing output to the command channel when thread creation fails and no dedicated channel exists", async () => {
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "1:/repo", cwd: "/work/repo", model: "claude" }],
      createThread: async () => { throw new Error("Missing Permissions"); },
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");

    const res = await router.switchWatch(state, {
      userId: "u1",
      guildId: "g1",
      channelId: "public-general",
      canCreateThread: true,
    }, "1:/repo");

    assert.equal(res.ok, false);
    assert.equal(res.threadId, null);
    assert.equal(state.watchedSessionId, null);
    assert.equal(state.responseChannelId, null);
    assert.equal(state.targets?.["1:/repo"], undefined);
    assert.match(res.ackText, /no dedicated session channel/i);
  });

  it("refuses switching watch outside a guild (DM)", async () => {
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "1:/repo", cwd: "/work/repo", model: "claude" }],
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");

    const res = await router.switchWatch(state, { userId: "u1", guildId: null }, "1:/repo");
    assert.equal(res.ok, false);
    assert.match(res.ackText, /configured Pi Discord server/);
  });

  it("refuses switching watch to a missing session", async () => {
    const harness = createInMemoryPort({ liveSessions: [] });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");

    const res = await router.switchWatch(state, { userId: "u1", guildId: "g1" }, "missing");
    assert.equal(res.ok, false);
    assert.equal(res.ackText, "Session no longer available.");
  });

  it("evicts stale threads beyond maxThreads while protecting pending prompts", async () => {
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s3", cwd: "/work/s3" }],
      maxThreads: 2,
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.threads = { s1: "t-a", s2: "t-b" };
    state.targets = {
      s1: { channelId: "t-a", threadId: "t-a" },
      s2: { channelId: "t-b", threadId: "t-b" },
    };
    state.pendingPrompts = {
      s1: { id: "p1", sessionId: "s1", method: "confirm", options: [], freeText: false, createdAt: 1 },
    };

    await router.switchWatch(state, {
      userId: "u1",
      guildId: "g1",
      channelId: "guild-chan",
      canCreateThread: true,
    }, "s3");

    assert.equal(state.threads.s1, "t-a");
    assert.equal(state.threads.s2, undefined);
    assert.equal(state.targets.s2, undefined);
    assert.equal(state.threads.s3, "thread-1");
  });

  it("resets watch state on disconnect", () => {
    const harness = createInMemoryPort();
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.watchedSessionId = "s1";
    state.threads = { s1: "t1" };
    state.targets = { s1: { channelId: "t1", threadId: "t1" } };
    state.lastPrompts = { s1: { text: "hi", hadImages: false, truncated: false } };
    state.deliveryMuted = false;

    router.disconnectUser(state);

    assert.equal(state.watchedSessionId, null);
    assert.deepEqual(state.threads, {});
    assert.deepEqual(state.targets, {});
    assert.deepEqual(state.lastPrompts, {});
    assert.equal(state.deliveryMuted, true);
    assert.equal(harness.clearedTyping.length, 1);
  });
});

describe("discord session router: inbound, interaction, and reply-target routing", () => {
  it("blocks DM messages in resolveMessageGate (dedicated server mode only)", () => {
    const harness = createInMemoryPort({ allowedUsers: ["u1"] });
    const router = createDiscordSessionRouter(harness.port);

    const gate = router.resolveMessageGate({ userId: "u1", channelId: "dm-u1", guildId: null });
    assert.deepEqual(gate, { allowed: false, reason: "guild-required" });
  });

  it("blocks messages in another user's guild thread", () => {
    const initial = emptyState();
    initial.users.u1 = { watchedSessionId: "s1", responseChannelId: "guild-chan", threads: { s1: "t1" }, updatedAt: 100 };
    const harness = createInMemoryPort({ initialState: initial, allowedUsers: ["u1", "u2"] });
    const router = createDiscordSessionRouter(harness.port);

    const gate = router.resolveMessageGate({ userId: "u2", channelId: "t1", guildId: "g1" });
    assert.deepEqual(gate, { allowed: false, reason: "thread-owned-by-other" });
  });

  it("blocks messages in unowned guild channels", () => {
    const harness = createInMemoryPort({ allowedUsers: ["u1"] });
    const router = createDiscordSessionRouter(harness.port);

    const gate = router.resolveMessageGate({ userId: "u1", channelId: "random-chan", guildId: "g1" });
    assert.deepEqual(gate, { allowed: false, reason: "channel-not-owned" });
  });

  it("falls back to the newest unclaimed live session for an unwatched guild interaction", () => {
    const harness = createInMemoryPort({
      liveSessions: [
        { sessionId: "s1", cwd: "/a", lastActivity: 100 },
        { sessionId: "s2", cwd: "/b", lastActivity: 500 },
      ],
    });
    const router = createDiscordSessionRouter(harness.port);

    const route = router.resolveInteractionRoute({
      kind: "chat-input-command",
      handler: "slash-command",
      fallbackHandler: "slash-command:status",
      commandName: "status",
      channelId: "guild-chan",
      guildId: "g1",
      userId: "u1",
      disconnectedReply: "The selected session is disconnected.",
    });

    assert.equal(route.ok, true);
    if (route.ok) {
      assert.equal(route.sessionId, "s2");
      assert.equal(route.inbound.source, "active");
    }
  });

  it("refuses interaction when channel carries ambiguous live targets", () => {
    const harness = createInMemoryPort({
      liveSessions: [
        { sessionId: "s1", cwd: "/a" },
        { sessionId: "s2", cwd: "/b" },
      ],
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.targets = {
      s1: { channelId: "shared", threadId: null },
      s2: { channelId: "shared", threadId: null },
    };

    const route = router.resolveInteractionRoute({
      kind: "message-context-menu",
      handler: "message-context-menu",
      fallbackHandler: "context-menu",
      channelId: "shared",
      guildId: "g1",
      userId: "u1",
      disconnectedReply: "The watched session is disconnected.",
    });

    assert.equal(route.ok, false);
    if (!route.ok) {
      assert.equal(route.reason, "interaction-ambiguous");
      assert.match(route.reply, /more than one session/);
    }
  });

  it("replaces an archived existing target with the session's guild channel in establishReplyTarget", async () => {
    const harness = createInMemoryPort({
      channels: {
        "old-thread": { id: "old-thread", archived: true, isTextBased: () => true, send: async () => ({ id: "m" }) },
        "guild-s1": { id: "guild-s1", guildId: "g1", isTextBased: () => true, send: async () => ({ id: "m" }) },
      },
      portOverrides: {
        getGuildChannelId: (sid) => (sid === "s1" ? "guild-s1" : null),
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.targets = { s1: { channelId: "old-thread", threadId: "old-thread" } };
    state.promptOnlyTargets = { s1: true };

    const ok = await router.establishReplyTarget(state, "s1", "u1");

    assert.equal(ok, true);
    assert.deepEqual(state.targets.s1, { channelId: "guild-s1", threadId: null });
    assert.equal(state.promptOnlyTargets?.s1, undefined);
    assert.equal(state.deliveryMuted, false);
  });

  it("returns false from establishReplyTarget when no server reply channel is available", async () => {
    const harness = createInMemoryPort();
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");

    const ok = await router.establishReplyTarget(state, "s1", "u1");
    assert.equal(ok, false);
  });
});

describe("discord session router: UI prompts and nudging", () => {
  it("cancels in-flight prompt delivery when ui-dismiss arrives before target creation resolves", async () => {
    let releaseThread!: (id: string) => void;
    const threadPromise = new Promise<string>((resolve) => { releaseThread = resolve; });
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s2", cwd: "/work/bg" }],
      channels: {
        "guild-chan": { id: "guild-chan", guildId: "g1", threads: { create: async () => ({ id: "x" }) } },
      },
      createThread: () => threadPromise,
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.responseChannelId = "guild-chan";

    let asked = 0;
    let dismissed = 0;
    const fakeBridge = {
      onUiEvent: () => { dismissed += 1; },
      askUser: () => { asked += 1; return null; },
    };

    router.handleUiRequest("s2", { type: "extension_ui_request", id: "q1", method: "confirm", title: "Ship?" }, fakeBridge);
    router.handleUiRequest("s2", { type: "ui-dismiss", id: "q1" }, fakeBridge);
    releaseThread("thread-late");
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));

    assert.equal(dismissed, 1);
    assert.equal(asked, 0);
  });

  it("throttles background session nudges within the 60-second window", async () => {
    const harness = createInMemoryPort({ now: 10_000 });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.watchedSessionId = "s1";
    state.target = { channelId: "chan-watch", threadId: "chan-watch" };

    await router.nudgeWatchedChannel("u1", state, "s2", "bg", { channelId: "chan-bg", threadId: "chan-bg" });
    harness.setNow(30_000);
    await router.nudgeWatchedChannel("u1", state, "s2", "bg", { channelId: "chan-bg", threadId: "chan-bg" });
    harness.setNow(75_000);
    await router.nudgeWatchedChannel("u1", state, "s2", "bg", { channelId: "chan-bg", threadId: "chan-bg" });

    assert.equal(harness.sentTexts.length, 2);
    assert.equal(harness.sentTexts[0]!.channelId, "chan-watch");
  });

  it("arms an .unref()'d timer for the session cwd delay without immediate delivery", async () => {
    const scheduled: Array<{ fn: () => void; ms: number; unrefCalled: boolean }> = [];
    let delivered = 0;
    const seenCwds: Array<string | null> = [];
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s1", cwd: "/work/repo-a" }],
      portOverrides: {
        getAskDelayMinutes: (cwd) => {
          seenCwds.push(cwd);
          return 2;
        },
        setTimer: (fn, ms) => {
          const handle = {
            fn,
            ms,
            unrefCalled: false,
            unref() {
              handle.unrefCalled = true;
              return handle;
            },
          };
          scheduled.push(handle);
          return handle as unknown as ReturnType<typeof setTimeout>;
        },
        deliverGuildUiRequest: async () => {
          delivered += 1;
          return "guild-ch-1";
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "Deploy?" }, fakeBridge);
    assert.deepEqual(seenCwds, ["/work/repo-a"]);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]!.ms, 120_000);
    assert.equal(scheduled[0]!.unrefCalled, true);
    assert.equal(delivered, 0);
  });

  it("forwards a delayed prompt to Discord when its timer fires", async () => {
    const scheduled: Array<{ fn: () => void }> = [];
    const delivered: Array<{ sessionId: string; id: string }> = [];
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s1", cwd: "/work/repo-a" }],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: (fn) => {
          const handle = { fn, unref() { return handle; } };
          scheduled.push(handle);
          return handle as unknown as ReturnType<typeof setTimeout>;
        },
        deliverGuildUiRequest: async (sessionId, titled) => {
          delivered.push({ sessionId, id: String(titled.id) });
          return "guild-ch-1";
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "Deploy?" }, fakeBridge);
    scheduled[0]!.fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(delivered, [{ sessionId: "s1", id: "q1" }]);
  });

  it("cancels pending delayed prompt on early ui-dismiss or ui_prompt_end with zero Discord delivery", async () => {
    for (const dismissType of ["ui-dismiss", "ui_prompt_end"] as const) {
      const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
      let guildDelivered = 0;
      let asked = 0;
      const harness = createInMemoryPort({
        liveSessions: [{ sessionId: "s1", cwd: "/work/repo" }],
        portOverrides: {
          getAskDelayMinutes: () => 1,
          setTimer: (fn, ms) => {
            const handle = { fn, ms, cleared: false, unref() { return handle; } };
            scheduled.push(handle);
            return handle as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimer: (handle) => {
            (handle as unknown as { cleared: boolean }).cleared = true;
          },
          deliverGuildUiRequest: async () => {
            guildDelivered += 1;
            return "guild-ch-1";
          },
        },
      });
      const router = createDiscordSessionRouter(harness.port);
      const state = router.userState("u1");
      state.targets = { s1: { channelId: "chan-1", threadId: null } };
      const fakeBridge = {
        onUiEvent: () => {},
        askUser: () => {
          asked += 1;
          return { id: "q1" } as any;
        },
      };

      router.handleUiRequest("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "Proceed?" }, fakeBridge);
      assert.equal(scheduled.length, 1);
      router.handleUiRequest("s1", { type: dismissType, id: "q1" }, fakeBridge);
      assert.equal(scheduled[0]!.cleared, true, `${dismissType} must cancel pending timer`);

      // Even if a stale timer callback somehow fires afterwards, delivery must stay suppressed.
      scheduled[0]!.fn();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(guildDelivered, 0);
      assert.equal(asked, 0);
    }
  });

  it("delivers immediately without arming a timer when ask delay is 0", async () => {
    let timersArmed = 0;
    let guildDelivered = 0;
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s1", cwd: "/work/repo" }],
      portOverrides: {
        getAskDelayMinutes: () => 0,
        setTimer: () => {
          timersArmed += 1;
          return {} as ReturnType<typeof setTimeout>;
        },
        deliverGuildUiRequest: async () => {
          guildDelivered += 1;
          return "guild-ch-1";
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q0", method: "confirm", title: "Immediate?" }, fakeBridge);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timersArmed, 0);
    assert.equal(guildDelivered, 1);
  });

  it("cancels the previous delayed prompt timer when a replacement ui_request arrives for the same session", async () => {
    const scheduled: Array<{ fn: () => void; cleared: boolean }> = [];
    const delivered: string[] = [];
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s1", cwd: "/work/repo" }],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: (fn) => {
          const handle = { fn, cleared: false, unref() { return handle; } };
          scheduled.push(handle);
          return handle as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (handle) => {
          (handle as unknown as { cleared: boolean }).cleared = true;
        },
        deliverGuildUiRequest: async (_sessionId, titled) => {
          delivered.push(String(titled.id));
          return "guild-ch-1";
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "First?" }, fakeBridge);
    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q2", method: "confirm", title: "Second?" }, fakeBridge);
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[0]!.cleared, true);
    assert.equal(scheduled[1]!.cleared, false);

    scheduled[0]!.fn();
    scheduled[1]!.fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(delivered, ["q2"]);
  });

  it("immediately cancels an already-delivered Discord prompt when a delayed replacement ui_request arrives", () => {
    const cancelledGuild: Array<{ sessionId: string; replacementId: string }> = [];
    const dismissedBridgeEvents: Array<{ sessionId: string; id: string }> = [];
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s1", cwd: "/work/repo" }],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: (fn) => ({ fn, unref() { return this; } }) as unknown as ReturnType<typeof setTimeout>,
        cancelActiveGuildUiRequest: (sessionId, replacementId) => {
          cancelledGuild.push({ sessionId, replacementId });
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.pendingPrompts = { s1: { id: "q1" } as any };
    const fakeBridge = {
      onUiEvent: (sessionId: string, ev: any) => {
        dismissedBridgeEvents.push({ sessionId, id: String(ev?.id ?? "") });
      },
      askUser: () => null,
    };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q2", method: "confirm", title: "Replacement?" }, fakeBridge);
    assert.deepEqual(cancelledGuild, [{ sessionId: "s1", replacementId: "q2" }]);
    assert.deepEqual(dismissedBridgeEvents, [{ sessionId: "s1", id: "q1" }]);
  });

  it("invalidates in-flight guild prompt delivery when the session disconnects mid-await", async () => {
    let releaseChannel!: () => void;
    const channelWait = new Promise<void>((resolve) => { releaseChannel = resolve; });
    const scheduled: Array<{ fn: () => void }> = [];
    let endedAfterAwait: boolean | null = null;
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s1", cwd: "/work/repo" }],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: (fn) => {
          const handle = { fn, unref() { return handle; } };
          scheduled.push(handle);
          return handle as unknown as ReturnType<typeof setTimeout>;
        },
        deliverGuildUiRequest: async (_sessionId, _titled, _bridge, isEnded) => {
          await channelWait;
          endedAfterAwait = isEnded();
          return endedAfterAwait ? null : "guild-ch-1";
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "Wait?" }, fakeBridge);
    scheduled[0]!.fn();
    router.cancelPendingUiRequests("s1", "session_removed");
    releaseChannel();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(endedAfterAwait, true);
  });

  it("scopes ended prompt suppression per session so identical prompt IDs do not collide across sessions", async () => {
    const scheduled: Array<{ fn: () => void }> = [];
    const delivered: Array<{ sessionId: string; id: string }> = [];
    const harness = createInMemoryPort({
      liveSessions: [
        { sessionId: "s1", cwd: "/work/repo-1" },
        { sessionId: "s2", cwd: "/work/repo-2" },
      ],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: (fn) => {
          const handle = { fn, unref() { return handle; } };
          scheduled.push(handle);
          return handle as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: () => {},
        deliverGuildUiRequest: async (sessionId, titled) => {
          delivered.push({ sessionId, id: String(titled.id) });
          return `guild-${sessionId}`;
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "same-id", method: "confirm", title: "S1?" }, fakeBridge);
    router.handleUiRequest("s2", { type: "extension_ui_request", id: "same-id", method: "confirm", title: "S2?" }, fakeBridge);
    router.handleUiRequest("s1", { type: "ui-dismiss", id: "same-id" }, fakeBridge);

    scheduled[1]!.fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(delivered, [{ sessionId: "s2", id: "same-id" }]);
  });

  it("cancels pending delayed prompts only for the disconnected session", () => {
    const scheduled: Array<{ fn: () => void; cleared: boolean }> = [];
    const harness = createInMemoryPort({
      liveSessions: [
        { sessionId: "s1", cwd: "/work/repo-1" },
        { sessionId: "s2", cwd: "/work/repo-2" },
      ],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: (fn) => {
          const handle = { fn, cleared: false, unref() { return handle; } };
          scheduled.push(handle);
          return handle as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (handle) => {
          (handle as unknown as { cleared: boolean }).cleared = true;
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "S1?" }, fakeBridge);
    router.handleUiRequest("s2", { type: "extension_ui_request", id: "q2", method: "confirm", title: "S2?" }, fakeBridge);

    assert.equal(router.cancelPendingUiRequests("s1", "session_removed"), 1);
    assert.equal(scheduled[0]!.cleared, true);
    assert.equal(scheduled[1]!.cleared, false);
  });

  it("skips delayed prompt delivery if the session is no longer live when the timer fires", async () => {
    const scheduled: Array<{ fn: () => void }> = [];
    let guildDelivered = 0;
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s2", cwd: "/work/repo-2" }],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: (fn) => {
          const handle = { fn, unref() { return handle; } };
          scheduled.push(handle);
          return handle as unknown as ReturnType<typeof setTimeout>;
        },
        deliverGuildUiRequest: async () => {
          guildDelivered += 1;
          return "guild-ch-1";
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s2", { type: "extension_ui_request", id: "q2", method: "confirm", title: "S2?" }, fakeBridge);
    harness.liveSessions.delete("s2");
    scheduled[0]!.fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(guildDelivered, 0);
  });

  it("clears all pending delayed timers on router shutdown", async () => {
    const scheduled: Array<{ fn: () => void; cleared: boolean }> = [];
    let guildDelivered = 0;
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s1", cwd: "/work/repo" }],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: (fn) => {
          const handle = { fn, cleared: false, unref() { return handle; } };
          scheduled.push(handle);
          return handle as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (handle) => {
          (handle as unknown as { cleared: boolean }).cleared = true;
        },
        deliverGuildUiRequest: async () => {
          guildDelivered += 1;
          return "guild-ch-1";
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "Shutting down?" }, fakeBridge);
    router.shutdown();
    assert.equal(scheduled[0]!.cleared, true);
    scheduled[0]!.fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(guildDelivered, 0);
  });

  it("ignores ui_request events after router shutdown", () => {
    let timersArmed = 0;
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s1", cwd: "/work/repo" }],
      portOverrides: {
        getAskDelayMinutes: () => 1,
        setTimer: () => {
          timersArmed += 1;
          return {} as ReturnType<typeof setTimeout>;
        },
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const fakeBridge = { onUiEvent: () => {}, askUser: () => null };

    router.shutdown();
    router.handleUiRequest("s1", { type: "extension_ui_request", id: "q2", method: "confirm", title: "After shutdown?" }, fakeBridge);
    assert.equal(timersArmed, 0);
  });

  it("declares discord_ask_delay_minutes bounds in settings-keys.json", () => {
    const def = SETTINGS_KEYS.discord_ask_delay_minutes;
    assert.ok(def, "discord_ask_delay_minutes must exist in settings-keys.json");
    assert.equal(def.type, "int");
    assert.equal(def.default, 1);
    assert.equal(def.min, 0);
    assert.equal(def.max, 60);
    assert.equal(def.env, "PI_DISCORD_ASK_DELAY_MINUTES");
    assert.equal(def.group, "Interface & Notifications");
    assert.equal(def.global_only, undefined);

    assert.deepEqual(validateSetting("discord_ask_delay_minutes", 0), { ok: true, value: 0 });
    assert.deepEqual(validateSetting("discord_ask_delay_minutes", 1), { ok: true, value: 1 });
    assert.deepEqual(validateSetting("discord_ask_delay_minutes", 60), { ok: true, value: 60 });
    assert.deepEqual(parseSettingInput("discord_ask_delay_minutes", "5"), { ok: true, value: 5 });
    assert.equal(validateSetting("discord_ask_delay_minutes", -1).ok, false);
    assert.equal(validateSetting("discord_ask_delay_minutes", 61).ok, false);
    assert.equal(validateSetting("discord_ask_delay_minutes", 1.5).ok, false);
    assert.equal(parseSettingInput("discord_ask_delay_minutes", "nope").ok, false);
  });

  it("resolves discord_ask_delay_minutes with project > env > global > default precedence", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "discord-ask-delay-settings-"));
    const prevHome = process.env.HOME;
    const prevEnv = process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    try {
      const homeDir = path.join(tmpRoot, "home");
      const projDir = path.join(tmpRoot, "proj");
      fs.mkdirSync(path.join(homeDir, ".pi"), { recursive: true });
      fs.mkdirSync(path.join(projDir, ".pi"), { recursive: true });
      process.env.HOME = homeDir;
      delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
      clearSettingsCache();

      assert.equal(resolveSetting(projDir, "discord_ask_delay_minutes", { verifyFresh: true })?.value, 1);

      fs.writeFileSync(path.join(homeDir, ".pi", "pi-config-settings.json"), JSON.stringify({ discord_ask_delay_minutes: 4 }));
      assert.equal(resolveSetting(projDir, "discord_ask_delay_minutes", { verifyFresh: true })?.value, 4);

      process.env.PI_DISCORD_ASK_DELAY_MINUTES = "3";
      assert.equal(resolveSetting(projDir, "discord_ask_delay_minutes", { verifyFresh: true })?.value, 3);

      fs.writeFileSync(path.join(projDir, ".pi", "pi-config-settings.json"), JSON.stringify({ discord_ask_delay_minutes: 0 }));
      assert.equal(resolveSetting(projDir, "discord_ask_delay_minutes", { verifyFresh: true })?.value, 0);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevEnv === undefined) delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
      else process.env.PI_DISCORD_ASK_DELAY_MINUTES = prevEnv;
      clearSettingsCache();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("discord session router: reaction shortcuts", () => {
  it("aborts an owned session on stop reaction", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.watchedSessionId = "s1";
    state.target = { channelId: "dm-u1", threadId: null };

    const res = await router.handleReaction({
      userId: "u1",
      channelId: "dm-u1",
      emoji: "⏹",
      deleteMessage: async () => {},
      expectEcho: () => {},
    });

    assert.deepEqual(res, { action: "stop", status: "executed" });
    assert.deepEqual(harness.commands, [{ sessionId: "s1", payload: { command: "abort" } }]);
  });

  it("refuses retry reaction when the remembered prompt was truncated", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.watchedSessionId = "s1";
    state.target = { channelId: "dm-u1", threadId: null };
    state.lastPrompts = { s1: { text: "partial", hadImages: false, truncated: true } };

    const res = await router.handleReaction({
      userId: "u1",
      channelId: "dm-u1",
      emoji: "🔁",
      deleteMessage: async () => {},
      expectEcho: () => {},
    });

    assert.deepEqual(res, { action: "retry", status: "refused" });
    assert.equal(harness.prompts.length, 0);
    assert.match(harness.sentTexts[0]!.text, /too long to keep in full/);
  });

  it("replays remembered prompt with image omission note on retry reaction", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.watchedSessionId = "s1";
    state.target = { channelId: "dm-u1", threadId: null };
    state.lastPrompts = { s1: { text: "fix screenshot", hadImages: true, truncated: false } };

    const echoes: string[] = [];
    const res = await router.handleReaction({
      userId: "u1",
      channelId: "dm-u1",
      emoji: "🔁",
      deleteMessage: async () => {},
      expectEcho: (_s, _sid, text) => echoes.push(text),
    });

    assert.deepEqual(res, { action: "retry", status: "executed" });
    assert.equal(harness.prompts.length, 1);
    assert.match(harness.prompts[0]!.payload.text, /images from the original message are not re-sent/);
    assert.equal(echoes.length, 1);
  });

  it("refuses delete reaction in a channel the user does not own", async () => {
    const harness = createInMemoryPort();
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.target = { channelId: "dm-u1", threadId: null };

    let deleted = false;
    const res = await router.handleReaction({
      userId: "u1",
      channelId: "other-channel",
      emoji: "🗑️",
      deleteMessage: async () => { deleted = true; },
      expectEcho: () => {},
    });

    assert.deepEqual(res, { action: "delete", status: "refused" });
    assert.equal(deleted, false);
  });
});

describe("unified session RPC (requestSessionEvent)", () => {
  it("resolves matching event while ignoring mismatched session or request frames", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);

    const pending = router.requestSessionEvent({
      sessionId: "s1",
      command: "async-list",
      eventType: "async-list",
      timeoutMs: 200,
    });
    assert.equal(harness.hooks.length, 1);
    const reqId = String(harness.commands[0]!.payload.requestId);

    // Wrong session, wrong type, wrong requestId must be ignored.
    harness.hooks[0]!("other", { type: "async-list", requestId: reqId, jobs: [] });
    harness.hooks[0]!("s1", { type: "other-event", requestId: reqId });
    harness.hooks[0]!("s1", { type: "async-list", requestId: "stale-req" });
    harness.hooks[0]!("s1", { type: "async-list", requestId: reqId, jobs: ["a"] });

    const res = await pending;
    assert.equal(res.ok, true);
    if (res.ok) assert.deepEqual(res.value.jobs, ["a"]);
    assert.equal(harness.hooks.length, 0);
  });

  it("takes the answer of another session only when asked to, and only for its own request", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);
    const pending = router.requestSessionEvent({
      sessionId: "s1",
      command: "new-session",
      eventType: "new-session-result",
      timeoutMs: 200,
      fromAnySession: true,
    });
    const requestId = String(harness.commands[0]!.payload.requestId);
    harness.hooks[0]!("s2", { type: "new-session-result", ok: false });
    harness.hooks[0]!("s2", { type: "new-session-result", requestId: "stale-req", ok: false });
    harness.hooks[0]!("s2", { type: "new-session-result", requestId, sessionId: "s2", ok: true });

    const res = await pending;
    assert.ok(res.ok && res.value.ok === true && res.value.sessionId === "s2");
  });

  it("returns disconnected immediately when sendCommand returns false", async () => {
    const harness = createInMemoryPort({ liveSessions: [] });
    const router = createDiscordSessionRouter(harness.port);

    const res = await router.requestSessionEvent({
      sessionId: "gone",
      command: "tasks-list",
      eventType: "tasks-list",
      timeoutMs: 5000,
    });

    assert.deepEqual(res, { ok: false, reason: "disconnected" });
    assert.equal(harness.hooks.length, 0);
  });

  it("returns timeout when no matching event arrives before deadline", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);

    const res = await router.requestSessionEvent({
      sessionId: "s1",
      command: "tasks-list",
      eventType: "tasks-list",
      timeoutMs: 15,
    });

    assert.deepEqual(res, { ok: false, reason: "timeout" });
    assert.equal(harness.hooks.length, 0);
  });

  it("filters malformed models payloads via match predicate in requestModels", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);

    const pending = router.requestModels("s1", 200);
    const reqId = String(harness.commands[0]!.payload.requestId);
    // Non-array models payload should be ignored, valid array should resolve.
    harness.hooks[0]!("s1", { type: "models-list", requestId: reqId, models: "invalid" });
    harness.hooks[0]!("s1", { type: "models-list", requestId: reqId, models: [{ id: "m1" }] });

    const models = await pending;
    assert.deepEqual(models, [{ id: "m1" }]);
    assert.equal(harness.hooks.length, 0);
  });

  it("formats disconnected response in requestPassthrough", async () => {
    const harness = createInMemoryPort({ liveSessions: [] });
    const router = createDiscordSessionRouter(harness.port);

    const disconnected = await router.requestPassthrough("missing", { command: "tasks-list", eventType: "tasks-list", label: "Tasks" }, 20);
    assert.equal(disconnected, "Session is not connected.");
  });

  it("formats timeout response in requestPassthrough", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);

    const timedOut = await router.requestPassthrough("s1", { command: "tasks-list", eventType: "tasks-list", label: "Tasks" }, 15);
    assert.equal(timedOut, "Timed out waiting for the session.");
  });

  it("formats JSON response body in requestPassthrough", async () => {
    const harness = createInMemoryPort({ liveSessions: [{ sessionId: "s1", cwd: "/a" }] });
    const router = createDiscordSessionRouter(harness.port);

    const pending = router.requestPassthrough("s1", { command: "tasks-list", eventType: "tasks-list", label: "Tasks" }, 200);
    const reqId = String(harness.commands.at(-1)!.payload.requestId);
    harness.hooks[0]!("s1", { type: "tasks-list", requestId: reqId, items: [1] });
    const formatted = await pending;
    assert.match(formatted, /^\*\*Tasks\*\*\n```json\n/);
    assert.match(formatted, /"items":\[1\]/);
  });

  it("returns disconnected when sendCommand throws", async () => {
    const hooks: Array<(sessionId: string, event: any) => void> = [];
    const res = await requestSessionEvent(
      {
        subscribeEvents: (hook) => {
          hooks.push(hook);
          return () => {
            const idx = hooks.indexOf(hook);
            if (idx >= 0) hooks.splice(idx, 1);
          };
        },
        sendCommand: () => { throw new Error("socket closed"); },
      },
      { sessionId: "s1", command: "mcp-list", eventType: "mcp-list", timeoutMs: 200 },
    );

    assert.deepEqual(res, { ok: false, reason: "disconnected" });
    assert.equal(hooks.length, 0);
  });
});

describe("guild channel-per-session direct routing", () => {
  it("resolves bound guild session channel directly in message gate and interaction route without /watch", () => {
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s-guild", cwd: "/repo/guild" }],
      portOverrides: {
        resolveGuildChannelSession: (guildId, channelId) =>
          guildId === "g-pinned" && channelId === "ch-guild-1" ? "s-guild" : null,
      },
    });
    const router = createDiscordSessionRouter(harness.port);

    const gate = router.resolveMessageGate({ userId: "u1", channelId: "ch-guild-1", guildId: "g-pinned" });
    assert.equal(gate.allowed, true);
    if (!gate.allowed) return;
    assert.equal(gate.guildChannelSessionId, "s-guild");

    const inbound = router.resolveMessageSession({
      state: gate.state,
      userId: "u1",
      channelId: "ch-guild-1",
      guildId: "g-pinned",
      threadSessionId: gate.threadSessionId,
      guildChannelSessionId: gate.guildChannelSessionId,
    });
    assert.equal(inbound.source, "guild-channel");
    assert.equal(inbound.sessionId, "s-guild");

    const slash = router.resolveInteractionRoute({
      kind: "chat-input-command",
      handler: "slash-command",
      fallbackHandler: "slash-command:status",
      commandName: "status",
      channelId: "ch-guild-1",
      guildId: "g-pinned",
      userId: "u1",
      disconnectedReply: "disconnected",
    });
    assert.equal(slash.ok, true);
    if (slash.ok) assert.equal(slash.sessionId, "s-guild");
  });

  it("handles stop/retry/delete reactions in bound guild channels for allowed users and rejects unauthorized users", async () => {
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s-guild", cwd: "/repo/guild" }],
      allowedUsers: ["u1"],
      portOverrides: {
        resolveGuildChannelSession: (guildId, channelId) =>
          guildId === "g-pinned" && channelId === "ch-guild-1" ? "s-guild" : null,
        getGuildLastPrompt: (sid) =>
          sid === "s-guild" ? { text: "retry me", hadImages: false, truncated: false } : null,
      },
    });
    const router = createDiscordSessionRouter(harness.port);

    const denied = await router.handleReaction({
      userId: "intruder",
      channelId: "ch-guild-1",
      guildId: "g-pinned",
      emoji: "⏹",
      deleteMessage: async () => {},
      expectEcho: () => {},
    });
    assert.equal(denied.status, "unauthorized");

    const stopRes = await router.handleReaction({
      userId: "u1",
      channelId: "ch-guild-1",
      guildId: "g-pinned",
      emoji: "⏹",
      deleteMessage: async () => {},
      expectEcho: () => {},
    });
    assert.equal(stopRes.status, "executed");
    assert.equal(harness.commands[0]?.payload.command, "abort");

    const echoed: string[] = [];
    const retryRes = await router.handleReaction({
      userId: "u1",
      channelId: "ch-guild-1",
      guildId: "g-pinned",
      emoji: "🔁",
      deleteMessage: async () => {},
      expectEcho: () => {},
      expectGuildEcho: (_sid, text) => echoed.push(text),
    });
    assert.equal(retryRes.status, "executed");
    assert.deepEqual(echoed, ["retry me"]);
    assert.equal(harness.prompts[0]?.payload.text, "retry me");
  });

  it("prefers the guild channel's latest prompt over a user's older personal prompt on 🔁 retry", async () => {
    const harness = createInMemoryPort({
      liveSessions: [{ sessionId: "s-guild", cwd: "/repo/guild" }],
      allowedUsers: ["u1"],
      portOverrides: {
        resolveGuildChannelSession: (guildId, channelId) =>
          guildId === "g-pinned" && channelId === "ch-guild-1" ? "s-guild" : null,
        getGuildLastPrompt: (sid) =>
          sid === "s-guild" ? { text: "latest guild prompt", hadImages: false, truncated: false } : null,
      },
    });
    const router = createDiscordSessionRouter(harness.port);
    const state = router.userState("u1");
    state.lastPrompts = { "s-guild": { text: "older dm prompt", hadImages: false, truncated: false } };

    const res = await router.handleReaction({
      userId: "u1",
      channelId: "ch-guild-1",
      guildId: "g-pinned",
      emoji: "🔁",
      deleteMessage: async () => {},
      expectEcho: () => {},
      expectGuildEcho: () => {},
    });

    assert.equal(res.status, "executed");
    assert.equal(harness.prompts[0]?.payload.text, "latest guild prompt");
  });

  it("persists and restores guildChannels atomically through router state", () => {
    const harness = createInMemoryPort();
    const router = createDiscordSessionRouter(harness.port);
    router.setPersistedGuildChannels({
      "s1": {
        channelId: "ch-1",
        channelName: "pi-config",
        guildId: "g-pinned",
        cwd: "/repo/pi-config",
        status: "active",
        updatedAt: 1000,
      },
    });
    assert.equal(router.getPersistedGuildChannels()["s1"]?.channelId, "ch-1");
    assert.equal(harness.persistedWrites.at(-1)?.guildChannels?.["s1"]?.channelName, "pi-config");
  });

  it("stores guildPrChannel in persisted router state", () => {
    const harness = createInMemoryPort();
    const router = createDiscordSessionRouter(harness.port);
    router.setPersistedGuildPrChannel({
      channelId: "ch-pr-1",
      channelName: "pr-ready",
      guildId: "g-pinned",
      updatedAt: 2000,
    });
    assert.equal(router.getPersistedGuildPrChannel()?.channelId, "ch-pr-1");
    assert.equal(harness.persistedWrites.at(-1)?.guildPrChannel?.channelName, "pr-ready");
  });

  it("clears guildPrChannel from persisted router state when set to null", () => {
    const harness = createInMemoryPort();
    const router = createDiscordSessionRouter(harness.port);
    router.setPersistedGuildPrChannel({
      channelId: "ch-pr-1",
      channelName: "pr-ready",
      guildId: "g-pinned",
      updatedAt: 2000,
    });
    router.setPersistedGuildPrChannel(null);
    assert.equal(router.getPersistedGuildPrChannel(), null);
  });

  it("stores prAlerts in persisted router state", () => {
    const harness = createInMemoryPort();
    const router = createDiscordSessionRouter(harness.port);
    router.setPersistedPrAlerts({
      "myk-org/pi-config#1827": {
        repo: "myk-org/pi-config",
        prNumber: 1827,
        headSha: "sha-1111",
        channelId: "ch-pr-1",
        messageId: "msg-1",
        title: "Add #pr-ready",
        url: "https://github.com/myk-org/pi-config/pull/1827",
        status: "ready",
        alertedAt: 2000,
        updatedAt: 2000,
      },
    });
    assert.equal(router.getPersistedPrAlerts()["myk-org/pi-config#1827"]?.messageId, "msg-1");
    assert.equal(harness.persistedWrites.at(-1)?.prAlerts?.["myk-org/pi-config#1827"]?.status, "ready");
  });
});
