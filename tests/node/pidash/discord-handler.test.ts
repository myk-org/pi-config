/**
 * The Discord message handler itself — not just the pure resolvers it calls.
 *
 * `setupDiscordBot` is wiring, so its routing had no test and a regression (say `/stop` going back to
 * `state.watchedSessionId`, or a dead thread spilling into the watched session) passed the suite.
 * This drives the real `messageCreate` and `interactionCreate` handlers in dedicated server mode
 * with a stubbed discord.js and a temp state file.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";

import { setupDiscordBot } from "../../../extensions/pidash/discord-bot.ts";
import { createTestDiscordWsHubBridge, type RecordedDiscordWsRpc } from "../helpers/discord-ws-hub-harness.ts";
import { clearPendingLogLines, getLastFileLogError, getPiLogPath, setLogLevelPin } from "../../../extensions/shared/file-logger.ts";

/** Captures button/modal metadata so interaction tests can inspect custom IDs and labels. */
function anyBuilder(): any {
  const data: Record<string, any> = {};
  const components: any[] = [];
  const proxy: any = new Proxy(
    { data, components },
    {
      get(target, key) {
        if (key === "data") return target.data;
        if (key === "components") return target.components;
        if (key === "toJSON") return () => ({ ...target.data, components: target.components.map((c) => c?.toJSON?.() ?? c) });
        if (key === "setCustomId") return (v: string) => { target.data.custom_id = v; return proxy; };
        if (key === "setLabel") return (v: string) => { target.data.label = v; return proxy; };
        if (key === "setTitle") return (v: string) => { target.data.title = v; return proxy; };
        if (key === "addComponents") return (...items: any[]) => { target.components.push(...items); return proxy; };
        return () => proxy;
      },
    },
  );
  return proxy;
}

const GUILD_ID = "g1";
/** A guild channel that can hold a thread, but thread creation fails here — the fallback target route. */
const PLAIN = "chan-plain";
/** A sendable guild text channel for watch streaming / targets. */
const GUILD_CHAN = "chan-guild";
const ASK_CHAN = "chan-ask";
const THREAD = "chan-3";
const built: FakeClient[] = [];

class FakeClient extends EventEmitter {
  user = { id: "bot-user" };
  deliveries: any[] = [];
  edits: Array<{ channelId: string; messageId: string; payload: any }> = [];
  deletes: Array<{ channelId: string; messageId: string }> = [];
  guilds = { cache: new Map() };
  channels = {
    fetch: async (id: string) => {
      if (id === GUILD_CHAN || id === ASK_CHAN) {
        return {
          id,
          guildId: GUILD_ID,
          isTextBased: () => true,
          send: async (payload: any) => {
            const msgId = `${id}-msg-${this.deliveries.length + 1}`;
            this.deliveries.push({ channelId: id, messageId: msgId, ...payload });
            return { id: msgId };
          },
          messages: {
            fetch: async (messageId: string) => ({
              id: messageId,
              edit: async (payload: any) => {
                this.edits.push({ channelId: id, messageId, payload });
              },
              delete: async () => {
                this.deletes.push({ channelId: id, messageId });
              },
            }),
          },
        };
      }
      if (id === PLAIN) {
        return {
          id,
          guildId: GUILD_ID,
          isTextBased: () => true,
          send: async (payload: any) => { this.deliveries.push(payload); return { id: "reply" }; },
          threads: { create: async () => { throw new Error("Missing Permissions"); } },
        };
      }
      return null;
    },
  };
  constructor(_opts?: unknown) {
    super();
    built.push(this);
  }
  login = async () => {};
  destroy = () => {};
}

// discord-bot.ts resolves discord.js at call time through createRequire, and the require cache is
// per-process — seeding it stubs the module without a real gateway connection.
const require_ = createRequire(import.meta.url);
const discordJsPath = require_.resolve("discord.js");
(require_.cache as any)[discordJsPath] = {
  id: discordJsPath,
  filename: discordJsPath,
  loaded: true,
  exports: new Proxy({}, {
    get: (_t, name) => {
      if (name === "Client") return FakeClient;
      if (name === "GatewayIntentBits" || name === "Partials") {
        return new Proxy({}, { get: (_e, key) => String(key) });
      }
      return class { constructor() { return anyBuilder(); } };
    },
  }),
};

const USER = "u1";
const USER2 = "u2";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-handler-"));
const stateFile = path.join(tmp, "discord-state.json");
const envFile = path.join(tmp, "discord.env");
fs.writeFileSync(envFile, "");

const savedEnv = { ...process.env };
process.env.HOME = tmp;
process.env.PIDASH_DISCORD_STATE_FILE = stateFile;
process.env.PIDASH_DISCORD_ENV_FILE = envFile;
process.env.DISCORD_BOT_TOKEN = "test-token";
process.env.DISCORD_ALLOWED_USERS = USER;
process.env.DISCORD_ALLOW_ALL = "false";
process.env.DISCORD_GUILD_ID = GUILD_ID;
// Default immediate delivery for existing handler routing tests; dedicated delay tests override this explicitly.
process.env.PI_DISCORD_ASK_DELAY_MINUTES = "0";

const activeBotHandles: Array<{ stop?: () => void }> = [];

interface Sent { sessionId: string; type: string; command?: string; id?: string; cancelled?: boolean; confirmed?: boolean }

interface Bot {
  handler: (m: any) => Promise<void>;
  interaction: (i: any) => Promise<void>;
  sends: Sent[];
  /** Emit a real `session.left` event through `createWsHubDiscordBridge`. */
  leaveSession: (sessionId: string) => void;
  /** Emit a real `session.updated` working-state patch through `createWsHubDiscordBridge`. */
  setWorking: (sessionId: string, working: boolean) => void;
  /** Toggle the in-memory `WsHubClient` transport connection state. */
  setConnected: (connected: boolean) => void;
  /** Intercept real `wsClient.rpc(...)` calls emitted by `createWsHubDiscordBridge`. */
  onRpc: (fn: (rpc: RecordedDiscordWsRpc) => Promise<unknown> | unknown) => () => void;
  /** pi -> bot events, as the daemon feeds them. */
  hooks: Array<(sessionId: string, event: any) => void>;
  getStatus: (cwd?: string | null) => ReturnType<ReturnType<typeof setupDiscordBot>["getStatus"]>;
}

/** A bot whose user watches `watchedSessionId` and owns thread chan-3 for s3; `live` decides what is connected. */
function startBot(opts: {
  live: string[];
  watchedSessionId?: string | null;
  threads?: Record<string, string>;
  threadId?: string | null;
  responseChannelId?: string | null;
  cwd?: string;
  /** Per-session `lastActivity`, which decides the newest session when several are connected. */
  lastActivity?: Record<string, number>;
  /** More users in the same guild channel — a shared fallback channel is a real case. */
  extraUsers?: string[];
  /** Optional persisted guildChannels mappings for server reply targets. */
  guildChannels?: Record<string, { channelId: string; channelName: string; guildId: string; status: "active" | "archived" | "kept"; updatedAt: number }>;
  guildAskChannel?: { channelId: string; channelName: string; guildId: string; updatedAt: number };
  guildPrChannel?: { channelId: string; channelName: string; guildId: string; updatedAt: number };
  worktreeOps?: Parameters<typeof setupDiscordBot>[0]["worktreeOps"];
  getUsage?: Parameters<typeof setupDiscordBot>[0]["getUsage"];
  restore?: boolean;
}): Bot {
  const users: Record<string, unknown> = {
    [USER]: {
      watchedSessionId: opts.watchedSessionId === undefined ? "s2" : opts.watchedSessionId,
      responseChannelId: opts.responseChannelId === undefined ? GUILD_CHAN : opts.responseChannelId,
      threads: opts.threads ?? { s3: THREAD },
      threadId: opts.threadId ?? null,
      updatedAt: Date.now(),
    },
  };
  for (const extra of opts.extraUsers ?? []) {
    users[extra] = {
      watchedSessionId: null,
      responseChannelId: opts.responseChannelId ?? GUILD_CHAN,
      threads: {},
      updatedAt: Date.now(),
    };
  }
  if (!opts.restore) {
    fs.writeFileSync(stateFile, JSON.stringify({
      version: 2,
      users,
      ...(opts.guildChannels ? { guildChannels: opts.guildChannels } : {}),
      ...(opts.guildAskChannel ? { guildAskChannel: opts.guildAskChannel } : {}),
      ...(opts.guildPrChannel ? { guildPrChannel: opts.guildPrChannel } : {}),
    }));
  }
  const sends: Sent[] = [];
  const hooks: Array<(sessionId: string, event: any) => void> = [];
  const wsHarness = createTestDiscordWsHubBridge({
    homeDir: tmp,
    piEventHooks: hooks,
    sessions: opts.live.map((sessionId) => ({
      sessionId,
      cwd: opts.cwd ?? "/work",
      supportsImages: true,
      lastActivity: opts.lastActivity?.[sessionId] ?? Date.now(),
    })),
    onRpc: (rpc) => {
      const sessionId = rpc.targetSessionId ?? String(rpc.params.sessionId ?? "");
      if (rpc.domain === "runtime" && rpc.method === "prompt") {
        sends.push({ sessionId, type: "prompt", ...rpc.params } as Sent);
      } else if (rpc.domain === "runtime" && rpc.method === "uiResponse") {
        sends.push({ sessionId, ...rpc.params } as Sent);
      } else if (rpc.domain === "runtime" && rpc.method === "abort") {
        sends.push({ sessionId, type: "pidash-command", command: "abort", ...rpc.params } as Sent);
      } else {
        sends.push({ sessionId, type: "pidash-command", ...rpc.params } as Sent);
      }
    },
  });
  const before = built.length;
  const signals = ["beforeExit", "SIGTERM", "SIGINT"] as const;
  const emitter: NodeJS.EventEmitter = process;
  const previousListeners = new Map(signals.map((signal) => [signal, new Set(emitter.listeners(signal))] as const));
  const handle = setupDiscordBot({
    wsHub: wsHarness.bridge,
    allowDuplicate: true,
    log: () => {},
    ...(opts.worktreeOps ? { worktreeOps: opts.worktreeOps } : {}),
    ...(opts.getUsage ? { getUsage: opts.getUsage } : {}),
  });
  activeBotHandles.push(handle);
  for (const signal of signals) {
    for (const listener of emitter.listeners(signal)) {
      if (!previousListeners.get(signal)!.has(listener)) process.removeListener(signal, listener as (...args: unknown[]) => void);
    }
  }
  assert.equal(built.length, before + 1, "setupDiscordBot built no client");
  return {
    handler: built[built.length - 1]!.listeners("messageCreate")[0] as (m: any) => Promise<void>,
    interaction: built[built.length - 1]!.listeners("interactionCreate")[0] as (i: any) => Promise<void>,
    sends,
    leaveSession: wsHarness.leaveSession,
    setWorking: (sessionId: string, working: boolean) => wsHarness.updateSession(sessionId, { status: working ? "working" : "idle" }),
    setConnected: wsHarness.setConnected,
    onRpc: wsHarness.onRpc,
    hooks,
    getStatus: (cwd?: string | null) => handle.getStatus(cwd),
  };
}

function message(id: string, content: string, replies: string[], opts: { guildId?: string | null; channelId?: string; author?: string } = {}): any {
  return {
    id,
    guildId: opts.guildId === undefined ? GUILD_ID : opts.guildId,
    channelId: opts.channelId ?? THREAD,
    content,
    author: { id: opts.author ?? USER, bot: false },
    reply: async (text: string) => { replies.push(text); },
  };
}

/** onUiRequest delivers questions inside a floating promise; give it turns to settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const LOG_NAME = "pidash-discord";

function readLogs(): string {
  const logPath = getPiLogPath(LOG_NAME);
  assert.ok(logPath, "no session id set: fileLog buffers, so nothing was written");
  assert.ok(logPath.startsWith(tmp + path.sep), `log path escaped the test HOME: ${logPath}`);
  if (!fs.existsSync(logPath)) {
    assert.fail(`nothing was logged at ${logPath} (last write error: ${getLastFileLogError()})`);
  }
  return fs.readFileSync(logPath, "utf8");
}

function pinLevel(level: "debug" | "info"): void {
  setLogLevelPin(LOG_NAME, level);
}

/** A right-click "Ask pi about this message" interaction on a message in `channelId`. */
function contextMenu(replies: string[], opts: { channelId?: string; guildId?: string | null } = {}): any {
  return {
    user: { id: USER, username: "tester" },
    channelId: opts.channelId ?? PLAIN,
    guildId: opts.guildId === undefined ? GUILD_ID : opts.guildId,
    isMessageContextMenuCommand: () => true,
    isRepliable: () => true,
    targetMessage: { content: "look at this", attachments: new Map() },
    reply: async (payload: any) => { replies.push(String(payload?.content ?? "")); },
  };
}

/** A slash command interaction; `replies` records the text of each reply. */
function slash(name: string, replies: string[], opts: { channelId?: string; guildId?: string | null } = {}): any {
  return {
    user: { id: USER, username: "tester" },
    channelId: opts.channelId ?? GUILD_CHAN,
    guildId: opts.guildId === undefined ? GUILD_ID : opts.guildId,
    commandName: name,
    isChatInputCommand: () => true,
    isRepliable: () => true,
    options: { getString: () => null },
    reply: async (payload: any) => { replies.push(String(payload?.content ?? "")); },
  };
}

afterEach(() => {
  while (activeBotHandles.length > 0) {
    try { activeBotHandles.pop()!.stop?.(); } catch {}
  }
});

after(() => {
  while (activeBotHandles.length > 0) {
    try { activeBotHandles.pop()!.stop?.(); } catch {}
  }
  process.env = savedEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("discord messageCreate routing (dedicated server mode)", () => {
  beforeEach(() => {
    clearPendingLogLines();
  });

  function startMappedWorkThreadBot(opts: { threadId: string; threadGuildId?: string }): {
    bot: ReturnType<typeof startBot>;
    workThreadDeliveries: any[];
    mainChannelDeliveries: any[];
    isArchived: () => boolean;
  } {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: null,
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = built.at(-1)!;
    const workThreadDeliveries: any[] = [];
    const mainChannelDeliveries: any[] = [];
    let archived = false;
    const origFetch = client.channels.fetch;
    client.channels.fetch = async (id: string) => {
      if (id === opts.threadId) {
        return {
          id,
          guildId: opts.threadGuildId ?? GUILD_ID,
          isTextBased: () => true,
          archived: false,
          send: async (payload: any) => {
            workThreadDeliveries.push(payload);
            return { id: `${opts.threadId}-msg-${workThreadDeliveries.length}` };
          },
          setArchived: async () => { archived = true; },
        } as any;
      }
      if (id === GUILD_CHAN) {
        return {
          id,
          guildId: GUILD_ID,
          isTextBased: () => true,
          send: async (payload: any) => {
            mainChannelDeliveries.push(payload);
            return {
              id: `starter-${mainChannelDeliveries.length}`,
              startThread: async () => ({ id: opts.threadId }),
            };
          },
          messages: {
            fetch: async (messageId: string) => ({
              id: messageId,
              edit: async (payload: any) => { client.edits.push({ channelId: id, messageId, payload }); },
              delete: async () => {},
            }),
          },
        } as any;
      }
      return origFetch(id);
    };
    return { bot, workThreadDeliveries, mainChannelDeliveries, isArchived: () => archived };
  }

  it("redacts credentials in tool_execution_end output posted to the session Work Thread", async () => {
    const h = startMappedWorkThreadBot({ threadId: "wt-session-redact" });
    const fakeSecret = `ghp_${"K".repeat(40)}`;

    h.bot.hooks[0]!("s1", {
      type: "tool_execution_end",
      toolCallId: "tc-wt-redact",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: `ok ${fakeSecret}` }] },
    });
    await settle();

    const content = String(h.workThreadDeliveries[0]?.content ?? "");
    assert.doesNotMatch(content, /ghp_K+/);
    assert.match(content, /\[REDACTED:GHTOKEN\]/);
  });

  it("blocks Work Thread attachment uploads when the fetched thread belongs to another guild", async () => {
    (globalThis as any).__piConfigSessionId = "cross-guild-work-thread-attachment";
    pinLevel("info");
    try {
      const h = startMappedWorkThreadBot({ threadId: "wt-cross-guild", threadGuildId: "other-guild" });

      h.bot.hooks[0]!("s1", {
        type: "tool_execution_end",
        toolCallId: "tc-cross-guild",
        toolName: "bash",
        isError: false,
        result: { content: [{ type: "text", text: "stdout line\n".repeat(300) }] },
      });
      await settle();

      assert.equal(h.workThreadDeliveries.length, 0, "must never deliver attachments or fallback text to a thread outside the configured guild");
      assert.match(readLogs(), /blocked discord work-thread attachment outside configured guild/);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("blocks outbound delivery to channels outside the configured guild (legacy DM guard)", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      responseChannelId: "legacy-dm-ch",
    });
    const client = built.at(-1)!;
    const origFetch = client.channels.fetch;
    client.channels.fetch = async (id: string) => {
      if (id === "legacy-dm-ch") {
        return {
          id,
          guildId: null,
          isTextBased: () => true,
          send: async (payload: any) => { client.deliveries.push(payload); return { id: "dm-leak" }; },
        } as any;
      }
      return origFetch(id);
    };

    bot.hooks[0]!("s1", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "secret output" }] } });
    await settle();

    assert.equal(client.deliveries.length, 0, "must never deliver messages to a DM channel");
  });

  it("ignores DM messages and messages from other guilds", async () => {
    const bot = startBot({ live: ["s1"], watchedSessionId: "s1", threads: {} });
    const dmReplies: string[] = [];
    await bot.handler(message("dm-ignored", "hello", dmReplies, { guildId: null, channelId: "dm-1" }));
    const otherGuildReplies: string[] = [];
    await bot.handler(message("other-guild-ignored", "hello", otherGuildReplies, { guildId: "other-g", channelId: "ch-other" }));
    assert.deepEqual(bot.sends, []);
    assert.deepEqual(dmReplies, []);
    assert.deepEqual(otherGuildReplies, []);
  });

  it("rejects DM and foreign-guild interactions", async () => {
    const bot = startBot({ live: ["s1"], watchedSessionId: "s1", threads: {} });
    const dmReplies: string[] = [];
    await bot.interaction(slash("status", dmReplies, { guildId: null, channelId: "dm-1" }));
    const otherReplies: string[] = [];
    await bot.interaction(contextMenu(otherReplies, { guildId: "other-g", channelId: "ch-other" }));
    assert.deepEqual(bot.sends, []);
    assert.match(dmReplies[0] ?? "", /configured Pi Discord server/);
    assert.match(otherReplies[0] ?? "", /configured Pi Discord server/);
  });

  it("guild cancel answers the channel asker rather than the watch", async () => {
    const bot = startBot({ live: ["s2", "s9"], watchedSessionId: "s2", threads: { s2: THREAD }, responseChannelId: PLAIN });
    for (const id of ["s2", "s9"]) bot.hooks[0]!(id, { type: "extension_ui_request", id, method: "confirm", title: "Proceed?" });
    await settle();
    await bot.handler(message("cancel-channel-asker", "/cancel", [], { channelId: PLAIN }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.id, s.cancelled]), [["s9", "s9", true]]);
  });

  it("/stop reaches the thread's session, not the watched one", async () => {
    const bot = startBot({ live: ["s2", "s3"] });
    const replies: string[] = [];
    await bot.handler(message("m1", "/stop", replies));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.command]), [["s3", "abort"]]);
    assert.deepEqual(replies, ["⏹️ Stop sent."]);
  });

  it("refuses a dead thread instead of spilling into the watched session", async () => {
    const bot = startBot({ live: ["s2"] });
    const replies: string[] = [];
    await bot.handler(message("m2", "hello", replies));
    assert.deepEqual(bot.sends, []);
    assert.deepEqual(replies, ["That thread's session is not connected."]);
  });

  it("answers the session whose question this channel carries, not the watched one", async () => {
    const bot = startBot({
      live: ["s2", "s5"],
      watchedSessionId: "s2",
      threads: { s2: THREAD },
      responseChannelId: PLAIN,
    });
    bot.hooks[0]!("s5", { type: "extension_ui_request", id: "q5", method: "confirm", title: "Proceed?" });
    await settle();
    bot.hooks[0]!("s2", { type: "extension_ui_request", id: "q2", method: "confirm", title: "Proceed?" });
    await settle();

    const replies: string[] = [];
    await bot.handler(message("m7", "yes", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.id]), [["s5", "q5"]]);
  });

  it("refuses to answer in a channel two sessions deliver into", async () => {
    const bot = startBot({
      live: ["s2", "s9"],
      watchedSessionId: "s2",
      threads: {},
      responseChannelId: PLAIN,
    });
    bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q9", method: "confirm", title: "Proceed?" });
    await settle();
    bot.hooks[0]!("s2", { type: "extension_ui_request", id: "q2", method: "confirm", title: "Proceed?" });
    await settle();

    const replies: string[] = [];
    await bot.handler(message("m8", "yes", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends, []);
    assert.deepEqual(replies, ["This channel carries more than one session. Send in that session's thread or use `/sessions`."]);
  });

  it("answers nothing once the channel's question has expired", async () => {
    mock.timers.enable({ apis: ["Date"] });
    try {
      const bot = startBot({
        live: ["s2", "s5"],
        watchedSessionId: "s2",
        threads: { s2: THREAD },
        responseChannelId: PLAIN,
      });
      bot.hooks[0]!("s5", { type: "extension_ui_request", id: "q5", method: "confirm", title: "Proceed?" });
      await settle();
      mock.timers.tick(60 * 60 * 1000);

      const replies: string[] = [];
      await bot.handler(message("m9", "yes", replies, { channelId: PLAIN }));
      assert.deepEqual(bot.sends.map((s) => s.sessionId), ["s2"]);
      assert.match(replies[0] ?? "", /expired/);
    } finally {
      mock.timers.reset();
    }
  });

  it("active fallback in a guild channel never approves another session's prompt", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s2",
      threads: { s1: THREAD },
      threadId: PLAIN,
      responseChannelId: GUILD_CHAN,
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    bot.hooks[0]!("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "Run dangerous cmd?" });
    await settle();

    const replies: string[] = [];
    await bot.handler(message("unrelated-guild-yes", "yes", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.type]), [["s1", "prompt"]]);

    await bot.handler(message("thread-no", "no", [], { channelId: THREAD }));
    assert.deepEqual(bot.sends.slice(1).map((s) => [s.sessionId, s.id, s.confirmed]), [["s1", "q1", false]]);
  });

  it("active fallback excludes sessions claimed by another Discord user for slash commands", async () => {
    const previousAllowAll = process.env.DISCORD_ALLOW_ALL;
    process.env.DISCORD_ALLOW_ALL = "true";
    try {
      const bot = startBot({ live: ["s1"], watchedSessionId: null, threads: { s1: THREAD }, extraUsers: [USER2] });
      const replies: string[] = [];
      const interaction = slash("stop", replies);
      interaction.user = { id: USER2, username: "other" };
      await bot.interaction(interaction);
      assert.deepEqual(bot.sends, []);
      assert.deepEqual(replies, ["Not watching any session. Use `/sessions` first."]);
    } finally {
      process.env.DISCORD_ALLOW_ALL = previousAllowAll;
    }
  });

  it("preserves an attached voice note when accompanying text answers a pending prompt", async () => {
    const prevKey = process.env.DISCORD_VOICE_STT_API_KEY;
    const prevUrl = process.env.DISCORD_VOICE_STT_URL;
    const prevCmd = process.env.DISCORD_VOICE_STT_CMD;
    const origFetch = globalThis.fetch;
    delete process.env.DISCORD_VOICE_STT_CMD;
    process.env.DISCORD_VOICE_STT_URL = "https://stt.example.com/v1/audio/transcriptions";
    process.env.DISCORD_VOICE_STT_API_KEY = "test-voice-mixed-key"; // pragma: allowlist secret

    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.startsWith("https://cdn.discordapp.com/")) {
        return new Response(Buffer.from("opus-bytes"), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }
      if (url === "https://stt.example.com/v1/audio/transcriptions") {
        return new Response(JSON.stringify({ text: "also run the linter" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    try {
      const bot = startBot({
        live: ["s2"],
        watchedSessionId: "s2",
        threads: {},
        guildChannels: { s2: { channelId: GUILD_CHAN, channelName: "s2", guildId: GUILD_ID, status: "active", updatedAt: Date.now() } },
      });
      for (const hook of bot.hooks) {
        hook("s2", { type: "extension_ui_request", id: "q-voice-mixed", method: "confirm", title: "Deploy now?" });
      }
      await settle();

      const replies: string[] = [];
      const mixedMsg = {
        ...message("voice-answer-plus-audio", "yes", [], { channelId: GUILD_CHAN }),
        attachments: new Map([
          ["a1", { url: "https://cdn.discordapp.com/voice.ogg", name: "voice-message.ogg", contentType: "audio/ogg; codecs=opus", size: 10 }],
        ]),
        reply: async (payload: any) => {
          replies.push(typeof payload === "string" ? payload : String(payload?.content ?? ""));
        },
      };
      await bot.handler(mixedMsg);

      assert.deepEqual(
        bot.sends.find((s) => s.type === "extension_ui_response"),
        { sessionId: "s2", type: "extension_ui_response", id: "q-voice-mixed", confirmed: true },
      );
      assert.ok(replies.includes('🎙️ *"also run the linter"*'));
      const prompts = bot.sends.filter((s) => s.type === "prompt");
      assert.equal(prompts.length, 1);
      assert.equal((prompts[0] as any).text, "also run the linter");
    } finally {
      globalThis.fetch = origFetch;
      if (prevKey === undefined) delete process.env.DISCORD_VOICE_STT_API_KEY;
      else process.env.DISCORD_VOICE_STT_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.DISCORD_VOICE_STT_URL;
      else process.env.DISCORD_VOICE_STT_URL = prevUrl;
      if (prevCmd === undefined) delete process.env.DISCORD_VOICE_STT_CMD;
      else process.env.DISCORD_VOICE_STT_CMD = prevCmd;
    }
  });

  it("rejects forged modal opens on non-freeText approval prompts", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    bot.hooks[0]!("s1", {
      type: "extension_ui_request",
      id: "approval-1",
      method: "select",
      title: "Approve?",
      options: ["Approve", "Deny"],
    });
    await settle();

    const modalsShown: any[] = [];
    const updates: string[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: "answer-modal:approval-1",
      message: { id: "reply" },
      isButton: () => true,
      isRepliable: () => true,
      showModal: async (m: any) => { modalsShown.push(m); },
      update: async (payload: any) => { updates.push(String(payload?.content ?? "")); },
    });
    assert.equal(modalsShown.length, 0);
    assert.match(updates[0] ?? "", /requires choosing one of the listed options/);
  });

  it("refuses /undo while the watched session is busy", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    bot.setWorking("s1", true);

    const replies: string[] = [];
    await bot.interaction(slash("undo", replies));
    assert.match(replies[0] ?? "", /busy/i);
    assert.deepEqual(bot.sends, []);
  });

  it("rejects unsafe traversal paths on /new-session without dispatching a command", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });

    const replies: string[] = [];
    const cmd = slash("new-session", replies);
    cmd.options = { getString: (k: string) => (k === "cwd" ? "/work/../etc" : null) };
    await bot.interaction(cmd);

    assert.match(replies[0] ?? "", /\.\./);
    assert.deepEqual(bot.sends, []);
  });
});

describe("interactive /tasks, /worktrees, and /usage handlers (#1846)", () => {
  function wireTaskResponder(
    bot: Bot,
    tasks: Array<{ id: string; subject: string; status: string; assignee: string }>,
    onComplete?: (parsed: any) => { ok: boolean; error?: string },
  ) {
    bot.onRpc((rpc) => {
      const parsed = rpc.params;
      if (parsed.command === "tasks-list") {
        setImmediate(() => {
          for (const hook of bot.hooks) hook("s1", { type: "tasks-list", tasks });
        });
      } else if (parsed.command === "task-op" && parsed.op === "complete") {
        const result = onComplete ? onComplete(parsed) : { ok: true };
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "task-op-result",
              requestId: parsed.requestId,
              op: "complete",
              taskId: parsed.taskId,
              ...result,
            });
          }
        });
      } else if (parsed.command === "task-op" && (parsed.op === "create" || parsed.op === "delete")) {
        const result = onComplete ? onComplete(parsed) : { ok: true };
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "task-op-result",
              requestId: parsed.requestId,
              op: parsed.op,
              taskId: parsed.taskId ?? "99",
              ...result,
            });
          }
        });
      }
    });
  }

  it("isolates task completion modals opened concurrently across two sessions", async () => {
    const CHAN_S2 = "chan-guild-s2";
    const bot = startBot({
      live: ["s1", "s2"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
        s2: { channelId: CHAN_S2, channelName: "s2", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    bot.onRpc((rpc) => {
      const sid = rpc.targetSessionId;
      if (!sid) return;
      const parsed = rpc.params;
      if (parsed.command === "tasks-list") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook(sid, { type: "tasks-list", tasks: [{ id: "1", subject: `Task in ${sid}`, status: "pending", assignee: "user" }] });
          }
        });
      } else if (parsed.command === "task-op" && parsed.op === "complete") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook(sid, { type: "task-op-result", requestId: parsed.requestId, op: "complete", taskId: parsed.taskId, ok: true });
          }
        });
      }
    });

    const modalsS1: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: "task-complete-modal:1",
      isButton: () => true,
      isRepliable: () => true,
      showModal: async (m: any) => { modalsS1.push(m.toJSON()); },
      reply: async () => {},
      update: async () => {},
    });
    const modalsS2: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: CHAN_S2,
      guildId: GUILD_ID,
      customId: "task-complete-modal:1",
      isButton: () => true,
      isRepliable: () => true,
      showModal: async (m: any) => { modalsS2.push(m.toJSON()); },
      reply: async () => {},
      update: async () => {},
    });

    const replies: string[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: modalsS1[0].custom_id,
      isModalSubmit: () => true,
      isRepliable: () => true,
      fields: { getTextInputValue: () => "done s1" },
      deferReply: async () => {},
      editReply: async (p: any) => { replies.push(String(p?.content ?? "")); },
    });

    const completes = bot.sends.filter((s: any) => s.command === "task-op" && s.op === "complete");
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.sessionId, "s1");
    assert.match(replies[0] ?? "", /Completed/);
  });

  it("refuses completing an agent-assigned task from Discord", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    wireTaskResponder(bot, [{ id: "1", subject: "Agent task", status: "in_progress", assignee: "llm" }]);

    const replies: string[] = [];
    const cmd = slash("tasks", replies);
    cmd.options = {
      getString: (k: string) => (k === "action" ? "complete" : k === "id" ? "1" : null),
    };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { replies.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    assert.equal(bot.sends.some((s: any) => s.command === "task-op"), false);
    assert.match(replies[0] ?? "", /only `\[you\]` user-assigned tasks can be completed/i);
  });

  it("refuses deleting an in_progress task via /tasks action:delete", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    wireTaskResponder(bot, [{ id: "5", subject: "Running step", status: "in_progress", assignee: "llm" }]);

    const replies: string[] = [];
    const cmd = slash("tasks", replies);
    cmd.options = {
      getString: (k: string) => (k === "action" ? "delete" : k === "id" ? "5" : null),
    };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { replies.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    assert.equal(bot.sends.some((s: any) => s.command === "task-op"), false);
    assert.match(replies[0] ?? "", /Only pending tasks can be deleted/);
  });

  it("requires explicit confirmation button before calling guarded worktree remove", async () => {
    const removeCalls: Array<{ cwd: string; paths: unknown; opts: any }> = [];
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      cwd: "/repo",
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      worktreeOps: {
        load: async () => ({
          cwd: "/repo",
          linkedCount: 1,
          dirtyCount: 0,
          inLinkedWorktree: false,
          worktrees: [
            {
              id: "/repo/.worktrees/old-branch",
              path: "/repo/.worktrees/old-branch",
              relativePath: ".worktrees/old-branch",
              label: "old-branch",
              head: "abc1234",
              branch: "feat/old",
              detached: false,
              bare: false,
              isMain: false,
              isCurrent: false,
              locked: false,
              prunable: false,
              dirtyText: "clean",
              tags: [],
              peers: [],
              canRemove: true,
            },
          ],
        }),
        prune: async () => ({ op: "prune", ok: true, message: "ok", pruned: [], removedGhosts: [], skippedGhosts: [] }),
        remove: async (_sid, cwd, paths, opts) => {
          removeCalls.push({ cwd, paths, opts });
          return { op: "remove", ok: true, message: "Removed worktree: .worktrees/old-branch", removed: ["/repo/.worktrees/old-branch"], failed: [] };
        },
      },
    });

    const confirmPayloads: any[] = [];
    const cmd = slash("worktrees", []);
    cmd.options = {
      getString: (k: string) => (k === "action" ? "remove" : k === "target" ? "feat/old" : null),
    };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { confirmPayloads.push(p); };
    await bot.interaction(cmd);

    assert.equal(removeCalls.length, 0, "must not remove before button confirmation");
    const confirmButtonId = confirmPayloads[0].components[0].toJSON().components[0].custom_id;
    assert.match(confirmButtonId, /^wt-remove-confirm:/);

    const finalReplies: string[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: confirmButtonId,
      isButton: () => true,
      isRepliable: () => true,
      deferUpdate: async () => {},
      editReply: async (p: any) => { finalReplies.push(String(p?.content ?? "")); },
      update: async (p: any) => { finalReplies.push(String(p?.content ?? "")); },
    });

    assert.equal(removeCalls.length, 1);
    assert.deepEqual(removeCalls[0]?.paths, ["/repo/.worktrees/old-branch"]);
    assert.deepEqual(removeCalls[0]?.opts?.expectedByPath, {
      "/repo/.worktrees/old-branch": { head: "abc1234", branch: "feat/old" },
    });
    assert.match(finalReplies[0] ?? "", /Removed worktree/);
  });

  it("rejects worktree removal confirmation clicked by a different user", async () => {
    const prevAllowed = process.env.DISCORD_ALLOWED_USERS;
    process.env.DISCORD_ALLOWED_USERS = `${USER},${USER2}`;
    let removeCalled = false;
    try {
      const bot = startBot({
        live: ["s1"],
        watchedSessionId: "s1",
        threads: {},
        cwd: "/repo",
        extraUsers: [USER2],
        guildChannels: {
          s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
        },
        worktreeOps: {
          load: async () => ({
            cwd: "/repo",
            linkedCount: 1,
            dirtyCount: 0,
            inLinkedWorktree: false,
            worktrees: [
              {
                id: "/repo/.worktrees/owner-check",
                path: "/repo/.worktrees/owner-check",
                relativePath: ".worktrees/owner-check",
                label: "owner-check",
                head: "1111111",
                branch: "feat/owner",
                detached: false,
                bare: false,
                isMain: false,
                isCurrent: false,
                locked: false,
                prunable: false,
                dirtyText: "clean",
                tags: [],
                peers: [],
                canRemove: true,
              },
            ],
          }),
          prune: async () => ({ op: "prune", ok: true, message: "ok", pruned: [], removedGhosts: [], skippedGhosts: [] }),
          remove: async () => {
            removeCalled = true;
            return { op: "remove", ok: true, message: "Removed", removed: [], failed: [] };
          },
        },
      });

      const confirmPayloads: any[] = [];
      const cmd = slash("worktrees", []);
      cmd.options = { getString: (k: string) => (k === "action" ? "remove" : k === "target" ? "feat/owner" : null) };
      cmd.deferReply = async () => {};
      cmd.editReply = async (p: any) => { confirmPayloads.push(p); };
      await bot.interaction(cmd);

      const confirmButtonId = confirmPayloads[0].components[0].toJSON().components[0].custom_id;
      const updates: string[] = [];
      await bot.interaction({
        user: { id: USER2, username: "other" },
        channelId: GUILD_CHAN,
        guildId: GUILD_ID,
        customId: confirmButtonId,
        isButton: () => true,
        isRepliable: () => true,
        update: async (p: any) => { updates.push(String(p?.content ?? "")); },
      });

      assert.equal(removeCalled, false);
      assert.match(updates[0] ?? "", /Only the user who requested this removal/);
    } finally {
      process.env.DISCORD_ALLOWED_USERS = prevAllowed;
    }
  });

  it("rejects an expired worktree removal confirmation token", async () => {
    let removeCalled = false;
    const origNow = Date.now;
    let fakeNow = 1_750_000_000_000;
    Date.now = () => fakeNow;
    try {
      const bot = startBot({
        live: ["s1"],
        watchedSessionId: "s1",
        threads: {},
        cwd: "/repo",
        guildChannels: {
          s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: fakeNow },
        },
        worktreeOps: {
          load: async () => ({
            cwd: "/repo",
            linkedCount: 1,
            dirtyCount: 0,
            inLinkedWorktree: false,
            worktrees: [
              {
                id: "/repo/.worktrees/expire-check",
                path: "/repo/.worktrees/expire-check",
                relativePath: ".worktrees/expire-check",
                label: "expire-check",
                head: "1111111",
                branch: "feat/expire",
                detached: false,
                bare: false,
                isMain: false,
                isCurrent: false,
                locked: false,
                prunable: false,
                dirtyText: "clean",
                tags: [],
                peers: [],
                canRemove: true,
              },
            ],
          }),
          prune: async () => ({ op: "prune", ok: true, message: "ok", pruned: [], removedGhosts: [], skippedGhosts: [] }),
          remove: async () => {
            removeCalled = true;
            return { op: "remove", ok: true, message: "Removed", removed: [], failed: [] };
          },
        },
      });

      const confirmPayloads: any[] = [];
      const cmd = slash("worktrees", []);
      cmd.options = { getString: (k: string) => (k === "action" ? "remove" : k === "target" ? "feat/expire" : null) };
      cmd.deferReply = async () => {};
      cmd.editReply = async (p: any) => { confirmPayloads.push(p); };
      await bot.interaction(cmd);

      fakeNow += 6 * 60 * 1000;
      const confirmButtonId = confirmPayloads[0].components[0].toJSON().components[0].custom_id;
      const updates: string[] = [];
      await bot.interaction({
        user: { id: USER, username: "tester" },
        channelId: GUILD_CHAN,
        guildId: GUILD_ID,
        customId: confirmButtonId,
        isButton: () => true,
        isRepliable: () => true,
        update: async (p: any) => { updates.push(String(p?.content ?? "")); },
      });

      assert.equal(removeCalled, false);
      assert.match(updates[0] ?? "", /confirmation expired/i);
    } finally {
      Date.now = origNow;
    }
  });

  it("refuses removing a hard-blocked worktree without showing confirm buttons", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      cwd: "/repo",
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      worktreeOps: {
        load: async () => ({
          cwd: "/repo",
          linkedCount: 1,
          dirtyCount: 0,
          inLinkedWorktree: false,
          worktrees: [
            {
              id: "/repo/.worktrees/peer-busy",
              path: "/repo/.worktrees/peer-busy",
              relativePath: ".worktrees/peer-busy",
              label: "peer-busy",
              head: "abc1234",
              branch: "feat/peer",
              detached: false,
              bare: false,
              isMain: false,
              isCurrent: false,
              locked: false,
              prunable: false,
              dirtyText: "clean",
              tags: [],
              peers: [{ name: "peer-1", project: "repo", cwd: "/repo/.worktrees/peer-busy", busy: true, pid: 99, purpose: "work" }],
              canRemove: false,
              removeBlockedReason: "Active COMS peer running in worktree",
            },
          ],
        }),
        prune: async () => ({ op: "prune", ok: true, message: "ok", pruned: [], removedGhosts: [], skippedGhosts: [] }),
        remove: async () => { throw new Error("should not be called"); },
      },
    });

    const payloads: any[] = [];
    const cmd = slash("worktrees", []);
    cmd.options = { getString: (k: string) => (k === "action" ? "remove" : k === "target" ? "feat/peer" : null) };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { payloads.push(p); };
    await bot.interaction(cmd);

    assert.equal(payloads[0]?.components, undefined);
    assert.match(payloads[0]?.content ?? "", /Active COMS peer/);
  });
});
