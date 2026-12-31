/**
 * Direct port-and-adapter tests for the deep Discord session-routing module.
 *
 * Exercises `createDiscordSessionRouter` and `requestSessionEvent` against an
 * in-memory `DiscordRoutingPort` with zero discord.js or filesystem dependency:
 * hydration/allowlist pruning, inbound message/interaction routing, prompt-target
 * lifecycle, watch switching/disconnect, reaction shortcuts, and unified RPC.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createDiscordSessionRouter,
  type DiscordRoutingPort,
  type DiscordRuntimeUserState,
  type RoutingLogger,
  type RoutingSessionRecord,
} from "../../../extensions/pidash/discord-session-routing.ts";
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
});

describe("discord session router: watch switching and disconnect", () => {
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
});

describe("discord session router: inbound, interaction, and reply-target routing", () => {
  it("blocks messages in another user's guild thread", () => {
    const initial = emptyState();
    initial.users.u1 = { watchedSessionId: "s1", responseChannelId: "guild-chan", threads: { s1: "t1" }, updatedAt: 100 };
    const harness = createInMemoryPort({ initialState: initial, allowedUsers: ["u1", "u2"] });
    const router = createDiscordSessionRouter(harness.port);

    const gate = router.resolveMessageGate({ userId: "u2", channelId: "t1", guildId: "g1" });
    assert.deepEqual(gate, { allowed: false, reason: "thread-owned-by-other" });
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
});

describe("discord session router: reaction shortcuts", () => {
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
});

describe("guild channel-per-session direct routing", () => {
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
});
