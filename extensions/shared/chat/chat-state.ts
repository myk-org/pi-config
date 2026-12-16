/**
 * Persistent per-user Discord state.
 *
 * The old file had no version, was written non-atomically, grew without bound,
 * and persisted `pendingAskUser` — which meant a prompt left unanswered survived
 * a restart and silently ate the user's next DM hours later. Pending prompts are
 * deliberately NOT persisted here: they belong to a live agent turn.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createLogger } from "../logger.ts";

const log = createLogger("chat-state");

export const STATE_VERSION = 2;
/** Users with no activity for this long are pruned from the state file. */
export const STALE_USER_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_STATE_USERS = 200;

/** Exactly what is allowed on disk — anything else is dropped on load. */
export interface DiscordUserState {
  watchedSessionId: string | null;
  responseChannelId: string | null;
  /** Thread created for the watched session, when threads are in use. */
  threadId?: string | null;
  /**
   * sessionId -> threadId, so switching back to a session reuses its thread
   * instead of creating a second one and losing the history (Qodo f649327c).
   */
  threads?: Record<string, string>;
  /**
   * sessionId -> the last prompt sent for it, so a 🔁 reaction can resend it
   * without the user retyping (Discord reaction shortcut).
   *
   * The flags matter: a truncated prompt or one that carried images cannot be
   * replayed faithfully, and pretending otherwise sends a different request.
   */
  lastPrompts?: Record<string, LastPromptEntry>;
  /** Last interaction, used for pruning. */
  updatedAt: number;
  /** `/disconnect` muted delivery; persisted so a restart does not start notifying again. */
  deliveryMuted?: boolean;
  /** Sessions whose thread exists only to deliver a question — not a subscription. */
  promptOnlyTargets?: Record<string, true>;
  /** responseChannelId when it is a DM, so it is never offered as a thread parent. */
  dmChannelId?: string | null;
  /** Explicit unwatched session subscriptions delivered privately. */
  dmTargets?: Record<string, string>;
}

/** A remembered prompt is for retrying, not for storage: keep it small. */
export const MAX_LAST_PROMPT_CHARS = 4000;

/** Sessions whose last prompt is remembered; older ones are dropped. */
export const MAX_LAST_PROMPTS = 10;

export interface LastPromptEntry {
  text: string;
  /** The original prompt carried images, which a retry cannot resend. */
  hadImages: boolean;
  /** The stored text is shorter than the original: a retry would differ. */
  truncated: boolean;
}

/** Threads remembered per user; older ones are dropped. */
export const MAX_THREADS_PER_USER = 20;

/** Guild channel-per-session mappings remembered on disk; older ones are dropped. */
export const MAX_GUILD_CHANNELS = 500;

export type PersistedGuildChannelStatus = "active" | "archived" | "kept";

export interface PersistedGuildChannel {
  channelId: string;
  channelName: string;
  guildId: string;
  cwd?: string | null;
  projectName?: string | null;
  categoryId?: string | null;
  categoryAutoCreated?: boolean;
  /** Pinned live Session Header Card message ID in this session channel (#1828). */
  headerMessageId?: string | null;
  status: PersistedGuildChannelStatus;
  updatedAt: number;
}

/** Guild subagent thread mappings remembered on disk across restarts; older ones are dropped. */
export const MAX_GUILD_SUBAGENTS = 200;

export type PersistedGuildSubagentStatus = "active" | "archived" | "fallback";

export interface PersistedGuildSubagent {
  parentSessionId: string;
  parentChannelId: string;
  guildId: string;
  threadId: string | null;
  threadName: string;
  status: PersistedGuildSubagentStatus;
  updatedAt: number;
}

export interface PersistedGuildAskChannel {
  channelId: string;
  channelName: string;
  guildId: string;
  updatedAt: number;
}

export interface PersistedGuildPrChannel {
  channelId: string;
  channelName: string;
  guildId: string;
  updatedAt: number;
}

/** PR alert deduplication records remembered on disk across daemon restarts; older ones are dropped. */
export const MAX_PR_ALERTS = 200;

export type PersistedPrAlertStatus = "ready" | "merged" | "updated";

export interface PersistedPrAlertRecord {
  repo: string;
  prNumber: number;
  headSha: string;
  channelId: string;
  messageId: string;
  title: string;
  url: string;
  status: PersistedPrAlertStatus;
  alertedAt: number;
  updatedAt: number;
}

export interface PersistedDiscordState {
  version: number;
  users: Record<string, DiscordUserState>;
  /** sessionId -> guild text channel metadata (dedicated server channel-per-session mode). */
  guildChannels?: Record<string, PersistedGuildChannel>;
  /** subagent sessionId -> nested read-only public thread metadata across bot restarts. */
  guildSubagents?: Record<string, PersistedGuildSubagent>;
  /** Dedicated #ask-user channel metadata across bot restarts (#1813). */
  guildAskChannel?: PersistedGuildAskChannel;
  /** Dedicated #pr-ready channel metadata across bot restarts (#1827). */
  guildPrChannel?: PersistedGuildPrChannel;
  /** repo#prNumber -> posted #pr-ready alert metadata for restart-safe deduplication & in-place edits (#1827). */
  prAlerts?: Record<string, PersistedPrAlertRecord>;
}

export function emptyState(): PersistedDiscordState {
  return { version: STATE_VERSION, users: {} };
}

function coerceUser(raw: unknown): DiscordUserState | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const watched = typeof value.watchedSessionId === "string" ? value.watchedSessionId : null;
  const channel = typeof value.responseChannelId === "string" ? value.responseChannelId : null;
  const thread = typeof value.threadId === "string" ? value.threadId : null;
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
    ? value.updatedAt
    : 0;
  const threads: Record<string, string> = {};
  if (value.threads && typeof value.threads === "object") {
    for (const [sessionId, threadId] of Object.entries(value.threads as Record<string, unknown>)) {
      if (typeof threadId === "string" && threadId) threads[sessionId] = threadId;
    }
  }
  const dmChannelId = typeof value.dmChannelId === "string" ? value.dmChannelId : null;
  const dmTargets: Record<string, string> = {};
  if (dmChannelId && value.dmTargets && typeof value.dmTargets === "object") {
    for (const [sessionId, target] of Object.entries(value.dmTargets)) {
      if (sessionId && target === dmChannelId) dmTargets[sessionId] = dmChannelId;
    }
  }
  // A user with no binding at all carries no information.
  if (!watched && !channel && !Object.keys(dmTargets).length) return null;
  const lastPrompts: Record<string, LastPromptEntry> = {};
  if (value.lastPrompts && typeof value.lastPrompts === "object") {
    for (const [sessionId, raw] of Object.entries(value.lastPrompts as Record<string, unknown>)) {
      // A bare string is the older shape: keep it working, flags default false.
      if (typeof raw === "string" && raw) {
        lastPrompts[sessionId] = { text: raw.slice(0, MAX_LAST_PROMPT_CHARS), hadImages: false, truncated: raw.length > MAX_LAST_PROMPT_CHARS };
        continue;
      }
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      if (typeof entry.text !== "string" || !entry.text) continue;
      lastPrompts[sessionId] = {
        text: entry.text.slice(0, MAX_LAST_PROMPT_CHARS),
        hadImages: entry.hadImages === true,
        truncated: entry.truncated === true || entry.text.length > MAX_LAST_PROMPT_CHARS,
      };
    }
  }
  const promptOnlyTargets = Object.fromEntries(Object.entries(
    value.promptOnlyTargets && typeof value.promptOnlyTargets === "object" ? value.promptOnlyTargets : {},
  ).filter(([, flag]) => flag === true)) as Record<string, true>;
  log.debug("discord user bindings restored", { dmTargets: Object.keys(dmTargets).length, threads: Object.keys(threads).length });
  return { watchedSessionId: watched, responseChannelId: channel, threadId: thread, threads, lastPrompts, updatedAt,
    dmChannelId, dmTargets, deliveryMuted: value.deliveryMuted === true, promptOnlyTargets };
}

function coerceGuildChannel(raw: unknown, now: number): PersistedGuildChannel | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const channelId = typeof value.channelId === "string" ? value.channelId.trim() : "";
  const channelName = typeof value.channelName === "string" ? value.channelName.trim() : "";
  const guildId = typeof value.guildId === "string" ? value.guildId.trim() : "";
  if (!channelId || !guildId) return null;
  const status: PersistedGuildChannelStatus =
    value.status === "active" || value.status === "archived" || value.status === "kept"
      ? value.status
      : "active";
  const cwd = typeof value.cwd === "string" && value.cwd.trim() ? value.cwd.trim() : null;
  const projectName = typeof value.projectName === "string" && value.projectName.trim() ? value.projectName.trim() : null;
  const categoryId = typeof value.categoryId === "string" && value.categoryId.trim() ? value.categoryId.trim() : null;
  const categoryAutoCreated = value.categoryAutoCreated === true ? true : undefined;
  const headerMessageId =
    typeof value.headerMessageId === "string" && value.headerMessageId.trim()
      ? value.headerMessageId.trim()
      : null;
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt > 0
    ? value.updatedAt
    : now;
  return {
    channelId,
    channelName: channelName || "pi-session",
    guildId,
    cwd,
    ...(projectName !== null ? { projectName } : {}),
    ...(categoryId !== null ? { categoryId } : {}),
    ...(categoryAutoCreated ? { categoryAutoCreated: true } : {}),
    ...(headerMessageId !== null ? { headerMessageId } : {}),
    status,
    updatedAt,
  };
}

function coerceGuildSubagent(raw: unknown, now: number): PersistedGuildSubagent | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const parentSessionId = typeof value.parentSessionId === "string" ? value.parentSessionId.trim() : "";
  const parentChannelId = typeof value.parentChannelId === "string" ? value.parentChannelId.trim() : "";
  const guildId = typeof value.guildId === "string" ? value.guildId.trim() : "";
  if (!parentSessionId || !parentChannelId || !guildId) return null;
  const threadId = typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null;
  const threadName = typeof value.threadName === "string" && value.threadName.trim() ? value.threadName.trim() : "subagent";
  const status: PersistedGuildSubagentStatus =
    value.status === "active" || value.status === "archived" || value.status === "fallback"
      ? value.status
      : "active";
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt > 0
    ? value.updatedAt
    : now;
  return { parentSessionId, parentChannelId, guildId, threadId, threadName, status, updatedAt };
}

function coerceGuildAskChannel(raw: unknown, now: number): PersistedGuildAskChannel | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const channelId = typeof value.channelId === "string" ? value.channelId.trim() : "";
  const guildId = typeof value.guildId === "string" ? value.guildId.trim() : "";
  if (!channelId || !guildId) return null;
  const channelName = typeof value.channelName === "string" && value.channelName.trim() ? value.channelName.trim() : "ask-user";
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt > 0
    ? value.updatedAt
    : now;
  return { channelId, channelName, guildId, updatedAt };
}

function coerceGuildPrChannel(raw: unknown, now: number): PersistedGuildPrChannel | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const channelId = typeof value.channelId === "string" ? value.channelId.trim() : "";
  const guildId = typeof value.guildId === "string" ? value.guildId.trim() : "";
  if (!channelId || !guildId) return null;
  const channelName = typeof value.channelName === "string" && value.channelName.trim() ? value.channelName.trim() : "pr-ready";
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt > 0
    ? value.updatedAt
    : now;
  return { channelId, channelName, guildId, updatedAt };
}

function coercePrAlertRecord(raw: unknown, now: number): PersistedPrAlertRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const repo = typeof value.repo === "string" ? value.repo.trim() : "";
  const prNumber = typeof value.prNumber === "number" && Number.isInteger(value.prNumber) && value.prNumber > 0
    ? value.prNumber
    : 0;
  const channelId = typeof value.channelId === "string" ? value.channelId.trim() : "";
  const messageId = typeof value.messageId === "string" ? value.messageId.trim() : "";
  if (!repo || !prNumber || !channelId || !messageId) return null;
  const headSha = typeof value.headSha === "string" ? value.headSha.trim() : "";
  const title = typeof value.title === "string" ? value.title.trim() : `PR #${prNumber}`;
  const url = typeof value.url === "string" ? value.url.trim() : "";
  const status: PersistedPrAlertStatus =
    value.status === "ready" || value.status === "merged" || value.status === "updated"
      ? value.status
      : "ready";
  const alertedAt = typeof value.alertedAt === "number" && Number.isFinite(value.alertedAt) && value.alertedAt > 0
    ? value.alertedAt
    : now;
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt > 0
    ? value.updatedAt
    : alertedAt;
  return { repo, prNumber, headSha, channelId, messageId, title, url, status, alertedAt, updatedAt };
}

/**
 * Read any historical shape and return a current one.
 *
 * v1 was the bare per-user map with `pendingAskUser` in it; that field is
 * dropped here, which is what stops a stale prompt from surviving a restart.
 */
export function migrateState(raw: unknown, now: number = Date.now()): PersistedDiscordState {
  if (!raw || typeof raw !== "object") return emptyState();
  const record = raw as Record<string, unknown>;
  const usersSource = (record.users && typeof record.users === "object"
    ? record.users
    : // v1: the whole object was the user map
      record) as Record<string, unknown>;

  const users: Record<string, DiscordUserState> = {};
  for (const [userId, value] of Object.entries(usersSource)) {
    if (
      userId === "version" ||
      userId === "users" ||
      userId === "guildChannels" ||
      userId === "guildSubagents" ||
      userId === "guildAskChannel" ||
      userId === "guildPrChannel" ||
      userId === "prAlerts"
    ) {
      continue;
    }
    const coerced = coerceUser(value);
    if (!coerced) continue;
    users[userId] = coerced.updatedAt ? coerced : { ...coerced, updatedAt: now };
  }
  const guildChannels: Record<string, PersistedGuildChannel> = {};
  if (record.guildChannels && typeof record.guildChannels === "object") {
    for (const [sessionId, value] of Object.entries(record.guildChannels as Record<string, unknown>)) {
      if (!sessionId.trim()) continue;
      const coerced = coerceGuildChannel(value, now);
      if (coerced) guildChannels[sessionId] = coerced;
    }
  }
  const guildSubagents: Record<string, PersistedGuildSubagent> = {};
  if (record.guildSubagents && typeof record.guildSubagents === "object") {
    for (const [sessionId, value] of Object.entries(record.guildSubagents as Record<string, unknown>)) {
      if (!sessionId.trim()) continue;
      const coerced = coerceGuildSubagent(value, now);
      if (coerced) guildSubagents[sessionId] = coerced;
    }
  }
  const guildAskChannel = coerceGuildAskChannel(record.guildAskChannel, now);
  const guildPrChannel = coerceGuildPrChannel(record.guildPrChannel, now);
  const prAlerts: Record<string, PersistedPrAlertRecord> = {};
  if (record.prAlerts && typeof record.prAlerts === "object") {
    for (const [key, value] of Object.entries(record.prAlerts as Record<string, unknown>)) {
      if (!key.trim()) continue;
      const coerced = coercePrAlertRecord(value, now);
      if (coerced) prAlerts[key] = coerced;
    }
  }
  const migrated: PersistedDiscordState = {
    version: STATE_VERSION,
    users,
    ...(Object.keys(guildChannels).length > 0 ? { guildChannels } : {}),
    ...(Object.keys(guildSubagents).length > 0 ? { guildSubagents } : {}),
    ...(guildAskChannel ? { guildAskChannel } : {}),
    ...(guildPrChannel ? { guildPrChannel } : {}),
    ...(Object.keys(prAlerts).length > 0 ? { prAlerts } : {}),
  };
  if (record.version !== STATE_VERSION) {
    log.info("migrated discord state", { from: record.version ?? 1, to: STATE_VERSION, users: Object.keys(users).length });
  }
  return migrated;
}

/** Drop stale users and cap the map, keeping the most recently active. */
export function pruneState(
  state: PersistedDiscordState,
  now: number = Date.now(),
  options: { staleMs?: number; maxUsers?: number; maxGuildChannels?: number; maxGuildSubagents?: number; maxPrAlerts?: number } = {},
): PersistedDiscordState {
  const staleMs = options.staleMs ?? STALE_USER_MS;
  const maxUsers = options.maxUsers ?? MAX_STATE_USERS;
  const maxGuildChannels = options.maxGuildChannels ?? MAX_GUILD_CHANNELS;
  const maxGuildSubagents = options.maxGuildSubagents ?? MAX_GUILD_SUBAGENTS;
  const maxPrAlerts = options.maxPrAlerts ?? MAX_PR_ALERTS;
  const entries = Object.entries(state.users)
    .filter(([, user]) => now - (user.updatedAt || 0) <= staleMs)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .slice(0, maxUsers);
  const pruned = Object.fromEntries(entries);
  const removed = Object.keys(state.users).length - entries.length;
  if (removed > 0) log.debug("pruned discord users", { removed, kept: entries.length });

  const guildEntries = Object.entries(state.guildChannels ?? {})
    .filter(([, ch]) => now - (ch.updatedAt || 0) <= staleMs)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .slice(0, maxGuildChannels);
  const subagentEntries = Object.entries(state.guildSubagents ?? {})
    .filter(([, sub]) => now - (sub.updatedAt || 0) <= staleMs)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .slice(0, maxGuildSubagents);
  const askChannel = state.guildAskChannel && now - (state.guildAskChannel.updatedAt || 0) <= staleMs
    ? state.guildAskChannel
    : undefined;
  const prChannel = state.guildPrChannel && now - (state.guildPrChannel.updatedAt || 0) <= staleMs
    ? state.guildPrChannel
    : undefined;
  const prAlertEntries = Object.entries(state.prAlerts ?? {})
    .filter(([, alert]) => alert.status === "ready" || now - (alert.updatedAt || 0) <= staleMs)
    .sort((a, b) =>
      Number(b[1].status === "ready") - Number(a[1].status === "ready") ||
      (b[1].updatedAt || 0) - (a[1].updatedAt || 0),
    )
    .slice(0, maxPrAlerts);
  return {
    version: STATE_VERSION,
    users: pruned,
    ...(guildEntries.length > 0 ? { guildChannels: Object.fromEntries(guildEntries) } : {}),
    ...(subagentEntries.length > 0 ? { guildSubagents: Object.fromEntries(subagentEntries) } : {}),
    ...(askChannel ? { guildAskChannel: askChannel } : {}),
    ...(prChannel ? { guildPrChannel: prChannel } : {}),
    ...(prAlertEntries.length > 0 ? { prAlerts: Object.fromEntries(prAlertEntries) } : {}),
  };
}

/** Read + migrate + prune. Missing/corrupt file is an empty state, never a throw. */
export function readState(filePath: string, now: number = Date.now()): PersistedDiscordState {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return pruneState(migrateState(raw, now), now);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") log.warn("discord state unreadable, starting empty", { error: String(error) });
    return emptyState();
  }
}

/** Write atomically (tmp + rename) with 0600 — this file holds user ids. */
export function writeState(filePath: string, state: PersistedDiscordState): void {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(pruneState(state)), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (error) {
    log.warn("discord state write failed", { error: String(error) });
    try { fs.unlinkSync(tmp); } catch {}
  }
}

/** Best-effort 0600 on a file that may already exist (e.g. discord.env). */
export function hardenFilePermissions(filePath: string): void {
  try {
    const mode = fs.statSync(filePath).mode & 0o777;
    if (mode !== 0o600) {
      fs.chmodSync(filePath, 0o600);
      log.info("tightened file permissions", { file: path.basename(filePath), from: mode.toString(8) });
    }
  } catch {
    // Missing file is fine; it will be created with the right mode.
  }
}
