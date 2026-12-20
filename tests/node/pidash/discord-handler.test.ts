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
import { after, beforeEach, describe, it, mock } from "node:test";

import { setupDiscordBot } from "../../../extensions/pidash/discord-bot.ts";
import { createMockDiscordWsBridge } from "../helpers/mock-discord-ws-bridge.ts";
import { readGlobalAfkPresence } from "../../../extensions/shared/afk-presence.ts";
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

interface Sent { sessionId: string; type: string; command?: string; id?: string; cancelled?: boolean; confirmed?: boolean }

interface Bot {
  handler: (m: any) => Promise<void>;
  interaction: (i: any) => Promise<void>;
  sends: Sent[];
  clients: Map<string, any>;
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
  const piClients = new Map<string, any>();
  for (const sessionId of opts.live) {
    piClients.set(sessionId, {
      session: { sessionId, active: true, cwd: opts.cwd ?? "/work", supportsImages: true, lastActivity: opts.lastActivity?.[sessionId] ?? Date.now() },
      ws: { send: (raw: string) => sends.push({ sessionId, ...JSON.parse(raw) }) },
      replaying: false,
    });
  }
  const hooks: Array<(sessionId: string, event: any) => void> = [];
  const before = built.length;
  const signals = ["beforeExit", "SIGTERM", "SIGINT"] as const;
  const emitter: NodeJS.EventEmitter = process;
  const previousListeners = new Map(signals.map((signal) => [signal, new Set(emitter.listeners(signal))] as const));
  const handle = setupDiscordBot({
    wsHub: createMockDiscordWsBridge({ clients: piClients, piEventHooks: hooks, homeDir: tmp }),
    allowDuplicate: true,
    log: () => {},
    ...(opts.worktreeOps ? { worktreeOps: opts.worktreeOps } : {}),
    ...(opts.getUsage ? { getUsage: opts.getUsage } : {}),
  });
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
    clients: piClients,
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

after(() => {
  process.env = savedEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("discord messageCreate routing (dedicated server mode)", () => {
  beforeEach(() => {
    clearPendingLogLines();
  });

  it("never opens a Work Thread in a non-session guild channel", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      responseChannelId: PLAIN,
    });
    const client = built.at(-1)!;
    let startThreadCalled = false;
    const origFetch = client.channels.fetch;
    client.channels.fetch = async (id: string) => {
      const ch: any = await origFetch(id);
      if (id === PLAIN && ch) {
        return {
          ...ch,
          send: async (payload: any) => {
            client.deliveries.push(payload);
            return {
              id: "msg-inline",
              startThread: async () => { startThreadCalled = true; return { id: "wt-bad" }; },
            };
          },
        };
      }
      return ch;
    };

    bot.hooks[0]!("s1", { type: "tool_execution_start", toolCallId: "tc-non-session", toolName: "bash", args: { command: "echo hi" } });
    await settle();

    assert.equal(startThreadCalled, false, "must not start a Work Thread in an unmapped guild channel");
    assert.ok(client.deliveries.some((p) => String(p.content ?? "").includes("bash")));
  });

  it("suppresses tool_execution_end outputs in non-session guild channels", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      responseChannelId: PLAIN,
    });
    const client = built.at(-1)!;

    bot.hooks[0]!("s1", {
      type: "tool_execution_end",
      toolCallId: "tc-non-session-out",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "sensitive verbose stdout" }] },
    });
    await settle();

    assert.equal(client.deliveries.length, 0, "must never post tool outputs in a non-session channel");
  });

  it("suppresses thinking_delta blocks in non-session guild channels", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      responseChannelId: PLAIN,
    });
    const client = built.at(-1)!;

    bot.hooks[0]!("s1", {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "internal reasoning text" },
    });
    bot.hooks[0]!("s1", {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end" },
    });
    await settle();

    assert.equal(client.deliveries.length, 0, "must never post thinking blocks in a non-session channel");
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

  it("routes tool_execution_end output into the session Work Thread without posting to the main channel", async () => {
    const h = startMappedWorkThreadBot({ threadId: "wt-session-route" });

    h.bot.hooks[0]!("s1", {
      type: "tool_execution_start",
      toolCallId: "tc-wt-route",
      toolName: "bash",
      args: { command: "echo ok" },
    });
    h.bot.hooks[0]!("s1", {
      type: "tool_execution_end",
      toolCallId: "tc-wt-route",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "stdout payload" }] },
    });
    await settle();

    assert.equal(h.mainChannelDeliveries.length, 1, "main channel should only receive the compact starter message");
    assert.equal(h.workThreadDeliveries.length, 2);
    assert.match(String(h.workThreadDeliveries[1]?.content ?? ""), /✅ \*\*bash\*\*\n```\nstdout payload\n```/);
  });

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

  it("auto-archives the session Work Thread on agent_end after tool output posts", async () => {
    const h = startMappedWorkThreadBot({ threadId: "wt-session-archive" });

    h.bot.hooks[0]!("s1", {
      type: "tool_execution_end",
      toolCallId: "tc-wt-arch",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "done" }] },
    });
    h.bot.hooks[0]!("s1", { type: "agent_end" });
    await settle();

    assert.equal(h.isArchived(), true, "Work Thread should auto-archive on agent_end");
  });

  it("flushes buffered thinking_delta blocks into the session Work Thread when a tool call opens it", async () => {
    const h = startMappedWorkThreadBot({ threadId: "wt-session-think" });

    h.bot.hooks[0]!("s1", {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "Checking files first." },
    });
    h.bot.hooks[0]!("s1", {
      type: "tool_execution_start",
      toolCallId: "tc-wt-think",
      toolName: "read",
      args: { path: "index.ts" },
    });
    await settle();

    assert.equal(h.mainChannelDeliveries.length, 1, "main channel should only receive the compact starter message");
    assert.equal(h.workThreadDeliveries.length, 2);
    assert.match(String(h.workThreadDeliveries[0]?.content ?? ""), /💭 \*\*Thinking\*\*\n> Checking files first\./);
    assert.match(String(h.workThreadDeliveries[1]?.content ?? ""), /🔧 \*\*read\*\*/);
  });

  it("uploads large tool outputs as attachments inside the session Work Thread", async () => {
    const h = startMappedWorkThreadBot({ threadId: "wt-session-att" });

    h.bot.hooks[0]!("s1", {
      type: "tool_execution_end",
      toolCallId: "tc-att-1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "stdout line\n".repeat(300) }] },
    });
    await settle();

    assert.equal(h.workThreadDeliveries.length, 1);
    assert.equal(h.workThreadDeliveries[0]?.files?.[0]?.name, "output.txt");
    assert.match(String(h.workThreadDeliveries[0]?.content ?? ""), /Full output attached as `output\.txt`/);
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

  it("ordinary fallback refuses when no server reply channel is available", async () => {
    const bot = startBot({ live: ["s1"], watchedSessionId: null, threads: {}, threadId: PLAIN, responseChannelId: PLAIN });
    const replies: string[] = [];
    await bot.handler(message("ordinary-no-guild-target", "continue", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends, []);
    assert.match(replies.join("\n"), /server reply channel/);
  });

  it("file failure logs omit private filenames", async () => {
    (globalThis as any).__piConfigSessionId = "private-file-failure-log";
    pinLevel("info");
    try {
      const bot = startBot({ live: ["s1"], watchedSessionId: null, threads: {}, cwd: tmp });
      const interaction = slash("file", []);
      interaction.options.getString = () => "sensitive-name.txt";
      await bot.interaction(interaction);
      assert.match(readLogs(), /workspace file delivery failed/);
      assert.doesNotMatch(readLogs(), /sensitive-name/);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("target routing records its session identity", async () => {
    (globalThis as any).__piConfigSessionId = "target-routing-log";
    pinLevel("debug");
    try {
      const bot = startBot({ live: ["s1"], watchedSessionId: null, threads: { s1: GUILD_CHAN } });
      await bot.handler(message("target-log", "continue", [], { channelId: GUILD_CHAN }));
      assert.match(readLogs(), /discord_inbound_routed/);
      assert.match(readLogs(), /"inboundSessionId":"s1"/);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("menu refreshes cached targets and falls back to the session's guild channel", async () => {
    const bot = startBot({
      live: ["s3"],
      watchedSessionId: null,
      guildChannels: {
        s3: { channelId: GUILD_CHAN, channelName: "s3", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = built.at(-1)!;
    const fetch = client.channels.fetch;
    client.channels.fetch = async (id: string, options?: any) => id === THREAD
      ? options?.force ? null : { id, isTextBased: () => true, send: async () => ({ id: "stale" }) } as any
      : fetch(id);
    await bot.interaction(contextMenu([], { channelId: THREAD }));
    bot.hooks[0]!("s3", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "fresh target answer" } });
    bot.hooks[0]!("s3", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "fresh target answer" }] } });
    await settle();
    assert.match(JSON.stringify(client.deliveries), /fresh target answer/);
  });

  it("menu refuses forwarding when no valid server reply channel is available", async () => {
    const bot = startBot({ live: ["s3"], watchedSessionId: null });
    const replies: string[] = [];
    await bot.interaction(contextMenu(replies, { channelId: THREAD }));
    assert.deepEqual(bot.sends, []);
    assert.match(replies.join("\n"), /server reply channel/);
  });

  it("slash respects channel identity before newest recency", async () => {
    const bot = startBot({ live: ["s1", "s3"], watchedSessionId: null, lastActivity: { s1: 999, s3: 1 } });
    await bot.interaction(slash("stop", [], { channelId: THREAD }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.command]), [["s3", "abort"]]);
  });

  it("slash preserves disconnected thread identity", async () => {
    const bot = startBot({ live: ["s1"], watchedSessionId: null });
    const replies: string[] = [];
    await bot.interaction(slash("stop", replies, { channelId: THREAD }));
    assert.deepEqual(bot.sends, []);
    assert.match(replies.join("\n"), /disconnected|not connected/i);
  });

  it("guild cancel refuses multiple channel askers", async () => {
    const bot = startBot({ live: ["s1", "s3"], watchedSessionId: null, threads: {}, responseChannelId: PLAIN });
    for (const id of ["s1", "s3"]) bot.hooks[0]!(id, { type: "extension_ui_request", id, method: "confirm", title: "Proceed?" });
    await settle();
    const replies: string[] = [];
    await bot.handler(message("cancel-conflict", "/cancel", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends, []);
    assert.match(replies[0]!, /more than one session/);
  });

  it("guild cancel answers the channel asker rather than the watch", async () => {
    const bot = startBot({ live: ["s2", "s9"], watchedSessionId: "s2", threads: { s2: THREAD }, responseChannelId: PLAIN });
    for (const id of ["s2", "s9"]) bot.hooks[0]!(id, { type: "extension_ui_request", id, method: "confirm", title: "Proceed?" });
    await settle();
    await bot.handler(message("cancel-channel-asker", "/cancel", [], { channelId: PLAIN }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.id, s.cancelled]), [["s9", "s9", true]]);
  });

  it("menu reports shared-channel ambiguity on every attempt", async () => {
    (globalThis as any).__piConfigSessionId = "menu-conflict-every-refusal";
    pinLevel("info");
    try {
      const bot = startBot({ live: ["s1", "s3"], watchedSessionId: null, threads: {}, responseChannelId: PLAIN });
      for (const id of ["s1", "s3"]) bot.hooks[0]!(id, { type: "extension_ui_request", id, method: "confirm", title: "Proceed?" });
      await settle();
      const replies: string[] = [];
      await bot.interaction(contextMenu(replies));
      await bot.interaction(contextMenu(replies));
      assert.equal(replies.filter((r) => /more than one session/.test(r)).length, 2);
      assert.deepEqual(bot.sends, []);
      assert.equal(readLogs().split("\n").filter((line) => line.includes('"reason":"interaction-ambiguous"')).length, 2);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("file fallback uploads through the private interaction without a stored watch", async () => {
    const workspace = fs.mkdtempSync(path.join(tmp, "workspace-"));
    try {
      fs.writeFileSync(path.join(workspace, "result.txt"), "private result");
      const bot = startBot({ live: ["s1"], watchedSessionId: null, responseChannelId: null, threads: {}, cwd: workspace });
      const interaction = slash("file", [], { channelId: PLAIN });
      interaction.options.getString = () => "result.txt";
      const uploads: any[] = [];
      interaction.deferReply = async (payload: any) => { assert.equal(payload.ephemeral, true); interaction.deferred = true; };
      interaction.editReply = async (payload: any) => { uploads.push(payload); };
      await bot.interaction(interaction);
      assert.equal(uploads.find((p) => p.files)?.files[0].attachment.toString(), "private result");
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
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

  it("answers a question delivered to a plain channel when no thread could be created", async () => {
    const bot = startBot({
      live: ["s9"],
      watchedSessionId: null,
      threads: {},
      responseChannelId: PLAIN,
    });
    bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q2", method: "confirm", title: "Proceed?" });
    await settle();

    const replies: string[] = [];
    await bot.handler(message("m4", "yes", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.id, s.confirmed]), [["s9", "q2", true]]);
  });

  it("answers in a plain channel shared by two users' fallback targets", async () => {
    const previousAllowAll = process.env.DISCORD_ALLOW_ALL;
    process.env.DISCORD_ALLOW_ALL = "true";
    try {
      const bot = startBot({
        live: ["s9"],
        watchedSessionId: null,
        threads: {},
        responseChannelId: PLAIN,
        extraUsers: [USER2],
      });
      bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q3", method: "confirm", title: "Proceed?" });
      await settle();

      const replies: string[] = [];
      await bot.handler(message("m5", "yes", replies, { channelId: PLAIN, author: USER2 }));
      assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.id, s.confirmed]), [["s9", "q3", true]]);
    } finally {
      process.env.DISCORD_ALLOW_ALL = previousAllowAll;
    }
  });

  it("a reply in a channel answers only that channel's session", async () => {
    const bot = startBot({
      live: ["s9", "s5"],
      watchedSessionId: null,
      threads: { s5: THREAD },
      responseChannelId: PLAIN,
    });
    bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q9", method: "confirm", title: "Proceed?" });
    await settle();
    bot.hooks[0]!("s5", { type: "extension_ui_request", id: "q5", method: "confirm", title: "Proceed?" });
    await settle();

    const replies: string[] = [];
    await bot.handler(message("m6", "yes", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.id]), [["s9", "q9"]]);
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

  it("still refuses a guild channel that carries nothing", async () => {
    const bot = startBot({ live: ["s2"], watchedSessionId: "s2", threads: { s2: THREAD } });
    const replies: string[] = [];
    await bot.handler(message("m32", "hello", replies, { channelId: "chan-elsewhere" }));
    assert.deepEqual(bot.sends, []);
    assert.deepEqual(replies, []);
  });

  it("routes to an active session when the watched one has no connection", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s2",
      threads: {},
      threadId: PLAIN,
      responseChannelId: GUILD_CHAN,
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const replies: string[] = [];
    await bot.handler(message("m44", "hello", replies, { channelId: PLAIN }));
    assert.deepEqual(replies, []);
    assert.deepEqual(bot.sends.map((s) => s.sessionId), ["s1"]);
  });

  it("/stop aborts the fallback session when the watched one has no connection", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s2",
      threads: {},
      threadId: PLAIN,
      responseChannelId: GUILD_CHAN,
    });
    const replies: string[] = [];
    await bot.handler(message("m45", "/stop", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.command]), [["s1", "abort"]]);
    assert.deepEqual(replies, ["⏹️ Stop sent."]);
  });

  it("logs a message dropped in a channel the user does not own, once per channel", async () => {
    (globalThis as any).__piConfigSessionId = "inbound-route-log-test";
    pinLevel("info");
    try {
      const bot = startBot({ live: ["s2"] });
      const replies: string[] = [];
      await bot.handler(message("m10", "hello there", replies, { channelId: "chan-not-owned" }));
      await bot.handler(message("m11", "hello again", replies, { channelId: "chan-not-owned" }));
      assert.deepEqual(replies, []);

      const body = readLogs();
      assert.match(body, /discord_inbound_dropped/);
      assert.match(body, /channel-not-owned/);
      assert.match(body, /chan-not-owned/);
      assert.match(body, /\[info\] \[pidash-discord\] discord_inbound_dropped \{"reason":"channel-not-owned"/);
      assert.equal(body.match(/"reason":"channel-not-owned","channelId":"chan-not-owned"/g)?.length, 1);
      assert.doesNotMatch(body, /hello there/);
      assert.doesNotMatch(body, /hello again/);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("logs a shared channel's drop for each user of it", async () => {
    (globalThis as any).__piConfigSessionId = "inbound-route-shared-log-test";
    pinLevel("info");
    const previousAllowAll = process.env.DISCORD_ALLOW_ALL;
    process.env.DISCORD_ALLOW_ALL = "true";
    try {
      const bot = startBot({ live: ["s2"], threads: { s2: THREAD }, extraUsers: [USER2] });
      const replies: string[] = [];
      await bot.handler(message("m12", "hi", replies, { channelId: "chan-shared" }));
      await bot.handler(message("m13", "hi", replies, { channelId: "chan-shared", author: USER2 }));
      assert.deepEqual(replies, []);

      const body = readLogs();
      assert.equal(body.match(/"reason":"channel-not-owned","channelId":"chan-shared"/g)?.length, 2);
      assert.match(body, /"userId":"u1"/);
      assert.match(body, /"userId":"u2"/);
    } finally {
      process.env.DISCORD_ALLOW_ALL = previousAllowAll;
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("logs the routing decision at debug, once per new decision", async () => {
    (globalThis as any).__piConfigSessionId = "inbound-routed-debug-test";
    pinLevel("debug");
    try {
      const bot = startBot({ live: ["s2", "s3"] });
      const replies: string[] = [];
      await bot.handler(message("m21", "one", replies, { channelId: THREAD }));
      await bot.handler(message("m22", "two", replies, { channelId: THREAD }));
      await bot.handler(message("m23", "three", replies, { channelId: GUILD_CHAN }));
      assert.deepEqual(replies, []);

      const body = readLogs();
      const routed = body.split("\n").filter((line) => line.includes("discord_inbound_routed"));
      assert.equal(routed.length, 2);
      assert.match(routed[0]!, /\[debug\].*"inboundSessionId":"s3"/);
      assert.match(routed[1]!, /\[debug\].*"inboundSessionId":"s2"/);
      assert.doesNotMatch(body, /\[info\] \[pidash-discord\] discord_inbound_routed/);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("the routing trace names the session the answer actually went to", async () => {
    (globalThis as any).__piConfigSessionId = "inbound-routed-answer-test";
    pinLevel("debug");
    try {
      const bot = startBot({ live: ["s2", "s5"], watchedSessionId: "s2", threads: {}, responseChannelId: PLAIN });
      bot.hooks[0]!("s5", { type: "extension_ui_request", id: "q5", method: "confirm", title: "Proceed?" });
      await settle();

      const replies: string[] = [];
      await bot.handler(message("m24", "yes", replies, { channelId: PLAIN }));
      assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.id]), [["s5", "q5"]]);

      const routed = readLogs().split("\n").filter((line) => line.includes("discord_inbound_routed"));
      assert.equal(routed.length, 1);
      assert.match(routed[0]!, /"inboundSessionId":"s2"/);
      assert.match(routed[0]!, /"answerSessionId":"s5"/);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("a context menu in a channel carrying a live session works without a watch", async () => {
    const bot = startBot({ live: ["s9"], watchedSessionId: null, threads: {}, responseChannelId: PLAIN });
    bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q4", method: "confirm", title: "Proceed?" });
    await settle();

    const replies: string[] = [];
    await bot.interaction(contextMenu(replies));
    assert.deepEqual(bot.sends.map((s) => s.sessionId), ["s9"]);
    assert.match(replies[0] ?? "", /^Sent to /);
  });

  it("a context menu falls back to the only active session when a guild channel exists", async () => {
    (globalThis as any).__piConfigSessionId = "interaction-fallback-menu";
    pinLevel("debug");
    try {
      const bot = startBot({
        live: ["s9"],
        watchedSessionId: null,
        threads: {},
        guildChannels: {
          s9: { channelId: GUILD_CHAN, channelName: "s9", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
        },
      });
      const replies: string[] = [];
      await bot.interaction(contextMenu(replies, { channelId: PLAIN }));
      assert.deepEqual(bot.sends.map((s) => s.sessionId), ["s9"]);
      assert.doesNotMatch(replies.join("\n"), /Not watching any session/);
      assert.match(readLogs(), /discord_inbound_fallback \{"reason":"fallback_single_active","sessionId":"s9","candidates":1,"handler":"context-menu"/);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("a slash command acts on the only active session instead of refusing", async () => {
    (globalThis as any).__piConfigSessionId = "interaction-fallback-slash";
    pinLevel("debug");
    try {
      const bot = startBot({ live: ["s1"], watchedSessionId: null, threads: {} });
      const statusReplies: string[] = [];
      await bot.interaction(slash("status", statusReplies));
      assert.equal(statusReplies.length, 1);
      assert.doesNotMatch(statusReplies.join("\n"), /Not watching any session/);
      await bot.interaction(slash("stop", []));
      assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.command]), [["s1", "abort"]]);
      const body = readLogs();
      assert.match(body, /discord_inbound_fallback \{"reason":"fallback_single_active","sessionId":"s1","candidates":1,"handler":"slash-command:status"/);
      assert.match(body, /"handler":"slash-command:stop"/);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  for (const kind of ["menu", "slash"]) it(`${kind} logs every no-active-session refusal`, async () => {
    (globalThis as any).__piConfigSessionId = `interaction-refusal-none-${kind}`;
    pinLevel("info");
    try {
      const bot = startBot({ live: [], watchedSessionId: null, threads: {} });
      const replies: string[] = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        await bot.interaction(kind === "menu" ? contextMenu(replies, { channelId: PLAIN }) : slash("status", replies));
      }
      const refusal = "Not watching any session. Use `/sessions` first.";
      assert.deepEqual(replies, [refusal, refusal]);
      const body = readLogs();
      assert.doesNotMatch(body, /discord_inbound_fallback/);
      assert.equal(body.match(/discord_inbound_dropped \{[^\n]*"reason":"interaction-no-watch"/g)?.length, 2);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("a context menu says the session is gone when this channel's target died", async () => {
    const bot = startBot({ live: [], watchedSessionId: "s2", threads: {}, responseChannelId: PLAIN });
    const replies: string[] = [];
    await bot.interaction(contextMenu(replies));
    assert.deepEqual(bot.sends, []);
    assert.deepEqual(replies, ["The session this channel belonged to is gone. Use `/sessions` and pick one."]);
  });

  it("failed guild dismissal keeps the fallback prompt target reachable after reconnect", async () => {
    const bot = startBot({
      live: ["s2", "s9"],
      watchedSessionId: "s2",
      threadId: THREAD,
      threads: { s2: THREAD },
      responseChannelId: PLAIN,
    });
    bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q9", method: "confirm", title: "Proceed?" });
    await settle();

    const client = bot.clients.get("s9")!;
    const savedWs = client.ws;
    client.ws = null;
    const cancelReplies: string[] = [];
    await bot.handler(message("cancel-offline", "/cancel", cancelReplies, { channelId: PLAIN }));
    assert.deepEqual(cancelReplies, ["The session is not connected."]);
    assert.equal(bot.sends.length, 0);

    client.ws = savedWs;
    const answerReplies: string[] = [];
    await bot.handler(message("answer-reconnected", "yes", answerReplies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends.map((s) => [s.sessionId, s.id, s.confirmed]), [["s9", "q9", true]]);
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

  it("active fallback in a guild channel never dismisses another session's prompt", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s2",
      threads: { s1: THREAD },
      threadId: PLAIN,
      responseChannelId: GUILD_CHAN,
    });
    bot.hooks[0]!("s1", { type: "extension_ui_request", id: "q1", method: "confirm", title: "Proceed?" });
    await settle();

    const replies: string[] = [];
    await bot.handler(message("unrelated-guild-cancel", "/cancel", replies, { channelId: PLAIN }));
    assert.deepEqual(replies, ["Nothing pending."]);
    assert.deepEqual(bot.sends, []);
  });

  it("guild channel with a dead target refuses ordinary messages instead of routing to another live session", async () => {
    const bot = startBot({ live: ["s1", "s9"], watchedSessionId: null, threads: {}, responseChannelId: PLAIN });
    bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q9", method: "confirm", title: "Proceed?" });
    await settle();
    bot.clients.delete("s9");
    bot.hooks[0]!("s9", { type: "ui-dismiss", id: "q9" });

    const replies: string[] = [];
    await bot.handler(message("dead-target-msg", "hello", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends, []);
    assert.deepEqual(replies, ["The session this channel belonged to is gone. Use `/sessions` and pick one."]);
  });

  it("guild channel with a dead target refuses /stop instead of aborting another live session", async () => {
    const bot = startBot({ live: ["s1", "s9"], watchedSessionId: null, threads: {}, responseChannelId: PLAIN });
    bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q9", method: "confirm", title: "Proceed?" });
    await settle();
    bot.clients.delete("s9");
    bot.hooks[0]!("s9", { type: "ui-dismiss", id: "q9" });

    const replies: string[] = [];
    await bot.handler(message("dead-target-stop", "/stop", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends, []);
    assert.deepEqual(replies, ["The session this channel belonged to is gone. Use `/sessions` and pick one."]);
  });

  it("slash command in a channel with a dead target refuses instead of acting on another live session", async () => {
    const bot = startBot({ live: ["s1", "s9"], watchedSessionId: null, threads: {}, responseChannelId: PLAIN });
    bot.hooks[0]!("s9", { type: "extension_ui_request", id: "q9", method: "confirm", title: "Proceed?" });
    await settle();
    bot.clients.delete("s9");
    bot.hooks[0]!("s9", { type: "ui-dismiss", id: "q9" });

    const replies: string[] = [];
    await bot.interaction(slash("stop", replies, { channelId: PLAIN }));
    assert.deepEqual(bot.sends, []);
    assert.deepEqual(replies, ["The session this channel belonged to is gone. Use `/sessions` and pick one."]);
  });

  it("throttles ambient unowned-channel drops across unwatched guild chatters within a minute", async () => {
    (globalThis as any).__piConfigSessionId = "ambient-guild-gate-throttle";
    pinLevel("info");
    const previousAllowAll = process.env.DISCORD_ALLOW_ALL;
    process.env.DISCORD_ALLOW_ALL = "true";
    mock.timers.enable({ apis: ["Date"] });
    try {
      const bot = startBot({ live: ["s2"], watchedSessionId: null, threads: {} });
      await bot.handler(message("busy-1", "hi", [], { channelId: "chan-busy", author: "guest-1" }));
      await bot.handler(message("busy-2", "yo", [], { channelId: "chan-busy", author: "guest-2" }));
      await bot.handler(message("busy-3", "hey", [], { channelId: "chan-busy", author: "guest-3" }));
      assert.equal(readLogs().match(/"reason":"channel-not-owned","channelId":"chan-busy"/g)?.length, 1);

      mock.timers.tick(60_001);
      await bot.handler(message("busy-4", "later", [], { channelId: "chan-busy", author: "guest-4" }));
      assert.equal(readLogs().match(/"reason":"channel-not-owned","channelId":"chan-busy"/g)?.length, 2);
    } finally {
      mock.timers.reset();
      process.env.DISCORD_ALLOW_ALL = previousAllowAll;
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("throttles repeated foreign-thread drops within a minute", async () => {
    (globalThis as any).__piConfigSessionId = "foreign-thread-throttle";
    pinLevel("info");
    const previousAllowAll = process.env.DISCORD_ALLOW_ALL;
    process.env.DISCORD_ALLOW_ALL = "true";
    try {
      const bot = startBot({ live: ["s3"], watchedSessionId: null, threads: { s3: THREAD } });
      await bot.handler(message("foreign-1", "hi", [], { channelId: THREAD, author: USER2 }));
      await bot.handler(message("foreign-2", "again", [], { channelId: THREAD, author: USER2 }));
      assert.equal(readLogs().match(/"reason":"thread-owned-by-other","channelId":"chan-3"/g)?.length, 1);
    } finally {
      process.env.DISCORD_ALLOW_ALL = previousAllowAll;
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
  });

  it("deduplicates repeated active-fallback debug logs for an unchanged route", async () => {
    (globalThis as any).__piConfigSessionId = "fallback-dedup-debug";
    pinLevel("debug");
    try {
      const bot = startBot({ live: ["s1"], watchedSessionId: null, threads: {} });
      await bot.interaction(slash("status", []));
      await bot.interaction(slash("status", []));
      const lines = readLogs().split("\n").filter((line) => line.includes("discord_inbound_fallback"));
      assert.equal(lines.length, 1);
    } finally {
      setLogLevelPin(LOG_NAME, null);
      delete (globalThis as any).__piConfigSessionId;
    }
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

  it("active fallback excludes sessions claimed by another Discord user for context-menu prompts", async () => {
    const previousAllowAll = process.env.DISCORD_ALLOW_ALL;
    process.env.DISCORD_ALLOW_ALL = "true";
    try {
      const bot = startBot({ live: ["s1"], watchedSessionId: "s1", threads: {}, extraUsers: [USER2] });
      const replies: string[] = [];
      const interaction = contextMenu(replies);
      interaction.user = { id: USER2, username: "other" };
      await bot.interaction(interaction);
      assert.deepEqual(bot.sends, []);
      assert.deepEqual(replies, ["Not watching any session. Use `/sessions` first."]);
    } finally {
      process.env.DISCORD_ALLOW_ALL = previousAllowAll;
    }
  });

  it("holds ask_user delivery for discord_ask_delay_minutes before forwarding", async () => {
    const prevDelay = process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const bot = startBot({ live: ["s2"], watchedSessionId: "s2", threads: {} });
      const client = built[built.length - 1]!;

      bot.hooks[0]!("s2", { type: "extension_ui_request", id: "q-delay-hold", method: "confirm", title: "Still waiting?" });
      mock.timers.tick(59_999);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(client.deliveries.length, 0);

      mock.timers.tick(1);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(client.deliveries.length, 1);
    } finally {
      mock.timers.reset();
      if (prevDelay === undefined) delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
      else process.env.PI_DISCORD_ASK_DELAY_MINUTES = prevDelay;
    }
  });

  it("cancels a delayed ask_user prompt on early ui-dismiss", async () => {
    const prevDelay = process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const bot = startBot({ live: ["s2"], watchedSessionId: "s2", threads: {} });
      const client = built[built.length - 1]!;

      bot.hooks[0]!("s2", { type: "extension_ui_request", id: "q-delay-dismiss", method: "confirm", title: "Ship?" });
      bot.hooks[0]!("s2", { type: "ui-dismiss", id: "q-delay-dismiss" });
      mock.timers.tick(60_000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(client.deliveries.length, 0);
    } finally {
      mock.timers.reset();
      if (prevDelay === undefined) delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
      else process.env.PI_DISCORD_ASK_DELAY_MINUTES = prevDelay;
    }
  });

  it("cancels a delayed ask_user prompt on session_removed", async () => {
    const prevDelay = process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const bot = startBot({ live: ["s2"], watchedSessionId: "s2", threads: {} });
      const client = built[built.length - 1]!;

      bot.hooks[0]!("s2", { type: "extension_ui_request", id: "q-delay-remove", method: "confirm", title: "Continue?" });
      bot.hooks[0]!("s2", { type: "session_removed", sessionId: "s2" });
      mock.timers.tick(60_000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(client.deliveries.length, 0);
    } finally {
      mock.timers.reset();
      if (prevDelay === undefined) delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
      else process.env.PI_DISCORD_ASK_DELAY_MINUTES = prevDelay;
    }
  });

  it("reflects live PI_DISCORD_ASK_DELAY_MINUTES env updates in getStatus()", () => {
    const prevDelay = process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    try {
      const bot = startBot({ live: ["s2"], watchedSessionId: "s2", threads: {} });
      assert.equal(bot.getStatus().askDelayMinutes, 1);

      process.env.PI_DISCORD_ASK_DELAY_MINUTES = "5";
      assert.equal(bot.getStatus().askDelayMinutes, 5);
    } finally {
      if (prevDelay === undefined) delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
      else process.env.PI_DISCORD_ASK_DELAY_MINUTES = prevDelay;
    }
  });

  it("resolves project discord_ask_delay_minutes override in getStatus(cwd)", () => {
    const prevDelay = process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
    const projDir = fs.mkdtempSync(path.join(tmp, "proj-delay-"));
    fs.mkdirSync(path.join(projDir, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(projDir, ".pi", "pi-config-settings.json"), JSON.stringify({ discord_ask_delay_minutes: 0 }));
    try {
      const bot = startBot({ live: ["s2"], watchedSessionId: "s2", threads: {} });
      assert.equal(bot.getStatus(projDir).askDelayMinutes, 0);
    } finally {
      if (prevDelay === undefined) delete process.env.PI_DISCORD_ASK_DELAY_MINUTES;
      else process.env.PI_DISCORD_ASK_DELAY_MINUTES = prevDelay;
    }
  });

  it("replies with an actionable setup hint when a voice message arrives without STT configured", async () => {
    const prevKey = process.env.DISCORD_VOICE_STT_API_KEY;
    const prevUrl = process.env.DISCORD_VOICE_STT_URL;
    const prevCmd = process.env.DISCORD_VOICE_STT_CMD;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    delete process.env.DISCORD_VOICE_STT_API_KEY;
    delete process.env.DISCORD_VOICE_STT_URL;
    delete process.env.DISCORD_VOICE_STT_CMD;
    delete process.env.OPENAI_API_KEY;
    try {
      const bot = startBot({
        live: ["s2"],
        watchedSessionId: "s2",
        threads: {},
        guildChannels: { s2: { channelId: GUILD_CHAN, channelName: "s2", guildId: GUILD_ID, status: "active", updatedAt: Date.now() } },
      });
      const replies: string[] = [];
      const voiceMsg = {
        ...message("voice-unconfigured", "", [], { channelId: GUILD_CHAN }),
        attachments: new Map([
          ["a1", { url: "https://cdn.discordapp.com/voice.ogg", name: "voice-message.ogg", contentType: "audio/ogg; codecs=opus", size: 2048 }],
        ]),
        reply: async (payload: any) => {
          replies.push(typeof payload === "string" ? payload : String(payload?.content ?? ""));
        },
      };
      await bot.handler(voiceMsg);
      assert.equal(bot.sends.length, 0);
      assert.equal(replies.length, 1);
      assert.match(replies[0]!, /DISCORD_VOICE_STT_API_KEY/);
    } finally {
      if (prevKey !== undefined) process.env.DISCORD_VOICE_STT_API_KEY = prevKey;
      if (prevUrl !== undefined) process.env.DISCORD_VOICE_STT_URL = prevUrl;
      if (prevCmd !== undefined) process.env.DISCORD_VOICE_STT_CMD = prevCmd;
      if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi;
    }
  });

  it("posts the transcribed voice echo in the channel", async () => {
    const prevKey = process.env.DISCORD_VOICE_STT_API_KEY;
    const prevUrl = process.env.DISCORD_VOICE_STT_URL;
    const prevCmd = process.env.DISCORD_VOICE_STT_CMD;
    const origFetch = globalThis.fetch;
    delete process.env.DISCORD_VOICE_STT_CMD;
    process.env.DISCORD_VOICE_STT_URL = "https://stt.example.com/v1/audio/transcriptions";
    process.env.DISCORD_VOICE_STT_API_KEY = "test-voice-key"; // pragma: allowlist secret

    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.startsWith("https://cdn.discordapp.com/")) {
        return new Response(Buffer.from("opus-bytes"), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }
      if (url === "https://stt.example.com/v1/audio/transcriptions") {
        return new Response(JSON.stringify({ text: "status of the build" }), {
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
      const replies: string[] = [];
      const voiceMsg = {
        ...message("voice-echo-ok", "", [], { channelId: GUILD_CHAN }),
        attachments: new Map([
          ["a1", { url: "https://cdn.discordapp.com/voice.ogg", name: "voice-message.ogg", contentType: "audio/ogg; codecs=opus", size: 10 }],
        ]),
        reply: async (payload: any) => {
          replies.push(typeof payload === "string" ? payload : String(payload?.content ?? ""));
        },
      };
      await bot.handler(voiceMsg);
      assert.deepEqual(replies, ['🎙️ *"status of the build"*']);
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

  it("forwards the transcribed voice message text straight to Pi", async () => {
    const prevKey = process.env.DISCORD_VOICE_STT_API_KEY;
    const prevUrl = process.env.DISCORD_VOICE_STT_URL;
    const prevCmd = process.env.DISCORD_VOICE_STT_CMD;
    const origFetch = globalThis.fetch;
    delete process.env.DISCORD_VOICE_STT_CMD;
    process.env.DISCORD_VOICE_STT_URL = "https://stt.example.com/v1/audio/transcriptions";
    process.env.DISCORD_VOICE_STT_API_KEY = "test-voice-key-2"; // pragma: allowlist secret

    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.startsWith("https://cdn.discordapp.com/")) {
        return new Response(Buffer.from("opus-bytes"), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }
      if (url === "https://stt.example.com/v1/audio/transcriptions") {
        return new Response(JSON.stringify({ text: "run the deploy script" }), {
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
      const voiceMsg = {
        ...message("voice-forward-ok", "", [], { channelId: GUILD_CHAN }),
        attachments: new Map([
          ["a1", { url: "https://cdn.discordapp.com/voice.ogg", name: "voice-message.ogg", contentType: "audio/ogg; codecs=opus", size: 10 }],
        ]),
        reply: async () => {},
      };
      await bot.handler(voiceMsg);
      assert.equal(bot.sends.length, 1);
      assert.equal((bot.sends[0] as any).text, "run the deploy script");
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

  it("uploads a long assistant response as a file attachment alongside a concise preview", async () => {
    const bot = startBot({ live: ["s2"], watchedSessionId: "s2", threads: {} });
    const client = built[built.length - 1]!;
    const longMarkdown = `# Build Report\n\n${"- detail line about the deployment\n".repeat(150)}`;

    for (const hook of bot.hooks) {
      hook("s2", { type: "agent_start" });
      hook("s2", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: longMarkdown } });
      hook("s2", { type: "message_end", message: { role: "assistant" } });
      hook("s2", { type: "agent_end" });
    }
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const attachmentMsg = [
      ...client.deliveries,
      ...client.edits.map((e: any) => e.payload),
    ].find((d: any) => Array.isArray(d?.files) && d.files.length > 0);
    assert.ok(attachmentMsg, "expected a Discord message with a file attachment");
    assert.equal(attachmentMsg.files[0].name, "response.md");
    assert.equal(attachmentMsg.files[0].attachment.toString("utf-8"), longMarkdown);
    assert.ok(String(attachmentMsg.content).length <= 2000);
  });

  it("answers a pending prompt with a voice-only message instead of forwarding a new prompt", async () => {
    const prevKey = process.env.DISCORD_VOICE_STT_API_KEY;
    const prevUrl = process.env.DISCORD_VOICE_STT_URL;
    const prevCmd = process.env.DISCORD_VOICE_STT_CMD;
    const origFetch = globalThis.fetch;
    delete process.env.DISCORD_VOICE_STT_CMD;
    process.env.DISCORD_VOICE_STT_URL = "https://stt.example.com/v1/audio/transcriptions";
    process.env.DISCORD_VOICE_STT_API_KEY = "test-voice-prompt-key"; // pragma: allowlist secret

    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.startsWith("https://cdn.discordapp.com/")) {
        return new Response(Buffer.from("opus-bytes"), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }
      if (url === "https://stt.example.com/v1/audio/transcriptions") {
        return new Response(JSON.stringify({ text: "yes" }), {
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
        hook("s2", { type: "extension_ui_request", id: "q-voice-1", method: "confirm", title: "Deploy now?" });
      }
      await settle();

      const replies: string[] = [];
      const voiceMsg = {
        ...message("voice-answer-confirm", "", [], { channelId: GUILD_CHAN }),
        attachments: new Map([
          ["a1", { url: "https://cdn.discordapp.com/voice.ogg", name: "voice-message.ogg", contentType: "audio/ogg; codecs=opus", size: 10 }],
        ]),
        reply: async (payload: any) => {
          replies.push(typeof payload === "string" ? payload : String(payload?.content ?? ""));
        },
      };
      await bot.handler(voiceMsg);

      assert.ok(replies.includes('🎙️ *"yes"*'));
      assert.ok(replies.includes("Answer sent."));
      assert.equal(bot.sends.filter((s) => s.type === "prompt").length, 0);
      assert.deepEqual(
        bot.sends.find((s) => s.type === "extension_ui_response"),
        { sessionId: "s2", type: "extension_ui_response", id: "q-voice-1", confirmed: true },
      );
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

  it("routes an attached voice note to the answered prompt-only session instead of a different watched session", async () => {
    const prevKey = process.env.DISCORD_VOICE_STT_API_KEY;
    const prevUrl = process.env.DISCORD_VOICE_STT_URL;
    const prevCmd = process.env.DISCORD_VOICE_STT_CMD;
    const origFetch = globalThis.fetch;
    delete process.env.DISCORD_VOICE_STT_CMD;
    process.env.DISCORD_VOICE_STT_URL = "https://stt.example.com/v1/audio/transcriptions";
    process.env.DISCORD_VOICE_STT_API_KEY = "test-voice-prompt-only-key"; // pragma: allowlist secret

    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.startsWith("https://cdn.discordapp.com/")) {
        return new Response(Buffer.from("opus-bytes"), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }
      if (url === "https://stt.example.com/v1/audio/transcriptions") {
        return new Response(JSON.stringify({ text: "continue on s1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    try {
      const bot = startBot({
        live: ["s1", "s2"],
        watchedSessionId: "s2",
        threads: {},
        responseChannelId: PLAIN,
      });
      for (const hook of bot.hooks) {
        hook("s1", { type: "extension_ui_request", id: "q-s1-prompt-only", method: "confirm", title: "Proceed on s1?" });
      }
      await settle();

      const mixedMsg = {
        ...message("voice-answer-prompt-only-s1", "yes", [], { channelId: PLAIN }),
        attachments: new Map([
          ["a1", { url: "https://cdn.discordapp.com/voice.ogg", name: "voice-message.ogg", contentType: "audio/ogg; codecs=opus", size: 10 }],
        ]),
        reply: async () => {},
      };
      await bot.handler(mixedMsg);

      assert.deepEqual(
        bot.sends.find((s) => s.type === "extension_ui_response"),
        { sessionId: "s1", type: "extension_ui_response", id: "q-s1-prompt-only", confirmed: true },
      );
      const prompts = bot.sends.filter((s) => s.type === "prompt");
      assert.equal(prompts.length, 1);
      assert.equal(prompts[0]?.sessionId, "s1");
      assert.equal((prompts[0] as any).text, "continue on s1");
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

  it("replies with setup hint despite ambient OPENAI_API_KEY when DISCORD_VOICE_STT_* is unset", async () => {
    const prevProvider = process.env.DISCORD_VOICE_STT_PROVIDER;
    const prevKey = process.env.DISCORD_VOICE_STT_API_KEY;
    const prevUrl = process.env.DISCORD_VOICE_STT_URL;
    const prevModel = process.env.DISCORD_VOICE_STT_MODEL;
    const prevCmd = process.env.DISCORD_VOICE_STT_CMD;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevGemini = process.env.GEMINI_API_KEY;
    delete process.env.DISCORD_VOICE_STT_PROVIDER;
    delete process.env.DISCORD_VOICE_STT_API_KEY;
    delete process.env.DISCORD_VOICE_STT_URL;
    delete process.env.DISCORD_VOICE_STT_MODEL;
    delete process.env.DISCORD_VOICE_STT_CMD;
    process.env.OPENAI_API_KEY = "ambient-openai-should-be-ignored"; // pragma: allowlist secret
    process.env.GEMINI_API_KEY = "ambient-gemini-should-be-ignored"; // pragma: allowlist secret
    try {
      const bot = startBot({
        live: ["s2"],
        watchedSessionId: "s2",
        threads: {},
        guildChannels: { s2: { channelId: GUILD_CHAN, channelName: "s2", guildId: GUILD_ID, status: "active", updatedAt: Date.now() } },
      });
      const replies: string[] = [];
      const voiceMsg = {
        ...message("voice-ambient-ignored", "", [], { channelId: GUILD_CHAN }),
        attachments: new Map([
          ["a1", { url: "https://cdn.discordapp.com/voice.ogg", name: "voice-message.ogg", contentType: "audio/ogg; codecs=opus", size: 1024 }],
        ]),
        reply: async (payload: any) => {
          replies.push(typeof payload === "string" ? payload : String(payload?.content ?? ""));
        },
      };
      await bot.handler(voiceMsg);
      assert.equal(bot.sends.length, 0);
      assert.equal(replies.length, 1);
      assert.match(replies[0]!, /DISCORD_VOICE_STT_PROVIDER=gemini/);
    } finally {
      if (prevProvider !== undefined) process.env.DISCORD_VOICE_STT_PROVIDER = prevProvider;
      if (prevKey !== undefined) process.env.DISCORD_VOICE_STT_API_KEY = prevKey;
      if (prevUrl !== undefined) process.env.DISCORD_VOICE_STT_URL = prevUrl;
      if (prevModel !== undefined) process.env.DISCORD_VOICE_STT_MODEL = prevModel;
      if (prevCmd !== undefined) process.env.DISCORD_VOICE_STT_CMD = prevCmd;
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
    }
  });

  it("opens and submits a native ask_user Modal bound to promptId in a guild session channel", async () => {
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
      id: "ask-m1",
      method: "input",
      title: "What branch name should we use?",
      freeText: true,
    });
    await settle();

    const modalsShown: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: "answer-modal:ask-m1",
      message: { id: "reply" },
      isButton: () => true,
      isRepliable: () => true,
      showModal: async (m: any) => { modalsShown.push(m); },
      reply: async () => {},
      update: async () => {},
    });
    assert.equal(modalsShown.length, 1, "expected showModal to be invoked for ask_user input prompt");

    const modalReplies: string[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: "answer-submit:ask-m1",
      isModalSubmit: () => true,
      isRepliable: () => true,
      fields: { getTextInputValue: (id: string) => (id === "value" ? "feat/custom-name" : "") },
      reply: async (payload: any) => { modalReplies.push(String(payload?.content ?? "")); },
    });
    assert.deepEqual(
      bot.sends.map((s: any) => [s.sessionId, s.type, s.id, s.value]),
      [["s1", "extension_ui_response", "ask-m1", "feat/custom-name"]],
    );
    assert.equal(modalReplies.length, 1);
  });

  async function submitMirroredAskUserModal(promptId: string, submittedValue: string) {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      guildAskChannel: {
        channelId: ASK_CHAN,
        channelName: "ask-user",
        guildId: GUILD_ID,
        updatedAt: Date.now(),
      },
    });
    const client = built.at(-1)!;
    bot.hooks[0]!("s1", {
      type: "extension_ui_request",
      id: promptId,
      method: "select",
      title: "Pick a target",
      options: ["Staging", "Prod"],
      freeText: true,
    });
    await settle();

    const askDelivery = client.deliveries.find((d: any) => d.channelId === ASK_CHAN);
    assert.ok(askDelivery, "expected prompt mirrored to #ask-user");

    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: ASK_CHAN,
      guildId: GUILD_ID,
      customId: `answer-modal:${promptId}`,
      message: { id: askDelivery.messageId },
      isButton: () => true,
      isRepliable: () => true,
      showModal: async () => {},
      reply: async () => {},
      update: async () => {},
    });

    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: ASK_CHAN,
      guildId: GUILD_ID,
      customId: `answer-submit:${promptId}`,
      isModalSubmit: () => true,
      isRepliable: () => true,
      fields: { getTextInputValue: (id: string) => (id === "value" ? submittedValue : "") },
      reply: async () => {},
    });
    await settle();
    return { bot, client };
  }

  it("submitting an ask_user Modal from #ask-user forwards the literal text verbatim", async () => {
    // Submit literal "1" from #ask-user — must be sent verbatim, not mapped to option 1 ("Staging").
    const { bot } = await submitMirroredAskUserModal("ask-mirror-literal", "1");
    assert.deepEqual(
      bot.sends.map((s: any) => [s.sessionId, s.type, s.id, s.value]),
      [["s1", "extension_ui_response", "ask-mirror-literal", "1"]],
    );
  });

  it("submitting an ask_user Modal from #ask-user deletes the #ask-user mirror copy", async () => {
    const { client } = await submitMirroredAskUserModal("ask-mirror-delete", "custom reply");
    const deletedChannels = new Set(client.deletes.map((d) => d.channelId));
    assert.equal(deletedChannels.has(ASK_CHAN), true, "expected #ask-user mirror copy to be deleted (#1835)");
  });

  it("submitting an ask_user Modal from #ask-user edits the session-channel copy in place", async () => {
    const { client } = await submitMirroredAskUserModal("ask-mirror-edit", "custom reply");
    const editedChannels = new Set(client.edits.map((e) => e.channelId));
    assert.equal(editedChannels.has(GUILD_CHAN), true, "expected session-channel copy to be settled in place");
  });

  it("returns empty /model autocomplete in #ask-user and outside the configured guild", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildAskChannel: {
        channelId: ASK_CHAN,
        channelName: "ask-user",
        guildId: GUILD_ID,
        updatedAt: Date.now(),
      },
    });
    const askResponded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: ASK_CHAN,
      guildId: GUILD_ID,
      commandName: "model",
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: "value", value: "" }) },
      respond: async (choices: any[]) => { askResponded.push(choices); },
    });
    assert.deepEqual(askResponded, [[]]);

    const otherGuildResponded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: "other-guild",
      commandName: "model",
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: "value", value: "" }) },
      respond: async (choices: any[]) => { otherGuildResponded.push(choices); },
    });
    assert.deepEqual(otherGuildResponded, [[]]);
  });

  it("returns empty /model autocomplete in #pr-ready", async () => {
    const prChan = "chan-pr-ready";
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildPrChannel: {
        channelId: prChan,
        channelName: "pr-ready",
        guildId: GUILD_ID,
        updatedAt: Date.now(),
      },
    });
    const responded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: prChan,
      guildId: GUILD_ID,
      commandName: "model",
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: "value", value: "" }) },
      respond: async (choices: any[]) => { responded.push(choices); },
    });
    assert.deepEqual(responded, [[]]);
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

  it("responds to /model autocomplete with filtered provider/model-id choices capped at 25", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "list-models") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "models-list",
              requestId: parsed.requestId,
              models: [
                { id: "claude-sonnet-4-5", provider: "anthropic" },
                ...Array.from({ length: 30 }, (_, i) => ({ id: `gemini-model-${i}`, provider: "google" })),
              ],
            });
          }
        });
      }
    };

    const responded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      commandName: "model",
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: "value", value: "google" }) },
      respond: async (choices: any[]) => { responded.push(choices); },
    });
    assert.equal(responded.length, 1);
    assert.equal(responded[0].length, 25);
    assert.ok(responded[0].every((c: any) => String(c.value).startsWith("google/gemini-model-")));
  });

  it("handles /thinking valid choices and rejects invalid values", async () => {
    const bot = startBot({ live: ["s1"], watchedSessionId: "s1", threads: {} });
    const okReplies: string[] = [];
    const okSlash = slash("thinking", okReplies);
    okSlash.options = { getString: (k: string) => (k === "value" ? "high" : null) };
    await bot.interaction(okSlash);
    assert.deepEqual(
      bot.sends.map((s: any) => [s.sessionId, s.command, s.level]),
      [["s1", "set-thinking", "high"]],
    );
    assert.match(okReplies[0] ?? "", /Thinking → `high`/);

    const badReplies: string[] = [];
    const badSlash = slash("thinking", badReplies);
    badSlash.options = { getString: (k: string) => (k === "value" ? "turbo" : null) };
    await bot.interaction(badSlash);
    assert.equal(bot.sends.length, 1);
    assert.match(badReplies[0] ?? "", /Invalid thinking level/);
  });

  it("formats /tasks open tasks cleanly instead of dumping raw JSON", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "tasks-list") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "tasks-list",
              tasks: [
                { id: "1", subject: "Ship Discord modals", status: "in_progress", assignee: "llm" },
                { id: "2", subject: "Already done", status: "completed", assignee: "llm" },
              ],
            });
          }
        });
      }
    };

    const edited: string[] = [];
    const tasksSlash = slash("tasks", []);
    tasksSlash.deferReply = async () => {};
    tasksSlash.editReply = async (payload: any) => { edited.push(String(payload?.content ?? "")); };
    await bot.interaction(tasksSlash);
    assert.equal(edited.length, 1);
    assert.match(edited[0]!, /Ship Discord modals/);
    assert.doesNotMatch(edited[0]!, /```json/);
    assert.doesNotMatch(edited[0]!, /Already done/);
  });

  it("toggles and checks /afk on, status, and off hermetically with PI_AFK_FILE", async () => {
    const afkFile = path.join(tmp, "discord-afk-test.json");
    const prevAfkFile = process.env.PI_AFK_FILE;
    process.env.PI_AFK_FILE = afkFile;
    try {
      const bot = startBot({
        live: ["s1"],
        watchedSessionId: "s1",
        threads: {},
        guildChannels: {
          s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
        },
      });

      const onReplies: string[] = [];
      const onCmd = slash("afk", onReplies);
      onCmd.options = { getString: (k: string) => (k === "action" ? "on" : null) };
      await bot.interaction(onCmd);
      assert.match(onReplies[0] ?? "", /AFK mode ON/);
      const onPresence = readGlobalAfkPresence(afkFile);
      assert.equal(onPresence?.away, true);
      assert.deepEqual(
        bot.sends.map((s: any) => [s.sessionId, s.command, s.action, s.eventAt]),
        [["s1", "set-afk", "on", onPresence?.activatedAt]],
      );

      const statusReplies: string[] = [];
      const statusCmd = slash("afk", statusReplies);
      statusCmd.options = { getString: (k: string) => (k === "action" ? "status" : null) };
      await bot.interaction(statusCmd);
      assert.match(statusReplies[0] ?? "", /AFK is ON/);

      const offReplies: string[] = [];
      const offCmd = slash("afk", offReplies);
      offCmd.options = { getString: (k: string) => (k === "action" ? "off" : null) };
      await bot.interaction(offCmd);
      assert.match(offReplies[0] ?? "", /AFK mode OFF/);
      const offPresence = readGlobalAfkPresence(afkFile);
      assert.equal(offPresence?.away, false);
      assert.deepEqual(
        bot.sends.slice(1).map((s: any) => [s.sessionId, s.command, s.action, s.eventAt]),
        [["s1", "set-afk", "off", offPresence?.lastHumanActivityAt]],
      );
    } finally {
      if (prevAfkFile === undefined) delete process.env.PI_AFK_FILE;
      else process.env.PI_AFK_FILE = prevAfkFile;
    }
  });

  it("reports failure when /afk presence write fails even if a live session is connected", async () => {
    const unwritableDir = path.join(tmp, "afk-is-a-directory");
    fs.mkdirSync(unwritableDir, { recursive: true });
    const prevAfkFile = process.env.PI_AFK_FILE;
    process.env.PI_AFK_FILE = unwritableDir;
    try {
      const bot = startBot({
        live: ["s1"],
        watchedSessionId: "s1",
        threads: {},
        guildChannels: {
          s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
        },
      });
      assert.deepEqual(bot.getStatus().commands, [], "unregistered bot must not report commands as registered");

      const onReplies: string[] = [];
      const onCmd = slash("afk", onReplies);
      onCmd.options = { getString: (k: string) => (k === "action" ? "on" : null) };
      await bot.interaction(onCmd);
      assert.match(onReplies[0] ?? "", /Could not enable global AFK/);
      assert.deepEqual(bot.sends, [], "must not dispatch set-afk after failed global write");

      const offReplies: string[] = [];
      const offCmd = slash("afk", offReplies);
      offCmd.options = { getString: (k: string) => (k === "action" ? "off" : null) };
      await bot.interaction(offCmd);
      assert.match(offReplies[0] ?? "", /Could not disable global AFK/);
      assert.deepEqual(bot.sends, [], "must not dispatch set-afk after failed global clear");
    } finally {
      if (prevAfkFile === undefined) delete process.env.PI_AFK_FILE;
      else process.env.PI_AFK_FILE = prevAfkFile;
    }
  });

  it("routes /steer with delivery steer on a busy session", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    bot.clients.get("s1")!.session.working = true;

    const replies: Array<{ content: string; ephemeral?: boolean }> = [];
    const cmd = slash("steer", []);
    cmd.options = { getString: (k: string) => (k === "message" ? "Focus on unit tests" : null) };
    cmd.reply = async (payload: any) => { replies.push({ content: String(payload?.content ?? ""), ephemeral: payload?.ephemeral }); };
    await bot.interaction(cmd);

    assert.equal(bot.sends.length, 1);
    assert.deepEqual(bot.sends[0], {
      sessionId: "s1",
      type: "prompt",
      text: "Focus on unit tests",
      delivery: "steer",
    });
    assert.equal(replies[0]?.ephemeral, false);
    assert.match(replies[0]?.content ?? "", /Steering/);
  });

  it("handles /steer gracefully when the session is idle", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    bot.clients.get("s1")!.session.working = false;

    const replies: string[] = [];
    const cmd = slash("steer", replies);
    cmd.options = { getString: (k: string) => (k === "message" ? "Start checking logs" : null) };
    await bot.interaction(cmd);

    assert.equal((bot.sends[0] as any)?.delivery, "steer");
    assert.match(replies[0] ?? "", /idle/);
  });

  it("routes /followup with delivery followUp on a busy session", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    bot.clients.get("s1")!.session.working = true;

    const replies: Array<{ content: string; ephemeral?: boolean }> = [];
    const cmd = slash("followup", []);
    cmd.options = { getString: (k: string) => (k === "message" ? "Push once green" : null) };
    cmd.reply = async (payload: any) => { replies.push({ content: String(payload?.content ?? ""), ephemeral: payload?.ephemeral }); };
    await bot.interaction(cmd);

    assert.equal(bot.sends.length, 1);
    assert.deepEqual(bot.sends[0], {
      sessionId: "s1",
      type: "prompt",
      text: "Push once green",
      delivery: "followUp",
    });
    assert.equal(replies[0]?.ephemeral, false);
    assert.match(replies[0]?.content ?? "", /Queued follow-up/);
  });

  it("forwards /undo to the watched session returning the snapshot summary", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "undo") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "snapshot-op-result",
              requestId: parsed.requestId,
              action: "undo",
              ok: true,
              level: "info",
              message: 'Undid turn: "Edit handler"\nRestored (1): discord-bot.ts\n(0 undo, 1 redo available)',
            });
          }
        });
      }
    };

    const edited: string[] = [];
    const cmd = slash("undo", []);
    cmd.deferReply = async () => {};
    cmd.editReply = async (payload: any) => { edited.push(String(payload?.content ?? "")); };
    await bot.interaction(cmd);

    assert.equal(edited.length, 1);
    assert.match(edited[0] ?? "", /Undid turn: "Edit handler"/);
    assert.match(edited[0] ?? "", /Restored \(1\): discord-bot\.ts/);
  });

  it("forwards /redo reporting when nothing can be redone", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "redo") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "snapshot-op-result",
              requestId: parsed.requestId,
              action: "redo",
              ok: false,
              level: "info",
              message: "Nothing to redo.",
            });
          }
        });
      }
    };

    const edited: string[] = [];
    const cmd = slash("redo", []);
    cmd.deferReply = async () => {};
    cmd.editReply = async (payload: any) => { edited.push(String(payload?.content ?? "")); };
    await bot.interaction(cmd);

    assert.equal(edited.length, 1);
    assert.match(edited[0] ?? "", /Nothing to redo\./);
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
    bot.clients.get("s1")!.session.working = true;

    const replies: string[] = [];
    await bot.interaction(slash("undo", replies));
    assert.match(replies[0] ?? "", /busy/i);
    assert.deepEqual(bot.sends, []);
  });

  it("forwards /new-session with cwd, model, prompt reporting the linked channel", async () => {
    const projDir = path.join(tmp, "proj-new-session");
    fs.mkdirSync(projDir, { recursive: true });
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      cwd: projDir,
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "proj-new-session", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "new-session") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "new-session-result",
              requestId: parsed.requestId,
              ok: true,
              cancelled: false,
              sessionId: "s1",
              cwd: projDir,
              model: parsed.modelId,
              promptSent: Boolean(parsed.prompt),
            });
          }
        });
      }
    };

    const edited: string[] = [];
    const cmd = slash("new-session", []);
    cmd.options = {
      getString: (k: string) =>
        k === "cwd" ? projDir : k === "model" ? "anthropic/claude-sonnet-4-5" : k === "prompt" ? "Review open PRs" : null,
    };
    cmd.deferReply = async () => {};
    cmd.editReply = async (payload: any) => { edited.push(String(payload?.content ?? "")); };
    await bot.interaction(cmd);

    assert.equal(bot.sends.length, 1);
    assert.equal((bot.sends[0] as any)?.command, "new-session");
    assert.equal((bot.sends[0] as any)?.modelId, "anthropic/claude-sonnet-4-5");
    assert.equal((bot.sends[0] as any)?.prompt, "Review open PRs");
    assert.match(edited[0] ?? "", /Started a new session/);
    assert.match(edited[0] ?? "", new RegExp(`<#${GUILD_CHAN}>`));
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

  it("autocompletes /new-session cwd over active sessions", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      cwd: "/work/pi-config",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "pi-config", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });

    const responded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      commandName: "new-session",
      isAutocomplete: () => true,
      options: {
        getFocused: () => ({ name: "cwd", value: "pi-config" }),
        getString: () => null,
      },
      respond: async (choices: any[]) => { responded.push(choices); },
    });

    assert.equal(responded.length, 1);
    assert.equal(responded[0]?.[0]?.value, "/work/pi-config");
  });

  it("autocompletes /new-session model from the matching cwd session", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      cwd: "/work/pi-config",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "pi-config", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "list-models") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "models-list",
              requestId: parsed.requestId,
              models: [
                { id: "claude-sonnet-4-5", provider: "anthropic", name: "Claude Sonnet 4.5" },
                { id: "gemini-2.5-pro", provider: "google", name: "Gemini 2.5 Pro" },
              ],
            });
          }
        });
      }
    };

    const responded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      commandName: "new-session",
      isAutocomplete: () => true,
      options: {
        getFocused: () => ({ name: "model", value: "claude" }),
        getString: (k: string) => (k === "cwd" ? "/work/pi-config" : null),
      },
      respond: async (choices: any[]) => { responded.push(choices); },
    });

    assert.equal(responded.length, 1);
    assert.equal(responded[0]?.[0]?.value, "anthropic/claude-sonnet-4-5");
  });

  it("blocks session-scoped controls inside #ask-user", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildAskChannel: { channelId: ASK_CHAN, channelName: "ask-user", guildId: GUILD_ID, updatedAt: Date.now() },
    });

    for (const cmdName of ["steer", "followup", "undo", "redo", "new-session", "mcp", "coms", "memory", "settings"]) {
      const replies: string[] = [];
      const cmd = slash(cmdName, replies, { channelId: ASK_CHAN });
      cmd.options = { getString: (k: string) => (k === "message" ? "hello" : null) };
      await bot.interaction(cmd);
      assert.match(replies[0] ?? "", /#ask-user/, `expected /${cmdName} to be blocked in #ask-user`);
    }
    assert.deepEqual(bot.sends, []);
  });

  it("blocks session-scoped controls inside #pr-ready", async () => {
    const prChan = "chan-pr-ready";
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildPrChannel: { channelId: prChan, channelName: "pr-ready", guildId: GUILD_ID, updatedAt: Date.now() },
    });

    for (const cmdName of ["steer", "followup", "undo", "redo", "new-session", "mcp", "coms", "memory", "settings"]) {
      const replies: string[] = [];
      const cmd = slash(cmdName, replies, { channelId: prChan });
      cmd.options = { getString: (k: string) => (k === "message" ? "hello" : null) };
      await bot.interaction(cmd);
      assert.match(replies[0] ?? "", /#pr-ready/, `expected /${cmdName} to be blocked in #pr-ready`);
    }
    assert.deepEqual(bot.sends, []);
  });

  it("omits inactive persisted projects from /new-session cwd autocomplete", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      cwd: "/work/active-repo",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "active-repo", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
        "old-gone": { channelId: "chan-old", channelName: "archived-repo", guildId: GUILD_ID, status: "archived", updatedAt: Date.now() },
      },
    });

    const responded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      commandName: "new-session",
      isAutocomplete: () => true,
      options: {
        getFocused: () => ({ name: "cwd", value: "" }),
        getString: () => null,
      },
      respond: async (choices: any[]) => { responded.push(choices); },
    });

    assert.equal(responded.length, 1);
    assert.deepEqual(responded[0]?.map((c: any) => c.value), ["/work/active-repo"]);
  });

  it("returns empty model autocomplete when explicit /new-session cwd has no live session", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      cwd: "/work/active-repo",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "active-repo", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const otherDir = path.join(tmp, "unmatched-project");
    fs.mkdirSync(otherDir, { recursive: true });

    const responded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      commandName: "new-session",
      isAutocomplete: () => true,
      options: {
        getFocused: () => ({ name: "model", value: "" }),
        getString: (k: string) => (k === "cwd" ? otherDir : null),
      },
      respond: async (choices: any[]) => { responded.push(choices); },
    });

    assert.deepEqual(responded, [[]]);
    assert.deepEqual(bot.sends, []);
  });

  it("links the replacement session channel returned in new-session-result", async () => {
    const projDir = path.join(tmp, "proj-replacement");
    fs.mkdirSync(projDir, { recursive: true });
    const replacementChan = "chan-replacement";
    const bot = startBot({
      live: ["s1", "s2"],
      watchedSessionId: "s1",
      cwd: projDir,
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "old-sess", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
        s2: { channelId: replacementChan, channelName: "new-sess", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "new-session") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "new-session-result",
              requestId: parsed.requestId,
              ok: true,
              cancelled: false,
              sessionId: "s2",
              cwd: projDir,
              promptSent: false,
            });
          }
        });
      }
    };

    const edited: string[] = [];
    const cmd = slash("new-session", []);
    cmd.deferReply = async () => {};
    cmd.editReply = async (payload: any) => { edited.push(String(payload?.content ?? "")); };
    await bot.interaction(cmd);

    assert.match(edited[0] ?? "", new RegExp(`<#${replacementChan}>`));
    assert.doesNotMatch(edited[0] ?? "", new RegExp(`<#${GUILD_CHAN}>`));
  });

  it("clears expected echo when /new-session returns failure", async () => {
    const projDir = path.join(tmp, "proj-echo-fail");
    fs.mkdirSync(projDir, { recursive: true });
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      cwd: projDir,
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "proj-echo-fail", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "new-session") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "new-session-result",
              requestId: parsed.requestId,
              ok: false,
              cancelled: false,
              error: "new-session unavailable in this runtime",
            });
          }
        });
      }
    };

    const cmd = slash("new-session", []);
    cmd.options = { getString: (k: string) => (k === "prompt" ? "same prompt text" : null) };
    cmd.deferReply = async () => {};
    cmd.editReply = async () => {};
    await bot.interaction(cmd);

    const fakeClient = built.at(-1)!;
    const beforeDeliveries = fakeClient.deliveries.length;
    for (const hook of bot.hooks) {
      hook("s1", { type: "message_start", message: { role: "user", content: [{ type: "text", text: "same prompt text" }] } });
    }
    await settle();
    assert.ok(
      fakeClient.deliveries.slice(beforeDeliveries).some((d) => String(d?.content ?? "").includes("same prompt text")),
      "failed /new-session must not swallow a later identical user prompt echo",
    );
  });

  describe("Interactive /mcp, /coms, /memory and read-only /settings (#1843)", () => {
  function guildSessionBot(cwd?: string) {
    return startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      cwd,
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      guildAskChannel: { channelId: ASK_CHAN, channelName: "ask-user", guildId: GUILD_ID, updatedAt: Date.now() },
      guildPrChannel: { channelId: "chan-pr", channelName: "pr-ready", guildId: GUILD_ID, updatedAt: Date.now() },
    });
  }

  function makeSlash(name: string, opts: Record<string, string | null> = {}, channelId = GUILD_CHAN) {
    const replies: string[] = [];
    const edits: Array<{ content: string; components?: any[] }> = [];
    const interaction: any = {
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      isRepliable: () => true,
      commandName: name,
      guildId: GUILD_ID,
      channelId,
      user: { id: USER, username: "tester" },
      options: { getString: (k: string) => opts[k] ?? null },
      reply: async (p: any) => { replies.push(typeof p === "string" ? p : String(p?.content ?? "")); },
      deferReply: async () => {},
      editReply: async (p: any) => {
        edits.push({
          content: typeof p === "string" ? p : String(p?.content ?? ""),
          components: Array.isArray(p?.components) ? p.components : [],
        });
      },
    };
    return { interaction, replies, edits };
  }

  it("forwards /mcp reconnect to watched session with requestId correlation", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "mcp-reconnect") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "mcp-op-result",
              requestId: parsed.requestId,
              op: "reconnect",
              server: parsed.server,
              ok: true,
              output: `Reconnected to MCP server "${parsed.server}".`,
            });
          }
        });
      }
    };

    const { interaction, edits } = makeSlash("mcp", { action: "reconnect", server: "jira" });
    await bot.interaction(interaction);
    assert.equal(edits.length, 1);
    assert.match(edits[0]!.content, /MCP reconnect succeeded/);
    assert.match(edits[0]!.content, /jira/);
    assert.equal(bot.sends.some((s: any) => s.command === "mcp-reconnect" && s.server === "jira"), true);
  });

  it("attaches Reconnect buttons on /mcp list reply", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "mcp-list") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "mcp-list",
              requestId: parsed.requestId,
              servers: [{ name: "jira", status: "failed", error: "connection reset" }],
            });
          }
        });
      }
    };

    const { interaction, edits } = makeSlash("mcp", {});
    await bot.interaction(interaction);
    assert.equal(edits.length, 1);
    assert.match(edits[0]!.content, /jira/);
    assert.equal(edits[0]!.components?.length, 1);
  });

  it("handles mcp-reconnect button clicks by forwarding live mcp-reconnect", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "mcp-reconnect") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "mcp-op-result",
              requestId: parsed.requestId,
              op: "reconnect",
              server: parsed.server,
              ok: true,
              output: "Reconnected all.",
            });
          }
        });
      }
    };

    const edits: string[] = [];
    await bot.interaction({
      isButton: () => true,
      isStringSelectMenu: () => false,
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isModalSubmit: () => false,
      isRepliable: () => true,
      customId: "mcp-reconnect:s1:all",
      guildId: GUILD_ID,
      channelId: GUILD_CHAN,
      user: { id: USER, username: "tester" },
      deferReply: async () => {},
      editReply: async (p: any) => { edits.push(String(p?.content ?? "")); },
      reply: async () => {},
    });
    assert.equal(edits.length, 1);
    assert.match(edits[0]!, /Reconnected all/);
  });

  it("requires server argument for /mcp login", async () => {
    const bot = guildSessionBot();
    const { interaction, replies } = makeSlash("mcp", { action: "login" });
    await bot.interaction(interaction);
    assert.match(replies[0] ?? "", /specify a server name/);
    assert.deepEqual(bot.sends, []);
  });

  it("inspects queued items via /coms queue", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "coms-queue") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "coms-queue",
              requestId: parsed.requestId,
              active: true,
              items: [{ msg_id: "in-42", sender_name: "peer-a", status: "pending", prompt: "ping" }],
              outbound: [{ msg_id: "out-9", target_name: "peer-b", status: "pending" }],
            });
          }
        });
      }
    };

    const { interaction, edits } = makeSlash("coms", { action: "queue" });
    await bot.interaction(interaction);
    assert.equal(edits.length, 1);
    assert.match(edits[0]!.content, /peer-a/);
    assert.match(edits[0]!.content, /peer-b/);
  });

  it("forwards /coms send to the watched session", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "coms-send") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", { type: "coms-send-result", requestId: parsed.requestId, ok: true, target: parsed.target, msg_id: "m-1" });
          }
        });
      }
    };

    const sendCall = makeSlash("coms", { action: "send", peer: "worker-1", message: "status?" });
    await bot.interaction(sendCall.interaction);
    assert.match(sendCall.edits[0]?.content ?? "", /Sent message to \*\*worker-1\*\*/);
  });

  it("omits literal project all when forwarding /coms send", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "coms-send") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", { type: "coms-send-result", requestId: parsed.requestId, ok: true, target: parsed.target, msg_id: "m-2" });
          }
        });
      }
    };

    const sendCall = makeSlash("coms", { action: "send", peer: "worker-1", message: "hi", project: "all" });
    await bot.interaction(sendCall.interaction);
    const dispatched: any = bot.sends.find((s: any) => s.command === "coms-send");
    assert.ok(dispatched);
    assert.equal(dispatched.project, undefined);
  });

  it("filters /coms list by explicit project option", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "coms-peers") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "coms-peers",
              requestId: parsed.requestId,
              ownProject: "proj-a",
              peers: [
                { name: "peer-a", project: "proj-a", busy: false },
                { name: "peer-b", project: "proj-b", busy: false },
              ],
              stoppedPeers: [],
            });
          }
        });
      }
    };

    const listCall = makeSlash("coms", { action: "list", project: "proj-b" });
    await bot.interaction(listCall.interaction);
    assert.match(listCall.edits[0]?.content ?? "", /peer-b/);
    assert.doesNotMatch(listCall.edits[0]?.content ?? "", /peer-a/);
  });

  it("forwards /coms kill to the watched session", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "coms-kill") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", { type: "coms-kill-result", requestId: parsed.requestId, ok: true, message: `Stopped ${parsed.name}` });
          }
        });
      }
    };

    const killCall = makeSlash("coms", { action: "kill", peer: "worker-1" });
    await bot.interaction(killCall.interaction);
    assert.match(killCall.edits[0]?.content ?? "", /Stopped worker-1/);
  });

  it("forwards /coms revive to the watched session", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "coms-revive") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", { type: "coms-revive-result", requestId: parsed.requestId, ok: true, message: `Reviving ${parsed.name}` });
          }
        });
      }
    };

    const reviveCall = makeSlash("coms", { action: "revive", peer: "worker-1" });
    await bot.interaction(reviveCall.interaction);
    assert.match(reviveCall.edits[0]?.content ?? "", /Reviving worker-1/);
  });

  it("forwards /memory search to the watched session", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "memory-search") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", { type: "memory-search-result", requestId: parsed.requestId, ok: true, query: parsed.query, results: [{ id: "h1", category: "lesson", text: "Use signoff" }] });
          }
        });
      }
    };

    const searchCall = makeSlash("memory", { action: "search", query: "signoff" });
    await bot.interaction(searchCall.interaction);
    assert.match(searchCall.edits[0]?.content ?? "", /Use signoff/);
  });

  it("forwards /memory add to the watched session", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "memory-add") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", { type: "memory-add-result", requestId: parsed.requestId, ok: true, status: "added", message: "Added lesson" });
          }
        });
      }
    };

    const addCall = makeSlash("memory", { action: "add", text: "Prefer pure helpers", category: "pattern" });
    await bot.interaction(addCall.interaction);
    assert.match(addCall.edits[0]?.content ?? "", /Added lesson/);
  });

  it("forwards /memory forget to the watched session", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "memory-forget") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", { type: "memory-forget-result", requestId: parsed.requestId, ok: true, message: "Removed [lesson] Use signoff" });
          }
        });
      }
    };

    const forgetCall = makeSlash("memory", { action: "forget", query: "h1" });
    await bot.interaction(forgetCall.interaction);
    assert.match(forgetCall.edits[0]?.content ?? "", /Removed \[lesson\]/);
  });

  it("forwards /memory dream status to the watched session", async () => {
    const bot = guildSessionBot();
    const origSend = bot.clients.get("s1").ws.send;
    bot.clients.get("s1").ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "memory-dream") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", { type: "memory-dream-result", requestId: parsed.requestId, ok: true, action: parsed.action, message: "Auto-dreaming: enabled" });
          }
        });
      }
    };

    const dreamCall = makeSlash("memory", { action: "dream", dream_action: "status" });
    await bot.interaction(dreamCall.interaction);
    assert.match(dreamCall.edits[0]?.content ?? "", /Auto-dreaming: enabled/);
  });

  it("renders read-only /settings without dispatching mutations", async () => {
    const repoDir = fs.mkdtempSync(path.join(tmp, "settings-repo-"));
    const piDir = path.join(repoDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "pi-config-settings.json"),
      JSON.stringify({ dco: false, outside_cwd_access: "deny" }),
      "utf8",
    );

    const bot = guildSessionBot(repoDir);
    const { interaction, replies } = makeSlash("settings", { key: "outside_cwd_access" });
    await bot.interaction(interaction);
    assert.equal(replies.length, 1);
    assert.match(replies[0]!, /outside_cwd_access/);
    assert.doesNotMatch(replies[0]!, /terminal-only|🔒/);
    assert.match(replies[0]!, /Read-only/);
    assert.deepEqual(bot.sends, [], "read-only /settings must never dispatch a settings-set command");
  });

  it("guards /settings in #ask-user with an ephemeral redirect", async () => {
    const bot = guildSessionBot();
    const { interaction, replies } = makeSlash("settings", {}, ASK_CHAN);
    await bot.interaction(interaction);
    assert.match(replies[0] ?? "", /#ask-user/);
  });

  it("guards /settings in #pr-ready with an ephemeral redirect", async () => {
    const bot = guildSessionBot();
    const { interaction, replies } = makeSlash("settings", {}, "chan-pr");
    await bot.interaction(interaction);
    assert.match(replies[0] ?? "", /#pr-ready/);
  });

  it("returns empty autocomplete choices for /settings inside #ask-user", async () => {
    const bot = guildSessionBot();
    const responded: any[] = [];
    await bot.interaction({
      isAutocomplete: () => true,
      isChatInputCommand: () => false,
      isButton: () => false,
      isStringSelectMenu: () => false,
      commandName: "settings",
      guildId: GUILD_ID,
      channelId: ASK_CHAN,
      user: { id: USER },
      options: { getFocused: () => ({ name: "key", value: "dco" }) },
      respond: async (choices: any[]) => { responded.push(choices); },
    });
    assert.deepEqual(responded, [[]]);
  });

  it("returns empty autocomplete choices for /settings inside #pr-ready", async () => {
    const bot = guildSessionBot();
    const responded: any[] = [];
    await bot.interaction({
      isAutocomplete: () => true,
      isChatInputCommand: () => false,
      isButton: () => false,
      isStringSelectMenu: () => false,
      commandName: "settings",
      guildId: GUILD_ID,
      channelId: "chan-pr",
      user: { id: USER },
      options: { getFocused: () => ({ name: "key", value: "dco" }) },
      respond: async (choices: any[]) => { responded.push(choices); },
    });
    assert.deepEqual(responded, [[]]);
  });
  });
});

describe("interactive /tasks, /worktrees, and /usage handlers (#1846)", () => {
  const PR_CHAN = "chan-pr";

  function wireTaskResponder(
    bot: Bot,
    tasks: Array<{ id: string; subject: string; status: string; assignee: string }>,
    onComplete?: (parsed: any) => { ok: boolean; error?: string },
  ) {
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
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
    };
  }

  it("attaches Complete buttons only for open user-assigned tasks on /tasks list", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    wireTaskResponder(bot, [
      { id: "1", subject: "Agent work", status: "in_progress", assignee: "llm" },
      { id: "2", subject: "Merge PR #1846", status: "pending", assignee: "user" },
      { id: "3", subject: "Already closed", status: "completed", assignee: "user" },
    ]);

    const payloads: any[] = [];
    const cmd = slash("tasks", []);
    cmd.deferReply = async () => {};
    cmd.editReply = async (payload: any) => { payloads.push(payload); return { id: "msg-tasks-1" }; };
    await bot.interaction(cmd);

    assert.equal(payloads.length, 1);
    const buttonIds = payloads[0].components[0].toJSON().components.map((c: any) => c.custom_id);
    assert.deepEqual(buttonIds, ["task-complete-modal:2"]);
  });

  it("opens a completion modal when clicking a user task Complete button", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    wireTaskResponder(bot, [{ id: "2", subject: "Merge PR #1846", status: "pending", assignee: "user" }]);

    const listCmd = slash("tasks", []);
    listCmd.deferReply = async () => {};
    listCmd.editReply = async () => ({ id: "msg-tasks-2" });
    await bot.interaction(listCmd);

    const modalsShown: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: "task-complete-modal:2",
      message: { id: "msg-tasks-2" },
      isButton: () => true,
      isRepliable: () => true,
      showModal: async (m: any) => { modalsShown.push(m.toJSON()); },
      reply: async () => {},
      update: async () => {},
    });

    assert.equal(modalsShown.length, 1);
    assert.match(modalsShown[0].custom_id, /^task-complete-submit:2:/);
  });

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
    for (const sid of ["s1", "s2"]) {
      const client = bot.clients.get(sid)!;
      const origSend = client.ws.send;
      client.ws.send = (raw: string) => {
        origSend(raw);
        const parsed = JSON.parse(raw);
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
      };
    }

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

  it("completes a user task with optional note when submitting the completion modal", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    wireTaskResponder(bot, [{ id: "2", subject: "Merge PR #1846", status: "pending", assignee: "user" }]);

    const replies: string[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: "task-complete-submit:2",
      isModalSubmit: () => true,
      isRepliable: () => true,
      fields: { getTextInputValue: (id: string) => (id === "completion_note" ? "Merged on GitHub" : "") },
      deferReply: async () => {},
      editReply: async (p: any) => { replies.push(String(p?.content ?? "")); },
      reply: async (p: any) => { replies.push(String(p?.content ?? "")); },
    });

    const completeSend = bot.sends.find((s: any) => s.command === "task-op" && s.op === "complete") as any;
    assert.ok(completeSend);
    assert.equal(completeSend.taskId, "2");
    assert.equal(completeSend.completionNote, "Merged on GitHub");
    assert.match(replies[0] ?? "", /Completed `\[you\]` task \*\*#2\*\*/);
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

  it("creates a task via /tasks action:create", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    wireTaskResponder(bot, []);

    const replies: string[] = [];
    const cmd = slash("tasks", replies);
    cmd.options = {
      getString: (k: string) => ({
        action: "create",
        subject: "Verify staging",
        description: "Check logs",
        assignee: "user",
      } as Record<string, string>)[k] ?? null,
    };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { replies.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    const createSend = bot.sends.find((s: any) => s.command === "task-op" && s.op === "create") as any;
    assert.ok(createSend);
    assert.equal(createSend.subject, "Verify staging");
    assert.equal(createSend.description, "Check logs");
    assert.equal(createSend.assignee, "user");
    assert.match(replies[0] ?? "", /Created `\[you\]` task/);
  });

  it("deletes a pending task via /tasks action:delete", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    wireTaskResponder(bot, [{ id: "4", subject: "Obsolete step", status: "pending", assignee: "llm" }]);

    const replies: string[] = [];
    const cmd = slash("tasks", replies);
    cmd.options = {
      getString: (k: string) => (k === "action" ? "delete" : k === "id" ? "#4" : null),
    };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { replies.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    const deleteSend = bot.sends.find((s: any) => s.command === "task-op" && s.op === "delete") as any;
    assert.equal(deleteSend?.taskId, "4");
    assert.equal(deleteSend?.expectedStatus, "pending");
    assert.match(replies[0] ?? "", /Deleted pending task \*\*#4\*\*/);
  });

  it("reports failure when /tasks delete is rejected by task-op-result", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    wireTaskResponder(
      bot,
      [{ id: "4", subject: "Raced step", status: "pending", assignee: "llm" }],
      () => ({ ok: false, error: "Only pending tasks can be deleted (task #4 is in_progress)." }),
    );

    const replies: string[] = [];
    const cmd = slash("tasks", replies);
    cmd.options = {
      getString: (k: string) => (k === "action" ? "delete" : k === "id" ? "4" : null),
    };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { replies.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    assert.match(replies[0] ?? "", /Only pending tasks can be deleted/);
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

  it("lists worktrees via /worktrees using browser-ops", async () => {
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
              id: "/repo/.worktrees/w1",
              path: "/repo/.worktrees/w1",
              relativePath: ".worktrees/w1",
              label: "w1",
              head: "1111111",
              branch: "feat/w1",
              detached: false,
              bare: false,
              isMain: false,
              isCurrent: false,
              locked: false,
              prunable: false,
              dirtyText: "clean",
              tags: [],
              peers: [{ name: "peer-w1", project: "repo", cwd: "/repo/.worktrees/w1", busy: false, pid: 42, purpose: "work" }],
              canRemove: true,
            },
          ],
        }),
        prune: async () => ({ op: "prune", ok: true, message: "Pruned 0.", pruned: [], removedGhosts: [], skippedGhosts: [] }),
        remove: async () => ({ op: "remove", ok: true, message: "Removed.", removed: [], failed: [] }),
      },
    });

    const edited: string[] = [];
    const cmd = slash("worktrees", []);
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { edited.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    assert.match(edited[0] ?? "", /`feat\/w1`/);
    assert.match(edited[0] ?? "", /peer: `peer-w1`/);
  });

  it("prunes worktrees via /worktrees action:prune", async () => {
    let prunedCwd = "";
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      cwd: "/repo",
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      worktreeOps: {
        load: async () => ({ cwd: "/repo", linkedCount: 0, dirtyCount: 0, inLinkedWorktree: false, worktrees: [] }),
        prune: async (_sid, cwd) => {
          prunedCwd = cwd;
          return { op: "prune", ok: true, message: "Pruned 1 stale worktree.", pruned: ["w-old"], removedGhosts: [], skippedGhosts: [] };
        },
        remove: async () => ({ op: "remove", ok: true, message: "Removed.", removed: [], failed: [] }),
      },
    });

    const edited: string[] = [];
    const cmd = slash("worktrees", []);
    cmd.options = { getString: (k: string) => (k === "action" ? "prune" : null) };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { edited.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    assert.equal(prunedCwd, "/repo");
    assert.match(edited[0] ?? "", /Pruned 1 stale worktree/);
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

  it("aborts worktree removal when Cancel button is clicked", async () => {
    let removeCalled = false;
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
              id: "/repo/.worktrees/keep-me",
              path: "/repo/.worktrees/keep-me",
              relativePath: ".worktrees/keep-me",
              label: "keep-me",
              head: "abc1234",
              branch: "feat/keep",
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
    cmd.options = { getString: (k: string) => (k === "action" ? "remove" : k === "target" ? "feat/keep" : null) };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { confirmPayloads.push(p); };
    await bot.interaction(cmd);

    const cancelButtonId = confirmPayloads[0].components[0].toJSON().components[1].custom_id;
    assert.match(cancelButtonId, /^wt-remove-cancel:/);

    const updates: string[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: cancelButtonId,
      isButton: () => true,
      isRepliable: () => true,
      update: async (p: any) => { updates.push(String(p?.content ?? "")); },
    });

    assert.equal(removeCalled, false);
    assert.match(updates[0] ?? "", /Cancelled removal/);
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

  it("clamps oversized worktree error messages under Discord's 2000-char limit", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      cwd: "/repo",
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      worktreeOps: {
        load: async () => ({ cwd: "/repo", linkedCount: 0, dirtyCount: 0, inLinkedWorktree: false, worktrees: [] }),
        prune: async () => ({
          op: "prune",
          ok: false,
          message: `git error: ${"x".repeat(3000)}`,
          pruned: [],
          removedGhosts: [],
          skippedGhosts: [],
        }),
        remove: async () => ({ op: "remove", ok: true, message: "ok", removed: [], failed: [] }),
      },
    });

    const edited: string[] = [];
    const cmd = slash("worktrees", []);
    cmd.options = { getString: (k: string) => (k === "action" ? "prune" : null) };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { edited.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    assert.equal(edited.length, 1);
    assert.ok(edited[0]!.length <= 2000, `expected <= 2000 chars, got ${edited[0]!.length}`);
  });

  it("offers Force Remove confirmation when standard worktree remove returns needsForce", async () => {
    const forceFlags: boolean[] = [];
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
              id: "/repo/.worktrees/dirty-race",
              path: "/repo/.worktrees/dirty-race",
              relativePath: ".worktrees/dirty-race",
              label: "dirty-race",
              head: "abc1234",
              branch: "feat/dirty",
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
        remove: async (_sid, _cwd, _paths, opts) => {
          forceFlags.push(opts?.force === true);
          if (!opts?.force) {
            return { op: "remove", ok: false, needsForce: true, message: "Worktree has untracked files.", removed: [], failed: [] };
          }
          return { op: "remove", ok: true, message: "Force removed worktree.", removed: ["/repo/.worktrees/dirty-race"], failed: [] };
        },
      },
    });

    const firstConfirm: any[] = [];
    const cmd = slash("worktrees", []);
    cmd.options = { getString: (k: string) => (k === "action" ? "remove" : k === "target" ? "feat/dirty" : null) };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { firstConfirm.push(p); };
    await bot.interaction(cmd);

    const stdId = firstConfirm[0].components[0].toJSON().components[0].custom_id;
    const secondConfirm: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: stdId,
      isButton: () => true,
      isRepliable: () => true,
      deferUpdate: async () => {},
      editReply: async (p: any) => { secondConfirm.push(p); },
    });

    const forceId = secondConfirm[0].components[0].toJSON().components[0].custom_id;
    assert.match(forceId, /^wt-remove-force:/);

    const finalReplies: string[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      customId: forceId,
      isButton: () => true,
      isRepliable: () => true,
      deferUpdate: async () => {},
      editReply: async (p: any) => { finalReplies.push(String(p?.content ?? "")); },
    });

    assert.deepEqual(forceFlags, [false, true]);
    assert.match(finalReplies[0] ?? "", /Force removed worktree/);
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

  it("responds to /worktrees target autocomplete with linked worktree choices", async () => {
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
              id: "/repo/.worktrees/ac-branch",
              path: "/repo/.worktrees/ac-branch",
              relativePath: ".worktrees/ac-branch",
              label: "ac-branch",
              head: "abc1234",
              branch: "feat/autocomplete-me",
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
        remove: async () => ({ op: "remove", ok: true, message: "ok", removed: [], failed: [] }),
      },
    });

    const responded: any[] = [];
    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      commandName: "worktrees",
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: "target", value: "auto" }) },
      respond: async (choices: any[]) => { responded.push(choices); },
    });

    assert.equal(responded.length, 1);
    assert.equal(responded[0][0]?.value, ".worktrees/ac-branch");
  });

  it("renders /usage embed for watched session", async () => {
    const seenPeriods: string[] = [];
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      cwd: "/repo/pi-config",
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      getUsage: ({ period }) => {
        seenPeriods.push(period);
        return {
          ok: true,
          data: {
            period,
            db_available: true,
            totals: {
              cost_usd: 1.25,
              input_tokens: 20_000,
              output_tokens: 5_000,
              cache_read_tokens: 80_000,
              cache_write_tokens: 0,
              reasoning_tokens: 0,
              total_tokens: 105_000,
              cache_hit_pct: 80,
              turns: 4,
              sessions: 1,
              projects: 1,
            },
            models: [],
            projects: [
              {
                project_key: "pi-config",
                project_name: "pi-config",
                cost_usd: 1.25,
                total_tokens: 105_000,
                input_tokens: 20_000,
                output_tokens: 5_000,
                cache_read_tokens: 80_000,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                cache_hit_pct: 80,
                turns: 4,
                sessions_count: 1,
                models: [],
                sessions: [
                  {
                    session_id: "s1",
                    session_name: "pi-config",
                    session_cwd: "/repo/pi-config",
                    turns: 4,
                    cost_usd: 1.25,
                    total_tokens: 105_000,
                    input_tokens: 20_000,
                    output_tokens: 5_000,
                    cache_read_tokens: 80_000,
                    cache_write_tokens: 0,
                    reasoning_tokens: 0,
                    cache_hit_pct: 80,
                    models: [],
                  },
                ],
              },
            ],
          },
        };
      },
    });

    const replies: any[] = [];
    const cmd = slash("usage", []);
    cmd.options = { getString: (k: string) => (k === "period" ? "7d" : k === "scope" ? "session" : null) };
    cmd.reply = async (p: any) => { replies.push(p); };
    await bot.interaction(cmd);

    assert.deepEqual(seenPeriods, ["7d"]);
    assert.equal(replies.length, 1);
    assert.match(replies[0].embeds[0].title, /Last 7 days/);
    assert.equal(replies[0].embeds[0].fields.find((f: any) => f.name === "Cost")?.value, "**$1.25**");
  });

  it("defers /usage reply before invoking the usage provider", async () => {
    const order: string[] = [];
    const bot = startBot({
      live: [],
      watchedSessionId: null,
      threads: {},
      getUsage: ({ period }) => {
        order.push("getUsage");
        return {
          ok: true,
          data: {
            period,
            db_available: true,
            totals: {
              cost_usd: 1,
              input_tokens: 1000,
              output_tokens: 500,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              reasoning_tokens: 0,
              total_tokens: 1500,
              cache_hit_pct: 0,
              turns: 1,
              sessions: 1,
              projects: 1,
            },
            models: [],
            projects: [],
          },
        };
      },
    });

    const edited: any[] = [];
    const cmd = slash("usage", [], { channelId: PLAIN });
    cmd.options = { getString: (k: string) => (k === "scope" ? "all" : k === "period" ? "today" : null) };
    cmd.deferReply = async () => { order.push("deferReply"); };
    cmd.editReply = async (p: any) => { order.push("editReply"); edited.push(p); };
    await bot.interaction(cmd);

    assert.deepEqual(order, ["deferReply", "getUsage", "editReply"]);
    assert.equal(edited.length, 1);
  });

  it("passes includePrs false on default /worktrees autocomplete RPC", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      cwd: "/repo",
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "worktrees-list") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "worktrees-list",
              requestId: parsed.requestId,
              cwd: "/repo",
              linkedCount: 0,
              dirtyCount: 0,
              inLinkedWorktree: false,
              worktrees: [],
            });
          }
        });
      }
    };

    await bot.interaction({
      user: { id: USER, username: "tester" },
      channelId: GUILD_CHAN,
      guildId: GUILD_ID,
      commandName: "worktrees",
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: "target", value: "" }) },
      respond: async () => {},
    });

    const listSend = bot.sends.find((s: any) => s.command === "worktrees-list") as any;
    assert.equal(listSend?.includePrs, false);
  });

  it("allows /usage scope:all without an active session", async () => {
    const bot = startBot({
      live: [],
      watchedSessionId: null,
      threads: {},
      getUsage: ({ period }) => ({
        ok: true,
        data: {
          period,
          db_available: true,
          totals: {
            cost_usd: 9.5,
            input_tokens: 100_000,
            output_tokens: 20_000,
            cache_read_tokens: 200_000,
            cache_write_tokens: 10_000,
            reasoning_tokens: 0,
            total_tokens: 330_000,
            cache_hit_pct: 64.5,
            turns: 12,
            sessions: 3,
            projects: 2,
          },
          models: [],
          projects: [],
        },
      }),
    });

    const replies: any[] = [];
    const cmd = slash("usage", [], { channelId: PLAIN });
    cmd.options = { getString: (k: string) => (k === "scope" ? "all" : k === "period" ? "all" : null) };
    cmd.reply = async (p: any) => { replies.push(p); };
    await bot.interaction(cmd);

    assert.equal(replies.length, 1);
    assert.match(replies[0].embeds[0].title, /All Projects \(All time\)/);
  });

  it("blocks /worktrees inside #ask-user channel", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      guildAskChannel: { channelId: ASK_CHAN, channelName: "ask-user", guildId: GUILD_ID, updatedAt: Date.now() },
    });

    const askReplies: string[] = [];
    const askCmd = slash("worktrees", askReplies, { channelId: ASK_CHAN });
    await bot.interaction(askCmd);
    assert.match(askReplies[0] ?? "", /#ask-user/);
  });

  it("routes default /worktrees prune through session RPC worktrees-prune command", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      cwd: "/repo",
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
    });
    const client = bot.clients.get("s1")!;
    const origSend = client.ws.send;
    client.ws.send = (raw: string) => {
      origSend(raw);
      const parsed = JSON.parse(raw);
      if (parsed.command === "worktrees-prune") {
        setImmediate(() => {
          for (const hook of bot.hooks) {
            hook("s1", {
              type: "worktrees-op-result",
              requestId: parsed.requestId,
              op: "prune",
              ok: true,
              message: "Pruned via session RPC.",
              pruned: [],
              removedGhosts: [],
              skippedGhosts: [],
            });
          }
        });
      }
    };

    const edited: string[] = [];
    const cmd = slash("worktrees", []);
    cmd.options = { getString: (k: string) => (k === "action" ? "prune" : null) };
    cmd.deferReply = async () => {};
    cmd.editReply = async (p: any) => { edited.push(String(p?.content ?? "")); };
    await bot.interaction(cmd);

    assert.ok(bot.sends.some((s: any) => s.command === "worktrees-prune"));
    assert.match(edited[0] ?? "", /Pruned via session RPC/);
  });

  it("blocks /usage inside #pr-ready channel", async () => {
    const bot = startBot({
      live: ["s1"],
      watchedSessionId: "s1",
      threads: {},
      guildChannels: {
        s1: { channelId: GUILD_CHAN, channelName: "s1", guildId: GUILD_ID, status: "active", updatedAt: Date.now() },
      },
      guildPrChannel: { channelId: PR_CHAN, channelName: "pr-ready", guildId: GUILD_ID, updatedAt: Date.now() },
    });

    const prReplies: string[] = [];
    const prCmd = slash("usage", prReplies, { channelId: PR_CHAN });
    await bot.interaction(prCmd);
    assert.match(prReplies[0] ?? "", /#pr-ready/);
  });
});
