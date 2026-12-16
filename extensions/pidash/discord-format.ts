/**
 * Discord defaults, embed builders, and native `<t:UNIX:R>` timestamp helpers
 * over the shared chat layer (pure — no discord.js runtime dependency).
 */

import { chunkDiscordText, truncateLine } from "../shared/chat/chat-format.ts";

export {
  chunkDiscordText,
  truncateLine,
  escapeDiscordMarkdown,
  DEFAULT_TEXT_LIMIT,
} from "../shared/chat/chat-format.ts";

/** Discord's hard limit for a single message's content. */
export const DISCORD_TEXT_LIMIT = 2000;
export const DISCORD_EMBED_TITLE_LIMIT = 256;
export const DISCORD_EMBED_DESCRIPTION_LIMIT = 4096;
export const DISCORD_EMBED_FIELD_VALUE_LIMIT = 1024;
/** Leave headroom under 4096 so footer/timestamp lines never overflow an embed description. */
export const DISCORD_PROMPT_EMBED_MAX_BODY = 3800;

/**
 * Suppress every mention in agent output. Model output is untrusted text: an
 * `@everyone` or a role name inside a code block would otherwise ping the whole
 * server. Spread this into every `channel.send({ content, ...NO_MENTIONS })`.
 */
export const NO_MENTIONS = { allowedMentions: { parse: [] as string[] } };

/** Scannable color palette for Discord Embeds (#1828). */
export const DISCORD_EMBED_COLORS = {
  /** Idle session / clean success / answered prompt. */
  idle: 0x2ecc71,
  /** Busy/working session / active progress. */
  busy: 0x3498db,
  /** Ended/disconnected session / expired prompt. */
  ended: 0x95a5a6,
  /** Interactive ask_user prompts & approvals. */
  prompt: 0xf39c12,
  /** Errors & cancellations. */
  error: 0xe74c3c,
  /** Informational cards (tasks, diff, status). */
  info: 0x5865f2,
} as const;

export type DiscordTimestampStyle = "R" | "f" | "F" | "t" | "T" | "d" | "D";

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

/** Plain Discord API embed object accepted directly by `discord.js` `{ embeds: [...] }`. */
export interface DiscordEmbedPayload {
  title?: string;
  description?: string;
  color?: number;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
}

/**
 * Format an epoch ms number, ISO string, or Date as a Discord native timestamp
 * (`<t:UNIX:R>` by default). Returns `null` when the input cannot be parsed.
 */
export function formatDiscordTimestamp(
  value: number | string | Date | null | undefined,
  style: DiscordTimestampStyle = "R",
): string | null {
  if (value === null || value === undefined || value === "") return null;
  let ms: number;
  if (typeof value === "number") {
    ms = value;
  } else if (value instanceof Date) {
    ms = value.getTime();
  } else {
    ms = Date.parse(value);
  }
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/**
 * Compute context window fill percentage matching PiDash `InfoBar.tsx`
 * (`(input + cacheRead + cacheWrite) / contextWindow * 100`, rounded to 1 decimal).
 */
export function computeContextPercent(
  tokens: { input?: number; cacheRead?: number; cacheWrite?: number } | null | undefined,
  contextWindow: number | null | undefined,
): number | null {
  if (!tokens || typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return null;
  }
  const input = typeof tokens.input === "number" && Number.isFinite(tokens.input) ? Math.max(0, tokens.input) : 0;
  const cacheRead = typeof tokens.cacheRead === "number" && Number.isFinite(tokens.cacheRead) ? Math.max(0, tokens.cacheRead) : 0;
  const cacheWrite = typeof tokens.cacheWrite === "number" && Number.isFinite(tokens.cacheWrite) ? Math.max(0, tokens.cacheWrite) : 0;
  const promptTokens = input + cacheRead + cacheWrite;
  if (promptTokens <= 0) return 0;
  return Math.round(((promptTokens / contextWindow) * 100) * 10) / 10;
}

function clampEmbedDescription(text: string, limit = DISCORD_EMBED_DESCRIPTION_LIMIT): string {
  const trimmed = text.trimEnd();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function inlineCodeField(raw: string | null | undefined, maxChars = DISCORD_EMBED_FIELD_VALUE_LIMIT - 2): string {
  const cleaned = String(raw ?? "").replace(/[`\r\n]+/g, " ").trim();
  if (!cleaned) return "—";
  return `\`${truncateLine(cleaned, maxChars)}\``;
}

export type SessionHeaderState = "idle" | "busy" | "ended";

export interface SessionHeaderEmbedInput {
  projectName: string;
  state: SessionHeaderState;
  gitBranch?: string | null;
  model?: string | null;
  cwd?: string | null;
  contextPercent?: number | null;
  openTasks?: number | null;
  supervisedPeer?: boolean;
  comsName?: string | null;
  startedAt?: number | string | Date | null;
  updatedAt?: number | string | Date | null;
}

/** Build the color-coded live pinned Session Header Card embed (#1828). */
export function buildSessionHeaderEmbed(input: SessionHeaderEmbedInput): DiscordEmbedPayload {
  const project = String(input.projectName ?? "").trim() || "pi";
  const badge = input.state === "busy" ? "🔵" : input.state === "ended" ? "⚫" : "🟢";
  const stateLabel = input.state === "busy" ? "Working" : input.state === "ended" ? "Ended" : "Idle";
  const roleTag = input.supervisedPeer ? ` · peer ${input.comsName || "supervised"}` : "";
  const title = truncateLine(`${badge} ${project}${roleTag} — ${stateLabel}`, DISCORD_EMBED_TITLE_LIMIT);

  const contextValue =
    typeof input.contextPercent === "number" && Number.isFinite(input.contextPercent)
      ? `${Math.max(0, input.contextPercent).toFixed(1)}%`
      : "—";
  const tasksValue =
    typeof input.openTasks === "number" && Number.isFinite(input.openTasks) && input.openTasks >= 0
      ? String(Math.floor(input.openTasks))
      : "—";
  const startedValue = formatDiscordTimestamp(input.startedAt, "R") ?? "—";
  const updatedValue = formatDiscordTimestamp(input.updatedAt, "R") ?? "—";

  const fields: DiscordEmbedField[] = [
    { name: "Branch", value: inlineCodeField(input.gitBranch, 120), inline: true },
    { name: "Model", value: inlineCodeField(input.model, 120), inline: true },
    { name: "Context", value: contextValue, inline: true },
    { name: "Open Tasks", value: tasksValue, inline: true },
    { name: "Started", value: startedValue, inline: true },
    { name: "Updated", value: updatedValue, inline: true },
  ];
  if (input.cwd && input.cwd.trim()) {
    fields.push({ name: "CWD", value: inlineCodeField(input.cwd, 900), inline: false });
  }

  return {
    title,
    color: DISCORD_EMBED_COLORS[input.state],
    fields,
  };
}

export interface PromptEmbedInput {
  body: string;
  projectName?: string | null;
  channelName?: string | null;
  sessionChannelId?: string | null;
  createdAt?: number | string | Date | null;
  outcome?: "answered" | "cancelled" | "expired" | "answered_in_tui" | null;
  settledAt?: number | string | Date | null;
}

const PROMPT_OUTCOME_META: Record<
  NonNullable<PromptEmbedInput["outcome"]>,
  { label: string; color: number }
> = {
  answered: { label: "✅ Answered", color: DISCORD_EMBED_COLORS.idle },
  cancelled: { label: "❌ Cancelled", color: DISCORD_EMBED_COLORS.error },
  expired: { label: "⏱ Expired", color: DISCORD_EMBED_COLORS.ended },
  answered_in_tui: { label: "✅ Answered in TUI", color: DISCORD_EMBED_COLORS.idle },
};

/** Build a color-coded Embed for interactive `ask_user` / approval prompts (amber while waiting). */
export function buildPromptEmbed(input: PromptEmbedInput): DiscordEmbedPayload {
  const project = String(input.projectName ?? "").trim();
  const channel = String(input.channelName ?? "").trim();
  const contextTag = project
    ? (channel && channel !== project ? `${project} / #${channel}` : project)
    : null;
  const outcomeMeta = input.outcome ? PROMPT_OUTCOME_META[input.outcome] : null;
  const title = truncateLine(
    outcomeMeta
      ? `${outcomeMeta.label}${contextTag ? ` · ${contextTag}` : ""}`
      : `🟡 Input Needed${contextTag ? ` · ${contextTag}` : ""}`,
    DISCORD_EMBED_TITLE_LIMIT,
  );

  const askedTs = formatDiscordTimestamp(input.createdAt, "R");
  const settledTs = outcomeMeta ? formatDiscordTimestamp(input.settledAt, "R") : null;
  const metaParts: string[] = [];
  if (input.sessionChannelId) metaParts.push(`Channel: <#${input.sessionChannelId}>`);
  if (askedTs) metaParts.push(`Asked ${askedTs}`);
  if (outcomeMeta) metaParts.push(settledTs ? `${outcomeMeta.label} ${settledTs}` : outcomeMeta.label);

  const metaLine = metaParts.length > 0 ? `\n\n${metaParts.join(" · ")}` : "";
  const budget = Math.max(100, DISCORD_EMBED_DESCRIPTION_LIMIT - metaLine.length);
  const description = `${clampEmbedDescription(input.body, budget)}${metaLine}`;

  return {
    title,
    description,
    color: outcomeMeta ? outcomeMeta.color : DISCORD_EMBED_COLORS.prompt,
  };
}

export interface ErrorEmbedInput {
  title?: string | null;
  message: string;
  source?: string | null;
  timestamp?: number | string | Date | null;
}

/** Build a red color-coded Discord Embed for session/command errors with `<t:UNIX:R>`. */
export function buildErrorEmbed(input: ErrorEmbedInput): DiscordEmbedPayload {
  const rawTitle = String(input.title ?? "").trim() || "Error";
  const source = String(input.source ?? "").trim();
  const title = truncateLine(
    source ? `❌ ${rawTitle} · ${source}` : `❌ ${rawTitle}`,
    DISCORD_EMBED_TITLE_LIMIT,
  );
  const ts = formatDiscordTimestamp(input.timestamp, "R");
  const suffix = ts ? `\n\nOccurred ${ts}` : "";
  const budget = Math.max(100, DISCORD_EMBED_DESCRIPTION_LIMIT - suffix.length);
  const description = `${clampEmbedDescription(input.message || "An error occurred.", budget)}${suffix}`;

  return {
    title,
    description,
    color: DISCORD_EMBED_COLORS.error,
  };
}

export interface TaskItemLike {
  id?: string | number;
  subject?: string;
  status?: string;
  assignee?: string;
}

/** Build a concise color-coded Discord Embed summarizing a session's tasks. */
export function buildTasksEmbed(opts: {
  sessionName: string;
  tasks: ReadonlyArray<TaskItemLike>;
  updatedAt?: number | string | Date | null;
}): DiscordEmbedPayload {
  const visible = opts.tasks.filter((t) => t && t.status !== "deleted");
  const inProgress = visible.filter((t) => t.status === "in_progress");
  const pending = visible.filter((t) => t.status === "pending");
  const completed = visible.filter((t) => t.status === "completed");
  const open = [...inProgress, ...pending];

  const color =
    inProgress.length > 0
      ? DISCORD_EMBED_COLORS.busy
      : open.length === 0
        ? DISCORD_EMBED_COLORS.idle
        : DISCORD_EMBED_COLORS.info;

  const lines: string[] = [];
  if (open.length === 0) {
    lines.push(completed.length > 0 ? `All **${completed.length}** task(s) completed.` : "No tasks in this session.");
  } else {
    for (const t of open.slice(0, 20)) {
      const icon = t.status === "in_progress" ? "🔄" : "⬜";
      const idPart = t.id !== undefined ? `#${t.id} ` : "";
      const assigneePart = t.assignee === "user" ? " `[you]`" : "";
      lines.push(`${icon} **${idPart}**${truncateLine(String(t.subject ?? "Untitled"), 140)}${assigneePart}`);
    }
    if (open.length > 20) {
      lines.push(`…and ${open.length - 20} more open task(s).`);
    }
    if (completed.length > 0) {
      lines.push("", `✅ ${completed.length} completed`);
    }
  }

  const ts = formatDiscordTimestamp(opts.updatedAt, "R");
  if (ts) lines.push("", `Updated ${ts}`);

  return {
    title: truncateLine(`📋 Tasks · ${opts.sessionName} (${open.length} open)`, DISCORD_EMBED_TITLE_LIMIT),
    description: clampEmbedDescription(lines.join("\n")),
    color,
  };
}

/**
 * Split a long prompt body so overflow prefix chunks can be sent ahead of the
 * final interactive amber embed (guaranteeing every approval/ask_user prompt
 * renders with an amber embed and settles cleanly without truncating content).
 */
export function splitPromptForEmbed(
  body: string,
  maxEmbedBody = DISCORD_PROMPT_EMBED_MAX_BODY,
): { prefixChunks: string[]; embedBody: string } {
  const trimmed = body.trimEnd();
  if (trimmed.length <= maxEmbedBody) {
    return { prefixChunks: [], embedBody: trimmed };
  }
  const chunks = chunkDiscordText(trimmed, DISCORD_TEXT_LIMIT);
  if (chunks.length <= 1) {
    return { prefixChunks: [], embedBody: clampEmbedDescription(trimmed, maxEmbedBody) };
  }
  const embedBody = chunks[chunks.length - 1]!;
  return { prefixChunks: chunks.slice(0, -1), embedBody };
}

export type DiffUnavailableReason = "none" | "loopback" | "unreachable";

/** Build a color-coded Discord Embed for PiDiff links (`🔀 Diff` button and `/diff`). */
export function buildDiffEmbed(opts: {
  sessionName: string;
  url: string | null;
  unavailableReason?: DiffUnavailableReason;
  branch?: string | null;
  updatedAt?: number | string | Date | null;
}): DiscordEmbedPayload {
  const ts = formatDiscordTimestamp(opts.updatedAt, "R");
  const parts: string[] = [];
  if (opts.url) {
    parts.push(`Diff viewer: ${opts.url}`);
  } else if (opts.unavailableReason === "loopback") {
    parts.push("Diff viewer is bound to loopback only (`127.0.0.1`) and cannot be opened remotely from Discord.");
  } else if (opts.unavailableReason === "unreachable") {
    parts.push("Diff viewer is configured but currently unreachable.");
  } else {
    parts.push("No diff viewer is running for this session.");
  }
  if (opts.branch) parts.push(`**Branch:** ${inlineCodeField(opts.branch, 120)}`);
  if (ts) parts.push(`Checked ${ts}`);

  return {
    title: truncateLine(`🔀 Diff · ${opts.sessionName}`, DISCORD_EMBED_TITLE_LIMIT),
    description: clampEmbedDescription(parts.join("\n")),
    color: opts.url ? DISCORD_EMBED_COLORS.info : DISCORD_EMBED_COLORS.ended,
  };
}

/** Build a color-coded Discord Embed for `/status` (green idle, blue busy, gray detached). */
export function buildStatusEmbed(opts: {
  sessionName: string;
  state: SessionHeaderState;
  model?: string | null;
  thinkingLevel?: string | null;
  branch?: string | null;
  cwd?: string | null;
  contextPercent?: number | null;
  openTasks?: number | null;
  supportsImages?: boolean;
  container?: boolean;
  startedAt?: number | string | Date | null;
  updatedAt?: number | string | Date | null;
}): DiscordEmbedPayload {
  const badge = opts.state === "busy" ? "🔵" : opts.state === "ended" ? "⚫" : "🟢";
  const stateLabel = opts.state === "busy" ? "Working" : opts.state === "ended" ? "Detached" : "Idle";
  const modelText = opts.model
    ? `${inlineCodeField(opts.model, 100)}${opts.thinkingLevel ? ` · thinking \`${opts.thinkingLevel}\`` : ""}`
    : "—";
  const ctxValue =
    typeof opts.contextPercent === "number" && Number.isFinite(opts.contextPercent)
      ? `${Math.max(0, opts.contextPercent).toFixed(1)}%`
      : "—";
  const tasksValue =
    typeof opts.openTasks === "number" && Number.isFinite(opts.openTasks) && opts.openTasks >= 0
      ? String(Math.floor(opts.openTasks))
      : "—";

  const fields: DiscordEmbedField[] = [
    { name: "Model", value: modelText, inline: true },
    { name: "Branch", value: inlineCodeField(opts.branch, 120), inline: true },
    { name: "Context", value: ctxValue, inline: true },
    { name: "Open Tasks", value: tasksValue, inline: true },
    { name: "Started", value: formatDiscordTimestamp(opts.startedAt, "R") ?? "—", inline: true },
    { name: "Updated", value: formatDiscordTimestamp(opts.updatedAt, "R") ?? "—", inline: true },
  ];
  if (opts.supportsImages !== undefined) {
    fields.push({ name: "Images", value: opts.supportsImages ? "Supported" : "Not supported", inline: true });
  }
  if (opts.container) {
    fields.push({ name: "Container", value: "📦 Podman", inline: true });
  }
  if (opts.cwd && opts.cwd.trim()) {
    fields.push({ name: "CWD", value: inlineCodeField(opts.cwd, 900), inline: false });
  }

  return {
    title: truncateLine(`${badge} ${opts.sessionName} — ${stateLabel}`, DISCORD_EMBED_TITLE_LIMIT),
    color: DISCORD_EMBED_COLORS[opts.state],
    fields,
  };
}
