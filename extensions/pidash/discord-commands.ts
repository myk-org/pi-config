/**
 * Guild slash command schemas, autocomplete filtering, response formatting,
 * and command registration comparison.
 *
 * Discord hands back a command object with fields we never set (localizations,
 * empty choice arrays, echo booleans). Comparing raw JSON therefore reports
 * "changed" on every start, which reissues command ids — and a client caching
 * the old ids answers "This command is outdated" when tapped (live report).
 */
import { createLogger } from "../shared/logger.ts";
import type { GlobalAfkPresence } from "../shared/afk-presence.ts";
import { WATCH_OPTION_NAME, type AutocompleteChoice } from "../shared/chat/chat-sessions.ts";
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

/** Canonical guild slash commands registered in the dedicated Discord server. */
export const DISCORD_GUILD_COMMANDS = [
  ["sessions", "List pi sessions — pick one to watch"],
  ["status", "Show the watched session"],
  ["stop", "Interrupt the running turn"],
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
      description: `Usage database is not available yet. Start Status Page (\`/statuspage\`) or wait for usage indexing.${ts ? `\nChecked ${ts}` : ""}`,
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
        noteLine = `Not yet indexed in usage DB; showing live cumulative session totals.`;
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
