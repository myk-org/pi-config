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
import {
  buildPromptEmbed,
  buildSessionHeaderEmbed,
  DISCORD_TEXT_LIMIT,
  remoteTag,
  truncateLine,
  type DiscordEmbedPayload,
  type SessionHeaderState,
} from "./discord-format.ts";
import {
  isRawUnifiedDiff,
  MAX_OUTBOUND_ATTACHMENT_BYTES,
  truncateUtf8ToByteLimit,
  type OutboundResponsePlan,
} from "./discord-outbound-files.ts";
import { formatKB } from "../shared/chat/chat-attachments.ts";
import { redactChatSecrets } from "../shared/chat/chat-redact.ts";
import type { ChatToolResult } from "../shared/chat/chat-types.ts";
import type {
  PersistedGuildAskChannel,
  PersistedGuildChannel,
  PersistedGuildChannelStatus,
  PersistedGuildPrChannel,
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
export const DEFAULT_ASK_CHANNEL_NAME = "ask-user";
export const DEFAULT_ASK_CHANNEL_TOPIC = "pi-ask-user | Interactive prompts & approvals from all Pi sessions";
export const DEFAULT_PR_CHANNEL_NAME = "pr-ready";
export const DEFAULT_PR_CHANNEL_TOPIC = "pi-pr-ready | Ready-to-merge PR alerts from Status Page";
export const DEFAULT_RECONNECT_GRACE_MS = 15_000;
/** A session that ends sooner gets no channel: some tools start Pi only to read its status. */
export const NEW_SESSION_CHANNEL_DELAY_MS = 5_000;
export const DEFAULT_HEADER_UPDATE_DEBOUNCE_MS = 2_500;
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
  position?: number;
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
  /** The session runs on another machine. */
  remote?: boolean;
  /** Name of that machine when known. */
  machine?: string | null;
  gitBranch?: string | null;
  model?: string | null;
  working?: boolean;
  subagentChild?: boolean;
  /** Context window fill percentage (0-100, 1 decimal) when known (#1828). */
  contextPercent?: number | null;
  /** Number of open (pending/in_progress) tasks in this session when known (#1828). */
  openTasks?: number | null;
  /** Session start timestamp (epoch ms or ISO string) for `<t:UNIX:R>` display (#1828). */
  startedAt?: number | string | null;
}

export interface GuildSubagentDescriptor {
  sessionId: string;
  parentSessionId?: string | null;
  subagentAgent?: string | null;
  subagentName?: string | null;
  disablePidash?: boolean;
}

export interface SessionBackfillTurn {
  role: "user" | "assistant";
  text: string;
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
  /** Pinned live Session Header Card message ID when present (#1828). */
  headerMessageId?: string | null;
  status: PersistedGuildChannelStatus;
  askDelayMinutes?: number;
}

/** Rich live pinned Session Header Card payload rendered by the guild channel manager (#1828). */
export interface SessionHeaderCardPayload {
  sessionId: string;
  projectName: string;
  state: SessionHeaderState;
  embed: DiscordEmbedPayload;
  working: boolean;
  ended: boolean;
}

/**
 * Deterministic fingerprint of the Session Header Card's meaningful fields
 * (excludes `updatedAt` so identical refreshes never trigger Discord message edits).
 */
export function sessionHeaderFingerprint(input: {
  projectName: string;
  state: SessionHeaderState;
  gitBranch?: string | null;
  model?: string | null;
  cwd?: string | null;
  contextPercent?: number | null;
  openTasks?: number | null;
  supervisedPeer?: boolean;
  comsName?: string | null;
  remote?: boolean;
  machine?: string | null;
  startedAt?: number | string | null;
}): string {
  const ctx =
    typeof input.contextPercent === "number" && Number.isFinite(input.contextPercent)
      ? Math.max(0, input.contextPercent).toFixed(1)
      : "";
  const tasks =
    typeof input.openTasks === "number" && Number.isFinite(input.openTasks) && input.openTasks >= 0
      ? String(Math.floor(input.openTasks))
      : "";
  return JSON.stringify([
    input.projectName,
    input.state,
    input.gitBranch ?? "",
    input.model ?? "",
    input.cwd ?? "",
    ctx,
    tasks,
    input.supervisedPeer === true,
    input.comsName ?? "",
    input.startedAt ?? "",
    remoteTag(input),
  ]);
}

export interface DiscordGuildStatusSnapshot {
  enabled: boolean;
  mode: "disabled" | "guild";
  guildId: string | null;
  activeCategoryId: string | null;
  archiveCategoryId: string | null;
  askChannelId: string | null;
  askChannelName: string | null;
  prChannelId: string | null;
  prChannelName: string | null;
  prAlertsEnabled: boolean;
  cleanupMode: DiscordChannelCleanup;
  askDelayMinutes?: number;
  voiceSttConfigured?: boolean;
  voiceSttBackend?: "gemini" | "http" | "cli" | null;
  voiceSttModel?: string | null;
  commands?: string[];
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

/** Discord cuts off long channel names in the sidebar, so the category above them says that the sessions are remote. */
const REMOTE_CATEGORY_MARK = " [remote]";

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
 * Derive a clean Discord session channel base name strictly from PiDash / COMS identity.
 * NEVER uses git branch (`main`, `stage`, etc.), NEVER uses `session.name` (first user prompt),
 * and NEVER returns `"workspace"`.
 *
 * Priority:
 *   1. COMS peer (`supervisedPeer === true` or `comsName` distinct from `projectName`): `#<comsName>`
 *      (falling back to container peer name)
 *   2. Linked worktree directory name under `.worktrees/<wt>`: `#<wt>`
 *   3. Main session: `#<comsName>` (if non-empty and not `"workspace"`) or `#<projectName>`
 */
export function deriveSessionChannelBaseName(
  session: GuildSessionDescriptor,
  projectName?: string | null,
): string {
  const project = (projectName ?? deriveProjectName(session)).trim();
  const comsName = String(session.comsName ?? "").trim();
  const hasUsableComsName = Boolean(comsName) && comsName.toLowerCase() !== "workspace";

  // 1. COMS peer (supervised peer or distinct COMS name)
  if (hasUsableComsName && (session.supervisedPeer === true || comsName.toLowerCase() !== project.toLowerCase())) {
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

  // 2. Linked worktree session
  const normCwd = normalizePosixPath(session.cwd);
  const worktreeMatch = normCwd.match(WORKTREE_SEGMENT_RE);
  if (worktreeMatch && worktreeMatch[1] && worktreeMatch[1].toLowerCase() !== "workspace") {
    return sanitizeChannelSlug(worktreeMatch[1], "worktree");
  }

  // 3. Main session: always #<comsName> or #<projectName> (never git branch)
  if (hasUsableComsName) {
    return sanitizeChannelSlug(comsName, DEFAULT_CHANNEL_FALLBACK);
  }
  if (project && project.toLowerCase() !== DEFAULT_ACTIVE_CATEGORY_NAME.toLowerCase() && project.toLowerCase() !== "workspace") {
    return sanitizeChannelSlug(project, DEFAULT_CHANNEL_FALLBACK);
  }
  return DEFAULT_CHANNEL_FALLBACK;
}

/** Return true when a subagent child should NOT spawn a Discord thread (e.g. background Dream workers). */
export function shouldSkipSubagentThread(
  subagent: Pick<GuildSubagentDescriptor, "subagentAgent" | "subagentName" | "disablePidash">,
): boolean {
  if (subagent.disablePidash === true) return true;
  const name = String(subagent.subagentName ?? "").trim();
  if (/^dream\b/i.test(name)) return true;
  const agent = String(subagent.subagentAgent ?? "").trim();
  if (/^dream\b/i.test(agent)) return true;
  return false;
}

export interface ChannelPositionUpdate {
  channelId: string;
  position: number;
}

/**
 * Plan minimal position updates to keep active project categories sorted alphabetically
 * (`a.name.localeCompare(b.name)`), emitting only categories whose current position differs.
 */
export function planCategoryPositions(
  categories: ReadonlyArray<Pick<GuildChannelRecord, "id" | "name" | "position">>,
): ChannelPositionUpdate[] {
  const sorted = [...categories].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const updates: ChannelPositionUpdate[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const cat = sorted[i]!;
    if (cat.position !== i) {
      updates.push({ channelId: cat.id, position: i });
    }
  }
  return updates;
}

/**
 * Plan minimal position updates inside a project category:
 * main non-peer sessions first (sorted alphabetically), followed by worktrees and COMS peers
 * (sorted alphabetically). Emits only channels whose current position differs.
 */
export function planSessionChannelPositions(
  channels: ReadonlyArray<{ id: string; name: string; position?: number; isPeerOrWorktree: boolean }>,
): ChannelPositionUpdate[] {
  const sorted = [...channels].sort(
    (a, b) =>
      Number(a.isPeerOrWorktree) - Number(b.isPeerOrWorktree) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
  const updates: ChannelPositionUpdate[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const ch = sorted[i]!;
    if (ch.position !== i) {
      updates.push({ channelId: ch.id, position: i });
    }
  }
  return updates;
}

/** Format a concise PiDash-style Session Header message posted once when a session channel is empty. */
export function formatSessionHeaderCard(
  session: Pick<GuildSessionDescriptor, "cwd" | "gitBranch" | "model" | "working" | "supervisedPeer" | "comsName" | "remote" | "machine">,
  projectName: string,
): string {
  const state = session.working ? "🟢 working" : "⚪ idle";
  const roleTag = session.supervisedPeer ? ` · peer \`${session.comsName || "supervised"}\`` : "";
  const lines = [
    `**${projectName}**${roleTag}${remoteTag(session)} — ${state}`,
    session.gitBranch ? `**Branch:** \`${session.gitBranch}\`` : null,
    session.model ? `**Model:** \`${session.model}\`` : null,
    session.cwd ? `**CWD:** \`${session.cwd}\`` : null,
  ].filter(Boolean);
  return lines.join("\n");
}

/**
 * Format the last `maxTurns` user/assistant turns into concise Discord-safe chunks (<= 2000 chars).
 * Truncates oversized individual turns cleanly so backfill stays readable without spamming.
 */
export function formatBackfillMessages(
  messages: ReadonlyArray<SessionBackfillTurn>,
  maxTurns = 10,
  maxCharsPerTurn = 1200,
  maxChunkChars = 2000,
): string[] {
  const recent = messages
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.text === "string" && m.text.trim().length > 0)
    .slice(-maxTurns);
  if (recent.length === 0) return [];

  const formattedTurns = recent.map((turn) => {
    const label = turn.role === "user" ? "You" : "Assistant";
    const trimmed = turn.text.trim();
    const bounded = trimmed.length > maxCharsPerTurn
      ? `${trimmed.slice(0, Math.max(1, maxCharsPerTurn - 1)).trimEnd()}…`
      : trimmed;
    return `**${label}:** ${bounded}`;
  });

  const chunks: string[] = [];
  let current = "";
  for (const entry of formattedTurns) {
    const candidate = current ? `${current}\n\n${entry}` : entry;
    if (candidate.length <= maxChunkChars) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    if (entry.length <= maxChunkChars) {
      current = entry;
    } else {
      chunks.push(`${entry.slice(0, Math.max(1, maxChunkChars - 1))}…`);
    }
  }
  if (current) chunks.push(current);
  return chunks;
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

export function isUnknownChannelError(error: unknown): boolean {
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

/** Detect whether a Discord channel topic carries the dedicated `#ask-user` marker (`pi-ask-user`). */
export function isAskChannelTopic(topic: unknown): boolean {
  if (typeof topic !== "string" || !topic.trim()) return false;
  return /(?:^|\s)pi-ask-user(?:\s|\||$)/.test(topic);
}

/** Detect whether a Discord channel topic carries the dedicated `#pr-ready` marker (`pi-pr-ready`). */
export function isPrChannelTopic(topic: unknown): boolean {
  if (typeof topic !== "string" || !topic.trim()) return false;
  return /(?:^|\s)pi-pr-ready(?:\s|\||$)/.test(topic);
}

/** Filter, deduplicate, and sort valid Discord user snowflake IDs for safe `@mention` lists. */
export function extractMentionUserIds(userIds: Iterable<string>): string[] {
  const valid = new Set<string>();
  for (const raw of userIds) {
    const trimmed = String(raw ?? "").trim();
    if (/^\d+$/.test(trimmed)) valid.add(trimmed);
  }
  return [...valid].sort((a, b) => a.localeCompare(b));
}

/** Format the mirrored prompt message body posted in `#ask-user` with optional `@mention` + `[project / #channel]` + jump link. */
export function formatAskUserMirrorBody(opts: {
  projectName?: string | null;
  channelName?: string | null;
  sessionChannelId?: string | null;
  mentionUserIds?: ReadonlyArray<string>;
  body: string;
}): string {
  const project = (opts.projectName ?? "").trim() || "pi";
  const channel = (opts.channelName ?? "").trim();
  const mentions = extractMentionUserIds(opts.mentionUserIds ?? []);
  const mentionPrefix = mentions.length > 0 ? `${mentions.map((id) => `<@${id}>`).join(" ")} ` : "";
  const header = opts.sessionChannelId
    ? `${mentionPrefix}**[${project}${channel ? ` / #${channel}` : ""}]** <#${opts.sessionChannelId}>`
    : `${mentionPrefix}**[${project}]**`;
  return `${header}\n${opts.body}`;
}

export type PromptResolutionOutcome = "answered" | "cancelled" | "expired" | "answered_in_tui";

const PROMPT_OUTCOME_LABELS: Record<PromptResolutionOutcome, string> = {
  answered: "✅ Answered",
  cancelled: "❌ Cancelled",
  expired: "⏱ Expired",
  answered_in_tui: "✅ Answered in TUI",
};

/** Append a resolution status line while keeping the final message safely within Discord's 2000-char limit. */
export function formatSettledPromptBody(originalBody: string, outcome: PromptResolutionOutcome, limit = 2000): string {
  const footer = `\n\n${PROMPT_OUTCOME_LABELS[outcome]}`;
  const trimmed = originalBody.trimEnd();
  if (trimmed.length + footer.length <= limit) return `${trimmed}${footer}`;
  const maxBody = Math.max(0, limit - footer.length - 1);
  return `${trimmed.slice(0, maxBody)}…${footer}`;
}

export interface MirroredPromptMessageRef {
  channelId: string;
  messageId: string;
  body: string;
  /** Optional header text preserved in `content` when the prompt uses an embed (e.g. `#ask-user` mention line). */
  contentHeader?: string;
  /** True when the prompt message was sent using `buildPromptEmbed` (#1828). */
  usesEmbed?: boolean;
  projectName?: string | null;
  channelName?: string | null;
  sessionChannelId?: string | null;
  createdAt?: number;
  /** When true (e.g. `#ask-user` mirror), delete on settlement to clear unread `@mention` badges, falling back to edit on error. */
  deleteOnSettle?: boolean;
}

export interface MirroredPromptTracker {
  /** Start tracking a pending prompt before messages are sent, arming its TTL expiry timer. */
  register(opts: { sessionId: string; promptId: string; ttlMs: number; onExpire?: () => void }): string;
  /** Attach a sent Discord message (session channel or #ask-user). If already settled, immediately settles it. */
  attachMessage(key: string, ref: MirroredPromptMessageRef): Promise<void>;
  /** Look up `(sessionId, promptId, key)` from a clicked message ID (exact disambiguation in #ask-user). */
  lookupByMessageId(messageId: string | null | undefined): { key: string; sessionId: string; promptId: string } | null;
  /** Look up `(sessionId, promptId, key)` by promptId (optionally preferred sessionId). */
  lookupByPromptId(promptId: string, preferredSessionId?: string | null): { key: string; sessionId: string; promptId: string } | null;
  /** Settle a tracked prompt once: deletes `deleteOnSettle` mirrors (with edit fallback) and disables session-channel controls. */
  settle(
    key: string,
    outcome: PromptResolutionOutcome,
    opts?: {
      skipChannelId?: string | null;
      skipMessageId?: string | null;
      /** Optional interaction acknowledgement promise to await before deleting `#ask-user` mirror message(s). */
      waitBeforeDelete?: Promise<unknown> | null;
    },
  ): Promise<boolean>;
  /** Settle all active tracked prompts for a given `(sessionId, promptId?)` (e.g. on TUI dismiss). */
  settleForSession(sessionId: string, promptId: string | null | undefined, outcome: PromptResolutionOutcome): Promise<number>;
  /** Clear all timers on shutdown. */
  dispose(): void;
}

/**
 * Coordinates dual-channel interactive prompt messages (`#<session>` + `#ask-user`).
 * Ensures every prompt resolves at most once, clears TTL timers, deletes `#ask-user`
 * mirrors (with safe edit fallback) to clear unread badges, and disables session-channel
 * controls even when a message finishes sending after resolution.
 */
export function createMirroredPromptTracker(opts: {
  disableMessage: (
    channelId: string,
    messageId: string,
    updatedContent: string,
    updatedEmbed?: DiscordEmbedPayload,
  ) => Promise<void>;
  /** Optional deleter for `deleteOnSettle` refs (returning `false` or throwing triggers `disableMessage` fallback). */
  deleteMessage?: (channelId: string, messageId: string) => Promise<boolean | void>;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
  maxSettled?: number;
  log?: GuildChannelLogger;
}): MirroredPromptTracker {
  const log = opts.log ?? defaultLog;
  const maxSettled = opts.maxSettled ?? 200;
  const now = opts.now ?? (() => Date.now());
  const scheduleTimer = opts.setTimer ?? ((fn, ms) => {
    const handle = setTimeout(fn, ms);
    if (typeof (handle as any)?.unref === "function") (handle as any).unref();
    return handle;
  });
  const cancelTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle));

  interface Entry {
    key: string;
    sessionId: string;
    promptId: string;
    messages: MirroredPromptMessageRef[];
    settled: PromptResolutionOutcome | null;
    waitBeforeDelete: Promise<unknown> | null;
    timer: ReturnType<typeof setTimeout> | null;
  }

  const entries = new Map<string, Entry>();
  const messageToKey = new Map<string, string>();
  let disposed = false;

  function pruneSettled(): void {
    const settledEntries = [...entries.values()].filter((e) => e.settled !== null);
    if (settledEntries.length <= maxSettled) return;
    const toRemove = settledEntries.length - maxSettled;
    for (const old of settledEntries.slice(0, toRemove)) {
      entries.delete(old.key);
      for (const m of old.messages) {
        if (messageToKey.get(m.messageId) === old.key) messageToKey.delete(m.messageId);
      }
    }
  }

  function register(args: { sessionId: string; promptId: string; ttlMs: number; onExpire?: () => void }): string {
    const key = `${args.sessionId}:${args.promptId}`;
    const prev = entries.get(key);
    if (prev?.timer) cancelTimer(prev.timer);

    const entry: Entry = {
      key,
      sessionId: args.sessionId,
      promptId: args.promptId,
      messages: [],
      settled: null,
      waitBeforeDelete: null,
      timer: null,
    };
    if (!disposed && args.ttlMs > 0) {
      entry.timer = scheduleTimer(() => {
        entry.timer = null;
        if (disposed || entry.settled !== null) return;
        args.onExpire?.();
        void settle(key, "expired");
      }, args.ttlMs);
    }
    entries.set(key, entry);
    pruneSettled();
    return key;
  }

  async function settleRef(
    ref: MirroredPromptMessageRef,
    outcome: PromptResolutionOutcome,
    waitBeforeDelete?: Promise<unknown> | null,
  ): Promise<void> {
    if (ref.deleteOnSettle && opts.deleteMessage) {
      if (waitBeforeDelete) {
        await waitBeforeDelete.catch(() => {});
      }
      try {
        const deleted = await opts.deleteMessage(ref.channelId, ref.messageId);
        if (deleted !== false) return;
      } catch (error) {
        log.warn("failed to delete mirrored prompt message; falling back to disable edit", {
          channelId: ref.channelId,
          messageId: ref.messageId,
          outcome,
          error: String(error),
        });
      }
    }
    try {
      if (ref.usesEmbed) {
        const settledEmbed = buildPromptEmbed({
          body: ref.body,
          projectName: ref.projectName,
          channelName: ref.channelName,
          sessionChannelId: ref.sessionChannelId,
          createdAt: ref.createdAt,
          outcome,
          settledAt: now(),
        });
        await opts.disableMessage(ref.channelId, ref.messageId, ref.contentHeader ?? "", settledEmbed);
        return;
      }
      await opts.disableMessage(ref.channelId, ref.messageId, formatSettledPromptBody(ref.body, outcome));
    } catch (error) {
      log.debug("failed to disable mirrored prompt message", {
        channelId: ref.channelId,
        messageId: ref.messageId,
        outcome,
        error: String(error),
      });
    }
  }

  async function attachMessage(key: string, ref: MirroredPromptMessageRef): Promise<void> {
    const entry = entries.get(key);
    if (!entry) {
      // Entry was already settled and evicted (or tracker disposed) while this send was in flight:
      // delete #ask-user mirrors or disable controls immediately so delayed messages never stay interactive.
      await settleRef(ref, "cancelled");
      return;
    }
    entry.messages.push(ref);
    messageToKey.set(ref.messageId, key);
    // Prompt was resolved while this send was still in flight: immediately settle stale mirror/controls
    // while still honoring any in-flight interaction ack barrier retained on the entry.
    if (entry.settled !== null) {
      await settleRef(ref, entry.settled, entry.waitBeforeDelete);
    }
  }

  function lookupByMessageId(messageId: string | null | undefined): { key: string; sessionId: string; promptId: string } | null {
    if (!messageId) return null;
    const key = messageToKey.get(messageId);
    if (!key) return null;
    const entry = entries.get(key);
    if (!entry || entry.settled !== null) return null;
    return { key: entry.key, sessionId: entry.sessionId, promptId: entry.promptId };
  }

  function lookupByPromptId(promptId: string, preferredSessionId?: string | null): { key: string; sessionId: string; promptId: string } | null {
    const active = [...entries.values()].filter((e) => e.settled === null && e.promptId === promptId);
    if (active.length === 0) return null;
    if (preferredSessionId) {
      const preferred = active.find((e) => e.sessionId === preferredSessionId);
      if (preferred) return { key: preferred.key, sessionId: preferred.sessionId, promptId: preferred.promptId };
    }
    if (active.length === 1) {
      const only = active[0]!;
      return { key: only.key, sessionId: only.sessionId, promptId: only.promptId };
    }
    return null;
  }

  async function settle(
    key: string,
    outcome: PromptResolutionOutcome,
    settleOpts: {
      skipChannelId?: string | null;
      skipMessageId?: string | null;
      waitBeforeDelete?: Promise<unknown> | null;
    } = {},
  ): Promise<boolean> {
    const entry = entries.get(key);
    if (!entry || entry.settled !== null) return false;
    entry.settled = outcome;
    const wait = settleOpts.waitBeforeDelete ?? null;
    entry.waitBeforeDelete = wait;
    if (wait) {
      void wait.catch(() => {}).finally(() => {
        if (entry.waitBeforeDelete === wait) entry.waitBeforeDelete = null;
      });
    }
    if (entry.timer) {
      cancelTimer(entry.timer);
      entry.timer = null;
    }
    const targets = entry.messages.filter(
      (ref) => !(settleOpts.skipMessageId && ref.messageId === settleOpts.skipMessageId && (!settleOpts.skipChannelId || ref.channelId === settleOpts.skipChannelId)),
    );
    await Promise.all(targets.map((ref) => settleRef(ref, outcome, settleOpts.waitBeforeDelete)));
    pruneSettled();
    return true;
  }

  async function settleForSession(
    sessionId: string,
    promptId: string | null | undefined,
    outcome: PromptResolutionOutcome,
  ): Promise<number> {
    const matching = [...entries.values()].filter(
      (e) => e.settled === null && e.sessionId === sessionId && (!promptId || e.promptId === promptId),
    );
    let count = 0;
    for (const entry of matching) {
      if (await settle(entry.key, outcome)) count += 1;
    }
    return count;
  }

  function dispose(): void {
    disposed = true;
    for (const entry of entries.values()) {
      if (entry.timer) {
        cancelTimer(entry.timer);
        entry.timer = null;
      }
    }
  }

  return {
    register,
    attachMessage,
    lookupByMessageId,
    lookupByPromptId,
    settle,
    settleForSession,
    dispose,
  };
}

/**
 * Plan oldest-first pruning of Pi-managed archived channels before adding `neededSlots`
 * channel(s) to a category capped at `maxPerCategory` (Discord's hard limit is 50).
 * Never prunes channels that do not carry a `pi-session:` topic, `#ask-user`, `#pr-ready`, or a live session.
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
      if (isAskChannelTopic(ch.topic) || isPrChannelTopic(ch.topic)) return false;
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
  /** Optional explicit `#ask-user` channel override (`DISCORD_ASK_CHANNEL_ID`). */
  askChannelId?: string | null;
  /** Optional explicit `#pr-ready` channel override (`DISCORD_PR_CHANNEL_ID`). */
  prChannelId?: string | null;
  /** Enable automatic `#pr-ready` channel management (default true in guild mode). */
  prAlertsEnabled?: boolean;
  cleanupMode: DiscordChannelCleanup;
  allowedUsers: ReadonlySet<string>;
  allowAll: boolean;
  getBotUserId: () => string | null;
  listGuildChannels: () => Promise<GuildChannelRecord[]>;
  createCategory: (name: string, reason: string) => Promise<GuildChannelRecord>;
  createTextChannel: (opts: {
    name: string;
    parentId: string | null;
    position?: number;
    topic: string;
    permissionOverwrites?: PermissionOverwriteSpec[];
    reason: string;
  }) => Promise<GuildChannelRecord>;
  moveChannelToCategory: (channelId: string, parentId: string | null, reason: string) => Promise<void>;
  /** Reposition a channel inside its category (e.g. `position: 0` for main sessions above peers). */
  setChannelPosition?: (channelId: string, position: number, reason: string) => Promise<void>;
  /** Rename a channel (guarded by Discord's 2-renames-per-10-min rate limit). */
  renameChannel?: (channelId: string, name: string, reason: string) => Promise<void>;
  /** Check whether a text channel already contains at least one message (prevents duplicate backfill on restart). */
  hasChannelMessages?: (channelId: string) => Promise<boolean>;
  /** Read the most recent user/assistant conversation turns from PiDash's in-memory session viewState. */
  getRecentSessionMessages?: (sessionId: string, limit: number) => SessionBackfillTurn[];
  /** Send a notification-suppressed message (for silent session header & history backfill). Return false on failure. */
  sendSilentChannelMessage?: (channelId: string, text: string) => Promise<boolean | void>;
  /** Send the status-only pinned Session Header Card embed; returns the sent message ID or null (#1828). */
  sendHeaderCard?: (channelId: string, card: SessionHeaderCardPayload) => Promise<string | null>;
  /** Edit an existing Session Header Card in place (#1828). */
  editHeaderCard?: (
    channelId: string,
    messageId: string,
    card: SessionHeaderCardPayload,
  ) => Promise<"ok" | "not_found" | "error">;
  /** Pin a message in a channel (fail-soft if missing Pin Messages; skips if already pinned) (#1828). */
  pinChannelMessage?: (channelId: string, messageId: string) => Promise<boolean | void>;
  /** Debounce delay in ms before editing a Session Header Card in place (default 2500ms). */
  headerUpdateDebounceMs?: number;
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
  initialAskChannel?: PersistedGuildAskChannel | null;
  onAskChannelChanged?: (askChannel: PersistedGuildAskChannel | null) => void;
  initialPrChannel?: PersistedGuildPrChannel | null;
  onPrChannelChanged?: (prChannel: PersistedGuildPrChannel | null) => void;
  /** `channelGone`: the channel was deleted in Discord, which says nothing about the session itself. */
  onChannelBound?: (sessionId: string, channelId: string | null, channelGone?: boolean) => void;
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
  ensureAskChannel(): Promise<PersistedGuildAskChannel | null>;
  getAskChannelId(): string | null;
  isAskChannel(channelId: string): boolean;
  ensurePrChannel(): Promise<PersistedGuildPrChannel | null>;
  getPrChannelId(): string | null;
  isPrChannel(channelId: string): boolean;
  getSessionMeta(sessionId: string): { channelId: string; channelName: string; projectName: string | null } | null;
  ensureSubagentThread(subagent: GuildSubagentDescriptor): Promise<DiscordMappedSubagentView | null>;
  forwardSubagentProgress(sessionId: string, line: string): Promise<void>;
  onSubagentRemoved(sessionId: string, summary?: string | null): Promise<void>;
  isSubagentThread(channelId: string): boolean;
  reconcileActiveSessions(
    sessions: ReadonlyArray<GuildSessionDescriptor>,
    subagents?: ReadonlyArray<GuildSubagentDescriptor>,
  ): Promise<void>;
  /** Creates the channel of a new session once it has stayed for a few seconds. */
  onSessionConnected(session: GuildSessionDescriptor): void;
  onSessionDisconnected(sessionId: string): void;
  /** Schedule a debounced in-place update of the session's pinned header card (no-op when unchanged) (#1828). */
  updateSessionHeaderCard(
    session: GuildSessionDescriptor,
    opts?: { ended?: boolean; immediate?: boolean },
  ): Promise<void>;
  cleanupArchived(): Promise<CleanupArchivedResult>;
  sessionIdForChannel(channelId: string): string | null;
  channelIdForSession(sessionId: string): string | null;
  hasActiveChannel(sessionId: string): boolean;
  /** Forget a session channel that no longer exists in Discord. True when a session was mapped to it. */
  onChannelGone(channelId: string): boolean;
  getMappings(): Record<string, PersistedGuildChannel>;
  getStatusSnapshot(): DiscordGuildStatusSnapshot;
  dispose(): void;
}

export function createGuildChannelManager(port: GuildChannelPort): GuildChannelManager {
  const log = port.log ?? defaultLog;
  const now = () => (port.now ? port.now() : Date.now());
  const graceMs = port.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
  const headerDebounceMs = port.headerUpdateDebounceMs ?? DEFAULT_HEADER_UPDATE_DEBOUNCE_MS;
  const maxPerCategory = port.maxChannelsPerCategory ?? DISCORD_CATEGORY_CHANNEL_LIMIT;
  const scheduleTimer = port.setTimer ?? ((fn, ms) => {
    const handle = setTimeout(fn, ms);
    if (typeof (handle as any)?.unref === "function") (handle as any).unref();
    return handle;
  });
  const cancelTimer = port.clearTimer ?? ((handle) => clearTimeout(handle));

  const explicitCategoryId: string | null = port.activeCategoryId ?? null;
  const explicitAskChannelId: string | null = port.askChannelId ?? null;
  const explicitPrChannelId: string | null = port.prChannelId ?? null;
  const prAlertsEnabled = port.prAlertsEnabled !== false;
  let resolvedActiveCategoryId: string | null = explicitCategoryId;
  let resolvedArchiveCategoryId: string | null = port.archiveCategoryId ?? null;
  let resolvedAskChannel: PersistedGuildAskChannel | null =
    port.initialAskChannel && port.initialAskChannel.guildId === port.guildId
      ? { ...port.initialAskChannel }
      : null;
  let askChannelInFlight: Promise<PersistedGuildAskChannel | null> | null = null;
  let resolvedPrChannel: PersistedGuildPrChannel | null =
    port.initialPrChannel && port.initialPrChannel.guildId === port.guildId
      ? { ...port.initialPrChannel }
      : null;
  let prChannelInFlight: Promise<PersistedGuildPrChannel | null> | null = null;
  let disposed = false;

  const mappings = new Map<string, PersistedGuildChannel>();
  const channelToSession = new Map<string, string>();
  /** Channels Discord reported deleted. Ids are never reused, so an ensure that already picked one must not bind it. */
  const goneChannelIds = new Set<string>();
  const subagentsMap = new Map<string, DiscordMappedSubagentView>();
  const subagentThreadIds = new Map<string, string>();
  const subagentInFlight = new Map<string, Promise<DiscordMappedSubagentView | null>>();
  const subagentRemoving = new Map<string, Promise<void>>();
  const subagentGen = new Map<string, number>();
  const pendingSubagents = new Map<string, GuildSubagentDescriptor>();
  let threadPermissionDenied = false;
  const autoCreatedCategoryIds = new Set<string>();
  const migratedFromCategoryIds = new Set<string>();
  const backfilledChannels = new Set<string>();
  const backfillInFlight = new Set<string>();
  const partialBackfillProgress = new Map<string, { headerSent: boolean; chunks: string[]; sentChunks: number }>();
  const renameHistory = new Map<string, number[]>();
  const inFlight = new Map<string, Promise<PersistedGuildChannel | null>>();
  const latestDescriptors = new Map<string, GuildSessionDescriptor>();
  const pendingRefresh = new Set<string>();
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const newSessionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const headerDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastHeaderFingerprint = new Map<string, string>();
  const pendingHeaderCard = new Map<string, { channelId: string; card: SessionHeaderCardPayload; fingerprint: string }>();
  const pinEnsuredHeaders = new Set<string>();
  const pinInFlightHeaders = new Set<string>();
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
      clearHeaderDebounce(sessionId);
      lastHeaderFingerprint.delete(sessionId);
    }
    const merged: PersistedGuildChannel = { ...entry };
    if (previous && previous.channelId === entry.channelId && entry.headerMessageId === undefined && previous.headerMessageId) {
      merged.headerMessageId = previous.headerMessageId;
    } else if (merged.headerMessageId === null) {
      delete merged.headerMessageId;
    }
    mappings.set(sessionId, merged);
    channelToSession.set(merged.channelId, sessionId);
    port.onChannelBound?.(sessionId, merged.status === "active" ? merged.channelId : null);
    port.onMappingsChanged?.(snapshotMappings());
  }

  function removeMapping(sessionId: string, channelGone = false): void {
    const previous = mappings.get(sessionId);
    if (!previous) return;
    clearHeaderDebounce(sessionId);
    lastHeaderFingerprint.delete(sessionId);
    mappings.delete(sessionId);
    if (channelToSession.get(previous.channelId) === sessionId) {
      channelToSession.delete(previous.channelId);
    }
    port.onChannelBound?.(sessionId, null, channelGone);
    port.onMappingsChanged?.(snapshotMappings());
  }

  function onChannelGone(channelId: string): boolean {
    if (!channelId) return false;
    goneChannelIds.add(channelId);
    const sessionId = channelToSession.get(channelId);
    if (sessionId === undefined) return false;
    removeMapping(sessionId, true);
    log.info("session channel no longer exists in Discord; dropped its mapping", { sessionId, channelId });
    return true;
  }

  function clearHeaderDebounce(sessionId: string): void {
    const handle = headerDebounceTimers.get(sessionId);
    if (handle !== undefined) {
      cancelTimer(handle);
      headerDebounceTimers.delete(sessionId);
    }
    pendingHeaderCard.delete(sessionId);
  }

  function buildHeaderPayload(
    session: GuildSessionDescriptor,
    projectName: string,
    ended = false,
  ): { card: SessionHeaderCardPayload; fingerprint: string } {
    const state: SessionHeaderState = ended ? "ended" : session.working ? "busy" : "idle";
    const fingerprint = sessionHeaderFingerprint({
      projectName,
      state,
      gitBranch: session.gitBranch,
      model: session.model,
      cwd: session.cwd,
      contextPercent: session.contextPercent,
      openTasks: session.openTasks,
      supervisedPeer: session.supervisedPeer,
      comsName: session.comsName,
      remote: session.remote,
      machine: session.machine,
      startedAt: session.startedAt,
    });
    const embed = buildSessionHeaderEmbed({
      projectName,
      state,
      gitBranch: session.gitBranch,
      model: session.model,
      cwd: session.cwd,
      contextPercent: session.contextPercent,
      openTasks: session.openTasks,
      supervisedPeer: session.supervisedPeer,
      comsName: session.comsName,
      remote: session.remote,
      machine: session.machine,
      startedAt: session.startedAt,
      updatedAt: now(),
    });
    return {
      card: {
        sessionId: session.sessionId,
        projectName,
        state,
        embed,
        working: !ended && session.working === true,
        ended,
      },
      fingerprint,
    };
  }

  async function ensureHeaderCardPinned(sessionId: string, channelId: string, messageId: string): Promise<void> {
    if (!port.pinChannelMessage) return;
    const pinKey = `${channelId}:${messageId}`;
    if (pinEnsuredHeaders.has(pinKey) || pinInFlightHeaders.has(pinKey)) return;
    pinInFlightHeaders.add(pinKey);
    try {
      const pinned = await port.pinChannelMessage(channelId, messageId);
      if (pinned !== false) {
        pinEnsuredHeaders.add(pinKey);
      }
    } catch (pinError) {
      log.warn("failed to pin session header card (missing Pin Messages?)", {
        channelId,
        messageId,
        sessionId,
        error: String(pinError),
      });
    } finally {
      pinInFlightHeaders.delete(pinKey);
    }
  }

  async function postAndPinHeaderCard(
    channelId: string,
    session: GuildSessionDescriptor,
    projectName: string,
    ended = false,
  ): Promise<string | null> {
    if (!port.sendHeaderCard) return null;
    const latestBeforeSend = latestDescriptors.get(session.sessionId) ?? session;
    const { card, fingerprint } = buildHeaderPayload(latestBeforeSend, projectName, ended);
    let msgId: string | null;
    try {
      msgId = await port.sendHeaderCard(channelId, card);
    } catch (error) {
      log.warn("failed to post session header card embed", {
        channelId,
        sessionId: session.sessionId,
        error: String(error),
      });
      return null;
    }
    if (!msgId) return null;

    lastHeaderFingerprint.set(session.sessionId, fingerprint);
    const mapping = mappings.get(session.sessionId);
    if (mapping && mapping.channelId === channelId) {
      mapping.headerMessageId = msgId;
      port.onMappingsChanged?.(snapshotMappings());
    }
    await ensureHeaderCardPinned(session.sessionId, channelId, msgId);
    // If session state updated while the initial card send was in flight, schedule a debounced sync.
    const latestAfterSend = latestDescriptors.get(session.sessionId);
    if (latestAfterSend && !ended && port.editHeaderCard) {
      const afterFp = buildHeaderPayload(latestAfterSend, projectName, false).fingerprint;
      if (afterFp !== fingerprint) {
        void updateSessionHeaderCard(latestAfterSend);
      }
    }
    return msgId;
  }

  async function flushHeaderCardUpdate(sessionId: string): Promise<void> {
    if (disposed || !port.editHeaderCard) return;
    const pending = pendingHeaderCard.get(sessionId);
    if (!pending) return;
    pendingHeaderCard.delete(sessionId);
    const mapping = mappings.get(sessionId);
    if (!mapping || mapping.channelId !== pending.channelId || !mapping.headerMessageId) return;
    const messageId = mapping.headerMessageId;
    try {
      const outcome = await port.editHeaderCard(mapping.channelId, messageId, pending.card);
      if (outcome === "ok") {
        lastHeaderFingerprint.set(sessionId, pending.fingerprint);
      } else if (outcome === "not_found") {
        const latest = mappings.get(sessionId);
        if (latest && latest.channelId === mapping.channelId && latest.headerMessageId === messageId) {
          delete latest.headerMessageId;
          lastHeaderFingerprint.delete(sessionId);
          port.onMappingsChanged?.(snapshotMappings());
          log.warn("pinned session header card not found; cleared headerMessageId", {
            sessionId,
            channelId: mapping.channelId,
            messageId,
          });
          if (!pending.card.ended && port.sendHeaderCard && latest.status === "active") {
            const desc = latestDescriptors.get(sessionId) ?? {
              sessionId,
              cwd: latest.cwd ?? null,
              working: pending.card.working,
            };
            await postAndPinHeaderCard(latest.channelId, desc, latest.projectName ?? deriveProjectName(desc), false);
          }
        }
      }
    } catch (error) {
      log.warn("failed to edit session header card", {
        sessionId,
        channelId: mapping.channelId,
        messageId,
        error: String(error),
      });
    }
  }

  async function updateSessionHeaderCard(
    session: GuildSessionDescriptor,
    opts: { ended?: boolean; immediate?: boolean } = {},
  ): Promise<void> {
    if (disposed) return;
    const known = latestDescriptors.get(session.sessionId);
    if (!opts.ended && known && mappings.get(session.sessionId)?.status === "active" && remoteTag(known) !== remoteTag(session)) {
      void ensureSessionChannel(session); // It decides the category.
    }
    // Always retain the latest descriptor even while channel creation/backfill is still in flight.
    if (!opts.ended) {
      latestDescriptors.set(session.sessionId, session);
    }
    if (!port.editHeaderCard) return;
    const mapping = mappings.get(session.sessionId);
    if (!mapping || !mapping.headerMessageId) return;
    if (mapping.status === "archived" && !opts.ended) return;

    const projectName = mapping.projectName ?? deriveProjectName(session);
    const { card, fingerprint } = buildHeaderPayload(session, projectName, opts.ended === true);
    if (fingerprint === lastHeaderFingerprint.get(session.sessionId)) {
      // Returned to the last published state before the debounce timer fired — cancel any superseded pending edit.
      clearHeaderDebounce(session.sessionId);
      return;
    }

    pendingHeaderCard.set(session.sessionId, {
      channelId: mapping.channelId,
      card,
      fingerprint,
    });

    if (opts.immediate === true || headerDebounceMs <= 0) {
      const existingTimer = headerDebounceTimers.get(session.sessionId);
      if (existingTimer !== undefined) {
        cancelTimer(existingTimer);
        headerDebounceTimers.delete(session.sessionId);
      }
      await flushHeaderCardUpdate(session.sessionId);
      return;
    }

    if (headerDebounceTimers.has(session.sessionId)) return;
    const handle = scheduleTimer(() => {
      headerDebounceTimers.delete(session.sessionId);
      void flushHeaderCardUpdate(session.sessionId);
    }, headerDebounceMs);
    headerDebounceTimers.set(session.sessionId, handle);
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
   * - Otherwise create/reuse one collapsible Discord category per project, and a second one for its remote sessions.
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

  function computeDesiredBaseName(session: GuildSessionDescriptor, projectName: string, parent: GuildChannelRecord | undefined): string {
    const base = deriveSessionChannelBaseName(session, projectName);
    // The category says it. Anywhere else (one fixed category for all sessions, a full category) the name has to.
    if (!session.remote || parent?.name.endsWith(REMOTE_CATEGORY_MARK)) return base;
    const mark = sanitizeChannelSlug(`remote-${session.machine ?? ""}`).slice(0, 40);
    return sanitizeChannelSlug(`${base.slice(0, DISCORD_CHANNEL_NAME_LIMIT - mark.length - 1)}-${mark}`);
  }

  async function backfillChannelIfEmpty(
    channelId: string,
    session: GuildSessionDescriptor,
    projectName: string,
    isNewlyCreated: boolean,
  ): Promise<string | null> {
    if (!port.sendSilentChannelMessage && !port.sendHeaderCard) return null;
    if (backfilledChannels.has(channelId) || backfillInFlight.has(channelId)) return null;

    backfillInFlight.add(channelId);
    let postedHeaderMessageId: string | null = null;
    try {
      const priorProgress = partialBackfillProgress.get(channelId);
      if (!isNewlyCreated && !priorProgress) {
        if (!port.hasChannelMessages) return null;
        let hasMessages = true;
        try {
          hasMessages = await port.hasChannelMessages(channelId);
        } catch (error) {
          log.debug("skipping backfill: could not check existing channel messages", {
            channelId,
            sessionId: session.sessionId,
            error: String(error),
          });
          return null;
        }
        if (hasMessages) {
          backfilledChannels.add(channelId);
          return null;
        }
      }

      const recent = priorProgress ? [] : (port.getRecentSessionMessages?.(session.sessionId, 10) ?? []);
      const progress = priorProgress ?? {
        headerSent: false,
        chunks: formatBackfillMessages(recent, 10),
        sentChunks: 0,
      };
      let allSucceeded = true;
      if (!progress.headerSent) {
        if (port.sendHeaderCard) {
          const msgId = await postAndPinHeaderCard(channelId, session, projectName, false);
          if (!msgId) {
            allSucceeded = false;
          } else {
            progress.headerSent = true;
            postedHeaderMessageId = msgId;
          }
        } else if (port.sendSilentChannelMessage) {
          const header = formatSessionHeaderCard(latestDescriptors.get(session.sessionId) ?? session, projectName);
          try {
            const res = await port.sendSilentChannelMessage(channelId, header);
            if (res === false) allSucceeded = false;
            else progress.headerSent = true;
          } catch (error) {
            allSucceeded = false;
            log.debug("failed to post session header card", { channelId, sessionId: session.sessionId, error: String(error) });
          }
        }
      }

      if (allSucceeded && port.sendSilentChannelMessage) {
        for (let i = progress.sentChunks; i < progress.chunks.length; i++) {
          const chunk = progress.chunks[i]!;
          try {
            const res = await port.sendSilentChannelMessage(channelId, chunk);
            if (res === false) {
              allSucceeded = false;
              break;
            }
            progress.sentChunks = i + 1;
          } catch (error) {
            allSucceeded = false;
            log.debug("failed to post backfill chunk", { channelId, sessionId: session.sessionId, error: String(error) });
            break;
          }
        }
      }

      if (allSucceeded) {
        partialBackfillProgress.delete(channelId);
        backfilledChannels.add(channelId);
      } else if (progress.headerSent || progress.sentChunks > 0) {
        partialBackfillProgress.set(channelId, progress);
      }
      log.debug("backfilled empty session channel", {
        channelId,
        sessionId: session.sessionId,
        turns: recent.length,
        chunks: progress.chunks.length,
        completed: allSucceeded,
      });
      return postedHeaderMessageId;
    } finally {
      backfillInFlight.delete(channelId);
    }
  }

  function isProtectedAskChannel(ch: Pick<GuildChannelRecord, "id" | "topic">): boolean {
    if (explicitAskChannelId && ch.id === explicitAskChannelId) return true;
    if (resolvedAskChannel && ch.id === resolvedAskChannel.channelId) return true;
    return isAskChannelTopic(ch.topic);
  }

  function isProtectedPrChannel(ch: Pick<GuildChannelRecord, "id" | "topic">): boolean {
    if (explicitPrChannelId && ch.id === explicitPrChannelId) return true;
    if (resolvedPrChannel && ch.id === resolvedPrChannel.channelId) return true;
    return isPrChannelTopic(ch.topic);
  }

  function isProtectedSpecialChannel(ch: Pick<GuildChannelRecord, "id" | "topic">): boolean {
    return isProtectedAskChannel(ch) || isProtectedPrChannel(ch);
  }

  async function ensureAskChannel(): Promise<PersistedGuildAskChannel | null> {
    if (disposed) return null;
    if (askChannelInFlight) return askChannelInFlight;

    const work = enqueueGuildOp(async (): Promise<PersistedGuildAskChannel | null> => {
      if (disposed) return null;
      let channels: GuildChannelRecord[];
      try {
        channels = await port.listGuildChannels();
      } catch (error) {
        log.error("failed to list guild channels while ensuring #ask-user", { guildId: port.guildId, error: String(error) });
        return resolvedAskChannel ? { ...resolvedAskChannel } : null;
      }

      const overwrites = buildPrivateChannelOverwrites({
        guildId: port.guildId,
        botUserId: port.getBotUserId(),
        allowedUsers: port.allowedUsers,
        allowAll: port.allowAll,
      });

      // Priority 1: explicit DISCORD_ASK_CHANNEL_ID override
      let existing: GuildChannelRecord | undefined;
      if (explicitAskChannelId) {
        existing = channels.find((ch) => ch.id === explicitAskChannelId && ch.type === "text");
        if (!existing) {
          log.warn("configured DISCORD_ASK_CHANNEL_ID not found; falling back to auto-managed #ask-user", {
            configuredId: explicitAskChannelId,
          });
        }
      }
      // Priority 2: persisted ask channel id (as long as it still exists and is not a pi-session or #pr-ready channel)
      if (!existing && resolvedAskChannel) {
        const candidate = channels.find((ch) => ch.id === resolvedAskChannel!.channelId && ch.type === "text");
        if (candidate && !parseSessionTopic(candidate.topic) && !isProtectedPrChannel(candidate)) {
          existing = candidate;
        }
      }
      // Priority 3: guild text channel carrying topic marker `pi-ask-user` (never in archive category)
      if (!existing) {
        existing = channels.find(
          (ch) =>
            ch.type === "text" &&
            isAskChannelTopic(ch.topic) &&
            (!resolvedArchiveCategoryId || ch.parentId !== resolvedArchiveCategoryId),
        );
      }

      if (existing) {
        if (overwrites.length > 0 && port.applyChannelOverwrites) {
          try {
            await port.applyChannelOverwrites(existing.id, overwrites, "enforce pi #ask-user privacy");
          } catch (error) {
            if (isPermissionOverwriteError(error)) {
              log.warn("#ask-user overwrite enforcement failed (missing ManageRoles?); channel inherits server visibility", {
                channelId: existing.id,
                error: String(error),
              });
            } else {
              log.warn("failed to re-apply channel overwrites on #ask-user", {
                channelId: existing.id,
                error: String(error),
              });
            }
          }
        }
        // Only write default topic on auto-managed channels missing the marker; keep custom topic on explicit override.
        if (existing.id !== explicitAskChannelId && !isAskChannelTopic(existing.topic) && port.setChannelTopic) {
          await port.setChannelTopic(existing.id, DEFAULT_ASK_CHANNEL_TOPIC).catch((error: unknown) => {
            log.warn("failed to set #ask-user topic", { channelId: existing!.id, error: String(error) });
          });
        }
        // Pin #ask-user at position 0 at the top of the server (only when out of order).
        if (existing.parentId === null && existing.position !== 0 && port.setChannelPosition) {
          await port.setChannelPosition(existing.id, 0, "pin #ask-user at top of server").catch((error: unknown) => {
            log.debug("failed to pin #ask-user at position 0", { channelId: existing!.id, error: String(error) });
          });
          existing.position = 0;
        }
        resolvedAskChannel = {
          channelId: existing.id,
          channelName: existing.name,
          guildId: port.guildId,
          updatedAt: now(),
        };
        port.onAskChannelChanged?.({ ...resolvedAskChannel });
        log.debug("reused dedicated #ask-user channel", {
          channelId: existing.id,
          channelName: existing.name,
        });
        return { ...resolvedAskChannel };
      }

      let created: GuildChannelRecord;
      try {
        created = await port.createTextChannel({
          name: DEFAULT_ASK_CHANNEL_NAME,
          parentId: null,
          position: 0,
          topic: DEFAULT_ASK_CHANNEL_TOPIC,
          permissionOverwrites: overwrites.length > 0 ? overwrites : undefined,
          reason: "pi dedicated #ask-user interactive prompts channel",
        });
      } catch (error) {
        if (overwrites.length > 0 && isPermissionOverwriteError(error)) {
          log.warn("#ask-user creation with private overwrites failed; retrying without overwrites (inherits server visibility)", {
            error: String(error),
          });
          try {
            created = await port.createTextChannel({
              name: DEFAULT_ASK_CHANNEL_NAME,
              parentId: null,
              position: 0,
              topic: DEFAULT_ASK_CHANNEL_TOPIC,
              reason: "pi dedicated #ask-user interactive prompts channel",
            });
          } catch (retryError) {
            log.error("#ask-user creation failed after overwrite fallback", { error: String(retryError) });
            return null;
          }
        } else {
          log.error("#ask-user creation failed", { error: String(error) });
          return null;
        }
      }
      if (created.position !== 0 && port.setChannelPosition) {
        await port.setChannelPosition(created.id, 0, "pin #ask-user at top of server").catch((error: unknown) => {
          log.debug("failed to pin new #ask-user at position 0", { channelId: created.id, error: String(error) });
        });
      }

      resolvedAskChannel = {
        channelId: created.id,
        channelName: created.name,
        guildId: port.guildId,
        updatedAt: now(),
      };
      port.onAskChannelChanged?.({ ...resolvedAskChannel });
      log.info("created dedicated #ask-user channel", {
        channelId: created.id,
        channelName: created.name,
        privateOverwrites: overwrites.length > 0,
      });
      return { ...resolvedAskChannel };
    }).finally(() => {
      askChannelInFlight = null;
    });

    askChannelInFlight = work;
    return work;
  }

  function getAskChannelId(): string | null {
    return resolvedAskChannel?.channelId ?? explicitAskChannelId ?? null;
  }

  function isAskChannel(channelId: string): boolean {
    if (!channelId) return false;
    if (resolvedAskChannel && resolvedAskChannel.channelId === channelId) return true;
    if (explicitAskChannelId && explicitAskChannelId === channelId) return true;
    return false;
  }

  async function ensurePrChannel(): Promise<PersistedGuildPrChannel | null> {
    if (disposed || !prAlertsEnabled) return null;
    if (prChannelInFlight) return prChannelInFlight;

    const work = enqueueGuildOp(async (): Promise<PersistedGuildPrChannel | null> => {
      if (disposed || !prAlertsEnabled) return null;
      let channels: GuildChannelRecord[];
      try {
        channels = await port.listGuildChannels();
      } catch (error) {
        log.error("failed to list guild channels while ensuring #pr-ready", { guildId: port.guildId, error: String(error) });
        return resolvedPrChannel ? { ...resolvedPrChannel } : null;
      }

      const overwrites = buildPrivateChannelOverwrites({
        guildId: port.guildId,
        botUserId: port.getBotUserId(),
        allowedUsers: port.allowedUsers,
        allowAll: port.allowAll,
      });

      // Priority 1: explicit DISCORD_PR_CHANNEL_ID override (never hijacking a pi-session channel or #ask-user)
      let existing: GuildChannelRecord | undefined;
      if (explicitPrChannelId) {
        const candidate = channels.find((ch) => ch.id === explicitPrChannelId && ch.type === "text");
        if (!candidate) {
          log.warn("configured DISCORD_PR_CHANNEL_ID not found; falling back to auto-managed #pr-ready", {
            configuredId: explicitPrChannelId,
          });
        } else if (parseSessionTopic(candidate.topic) || isProtectedAskChannel(candidate)) {
          log.warn("configured DISCORD_PR_CHANNEL_ID points to a session or #ask-user channel; ignoring override and falling back to auto-managed #pr-ready", {
            configuredId: explicitPrChannelId,
            channelName: candidate.name,
          });
        } else {
          existing = candidate;
        }
      }
      // Priority 2: persisted #pr-ready channel id (never reusing a pi-session or #ask-user channel)
      if (!existing && resolvedPrChannel) {
        const candidate = channels.find((ch) => ch.id === resolvedPrChannel!.channelId && ch.type === "text");
        if (candidate && !parseSessionTopic(candidate.topic) && !isProtectedAskChannel(candidate)) {
          existing = candidate;
        }
      }
      // Priority 3: guild text channel carrying topic marker `pi-pr-ready` (never in archive category)
      if (!existing) {
        existing = channels.find(
          (ch) =>
            ch.type === "text" &&
            isPrChannelTopic(ch.topic) &&
            (!resolvedArchiveCategoryId || ch.parentId !== resolvedArchiveCategoryId),
        );
      }

      if (existing) {
        if (overwrites.length > 0 && port.applyChannelOverwrites) {
          try {
            await port.applyChannelOverwrites(existing.id, overwrites, "enforce pi #pr-ready privacy");
          } catch (error) {
            if (isPermissionOverwriteError(error)) {
              log.warn("#pr-ready overwrite enforcement failed (missing ManageRoles?); channel inherits server visibility", {
                channelId: existing.id,
                error: String(error),
              });
            } else {
              log.warn("failed to re-apply channel overwrites on #pr-ready", {
                channelId: existing.id,
                error: String(error),
              });
            }
          }
        }
        // Only write default topic on auto-managed channels missing the marker; preserve custom topic on explicit override.
        if (existing.id !== explicitPrChannelId && !isPrChannelTopic(existing.topic) && port.setChannelTopic) {
          await port.setChannelTopic(existing.id, DEFAULT_PR_CHANNEL_TOPIC).catch((error: unknown) => {
            log.warn("failed to set #pr-ready topic", { channelId: existing!.id, error: String(error) });
          });
        }
        // Pin #pr-ready at position 1 right below #ask-user at the top of the server (only when out of order).
        if (existing.parentId === null && existing.position !== 1 && port.setChannelPosition) {
          await port.setChannelPosition(existing.id, 1, "pin #pr-ready below #ask-user at top of server").catch((error: unknown) => {
            log.debug("failed to pin #pr-ready at position 1", { channelId: existing!.id, error: String(error) });
          });
          existing.position = 1;
        }
        resolvedPrChannel = {
          channelId: existing.id,
          channelName: existing.name,
          guildId: port.guildId,
          updatedAt: now(),
        };
        port.onPrChannelChanged?.({ ...resolvedPrChannel });
        log.debug("reused dedicated #pr-ready channel", {
          channelId: existing.id,
          channelName: existing.name,
        });
        return { ...resolvedPrChannel };
      }

      let created: GuildChannelRecord;
      try {
        created = await port.createTextChannel({
          name: DEFAULT_PR_CHANNEL_NAME,
          parentId: null,
          position: 1,
          topic: DEFAULT_PR_CHANNEL_TOPIC,
          permissionOverwrites: overwrites.length > 0 ? overwrites : undefined,
          reason: "pi dedicated #pr-ready status page alerts channel",
        });
      } catch (error) {
        if (overwrites.length > 0 && isPermissionOverwriteError(error)) {
          log.warn("#pr-ready creation with private overwrites failed; retrying without overwrites (inherits server visibility)", {
            error: String(error),
          });
          try {
            created = await port.createTextChannel({
              name: DEFAULT_PR_CHANNEL_NAME,
              parentId: null,
              position: 1,
              topic: DEFAULT_PR_CHANNEL_TOPIC,
              reason: "pi dedicated #pr-ready status page alerts channel",
            });
          } catch (retryError) {
            log.error("#pr-ready creation failed after overwrite fallback", { error: String(retryError) });
            return null;
          }
        } else {
          log.error("#pr-ready creation failed", { error: String(error) });
          return null;
        }
      }
      if (created.position !== 1 && port.setChannelPosition) {
        await port.setChannelPosition(created.id, 1, "pin #pr-ready below #ask-user at top of server").catch((error: unknown) => {
          log.debug("failed to pin new #pr-ready at position 1", { channelId: created.id, error: String(error) });
        });
      }

      resolvedPrChannel = {
        channelId: created.id,
        channelName: created.name,
        guildId: port.guildId,
        updatedAt: now(),
      };
      port.onPrChannelChanged?.({ ...resolvedPrChannel });
      log.info("created dedicated #pr-ready channel", {
        channelId: created.id,
        channelName: created.name,
        privateOverwrites: overwrites.length > 0,
      });
      return { ...resolvedPrChannel };
    }).finally(() => {
      prChannelInFlight = null;
    });

    prChannelInFlight = work;
    return work;
  }

  function getPrChannelId(): string | null {
    if (!prAlertsEnabled) return null;
    return resolvedPrChannel?.channelId ?? explicitPrChannelId ?? null;
  }

  function isPrChannel(channelId: string): boolean {
    if (!channelId) return false;
    if (isAskChannel(channelId)) return false;
    if (resolvedPrChannel) return resolvedPrChannel.channelId === channelId;
    if (explicitPrChannelId && explicitPrChannelId === channelId && !channelToSession.has(channelId)) return true;
    return false;
  }

  function getSessionMeta(sessionId: string): { channelId: string; channelName: string; projectName: string | null } | null {
    const entry = mappings.get(sessionId);
    if (!entry) return null;
    return {
      channelId: entry.channelId,
      channelName: entry.channelName,
      projectName: entry.projectName ?? null,
    };
  }

  function isPeerOrWorktreeDescriptor(session: GuildSessionDescriptor | undefined, channelName: string, projectName: string | null): boolean {
    if (session?.supervisedPeer === true) return true;
    const normCwd = normalizePosixPath(session?.cwd);
    if (WORKTREE_SEGMENT_RE.test(normCwd)) return true;
    const coms = String(session?.comsName ?? "").trim();
    if (coms && projectName && coms.toLowerCase() !== projectName.toLowerCase()) return true;
    if (projectName && channelName.toLowerCase() !== sanitizeChannelSlug(projectName, "").toLowerCase()) return true;
    return false;
  }

  /**
   * Align Discord project category positions (alphabetical) and per-category channel positions
   * (main sessions first alphabetically, then worktrees/peers alphabetically), calling
   * `setChannelPosition` only when an item is actually out of order.
   */
  async function syncCategoryAndChannelOrdering(channels: GuildChannelRecord[]): Promise<void> {
    if (!port.setChannelPosition) return;
    const activeCatIds = new Set<string>();
    const activeChannelsByCat = new Map<string, Array<{ id: string; name: string; position?: number; isPeerOrWorktree: boolean }>>();

    for (const [sid, entry] of mappings.entries()) {
      if (entry.status !== "active" || !entry.categoryId) continue;
      const ch = channels.find((c) => c.id === entry.channelId && c.type === "text");
      if (!ch || ch.parentId !== entry.categoryId) continue;
      if (resolvedArchiveCategoryId && entry.categoryId === resolvedArchiveCategoryId) continue;
      activeCatIds.add(entry.categoryId);
      const list = activeChannelsByCat.get(entry.categoryId) ?? [];
      list.push({
        id: ch.id,
        name: ch.name,
        position: ch.position,
        isPeerOrWorktree: isPeerOrWorktreeDescriptor(latestDescriptors.get(sid), ch.name, entry.projectName ?? null),
      });
      activeChannelsByCat.set(entry.categoryId, list);
    }

    if (!explicitCategoryId && activeCatIds.size > 1) {
      const activeCategories = channels.filter((c) => c.type === "category" && activeCatIds.has(c.id));
      for (const update of planCategoryPositions(activeCategories)) {
        await port.setChannelPosition(update.channelId, update.position, "sort Pi project categories alphabetically").catch((error: unknown) => {
          log.debug("failed to reorder project category", { channelId: update.channelId, position: update.position, error: String(error) });
        });
      }
    }

    for (const [, list] of activeChannelsByCat) {
      if (list.length <= 1) continue;
      for (const update of planSessionChannelPositions(list)) {
        await port.setChannelPosition(update.channelId, update.position, "sort Pi sessions (main first, then peers alphabetically)").catch((error: unknown) => {
          log.debug("failed to reorder session channel", { channelId: update.channelId, position: update.position, error: String(error) });
        });
      }
    }
  }

  async function ensureSessionChannel(session: GuildSessionDescriptor): Promise<PersistedGuildChannel | null> {
    if (disposed) return null;
    if (session.subagentChild === true) {
      log.debug("skipping guild channel for subagent child", { sessionId: session.sessionId });
      return null;
    }
    const sessionId = String(session.sessionId ?? "").trim();
    if (!sessionId) return null;

    clearNewSessionTimer(sessionId);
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
        await ensureTargetCategory(session.remote ? `${projectName.slice(0, DISCORD_CHANNEL_NAME_LIMIT - REMOTE_CATEGORY_MARK.length)}${REMOTE_CATEGORY_MARK}` : projectName, channels);
      const expectedTopic = encodeSessionTopic(sessionId, session.cwd ?? null);
      const overwrites = buildPrivateChannelOverwrites({
        guildId: port.guildId,
        botUserId: port.getBotUserId(),
        allowedUsers: port.allowedUsers,
        allowAll: port.allowAll,
      });

      // Priority 1: match by channel topic (`pi-session:<sessionId>`), never matching `#ask-user` or `#pr-ready`.
      let existing = channels.find(
        (ch) => ch.type === "text" && !isProtectedSpecialChannel(ch) && parseSessionTopic(ch.topic)?.sessionId === sessionId,
      );
      // Priority 2: fall back to persisted channel id if it still exists and isn't owned by another session or a protected channel.
      if (!existing) {
        const stored = mappings.get(sessionId);
        if (stored && stored.guildId === port.guildId) {
          const candidate = channels.find((ch) => ch.id === stored.channelId && ch.type === "text" && !isProtectedSpecialChannel(ch));
          const parsedTopic = candidate ? parseSessionTopic(candidate.topic) : null;
          if (candidate && (!parsedTopic || parsedTopic.sessionId === sessionId)) {
            existing = candidate;
          }
        }
      }

      const desiredBaseName = (parentId: string | null | undefined) =>
        computeDesiredBaseName(session, projectName, channels.find((ch) => ch.type === "category" && ch.id === parentId));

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
        const desiredName = disambiguateChannelName(desiredBaseName(existing.parentId), sessionId, takenInCategory);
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

        // Keep main non-peer sessions pinned at position 0 above COMS peers inside their project category.
        if (session.supervisedPeer !== true && existing.position !== 0 && port.setChannelPosition) {
          await port.setChannelPosition(existing.id, 0, `pin main session ${projectName} first`).catch((error: unknown) => {
            log.debug("failed to pin main session channel at position 0", {
              sessionId,
              channelId: existing!.id,
              error: String(error),
            });
          });
          existing.position = 0;
        }

        const postedHeaderMessageId = await backfillChannelIfEmpty(existing.id, session, projectName, false);
        if (goneChannelIds.has(existing.id)) {
          log.info("session channel was deleted while it was being reused; looking for another one", { sessionId, channelId: existing.id });
          pendingRefresh.add(sessionId);
          return null;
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
          ...(postedHeaderMessageId ? { headerMessageId: postedHeaderMessageId } : {}),
          status: "active",
          updatedAt: now(),
        };
        setMapping(sessionId, updated);
        let persisted = mappings.get(sessionId) ?? updated;
        if (!persisted.headerMessageId && port.sendHeaderCard) {
          await postAndPinHeaderCard(existing.id, session, projectName, false);
          persisted = mappings.get(sessionId) ?? persisted;
        } else if (!postedHeaderMessageId && persisted.headerMessageId) {
          await ensureHeaderCardPinned(sessionId, existing.id, persisted.headerMessageId);
          if (port.editHeaderCard) {
            void updateSessionHeaderCard(latestDescriptors.get(sessionId) ?? session);
          }
        }
        log.debug("reused existing guild channel for session", {
          sessionId,
          channelId: existing.id,
          channelName: existing.name,
          projectName,
        });
        return persisted;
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
      const channelName = disambiguateChannelName(desiredBaseName(targetParentId), sessionId, takenNames);

      const desiredPosition = session.supervisedPeer !== true ? 0 : undefined;
      let created: GuildChannelRecord;
      try {
        created = await port.createTextChannel({
          name: channelName,
          parentId: targetParentId,
          ...(desiredPosition !== undefined ? { position: desiredPosition } : {}),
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
              ...(desiredPosition !== undefined ? { position: desiredPosition } : {}),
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

      if (desiredPosition === 0 && created.position !== 0 && port.setChannelPosition) {
        await port.setChannelPosition(created.id, 0, `pin main session ${projectName} first`).catch((error: unknown) => {
          log.debug("failed to set position 0 on new main session channel", {
            sessionId,
            channelId: created.id,
            error: String(error),
          });
        });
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
      channels.push(created);
      await syncCategoryAndChannelOrdering(channels);
      await backfillChannelIfEmpty(created.id, session, projectName, true);
      const storedRecord = mappings.get(sessionId) ?? record;
      log.info("created guild channel for session", {
        sessionId,
        channelId: created.id,
        channelName: created.name,
        projectName,
        parentId: targetParentId,
        privateOverwrites: overwrites.length > 0,
      });
      return storedRecord;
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
      if (isAskChannel(current.channelId) || isPrChannel(current.channelId)) {
        log.warn("refusing to archive or delete protected special channel", { sessionId, channelId: current.channelId });
        return;
      }
      if (explicitPrChannelId && !resolvedPrChannel && current.channelId === explicitPrChannelId) {
        const listed = await port.listGuildChannels().catch(() => null);
        const match = listed?.find((ch) => ch.id === current.channelId && ch.type === "text");
        if (!match || isPrChannelTopic(match.topic) || !parseSessionTopic(match.topic)) {
          log.warn("refusing to archive or delete protected #pr-ready channel", { sessionId, channelId: current.channelId });
          return;
        }
      }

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

  function clearNewSessionTimer(sessionId: string): void {
    const handle = newSessionTimers.get(sessionId);
    if (handle === undefined) return;
    cancelTimer(handle);
    newSessionTimers.delete(sessionId);
  }

  function onSessionConnected(session: GuildSessionDescriptor): void {
    const { sessionId } = session;
    if (disposed || session.subagentChild === true) return;
    if (mappings.has(sessionId) || inFlight.has(sessionId)) {
      void ensureSessionChannel(session);
      return;
    }
    latestDescriptors.set(sessionId, session);
    if (newSessionTimers.has(sessionId)) return;
    newSessionTimers.set(sessionId, scheduleTimer(() => {
      newSessionTimers.delete(sessionId);
      if (port.isSessionLive(sessionId)) void ensureSessionChannel(latestDescriptors.get(sessionId) ?? session);
    }, NEW_SESSION_CHANNEL_DELAY_MS));
  }

  function onSessionDisconnected(sessionId: string): void {
    if (disposed) return;
    clearNewSessionTimer(sessionId);
    if (inFlight.has(sessionId)) {
      disconnectedWhileInFlight.add(sessionId);
      return;
    }
    const current = mappings.get(sessionId);
    if (!current) return;
    if (current.status === "archived") return;

    const lastDesc = latestDescriptors.get(sessionId);
    if (current.headerMessageId && port.editHeaderCard) {
      void updateSessionHeaderCard(
        lastDesc ?? { sessionId, cwd: current.cwd ?? null, working: false },
        { ended: true },
      );
    }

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
    if (shouldSkipSubagentThread(subagent)) {
      log.debug("skipping Discord subagent thread for background/dream worker", {
        sessionId: subagent.sessionId,
        subagentAgent: subagent.subagentAgent ?? null,
        subagentName: subagent.subagentName ?? null,
      });
      return null;
    }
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

      // Reuse an existing active subagent thread in the same parent channel with the same name
      // (e.g. reconnect/reload under a new sessionId) instead of spawning duplicate threads.
      const normalizedThreadName = threadName.trim().toLowerCase();
      for (const [prevSid, prevEntry] of [...subagentsMap.entries()]) {
        if (
          prevSid !== sessionId &&
          prevEntry.status === "active" &&
          prevEntry.parentChannelId === parentChannelId &&
          prevEntry.threadId &&
          prevEntry.threadName.trim().toLowerCase() === normalizedThreadName &&
          !port.isSessionLive(prevSid)
        ) {
          subagentsMap.delete(prevSid);
          const reused: DiscordMappedSubagentView = {
            ...prevEntry,
            sessionId,
            parentSessionId,
          };
          subagentsMap.set(sessionId, reused);
          subagentThreadIds.set(prevEntry.threadId, sessionId);
          persistSubagents();
          log.info("reused existing active subagent thread on reconnect", {
            sessionId,
            previousSessionId: prevSid,
            parentChannelId,
            threadId: prevEntry.threadId,
            threadName,
          });
          return { ...reused };
        }
      }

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
        ...(prev && prev.channelId === ch.id && prev.headerMessageId ? { headerMessageId: prev.headerMessageId } : {}),
        status,
        updatedAt: now(),
      };
      mappings.set(parsed.sessionId, entry);
      channelToSession.set(ch.id, parsed.sessionId);
      port.onChannelBound?.(parsed.sessionId, status === "active" && liveIds.has(parsed.sessionId) ? ch.id : null);
    }
    port.onMappingsChanged?.(snapshotMappings());

    // Ensure the dedicated `#ask-user` and `#pr-ready` channels exist right on startup (cold-start parity).
    await ensureAskChannel();
    if (prAlertsEnabled) {
      await ensurePrChannel();
    }

    const sweepArchivedInDeleteMode = async (): Promise<void> => {
      if (port.cleanupMode !== "delete") return;
      const refreshed = await port.listGuildChannels().catch(() => null);
      if (!refreshed) return;

      const archiveCat = (port.archiveCategoryId
        ? refreshed.find((ch) => ch.id === port.archiveCategoryId && ch.type === "category")
        : null)
        ?? refreshed.find((ch) => ch.type === "category" && ch.name.toLowerCase() === DEFAULT_ARCHIVE_CATEGORY_NAME.toLowerCase())
        ?? null;

      const toSweep = new Map<string, { channel: GuildChannelRecord | null; sessionId: string | null }>();

      // 1. Any persisted mapping marked `archived` whose session is not live (even if outside Pi Archive or topic changed),
      //    NEVER deleting a channel whose current `pi-session:` topic or live owner belongs to another/live session.
      for (const [sid, entry] of [...mappings.entries()]) {
        if (entry.status !== "archived") continue;
        if (liveIds.has(sid) || port.isSessionLive(sid)) continue;
        const ch = refreshed.find((c) => c.id === entry.channelId && c.type === "text") ?? null;
        if (ch && isProtectedSpecialChannel(ch)) continue;
        if (ch) {
          const parsedTopic = parseSessionTopic(ch.topic);
          const currentOwner = channelToSession.get(ch.id) ?? null;
          const reassignedToOther = Boolean(
            (parsedTopic && parsedTopic.sessionId !== sid) ||
            (currentOwner && currentOwner !== sid),
          );
          const topicSessionLive = Boolean(
            parsedTopic && (liveIds.has(parsedTopic.sessionId) || port.isSessionLive(parsedTopic.sessionId)),
          );
          const ownerSessionLive = Boolean(
            currentOwner && (liveIds.has(currentOwner) || port.isSessionLive(currentOwner)),
          );
          if (reassignedToOther || topicSessionLive || ownerSessionLive) {
            mappings.delete(sid);
            port.onMappingsChanged?.(snapshotMappings());
            continue;
          }
        }
        toSweep.set(entry.channelId, { channel: ch, sessionId: sid });
      }

      // 2. Any non-live Pi text channel inside the `Pi Archive` category.
      if (archiveCat) {
        for (const ch of refreshed) {
          if (ch.type !== "text" || ch.parentId !== archiveCat.id) continue;
          if (isProtectedSpecialChannel(ch)) continue;
          const parsed = parseSessionTopic(ch.topic);
          const sid = parsed?.sessionId ?? channelToSession.get(ch.id) ?? null;
          if (!parsed && !sid) continue;
          if (sid && (liveIds.has(sid) || port.isSessionLive(sid))) continue;
          if (!toSweep.has(ch.id)) {
            toSweep.set(ch.id, { channel: ch, sessionId: sid });
          }
        }
      }

      for (const [channelId, item] of toSweep.entries()) {
        if (!item.channel) {
          if (item.sessionId) removeMapping(item.sessionId);
          else channelToSession.delete(channelId);
          continue;
        }
        try {
          await port.deleteChannel(channelId, "pi delete-mode startup sweep of archived session channel");
          const idx = refreshed.findIndex((c) => c.id === channelId);
          if (idx >= 0) refreshed.splice(idx, 1);
          if (item.sessionId) removeMapping(item.sessionId);
          else channelToSession.delete(channelId);
        } catch (error) {
          log.warn("failed to sweep archived channel on startup", { channelId, error: String(error) });
        }
      }

      // Remove an empty auto-created default `Pi Archive` category and clear `resolvedArchiveCategoryId`.
      if (
        archiveCat &&
        !port.archiveCategoryId &&
        archiveCat.name.toLowerCase() === DEFAULT_ARCHIVE_CATEGORY_NAME.toLowerCase()
      ) {
        const remaining = refreshed.filter((c) => c.parentId === archiveCat.id);
        if (remaining.length === 0) {
          try {
            await port.deleteChannel(archiveCat.id, "pi delete-mode empty Pi Archive category cleanup");
            if (resolvedArchiveCategoryId === archiveCat.id) resolvedArchiveCategoryId = null;
            log.info("deleted empty Pi Archive category in delete cleanup mode", { categoryId: archiveCat.id });
          } catch (error) {
            log.warn("failed to delete empty Pi Archive category", { categoryId: archiveCat.id, error: String(error) });
          }
        }
      } else if (!archiveCat && resolvedArchiveCategoryId && !port.archiveCategoryId) {
        resolvedArchiveCategoryId = null;
      }
    };

    // Sweep stale archived channels right away in `delete` mode (skipping live sessions).
    await sweepArchivedInDeleteMode();

    // Order top-level sessions consistently like PiDash:
    // projects alphabetically, main sessions first alphabetically, then peers/worktrees alphabetically.
    const orderedSessions = [...sessions]
      .filter((s) => s.subagentChild !== true)
      .sort((a, b) => {
        const pa = deriveProjectName(a);
        const pb = deriveProjectName(b);
        return (
          pa.localeCompare(pb) ||
          Number(isPeerOrWorktreeDescriptor(a, deriveSessionChannelBaseName(a, pa), pa)) -
            Number(isPeerOrWorktreeDescriptor(b, deriveSessionChannelBaseName(b, pb), pb)) ||
          deriveSessionChannelBaseName(a, pa).localeCompare(deriveSessionChannelBaseName(b, pb))
        );
      });

    // Ensure every active top-level session has a clean channel in its project category.
    for (const session of orderedSessions) {
      await ensureSessionChannel(session);
    }

    // Reconcile category & channel positions to match PiDash 1:1 (only moving out-of-order items).
    const postEnsureChannels = await port.listGuildChannels().catch(() => null);
    if (postEnsureChannels) {
      await syncCategoryAndChannelOrdering(postEnsureChannels);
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

    // Re-check delete-mode archive cleanup in case live sessions just moved out of `Pi Archive`.
    await sweepArchivedInDeleteMode();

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
      if (isProtectedSpecialChannel(ch)) continue;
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
        ...(entry.headerMessageId ? { headerMessageId: entry.headerMessageId } : {}),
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
      askChannelId: resolvedAskChannel?.channelId ?? explicitAskChannelId ?? null,
      askChannelName: resolvedAskChannel?.channelName ?? null,
      prChannelId: prAlertsEnabled ? (resolvedPrChannel?.channelId ?? explicitPrChannelId ?? null) : null,
      prChannelName: prAlertsEnabled ? (resolvedPrChannel?.channelName ?? null) : null,
      prAlertsEnabled,
      cleanupMode: port.cleanupMode,
      mappedSessions,
      mappedSubagents,
    };
  }

  function dispose(): void {
    disposed = true;
    for (const handle of graceTimers.values()) cancelTimer(handle);
    graceTimers.clear();
    for (const handle of newSessionTimers.values()) cancelTimer(handle);
    newSessionTimers.clear();
    for (const handle of headerDebounceTimers.values()) cancelTimer(handle);
    headerDebounceTimers.clear();
    pendingHeaderCard.clear();
  }

  return {
    guildId: port.guildId,
    ensureSessionChannel,
    ensureAskChannel,
    getAskChannelId,
    isAskChannel,
    ensurePrChannel,
    getPrChannelId,
    isPrChannel,
    getSessionMeta,
    ensureSubagentThread,
    forwardSubagentProgress,
    onSubagentRemoved,
    isSubagentThread,
    reconcileActiveSessions,
    onSessionConnected,
    onSessionDisconnected,
    updateSessionHeaderCard,
    cleanupArchived,
    sessionIdForChannel,
    channelIdForSession,
    hasActiveChannel,
    onChannelGone,
    getMappings: snapshotMappings,
    getStatusSnapshot,
    dispose,
  };
}

// ── Per-turn Work Thread manager (guild session channels) ────────────────────

const MAX_WORK_THREAD_NAME_LEN = 100;
const MAX_KNOWN_WORK_THREADS = 500;
export const DEFAULT_WORK_STARTER_TEXT = "⚙️ Working...";

/** Format a clean Public Thread name for one turn's tool activity (<= 100 chars). */
export function formatWorkThreadName(promptText?: string | null, now: Date = new Date()): string {
  const cleaned = String(promptText ?? "").replace(/\s+/g, " ").trim();
  if (cleaned) {
    const prefix = "Work: ";
    const budget = MAX_WORK_THREAD_NAME_LEN - prefix.length;
    const snippet = cleaned.length > budget ? `${cleaned.slice(0, budget - 1).trimEnd()}…` : cleaned;
    return `${prefix}${snippet}`;
  }
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `Work · ${hh}:${mm}`;
}

/** Detect whether a Discord thread name matches a bot-created per-turn Work Thread (`Work: ...` or `Work · HH:MM`). */
export function isWorkThreadName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  return /^Work(?::\s|\s·\s)/.test(name);
}

/** Format the finalized starter message once a turn with tool calls completes. */
export function formatWorkStarterDone(toolCount: number): string {
  const count = Math.max(0, Math.floor(toolCount));
  return `⚙️ Done (${count} tool ${count === 1 ? "call" : "calls"})`;
}

/** Default character cap for a single condensed thinking block inside a Work Thread. */
export const WORK_THREAD_THINKING_MAX_CHARS = 1200;
/** Maximum pre-tool thinking blocks buffered per turn before the first tool call opens a Work Thread. */
const MAX_BUFFERED_THINKING_BLOCKS = 16;

export type WorkThreadToolResultInput = Pick<ChatToolResult, "toolName" | "output" | "isError"> & {
  toolCallId?: string | null;
};

export type WorkThreadToolResultPlan =
  | { kind: "inline"; text: string }
  | {
      kind: "attachment";
      attachment: Extract<OutboundResponsePlan, { kind: "attachment" }>;
      fallbackInline: string;
    };

function stripAnsiSequences(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "");
}

function chooseSafeCodeFence(content: string): string {
  let maxRun = 2;
  for (const match of content.matchAll(/`{3,}/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

function sliceExcerptAtLineBoundary(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  let cut = budget;
  const lastNewline = text.lastIndexOf("\n", budget);
  if (lastNewline >= Math.floor(budget * 0.6)) {
    cut = lastNewline;
  }
  return text.slice(0, cut).trimEnd();
}

/**
 * Format and plan a completed tool execution result for a per-turn Work Thread:
 * - Applies secret redaction and strips ANSI escapes.
 * - Renders `✅`/`❌` + tool name + safe fenced output block when within Discord's 2,000-char limit.
 * - Offloads larger outputs to a `.diff` / `.txt` attachment (reusing `discord-outbound-files.ts`
 *   byte truncation & diff detection) with a concise preview + bounded Work-Thread-only fallback.
 */
export function planWorkThreadToolResult(
  result: WorkThreadToolResultInput,
  opts: { maxInlineChars?: number; maxBytes?: number; env?: NodeJS.ProcessEnv } = {},
): WorkThreadToolResultPlan {
  const status = result.isError ? "❌" : "✅";
  const safeName = truncateLine(
    String(result.toolName || "tool").replace(/[\r\n*`]+/g, " ").trim() || "tool",
    80,
  );
  const header = `${status} **${safeName}**`;
  const redacted = redactChatSecrets(String(result.output ?? ""), opts.env ? { env: opts.env } : undefined);
  const cleaned = stripAnsiSequences(redacted).replace(/\r\n/g, "\n").trimEnd();

  if (!cleaned.trim()) {
    return {
      kind: "inline",
      text: result.isError ? `${header} *(failed with no output)*` : `${header} *(no output)*`,
    };
  }

  const isDiff = isRawUnifiedDiff(cleaned);
  const lang = isDiff ? "diff" : "";
  const fence = chooseSafeCodeFence(cleaned);
  const inlineLimit = Math.min(opts.maxInlineChars ?? DISCORD_TEXT_LIMIT, DISCORD_TEXT_LIMIT);
  const inlineCandidate = `${header}\n${fence}${lang}\n${cleaned}\n${fence}`;

  if (inlineCandidate.length <= inlineLimit) {
    return { kind: "inline", text: inlineCandidate };
  }

  const filename: "changes.diff" | "output.txt" = isDiff ? "changes.diff" : "output.txt";
  const maxBytes = opts.maxBytes ?? MAX_OUTBOUND_ATTACHMENT_BYTES;
  const { buffer, truncated } = truncateUtf8ToByteLimit(cleaned, maxBytes);
  const lines = cleaned.split("\n").length;
  const truncSuffix = truncated ? `, truncated to ${formatKB(maxBytes)}` : "";
  const footer = `📎 Full output attached as \`${filename}\` (${formatKB(buffer.length)}, ${lines} lines${truncSuffix}).`;

  const buildPreviewWithFooter = (footerLine: string): string => {
    const overhead =
      header.length + 1 + fence.length + lang.length + 1 + 1 + 1 + fence.length + 1 + footerLine.length;
    const budget = Math.min(1200, Math.max(0, DISCORD_TEXT_LIMIT - overhead));
    if (budget <= 0) return `${header}\n${footerLine}`.slice(0, DISCORD_TEXT_LIMIT);
    const excerpt = sliceExcerptAtLineBoundary(cleaned, budget);
    return `${header}\n${fence}${lang}\n${excerpt}…\n${fence}\n${footerLine}`.slice(0, DISCORD_TEXT_LIMIT);
  };

  const fallbackFooter = `⚠️ *(output truncated — ${formatKB(buffer.length)}, ${lines} lines; attachment unavailable)*`;

  return {
    kind: "attachment",
    attachment: {
      kind: "attachment",
      filename,
      preview: buildPreviewWithFooter(footer),
      content: buffer,
      bytes: buffer.length,
      lines,
      truncated,
    },
    fallbackInline: buildPreviewWithFooter(fallbackFooter),
  };
}

/**
 * Format a condensed reasoning/thinking block strictly for a per-turn Work Thread.
 * Returns `null` when empty after redaction and trimming.
 */
export function formatWorkThreadThinking(
  text: string,
  opts: { maxChars?: number; env?: NodeJS.ProcessEnv } = {},
): string | null {
  const redacted = redactChatSecrets(String(text ?? ""), opts.env ? { env: opts.env } : undefined);
  const cleaned = stripAnsiSequences(redacted).replace(/\r\n/g, "\n").trim();
  if (!cleaned) return null;

  const header = "💭 **Thinking**";
  const limit = Math.min(opts.maxChars ?? WORK_THREAD_THINKING_MAX_CHARS, DISCORD_TEXT_LIMIT);
  const quoteLines = (value: string): string =>
    value
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n");

  const full = `${header}\n${quoteLines(cleaned)}`;
  if (full.length <= limit) return full;

  const suffix = `\n> … *(condensed — ${cleaned.length} chars total)*`;
  const maxBodyChars = Math.max(0, limit - header.length - 1 - suffix.length);
  if (maxBodyChars <= 4) {
    return `${header}${suffix}`.slice(0, limit);
  }

  // Account for the `> ` prefix on each quoted line so the final message strictly fits `limit`.
  const lines = cleaned.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const rawLine of lines) {
    const quotedLine = rawLine ? `> ${rawLine}` : ">";
    const sep = kept.length > 0 ? 1 : 0;
    if (used + sep + quotedLine.length <= maxBodyChars) {
      kept.push(quotedLine);
      used += sep + quotedLine.length;
      continue;
    }
    const remaining = maxBodyChars - used - sep - 2;
    if (remaining > 0) {
      kept.push(`> ${rawLine.slice(0, remaining).trimEnd()}`);
    }
    break;
  }

  const body = kept.length > 0 ? `\n${kept.join("\n")}` : "";
  return `${header}${body}${suffix}`.slice(0, limit);
}

export interface TurnWorkThreadPort {
  /** Start a Public Thread attached directly to an existing message in the session channel. */
  startThreadFromMessage: (channelId: string, messageId: string, name: string) => Promise<{ threadId: string }>;
  /** Send a compact starter message in the session channel and start a Public Thread on it (or reuse the current turn's matching Work Thread with `messageId: null`). */
  sendStarterAndStartThread: (
    channelId: string,
    starterText: string,
    name: string,
    anchorMessageId?: string | null,
  ) => Promise<{ messageId: string | null; threadId: string }>;
  /** Post a formatted message inside the turn's Public Thread. */
  sendThreadMessage: (threadId: string, text: string) => Promise<void>;
  /** Optional attachment upload inside the turn's Public Thread (reuses `discord-outbound-files`). */
  sendThreadAttachment?: (
    threadId: string,
    plan: Extract<OutboundResponsePlan, { kind: "attachment" }>,
  ) => Promise<boolean>;
  /** Fallback inline post into the guild session channel on transient thread-creation/send failure (tool status line ONLY). */
  sendChannelMessage: (channelId: string, text: string) => Promise<void>;
  /** Update the starter message we sent on turn completion. */
  editChannelMessage: (channelId: string, messageId: string, text: string) => Promise<boolean>;
  /** Auto-archive the Work Thread once a turn finishes (fail-soft if missing Manage Threads). */
  archiveThread?: (threadId: string, reason: string) => Promise<void>;
  now?: () => Date;
  log?: GuildChannelLogger;
}

export interface TurnWorkThreadManager {
  recordAnchor: (sessionId: string, channelId: string, messageId: string, promptText?: string | null, turnId?: number) => void;
  postToolLine: (sessionId: string, channelId: string, text: string, turnId?: number) => Promise<void>;
  postToolResult: (sessionId: string, channelId: string, result: WorkThreadToolResultInput, turnId?: number) => Promise<void>;
  postThinking: (sessionId: string, channelId: string, text: string, turnId?: number) => Promise<void>;
  finishTurn: (sessionId: string, turnId?: number) => Promise<void>;
  clearSession: (sessionId: string) => void;
  isWorkThread: (threadId: string) => boolean;
}

interface TurnWorkState {
  sessionId: string;
  turnId: number;
  channelId: string;
  anchorMessageId: string | null;
  anchorPrompt: string | null;
  starterMessageId: string | null;
  threadId: string | null;
  creating: Promise<string | null> | null;
  pendingSends: Set<Promise<void>>;
  /** Thinking blocks buffered before the turn's first tool call lazily opens the Work Thread. */
  pendingThinking: string[];
  /** In-flight flush of buffered thinking blocks so tool lines/results stay chronologically ordered. */
  thinkingFlush: Promise<void> | null;
  toolCount: number;
  fallbackInline: boolean;
  cancelled: boolean;
  finalized: boolean;
}

/**
 * Lazily routes per-turn tool-call lines, completed tool outputs, and condensed
 * thinking blocks into a Public Thread attached to the turn's message (or a compact
 * starter message when no prompt anchor exists), keeping the guild session channel
 * clean. Only compact tool status lines fall back inline on transient thread errors;
 * verbose tool outputs and thinking blocks are strictly Work-Thread-only.
 */
export function createTurnWorkThreadManager(port: TurnWorkThreadPort): TurnWorkThreadManager {
  const log = port.log ?? createLogger("discord-work-threads");
  const now = port.now ?? (() => new Date());
  const turns = new Map<string, TurnWorkState>();
  const defaultTurnIds = new Map<string, number>();
  const knownWorkThreads = new Set<string>();

  function keyFor(sessionId: string, turnId?: number): { key: string; resolvedTurnId: number } {
    const resolvedTurnId = typeof turnId === "number" ? turnId : (defaultTurnIds.get(sessionId) ?? 0);
    return { key: `${sessionId}:${resolvedTurnId}`, resolvedTurnId };
  }

  function rememberThread(threadId: string): void {
    knownWorkThreads.delete(threadId);
    knownWorkThreads.add(threadId);
    while (knownWorkThreads.size > MAX_KNOWN_WORK_THREADS) {
      const oldest = knownWorkThreads.values().next().value;
      if (oldest === undefined) break;
      knownWorkThreads.delete(oldest);
    }
  }

  function formatStarterFinal(toolCount: number): string {
    return toolCount > 0 ? formatWorkStarterDone(toolCount) : "⚙️ Done";
  }

  async function archiveWorkThread(sessionId: string, threadId: string | null, reason: string): Promise<void> {
    if (!port.archiveThread || !threadId) return;
    try {
      await port.archiveThread(threadId, reason);
    } catch (error) {
      log.warn("failed to archive Work Thread (missing Manage Threads?)", {
        sessionId,
        threadId,
        reason,
        error: String(error),
      });
    }
  }

  async function finalizeState(state: TurnWorkState, reason: string): Promise<void> {
    if (state.finalized) return;
    state.finalized = true;
    if (state.starterMessageId) {
      await port.editChannelMessage(
        state.channelId,
        state.starterMessageId,
        formatStarterFinal(state.toolCount),
      ).catch((error: unknown) => {
        log.debug("failed to finalize Work Thread starter message", {
          sessionId: state.sessionId,
          channelId: state.channelId,
          starterMessageId: state.starterMessageId,
          error: String(error),
        });
      });
    }
    if (state.threadId) {
      await archiveWorkThread(state.sessionId, state.threadId, reason);
    }
  }

  function getOrCreateState(sessionId: string, channelId: string, turnId?: number): TurnWorkState {
    const { key, resolvedTurnId } = keyFor(sessionId, turnId);
    let state = turns.get(key);
    if (!state || state.channelId !== channelId) {
      state = {
        sessionId,
        turnId: resolvedTurnId,
        channelId,
        anchorMessageId: null,
        anchorPrompt: null,
        starterMessageId: null,
        threadId: null,
        creating: null,
        pendingSends: new Set(),
        pendingThinking: [],
        thinkingFlush: null,
        toolCount: 0,
        fallbackInline: false,
        cancelled: false,
        finalized: false,
      };
      turns.set(key, state);
    }
    return state;
  }

  function trackPendingSend(state: TurnWorkState, work: () => Promise<void>): Promise<void> {
    const sendPromise = (async () => {
      await work();
    })();
    state.pendingSends.add(sendPromise);
    return sendPromise.finally(() => {
      state.pendingSends.delete(sendPromise);
    });
  }

  function recordAnchor(
    sessionId: string,
    channelId: string,
    messageId: string,
    promptText?: string | null,
    turnId?: number,
  ): void {
    const { key, resolvedTurnId } = keyFor(sessionId, turnId);
    const prev = turns.get(key);
    // Finalize any leftover starter/thread on the exact same turn key if overwritten before finishTurn.
    if (prev && (prev.starterMessageId || prev.threadId)) {
      prev.cancelled = true;
      void finalizeState(prev, "pi turn superseded");
    }
    turns.set(key, {
      sessionId,
      turnId: resolvedTurnId,
      channelId,
      anchorMessageId: messageId,
      anchorPrompt: promptText ?? null,
      starterMessageId: null,
      threadId: null,
      creating: null,
      pendingSends: new Set(),
      pendingThinking: [],
      thinkingFlush: null,
      toolCount: 0,
      fallbackInline: false,
      cancelled: false,
      finalized: false,
    });
  }

  async function ensureTurnThread(sessionId: string, state: TurnWorkState): Promise<string | null> {
    if (state.cancelled) return null;
    if (state.threadId) return state.threadId;
    if (state.fallbackInline) return null;
    if (state.creating) return state.creating;

    const task = (async (): Promise<string | null> => {
      const name = formatWorkThreadName(state.anchorPrompt, now());
      if (state.anchorMessageId) {
        try {
          const started = await port.startThreadFromMessage(state.channelId, state.anchorMessageId, name);
          state.threadId = started.threadId;
          rememberThread(started.threadId);
          return state.cancelled ? null : started.threadId;
        } catch (error) {
          log.warn("could not start Work Thread on prompt message; retrying with starter message", {
            sessionId,
            channelId: state.channelId,
            anchorMessageId: state.anchorMessageId,
            error: String(error),
          });
        }
      }

      if (state.cancelled) return null;
      try {
        const started = await port.sendStarterAndStartThread(
          state.channelId,
          DEFAULT_WORK_STARTER_TEXT,
          name,
          state.anchorMessageId,
        );
        state.starterMessageId = started.messageId ?? null;
        state.threadId = started.threadId;
        rememberThread(started.threadId);
        return state.cancelled ? null : started.threadId;
      } catch (error) {
        log.warn("Work Thread creation failed; falling back to inline tool lines for this turn", {
          sessionId,
          channelId: state.channelId,
          error: String(error),
        });
        state.fallbackInline = true;
        return null;
      }
    })();

    state.creating = task;
    try {
      return await task;
    } finally {
      if (state.creating === task) state.creating = null;
    }
  }

  async function flushBufferedThinking(state: TurnWorkState, threadId: string): Promise<void> {
    if (state.thinkingFlush) {
      await state.thinkingFlush.catch(() => {});
    }
    if (state.cancelled || state.pendingThinking.length === 0) return;
    const queued = state.pendingThinking.splice(0);
    const flushTask = (async () => {
      for (const block of queued) {
        if (state.cancelled) return;
        try {
          await port.sendThreadMessage(threadId, block);
        } catch (error) {
          log.warn("posting buffered thinking block to Work Thread failed (skipping main channel)", {
            sessionId: state.sessionId,
            channelId: state.channelId,
            threadId,
            error: String(error),
          });
        }
      }
    })();
    state.thinkingFlush = flushTask;
    try {
      await flushTask;
    } finally {
      if (state.thinkingFlush === flushTask) state.thinkingFlush = null;
    }
  }

  async function postToolLine(sessionId: string, channelId: string, text: string, turnId?: number): Promise<void> {
    const state = getOrCreateState(sessionId, channelId, turnId);
    await trackPendingSend(state, async () => {
      const threadId = await ensureTurnThread(sessionId, state);
      if (state.cancelled) return;
      if (!threadId) {
        state.pendingThinking.length = 0;
        await port.sendChannelMessage(channelId, text);
        return;
      }
      await flushBufferedThinking(state, threadId);
      if (state.cancelled) return;
      try {
        await port.sendThreadMessage(threadId, text);
        state.toolCount += 1;
      } catch (error) {
        if (state.cancelled) return;
        log.warn("posting tool line to Work Thread failed; falling back to inline channel", {
          sessionId,
          channelId,
          threadId,
          error: String(error),
        });
        await port.sendChannelMessage(channelId, text);
      }
    });
  }

  async function postToolResult(
    sessionId: string,
    channelId: string,
    result: WorkThreadToolResultInput,
    turnId?: number,
  ): Promise<void> {
    const state = getOrCreateState(sessionId, channelId, turnId);
    const plan = planWorkThreadToolResult(result);
    await trackPendingSend(state, async () => {
      const threadId = await ensureTurnThread(sessionId, state);
      // Strictly Work-Thread-only: never dump tool outputs into the main session channel.
      if (state.cancelled || !threadId) {
        state.pendingThinking.length = 0;
        return;
      }
      await flushBufferedThinking(state, threadId);
      if (state.cancelled) return;

      if (plan.kind === "attachment") {
        if (port.sendThreadAttachment) {
          try {
            const uploaded = await port.sendThreadAttachment(threadId, plan.attachment);
            if (uploaded) return;
          } catch (error) {
            log.warn("uploading tool result attachment to Work Thread failed; posting truncated excerpt inside Work Thread", {
              sessionId,
              channelId,
              threadId,
              toolName: result.toolName,
              error: String(error),
            });
          }
        }
        if (state.cancelled) return;
        try {
          await port.sendThreadMessage(threadId, plan.fallbackInline);
        } catch (error) {
          log.warn("posting truncated tool result inside Work Thread failed (skipping main channel)", {
            sessionId,
            channelId,
            threadId,
            toolName: result.toolName,
            error: String(error),
          });
        }
        return;
      }

      try {
        await port.sendThreadMessage(threadId, plan.text);
      } catch (error) {
        log.warn("posting tool result to Work Thread failed (skipping main channel)", {
          sessionId,
          channelId,
          threadId,
          toolName: result.toolName,
          error: String(error),
        });
      }
    });
  }

  async function postThinking(sessionId: string, channelId: string, text: string, turnId?: number): Promise<void> {
    const formatted = formatWorkThreadThinking(text);
    if (!formatted) return;
    const state = getOrCreateState(sessionId, channelId, turnId);
    if (state.cancelled || state.fallbackInline) return;
    // Never open a Work Thread on thinking alone: buffer until the turn's first tool call
    // creates the Work Thread so 0-tool chat turns keep the session channel thread-free.
    if (!state.threadId && !state.creating) {
      if (state.pendingThinking.length < MAX_BUFFERED_THINKING_BLOCKS) {
        state.pendingThinking.push(formatted);
      }
      return;
    }
    await trackPendingSend(state, async () => {
      const threadId = state.threadId ?? (state.creating ? await state.creating.catch(() => null) : null);
      // Strictly Work-Thread-only: never post thinking blocks into the main session channel.
      if (state.cancelled || !threadId) return;
      await flushBufferedThinking(state, threadId);
      if (state.cancelled) return;
      try {
        await port.sendThreadMessage(threadId, formatted);
      } catch (error) {
        log.warn("posting thinking block to Work Thread failed (skipping main channel)", {
          sessionId,
          channelId,
          threadId,
          error: String(error),
        });
      }
    });
  }

  async function finishTurn(sessionId: string, turnId?: number): Promise<void> {
    const { key, resolvedTurnId } = keyFor(sessionId, turnId);
    const state = turns.get(key);
    if (typeof turnId !== "number") {
      defaultTurnIds.set(sessionId, resolvedTurnId + 1);
    }
    if (!state) return;
    if (state.creating) {
      await state.creating.catch(() => null);
    }
    while (state.pendingSends.size > 0) {
      await Promise.allSettled([...state.pendingSends]);
    }
    if (turns.get(key) === state) {
      turns.delete(key);
    }
    if (!state.cancelled) {
      await finalizeState(state, "pi turn completed");
    }
  }

  function clearSession(sessionId: string): void {
    defaultTurnIds.delete(sessionId);
    for (const [key, state] of [...turns.entries()]) {
      if (state.sessionId !== sessionId) continue;
      state.cancelled = true;
      turns.delete(key);
      void (async () => {
        if (state.creating) {
          await state.creating.catch(() => null);
        }
        while (state.pendingSends.size > 0) {
          await Promise.allSettled([...state.pendingSends]);
        }
        await finalizeState(state, "pi session disconnected");
      })();
    }
  }

  function isWorkThread(threadId: string): boolean {
    return knownWorkThreads.has(threadId);
  }

  return {
    recordAnchor,
    postToolLine,
    postToolResult,
    postThinking,
    finishTurn,
    clearSession,
    isWorkThread,
  };
}

// ── Per-turn Status Reactions & 🛑 Abort Tracker (#1828) ─────────────────────

export const REACTION_WORKING = "⏳";
export const REACTION_SUCCESS = "✅";
export const REACTION_ERROR = "❌";
export const REACTION_ABORT = "🛑";

export interface TurnReactionPort {
  /** Add a reaction emoji to a Discord message (fail-soft when lacking Add Reactions). */
  addReaction: (channelId: string, messageId: string, emoji: string) => Promise<boolean | void>;
  /** Remove the bot's own reaction emoji from a Discord message (fail-soft). */
  removeOwnReaction: (channelId: string, messageId: string, emoji: string) => Promise<boolean | void>;
  log?: GuildChannelLogger;
}

export interface TurnReactionTracker {
  /** Track a user-sent Discord prompt message for a turn and react `⏳` immediately (fail-soft). */
  trackPrompt(sessionId: string, channelId: string, messageId: string, turnId?: number): Promise<void>;
  /** Flag the active turn for `sessionId` (or specific `turnId`) as errored (`⏳` → `❌`). */
  markError(sessionId: string, turnId?: number): void;
  /** Finalize the turn: remove `⏳` and add `✅` (clean) or `❌` (error), fail-soft. */
  finishTurn(sessionId: string, turnId?: number, opts?: { error?: boolean }): Promise<void>;
  /** Resolve the active sessionId for a `🛑` reaction on a tracked user prompt message or active turn channel. */
  resolveAbortSession(channelId: string, messageId: string): string | null;
  /** True when `sessionId` has at least one in-flight tracked prompt message. */
  hasActiveTurn(sessionId: string): boolean;
  /** Clear/finalize all tracked turns for a disconnected session. */
  clearSession(sessionId: string, opts?: { markError?: boolean }): Promise<void>;
}

interface TrackedPromptReaction {
  sessionId: string;
  turnId: number;
  channelId: string;
  messageId: string;
  errored: boolean;
  finished: boolean;
  queue: Promise<void>;
}

/**
 * Coordinates per-prompt status reactions (`⏳` running → `✅` done / `❌` error)
 * and `🛑` abort lookup on user-sent Discord prompt messages. Serializes reaction
 * calls per message so fast turns never remove `⏳` before it is added, and fails
 * soft if the bot lacks `Add Reactions`.
 */
export function createTurnReactionTracker(port: TurnReactionPort): TurnReactionTracker {
  const log = port.log ?? createLogger("discord-turn-reactions");
  const activeBySession = new Map<string, TrackedPromptReaction[]>();
  const activeByMessage = new Map<string, TrackedPromptReaction>();

  function enqueueOp(entry: TrackedPromptReaction, fn: () => Promise<void>): Promise<void> {
    const next = entry.queue.then(fn, fn);
    entry.queue = next.catch(() => {});
    return next;
  }

  function removeEntry(entry: TrackedPromptReaction): void {
    const list = activeBySession.get(entry.sessionId);
    if (list) {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) activeBySession.delete(entry.sessionId);
    }
    if (activeByMessage.get(entry.messageId) === entry) {
      activeByMessage.delete(entry.messageId);
    }
  }

  async function trackPrompt(
    sessionId: string,
    channelId: string,
    messageId: string,
    turnId = 0,
  ): Promise<void> {
    if (!sessionId || !channelId || !messageId) return;
    const entry: TrackedPromptReaction = {
      sessionId,
      turnId,
      channelId,
      messageId,
      errored: false,
      finished: false,
      queue: Promise.resolve(),
    };
    const list = activeBySession.get(sessionId) ?? [];
    list.push(entry);
    activeBySession.set(sessionId, list);
    activeByMessage.set(messageId, entry);

    await enqueueOp(entry, async () => {
      try {
        await port.addReaction(channelId, messageId, REACTION_WORKING);
      } catch (error) {
        log.warn("failed to add working reaction (missing Add Reactions?)", {
          sessionId,
          channelId,
          messageId,
          error: String(error),
        });
      }
    });
  }

  function pickEntry(sessionId: string, turnId?: number, preferLatest = false): TrackedPromptReaction | null {
    const list = activeBySession.get(sessionId);
    if (!list || list.length === 0) return null;
    if (typeof turnId === "number") {
      const exact = list.find((e) => !e.finished && e.turnId === turnId);
      if (exact) return exact;
    }
    if (preferLatest) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (!list[i]!.finished) return list[i]!;
      }
      return null;
    }
    return list.find((e) => !e.finished) ?? null;
  }

  function markError(sessionId: string, turnId?: number): void {
    const entry = pickEntry(sessionId, turnId, true);
    if (entry) entry.errored = true;
  }

  async function finalizeEntry(entry: TrackedPromptReaction, forceError: boolean): Promise<void> {
    if (entry.finished) return;
    entry.finished = true;
    const isError = forceError || entry.errored;
    removeEntry(entry);

    await enqueueOp(entry, async () => {
      try {
        await port.removeOwnReaction(entry.channelId, entry.messageId, REACTION_WORKING);
      } catch (error) {
        log.warn("failed to remove working reaction", {
          sessionId: entry.sessionId,
          channelId: entry.channelId,
          messageId: entry.messageId,
          error: String(error),
        });
      }
      const finalEmoji = isError ? REACTION_ERROR : REACTION_SUCCESS;
      try {
        await port.addReaction(entry.channelId, entry.messageId, finalEmoji);
      } catch (error) {
        log.warn("failed to add final turn reaction", {
          sessionId: entry.sessionId,
          channelId: entry.channelId,
          messageId: entry.messageId,
          emoji: finalEmoji,
          error: String(error),
        });
      }
    });
  }

  async function finishTurn(sessionId: string, turnId?: number, opts?: { error?: boolean }): Promise<void> {
    const entry = pickEntry(sessionId, turnId);
    if (!entry) return;
    await finalizeEntry(entry, opts?.error === true);
  }

  function resolveAbortSession(channelId: string, messageId: string): string | null {
    if (messageId) {
      const exact = activeByMessage.get(messageId);
      if (exact && !exact.finished && exact.channelId === channelId) {
        return exact.sessionId;
      }
    }
    for (const list of activeBySession.values()) {
      for (const entry of list) {
        if (!entry.finished && entry.channelId === channelId) {
          return entry.sessionId;
        }
      }
    }
    return null;
  }

  function hasActiveTurn(sessionId: string): boolean {
    const list = activeBySession.get(sessionId);
    return Boolean(list && list.some((e) => !e.finished));
  }

  async function clearSession(sessionId: string, opts?: { markError?: boolean }): Promise<void> {
    const list = [...(activeBySession.get(sessionId) ?? [])];
    if (list.length === 0) return;
    await Promise.all(list.map((entry) => finalizeEntry(entry, opts?.markError === true)));
  }

  return {
    trackPrompt,
    markError,
    finishTurn,
    resolveAbortSession,
    hasActiveTurn,
    clearSession,
  };
}
