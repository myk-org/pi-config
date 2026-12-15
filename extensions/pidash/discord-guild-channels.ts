/**
 * Dedicated Discord server channel-per-session planner & lifecycle manager.
 *
 * Groups active top-level sessions under collapsible per-project Discord categories
 * (mirroring PiDash's sidebar) unless an explicit `DISCORD_CATEGORY_ID` override is
 * configured, names channels cleanly from peer `cname` / worktree / git branch
 * (never prompt text or sandbox `#workspace`), encodes `pi-session:<id> | cwd:<cwd>`
 * topics for restart rediscovery, enforces private permission overwrites, respects
 * Discord's 50-channels-per-category and 2-renames-per-10m limits, cleans up empty
 * auto-created project categories, and applies a reconnect grace timer for `/reload`.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import { createLogger } from "../shared/logger.ts";
import type { DiscordChannelCleanup } from "./discord-config.ts";
import type {
  PersistedGuildChannel,
  PersistedGuildChannelStatus,
  PersistedGuildSubagent,
} from "../shared/chat/chat-state.ts";

const defaultLog = createLogger("pidash-discord-guild");

export const DISCORD_CHANNEL_NAME_LIMIT = 100;
export const DISCORD_TOPIC_LIMIT = 1024;
export const DISCORD_CATEGORY_CHANNEL_LIMIT = 50;
export const DISCORD_RENAME_WINDOW_MS = 10 * 60 * 1000;
export const DISCORD_RENAME_MAX_PER_WINDOW = 2;
export const DEFAULT_ACTIVE_CATEGORY_NAME = "Pi Sessions";
export const DEFAULT_ARCHIVE_CATEGORY_NAME = "Pi Archive";
export const DEFAULT_RECONNECT_GRACE_MS = 15_000;
export const DEFAULT_CHANNEL_FALLBACK = "pi-session";

export interface GuildChannelLogger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface PermissionOverwriteSpec {
  id: string;
  type: "role" | "member";
  allow?: string[];
  deny?: string[];
}

export interface GuildChannelRecord {
  id: string;
  name: string;
  type: "text" | "category" | "other";
  parentId: string | null;
  topic?: string | null;
  createdTimestamp?: number;
}

export interface GuildSessionDescriptor {
  sessionId: string;
  /** Retained for caller compatibility only — NEVER used as a Discord channel name. */
  name?: string | null;
  cwd?: string | null;
  projectRoot?: string | null;
  projectSlug?: string | null;
  comsProject?: string | null;
  comsName?: string | null;
  supervisedPeer?: boolean;
  containerName?: string | null;
  gitBranch?: string | null;
  subagentChild?: boolean;
}

export interface GuildSubagentDescriptor {
  sessionId: string;
  parentSessionId?: string | null;
  subagentAgent?: string | null;
  subagentName?: string | null;
}

export interface DiscordMappedSubagentView {
  sessionId: string;
  parentSessionId: string;
  parentChannelId: string;
  threadId: string | null;
  threadName: string;
  status: "active" | "archived" | "fallback";
}

export interface DiscordMappedSessionView {
  sessionId: string;
  channelId: string;
  channelName: string;
  projectName: string | null;
  categoryId: string | null;
  status: PersistedGuildChannelStatus;
}

export interface DiscordGuildStatusSnapshot {
  enabled: boolean;
  mode: "disabled" | "dm" | "guild";
  guildId: string | null;
  activeCategoryId: string | null;
  archiveCategoryId: string | null;
  cleanupMode: DiscordChannelCleanup;
  mappedSessions: DiscordMappedSessionView[];
  mappedSubagents: DiscordMappedSubagentView[];
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

const SANDBOX_WORKSPACE_RE = /(?:^|[/\\])sandboxes[/\\]([^/\\]+)[/\\]workspace(?:[/\\].*)?$/i;
const WORKTREE_SEGMENT_RE = /(?:^|[/\\])\.worktrees[/\\]([^/\\]+)/;

function normalizePosixPath(raw: string | null | undefined): string {
  return String(raw ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function stripWorktreeSuffix(posixPath: string): string {
  const idx = posixPath.indexOf("/.worktrees/");
  return idx > 0 ? posixPath.slice(0, idx) : posixPath;
}

function lastSlugSegment(slug: string | null | undefined): string {
  const trimmed = String(slug ?? "").trim();
  if (!trimmed) return "";
  const parts = trimmed.split("__").map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : "";
}

function sanitizeCategoryName(raw: string): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, DISCORD_CHANNEL_NAME_LIMIT);
  return cleaned || DEFAULT_ACTIVE_CATEGORY_NAME;
}

/**
 * Derive a clean peer `cname` from a Podman container name (`pi-peer-<project>-<cname>`)
 * when `comsName` is absent. Never returns `"workspace"`.
 */
function extractPeerNameFromContainer(
  containerName: string | null | undefined,
  projectSlug?: string | null,
): string {
  const raw = String(containerName ?? "").trim();
  if (!raw || !raw.startsWith("pi-peer-")) return "";
  // Strip trailing deterministic 8-hex container hash first so exact slug matches return clean peer names.
  const withoutHash = raw.slice("pi-peer-".length).replace(/-[0-9a-f]{8}$/i, "");
  const slug = String(projectSlug ?? "").trim();
  if (slug && withoutHash.startsWith(`${slug}-`)) {
    const rest = withoutHash.slice(slug.length + 1).trim();
    if (rest && rest.toLowerCase() !== "workspace") return rest;
  }
  const lastDouble = withoutHash.lastIndexOf("__");
  if (lastDouble >= 0) {
    const afterSlug = withoutHash.slice(lastDouble + 2);
    const dash = afterSlug.indexOf("-");
    if (dash > 0) {
      const candidate = afterSlug.slice(dash + 1).trim();
      if (candidate && candidate.toLowerCase() !== "workspace") return candidate;
    }
  }
  return "";
}

/**
 * Derive the PiDash-aligned project name for a session (used as the collapsible
 * Discord category name when `DISCORD_CATEGORY_ID` is unset):
 *   1. `projectRoot` basename (ignoring synthetic sandbox `/workspace` roots)
 *   2. `projectSlug` or `comsProject` last `__` segment
 *   3. `cwd` (stripping `/.worktrees/...` and ignoring Podman `/sandboxes/.../workspace`)
 *   4. Fallback `"Pi Sessions"`
 */
export function deriveProjectName(session: GuildSessionDescriptor): string {
  const normRoot = normalizePosixPath(session.projectRoot);
  if (normRoot && !SANDBOX_WORKSPACE_RE.test(normRoot)) {
    const base = path.posix.basename(stripWorktreeSuffix(normRoot));
    if (base && base !== "/" && base !== "." && base.toLowerCase() !== "workspace") {
      return sanitizeCategoryName(base);
    }
  }

  for (const slug of [session.projectSlug, session.comsProject]) {
    const segment = lastSlugSegment(slug);
    if (segment && segment.toLowerCase() !== "workspace") {
      return sanitizeCategoryName(segment);
    }
  }

  const normCwd = normalizePosixPath(session.cwd);
  if (normCwd && !SANDBOX_WORKSPACE_RE.test(normCwd)) {
    const base = path.posix.basename(stripWorktreeSuffix(normCwd));
    if (base && base !== "/" && base !== "." && base.toLowerCase() !== "workspace") {
      return sanitizeCategoryName(base);
    }
  }

  return DEFAULT_ACTIVE_CATEGORY_NAME;
}

/**
 * Derive a clean Discord session channel base name inside its project category.
 * NEVER uses `session.name` (first user prompt) and NEVER returns `"workspace"`.
 *
 * Priority:
 *   1. Supervised COMS peer / peer `cname` (`comsName` when supervised or distinct from `projectName`,
 *      or extracted from `containerName` / Podman sandbox name)
 *   2. Worktree directory name under `.worktrees/<wt>`
 *   3. `gitBranch` (e.g. `main`, `feat/foo`)
 *   4. Fallback `"main"` (or `"session"` if unavailable)
 */
export function deriveSessionChannelBaseName(
  session: GuildSessionDescriptor,
  projectName?: string | null,
): string {
  const project = (projectName ?? deriveProjectName(session)).trim();
  const comsName = String(session.comsName ?? "").trim();
  const isDistinctComsName =
    Boolean(comsName) &&
    comsName.toLowerCase() !== "workspace" &&
    (session.supervisedPeer === true || comsName.toLowerCase() !== project.toLowerCase());
  if (isDistinctComsName) {
    return sanitizeChannelSlug(comsName, "session");
  }

  if (session.supervisedPeer === true) {
    const fromContainer = extractPeerNameFromContainer(
      session.containerName,
      session.comsProject ?? session.projectSlug,
    );
    if (fromContainer) return sanitizeChannelSlug(fromContainer, "peer");
    const normCwd = normalizePosixPath(session.cwd);
    const sandboxMatch = normCwd.match(SANDBOX_WORKSPACE_RE);
    if (sandboxMatch) {
      const fromSandbox = extractPeerNameFromContainer(
        sandboxMatch[1],
        session.comsProject ?? session.projectSlug,
      );
      if (fromSandbox) return sanitizeChannelSlug(fromSandbox, "peer");
    }
  }

  const normCwd = normalizePosixPath(session.cwd);
  const worktreeMatch = normCwd.match(WORKTREE_SEGMENT_RE);
  if (worktreeMatch && worktreeMatch[1] && worktreeMatch[1].toLowerCase() !== "workspace") {
    return sanitizeChannelSlug(worktreeMatch[1], "worktree");
  }

  const branch = String(session.gitBranch ?? "").trim();
  if (branch && branch.toLowerCase() !== "workspace") {
    return sanitizeChannelSlug(branch, "main");
  }

  return "main";
}

/** Format a compact Discord Public Thread name for a nested read-only subagent (`<agent> · <name>`, max 100 chars). */
export function formatSubagentThreadName(subagent: Pick<GuildSubagentDescriptor, "subagentAgent" | "subagentName">): string {
  const agent = String(subagent.subagentAgent ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim() || "subagent";
  const display = String(subagent.subagentName ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const combined = display && display.toLowerCase() !== agent.toLowerCase()
    ? `${agent} · ${display}`
    : agent;
  return combined.slice(0, DISCORD_CHANNEL_NAME_LIMIT).trim() || "subagent";
}

/** Sanitize any session/repo name into a valid Discord text-channel slug (`[a-z0-9-]`, max 100). */
export function sanitizeChannelSlug(raw: string | null | undefined, fallback = DEFAULT_CHANNEL_FALLBACK): string {
  const cleanFallback = String(fallback || DEFAULT_CHANNEL_FALLBACK)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, DISCORD_CHANNEL_NAME_LIMIT)
    .replace(/-+$/g, "") || DEFAULT_CHANNEL_FALLBACK;

  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return cleanFallback;
  const bounded = cleaned.slice(0, DISCORD_CHANNEL_NAME_LIMIT).replace(/-+$/g, "");
  return bounded || cleanFallback;
}

/** Deterministic 6-char hex hash of a sessionId for collision disambiguation. */
export function shortSessionHash(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 6);
}

/**
 * Produce a valid Discord channel slug that does not collide with `takenNames`.
 * When `baseName` is unused, returns the clean base slug; otherwise appends a
 * short deterministic suffix derived from `sessionId`.
 */
export function disambiguateChannelName(
  baseName: string | null | undefined,
  sessionId: string,
  takenNames: Iterable<string>,
): string {
  const base = sanitizeChannelSlug(baseName);
  const taken = new Set<string>();
  for (const name of takenNames) {
    if (name) taken.add(name.toLowerCase());
  }
  if (!taken.has(base)) return base;

  const withSuffix = (suffix: string): string => {
    const maxPrefix = Math.max(1, DISCORD_CHANNEL_NAME_LIMIT - suffix.length - 1);
    const prefix = base.slice(0, maxPrefix).replace(/-+$/g, "") || "pi";
    return `${prefix}-${suffix}`;
  };

  const primary = withSuffix(shortSessionHash(sessionId));
  if (!taken.has(primary)) return primary;

  const longer = withSuffix(createHash("sha256").update(sessionId).digest("hex").slice(0, 10));
  if (!taken.has(longer)) return longer;

  for (let i = 2; i <= 999; i++) {
    const numbered = withSuffix(`${shortSessionHash(sessionId)}-${i}`);
    if (!taken.has(numbered)) return numbered;
  }
  return primary;
}

/** Encode a channel topic (`pi-session:<sessionId> | cwd:<cwd>`) within Discord's 1024-char limit. */
export function encodeSessionTopic(sessionId: string, cwd?: string | null): string {
  const cleanId = String(sessionId ?? "").replace(/[\r\n]+/g, " ").trim();
  const cleanCwd = String(cwd ?? "").replace(/[\r\n]+/g, " ").trim();
  const prefix = `pi-session:${cleanId}`;
  if (!cleanCwd) return prefix.slice(0, DISCORD_TOPIC_LIMIT);

  const full = `${prefix} | cwd:${cleanCwd}`;
  if (full.length <= DISCORD_TOPIC_LIMIT) return full;

  const cwdPrefix = `${prefix} | cwd:`;
  if (cwdPrefix.length + 2 <= DISCORD_TOPIC_LIMIT) {
    const avail = DISCORD_TOPIC_LIMIT - cwdPrefix.length;
    return `${cwdPrefix}${cleanCwd.slice(0, avail - 1)}…`;
  }
  return prefix.slice(0, DISCORD_TOPIC_LIMIT);
}

/** Parse a `pi-session:<sessionId> | cwd:<cwd>` topic back into its parts. */
export function parseSessionTopic(topic: unknown): { sessionId: string; cwd: string | null } | null {
  if (typeof topic !== "string" || !topic.trim()) return null;
  const firstLine = topic.split(/\r?\n/, 1)[0] ?? "";
  const match = firstLine.match(/(?:^|\s)pi-session:(.+?)(?:\s+\|\s+cwd:(.*))?$/);
  if (!match) return null;
  const sessionId = match[1].trim();
  if (!sessionId) return null;
  const cwd = typeof match[2] === "string" && match[2].trim() ? match[2].trim() : null;
  return { sessionId, cwd };
}

/**
 * Build private channel permission overwrites when an allowlist is active:
 * deny `@everyone` `ViewChannel`, and allow the bot + every allowed user ID
 * `ViewChannel`, `SendMessages`, and `ReadMessageHistory`.
 */
export function buildPrivateChannelOverwrites(opts: {
  guildId: string;
  botUserId: string | null;
  allowedUsers: ReadonlySet<string>;
  allowAll: boolean;
}): PermissionOverwriteSpec[] {
  if (opts.allowAll || opts.allowedUsers.size === 0) return [];
  const overwrites: PermissionOverwriteSpec[] = [
    { id: opts.guildId, type: "role", deny: ["ViewChannel"] },
  ];
  const allowedPerms = ["ViewChannel", "SendMessages", "ReadMessageHistory"];
  const seenMembers = new Set<string>();
  if (opts.botUserId && opts.botUserId.trim()) {
    const botId = opts.botUserId.trim();
    seenMembers.add(botId);
    overwrites.push({ id: botId, type: "member", allow: [...allowedPerms] });
  }
  for (const rawUserId of [...opts.allowedUsers].sort()) {
    const userId = rawUserId.trim();
    if (!userId || seenMembers.has(userId)) continue;
    seenMembers.add(userId);
    overwrites.push({ id: userId, type: "member", allow: [...allowedPerms] });
  }
  return overwrites;
}

/** Detect Discord REST/permission errors caused by missing `ManageRoles` when applying overwrites. */
export function isPermissionOverwriteError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return /missing permissions|manage.?roles|permission.?overwrites|50013/i.test(String(error ?? ""));
  }
  const rec = error as Record<string, unknown>;
  if (rec.code === 50013 || rec.status === 403) return true;
  return /missing permissions|manage.?roles|permission.?overwrites|50013/i.test(String(rec.message ?? error));
}

function isUnknownChannelError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return /unknown channel|10003/i.test(String(error ?? ""));
  }
  const rec = error as Record<string, unknown>;
  if (rec.code === 10003 || rec.status === 404) return true;
  return /unknown channel|10003/i.test(String(rec.message ?? error));
}

function compareOldestFirst(a: GuildChannelRecord, b: GuildChannelRecord): number {
  const ta = typeof a.createdTimestamp === "number" && Number.isFinite(a.createdTimestamp) ? a.createdTimestamp : 0;
  const tb = typeof b.createdTimestamp === "number" && Number.isFinite(b.createdTimestamp) ? b.createdTimestamp : 0;
  if (ta !== tb) return ta - tb;
  if (/^\d+$/.test(a.id) && /^\d+$/.test(b.id)) {
    const diff = BigInt(a.id) - BigInt(b.id);
    if (diff !== 0n) return diff < 0n ? -1 : 1;
  }
  return a.id.localeCompare(b.id);
}

/**
 * Plan oldest-first pruning of Pi-managed archived channels before adding `neededSlots`
 * channel(s) to a category capped at `maxPerCategory` (Discord's hard limit is 50).
 * Never prunes channels that do not carry a `pi-session:` topic or belong to a live session.
 */
export function planArchivePrune(
  channelsInArchive: ReadonlyArray<GuildChannelRecord>,
  maxPerCategory = DISCORD_CATEGORY_CHANNEL_LIMIT,
  neededSlots = 1,
  isSessionLive?: (sessionId: string) => boolean,
): { toDelete: GuildChannelRecord[]; remainingCount: number; blocked: boolean } {
  const excess = channelsInArchive.length + neededSlots - maxPerCategory;
  if (excess <= 0) {
    return { toDelete: [], remainingCount: channelsInArchive.length, blocked: false };
  }
  const prunable = channelsInArchive
    .filter((ch) => {
      if (ch.type !== "text") return false;
      const parsed = parseSessionTopic(ch.topic);
      if (!parsed) return false;
      if (isSessionLive && isSessionLive(parsed.sessionId)) return false;
      return true;
    })
    .sort(compareOldestFirst);
  const toDelete = prunable.slice(0, excess);
  const remainingCount = channelsInArchive.length - toDelete.length;
  return {
    toDelete,
    remainingCount,
    blocked: remainingCount + neededSlots > maxPerCategory,
  };
}

// ── Stateful lifecycle manager behind a narrow transport port ────────────────

export interface GuildChannelPort {
  guildId: string;
  /** Explicit single active category override (`DISCORD_CATEGORY_ID`); null enables per-project categories. */
  activeCategoryId?: string | null;
  archiveCategoryId?: string | null;
  cleanupMode: DiscordChannelCleanup;
  allowedUsers: ReadonlySet<string>;
  allowAll: boolean;
  getBotUserId: () => string | null;
  listGuildChannels: () => Promise<GuildChannelRecord[]>;
  createCategory: (name: string, reason: string) => Promise<GuildChannelRecord>;
  createTextChannel: (opts: {
    name: string;
    parentId: string | null;
    topic: string;
    permissionOverwrites?: PermissionOverwriteSpec[];
    reason: string;
  }) => Promise<GuildChannelRecord>;
  moveChannelToCategory: (channelId: string, parentId: string | null, reason: string) => Promise<void>;
  /** Rename a channel (guarded by Discord's 2-renames-per-10-min rate limit). */
  renameChannel?: (channelId: string, name: string, reason: string) => Promise<void>;
  /** Re-apply private permission overwrites on a reused session channel. */
  applyChannelOverwrites?: (channelId: string, overwrites: PermissionOverwriteSpec[], reason: string) => Promise<void>;
  setChannelTopic?: (channelId: string, topic: string) => Promise<void>;
  deleteChannel: (channelId: string, reason: string) => Promise<void>;
  /** Create a Discord Public Thread under a parent session channel (for read-only live subagents). */
  createPublicThread?: (
    parentChannelId: string,
    opts: { starterMessage: string; threadName: string; reason: string },
  ) => Promise<{ threadId: string }>;
  /** Send a compact text line to a thread or parent channel (for read-only subagent progress/fallback). */
  sendChannelMessage?: (channelId: string, text: string) => Promise<void>;
  /** Archive a completed subagent thread so it folds neatly out of the sidebar. */
  archiveThread?: (threadId: string, reason: string) => Promise<void>;
  /** Unarchive a previously archived subagent thread when a child reconnects. */
  unarchiveThread?: (threadId: string, reason: string) => Promise<void>;
  isSessionLive: (sessionId: string) => boolean;
  initialMappings?: Record<string, PersistedGuildChannel>;
  onMappingsChanged?: (mappings: Record<string, PersistedGuildChannel>) => void;
  initialSubagents?: Record<string, PersistedGuildSubagent>;
  onSubagentsChanged?: (subagents: Record<string, PersistedGuildSubagent>) => void;
  onChannelBound?: (sessionId: string, channelId: string | null) => void;
  reconnectGraceMs?: number;
  maxChannelsPerCategory?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  log?: GuildChannelLogger;
}

export interface CleanupArchivedResult {
  deleted: number;
  failed: number;
  channelNames: string[];
}

export interface GuildChannelManager {
  readonly guildId: string;
  ensureSessionChannel(session: GuildSessionDescriptor): Promise<PersistedGuildChannel | null>;
  ensureSubagentThread(subagent: GuildSubagentDescriptor): Promise<DiscordMappedSubagentView | null>;
  forwardSubagentProgress(sessionId: string, line: string): Promise<void>;
  onSubagentRemoved(sessionId: string, summary?: string | null): Promise<void>;
  isSubagentThread(channelId: string): boolean;
  reconcileActiveSessions(
    sessions: ReadonlyArray<GuildSessionDescriptor>,
    subagents?: ReadonlyArray<GuildSubagentDescriptor>,
  ): Promise<void>;
  onSessionDisconnected(sessionId: string): void;
  cleanupArchived(): Promise<CleanupArchivedResult>;
  sessionIdForChannel(channelId: string): string | null;
  channelIdForSession(sessionId: string): string | null;
  hasActiveChannel(sessionId: string): boolean;
  getMappings(): Record<string, PersistedGuildChannel>;
  getStatusSnapshot(): DiscordGuildStatusSnapshot;
  dispose(): void;
}

export function createGuildChannelManager(port: GuildChannelPort): GuildChannelManager {
  const log = port.log ?? defaultLog;
  const now = () => (port.now ? port.now() : Date.now());
  const graceMs = port.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
  const maxPerCategory = port.maxChannelsPerCategory ?? DISCORD_CATEGORY_CHANNEL_LIMIT;
  const scheduleTimer = port.setTimer ?? ((fn, ms) => {
    const handle = setTimeout(fn, ms);
    if (typeof (handle as any)?.unref === "function") (handle as any).unref();
    return handle;
  });
  const cancelTimer = port.clearTimer ?? ((handle) => clearTimeout(handle));

  const explicitCategoryId: string | null = port.activeCategoryId ?? null;
  let resolvedActiveCategoryId: string | null = explicitCategoryId;
  let resolvedArchiveCategoryId: string | null = port.archiveCategoryId ?? null;
  let disposed = false;

  const mappings = new Map<string, PersistedGuildChannel>();
  const channelToSession = new Map<string, string>();
  const subagentsMap = new Map<string, DiscordMappedSubagentView>();
  const subagentThreadIds = new Map<string, string>();
  const subagentInFlight = new Map<string, Promise<DiscordMappedSubagentView | null>>();
  const subagentRemoving = new Map<string, Promise<void>>();
  const subagentGen = new Map<string, number>();
  const pendingSubagents = new Map<string, GuildSubagentDescriptor>();
  let threadPermissionDenied = false;
  const autoCreatedCategoryIds = new Set<string>();
  const migratedFromCategoryIds = new Set<string>();
  const renameHistory = new Map<string, number[]>();
  const inFlight = new Map<string, Promise<PersistedGuildChannel | null>>();
  const latestDescriptors = new Map<string, GuildSessionDescriptor>();
  const pendingRefresh = new Set<string>();
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionGen = new Map<string, number>();
  const disconnectedWhileInFlight = new Set<string>();
  let guildOpQueue: Promise<unknown> = Promise.resolve();

  for (const [sessionId, entry] of Object.entries(port.initialMappings ?? {})) {
    if (entry.guildId !== port.guildId) continue;
    mappings.set(sessionId, { ...entry });
    channelToSession.set(entry.channelId, sessionId);
    if (entry.categoryAutoCreated && entry.categoryId) {
      autoCreatedCategoryIds.add(entry.categoryId);
    }
  }

  for (const [sessionId, entry] of Object.entries(port.initialSubagents ?? {})) {
    if (entry.guildId !== port.guildId) continue;
    subagentsMap.set(sessionId, {
      sessionId,
      parentSessionId: entry.parentSessionId,
      parentChannelId: entry.parentChannelId,
      threadId: entry.threadId,
      threadName: entry.threadName,
      status: entry.status,
    });
    if (entry.threadId) subagentThreadIds.set(entry.threadId, sessionId);
  }

  function persistSubagents(): void {
    if (!port.onSubagentsChanged) return;
    const out: Record<string, PersistedGuildSubagent> = {};
    for (const [sid, entry] of subagentsMap) {
      out[sid] = {
        parentSessionId: entry.parentSessionId,
        parentChannelId: entry.parentChannelId,
        guildId: port.guildId,
        threadId: entry.threadId,
        threadName: entry.threadName,
        status: entry.status,
        updatedAt: now(),
      };
    }
    port.onSubagentsChanged(out);
  }

  function enqueueGuildOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = guildOpQueue.then(fn, fn);
    guildOpQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  function bumpSessionGen(sessionId: string): number {
    const next = (sessionGen.get(sessionId) ?? 0) + 1;
    sessionGen.set(sessionId, next);
    return next;
  }

  function snapshotMappings(): Record<string, PersistedGuildChannel> {
    const out: Record<string, PersistedGuildChannel> = {};
    for (const [sessionId, entry] of mappings) {
      out[sessionId] = { ...entry };
    }
    return out;
  }

  function setMapping(sessionId: string, entry: PersistedGuildChannel): void {
    const previous = mappings.get(sessionId);
    if (previous && previous.channelId !== entry.channelId) {
      if (channelToSession.get(previous.channelId) === sessionId) {
        channelToSession.delete(previous.channelId);
      }
    }
    mappings.set(sessionId, entry);
    channelToSession.set(entry.channelId, sessionId);
    port.onChannelBound?.(sessionId, entry.status === "active" ? entry.channelId : null);
    port.onMappingsChanged?.(snapshotMappings());
  }

  function removeMapping(sessionId: string): void {
    const previous = mappings.get(sessionId);
    if (!previous) return;
    mappings.delete(sessionId);
    if (channelToSession.get(previous.channelId) === sessionId) {
      channelToSession.delete(previous.channelId);
    }
    port.onChannelBound?.(sessionId, null);
    port.onMappingsChanged?.(snapshotMappings());
  }

  function clearGraceTimer(sessionId: string): void {
    const handle = graceTimers.get(sessionId);
    if (handle !== undefined) {
      cancelTimer(handle);
      graceTimers.delete(sessionId);
    }
  }

  function canRenameChannel(channelId: string): boolean {
    const currentNow = now();
    const recent = (renameHistory.get(channelId) ?? []).filter((ts) => currentNow - ts < DISCORD_RENAME_WINDOW_MS);
    if (recent.length > 0) renameHistory.set(channelId, recent);
    else renameHistory.delete(channelId);
    return recent.length < DISCORD_RENAME_MAX_PER_WINDOW;
  }

  function recordRename(channelId: string): void {
    const currentNow = now();
    const recent = (renameHistory.get(channelId) ?? []).filter((ts) => currentNow - ts < DISCORD_RENAME_WINDOW_MS);
    recent.push(currentNow);
    renameHistory.set(channelId, recent);
  }

  async function ensureArchiveCategory(channels: GuildChannelRecord[]): Promise<string | null> {
    for (const candidateId of [port.archiveCategoryId ?? null, resolvedArchiveCategoryId]) {
      if (!candidateId) continue;
      const found = channels.find((ch) => ch.id === candidateId && ch.type === "category");
      if (found) {
        resolvedArchiveCategoryId = found.id;
        return found.id;
      }
    }
    if (port.archiveCategoryId) {
      log.warn("configured discord archive category not found; reusing or creating default category", {
        configuredId: port.archiveCategoryId,
        defaultName: DEFAULT_ARCHIVE_CATEGORY_NAME,
      });
    }
    const byName = channels.find(
      (ch) => ch.type === "category" && ch.name.toLowerCase() === DEFAULT_ARCHIVE_CATEGORY_NAME.toLowerCase(),
    );
    if (byName) {
      resolvedArchiveCategoryId = byName.id;
      return byName.id;
    }
    try {
      const created = await port.createCategory(DEFAULT_ARCHIVE_CATEGORY_NAME, "pi-config archive sessions category");
      channels.push(created);
      resolvedArchiveCategoryId = created.id;
      log.info("created discord archive category", { id: created.id, name: created.name });
      return created.id;
    } catch (error) {
      log.warn("failed to create discord archive category", { error: String(error) });
      return null;
    }
  }

  /**
   * Resolve the target active category for a session:
   * - When `DISCORD_CATEGORY_ID` is explicitly set, always reuse that single override category
   *   (falling back to `Pi Sessions` only if the configured ID does not exist).
   * - Otherwise create/reuse one collapsible Discord category per project (`projectName`).
   */
  async function ensureTargetCategory(
    projectName: string,
    channels: GuildChannelRecord[],
  ): Promise<{ categoryId: string | null; autoCreated: boolean }> {
    if (explicitCategoryId) {
      const found = channels.find((ch) => ch.id === explicitCategoryId && ch.type === "category");
      if (found) {
        resolvedActiveCategoryId = found.id;
        return { categoryId: found.id, autoCreated: false };
      }
      log.warn("configured DISCORD_CATEGORY_ID not found; falling back to per-project category", {
        configuredId: explicitCategoryId,
        projectName,
      });
    }

    const archiveId = resolvedArchiveCategoryId;
    const categoryName = sanitizeCategoryName(projectName);
    const existing = channels.find(
      (ch) =>
        ch.type === "category" &&
        ch.id !== archiveId &&
        ch.name.toLowerCase() === categoryName.toLowerCase() &&
        ch.name.toLowerCase() !== DEFAULT_ARCHIVE_CATEGORY_NAME.toLowerCase(),
    );
    if (existing) {
      return { categoryId: existing.id, autoCreated: autoCreatedCategoryIds.has(existing.id) };
    }

    try {
      const created = await port.createCategory(categoryName, `pi-config project category: ${categoryName}`);
      channels.push(created);
      autoCreatedCategoryIds.add(created.id);
      log.info("created discord project category", { id: created.id, name: created.name });
      return { categoryId: created.id, autoCreated: true };
    } catch (error) {
      log.warn("failed to create discord project category", { projectName: categoryName, error: String(error) });
      return { categoryId: null, autoCreated: false };
    }
  }

  /** Delete an auto-created project category (or legacy empty `Pi Sessions`) once it has zero channels left. */
  async function cleanupEmptyProjectCategory(
    categoryId: string | null | undefined,
    channels: GuildChannelRecord[],
    allowLegacyFlatCategory = false,
  ): Promise<void> {
    if (!categoryId) return;
    if (explicitCategoryId && categoryId === explicitCategoryId) return;
    if (resolvedArchiveCategoryId && categoryId === resolvedArchiveCategoryId) return;
    if (port.archiveCategoryId && categoryId === port.archiveCategoryId) return;

    const category = channels.find((ch) => ch.id === categoryId && ch.type === "category");
    if (!category) {
      autoCreatedCategoryIds.delete(categoryId);
      return;
    }
    if (category.name.toLowerCase() === DEFAULT_ARCHIVE_CATEGORY_NAME.toLowerCase()) return;

    const isMigratedLegacyFlat =
      allowLegacyFlatCategory &&
      !explicitCategoryId &&
      migratedFromCategoryIds.has(categoryId) &&
      category.name.toLowerCase() === DEFAULT_ACTIVE_CATEGORY_NAME.toLowerCase();
    if (!autoCreatedCategoryIds.has(categoryId) && !isMigratedLegacyFlat) return;

    const remaining = channels.filter((ch) => ch.parentId === categoryId);
    if (remaining.length > 0) return;

    try {
      await port.deleteChannel(categoryId, `pi empty project category cleanup: ${category.name}`);
      autoCreatedCategoryIds.delete(categoryId);
      const idx = channels.findIndex((ch) => ch.id === categoryId);
      if (idx >= 0) channels.splice(idx, 1);
      log.info("deleted empty auto-created discord project category", {
        categoryId,
        categoryName: category.name,
      });
    } catch (error) {
      log.warn("failed to delete empty project category", {
        categoryId,
        categoryName: category.name,
        error: String(error),
      });
    }
  }

  function computeDesiredBaseName(session: GuildSessionDescriptor, projectName: string): string {
    const base = deriveSessionChannelBaseName(session, projectName);
    // In flat single-category override mode, prefix generic branch names with the project name so channels stay distinct.
    if (explicitCategoryId && (base === "main" || base === "master" || base === "session")) {
      const projSlug = sanitizeChannelSlug(projectName, "");
      if (projSlug && projSlug !== "pi-sessions") {
        return sanitizeChannelSlug(`${projSlug}-${base}`, base);
      }
    }
    return base;
  }

  async function ensureSessionChannel(session: GuildSessionDescriptor): Promise<PersistedGuildChannel | null> {
    if (disposed) return null;
    if (session.subagentChild === true) {
      log.debug("skipping guild channel for subagent child", { sessionId: session.sessionId });
      return null;
    }
    const sessionId = String(session.sessionId ?? "").trim();
    if (!sessionId) return null;

    latestDescriptors.set(sessionId, session);

    const running = inFlight.get(sessionId);
    if (running) {
      // Never erase a mid-flight disconnect when a stale snapshot calls ensureSessionChannel for a dead session.
      if (port.isSessionLive(sessionId)) {
        clearGraceTimer(sessionId);
        disconnectedWhileInFlight.delete(sessionId);
        bumpSessionGen(sessionId);
        pendingRefresh.add(sessionId);
      } else if (!disconnectedWhileInFlight.has(sessionId)) {
        pendingRefresh.add(sessionId);
      }
      return running;
    }

    clearGraceTimer(sessionId);
    disconnectedWhileInFlight.delete(sessionId);
    bumpSessionGen(sessionId);

    const work = enqueueGuildOp(async (): Promise<PersistedGuildChannel | null> => {
      if (disposed) return null;
      let channels: GuildChannelRecord[];
      try {
        channels = await port.listGuildChannels();
      } catch (error) {
        log.error("failed to list guild channels", { guildId: port.guildId, sessionId, error: String(error) });
        return null;
      }

      const projectName = deriveProjectName(session);
      const { categoryId: projectCategoryId, autoCreated: categoryAutoCreated } =
        await ensureTargetCategory(projectName, channels);
      const expectedTopic = encodeSessionTopic(sessionId, session.cwd ?? null);
      const overwrites = buildPrivateChannelOverwrites({
        guildId: port.guildId,
        botUserId: port.getBotUserId(),
        allowedUsers: port.allowedUsers,
        allowAll: port.allowAll,
      });

      // Priority 1: match by channel topic (`pi-session:<sessionId>`).
      let existing = channels.find(
        (ch) => ch.type === "text" && parseSessionTopic(ch.topic)?.sessionId === sessionId,
      );
      // Priority 2: fall back to persisted channel id if it still exists and isn't owned by another session.
      if (!existing) {
        const stored = mappings.get(sessionId);
        if (stored && stored.guildId === port.guildId) {
          const candidate = channels.find((ch) => ch.id === stored.channelId && ch.type === "text");
          const parsedTopic = candidate ? parseSessionTopic(candidate.topic) : null;
          if (candidate && (!parsedTopic || parsedTopic.sessionId === sessionId)) {
            existing = candidate;
          }
        }
      }

      const desiredBaseName = computeDesiredBaseName(session, projectName);

      if (existing) {
        // Re-apply private overwrites before binding so a previously public or drifted channel cannot expose the session.
        if (overwrites.length > 0 && port.applyChannelOverwrites) {
          try {
            await port.applyChannelOverwrites(existing.id, overwrites, `enforce pi session privacy ${sessionId}`);
          } catch (error) {
            if (isPermissionOverwriteError(error)) {
              log.warn("reused channel overwrite enforcement failed (missing ManageRoles?); channel inherits server visibility", {
                sessionId,
                channelId: existing.id,
                error: String(error),
              });
            } else {
              log.warn("failed to re-apply channel overwrites on reused channel", {
                sessionId,
                channelId: existing.id,
                error: String(error),
              });
            }
          }
        }

        const previousParentId = existing.parentId;
        // Re-home to its project category if it was archived or in an old flat category (respecting the 50-channel cap).
        if (projectCategoryId && existing.parentId !== projectCategoryId) {
          const categoryCount = channels.filter((ch) => ch.parentId === projectCategoryId).length;
          if (categoryCount >= maxPerCategory) {
            log.warn("project category at channel limit; leaving reconnected channel in current parent", {
              sessionId,
              channelId: existing.id,
              categoryId: projectCategoryId,
              count: categoryCount,
              limit: maxPerCategory,
            });
          } else {
            try {
              await port.moveChannelToCategory(existing.id, projectCategoryId, `pi session re-homed to ${projectName}`);
              existing.parentId = projectCategoryId;
              if (previousParentId) migratedFromCategoryIds.add(previousParentId);
              log.info("moved session channel to project category", {
                sessionId,
                channelId: existing.id,
                projectName,
                categoryId: projectCategoryId,
              });
              if (previousParentId && previousParentId !== projectCategoryId) {
                await cleanupEmptyProjectCategory(previousParentId, channels, true);
              }
            } catch (error) {
              log.warn("failed to move session channel to project category", {
                sessionId,
                channelId: existing.id,
                error: String(error),
              });
            }
          }
        }

        // Rename stale/bad channel names cleanly within Discord's 2-renames-per-10m rate limit.
        const takenInCategory = channels
          .filter((ch) => ch.type === "text" && ch.id !== existing!.id && ch.parentId === existing!.parentId)
          .map((ch) => ch.name);
        const desiredName = disambiguateChannelName(desiredBaseName, sessionId, takenInCategory);
        if (existing.name !== desiredName && port.renameChannel) {
          if (canRenameChannel(existing.id)) {
            try {
              await port.renameChannel(existing.id, desiredName, `pi session clean name for ${projectName}`);
              recordRename(existing.id);
              existing.name = desiredName;
              log.info("renamed session channel to clean slug", {
                sessionId,
                channelId: existing.id,
                channelName: desiredName,
                projectName,
              });
            } catch (error) {
              log.warn("failed to rename session channel", {
                sessionId,
                channelId: existing.id,
                desiredName,
                error: String(error),
              });
            }
          } else {
            log.debug("skipped channel rename to respect Discord 2-per-10m rate limit", {
              sessionId,
              channelId: existing.id,
              currentName: existing.name,
              desiredName,
            });
          }
        }

        if (existing.topic !== expectedTopic && port.setChannelTopic) {
          await port.setChannelTopic(existing.id, expectedTopic).catch((error: unknown) => {
            log.warn("failed to refresh channel topic", { sessionId, channelId: existing!.id, error: String(error) });
          });
        }

        const effectiveCategoryId = existing.parentId ?? null;
        const updated: PersistedGuildChannel = {
          channelId: existing.id,
          channelName: existing.name,
          guildId: port.guildId,
          cwd: session.cwd ?? null,
          projectName,
          categoryId: effectiveCategoryId,
          ...(effectiveCategoryId && autoCreatedCategoryIds.has(effectiveCategoryId) ? { categoryAutoCreated: true } : {}),
          status: "active",
          updatedAt: now(),
        };
        setMapping(sessionId, updated);
        log.debug("reused existing guild channel for session", {
          sessionId,
          channelId: existing.id,
          channelName: existing.name,
          projectName,
        });
        return updated;
      }

      // Check project category 50-channel cap before creating.
      let targetParentId = projectCategoryId;
      if (targetParentId) {
        const categoryCount = channels.filter((ch) => ch.parentId === targetParentId).length;
        if (categoryCount >= maxPerCategory) {
          log.warn("project category reached channel limit; creating uncategorized channel", {
            sessionId,
            projectName,
            categoryId: targetParentId,
            count: categoryCount,
            limit: maxPerCategory,
          });
          targetParentId = null;
        }
      }

      // Disambiguate collisions within the same target category.
      const takenNames = channels
        .filter((ch) => ch.type === "text" && ch.parentId === targetParentId)
        .map((ch) => ch.name);
      const channelName = disambiguateChannelName(desiredBaseName, sessionId, takenNames);

      let created: GuildChannelRecord;
      try {
        created = await port.createTextChannel({
          name: channelName,
          parentId: targetParentId,
          topic: expectedTopic,
          permissionOverwrites: overwrites.length > 0 ? overwrites : undefined,
          reason: `pi session ${sessionId}`,
        });
      } catch (error) {
        if (overwrites.length > 0 && isPermissionOverwriteError(error)) {
          log.warn("guild channel creation with private overwrites failed; retrying without overwrites (inherits server visibility)", {
            sessionId,
            channelName,
            error: String(error),
          });
          try {
            created = await port.createTextChannel({
              name: channelName,
              parentId: targetParentId,
              topic: expectedTopic,
              reason: `pi session ${sessionId}`,
            });
          } catch (retryError) {
            log.error("guild channel creation failed after overwrite fallback", {
              sessionId,
              channelName,
              error: String(retryError),
            });
            return null;
          }
        } else {
          log.error("guild channel creation failed", {
            sessionId,
            channelName,
            error: String(error),
          });
          return null;
        }
      }

      const record: PersistedGuildChannel = {
        channelId: created.id,
        channelName: created.name,
        guildId: port.guildId,
        cwd: session.cwd ?? null,
        projectName,
        categoryId: targetParentId,
        ...(targetParentId && categoryAutoCreated ? { categoryAutoCreated: true } : {}),
        status: "active",
        updatedAt: now(),
      };
      setMapping(sessionId, record);
      log.info("created guild channel for session", {
        sessionId,
        channelId: created.id,
        channelName: created.name,
        projectName,
        parentId: targetParentId,
        privateOverwrites: overwrites.length > 0,
      });
      return record;
    }).finally(() => {
      inFlight.delete(sessionId);
      if (disconnectedWhileInFlight.delete(sessionId) && !disposed && mappings.has(sessionId)) {
        pendingRefresh.delete(sessionId);
        onSessionDisconnected(sessionId);
        return;
      }
      if (!disposed && hasActiveChannel(sessionId)) {
        // Flush any subagent children that connected before this parent's channel existed.
        for (const [subId, pendingSub] of [...pendingSubagents.entries()]) {
          if (pendingSub.parentSessionId === sessionId) {
            pendingSubagents.delete(subId);
            void ensureSubagentThread(pendingSub);
          }
        }
      }
      if (pendingRefresh.delete(sessionId) && !disposed) {
        const latest = latestDescriptors.get(sessionId);
        if (latest) void ensureSessionChannel(latest);
      }
    });

    inFlight.set(sessionId, work);
    return work;
  }

  async function applyCleanup(sessionId: string, startGen: number): Promise<void> {
    await enqueueGuildOp(async () => {
      const isStale = () => disposed || port.isSessionLive(sessionId) || (sessionGen.get(sessionId) ?? 0) !== startGen;
      if (isStale()) {
        log.debug("skipping channel cleanup; session reconnected or superseded", { sessionId });
        return;
      }
      const current = mappings.get(sessionId);
      if (!current) return;

      if (port.cleanupMode === "keep") {
        setMapping(sessionId, { ...current, status: "kept", updatedAt: now() });
        log.info("kept session channel after disconnect", { sessionId, channelId: current.channelId });
        return;
      }

      if (port.cleanupMode === "delete") {
        const previousCategoryId = current.categoryId ?? null;
        try {
          await port.deleteChannel(current.channelId, `pi session ended ${sessionId}`);
          log.info("deleted session channel after disconnect", {
            sessionId,
            channelId: current.channelId,
            channelName: current.channelName,
          });
          if (!isStale()) {
            removeMapping(sessionId);
            if (previousCategoryId) {
              const refreshed = await port.listGuildChannels().catch(() => null);
              if (refreshed) await cleanupEmptyProjectCategory(previousCategoryId, refreshed);
            }
          }
        } catch (error) {
          if (isUnknownChannelError(error)) {
            if (!isStale()) removeMapping(sessionId);
            return;
          }
          log.warn("failed to delete session channel; keeping mapping for retry", {
            sessionId,
            channelId: current.channelId,
            error: String(error),
          });
          if (!isStale()) setMapping(sessionId, { ...current, status: "kept", updatedAt: now() });
        }
        return;
      }

      // cleanupMode === "archive"
      let channels: GuildChannelRecord[];
      try {
        channels = await port.listGuildChannels();
      } catch (error) {
        log.warn("failed to list guild channels during archive", { sessionId, error: String(error) });
        return;
      }
      if (isStale()) return;

      const targetChannel = channels.find((ch) => ch.id === current.channelId && ch.type === "text");
      if (!targetChannel) {
        removeMapping(sessionId);
        return;
      }

      const previousParentId = targetChannel.parentId;
      const archiveCategoryId = await ensureArchiveCategory(channels);
      if (isStale()) return;
      if (!archiveCategoryId) {
        log.warn("archive category unavailable; marking session channel kept", {
          sessionId,
          channelId: current.channelId,
        });
        setMapping(sessionId, { ...current, status: "kept", updatedAt: now() });
        return;
      }

      if (targetChannel.parentId !== archiveCategoryId) {
        const channelsInArchive = channels.filter((ch) => ch.parentId === archiveCategoryId);
        const prunePlan = planArchivePrune(channelsInArchive, maxPerCategory, 1, port.isSessionLive);
        let prunedCount = 0;
        for (const oldChannel of prunePlan.toDelete) {
          if (isStale()) return;
          const oldSessionId = parseSessionTopic(oldChannel.topic)?.sessionId ?? channelToSession.get(oldChannel.id);
          if (oldSessionId && port.isSessionLive(oldSessionId)) continue;
          try {
            await port.deleteChannel(oldChannel.id, "pi archive category reached 50-channel cap");
            prunedCount += 1;
            const idx = channels.findIndex((ch) => ch.id === oldChannel.id);
            if (idx >= 0) channels.splice(idx, 1);
            if (oldSessionId) removeMapping(oldSessionId);
            log.info("pruned oldest archived pi channel to stay under category cap", {
              prunedChannelId: oldChannel.id,
              prunedChannelName: oldChannel.name,
              archiveCategoryId,
            });
          } catch (error) {
            log.warn("failed to prune archived channel", {
              prunedChannelId: oldChannel.id,
              error: String(error),
            });
          }
        }
        if (isStale()) return;
        if (channelsInArchive.length - prunedCount + 1 > maxPerCategory) {
          log.warn("archive category remains at channel limit after pruning; leaving channel kept in place", {
            sessionId,
            channelId: current.channelId,
            archiveCategoryId,
            limit: maxPerCategory,
          });
          setMapping(sessionId, { ...current, status: "kept", updatedAt: now() });
          return;
        }
        try {
          await port.moveChannelToCategory(current.channelId, archiveCategoryId, `pi session archived ${sessionId}`);
          targetChannel.parentId = archiveCategoryId;
          log.info("archived session channel", {
            sessionId,
            channelId: current.channelId,
            channelName: current.channelName,
            archiveCategoryId,
          });
          if (previousParentId && previousParentId !== archiveCategoryId) {
            await cleanupEmptyProjectCategory(previousParentId, channels, true);
          }
        } catch (error) {
          log.warn("failed to move session channel to archive category", {
            sessionId,
            channelId: current.channelId,
            archiveCategoryId,
            error: String(error),
          });
          return;
        }
      }

      if (!isStale()) {
        setMapping(sessionId, {
          ...current,
          categoryId: archiveCategoryId,
          status: "archived",
          updatedAt: now(),
        });
      }
    });
  }

  function onSessionDisconnected(sessionId: string): void {
    if (disposed) return;
    if (inFlight.has(sessionId)) {
      disconnectedWhileInFlight.add(sessionId);
      return;
    }
    const current = mappings.get(sessionId);
    if (!current) return;
    if (current.status === "archived") return;

    if (port.cleanupMode === "keep") {
      clearGraceTimer(sessionId);
      setMapping(sessionId, { ...current, status: "kept", updatedAt: now() });
      return;
    }

    if (graceTimers.has(sessionId)) return;

    const startGen = sessionGen.get(sessionId) ?? 0;
    if (graceMs <= 0) {
      void applyCleanup(sessionId, startGen);
      return;
    }

    log.debug("scheduled channel cleanup after reconnect grace window", {
      sessionId,
      channelId: current.channelId,
      cleanupMode: port.cleanupMode,
      graceMs,
    });
    const handle = scheduleTimer(() => {
      graceTimers.delete(sessionId);
      void applyCleanup(sessionId, startGen);
    }, graceMs);
    graceTimers.set(sessionId, handle);
  }

  const MAX_TRACKED_SUBAGENTS = 200;

  function pruneArchivedSubagents(): void {
    if (subagentsMap.size <= MAX_TRACKED_SUBAGENTS) return;
    for (const [sid, entry] of subagentsMap) {
      if (subagentsMap.size <= MAX_TRACKED_SUBAGENTS) break;
      if (entry.status !== "archived") continue;
      subagentsMap.delete(sid);
      if (entry.threadId && subagentThreadIds.get(entry.threadId) === sid) {
        subagentThreadIds.delete(entry.threadId);
      }
    }
  }

  async function ensureSubagentThread(
    subagent: GuildSubagentDescriptor,
  ): Promise<DiscordMappedSubagentView | null> {
    if (disposed) return null;
    const sessionId = String(subagent.sessionId ?? "").trim();
    const parentSessionId = String(subagent.parentSessionId ?? "").trim();
    if (!sessionId || !parentSessionId) return null;

    // Bump subagent generation so any concurrent in-flight onSubagentRemoved aborts instead of archiving this reconnect.
    subagentGen.set(sessionId, (subagentGen.get(sessionId) ?? 0) + 1);

    const pending = subagentInFlight.get(sessionId);
    if (pending) return pending;

    const work = (async (): Promise<DiscordMappedSubagentView | null> => {
      // Wait for any in-flight removal of this subagent before inspecting/reactivating its mapping.
      const removing = subagentRemoving.get(sessionId);
      if (removing) await removing.catch(() => {});
      if (disposed) return null;

      const existing = subagentsMap.get(sessionId);
      if (existing) {
        if (existing.status === "archived") {
          if (existing.threadId) {
            let reactivated = true;
            if (port.unarchiveThread) {
              try {
                await port.unarchiveThread(existing.threadId, `pi subagent reconnected ${existing.threadName}`);
              } catch (err) {
                reactivated = false;
                log.warn("failed to unarchive subagent thread on reconnect; recreating thread", {
                  sessionId,
                  threadId: existing.threadId,
                  error: String(err),
                });
              }
            }
            if (reactivated) {
              existing.status = "active";
              persistSubagents();
              return { ...existing };
            }
            // Thread was deleted or could not be unarchived: drop stale mapping and fall through to create a fresh thread.
            subagentsMap.delete(sessionId);
            if (subagentThreadIds.get(existing.threadId) === sessionId) {
              subagentThreadIds.delete(existing.threadId);
            }
            persistSubagents();
          } else {
            existing.status = "fallback";
            persistSubagents();
            return { ...existing };
          }
        } else {
          return { ...existing };
        }
      }

      // Wait for any in-flight parent channel creation so parentChannelId is ready.
      const parentInFlight = inFlight.get(parentSessionId);
      if (parentInFlight) await parentInFlight.catch(() => null);

      const parentChannelId = channelIdForSession(parentSessionId);
      if (!parentChannelId) {
        // Queue for automatic retry as soon as the parent session's guild channel is created.
        if (pendingSubagents.size < MAX_TRACKED_SUBAGENTS) {
          pendingSubagents.set(sessionId, { ...subagent, sessionId, parentSessionId });
        }
        log.debug("queued subagent thread until parent session has an active guild channel", {
          sessionId,
          parentSessionId,
        });
        return null;
      }
      pendingSubagents.delete(sessionId);

      const threadName = formatSubagentThreadName(subagent);
      const startLine = `⚡ **${threadName}** started`;

      if (threadPermissionDenied || !port.createPublicThread) {
        await port.sendChannelMessage?.(parentChannelId, startLine).catch((err: unknown) => {
          log.debug("subagent fallback start line failed", { sessionId, parentChannelId, error: String(err) });
        });
        const fallbackEntry: DiscordMappedSubagentView = {
          sessionId,
          parentSessionId,
          parentChannelId,
          threadId: null,
          threadName,
          status: "fallback",
        };
        subagentsMap.set(sessionId, fallbackEntry);
        pruneArchivedSubagents();
        persistSubagents();
        return { ...fallbackEntry };
      }

      try {
        const created = await port.createPublicThread(parentChannelId, {
          starterMessage: startLine,
          threadName,
          reason: `pi subagent ${threadName}`,
        });
        const entry: DiscordMappedSubagentView = {
          sessionId,
          parentSessionId,
          parentChannelId,
          threadId: created.threadId,
          threadName,
          status: "active",
        };
        subagentsMap.set(sessionId, entry);
        subagentThreadIds.set(created.threadId, sessionId);
        pruneArchivedSubagents();
        persistSubagents();
        log.info("created read-only subagent thread", {
          sessionId,
          parentSessionId,
          parentChannelId,
          threadId: created.threadId,
          threadName,
        });
        return { ...entry };
      } catch (error) {
        if (isPermissionOverwriteError(error)) {
          if (!threadPermissionDenied) {
            threadPermissionDenied = true;
            log.warn("Create Public Threads permission missing; falling back to compact parent channel status lines", {
              parentChannelId,
              error: String(error),
            });
          }
          await port.sendChannelMessage?.(parentChannelId, startLine).catch(() => {});
          const fallbackEntry: DiscordMappedSubagentView = {
            sessionId,
            parentSessionId,
            parentChannelId,
            threadId: null,
            threadName,
            status: "fallback",
          };
          subagentsMap.set(sessionId, fallbackEntry);
          pruneArchivedSubagents();
          persistSubagents();
          return { ...fallbackEntry };
        }
        log.warn("failed to create subagent thread", {
          sessionId,
          parentSessionId,
          parentChannelId,
          error: String(error),
        });
        return null;
      }
    })().finally(() => subagentInFlight.delete(sessionId));

    subagentInFlight.set(sessionId, work);
    return work;
  }

  async function forwardSubagentProgress(sessionId: string, line: string): Promise<void> {
    if (disposed || !line.trim()) return;
    const pending = subagentInFlight.get(sessionId);
    if (pending) await pending.catch(() => null);
    const entry = subagentsMap.get(sessionId);
    if (!entry || entry.status !== "active" || !entry.threadId) return;
    await port.sendChannelMessage?.(entry.threadId, line).catch((error: unknown) => {
      log.debug("failed to post subagent progress line", { sessionId, threadId: entry.threadId, error: String(error) });
    });
  }

  async function onSubagentRemoved(sessionId: string, summary?: string | null): Promise<void> {
    if (disposed) return;
    pendingSubagents.delete(sessionId);
    const startGen = subagentGen.get(sessionId) ?? 0;
    const isStale = () => disposed || (subagentGen.get(sessionId) ?? 0) !== startGen;

    const removeWork = (async (): Promise<void> => {
      const pending = subagentInFlight.get(sessionId);
      if (pending) await pending.catch(() => null);
      if (isStale()) return;

      const entry = subagentsMap.get(sessionId);
      if (!entry || entry.status === "archived") return;

      const trimmedSummary = typeof summary === "string" ? summary.trim().slice(0, 800) : "";
      const finishLine = trimmedSummary
        ? `✅ **${entry.threadName}** finished\n${trimmedSummary}`
        : `✅ **${entry.threadName}** finished`;

      if (entry.status === "fallback" || !entry.threadId) {
        if (isStale()) return;
        await port.sendChannelMessage?.(entry.parentChannelId, `✅ **${entry.threadName}** finished`).catch(() => {});
        if (isStale()) return;
        entry.status = "archived";
        persistSubagents();
        return;
      }

      if (isStale()) return;
      await port.sendChannelMessage?.(entry.threadId, finishLine).catch(() => {});
      if (isStale()) return;
      if (port.archiveThread) {
        await port.archiveThread(entry.threadId, `pi subagent completed ${entry.threadName}`).catch((error: unknown) => {
          log.warn("failed to archive completed subagent thread", {
            sessionId,
            threadId: entry.threadId,
            error: String(error),
          });
        });
      }
      if (isStale()) return;
      entry.status = "archived";
      persistSubagents();
      log.info("archived completed subagent thread", { sessionId, threadId: entry.threadId, threadName: entry.threadName });
    })().finally(() => {
      if (subagentRemoving.get(sessionId) === removeWork) {
        subagentRemoving.delete(sessionId);
      }
    });

    subagentRemoving.set(sessionId, removeWork);
    await removeWork;
  }

  function isSubagentThread(channelId: string): boolean {
    return subagentThreadIds.has(channelId);
  }

  async function reconcileActiveSessions(
    sessions: ReadonlyArray<GuildSessionDescriptor>,
    subagents: ReadonlyArray<GuildSubagentDescriptor> = [],
  ): Promise<void> {
    if (disposed) return;
    let channels: GuildChannelRecord[];
    try {
      channels = await port.listGuildChannels();
    } catch (error) {
      log.error("failed to list guild channels during reconciliation", { guildId: port.guildId, error: String(error) });
      return;
    }

    if (explicitCategoryId) {
      const explicit = channels.find((ch) => ch.id === explicitCategoryId && ch.type === "category");
      if (explicit) resolvedActiveCategoryId = explicit.id;
    }
    const existingArchive = (port.archiveCategoryId
      ? channels.find((ch) => ch.id === port.archiveCategoryId && ch.type === "category")
      : null)
      ?? channels.find((ch) => ch.type === "category" && ch.name.toLowerCase() === DEFAULT_ARCHIVE_CATEGORY_NAME.toLowerCase())
      ?? null;
    if (existingArchive) resolvedArchiveCategoryId = existingArchive.id;

    const liveIds = new Set(
      sessions.filter((s) => s.subagentChild !== true && Boolean(s.sessionId)).map((s) => s.sessionId),
    );
    const textById = new Map(channels.filter((ch) => ch.type === "text").map((ch) => [ch.id, ch]));
    const categoryById = new Map(channels.filter((ch) => ch.type === "category").map((ch) => [ch.id, ch]));

    // Prune stale persisted mappings whose channels no longer exist in the guild.
    for (const [sessionId, entry] of [...mappings.entries()]) {
      if (!textById.has(entry.channelId)) {
        mappings.delete(sessionId);
        if (channelToSession.get(entry.channelId) === sessionId) {
          channelToSession.delete(entry.channelId);
        }
        port.onChannelBound?.(sessionId, null);
      }
    }

    // Hydrate any guild channels carrying a `pi-session:` topic (restart rediscovery).
    for (const ch of textById.values()) {
      const parsed = parseSessionTopic(ch.topic);
      if (!parsed) continue;
      const prev = mappings.get(parsed.sessionId);
      const inArchive = Boolean(resolvedArchiveCategoryId && ch.parentId === resolvedArchiveCategoryId);
      const status: PersistedGuildChannelStatus = liveIds.has(parsed.sessionId)
        ? "active"
        : inArchive
          ? "archived"
          : port.cleanupMode === "keep"
            ? "kept"
            : "active";
      const parentCatName = ch.parentId ? categoryById.get(ch.parentId)?.name ?? null : null;
      const inferredProject = prev?.projectName
        ?? (parsed.cwd ? deriveProjectName({ sessionId: parsed.sessionId, cwd: parsed.cwd }) : null)
        ?? (parentCatName && !inArchive && parentCatName !== DEFAULT_ACTIVE_CATEGORY_NAME ? parentCatName : null);
      const entry: PersistedGuildChannel = {
        channelId: ch.id,
        channelName: ch.name,
        guildId: port.guildId,
        cwd: parsed.cwd ?? prev?.cwd ?? null,
        projectName: inferredProject,
        categoryId: ch.parentId ?? null,
        ...(prev?.categoryAutoCreated ? { categoryAutoCreated: true } : {}),
        status,
        updatedAt: now(),
      };
      mappings.set(parsed.sessionId, entry);
      channelToSession.set(ch.id, parsed.sessionId);
      port.onChannelBound?.(parsed.sessionId, status === "active" && liveIds.has(parsed.sessionId) ? ch.id : null);
    }
    port.onMappingsChanged?.(snapshotMappings());

    // Order top-level sessions consistently like PiDash (main sessions first, supervised peers after).
    const orderedSessions = [...sessions]
      .filter((s) => s.subagentChild !== true)
      .sort((a, b) => Number(a.supervisedPeer === true) - Number(b.supervisedPeer === true));

    // Ensure every active top-level session has a clean channel in its project category.
    for (const session of orderedSessions) {
      await ensureSessionChannel(session);
    }

    // Reconcile any currently running read-only subagent children into nested public threads.
    for (const sub of subagents) {
      await ensureSubagentThread(sub);
    }

    // Clean up an empty legacy "Pi Sessions" category when per-project mode is active.
    if (!explicitCategoryId) {
      const refreshed = await port.listGuildChannels().catch(() => null);
      if (refreshed) {
        const legacyFlat = refreshed.find(
          (ch) => ch.type === "category" && ch.name.toLowerCase() === DEFAULT_ACTIVE_CATEGORY_NAME.toLowerCase(),
        );
        if (legacyFlat) {
          await cleanupEmptyProjectCategory(legacyFlat.id, refreshed, true);
        }
      }
    }

    // Schedule cleanup for any orphaned active channels whose session is not live.
    for (const [sessionId, entry] of [...mappings.entries()]) {
      if (liveIds.has(sessionId)) continue;
      const ch = textById.get(entry.channelId);
      if (!ch) continue;
      const inArchive = Boolean(resolvedArchiveCategoryId && ch.parentId === resolvedArchiveCategoryId);
      if (inArchive) continue;
      if (entry.status === "kept") continue;
      onSessionDisconnected(sessionId);
    }

    log.info("reconciled discord guild session channels", {
      guildId: port.guildId,
      activeSessions: liveIds.size,
      mappedChannels: mappings.size,
      activeCategoryId: resolvedActiveCategoryId,
      archiveCategoryId: resolvedArchiveCategoryId,
    });
  }

  async function cleanupArchived(): Promise<CleanupArchivedResult> {
    const result: CleanupArchivedResult = { deleted: 0, failed: 0, channelNames: [] };
    if (disposed) return result;

    let channels: GuildChannelRecord[];
    try {
      channels = await port.listGuildChannels();
    } catch (error) {
      log.warn("cleanupArchived failed to list guild channels", { guildId: port.guildId, error: String(error) });
      return result;
    }

    const archiveCat = (resolvedArchiveCategoryId
      ? channels.find((ch) => ch.id === resolvedArchiveCategoryId && ch.type === "category")
      : null)
      ?? (port.archiveCategoryId
        ? channels.find((ch) => ch.id === port.archiveCategoryId && ch.type === "category")
        : null)
      ?? channels.find((ch) => ch.type === "category" && ch.name.toLowerCase() === DEFAULT_ARCHIVE_CATEGORY_NAME.toLowerCase())
      ?? null;
    if (archiveCat) resolvedArchiveCategoryId = archiveCat.id;

    const toDelete: Array<{ channel: GuildChannelRecord; sessionId: string | null }> = [];
    const seenIds = new Set<string>();

    for (const ch of channels) {
      if (ch.type !== "text") continue;
      const parsed = parseSessionTopic(ch.topic);
      const mappedSessionId = parsed?.sessionId ?? channelToSession.get(ch.id) ?? null;
      const mapping = mappedSessionId ? mappings.get(mappedSessionId) : undefined;
      const isArchivedByCategory = Boolean(archiveCat && ch.parentId === archiveCat.id && parsed !== null);
      const isArchivedByState = Boolean(mapping && mapping.status === "archived" && mapping.channelId === ch.id);
      if (!isArchivedByCategory && !isArchivedByState) continue;
      if (mappedSessionId && port.isSessionLive(mappedSessionId)) continue;
      if (seenIds.has(ch.id)) continue;
      seenIds.add(ch.id);
      toDelete.push({ channel: ch, sessionId: mappedSessionId });
    }

    for (const item of toDelete) {
      try {
        await port.deleteChannel(item.channel.id, "pi /cleanup archived session channel");
        result.deleted += 1;
        result.channelNames.push(item.channel.name);
        if (item.sessionId) removeMapping(item.sessionId);
        else channelToSession.delete(item.channel.id);
      } catch (error) {
        result.failed += 1;
        log.warn("failed to delete archived channel during /cleanup", {
          channelId: item.channel.id,
          channelName: item.channel.name,
          error: String(error),
        });
      }
    }

    log.info("discord /cleanup finished", {
      guildId: port.guildId,
      deleted: result.deleted,
      failed: result.failed,
    });
    return result;
  }

  function sessionIdForChannel(channelId: string): string | null {
    return channelToSession.get(channelId) ?? null;
  }

  function channelIdForSession(sessionId: string): string | null {
    const entry = mappings.get(sessionId);
    return entry && entry.status === "active" ? entry.channelId : null;
  }

  function hasActiveChannel(sessionId: string): boolean {
    return channelIdForSession(sessionId) !== null;
  }

  function getStatusSnapshot(): DiscordGuildStatusSnapshot {
    const mappedSessions: DiscordMappedSessionView[] = [...mappings.entries()]
      .map(([sessionId, entry]) => ({
        sessionId,
        channelId: entry.channelId,
        channelName: entry.channelName,
        projectName: entry.projectName ?? null,
        categoryId: entry.categoryId ?? null,
        status: entry.status,
      }))
      .sort((a, b) =>
        (a.projectName ?? "").localeCompare(b.projectName ?? "") ||
        a.channelName.localeCompare(b.channelName) ||
        a.sessionId.localeCompare(b.sessionId),
      );

    const mappedSubagents: DiscordMappedSubagentView[] = [...subagentsMap.values()]
      .map((entry) => ({ ...entry }))
      .sort((a, b) => a.parentSessionId.localeCompare(b.parentSessionId) || a.threadName.localeCompare(b.threadName));

    return {
      enabled: true,
      mode: "guild",
      guildId: port.guildId,
      activeCategoryId: resolvedActiveCategoryId,
      archiveCategoryId: resolvedArchiveCategoryId,
      cleanupMode: port.cleanupMode,
      mappedSessions,
      mappedSubagents,
    };
  }

  function dispose(): void {
    disposed = true;
    for (const handle of graceTimers.values()) cancelTimer(handle);
    graceTimers.clear();
  }

  return {
    guildId: port.guildId,
    ensureSessionChannel,
    ensureSubagentThread,
    forwardSubagentProgress,
    onSubagentRemoved,
    isSubagentThread,
    reconcileActiveSessions,
    onSessionDisconnected,
    cleanupArchived,
    sessionIdForChannel,
    channelIdForSession,
    hasActiveChannel,
    getMappings: snapshotMappings,
    getStatusSnapshot,
    dispose,
  };
}
