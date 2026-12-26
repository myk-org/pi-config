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
import { SETTINGS_KEYS, getEffectiveSettingsLayers } from "../orchestrator/project-settings.ts";
import {
  CATEGORIES,
  buildSettingBreakdown,
  type SettingBreakdown,
} from "../orchestrator/settings-tui-helpers.ts";
import type { WorktreeItem, WorktreeListPayload } from "../shared/types.ts";
import {
  DISCORD_EMBED_COLORS,
  DISCORD_EMBED_FIELD_VALUE_LIMIT,
  DISCORD_EMBED_TITLE_LIMIT,
  DISCORD_TEXT_LIMIT,
  formatDiscordTimestamp,
  truncateLine,
  type DiscordEmbedField,
  type DiscordEmbedPayload,
} from "./discord-format.ts";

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

/** Fixed action choices offered by `/tasks action`. */
export const TASK_ACTION_VALUES = ["list", "complete", "create", "delete"] as const;
export type TaskActionChoice = (typeof TASK_ACTION_VALUES)[number];
export const TASK_ACTION_CHOICES: ReadonlyArray<{ name: TaskActionChoice; value: TaskActionChoice }> =
  TASK_ACTION_VALUES.map((action) => ({ name: action, value: action }));

/** Fixed assignee choices offered by `/tasks assignee`. */
export const TASK_ASSIGNEE_VALUES = ["llm", "user"] as const;
export type TaskAssigneeChoice = (typeof TASK_ASSIGNEE_VALUES)[number];
export const TASK_ASSIGNEE_CHOICES: ReadonlyArray<{ name: string; value: TaskAssigneeChoice }> = [
  { name: "Agent [llm]", value: "llm" },
  { name: "Me [you]", value: "user" },
];

/** Fixed action choices offered by `/worktrees action`. */
export const WORKTREE_ACTION_VALUES = ["list", "prune", "remove"] as const;
export type WorktreeActionChoice = (typeof WORKTREE_ACTION_VALUES)[number];
export const WORKTREE_ACTION_CHOICES: ReadonlyArray<{ name: WorktreeActionChoice; value: WorktreeActionChoice }> =
  WORKTREE_ACTION_VALUES.map((action) => ({ name: action, value: action }));

/** Fixed period choices offered by `/usage period`. */
export const USAGE_PERIOD_VALUES = ["today", "7d", "30d", "all"] as const;
export type UsagePeriodChoice = (typeof USAGE_PERIOD_VALUES)[number];
export const USAGE_PERIOD_CHOICES: ReadonlyArray<{ name: string; value: UsagePeriodChoice }> = [
  { name: "Today", value: "today" },
  { name: "Last 7 days", value: "7d" },
  { name: "Last 30 days", value: "30d" },
  { name: "All time", value: "all" },
];

/** Fixed scope choices offered by `/usage scope`. */
export const USAGE_SCOPE_VALUES = ["session", "project", "all"] as const;
export type UsageScopeChoice = (typeof USAGE_SCOPE_VALUES)[number];
export const USAGE_SCOPE_CHOICES: ReadonlyArray<{ name: string; value: UsageScopeChoice }> = [
  { name: "Session", value: "session" },
  { name: "Project", value: "project" },
  { name: "All", value: "all" },
];

/** Fixed action choices offered by `/mcp action`. */
export const MCP_ACTION_VALUES = ["list", "reconnect", "login", "logout"] as const;
export type McpActionChoice = (typeof MCP_ACTION_VALUES)[number];
export const MCP_ACTION_CHOICES: ReadonlyArray<{ name: McpActionChoice; value: McpActionChoice }> =
  MCP_ACTION_VALUES.map((action) => ({ name: action, value: action }));

/** Fixed action choices offered by `/coms action`. */
export const COMS_ACTION_VALUES = ["list", "queue", "send", "kill", "revive"] as const;
export type ComsActionChoice = (typeof COMS_ACTION_VALUES)[number];
export const COMS_ACTION_CHOICES: ReadonlyArray<{ name: ComsActionChoice; value: ComsActionChoice }> =
  COMS_ACTION_VALUES.map((action) => ({ name: action, value: action }));

/** Fixed action choices offered by `/memory action`. */
export const MEMORY_ACTION_VALUES = ["status", "search", "add", "forget", "dream"] as const;
export type MemoryActionChoice = (typeof MEMORY_ACTION_VALUES)[number];
export const MEMORY_ACTION_CHOICES: ReadonlyArray<{ name: MemoryActionChoice; value: MemoryActionChoice }> =
  MEMORY_ACTION_VALUES.map((action) => ({ name: action, value: action }));

/** Fixed memory categories offered by `/memory category`. */
export const MEMORY_CATEGORY_VALUES = ["preference", "lesson", "pattern", "decision", "done", "mistake"] as const;
export type MemoryCategoryChoice = (typeof MEMORY_CATEGORY_VALUES)[number];
export const MEMORY_CATEGORY_CHOICES: ReadonlyArray<{ name: MemoryCategoryChoice; value: MemoryCategoryChoice }> =
  MEMORY_CATEGORY_VALUES.map((cat) => ({ name: cat, value: cat }));

/** Fixed dream sub-actions offered by `/memory dream_action`. */
export const MEMORY_DREAM_ACTION_VALUES = ["status", "run"] as const;
export type MemoryDreamActionChoice = (typeof MEMORY_DREAM_ACTION_VALUES)[number];
export const MEMORY_DREAM_ACTION_CHOICES: ReadonlyArray<{ name: MemoryDreamActionChoice; value: MemoryDreamActionChoice }> =
  MEMORY_DREAM_ACTION_VALUES.map((action) => ({ name: action, value: action }));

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
  ["tasks", "List, complete, create, or delete session tasks"],
  ["worktrees", "List, prune, or remove git worktrees"],
  ["usage", "Show token and cost usage summary"],
  ["afk", "Turn AFK mode on/off or check status"],
  ["coms", "Manage coms peers (list, queue, send, kill, revive)"],
  ["memory", "Inspect or update project memory (status, search, add, forget, dream)"],
  ["mcp", "List, reconnect, login, or logout MCP servers"],
  ["settings", "View effective pi-config settings (read-only)"],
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
    if (name === "tasks") {
      builder
        .addStringOption((o: any) =>
          o
            .setName("action")
            .setDescription("Action: list (default), complete, create, or delete")
            .addChoices(...TASK_ACTION_CHOICES),
        )
        .addStringOption((o: any) =>
          o.setName("id").setDescription("Task ID (for complete or delete)"),
        )
        .addStringOption((o: any) =>
          o.setName("subject").setDescription("Task subject (for create)"),
        )
        .addStringOption((o: any) =>
          o.setName("description").setDescription("Optional task description (for create)"),
        )
        .addStringOption((o: any) =>
          o.setName("note").setDescription("Optional completion note (for complete)"),
        )
        .addStringOption((o: any) =>
          o
            .setName("assignee")
            .setDescription("Task assignee (for create, default: llm)")
            .addChoices(...TASK_ASSIGNEE_CHOICES),
        );
    }
    if (name === "worktrees") {
      builder
        .addStringOption((o: any) =>
          o
            .setName("action")
            .setDescription("Action: list (default), prune, or remove")
            .addChoices(...WORKTREE_ACTION_CHOICES),
        )
        .addStringOption((o: any) =>
          o
            .setName("target")
            .setDescription("Worktree path or branch to remove (for action: remove)")
            .setAutocomplete(true),
        );
    }
    if (name === "usage") {
      builder
        .addStringOption((o: any) =>
          o
            .setName("period")
            .setDescription("Time period (default: today)")
            .addChoices(...USAGE_PERIOD_CHOICES),
        )
        .addStringOption((o: any) =>
          o
            .setName("scope")
            .setDescription("Scope: session (default), project, or all")
            .addChoices(...USAGE_SCOPE_CHOICES),
        );
    }
    if (name === "afk") {
      builder.addStringOption((o: any) =>
        o
          .setName("action")
          .setDescription("Turn AFK mode on, off, or check status")
          .addChoices(...AFK_ACTION_CHOICES));
    }
    if (name === "mcp") {
      builder.addStringOption((o: any) =>
        o
          .setName("action")
          .setDescription("Action to run (default: list)")
          .addChoices(...MCP_ACTION_CHOICES));
      builder.addStringOption((o: any) =>
        o
          .setName("server")
          .setDescription("MCP server name (omit or 'all' on reconnect to reconnect all)")
          .setAutocomplete(true));
    }
    if (name === "coms") {
      builder.addStringOption((o: any) =>
        o
          .setName("action")
          .setDescription("Action to run (default: list)")
          .addChoices(...COMS_ACTION_CHOICES));
      builder.addStringOption((o: any) =>
        o
          .setName("peer")
          .setDescription("Target peer name (for send, kill, revive)")
          .setAutocomplete(true));
      builder.addStringOption((o: any) =>
        o
          .setName("message")
          .setDescription("Message text to send (for send)"));
      builder.addStringOption((o: any) =>
        o
          .setName("project")
          .setDescription("Optional coms project scope"));
    }
    if (name === "memory") {
      builder.addStringOption((o: any) =>
        o
          .setName("action")
          .setDescription("Action to run (default: status)")
          .addChoices(...MEMORY_ACTION_CHOICES));
      builder.addStringOption((o: any) =>
        o
          .setName("query")
          .setDescription("Search query or memory query/ID to forget"));
      builder.addStringOption((o: any) =>
        o
          .setName("text")
          .setDescription("Memory entry text to add (for add)"));
      builder.addStringOption((o: any) =>
        o
          .setName("category")
          .setDescription("Memory category (for search, add, or forget)")
          .addChoices(...MEMORY_CATEGORY_CHOICES));
      builder.addStringOption((o: any) =>
        o
          .setName("dream_action")
          .setDescription("For dream action: inspect status or start run (default: status)")
          .addChoices(...MEMORY_DREAM_ACTION_CHOICES));
    }
    if (name === "settings") {
      builder.addStringOption((o: any) =>
        o
          .setName("key")
          .setDescription("Specific pi-config setting key to inspect")
          .setAutocomplete(true));
      builder.addStringOption((o: any) =>
        o
          .setName("category")
          .setDescription("Filter settings by category")
          .setAutocomplete(true));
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
  description?: string;
  status?: string;
  assignee?: string;
  blockedBy?: Array<string | number>;
}

/** Extract non-deleted task records from a session `tasks-list` payload. */
export function extractTasksList(payload: unknown): DiscordTaskRecord[] {
  const rawTasks: DiscordTaskRecord[] = Array.isArray((payload as any)?.tasks)
    ? (payload as any).tasks
    : Array.isArray(payload)
      ? payload
      : [];
  return rawTasks.filter((t) => Boolean(t && t.status !== "deleted"));
}

/** Normalize user-supplied task IDs (`#3` or `3` -> `3`). */
export function normalizeTaskId(raw: string): string {
  return String(raw ?? "").trim().replace(/^#+/, "").trim();
}

const MAX_BLOCKERS_PER_TASK = 5;
const MAX_TASK_LINE_CHARS = 240;

/** Format a session's `tasks-list` payload into a clean open-tasks Discord reply. */
export function formatTasksResponse(payload: unknown, sessionName?: string | null): string {
  const visible = extractTasksList(payload);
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

// ── Worktrees formatting & target autocomplete (#1846) ──────────────────────

function worktreeChoiceValue(wt: WorktreeItem): string {
  const rel = String(wt.relativePath ?? "").trim();
  if (rel && rel.length <= 100) return rel;
  const branch = String(wt.branch ?? "").trim();
  if (branch && branch.length <= 100) return branch;
  const full = String(wt.path ?? "").trim();
  return full.length <= 100 ? full : full.slice(-100);
}

/**
 * Filter linked non-current worktrees for `/worktrees target` autocomplete,
 * capped at Discord's 25-choice and 100-char limits.
 */
export function filterWorktreeChoices(
  worktrees: ReadonlyArray<WorktreeItem>,
  query: string,
  limit = DISCORD_AUTOCOMPLETE_LIMIT,
): AutocompleteChoice[] {
  const cap = Math.max(0, Math.min(Math.trunc(limit), DISCORD_AUTOCOMPLETE_LIMIT));
  if (cap === 0 || !worktrees.length) return [];

  const needle = query.trim().toLowerCase();
  const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
  const candidates = worktrees.filter((wt) => wt && !wt.isMain && !wt.isCurrent);

  const scored = candidates.map((wt) => {
    const branch = String(wt.branch ?? "").toLowerCase();
    const rel = String(wt.relativePath ?? "").toLowerCase();
    const full = String(wt.path ?? "").toLowerCase();
    const label = String(wt.label ?? "").toLowerCase();
    const haystack = `${branch} ${rel} ${full} ${label}`;

    let score: number;
    if (!needle) {
      score = wt.canRemove ? 0 : wt.canForceRemove ? 1 : 2;
    } else if (branch.startsWith(needle) || rel.startsWith(needle)) {
      score = 0;
    } else if (branch.includes(needle) || rel.includes(needle)) {
      score = 1;
    } else if (full.includes(needle) || label.includes(needle)) {
      score = 2;
    } else if (tokens.length > 1 && tokens.every((t) => haystack.includes(t))) {
      score = 3;
    } else {
      score = -1;
    }
    return { wt, score };
  });

  const ranked = scored
    .filter((item) => item.score >= 0)
    .sort((a, b) =>
      a.score - b.score ||
      String(a.wt.branch ?? a.wt.relativePath).localeCompare(String(b.wt.branch ?? b.wt.relativePath)),
    );

  const seen = new Set<string>();
  const choices: AutocompleteChoice[] = [];
  for (const { wt } of ranked) {
    const value = worktreeChoiceValue(wt);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const primary = wt.branch || wt.label || wt.relativePath;
    const suffixParts: string[] = [];
    if (wt.relativePath && wt.relativePath !== primary) suffixParts.push(wt.relativePath);
    if ((wt.dirty?.total ?? 0) > 0) suffixParts.push(`${wt.dirty!.total} dirty`);
    if (wt.peers?.length) suffixParts.push("peer active");
    if (wt.locked) suffixParts.push("locked");
    const display = suffixParts.length > 0 ? `${primary} — ${suffixParts.join(" · ")}` : primary;
    choices.push({ name: truncateLine(display, 100), value });
    if (choices.length >= cap) break;
  }
  log.debug("filtered worktree autocomplete choices", {
    total: worktrees.length,
    query: needle.slice(0, 40),
    returned: choices.length,
  });
  return choices;
}

/** Resolve a user-provided worktree target (path, relativePath, branch, or label). */
export function resolveWorktreeTarget(
  worktrees: ReadonlyArray<WorktreeItem>,
  rawTarget: string,
): WorktreeItem | null {
  const target = rawTarget.trim();
  if (!target) return null;
  const exact =
    worktrees.find((wt) => wt.path === target) ??
    worktrees.find((wt) => wt.relativePath === target) ??
    worktrees.find((wt) => wt.branch === target) ??
    worktrees.find((wt) => wt.label === target);
  if (exact) return exact;

  const lower = target.toLowerCase();
  const ciMatches = worktrees.filter(
    (wt) =>
      wt.relativePath.toLowerCase() === lower ||
      (wt.branch && wt.branch.toLowerCase() === lower) ||
      (wt.path.length > 100 && wt.path.slice(-100) === target),
  );
  return ciMatches.length === 1 ? ciMatches[0]! : null;
}

const MAX_WORKTREE_LINE_CHARS = 280;

/** Format a `WorktreeListPayload` from `browser-ops.ts` into a bounded Discord reply. */
export function formatWorktreesResponse(
  payload: WorktreeListPayload,
  sessionName?: string | null,
): string {
  const titlePrefix = sessionName ? `**Worktrees — ${sessionName}**` : "**Worktrees**";
  if (payload.error) {
    return `${titlePrefix}\n❌ ${truncateLine(payload.error, 300)}`;
  }
  if (!payload.worktrees.length) {
    return `${titlePrefix}\nNo git worktrees found.`;
  }

  const headerParts = [
    `${payload.worktrees.length} total`,
    `${payload.linkedCount} linked`,
  ];
  if (payload.dirtyCount > 0) headerParts.push(`${payload.dirtyCount} dirty`);
  const header = `${titlePrefix} (${headerParts.join(" · ")}):`;

  const lines = payload.worktrees.map((wt) => {
    const icon = wt.isMain ? "📌" : wt.locked ? "🔒" : wt.isCurrent ? "📍" : "🌿";
    const branchLabel = wt.branch
      ? `\`${truncateLine(wt.branch, 60)}\``
      : wt.detached && wt.head
        ? `detached \`${wt.head.slice(0, 7)}\``
        : `\`${truncateLine(wt.label || wt.relativePath, 60)}\``;
    const rel = wt.relativePath ? ` · \`${truncateLine(wt.relativePath, 70)}\`` : "";
    const dirtyTotal = wt.dirty?.total ?? 0;
    const dirtyPart = dirtyTotal > 0
      ? ` · ${wt.dirtyText || `${dirtyTotal} dirty`}`
      : " · clean";
    const prPart = wt.pr
      ? (wt.pr.url && /^https?:\/\//i.test(wt.pr.url)
        ? ` · [PR #${wt.pr.number}](${wt.pr.url})`
        : ` · PR #${wt.pr.number}`)
      : "";
    const peersPart = Array.isArray(wt.peers) && wt.peers.length > 0
      ? ` · peer: \`${truncateLine(wt.peers.map((p) => p.name).join(", "), 50)}\``
      : "";
    const tags: string[] = [];
    if (wt.isMain) tags.push("main");
    if (wt.isCurrent) tags.push("current");
    if (wt.locked) tags.push("locked");
    if (wt.prunable) tags.push("prunable");
    const tagPart = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    return truncateLine(`${icon} ${branchLabel}${tagPart}${rel}${dirtyPart}${prPart}${peersPart}`, MAX_WORKTREE_LINE_CHARS);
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
  if (omitted > 0) kept.push(`…and ${omitted} more worktree(s).`);
  return kept.join("\n");
}

// ── Usage Embed formatting (#1846) ──────────────────────────────────────────

export interface UsageModelLike {
  provider: string;
  model: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cache_hit_pct: number;
  cost_usd: number;
  share_pct: number;
}

export interface UsageSessionLike {
  session_key?: string;
  session_id: string;
  session_name: string;
  session_cwd: string;
  is_peer?: boolean;
  parent_session_id?: string;
  turns: number;
  cost_usd: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cache_hit_pct: number;
  models: UsageModelLike[];
}

export interface UsageProjectLike {
  project_key: string;
  project_name: string;
  cost_usd: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cache_hit_pct: number;
  turns: number;
  sessions_count: number;
  models: UsageModelLike[];
  sessions: UsageSessionLike[];
}

export interface UsagePayloadLike {
  period: string;
  db_available: boolean;
  totals: {
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    reasoning_tokens: number;
    total_tokens: number;
    cache_hit_pct: number;
    turns: number;
    sessions: number;
    projects: number;
  };
  models: UsageModelLike[];
  projects: UsageProjectLike[];
}

export interface UsageEmbedInput {
  usage: UsagePayloadLike | null;
  period: UsagePeriodChoice;
  scope: UsageScopeChoice;
  sessionId?: string | null;
  sessionCwd?: string | null;
  sessionName?: string | null;
  liveSessionCostUsd?: number | null;
  liveSessionUsageTotals?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: number;
  } | null;
  updatedAt?: number | string | Date | null;
}

const USAGE_PERIOD_LABELS: Record<UsagePeriodChoice, string> = {
  today: "Today",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  all: "All time",
};

function fmtUsd(val: number): string {
  const n = Number(val) || 0;
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtTok(val: number): string {
  const n = Math.round(Number(val) || 0);
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function normalizePathForMatch(p: string | null | undefined): string {
  return String(p ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function stripWorktreeSuffix(normPath: string): string {
  const idx = normPath.indexOf("/.worktrees/");
  return idx > 0 ? normPath.slice(0, idx) : normPath;
}

function computeHitPct(inp: number, cr: number, cw: number): number {
  const denom = inp + cr + cw;
  if (denom <= 0) return 0;
  return Math.round(((cr / denom) * 100) * 10) / 10;
}

function aggregateModels(lists: ReadonlyArray<ReadonlyArray<UsageModelLike>>, totalCost: number, totalTokens: number): UsageModelLike[] {
  const acc = new Map<string, UsageModelLike>();
  for (const list of lists) {
    for (const m of list) {
      const key = `${m.provider}::${m.model}`;
      const existing = acc.get(key);
      if (!existing) {
        acc.set(key, { ...m });
      } else {
        existing.turns += m.turns;
        existing.input_tokens += m.input_tokens;
        existing.output_tokens += m.output_tokens;
        existing.cache_read_tokens += m.cache_read_tokens;
        existing.cache_write_tokens += m.cache_write_tokens;
        existing.reasoning_tokens += m.reasoning_tokens;
        existing.total_tokens += m.total_tokens;
        existing.cost_usd += m.cost_usd;
      }
    }
  }
  return [...acc.values()]
    .map((m) => ({
      ...m,
      cache_hit_pct: computeHitPct(m.input_tokens, m.cache_read_tokens, m.cache_write_tokens),
      share_pct: totalCost > 0
        ? Math.round(((m.cost_usd / totalCost) * 100) * 10) / 10
        : totalTokens > 0
          ? Math.round(((m.total_tokens / totalTokens) * 100) * 10) / 10
          : 0,
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd || b.total_tokens - a.total_tokens);
}

function clampFieldLines(lines: string[], limit = DISCORD_EMBED_FIELD_VALUE_LIMIT): string {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const add = used === 0 ? line.length : line.length + 1;
    if (used + add > limit - 24) {
      const remaining = lines.length - kept.length;
      if (remaining > 0) kept.push(`…+${remaining} more`);
      break;
    }
    kept.push(line);
    used += add;
  }
  return kept.length > 0 ? kept.join("\n") : "—";
}

function formatModelsField(models: ReadonlyArray<UsageModelLike>, maxRows = 6): string {
  if (!models.length) return "No model usage recorded.";
  const shown = models.slice(0, maxRows);
  const lines = shown.map((m) => {
    const label = m.provider && m.provider !== "unknown" && !m.model.startsWith(`${m.provider}/`)
      ? `${m.provider}/${m.model}`
      : m.model;
    const share = m.share_pct > 0 ? ` (${m.share_pct.toFixed(0)}%)` : "";
    return `• \`${truncateLine(label, 52)}\` — **${fmtUsd(m.cost_usd)}** · ${fmtTok(m.total_tokens)} tok${share}`;
  });
  if (models.length > maxRows) lines.push(`…and ${models.length - maxRows} more model(s).`);
  return clampFieldLines(lines);
}

function findMatchingProject(
  projects: ReadonlyArray<UsageProjectLike>,
  sessionId: string | null | undefined,
  sessionCwd: string | null | undefined,
): UsageProjectLike | null {
  const sid = String(sessionId ?? "").trim();
  if (sid) {
    const bySession = projects.find((p) => p.sessions.some((s) => s.session_id === sid));
    if (bySession) return bySession;
  }
  const normCwd = normalizePathForMatch(sessionCwd);
  if (!normCwd) return null;
  const repoCwd = stripWorktreeSuffix(normCwd);

  const byExactCwd = projects.find((p) =>
    p.sessions.some((s) => {
      const scwd = normalizePathForMatch(s.session_cwd);
      return scwd === normCwd || stripWorktreeSuffix(scwd) === repoCwd;
    }),
  );
  if (byExactCwd) return byExactCwd;

  // Match only full normalized path keys, never ambiguous directory basenames that can collide across repos.
  return (
    projects.find((p) => {
      const keyNorm = normalizePathForMatch(p.project_key);
      return Boolean(keyNorm) && (keyNorm === normCwd || stripWorktreeSuffix(keyNorm) === repoCwd);
    }) ?? null
  );
}

/** Build a clean Discord Embed summarizing token & cost usage across session, project, or all. */
export function buildUsageEmbed(input: UsageEmbedInput): DiscordEmbedPayload {
  const periodLabel = USAGE_PERIOD_LABELS[input.period] ?? input.period;
  const ts = formatDiscordTimestamp(input.updatedAt ?? Date.now(), "R");
  const scope = input.scope;
  const usage = input.usage;
  const allowLiveCumulativeFallback = scope === "session" && input.period === "all";

  if (!usage || !usage.db_available) {
    if (allowLiveCumulativeFallback && (input.liveSessionCostUsd || input.liveSessionUsageTotals?.totalTokens)) {
      const live = input.liveSessionUsageTotals;
      const cost = Number(input.liveSessionCostUsd ?? live?.cost ?? 0) || 0;
      const inp = Number(live?.input ?? 0) || 0;
      const out = Number(live?.output ?? 0) || 0;
      const cr = Number(live?.cacheRead ?? 0) || 0;
      const cw = Number(live?.cacheWrite ?? 0) || 0;
      const totalTok = Number(live?.totalTokens ?? inp + out + cr + cw) || 0;
      const titleName = input.sessionName || "Current session";
      return {
        title: truncateLine(`📊 Usage · ${titleName} (Live Session)`, DISCORD_EMBED_TITLE_LIMIT),
        description: `Historical usage database is not available yet; showing live cumulative session totals.${ts ? `\nUpdated ${ts}` : ""}`,
        color: DISCORD_EMBED_COLORS.info,
        fields: [
          { name: "Cost", value: `**${fmtUsd(cost)}**`, inline: true },
          { name: "Total Tokens", value: fmtTok(totalTok), inline: true },
          { name: "Cache Hit", value: `${computeHitPct(inp, cr, cw).toFixed(1)}%`, inline: true },
          {
            name: "Token Breakdown",
            value: `in ${fmtTok(inp)} · out ${fmtTok(out)} · cache R ${fmtTok(cr)} · cache W ${fmtTok(cw)}`,
            inline: false,
          },
        ],
      };
    }
    return {
      title: truncateLine(`📊 Usage · ${periodLabel}`, DISCORD_EMBED_TITLE_LIMIT),
      description: `No usage is recorded yet. The usage database appears after the first turn of a session that is connected to \`pi-ws-server\`.${ts ? `\nChecked ${ts}` : ""}`,
      color: DISCORD_EMBED_COLORS.ended,
    };
  }

  let scopeTitle: string;
  let totals: {
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    reasoning_tokens: number;
    total_tokens: number;
    cache_hit_pct: number;
    turns: number;
    sessions: number;
    projects: number;
  };
  let models: UsageModelLike[] = [];
  let extraBreakdownField: DiscordEmbedField | null = null;
  let noteLine = "";

  if (scope === "session") {
    const sid = String(input.sessionId ?? "").trim();
    const matchedSessions: UsageSessionLike[] = [];
    const peerSessions: UsageSessionLike[] = [];
    for (const proj of usage.projects) {
      for (const s of proj.sessions) {
        if (sid && s.session_id === sid) matchedSessions.push(s);
        else if (sid && s.is_peer && s.parent_session_id === sid) peerSessions.push(s);
      }
    }
    scopeTitle = input.sessionName || (matchedSessions[0]?.session_name || sid || "Session");

    if (matchedSessions.length === 0) {
      if (allowLiveCumulativeFallback && (input.liveSessionCostUsd || input.liveSessionUsageTotals?.totalTokens)) {
        const live = input.liveSessionUsageTotals;
        const cost = Number(input.liveSessionCostUsd ?? live?.cost ?? 0) || 0;
        const inp = Number(live?.input ?? 0) || 0;
        const out = Number(live?.output ?? 0) || 0;
        const cr = Number(live?.cacheRead ?? 0) || 0;
        const cw = Number(live?.cacheWrite ?? 0) || 0;
        const totalTok = Number(live?.totalTokens ?? inp + out + cr + cw) || 0;
        totals = {
          cost_usd: cost,
          input_tokens: inp,
          output_tokens: out,
          cache_read_tokens: cr,
          cache_write_tokens: cw,
          reasoning_tokens: 0,
          total_tokens: totalTok,
          cache_hit_pct: computeHitPct(inp, cr, cw),
          turns: 0,
          sessions: 1,
          projects: 1,
        };
        noteLine = `Not in the usage database yet; showing live cumulative session totals.`;
      } else {
        return {
          title: truncateLine(`📊 Usage · ${scopeTitle} (${periodLabel})`, DISCORD_EMBED_TITLE_LIMIT),
          description: `No recorded usage for this session in **${periodLabel}**.${ts ? `\nUpdated ${ts}` : ""}`,
          color: DISCORD_EMBED_COLORS.ended,
        };
      }
    } else {
      const inp = matchedSessions.reduce((s, r) => s + r.input_tokens, 0);
      const out = matchedSessions.reduce((s, r) => s + r.output_tokens, 0);
      const cr = matchedSessions.reduce((s, r) => s + r.cache_read_tokens, 0);
      const cw = matchedSessions.reduce((s, r) => s + r.cache_write_tokens, 0);
      const reas = matchedSessions.reduce((s, r) => s + r.reasoning_tokens, 0);
      const tot = matchedSessions.reduce((s, r) => s + r.total_tokens, 0);
      const cost = matchedSessions.reduce((s, r) => s + r.cost_usd, 0);
      const turns = matchedSessions.reduce((s, r) => s + r.turns, 0);
      totals = {
        cost_usd: cost,
        input_tokens: inp,
        output_tokens: out,
        cache_read_tokens: cr,
        cache_write_tokens: cw,
        reasoning_tokens: reas,
        total_tokens: tot,
        cache_hit_pct: computeHitPct(inp, cr, cw),
        turns,
        sessions: matchedSessions.length,
        projects: 1,
      };
      models = aggregateModels(matchedSessions.map((s) => s.models), cost, tot);
      if (peerSessions.length > 0) {
        const peerCost = peerSessions.reduce((s, r) => s + r.cost_usd, 0);
        const peerTok = peerSessions.reduce((s, r) => s + r.total_tokens, 0);
        noteLine = `Spawned peers (${peerSessions.length}): **${fmtUsd(peerCost)}** · ${fmtTok(peerTok)} tok`;
      }
    }
  } else if (scope === "project") {
    const project = findMatchingProject(usage.projects, input.sessionId, input.sessionCwd);
    if (!project) {
      const fallbackName = input.sessionName || "Project";
      return {
        title: truncateLine(`📊 Usage · ${fallbackName} (${periodLabel})`, DISCORD_EMBED_TITLE_LIMIT),
        description: `No recorded project usage in **${periodLabel}**.${ts ? `\nUpdated ${ts}` : ""}`,
        color: DISCORD_EMBED_COLORS.ended,
      };
    }
    scopeTitle = project.project_name || project.project_key;
    totals = {
      cost_usd: project.cost_usd,
      input_tokens: project.input_tokens,
      output_tokens: project.output_tokens,
      cache_read_tokens: project.cache_read_tokens,
      cache_write_tokens: project.cache_write_tokens,
      reasoning_tokens: project.reasoning_tokens,
      total_tokens: project.total_tokens,
      cache_hit_pct: project.cache_hit_pct,
      turns: project.turns,
      sessions: project.sessions_count,
      projects: 1,
    };
    models = project.models;
    if (project.sessions.length > 0) {
      const topSessions = project.sessions.slice(0, 6).map((s) => {
        const name = (s.session_name || "").trim() || s.session_id.slice(0, 8);
        return `• \`${truncateLine(name, 42)}\` — **${fmtUsd(s.cost_usd)}** · ${fmtTok(s.total_tokens)} tok (${s.turns}t)`;
      });
      if (project.sessions.length > 6) {
        topSessions.push(`…and ${project.sessions.length - 6} more session(s).`);
      }
      extraBreakdownField = {
        name: "Top Sessions",
        value: clampFieldLines(topSessions),
        inline: false,
      };
    }
  } else {
    scopeTitle = "All Projects";
    totals = usage.totals;
    models = usage.models;
    if (usage.projects.length > 0) {
      const topProjects = usage.projects.slice(0, 6).map((p) =>
        `• \`${truncateLine(p.project_name || p.project_key, 42)}\` — **${fmtUsd(p.cost_usd)}** · ${fmtTok(p.total_tokens)} tok · ${p.sessions_count}s`,
      );
      if (usage.projects.length > 6) {
        topProjects.push(`…and ${usage.projects.length - 6} more project(s).`);
      }
      extraBreakdownField = {
        name: "Top Projects",
        value: clampFieldLines(topProjects),
        inline: false,
      };
    }
  }

  const tokenParts = [
    `in ${fmtTok(totals.input_tokens)}`,
    `out ${fmtTok(totals.output_tokens)}`,
    `cache R ${fmtTok(totals.cache_read_tokens)}`,
    `cache W ${fmtTok(totals.cache_write_tokens)}`,
  ];
  if (totals.reasoning_tokens > 0) {
    tokenParts.push(`reasoning ${fmtTok(totals.reasoning_tokens)}`);
  }

  const activityParts: string[] = [];
  if (totals.turns > 0) activityParts.push(`${totals.turns} turns`);
  if (scope !== "session") activityParts.push(`${totals.sessions} sessions`);
  if (scope === "all") activityParts.push(`${totals.projects} projects`);

  const fields: DiscordEmbedField[] = [
    { name: "Cost", value: `**${fmtUsd(totals.cost_usd)}**`, inline: true },
    { name: "Total Tokens", value: fmtTok(totals.total_tokens), inline: true },
    { name: "Cache Hit", value: `${totals.cache_hit_pct.toFixed(1)}%`, inline: true },
    { name: "Token Breakdown", value: tokenParts.join(" · "), inline: false },
  ];
  if (activityParts.length > 0) {
    fields.push({ name: "Activity", value: activityParts.join(" · "), inline: true });
  }
  if (models.length > 0) {
    fields.push({ name: "Models", value: formatModelsField(models), inline: false });
  }
  if (extraBreakdownField) {
    fields.push(extraBreakdownField);
  }

  const descParts: string[] = [];
  if (noteLine) descParts.push(noteLine);
  if (ts) descParts.push(`Updated ${ts}`);

  return {
    title: truncateLine(`📊 Usage · ${scopeTitle} (${periodLabel})`, DISCORD_EMBED_TITLE_LIMIT),
    ...(descParts.length > 0 ? { description: descParts.join("\n") } : {}),
    color: totals.total_tokens > 0 || totals.cost_usd > 0 ? DISCORD_EMBED_COLORS.info : DISCORD_EMBED_COLORS.ended,
    fields,
  };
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

function fitBoundedLines(header: string, lines: string[], footer = "", maxChars = DISCORD_TEXT_LIMIT - 20): string {
  const kept: string[] = [header];
  const footerReserve = footer ? footer.length + 1 : 0;
  const budget = Math.max(header.length + 20, maxChars - footerReserve - 40);
  let used = header.length;
  let shown = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) break;
    kept.push(line);
    used += line.length + 1;
    shown += 1;
  }
  const omitted = lines.length - shown;
  if (omitted > 0) kept.push(`…and ${omitted} more.`);
  if (footer) kept.push(footer);
  return kept.join("\n").slice(0, DISCORD_TEXT_LIMIT);
}

// ── /mcp autocomplete & formatters ──────────────────────────────────────────

export interface DiscordMcpServerRecord {
  name?: string;
  server?: string;
  status?: string;
  state?: string;
  tools?: number | unknown[];
  error?: string;
}

export function filterMcpServerChoices(
  servers: ReadonlyArray<DiscordMcpServerRecord>,
  query: string,
  opts: { includeAll?: boolean; limit?: number } = {},
): AutocompleteChoice[] {
  const cap = Math.max(0, Math.min(Math.trunc(opts.limit ?? DISCORD_AUTOCOMPLETE_LIMIT), DISCORD_AUTOCOMPLETE_LIMIT));
  if (cap === 0) return [];
  const needle = query.trim().toLowerCase();
  const seen = new Set<string>();
  const choices: AutocompleteChoice[] = [];

  if (opts.includeAll && (!needle || "all".includes(needle))) {
    seen.add("all");
    choices.push({ name: "all (reconnect all enabled servers)", value: "all" });
  }

  for (const s of servers) {
    if (choices.length >= cap) break;
    const name = String(s?.name ?? s?.server ?? "").trim();
    if (!name || seen.has(name)) continue;
    const status = String(s?.status ?? s?.state ?? "").trim();
    const haystack = `${name} ${status}`.toLowerCase();
    if (needle && !haystack.includes(needle)) continue;
    seen.add(name);
    const label = status ? `${name} (${status})` : name;
    choices.push({ name: truncateLine(label, 100), value: name.slice(0, 100) });
  }
  return choices;
}

export function formatMcpListResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    servers?: DiscordMcpServerRecord[];
    raw?: string;
    error?: string;
  };
  const title = sessionName ? `**MCP Servers — ${sessionName}**` : "**MCP Servers**";
  if (p.error && (!Array.isArray(p.servers) || p.servers.length === 0)) {
    return truncateLine(`${title}\n❌ ${p.error}`, DISCORD_TEXT_LIMIT);
  }
  if (Array.isArray(p.servers)) {
    if (p.servers.length === 0) {
      return `${title}\nNo MCP servers configured.`;
    }
    const lines = p.servers.map((s) => {
      const name = String(s?.name ?? s?.server ?? "?").trim();
      const status = String(s?.status ?? s?.state ?? "unknown").trim();
      const ok = /^(?:ok|connected|running|authenticated)$/i.test(status);
      const icon = ok ? "✅" : /disabled/i.test(status) ? "⏸️" : "❌";
      const toolsCount = typeof s?.tools === "number"
        ? s.tools
        : Array.isArray(s?.tools)
          ? s.tools.length
          : null;
      const toolsPart = toolsCount !== null ? ` · ${toolsCount} tools` : "";
      const errPart = s?.error ? ` — ${truncateLine(String(s.error), 110)}` : "";
      return truncateLine(`${icon} **${name}** — ${status}${toolsPart}${errPart}`, 240);
    });
    return fitBoundedLines(
      `${title} (${p.servers.length}):`,
      lines,
      "Use `/mcp action:reconnect [server]` to reconnect live, or `/mcp action:login|logout server:<name>`.",
    );
  }
  if (typeof p.raw === "string" && p.raw.trim()) {
    return `${title}\n\`\`\`\n${p.raw.trim().slice(0, DISCORD_TEXT_LIMIT - title.length - 16)}\n\`\`\``;
  }
  return `${title}\nNo MCP server data returned.`;
}

export function formatMcpOpResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    op?: string;
    server?: string;
    ok?: boolean;
    output?: string;
    error?: string;
  };
  const op = String(p.op ?? "mcp").trim();
  const server = String(p.server ?? "all").trim();
  const ok = p.ok === true;
  const icon = ok ? "✅" : "❌";
  const scopeLabel = sessionName ? ` (${sessionName})` : "";
  const header = `${icon} **MCP ${op} ${ok ? "succeeded" : "failed"}** — \`${server}\`${scopeLabel}`;
  const detail = String(p.output ?? p.error ?? "").trim();
  if (!detail) return header;
  const maxBody = DISCORD_TEXT_LIMIT - header.length - 16;
  const clipped = detail.length > maxBody ? `${detail.slice(0, Math.max(0, maxBody - 1))}…` : detail;
  return `${header}\n\`\`\`\n${clipped}\n\`\`\``;
}

// ── /coms autocomplete & formatters ─────────────────────────────────────────

export interface DiscordComsPeerRecord {
  name?: string;
  project?: string;
  status?: string;
  busy?: boolean;
  provider?: string;
  model?: string;
  contextUsedPct?: number;
  queueDepth?: number;
  purpose?: string;
  container?: string | null;
  supervised?: boolean;
  stopped?: boolean;
  remote?: boolean;
  machine?: string | null;
  attachCommand?: string | null;
}

export function filterComsPeerChoices(
  peers: ReadonlyArray<DiscordComsPeerRecord>,
  stoppedPeers: ReadonlyArray<DiscordComsPeerRecord>,
  query: string,
  limit = DISCORD_AUTOCOMPLETE_LIMIT,
): AutocompleteChoice[] {
  const cap = Math.max(0, Math.min(Math.trunc(limit), DISCORD_AUTOCOMPLETE_LIMIT));
  if (cap === 0) return [];
  const needle = query.trim().toLowerCase();
  const seen = new Set<string>();
  const choices: AutocompleteChoice[] = [];

  const pushEntries = (list: ReadonlyArray<DiscordComsPeerRecord>, stopped: boolean) => {
    for (const p of list) {
      if (choices.length >= cap) break;
      const name = String(p?.name ?? "").trim();
      if (!name || seen.has(name)) continue;
      const proj = String(p?.project ?? "").trim();
      const hay = `${name} ${proj} ${p?.purpose ?? ""}`.toLowerCase();
      if (needle && !hay.includes(needle)) continue;
      seen.add(name);
      const tag = stopped ? "stopped" : p?.busy ? "busy" : "idle";
      const label = proj ? `${name} (${tag} · ${proj})` : `${name} (${tag})`;
      choices.push({ name: truncateLine(label, 100), value: name.slice(0, 100) });
    }
  };

  pushEntries(peers, false);
  pushEntries(stoppedPeers, true);
  return choices;
}

export function formatComsListResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    peers?: DiscordComsPeerRecord[];
    stoppedPeers?: DiscordComsPeerRecord[];
    self?: { name?: string; project?: string } | null;
    ownProject?: string;
    activeSupervisedPeers?: number;
    maxConcurrentPeers?: number;
  };
  const live = Array.isArray(p.peers) ? p.peers : [];
  const stopped = Array.isArray(p.stoppedPeers) ? p.stoppedPeers : [];
  const project = p.ownProject || p.self?.project || "";
  const titleBase = sessionName ? `**Coms Peers — ${sessionName}**` : "**Coms Peers**";
  const projectPart = project ? ` (\`${project}\`)` : "";
  const capPart =
    typeof p.activeSupervisedPeers === "number" && typeof p.maxConcurrentPeers === "number" && p.maxConcurrentPeers > 0
      ? ` · cap ${p.activeSupervisedPeers}/${p.maxConcurrentPeers}`
      : "";
  const header = `${titleBase}${projectPart}${capPart}`;

  if (live.length === 0 && stopped.length === 0) {
    return `${header}\nNo live or stopped peers in this project.`;
  }

  const lines: string[] = [];
  for (const peer of live) {
    const name = String(peer.name ?? "?").trim();
    const status = peer.busy ? "🟡 busy" : "🟢 idle";
    const ctx = typeof peer.contextUsedPct === "number" ? ` · ctx ${peer.contextUsedPct}%` : "";
    const q = typeof peer.queueDepth === "number" && peer.queueDepth > 0 ? ` · q:${peer.queueDepth}` : "";
    const model = peer.provider && peer.model ? ` · \`${peer.provider}/${peer.model}\`` : peer.model ? ` · \`${peer.model}\`` : "";
    const sandbox = peer.container ? " · 🐳" : "";
    const remoteBadge = peer.remote === true ? (peer.machine ? ` · [remote · ${peer.machine}]` : " · [remote]") : "";
    const purpose = peer.purpose ? ` — ${truncateLine(peer.purpose, 70)}` : "";
    lines.push(truncateLine(`• **${name}** (${status}${ctx}${q}${sandbox}${remoteBadge})${model}${purpose}`, 240));
    const attachCmd =
      peer.remote === true && typeof peer.attachCommand === "string"
        ? peer.attachCommand.replace(/[\r\n`]+/g, " ").trim()
        : "";
    if (attachCmd) {
      lines.push(`  \`${truncateLine(attachCmd, 230)}\``);
    }
  }
  for (const peer of stopped) {
    const name = String(peer.name ?? "?").trim();
    const remoteBadge = peer.remote === true ? (peer.machine ? ` · [remote · ${peer.machine}]` : " · [remote]") : "";
    const purpose = peer.purpose ? ` — ${truncateLine(peer.purpose, 70)}` : "";
    lines.push(truncateLine(`• **${name}** (⚫ stopped · revivable${remoteBadge})${purpose}`, 240));
  }
  return fitBoundedLines(
    `${header} (${live.length} live${stopped.length ? `, ${stopped.length} stopped` : ""}):`,
    lines,
    "Actions: `/coms action:queue`, `send`, `kill`, or `revive`.",
  );
}

export function formatComsQueueResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    items?: Array<{ msg_id?: string; sender_name?: string; status?: string; prompt?: string }>;
    outbound?: Array<{ msg_id?: string; target_name?: string; target_project?: string; status?: string }>;
    active?: boolean;
  };
  const inbound = Array.isArray(p.items) ? p.items : [];
  const outbound = Array.isArray(p.outbound) ? p.outbound : [];
  const title = sessionName ? `**Coms Queue — ${sessionName}**` : "**Coms Queue**";
  if (p.active === false && inbound.length === 0 && outbound.length === 0) {
    return `${title}\nCOMS is not active in this session.`;
  }
  if (inbound.length === 0 && outbound.length === 0) {
    return `${title}\nInbound: empty · Outbound: empty.`;
  }
  const lines: string[] = [];
  if (inbound.length > 0) {
    lines.push(`**Inbound (${inbound.length}):**`);
    for (const item of inbound) {
      const id = String(item.msg_id ?? "?").slice(0, 12);
      const sender = String(item.sender_name ?? "unknown");
      const status = String(item.status ?? "pending");
      const preview = truncateLine(String(item.prompt ?? "").replace(/\s+/g, " ").trim(), 100);
      lines.push(truncateLine(`• \`${id}\` [${status}] from **${sender}**: ${preview || "(empty)"}`, 240));
    }
  } else {
    lines.push("**Inbound:** empty");
  }
  if (outbound.length > 0) {
    lines.push(`**Outbound pending (${outbound.length}):**`);
    for (const item of outbound) {
      const id = String(item.msg_id ?? "?").slice(0, 12);
      const target = String(item.target_name ?? "unknown");
      const proj = item.target_project ? ` (${item.target_project})` : "";
      lines.push(truncateLine(`• \`${id}\` [pending] → **${target}**${proj}`, 240));
    }
  } else {
    lines.push("**Outbound pending:** empty");
  }
  return fitBoundedLines(title, lines);
}

// ── /memory formatters ──────────────────────────────────────────────────────

export function formatMemoryStatusResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    usagePct?: number | null;
    topics?: Array<{ name?: string; entryCount?: number; hotness?: number }>;
    lint?: { lastRunAt?: string; totalInput?: number; kept?: number; expired?: number; stale?: number; deduped?: number } | null;
    provenance?: { verifiedQuotes?: number; unverifiedQuotes?: number; withSourceSession?: number } | null;
    error?: string;
  };
  const title = sessionName ? `**Project Memory — ${sessionName}**` : "**Project Memory**";
  if (p.error) return truncateLine(`${title}\n❌ ${p.error}`, DISCORD_TEXT_LIMIT);
  const topics = Array.isArray(p.topics) ? p.topics : [];
  const lines: string[] = [];
  if (typeof p.usagePct === "number" && Number.isFinite(p.usagePct)) {
    lines.push(`Injection budget: **${p.usagePct}%**`);
  }
  if (topics.length === 0) {
    lines.push("Topics: none");
  } else {
    lines.push(`Topics (${topics.length}):`);
    for (const t of topics) {
      lines.push(`• **${String(t.name ?? "?")}** — ${t.entryCount ?? 0} entries (🔥${t.hotness ?? 0})`);
    }
  }
  if (p.lint) {
    lines.push(
      `Last lint (${p.lint.lastRunAt ?? "?"}): checked ${p.lint.totalInput ?? 0} · kept ${p.lint.kept ?? 0} · expired ${p.lint.expired ?? 0} · stale ${p.lint.stale ?? 0} · deduped ${p.lint.deduped ?? 0}`,
    );
  }
  if (p.provenance) {
    lines.push(
      `Provenance: ${p.provenance.verifiedQuotes ?? 0} verified · ${p.provenance.unverifiedQuotes ?? 0} unverified · ${p.provenance.withSourceSession ?? 0} with session`,
    );
  }
  return fitBoundedLines(
    title,
    lines,
    "Actions: `/memory action:search`, `add`, `forget`, or `dream`.",
  );
}

export function formatMemorySearchResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    ok?: boolean;
    query?: string;
    results?: Array<{ id?: string; category?: string; text?: string; pinned?: boolean; score?: number; evidenceCount?: number }>;
    error?: string;
  };
  const query = String(p.query ?? "").trim();
  const title = sessionName
    ? `**Memory Search — ${sessionName}** (\`${truncateLine(query, 60)}\`)`
    : `**Memory Search** (\`${truncateLine(query, 60)}\`)`;
  if (p.ok === false || p.error) {
    return truncateLine(`${title}\n❌ ${p.error || "Memory search failed."}`, DISCORD_TEXT_LIMIT);
  }
  const results = Array.isArray(p.results) ? p.results : [];
  if (results.length === 0) {
    return `${title}\nNo memories matched \`${truncateLine(query, 60)}\`.`;
  }
  const lines = results.map((r) => {
    const id = r.id ? `\`${r.id}\` ` : "";
    const pin = r.pinned ? " 📌" : "";
    const cat = String(r.category ?? "lesson");
    const text = truncateLine(String(r.text ?? ""), 150);
    return truncateLine(`• ${id}[${cat}] ${text}${pin}`, 240);
  });
  return fitBoundedLines(`${title} — ${results.length} match(es):`, lines);
}

export function formatMemoryAddResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    ok?: boolean;
    status?: string;
    category?: string;
    message?: string;
  };
  const icon = p.ok ? "✅" : "❌";
  const scope = sessionName ? ` (${sessionName})` : "";
  const msg = String(p.message ?? (p.ok ? "Memory saved." : "Failed to save memory.")).trim();
  return truncateLine(`${icon} **Memory add**${scope}: ${msg}`, DISCORD_TEXT_LIMIT);
}

export function formatMemoryForgetResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    ok?: boolean;
    ambiguous?: boolean;
    candidates?: Array<{ id?: string; category?: string; text?: string }>;
    message?: string;
  };
  const icon = p.ok ? "✅" : p.ambiguous ? "⚠️" : "❌";
  const scope = sessionName ? ` (${sessionName})` : "";
  const header = `${icon} **Memory forget**${scope}: ${String(p.message ?? (p.ok ? "Removed." : "Not found.")).trim()}`;
  if (p.ambiguous && Array.isArray(p.candidates) && p.candidates.length > 0) {
    const lines = p.candidates.map((c) =>
      truncateLine(`• \`${c.id ?? "?"}\` [${c.category ?? "?"}] ${truncateLine(String(c.text ?? ""), 140)}`, 220),
    );
    return fitBoundedLines(header, lines);
  }
  return truncateLine(header, DISCORD_TEXT_LIMIT);
}

export function formatMemoryDreamResponse(payload: unknown, sessionName?: string | null): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as {
    ok?: boolean;
    action?: string;
    inFlight?: boolean;
    message?: string;
    error?: string;
  };
  const isStatus = p.action === "status";
  const icon = isStatus ? "🌙" : p.ok ? "✨" : p.inFlight ? "⏳" : "❌";
  const scope = sessionName ? ` (${sessionName})` : "";
  const header = `${icon} **Memory Dream${isStatus ? " Status" : ""}**${scope}`;
  const body = String(p.message ?? p.error ?? (p.ok ? "Dream completed." : "Dream failed.")).trim();
  return truncateLine(`${header}\n${body}`, DISCORD_TEXT_LIMIT);
}

// ── /settings (strictly read-only) autocomplete & formatter ─────────────────

export function filterSettingKeyChoices(query: string, limit = DISCORD_AUTOCOMPLETE_LIMIT): AutocompleteChoice[] {
  const cap = Math.max(0, Math.min(Math.trunc(limit), DISCORD_AUTOCOMPLETE_LIMIT));
  if (cap === 0) return [];
  const needle = query.trim().toLowerCase();
  const keys = Object.keys(SETTINGS_KEYS);
  const scored: Array<{ key: string; rank: number }> = [];
  for (const key of keys) {
    const lower = key.toLowerCase();
    const group = (SETTINGS_KEYS[key]?.group || "Other").toLowerCase();
    let rank = -1;
    if (!needle) rank = 0;
    else if (lower.startsWith(needle)) rank = 0;
    else if (lower.includes(needle)) rank = 1;
    else if (group.includes(needle)) rank = 2;
    if (rank >= 0) scored.push({ key, rank });
  }
  scored.sort((a, b) => a.rank - b.rank || a.key.localeCompare(b.key));
  return scored.slice(0, cap).map(({ key }) => {
    const group = SETTINGS_KEYS[key]?.group || "Other";
    return {
      name: truncateLine(`${key} (${group})`, 100),
      value: key.slice(0, 100),
    };
  });
}

export function filterSettingCategoryChoices(query: string, limit = DISCORD_AUTOCOMPLETE_LIMIT): AutocompleteChoice[] {
  const cap = Math.max(0, Math.min(Math.trunc(limit), DISCORD_AUTOCOMPLETE_LIMIT));
  if (cap === 0) return [];
  const needle = query.trim().toLowerCase();
  const labels = CATEGORIES.map((c) => c.label);
  const matches = labels.filter((label) => !needle || label.toLowerCase().includes(needle));
  return matches.slice(0, cap).map((label) => ({
    name: truncateLine(label, 100),
    value: label.slice(0, 100),
  }));
}

function formatSettingDisplayValue(value: unknown, maxLen = 80): string {
  if (value === null || value === undefined) return "*(unset)*";
  if (typeof value === "boolean" || typeof value === "number") return `\`${String(value)}\``;
  if (typeof value === "string") {
    return value === "" ? "`\"\"`" : `\`${truncateLine(value, maxLen)}\``;
  }
  try {
    const serialized = JSON.stringify(value);
    return `\`${truncateLine(serialized, maxLen)}\``;
  } catch {
    return `\`${truncateLine(String(value), maxLen)}\``;
  }
}

function sourceBadge(source: SettingBreakdown["source"]): string {
  switch (source) {
    case "P":
      return "[P]";
    case "G":
      return "[G]";
    case "P+G":
      return "[P+G]";
    case "E":
      return "[E]";
    default:
      return "[D]";
  }
}

/**
 * Strictly read-only formatter for Discord `/settings` (optional `key` or `category` filter).
 * Uses `buildSettingBreakdown` so all secrets are masked and inline credentials are redacted.
 */
export function formatSettingsResponse(
  cwd: string,
  opts: { key?: string | null; category?: string | null; sessionName?: string | null } = {},
): string {
  const keyQuery = String(opts.key ?? "").trim();
  const categoryQuery = String(opts.category ?? "").trim();
  const sessionSuffix = opts.sessionName ? ` — ${opts.sessionName}` : "";
  const readOnlyFooter = "Read-only · `P`=Project `G`=Global `E`=Env `D`=Default · Edit via `/pi-config-settings` or PiDash Settings.";

  const layers = getEffectiveSettingsLayers(cwd, { verifyFresh: true }) as {
    global: Record<string, unknown>;
    project: Record<string, unknown>;
  };

  if (keyQuery) {
    const exactKey = Object.keys(SETTINGS_KEYS).find((k) => k.toLowerCase() === keyQuery.toLowerCase());
    if (!exactKey) {
      const suggestions = filterSettingKeyChoices(keyQuery, 5).map((c) => `\`${c.value}\``);
      const hint = suggestions.length ? `\nDid you mean: ${suggestions.join(", ")}?` : "";
      return `**Settings${sessionSuffix}**\nUnknown setting key \`${truncateLine(keyQuery, 60)}\`.${hint}`;
    }
    const entry = buildSettingBreakdown(cwd, exactKey, layers);
    if (!entry) {
      return `**Settings${sessionSuffix}**\nSetting \`${exactKey}\` is unavailable.`;
    }
    const flags: string[] = [];
    if (entry.global_only) flags.push("🌐 global-only");
    const flagText = flags.length ? ` (${flags.join(" · ")})` : "";
    const lines = [
      `**Setting \`${entry.key}\`${sessionSuffix}**${flagText}`,
      `Category: **${entry.category}** · Type: \`${entry.type}\``,
      `Effective: ${formatSettingDisplayValue(entry.effective, 140)} **${sourceBadge(entry.source)}**`,
      `Scopes: project=${formatSettingDisplayValue(entry.scopes.project, 60)} · env=${formatSettingDisplayValue(entry.scopes.env, 60)} · global=${formatSettingDisplayValue(entry.scopes.global, 60)} · default=${formatSettingDisplayValue(entry.scopes.default, 60)}`,
      ...(entry.env_var ? [`Env var: \`${entry.env_var}\``] : []),
      truncateLine(entry.description, 220),
      readOnlyFooter,
    ];
    return lines.join("\n").slice(0, DISCORD_TEXT_LIMIT);
  }

  if (categoryQuery) {
    const matchedCat = CATEGORIES.find((c) => c.label.toLowerCase() === categoryQuery.toLowerCase())
      ?? CATEGORIES.find((c) => c.label.toLowerCase().includes(categoryQuery.toLowerCase()));
    if (!matchedCat) {
      const names = CATEGORIES.map((c) => `\`${c.label}\``).join(", ");
      return truncateLine(
        `**Settings${sessionSuffix}**\nUnknown category \`${truncateLine(categoryQuery, 60)}\`.\nAvailable categories: ${names}`,
        DISCORD_TEXT_LIMIT,
      );
    }
    const lines = matchedCat.keys
      .map((k) => buildSettingBreakdown(cwd, k, layers))
      .filter((b): b is SettingBreakdown => b !== null)
      .map((b) =>
        truncateLine(
          `• **${sourceBadge(b.source)}** \`${b.key}\` = ${formatSettingDisplayValue(b.effective, 70)}`,
          220,
        ),
      );
    return fitBoundedLines(
      `**Settings — ${matchedCat.label}${sessionSuffix}** (${lines.length} keys):`,
      lines,
      readOnlyFooter,
    );
  }

  // Default summary: show all non-default overrides (P/G/E) + category overview
  const allBreakdowns = Object.keys(SETTINGS_KEYS)
    .map((k) => buildSettingBreakdown(cwd, k, layers))
    .filter((b): b is SettingBreakdown => b !== null);
  const overrides = allBreakdowns.filter((b) => b.source !== "D");
  const lines: string[] = [];
  if (overrides.length === 0) {
    lines.push("All settings are currently using defaults (`[D]`).");
  } else {
    lines.push(`**Active overrides (${overrides.length}/${allBreakdowns.length}):**`);
    for (const b of overrides) {
      lines.push(
        truncateLine(
          `• **${sourceBadge(b.source)}** \`${b.key}\` = ${formatSettingDisplayValue(b.effective, 70)}`,
          220,
        ),
      );
    }
  }
  const catSummary = CATEGORIES.map((c) => `\`${c.label}\` (${c.keys.length})`).join(", ");
  lines.push(`**Categories:** ${catSummary}`);
  return fitBoundedLines(
    `**Settings${sessionSuffix}** (read-only · ${allBreakdowns.length} total):`,
    lines,
    `${readOnlyFooter}\nFilter with \`/settings key:<name>\` or \`/settings category:<group>\`.`,
  );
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
