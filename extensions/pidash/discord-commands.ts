/**
 * Guild slash command schemas, autocomplete filtering, response formatting,
 * and command registration comparison.
 *
 * Discord hands back a command object with fields we never set (localizations,
 * empty choice arrays, echo booleans). Comparing raw JSON therefore reports
 * "changed" on every start, which reissues command ids — and a client caching
 * the old ids answers "This command is outdated" when tapped (live report).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createLogger } from "../shared/logger.ts";
import type { GlobalAfkPresence } from "../shared/afk-presence.ts";
import { WATCH_OPTION_NAME, type AutocompleteChoice } from "../shared/chat/chat-sessions.ts";
import { DISCORD_TEXT_LIMIT, truncateLine } from "./discord-format.ts";

const log = createLogger("pidash-discord-commands");

/** Discord caps autocomplete responses and option choices at 25 items. */
export const DISCORD_AUTOCOMPLETE_LIMIT = 25;

/** Prefix used in `/new-session cwd` autocomplete values when a directory path exceeds Discord's 100-char choice value limit. */
export const NEW_SESSION_SID_VALUE_PREFIX = "sid:";

const MAX_NEW_SESSION_CWD_CHARS = 1024;

/** Fixed thinking-level choices offered by `/thinking value`. */
export const THINKING_LEVEL_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelChoice = (typeof THINKING_LEVEL_VALUES)[number];
export const THINKING_LEVEL_CHOICES: ReadonlyArray<{ name: ThinkingLevelChoice; value: ThinkingLevelChoice }> =
  THINKING_LEVEL_VALUES.map((level) => ({ name: level, value: level }));

/** Fixed action choices offered by `/afk action`. */
export const AFK_ACTION_VALUES = ["on", "off", "status"] as const;
export type AfkActionChoice = (typeof AFK_ACTION_VALUES)[number];
export const AFK_ACTION_CHOICES: ReadonlyArray<{ name: AfkActionChoice; value: AfkActionChoice }> =
  AFK_ACTION_VALUES.map((action) => ({ name: action, value: action }));

/** Canonical guild slash commands registered in the dedicated Discord server. */
export const DISCORD_GUILD_COMMANDS = [
  ["sessions", "List pi sessions — pick one to watch"],
  ["status", "Show the watched session"],
  ["stop", "Interrupt the running turn"],
  ["steer", "Steer the watched session mid-turn"],
  ["followup", "Queue a follow-up message after the current turn"],
  ["undo", "Undo the last file-mutating turn snapshot"],
  ["redo", "Redo the last undone turn snapshot"],
  ["new-session", "Start a new Pi session in a project directory"],
  ["disconnect", "Stop watching — clears the watch, its threads and pending questions"],
  ["compact", "Compact the watched session's context"],
  ["model", "Show or set the model"],
  ["thinking", "Show or set the thinking level"],
  ["async", "List or kill background async agents"],
  ["cron", "List or kill scheduled cron jobs"],
  ["tasks", "Show open tasks in the session"],
  ["afk", "Turn AFK mode on/off or check status"],
  ["coms", "List coms peers in the watched session's project"],
  ["memory", "Memory status of the watched session"],
  ["mcp", "MCP servers known to the watched session"],
  ["diff", "Link to the session's diff viewer"],
  ["watch", "Watch a session by name"],
  ["file", "Send a file from the session's working directory"],
  ["cleanup", "Delete archived Pi session channels in this server"],
] as const;

/** Registered guild slash command names (read-only snapshot for `/api/discord`). */
export const DISCORD_SLASH_COMMAND_NAMES: readonly string[] = DISCORD_GUILD_COMMANDS.map(([name]) => name);

export interface GuildCommandBuilders {
  SlashCommandBuilder: any;
  ContextMenuCommandBuilder: any;
  ApplicationCommandType: any;
  InteractionContextType: any;
  ApplicationIntegrationType: any;
}

/** Build the serialized guild slash-command and message context-menu payloads. */
export function buildGuildCommandPayloads(builders: GuildCommandBuilders): any[] {
  const {
    SlashCommandBuilder,
    ContextMenuCommandBuilder,
    ApplicationCommandType,
    InteractionContextType,
    ApplicationIntegrationType,
  } = builders;

  const slashPayloads = DISCORD_GUILD_COMMANDS.map(([name, description]) => {
    const builder = new SlashCommandBuilder()
      .setName(name)
      .setDescription(description)
      .setContexts(InteractionContextType.Guild)
      .setIntegrationTypes(ApplicationIntegrationType.GuildInstall);
    if (name === "steer") {
      builder.addStringOption((o: any) =>
        o.setName("message").setDescription("Course-correction message to inject into the active turn").setRequired(true));
    }
    if (name === "followup") {
      builder.addStringOption((o: any) =>
        o.setName("message").setDescription("Follow-up message to run after the current turn").setRequired(true));
    }
    if (name === "new-session") {
      builder.addStringOption((o: any) =>
        o.setName("cwd").setDescription("Project directory (defaults to current session's cwd)").setAutocomplete(true));
      builder.addStringOption((o: any) =>
        o.setName("model").setDescription("Initial model id (provider/model-id)").setAutocomplete(true));
      builder.addStringOption((o: any) =>
        o.setName("prompt").setDescription("Optional initial prompt to send in the new session"));
    }
    if (name === "model") {
      builder.addStringOption((o: any) =>
        o.setName("value").setDescription("Model id (provider/model-id) to switch to").setAutocomplete(true));
    }
    if (name === "thinking") {
      builder.addStringOption((o: any) =>
        o
          .setName("value")
          .setDescription("Thinking level (leave empty to show current)")
          .addChoices(...THINKING_LEVEL_CHOICES));
    }
    if (name === "afk") {
      builder.addStringOption((o: any) =>
        o
          .setName("action")
          .setDescription("Turn AFK mode on, off, or check status")
          .addChoices(...AFK_ACTION_CHOICES));
    }
    if (name === "watch") {
      builder.addStringOption((o: any) =>
        o.setName(WATCH_OPTION_NAME).setDescription("Session to watch").setRequired(true).setAutocomplete(true));
    }
    if (name === "file") {
      builder.addStringOption((o: any) =>
        o.setName("path").setDescription("Path relative to the session cwd").setRequired(true));
    }
    return builder.toJSON();
  });

  const askAbout = new ContextMenuCommandBuilder()
    .setName("Ask PI about this")
    .setType(ApplicationCommandType.Message)
    .setContexts(InteractionContextType.Guild)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .toJSON();

  return [...slashPayloads, askAbout];
}

export interface AvailableModelInfo {
  id: string;
  name?: string;
  provider?: string;
}

/** Format a model entry as `provider/model-id` when provider metadata is available. */
export function canonicalModelId(model: AvailableModelInfo): string {
  const id = String(model.id ?? "").trim();
  const provider = String(model.provider ?? "").trim();
  if (!provider || !id) return id;
  if (id.startsWith(`${provider}/`)) return id;
  return `${provider}/${id}`;
}

/**
 * Filter and rank `/model value` autocomplete choices as `provider/model-id`,
 * capped at Discord's 25-choice and 100-char limits.
 */
export function filterModelChoices(
  models: ReadonlyArray<AvailableModelInfo>,
  query: string,
  currentModelId?: string | null,
  limit = DISCORD_AUTOCOMPLETE_LIMIT,
): AutocompleteChoice[] {
  const cap = Math.max(0, Math.min(Math.trunc(limit), DISCORD_AUTOCOMPLETE_LIMIT));
  if (cap === 0 || !models.length) return [];

  const needle = query.trim().toLowerCase();
  const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
  const currentRaw = String(currentModelId ?? "").trim();
  const currentSlash = currentRaw.indexOf("/");
  const currentProvider = currentSlash > 0 ? currentRaw.slice(0, currentSlash).toLowerCase() : "";

  const normalized = models
    .filter((m) => typeof m?.id === "string" && m.id.trim().length > 0)
    .map((model) => {
      const id = model.id.trim();
      const canonical = canonicalModelId(model);
      const provider = String(model.provider ?? "").trim()
        || (canonical.includes("/") ? canonical.slice(0, canonical.indexOf("/")) : "");
      const name = String(model.name ?? "").trim();
      const isCurrent = Boolean(
        currentRaw && (canonical === currentRaw || id === currentRaw || (name && name === currentRaw)),
      );
      return { id, canonical, provider, name, isCurrent };
    });

  const activeProvider =
    normalized.find((m) => m.isCurrent)?.provider.toLowerCase() || currentProvider;

  const scored = normalized.map((entry) => {
    const canonicalLower = entry.canonical.toLowerCase();
    const idLower = entry.id.toLowerCase();
    const nameLower = entry.name.toLowerCase();
    const providerLower = entry.provider.toLowerCase();
    const haystack = `${canonicalLower} ${idLower} ${nameLower} ${providerLower}`;

    let score: number;
    if (!needle) {
      score = entry.isCurrent
        ? 0
        : activeProvider && providerLower === activeProvider
          ? 1
          : 2;
    } else if (canonicalLower.startsWith(needle) || idLower.startsWith(needle)) {
      score = 0;
    } else if (canonicalLower.includes(needle) || idLower.includes(needle)) {
      score = 1;
    } else if (nameLower.includes(needle) || providerLower.includes(needle)) {
      score = 2;
    } else if (tokens.length > 1 && tokens.every((t) => haystack.includes(t))) {
      score = 3;
    } else {
      score = -1;
    }
    return { entry, score };
  });

  const ranked = scored
    .filter((item) => item.score >= 0)
    .sort((a, b) =>
      a.score - b.score ||
      (a.entry.isCurrent ? 0 : 1) - (b.entry.isCurrent ? 0 : 1) ||
      a.entry.canonical.localeCompare(b.entry.canonical),
    );

  const seen = new Set<string>();
  const choices: AutocompleteChoice[] = [];
  for (const { entry } of ranked) {
    const value = entry.canonical.length <= 100
      ? entry.canonical
      : entry.id.length <= 100
        ? entry.id
        : entry.id.slice(0, 100);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const label = entry.isCurrent ? `✓ ${entry.canonical}` : entry.canonical;
    choices.push({
      name: truncateLine(label, 100),
      value,
    });
    if (choices.length >= cap) break;
  }
  log.debug("filtered model autocomplete choices", {
    total: models.length,
    query: needle.slice(0, 40),
    returned: choices.length,
  });
  return choices;
}

export interface DiscordTaskRecord {
  id?: string | number;
  subject?: string;
  status?: string;
  assignee?: string;
  blockedBy?: Array<string | number>;
}

const MAX_BLOCKERS_PER_TASK = 5;
const MAX_TASK_LINE_CHARS = 240;

/** Format a session's `tasks-list` payload into a clean open-tasks Discord reply. */
export function formatTasksResponse(payload: unknown, sessionName?: string | null): string {
  const rawTasks: DiscordTaskRecord[] = Array.isArray((payload as any)?.tasks)
    ? (payload as any).tasks
    : Array.isArray(payload)
      ? payload
      : [];

  const visible = rawTasks.filter((t) => t && t.status !== "deleted");
  const open = visible
    .filter((t) => t.status !== "completed")
    .sort((a, b) => {
      const rank = (s?: string) => (s === "in_progress" ? 0 : s === "pending" ? 1 : 2);
      return rank(a.status) - rank(b.status) || Number(a.id ?? 0) - Number(b.id ?? 0);
    });
  const completedCount = visible.filter((t) => t.status === "completed").length;
  const titlePrefix = sessionName ? `**Open tasks — ${sessionName}**` : "**Open tasks**";

  if (open.length === 0) {
    return completedCount > 0
      ? `${titlePrefix}\nNo open tasks (${completedCount} completed).`
      : `${titlePrefix}\nNo open tasks.`;
  }

  const header = completedCount > 0
    ? `${titlePrefix} (${open.length} open · ${completedCount} completed):`
    : `${titlePrefix} (${open.length} open):`;
  const lines = open.map((task) => {
    const icon = task.status === "in_progress" ? "🔄" : "⬜";
    const idPart = task.id !== undefined && task.id !== null ? `#${task.id}` : "#?";
    const assigneeTag = task.assignee === "user" ? " `[you]`" : task.assignee === "llm" ? " `[llm]`" : "";
    const subject = truncateLine(String(task.subject ?? "(untitled)"), 140);
    let blocked = "";
    if (Array.isArray(task.blockedBy) && task.blockedBy.length > 0) {
      const shownBlockers = task.blockedBy.slice(0, MAX_BLOCKERS_PER_TASK).map((b) => `#${b}`);
      const extraBlockers = task.blockedBy.length - shownBlockers.length;
      const blockerText = extraBlockers > 0
        ? `${shownBlockers.join(", ")}, +${extraBlockers} more`
        : shownBlockers.join(", ");
      blocked = ` *(blocked by ${blockerText})*`;
    }
    return truncateLine(`${icon} **${idPart}**${assigneeTag} ${subject}${blocked}`, MAX_TASK_LINE_CHARS);
  });

  const maxChars = DISCORD_TEXT_LIMIT - 60;
  const kept = [header];
  let used = header.length;
  let shown = 0;
  for (const line of lines) {
    if (used + line.length + 1 > maxChars) continue;
    kept.push(line);
    used += line.length + 1;
    shown++;
  }
  const omitted = lines.length - shown;
  if (omitted > 0) kept.push(`…and ${omitted} more open task(s).`);
  return kept.join("\n");
}

/** Format the `/afk status` reply combining global presence and optional bound session state. */
export function formatAfkStatusResponse(input: {
  globalPresence: GlobalAfkPresence | null;
  session?: {
    afkActive?: boolean;
    afkScope?: string;
    afkReason?: string;
    afkActivatedAt?: number;
  } | null;
  sessionName?: string | null;
}): string {
  const { globalPresence, session, sessionName } = input;
  const globalAway = globalPresence?.away === true;
  const localActive = session?.afkActive === true && session.afkScope === "local";
  const lines: string[] = [];

  if (globalAway) {
    const reason = globalPresence?.reason === "auto" ? "auto" : "manual";
    const since = typeof globalPresence?.activatedAt === "number" && Number.isFinite(globalPresence.activatedAt)
      ? ` since <t:${Math.floor(globalPresence.activatedAt / 1000)}:R>`
      : "";
    lines.push(`🌙 **AFK is ON** (global · ${reason}${since})`);
  } else if (localActive) {
    const label = sessionName ? ` for **${sessionName}**` : "";
    lines.push(`🌙 **AFK is ON** (session-local${label}; global AFK is OFF)`);
  } else {
    lines.push("☀️ **AFK is OFF** (active)");
  }

  if (globalAway && localActive && sessionName) {
    lines.push(`Session **${sessionName}** also has session-local AFK active.`);
  }
  return lines.join("\n");
}

/** Format the visible channel confirmation for `/steer` and `/followup`. */
export function formatTurnControlReply(
  kind: "steer" | "followup",
  sessionName: string,
  message: string,
  busy: boolean,
): string {
  const safeName = sessionName.trim() || "session";
  const singleLine = message.replace(/\s+/g, " ").trim();
  const preview = truncateLine(singleLine, 400);
  if (kind === "steer") {
    return busy
      ? `⚡ **Steering ${safeName}** mid-turn:\n> ${preview}`
      : `⚡ **${safeName}** is idle — sent prompt immediately:\n> ${preview}`;
  }
  return busy
    ? `📥 **Queued follow-up** for **${safeName}** (runs after current turn):\n> ${preview}`
    : `📥 **${safeName}** is idle — started prompt immediately:\n> ${preview}`;
}

export interface SnapshotOpResultPayload {
  ok?: boolean;
  action?: "undo" | "redo";
  level?: "info" | "warning" | "error";
  message?: string;
}

/** Format the reply for `/undo` and `/redo` snapshot results or unavailability messages. */
export function formatSnapshotResultResponse(
  action: "undo" | "redo",
  payload: SnapshotOpResultPayload | null | undefined,
  sessionName?: string | null,
): string {
  const label = sessionName ? `**/${action} — ${sessionName}**` : `**/${action}**`;
  const rawMessage = typeof payload?.message === "string" ? payload.message.trim() : "";
  const message = rawMessage || `Could not complete /${action}.`;
  const icon = payload?.ok === true
    ? (action === "undo" ? "↩️" : "↪️")
    : payload?.level === "error"
      ? "❌"
      : "ℹ️";
  const combined = `${icon} ${label}\n${message}`;
  return combined.length <= DISCORD_TEXT_LIMIT
    ? combined
    : `${combined.slice(0, DISCORD_TEXT_LIMIT - 1)}…`;
}

export interface KnownProjectCwdEntry {
  cwd: string;
  label?: string;
  sessionId?: string;
  active: boolean;
}

/**
 * Collect deduplicated known project directories from live active sessions
 * (optionally including persisted inactive guild mappings when requested).
 */
export function collectKnownProjectPaths(input: {
  sessions: ReadonlyArray<{ sessionId?: string; cwd?: string | null; name?: string | null; active?: boolean }>;
  mappings?: Record<string, { cwd?: string | null; projectName?: string | null; channelName?: string | null }>;
  includeInactive?: boolean;
}): KnownProjectCwdEntry[] {
  const byPath = new Map<string, KnownProjectCwdEntry>();
  for (const session of input.sessions) {
    if (session?.active === false) continue;
    const rawCwd = typeof session?.cwd === "string" ? session.cwd.trim() : "";
    if (!rawCwd || !path.isAbsolute(rawCwd)) continue;
    const normalized = path.resolve(rawCwd);
    const label = String(session.name || path.basename(normalized) || normalized).trim();
    if (!byPath.has(normalized)) {
      byPath.set(normalized, {
        cwd: normalized,
        label,
        sessionId: typeof session.sessionId === "string" ? session.sessionId : undefined,
        active: true,
      });
    }
  }
  if (input.includeInactive === true) {
    for (const [sessionId, entry] of Object.entries(input.mappings ?? {})) {
      const rawCwd = typeof entry?.cwd === "string" ? entry.cwd.trim() : "";
      if (!rawCwd || !path.isAbsolute(rawCwd)) continue;
      const normalized = path.resolve(rawCwd);
      if (byPath.has(normalized)) continue;
      const label = String(entry.projectName || entry.channelName || path.basename(normalized) || normalized).trim();
      byPath.set(normalized, {
        cwd: normalized,
        label,
        sessionId,
        active: false,
      });
    }
  }
  return [...byPath.values()];
}

/**
 * Filter and rank `/new-session cwd` autocomplete choices over known project paths / active sessions,
 * capped at Discord's 25-choice and 100-char limits.
 */
export function filterCwdChoices(
  entries: ReadonlyArray<KnownProjectCwdEntry>,
  query: string,
  preferredCwd?: string | null,
  limit = DISCORD_AUTOCOMPLETE_LIMIT,
): AutocompleteChoice[] {
  const cap = Math.max(0, Math.min(Math.trunc(limit), DISCORD_AUTOCOMPLETE_LIMIT));
  if (cap === 0 || !entries.length) return [];

  const needle = query.trim().toLowerCase();
  const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
  const preferred = preferredCwd && path.isAbsolute(preferredCwd.trim())
    ? path.resolve(preferredCwd.trim())
    : "";

  const scored = entries
    .filter((entry) => typeof entry?.cwd === "string" && entry.cwd.trim().length > 0)
    .map((entry) => {
      const normalized = path.resolve(entry.cwd.trim());
      const base = path.basename(normalized) || normalized;
      const label = (entry.label || base).trim();
      const isPreferred = Boolean(preferred && normalized === preferred);
      const cwdLower = normalized.toLowerCase();
      const labelLower = label.toLowerCase();
      const baseLower = base.toLowerCase();
      const haystack = `${labelLower} ${baseLower} ${cwdLower}`;

      let score: number;
      if (!needle) {
        score = isPreferred ? 0 : entry.active ? 1 : 2;
      } else if (baseLower.startsWith(needle) || labelLower.startsWith(needle)) {
        score = 0;
      } else if (cwdLower.includes(needle) || labelLower.includes(needle)) {
        score = 1;
      } else if (tokens.length > 1 && tokens.every((t) => haystack.includes(t))) {
        score = 2;
      } else {
        score = -1;
      }
      return { entry, normalized, label, isPreferred, score };
    })
    .filter((item) => item.score >= 0)
    .sort((a, b) =>
      a.score - b.score ||
      (a.isPreferred ? 0 : 1) - (b.isPreferred ? 0 : 1) ||
      (a.entry.active ? 0 : 1) - (b.entry.active ? 0 : 1) ||
      a.normalized.localeCompare(b.normalized),
    );

  const seen = new Set<string>();
  const choices: AutocompleteChoice[] = [];
  for (const item of scored) {
    let value: string;
    if (item.normalized.length <= 100) {
      value = item.normalized;
    } else if (item.entry.sessionId && `${NEW_SESSION_SID_VALUE_PREFIX}${item.entry.sessionId}`.length <= 100) {
      value = `${NEW_SESSION_SID_VALUE_PREFIX}${item.entry.sessionId}`;
    } else {
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    const prefix = item.isPreferred ? "✓ " : item.entry.active ? "● " : "";
    const display = item.label && item.label !== item.normalized
      ? `${prefix}${item.label} — ${item.normalized}`
      : `${prefix}${item.normalized}`;
    choices.push({
      name: truncateLine(display, 100),
      value,
    });
    if (choices.length >= cap) break;
  }
  log.debug("filtered cwd autocomplete choices", {
    total: entries.length,
    query: needle.slice(0, 40),
    returned: choices.length,
  });
  return choices;
}

export interface CwdDirectoryProbe {
  exists: boolean;
  isDirectory: boolean;
  realPath?: string;
}

export type CwdValidationResult =
  | { ok: true; cwd: string; realPath?: string }
  | { ok: false; error: string };

function defaultProbeDirectory(dirPath: string): CwdDirectoryProbe {
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return { exists: true, isDirectory: false };
    const realPath = fs.realpathSync(dirPath);
    return { exists: true, isDirectory: true, realPath };
  } catch (err: any) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { exists: false, isDirectory: false };
    }
    return { exists: false, isDirectory: false };
  }
}

/**
 * Validate a user-supplied `/new-session cwd` value before dispatching.
 * Rejects control characters, relative paths, `..` traversal segments, non-directory paths,
 * and paths that neither exist as directories nor match a known live session cwd.
 */
export function validateNewSessionCwd(
  rawCwd: string,
  opts: {
    knownLiveCwds?: Iterable<string>;
    probeDir?: (dirPath: string) => CwdDirectoryProbe;
  } = {},
): CwdValidationResult {
  const trimmed = String(rawCwd ?? "").trim();
  if (!trimmed) {
    return { ok: false, error: "Working directory path cannot be empty." };
  }
  if (trimmed.length > MAX_NEW_SESSION_CWD_CHARS) {
    return { ok: false, error: `Working directory path is too long (max ${MAX_NEW_SESSION_CWD_CHARS} characters).` };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return { ok: false, error: "Working directory path contains invalid control characters." };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, error: "Working directory must be an absolute path." };
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
    return { ok: false, error: "Working directory must not contain `..` path traversal segments." };
  }
  const normalized = path.resolve(trimmed);
  const probe = (opts.probeDir ?? defaultProbeDirectory)(normalized);
  if (probe.exists) {
    if (!probe.isDirectory) {
      return { ok: false, error: `Path \`${normalized}\` is not a directory.` };
    }
    return { ok: true, cwd: normalized, realPath: probe.realPath };
  }
  if (opts.knownLiveCwds) {
    for (const candidate of opts.knownLiveCwds) {
      if (typeof candidate === "string" && path.isAbsolute(candidate.trim()) && path.resolve(candidate.trim()) === normalized) {
        return { ok: true, cwd: normalized };
      }
    }
  }
  return { ok: false, error: `Directory \`${normalized}\` does not exist.` };
}

export interface NewSessionResultPayload {
  ok?: boolean;
  cancelled?: boolean;
  sessionId?: string;
  piSessionId?: string | null;
  cwd?: string;
  name?: string | null;
  model?: string | null;
  modelNotFound?: boolean;
  promptSent?: boolean;
  promptError?: string | null;
  error?: string;
}

/** Format the reply for `/new-session` reporting the spawned session and auto-linked channel. */
export function formatNewSessionResponse(
  payload: NewSessionResultPayload | null | undefined,
  context: {
    sessionName?: string | null;
    cwd?: string | null;
    channelId?: string | null;
    requestedModel?: string | null;
  } = {},
): string {
  if (!payload || payload.ok !== true) {
    if (payload?.cancelled) {
      return "ℹ️ Starting a new session was cancelled.";
    }
    const reason = typeof payload?.error === "string" && payload.error.trim()
      ? payload.error.trim()
      : "Could not start a new session.";
    return `❌ ${reason}`;
  }
  const label = (payload.name || context.sessionName || "Pi session").trim();
  const cwd = (payload.cwd || context.cwd || "").trim();
  const lines: string[] = [`✨ Started a new session in **${label}**`];
  if (cwd) lines.push(`Directory: \`${cwd}\``);
  if (payload.model) {
    lines.push(`Model: \`${payload.model}\``);
  } else if (payload.modelNotFound && context.requestedModel) {
    lines.push(`Model: \`${context.requestedModel}\` was not found — kept session default.`);
  }
  if (payload.promptError) {
    lines.push(`⚠️ Initial prompt failed: ${truncateLine(payload.promptError, 240)}`);
  } else if (payload.promptSent) {
    lines.push("Initial prompt sent.");
  }
  if (context.channelId) {
    lines.push(`Channel: <#${context.channelId}>`);
  }
  const combined = lines.join("\n");
  return combined.length <= DISCORD_TEXT_LIMIT
    ? combined
    : `${combined.slice(0, DISCORD_TEXT_LIMIT - 1)}…`;
}

export interface CommandComparison {
  changed: boolean;
  /** Names whose definition differs, bounded for logging. */
  differing: string[];
}

function canonicalOption(option: any): unknown {
  return {
    type: option.type ?? 3,
    name: option.name,
    description: option.description ?? "",
    required: option.required === true,
    autocomplete: option.autocomplete === true,
    choices: (option.choices ?? []).map((choice: any) => ({ name: choice.name, value: choice.value })),
    options: (option.options ?? []).map(canonicalOption),
  };
}

/**
 * The subset of a command Discord treats as its definition.
 *
 * `contexts` and `integration_types` are application-level: Discord returns them
 * for global commands and as null for guild commands. Including them for a guild
 * scope made every restart look changed, so the PUT reissued command ids and
 * clients answered "This command is outdated" (live report).
 */
export function canonicalCommandShape(command: any, options: { scopeFields?: boolean } = {}): string {
  const scopeFields = options.scopeFields ?? command.contexts != null;
  return JSON.stringify({
    name: command.name,
    description: command.description ?? "",
    type: command.type ?? 1,
    options: (command.options ?? []).map(canonicalOption),
    ...(scopeFields
      ? {
          contexts: [...(command.contexts ?? [])].sort(),
          integration_types: [...(command.integration_types ?? [])].sort(),
        }
      : {}),
    default_member_permissions: command.default_member_permissions ?? null,
  });
}

export function compareCommandPayloads(current: any[], desired: any[]): CommandComparison {
  const live = new Map<string, { shape: string; scopeFields: boolean }>();
  for (const command of current) {
    const scopeFields = command?.contexts != null;
    live.set(String(command?.name ?? "?"), { shape: canonicalCommandShape(command, { scopeFields }), scopeFields });
  }
  const wanted = new Map<string, string>();
  for (const command of desired) {
    const scopeFields = live.get(String(command?.name ?? "?"))?.scopeFields ?? true;
    wanted.set(String(command?.name ?? "?"), canonicalCommandShape(command, { scopeFields }));
  }
  const differing: string[] = [];
  for (const [name, shape] of wanted) {
    if (live.get(name)?.shape !== shape) differing.push(live.has(name) ? name : `+${name}`);
  }
  for (const name of live.keys()) {
    if (!wanted.has(name)) differing.push(`-${name}`);
  }
  if (differing.length) {
    const firstName = differing[0].replace(/^[+-]/, "");
    const liveShape = live.get(firstName)?.shape;
    const wantedShape = wanted.get(firstName);
    if (liveShape && wantedShape && liveShape !== wantedShape) {
      log.debug("command shape diff", { name: firstName, live: liveShape.slice(0, 400), wanted: wantedShape.slice(0, 400) });
    }
    log.debug("command payload differs", {
      current: current.length,
      desired: desired.length,
      added: differing.filter((name) => name.startsWith("+")).length,
      removed: differing.filter((name) => name.startsWith("-")).length,
    });
  }
  log.debug("command payload compared", { commands: current.length, differing: differing.length });
  return { changed: differing.length > 0, differing };
}
