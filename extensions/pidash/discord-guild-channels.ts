/**
 * Dedicated Discord server channel-per-session planner & lifecycle manager.
 *
 * Pure helpers + narrow transport port so channel naming, deterministic collision
 * disambiguation, topic encoding/parsing, private permission overwrites, the
 * 50-channels-per-category cap, per-session creation locking, and the reconnect
 * grace timer are 100% unit-testable without a live Discord connection.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import { createLogger } from "../shared/logger.ts";
import type { DiscordChannelCleanup } from "./discord-config.ts";
import type { PersistedGuildChannel, PersistedGuildChannelStatus } from "../shared/chat/chat-state.ts";

const defaultLog = createLogger("pidash-discord-guild");

export const DISCORD_CHANNEL_NAME_LIMIT = 100;
export const DISCORD_TOPIC_LIMIT = 1024;
export const DISCORD_CATEGORY_CHANNEL_LIMIT = 50;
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
  name?: string | null;
  cwd?: string | null;
  subagentChild?: boolean;
}

export interface DiscordMappedSessionView {
  sessionId: string;
  channelId: string;
  channelName: string;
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
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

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
  // Discord snowflake IDs are chronologically ordered; compare numerically when numeric.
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

function deriveBaseName(session: GuildSessionDescriptor): string {
  const explicit = typeof session.name === "string" ? session.name.trim() : "";
  if (explicit) return explicit;
  const cwd = typeof session.cwd === "string" ? session.cwd.trim() : "";
  if (cwd) {
    const base = path.basename(cwd.replace(/[/\\]+$/, ""));
    if (base) return base;
  }
  return DEFAULT_CHANNEL_FALLBACK;
}

// ── Stateful lifecycle manager behind a narrow transport port ────────────────

export interface GuildChannelPort {
  guildId: string;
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
  /** Re-apply private permission overwrites on a reused session channel. */
  applyChannelOverwrites?: (channelId: string, overwrites: PermissionOverwriteSpec[], reason: string) => Promise<void>;
  setChannelTopic?: (channelId: string, topic: string) => Promise<void>;
  deleteChannel: (channelId: string, reason: string) => Promise<void>;
  isSessionLive: (sessionId: string) => boolean;
  initialMappings?: Record<string, PersistedGuildChannel>;
  onMappingsChanged?: (mappings: Record<string, PersistedGuildChannel>) => void;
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
  reconcileActiveSessions(sessions: ReadonlyArray<GuildSessionDescriptor>): Promise<void>;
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

  let resolvedActiveCategoryId: string | null = port.activeCategoryId ?? null;
  let resolvedArchiveCategoryId: string | null = port.archiveCategoryId ?? null;
  let disposed = false;

  const mappings = new Map<string, PersistedGuildChannel>();
  const channelToSession = new Map<string, string>();
  const inFlight = new Map<string, Promise<PersistedGuildChannel | null>>();
  const categoryInFlight = new Map<"active" | "archive", Promise<string | null>>();
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionGen = new Map<string, number>();
  const disconnectedWhileInFlight = new Set<string>();
  let guildOpQueue: Promise<unknown> = Promise.resolve();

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

  for (const [sessionId, entry] of Object.entries(port.initialMappings ?? {})) {
    if (entry.guildId !== port.guildId) continue;
    mappings.set(sessionId, { ...entry });
    channelToSession.set(entry.channelId, sessionId);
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

  async function ensureCategory(
    kind: "active" | "archive",
    channels: GuildChannelRecord[],
  ): Promise<string | null> {
    const pending = categoryInFlight.get(kind);
    if (pending) return pending;

    const work = (async (): Promise<string | null> => {
      const configuredId = kind === "active" ? port.activeCategoryId ?? null : port.archiveCategoryId ?? null;
      const currentId = kind === "active" ? resolvedActiveCategoryId : resolvedArchiveCategoryId;
      const defaultName = kind === "active" ? DEFAULT_ACTIVE_CATEGORY_NAME : DEFAULT_ARCHIVE_CATEGORY_NAME;

      for (const candidateId of [configuredId, currentId]) {
        if (!candidateId) continue;
        const found = channels.find((ch) => ch.id === candidateId && ch.type === "category");
        if (found) {
          if (kind === "active") resolvedActiveCategoryId = found.id;
          else resolvedArchiveCategoryId = found.id;
          return found.id;
        }
      }

      if (configuredId) {
        log.warn("configured discord category not found; reusing or creating default category", {
          kind,
          configuredId,
          defaultName,
        });
      }

      const byName = channels.find(
        (ch) => ch.type === "category" && ch.name.toLowerCase() === defaultName.toLowerCase(),
      );
      if (byName) {
        if (kind === "active") resolvedActiveCategoryId = byName.id;
        else resolvedArchiveCategoryId = byName.id;
        return byName.id;
      }

      try {
        const created = await port.createCategory(defaultName, `pi-config ${kind} sessions category`);
        channels.push(created);
        if (kind === "active") resolvedActiveCategoryId = created.id;
        else resolvedArchiveCategoryId = created.id;
        log.info("created discord category", { kind, id: created.id, name: created.name });
        return created.id;
      } catch (error) {
        log.warn("failed to create discord category", { kind, name: defaultName, error: String(error) });
        return null;
      }
    })().finally(() => categoryInFlight.delete(kind));

    categoryInFlight.set(kind, work);
    return work;
  }

  async function ensureSessionChannel(session: GuildSessionDescriptor): Promise<PersistedGuildChannel | null> {
    if (disposed) return null;
    if (session.subagentChild === true) {
      log.debug("skipping guild channel for subagent child", { sessionId: session.sessionId });
      return null;
    }
    const sessionId = String(session.sessionId ?? "").trim();
    if (!sessionId) return null;

    clearGraceTimer(sessionId);
    disconnectedWhileInFlight.delete(sessionId);
    bumpSessionGen(sessionId);

    const running = inFlight.get(sessionId);
    if (running) return running;

    const work = enqueueGuildOp(async (): Promise<PersistedGuildChannel | null> => {
      if (disposed) return null;
      let channels: GuildChannelRecord[];
      try {
        channels = await port.listGuildChannels();
      } catch (error) {
        log.error("failed to list guild channels", { guildId: port.guildId, sessionId, error: String(error) });
        return null;
      }

      const activeCategoryId = await ensureCategory("active", channels);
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
        // Move back to the active category if it was archived or elsewhere (respecting the 50-channel cap).
        if (activeCategoryId && existing.parentId !== activeCategoryId) {
          const activeCount = channels.filter((ch) => ch.parentId === activeCategoryId).length;
          if (activeCount >= maxPerCategory) {
            log.warn("active category at channel limit; leaving reconnected channel in current parent", {
              sessionId,
              channelId: existing.id,
              categoryId: activeCategoryId,
              count: activeCount,
              limit: maxPerCategory,
            });
          } else {
            try {
              await port.moveChannelToCategory(existing.id, activeCategoryId, `pi session reconnected ${sessionId}`);
              existing.parentId = activeCategoryId;
              log.info("moved reconnected session channel to active category", {
                sessionId,
                channelId: existing.id,
                categoryId: activeCategoryId,
              });
            } catch (error) {
              log.warn("failed to move reconnected channel to active category", {
                sessionId,
                channelId: existing.id,
                error: String(error),
              });
            }
          }
        }
        if (existing.topic !== expectedTopic && port.setChannelTopic) {
          await port.setChannelTopic(existing.id, expectedTopic).catch((error: unknown) => {
            log.warn("failed to refresh channel topic", { sessionId, channelId: existing!.id, error: String(error) });
          });
        }
        const updated: PersistedGuildChannel = {
          channelId: existing.id,
          channelName: existing.name,
          guildId: port.guildId,
          cwd: session.cwd ?? null,
          status: "active",
          updatedAt: now(),
        };
        setMapping(sessionId, updated);
        log.debug("reused existing guild channel for session", {
          sessionId,
          channelId: existing.id,
          channelName: existing.name,
        });
        return updated;
      }

      // Check active category 50-channel cap before creating.
      let targetParentId = activeCategoryId;
      if (targetParentId) {
        const activeCount = channels.filter((ch) => ch.parentId === targetParentId).length;
        if (activeCount >= maxPerCategory) {
          log.warn("active category reached channel limit; creating uncategorized channel", {
            sessionId,
            categoryId: targetParentId,
            count: activeCount,
            limit: maxPerCategory,
          });
          targetParentId = null;
        }
      }

      // Disambiguate against non-archived text channels in the guild.
      const archiveId = resolvedArchiveCategoryId;
      const takenNames = channels
        .filter((ch) => ch.type === "text" && (!archiveId || ch.parentId !== archiveId))
        .map((ch) => ch.name);
      const channelName = disambiguateChannelName(deriveBaseName(session), sessionId, takenNames);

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
        status: "active",
        updatedAt: now(),
      };
      setMapping(sessionId, record);
      log.info("created guild channel for session", {
        sessionId,
        channelId: created.id,
        channelName: created.name,
        parentId: targetParentId,
        privateOverwrites: overwrites.length > 0,
      });
      return record;
    }).finally(() => {
      inFlight.delete(sessionId);
      if (disconnectedWhileInFlight.delete(sessionId) && !disposed && mappings.has(sessionId)) {
        onSessionDisconnected(sessionId);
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
        try {
          await port.deleteChannel(current.channelId, `pi session ended ${sessionId}`);
          log.info("deleted session channel after disconnect", {
            sessionId,
            channelId: current.channelId,
            channelName: current.channelName,
          });
          if (!isStale()) removeMapping(sessionId);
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

      const archiveCategoryId = await ensureCategory("archive", channels);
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
          log.info("archived session channel", {
            sessionId,
            channelId: current.channelId,
            channelName: current.channelName,
            archiveCategoryId,
          });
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
        setMapping(sessionId, { ...current, status: "archived", updatedAt: now() });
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

  async function reconcileActiveSessions(sessions: ReadonlyArray<GuildSessionDescriptor>): Promise<void> {
    if (disposed) return;
    let channels: GuildChannelRecord[];
    try {
      channels = await port.listGuildChannels();
    } catch (error) {
      log.error("failed to list guild channels during reconciliation", { guildId: port.guildId, error: String(error) });
      return;
    }

    const activeCategoryId = await ensureCategory("active", channels);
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
      const inArchive = Boolean(resolvedArchiveCategoryId && ch.parentId === resolvedArchiveCategoryId);
      const status: PersistedGuildChannelStatus = liveIds.has(parsed.sessionId)
        ? "active"
        : inArchive
          ? "archived"
          : port.cleanupMode === "keep"
            ? "kept"
            : "active";
      const entry: PersistedGuildChannel = {
        channelId: ch.id,
        channelName: ch.name,
        guildId: port.guildId,
        cwd: parsed.cwd ?? mappings.get(parsed.sessionId)?.cwd ?? null,
        status,
        updatedAt: now(),
      };
      mappings.set(parsed.sessionId, entry);
      channelToSession.set(ch.id, parsed.sessionId);
      port.onChannelBound?.(parsed.sessionId, status === "active" && liveIds.has(parsed.sessionId) ? ch.id : null);
    }
    port.onMappingsChanged?.(snapshotMappings());

    // Ensure every active top-level session has an active channel (sequential for clean disambiguation).
    for (const session of sessions) {
      if (session.subagentChild === true) continue;
      await ensureSessionChannel(session);
    }

    // Schedule cleanup for any orphaned active-category channels whose session is not live.
    for (const [sessionId, entry] of [...mappings.entries()]) {
      if (liveIds.has(sessionId)) continue;
      const ch = textById.get(entry.channelId);
      if (!ch) continue;
      const inArchive = Boolean(resolvedArchiveCategoryId && ch.parentId === resolvedArchiveCategoryId);
      if (inArchive) continue;
      if (activeCategoryId && ch.parentId !== activeCategoryId && entry.status === "kept") continue;
      onSessionDisconnected(sessionId);
    }

    log.info("reconciled discord guild session channels", {
      guildId: port.guildId,
      activeSessions: liveIds.size,
      mappedChannels: mappings.size,
      activeCategoryId,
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
        status: entry.status,
      }))
      .sort((a, b) => a.channelName.localeCompare(b.channelName) || a.sessionId.localeCompare(b.sessionId));

    return {
      enabled: true,
      mode: "guild",
      guildId: port.guildId,
      activeCategoryId: resolvedActiveCategoryId,
      archiveCategoryId: resolvedArchiveCategoryId,
      cleanupMode: port.cleanupMode,
      mappedSessions,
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
