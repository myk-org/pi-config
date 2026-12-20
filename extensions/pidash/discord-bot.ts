/**
 * Discord bot for pidash — thin Discord.js transport adapter.
 *
 * Session routing, prompt-target lifecycle, watch switching, reaction routing,
 * state hydration/persistence, and unified session RPC live in
 * `discord-session-routing.ts`; platform-neutral bridge logic lives in
 * `extensions/shared/chat/`.
 *
 * Enable by setting DISCORD_BOT_TOKEN, DISCORD_GUILD_ID, and
 * DISCORD_ALLOWED_USERS (or DISCORD_ALLOW_ALL=true) in ~/.pi/discord.env.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { isPidAlive } from "../shared/file-lock.ts";
import { createLogger } from "../shared/logger.ts";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  isLoopbackBindAddress,
  parseBindAddress,
  resolveReachableUrl,
} from "../shared/lan-host.ts";
import { SETTINGS_KEYS, getSetting, resolveSetting } from "../orchestrator/project-settings.ts";
import {
  buildDiffEmbed,
  buildErrorEmbed,
  buildPromptEmbed,
  buildStatusEmbed,
  chunkDiscordText,
  computeContextPercent,
  DISCORD_TEXT_LIMIT,
  NO_MENTIONS,
  splitPromptForEmbed,
  truncateLine,
  type DiffUnavailableReason,
  type DiscordEmbedPayload,
} from "./discord-format.ts";
import {
  classifyAttachment,
  describeSkippedAttachment,
  fetchAttachment,
  formatKB,
  imageSupportNote,
  saveInboundAttachment,
  MAX_AUDIO_BYTES,
  MAX_IMAGE_BYTES,
  MAX_INLINE_TEXT_BYTES,
} from "../shared/chat/chat-attachments.ts";
import type { PendingPrompt } from "../shared/chat/chat-prompts.ts";
import {
  buildPromptControls,
  buildPromptModal,
  buildTaskCompleteModal,
  buildTaskControls,
  buildWorktreeRemoveConfirmControls,
  parsePromptCustomId,
  parseTaskCustomId,
  parseWorktreeCustomId,
  TASK_COMPLETION_NOTE_MAX,
} from "./discord-prompt-controls.ts";
import {
  entriesFromModels,
  orderPickerEntries,
  pickerLabel,
  slicePickerPage,
} from "../shared/chat/chat-picker.ts";
import {
  AFK_ACTION_VALUES,
  COMS_ACTION_VALUES,
  MCP_ACTION_VALUES,
  MEMORY_ACTION_VALUES,
  MEMORY_CATEGORY_VALUES,
  MEMORY_DREAM_ACTION_VALUES,
  NEW_SESSION_SID_VALUE_PREFIX,
  TASK_ACTION_VALUES,
  TASK_ASSIGNEE_VALUES,
  THINKING_LEVEL_VALUES,
  USAGE_PERIOD_VALUES,
  USAGE_SCOPE_VALUES,
  WORKTREE_ACTION_VALUES,
  buildGuildCommandPayloads,
  buildUsageEmbed,
  collectKnownProjectPaths,
  compareCommandPayloads,
  extractTasksList,
  filterComsPeerChoices,
  filterCwdChoices,
  filterMcpServerChoices,
  filterModelChoices,
  filterSettingCategoryChoices,
  filterSettingKeyChoices,
  filterWorktreeChoices,
  formatAfkStatusResponse,
  formatComsListResponse,
  formatComsQueueResponse,
  formatMcpListResponse,
  formatMcpOpResponse,
  formatMemoryAddResponse,
  formatMemoryDreamResponse,
  formatMemoryForgetResponse,
  formatMemorySearchResponse,
  formatMemoryStatusResponse,
  formatNewSessionResponse,
  formatSettingsResponse,
  formatSnapshotResultResponse,
  formatTasksResponse,
  formatTurnControlReply,
  formatWorktreesResponse,
  normalizeTaskId,
  resolveWorktreeTarget,
  validateNewSessionCwd,
  type AvailableModelInfo,
  type DiscordComsPeerRecord,
  type DiscordMcpServerRecord,
  type DiscordTaskRecord,
  type UsagePayloadLike,
  type UsagePeriodChoice,
  type UsageScopeChoice,
} from "./discord-commands.ts";
import type { WorktreeItem, WorktreeListPayload, WorktreeOpResult } from "../shared/types.ts";
import {
  GLOBAL_AFK_SCHEMA_VERSION,
  readGlobalAfkPresence,
  updateGlobalAfkPresenceLocked,
} from "../shared/afk-presence.ts";
import {
  MAX_LAST_PROMPT_CHARS,
  MAX_LAST_PROMPTS,
  hardenFilePermissions,
  readState,
  writeState,
  type LastPromptEntry,
} from "../shared/chat/chat-state.ts";
import { jobIdAt, renderJobsView } from "./discord-jobs-view.ts";
import {
  createDiscordSessionRouter,
  promptById,
  type DiscordRuntimeUserState,
} from "./discord-session-routing.ts";
import {
  createGuildChannelManager,
  createMirroredPromptTracker,
  createTurnReactionTracker,
  createTurnWorkThreadManager,
  deriveProjectName,
  extractMentionUserIds,
  formatAskUserMirrorBody,
  isWorkThreadName,
  REACTION_ABORT,
  shouldSkipSubagentThread,
  type DiscordGuildStatusSnapshot,
  type GuildChannelManager,
  type GuildChannelRecord,
  type SessionHeaderCardPayload,
} from "./discord-guild-channels.ts";
import {
  buildSessionPage,
  renderSessionsPage,
  filterSessionChoices,
  sessionLabel,
  BUTTONS_PER_ROW,
  WATCH_OPTION_NAME,
  type SessionSummary,
} from "../shared/chat/chat-sessions.ts";
import { extractToolCallId, streamingView, toolLine } from "../shared/chat/chat-events.ts";
import { createChatBridge, initialChatRuntime, type ChatBridge, type ChatRuntimeState } from "../shared/chat/chat-bridge.ts";
import type { ChatAdapter, ChatCapabilities, ChatTarget, ChatToolResult } from "../shared/chat/chat-types.ts";
import { parseEnvFile, resolveDiscordConfig } from "./discord-config.ts";
import { deliverOutboundAttachment, planOutboundResponse } from "./discord-outbound-files.ts";
import {
  formatVoiceTranscriptEchoChunks,
  getVoiceSttPublicStatus,
  resolveVoiceSttConfig,
  transcribeVoiceAudio,
  VOICE_STT_UNCONFIGURED_HINT,
} from "./discord-voice.ts";
import {
  createPrAlertWatcher,
  type DiscordAlertMessagePayload,
  type PrAlertEditResult,
  type PrAlertWatcher,
} from "./discord-pr-alerts.ts";
import {
  createWsHubDiscordBridge,
  type WsHubDiscordBridge,
  type WsHubDiscordBridgeOptions,
} from "./discord-ws-hub.ts";

const log = createLogger("pidash-discord");

const STREAM_EDIT_INTERVAL_MS = 1500;
const TYPING_REFRESH_MS = 8000;
/** One "not authorized" reply per user per window, not per message. */
const UNAUTHORIZED_NOTICE_MS = 10 * 60 * 1000;
const PICKER_CONTEXT_LIMIT = 50;
const MODEL_AUTOCOMPLETE_CACHE_TTL_MS = 30_000;
const MODEL_AUTOCOMPLETE_TIMEOUT_MS = 2_000;
const WORKTREE_AUTOCOMPLETE_CACHE_TTL_MS = 15_000;
const WORKTREE_CONFIRM_TTL_MS = 5 * 60 * 1000;
const TASK_SUBJECT_MAX_CHARS = 200;
const TASK_DESCRIPTION_MAX_CHARS = 2000;
/** Exceeds snapshots.ts DEFAULT_SNAPSHOT_TIMEOUT_MS (30s per git step) so valid slow restores finish cleanly. */
const SNAPSHOT_RPC_TIMEOUT_MS = 65_000;
const NEW_SESSION_RPC_TIMEOUT_MS = 30_000;
const MCP_AUTOCOMPLETE_CACHE_TTL_MS = 30_000;
const COMS_AUTOCOMPLETE_CACHE_TTL_MS = 10_000;

/**
 * Resolve the user-reachable PiDiff URL for Discord links (`/diff`, status card) using
 * explicit `PI_PIDIFF_HOST` when set (matching `extensions/pidiff/pidiff.ts`), otherwise
 * the configured `pidiff_bind` (matching the TUI QR code via `resolveReachableUrl`).
 */
export function resolveDiscordDiffUrl(
  port: number | undefined | null,
  opts?: {
    bind?: string | null;
    cwd?: string;
    env?: Record<string, string | undefined>;
    interfaces?: Parameters<typeof resolveReachableUrl>[0]["interfaces"];
  },
): ReturnType<typeof resolveReachableUrl> | null {
  if (!port) return null;
  const env = opts?.env ?? process.env;
  const explicitHost = (env.PI_PIDIFF_HOST || "").trim();
  if (explicitHost) {
    if (parseBindAddress(explicitHost) !== null) {
      return resolveReachableUrl({ bind: explicitHost, port, interfaces: opts?.interfaces });
    }
    const host = formatHostForUrl(explicitHost);
    return {
      url: `http://${host}:${port}`,
      host,
      bind: explicitHost,
      isLoopback: isLoopbackBindAddress(explicitHost),
    };
  }
  let bind = (opts?.bind ?? "").trim();
  if (!bind) {
    try {
      const setting = getSetting(opts?.cwd || process.cwd(), "pidiff_bind");
      if (typeof setting === "string" && setting.trim()) bind = setting.trim();
    } catch {
      /* ignore settings lookup errors */
    }
  }
  if (!bind) {
    bind = (env.PI_PIDIFF_BIND || env.PI_WS_BIND || "").trim() || DEFAULT_BIND_ADDRESS;
  }
  return resolveReachableUrl({ bind, port, interfaces: opts?.interfaces });
}

export interface DiscordBotHandle {
  getStatus: (cwd?: string | null) => DiscordGuildStatusSnapshot;
  stop?: () => void;
}

const DEFAULT_DISCORD_ASK_DELAY_MINUTES = Number(SETTINGS_KEYS.discord_ask_delay_minutes?.default ?? 1);

function resolveDiscordAskDelayMinutes(cwd: string | null): number {
  try {
    // Use homedir when session cwd is unavailable so env -> global -> default resolves without inheriting the daemon's launch repo.
    const lookupDir = cwd && cwd.trim() ? cwd : os.homedir();
    const resolved = resolveSetting(lookupDir, "discord_ask_delay_minutes", { verifyFresh: true });
    const value = Number(resolved?.value);
    if (Number.isFinite(value) && value >= 0 && value <= 60) return Math.trunc(value);
  } catch (error) {
    log.warn("failed to resolve discord_ask_delay_minutes; using default", { cwd, error: String(error) });
  }
  return DEFAULT_DISCORD_ASK_DELAY_MINUTES;
}

const DISABLED_DISCORD_STATUS: DiscordGuildStatusSnapshot = {
  enabled: false,
  mode: "disabled",
  guildId: null,
  activeCategoryId: null,
  archiveCategoryId: null,
  askChannelId: null,
  askChannelName: null,
  prChannelId: null,
  prChannelName: null,
  prAlertsEnabled: false,
  cleanupMode: "delete",
  askDelayMinutes: DEFAULT_DISCORD_ASK_DELAY_MINUTES,
  voiceSttConfigured: false,
  voiceSttBackend: null,
  voiceSttModel: null,
  commands: [],
  mappedSessions: [],
  mappedSubagents: [],
};

export interface DiscordWorktreeOps {
  load: (
    sessionId: string,
    cwd: string,
    opts?: { forceRefresh?: boolean; forceRefreshPrs?: boolean; includePrs?: boolean; timeoutMs?: number },
  ) => Promise<WorktreeListPayload>;
  prune: (sessionId: string, cwd: string) => Promise<WorktreeOpResult>;
  remove: (
    sessionId: string,
    cwd: string,
    paths: string[],
    opts?: { force?: boolean; expectedByPath?: Record<string, { head?: string; branch?: string | null }> },
  ) => Promise<WorktreeOpResult>;
}

export type DiscordUsageProvider = (opts: { period: UsagePeriodChoice }) =>
  | { ok: true; data: UsagePayloadLike }
  | { ok: false; status?: number; error: string };

function isWsHubDiscordBridge(value: unknown): value is WsHubDiscordBridge {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as WsHubDiscordBridge).getClient === "function" &&
    typeof (value as WsHubDiscordBridge).getMergedClients === "function" &&
    typeof (value as WsHubDiscordBridge).sendCommand === "function" &&
    typeof (value as WsHubDiscordBridge).start === "function" &&
    typeof (value as WsHubDiscordBridge).stop === "function"
  );
}

export const DISCORD_BOT_LOCKFILE_NAME = "discord-bot.lock";
const MAX_DISCORD_LOCKFILE_BYTES = 4096;

export interface DiscordBotLockInfo {
  pid: number;
  mode: string;
  guildId: string;
  envFile: string;
  instanceId?: string;
  startedAt?: string;
}

export function readDiscordBotLockfile(lockPath: string): DiscordBotLockInfo | null {
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_DISCORD_LOCKFILE_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const pid = Number((parsed as { pid?: unknown }).pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return {
      pid,
      mode: typeof parsed.mode === "string" && parsed.mode.trim() ? parsed.mode.trim() : "unknown",
      guildId: typeof parsed.guildId === "string" ? parsed.guildId.trim() : "",
      envFile: typeof parsed.envFile === "string" ? parsed.envFile.trim() : "",
      instanceId: typeof parsed.instanceId === "string" ? parsed.instanceId : undefined,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : undefined,
    };
  } catch {
    return null;
  }
}

function acquireDiscordBotLock(
  homeDir: string,
  info: Omit<DiscordBotLockInfo, "pid" | "instanceId" | "startedAt">,
): (() => void) | null {
  const lockDir = path.join(homeDir, ".pi");
  const lockPath = path.join(lockDir, DISCORD_BOT_LOCKFILE_NAME);
  const instanceId = crypto.randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    mode: info.mode,
    guildId: info.guildId,
    envFile: info.envFile,
    instanceId,
    startedAt: new Date().toISOString(),
  });
  try {
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, payload, { flag: "wx", mode: 0o600 });
      return () => {
        try {
          const current = readDiscordBotLockfile(lockPath);
          if (current && current.instanceId === instanceId) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          /* best effort cleanup */
        }
      };
    } catch (err: any) {
      if (err?.code !== "EEXIST") return null;
      const existing = readDiscordBotLockfile(lockPath);
      if (existing && isPidAlive(existing.pid)) {
        return null;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export interface SetupDiscordBotOptions {
  /** Legacy unit-test injection only; honored ONLY when `wsHub: false` is explicitly passed. */
  piClients?: Map<string, any>;
  /** Legacy unit-test injection only; honored ONLY when `wsHub: false` is explicitly passed. */
  piEventHooks?: Array<(sessionId: string, event: any) => void>;
  /** @deprecated Legacy unit-test injection only; honored ONLY when `wsHub: false` is explicitly passed. */
  getActiveSessions?: () => any[];
  log?: (msg: string) => void;
  bind?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  allowDuplicate?: boolean;
  ownerMode?: "pidash" | "standalone";
  worktreeOps?: DiscordWorktreeOps;
  getUsage?: DiscordUsageProvider;
  wsHub?: WsHubDiscordBridgeOptions | WsHubDiscordBridge | false;
}

function stripSshIdentityFlag(cmd: string): string {
  // Strip `-i <identityFile>` emitted by `buildSshBaseArgs` before `-t` so Discord never receives local key paths.
  const idx = cmd.indexOf(" -t ");
  if (idx === -1) {
    return cmd.replace(/\s+-i\s+(?:'(?:[^']|'\\'')*'|[^\s]+)/g, "");
  }
  const head = cmd.slice(0, idx).replace(/\s+-i\s+(?:'(?:[^']|'\\'')*'|[^\s]+)/g, "");
  return `${head}${cmd.slice(idx)}`;
}

function redactComsPeerForDiscord(peer: DiscordComsPeerRecord): DiscordComsPeerRecord {
  if (!peer || typeof peer.attachCommand !== "string" || !peer.attachCommand.trim()) return peer;
  const redacted = stripSshIdentityFlag(peer.attachCommand);
  return redacted === peer.attachCommand ? peer : { ...peer, attachCommand: redacted };
}

export function setupDiscordBot(opts: SetupDiscordBotOptions): DiscordBotHandle {
  const useLegacyTestClients = opts.wsHub === false;
  const wsHubOpts =
    opts.wsHub !== undefined && opts.wsHub !== false && !isWsHubDiscordBridge(opts.wsHub)
      ? opts.wsHub
      : undefined;
  const piClients = useLegacyTestClients ? (opts.piClients ?? new Map<string, any>()) : new Map<string, any>();
  const emptyClients = new Map<string, any>();
  // Never wire both PiDash `opts.piEventHooks` and `wsHub` simultaneously (prevents double delivery).
  const piEventHooks: Array<(sessionId: string, event: any) => void> = useLegacyTestClients
    ? (opts.piEventHooks ?? [])
    : isWsHubDiscordBridge(opts.wsHub)
      ? opts.wsHub.piEventHooks
      : (wsHubOpts?.piEventHooks ?? []);
  const customWorktreeOps = opts.worktreeOps;
  const getUsage = opts.getUsage;
  const _require = createRequire(import.meta.url);

  const baseEnv = opts.env ?? process.env;
  const home = opts.homeDir ?? baseEnv.HOME;
  let envFile = baseEnv.PIDASH_DISCORD_ENV_FILE || (home ? path.join(home, ".pi", "discord.env") : "");
  if (envFile) hardenFilePermissions(envFile);
  let fileEnv: Record<string, string> = {};
  if (envFile) {
    try {
      fileEnv = parseEnvFile(fs.readFileSync(envFile, "utf-8"));
    } catch {
      // Missing file is the normal "bot disabled" case.
    }
  }
  const definedBaseEnv = Object.fromEntries(
    Object.entries(baseEnv).filter(([, v]) => v !== undefined),
  ) as Record<string, string>;
  const discordEnv: NodeJS.ProcessEnv = { ...fileEnv, ...definedBaseEnv };
  if (!opts.env) {
    Object.assign(process.env, discordEnv);
  }

  const resolved = resolveDiscordConfig(discordEnv, home);
  if (!resolved.ok) {
    const standaloneVoice = getVoiceSttPublicStatus(resolveVoiceSttConfig(discordEnv));
    log.info("discord bot disabled", {
      reason: resolved.reason,
      voiceSttConfigured: standaloneVoice.voiceSttConfigured,
    });
    return {
      getStatus: (cwd?: string | null) => ({
        ...DISABLED_DISCORD_STATUS,
        ...standaloneVoice,
        askDelayMinutes: resolveDiscordAskDelayMinutes(cwd ?? null),
        mappedSessions: [],
        mappedSubagents: [],
      }),
    };
  }
  const { config } = resolved;
  envFile = config.envFile;
  hardenFilePermissions(envFile);
  hardenFilePermissions(config.stateFile);

  try {
    _require.resolve("discord.js");
  } catch {
    const standaloneVoice = getVoiceSttPublicStatus(config.voiceStt);
    log.error("discord.js is not installed — Discord bot disabled");
    return {
      getStatus: () => ({
        ...DISABLED_DISCORD_STATUS,
        ...standaloneVoice,
        mappedSessions: [],
        mappedSubagents: [],
      }),
    };
  }

  const {
    Client: DiscordClient, GatewayIntentBits, Partials,
    REST, Routes, SlashCommandBuilder,
    ActionRowBuilder, ButtonBuilder, ButtonStyle,
    StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
    MessageFlags, ApplicationIntegrationType, InteractionContextType,
    ContextMenuCommandBuilder, ApplicationCommandType,
    ChannelType, OverwriteType, PermissionsBitField, ThreadAutoArchiveDuration,
  } = _require("discord.js");

  const discord = new DiscordClient({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction],
  });

  const guildRuntimeState: ChatRuntimeState = initialChatRuntime(null, null);
  const guildLastPrompts = new Map<string, LastPromptEntry>();
  const guildTypingTimers = new Map<string, { interval: ReturnType<typeof setInterval>; safety: ReturnType<typeof setTimeout> }>();
  const sessionOpenTasks = new Map<string, number>();
  const sessionLastErrorEmbed = new Map<string, { text: string; at: number }>();
  let guildReady = false;
  let registeredSlashCommands: string[] = [];
  let guildChannels!: GuildChannelManager;
  let prAlertWatcher: PrAlertWatcher | null = null;

  // `pi-ws-server` bridge (Discord consumes `pi-ws-server` only — zero PiDash WS fallback).
  // Legacy in-process `piClients`/`getActiveSessions` injection is honored ONLY when `opts.wsHub === false`.
  let wsBridge: WsHubDiscordBridge | null = null;
  let releaseBotLock: (() => void) | null = null;
  if (!useLegacyTestClients) {
    const effectiveHome = home || os.homedir();
    if (!opts.allowDuplicate) {
      releaseBotLock = acquireDiscordBotLock(effectiveHome, {
        mode: opts.ownerMode ?? "pidash",
        guildId: config.guildId,
        envFile: config.envFile,
      });
    }
    if (isWsHubDiscordBridge(opts.wsHub)) {
      wsBridge = opts.wsHub;
      wsBridge.start();
    } else {
      try {
        wsBridge = createWsHubDiscordBridge({
          ...(wsHubOpts ?? {}),
          piEventHooks,
          homeDir: wsHubOpts?.homeDir ?? effectiveHome,
          env: wsHubOpts?.env ?? discordEnv,
        });
        wsBridge.start();
      } catch (error) {
        log.warn("ws_hub_bridge_init_failed", {
          error: String(error),
          hint: "Run /pi-ws start to start pi-ws-server or check PI_WS_URL",
        });
        wsBridge = null;
      }
    }
  }

  const getClient = (sessionId: string): any =>
    wsBridge ? wsBridge.getClient(sessionId) : useLegacyTestClients ? piClients.get(sessionId) : undefined;

  const getMergedClients = (): Map<string, any> =>
    wsBridge ? wsBridge.getMergedClients() : useLegacyTestClients ? piClients : emptyClients;

  const getActiveSessions = (): any[] => {
    if (wsBridge) {
      return wsBridge.getActiveSessions();
    }
    if (!useLegacyTestClients) {
      return [];
    }
    if (typeof opts.getActiveSessions === "function") {
      return opts.getActiveSessions().filter((s: any) => s && s.active !== false && s.subagentChild !== true && s.isSubagent !== true);
    }
    return Array.from(piClients.values())
      .map((c: any) => c?.session)
      .filter((s: any) => s && s.active !== false && s.subagentChild !== true && s.isSubagent !== true);
  };

  function countOpenTasks(tasks: unknown): number | null {
    if (!Array.isArray(tasks)) return null;
    let count = 0;
    for (const item of tasks) {
      const status = (item as any)?.status;
      if (status === "pending" || status === "in_progress") count += 1;
    }
    return count;
  }

  function extractErrorText(event: any): string | null {
    if (event?.type === "error") {
      const msg = typeof event?.error === "string"
        ? event.error
        : typeof event?.message === "string"
          ? event.message
          : typeof event?.error?.message === "string"
            ? event.error.message
            : "";
      return msg.trim() || "Session reported an error.";
    }
    if ((event?.type === "message_end" || event?.type === "turn_end") && event?.message?.role === "assistant") {
      const stopReason = String(event.message.stopReason ?? "").toLowerCase();
      const errMsg = typeof event.message.errorMessage === "string" ? event.message.errorMessage.trim() : "";
      if (stopReason === "error" || errMsg) {
        return errMsg || "Assistant turn ended with an error.";
      }
    }
    return null;
  }

  function isAbortedTurnEvent(event: any): boolean {
    const msgStop = String(event?.message?.stopReason ?? "").toLowerCase();
    const evStop = String(event?.stopReason ?? "").toLowerCase();
    return msgStop === "aborted" || evStop === "aborted" || event?.aborted === true;
  }

  function postSessionErrorEmbed(sessionId: string, errorText: string): void {
    const channelId = guildChannels.channelIdForSession(sessionId);
    if (!channelId) return;
    const nowMs = Date.now();
    const prev = sessionLastErrorEmbed.get(sessionId);
    if (prev && prev.text === errorText && nowMs - prev.at < 5_000) return;
    sessionLastErrorEmbed.set(sessionId, { text: errorText, at: nowMs });
    const embed = buildErrorEmbed({
      title: "Session Error",
      message: errorText,
      source: router.sessionName(sessionId),
      timestamp: nowMs,
    });
    void sendEmbed(channelId, embed);
  }

  function scheduleHeaderRefresh(sessionId: string, overrides?: { working?: boolean; ended?: boolean }): void {
    if (!guildReady) return;
    const client = getClient(sessionId);
    const session = client?.session;
    if (!session || session.subagentChild === true) return;
    const descriptor = toGuildSessionDescriptor(sessionId, session);
    if (typeof overrides?.working === "boolean") descriptor.working = overrides.working;
    void guildChannels.updateSessionHeaderCard(descriptor, { ended: overrides?.ended === true });
  }

  function recordGuildLastPrompt(sessionId: string, entry: LastPromptEntry): void {
    guildLastPrompts.delete(sessionId);
    guildLastPrompts.set(sessionId, entry);
    while (guildLastPrompts.size > MAX_LAST_PROMPTS) {
      const oldest = guildLastPrompts.keys().next().value;
      if (oldest === undefined) break;
      guildLastPrompts.delete(oldest);
    }
  }

  function startGuildChannelTyping(channelId: string): void {
    clearGuildChannelTyping(channelId);
    const send = () => {
      discord.channels.fetch(channelId)
        .then((channel: any) => channel?.sendTyping?.())
        .catch(() => {});
    };
    send();
    const interval = setInterval(send, TYPING_REFRESH_MS);
    const safety = setTimeout(() => clearGuildChannelTyping(channelId), 5 * 60 * 1000);
    guildTypingTimers.set(channelId, { interval, safety });
  }

  function clearGuildChannelTyping(channelId: string): void {
    const timers = guildTypingTimers.get(channelId);
    if (!timers) return;
    clearInterval(timers.interval);
    clearTimeout(timers.safety);
    guildTypingTimers.delete(channelId);
  }

  function toGuildSessionDescriptor(sessionId: string, session: any): {
    sessionId: string;
    name?: string | null;
    cwd?: string | null;
    projectRoot?: string | null;
    projectSlug?: string | null;
    comsProject?: string | null;
    comsName?: string | null;
    supervisedPeer?: boolean;
    containerName?: string | null;
    gitBranch?: string | null;
    model?: string | null;
    working?: boolean;
    subagentChild?: boolean;
    contextPercent?: number | null;
    openTasks?: number | null;
    startedAt?: number | string | null;
  } {
    const client = getClient(sessionId);
    const contextPercent = computeContextPercent(client?.viewState?.tokens, session?.contextWindow);
    return {
      sessionId,
      name: session?.name ?? null,
      cwd: session?.cwd ?? null,
      projectRoot: session?.projectRoot ?? null,
      projectSlug: session?.projectSlug ?? null,
      comsProject: session?.comsProject ?? null,
      comsName: session?.comsName ?? null,
      supervisedPeer: session?.supervisedPeer === true,
      containerName: session?.containerName ?? null,
      gitBranch: session?.branch ?? null,
      model: session?.model ?? null,
      working: session?.working === true,
      subagentChild: session?.subagentChild === true,
      contextPercent,
      openTasks: sessionOpenTasks.has(sessionId) ? sessionOpenTasks.get(sessionId)! : null,
      startedAt: session?.startedAt ?? null,
    };
  }

  function resolveBoundGuildSession(guildId: string | null | undefined, channelId: string): string | null {
    if (!guildId || guildId !== config.guildId) return null;
    return guildChannels.sessionIdForChannel(channelId);
  }

  // ── Discord transport helpers ────────────────────────────────────────────
  async function sendText(
    channelId: string,
    text: string,
    components: any[] = [],
    opts: {
      suppressNotifications?: boolean;
      mentionUsers?: ReadonlyArray<string>;
      onSent?: (sent: { id: string; content: string }) => void;
    } = {},
  ): Promise<string | null> {
    try {
      const channel = await discord.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) return null;
      if (String(channel.guildId ?? "") !== config.guildId) {
        log.warn("blocked discord send outside configured guild", { channelId, guildId: channel.guildId ?? null });
        return null;
      }
      let lastId: string | null = null;
      const chunks = chunkDiscordText(text);
      const mentionUsers = extractMentionUserIds(opts.mentionUsers ?? []);
      for (let i = 0; i < chunks.length; i++) {
        const allowedMentions = i === 0 && mentionUsers.length > 0
          ? { allowedMentions: { parse: [], users: mentionUsers } }
          : NO_MENTIONS;
        const payload: any = { content: chunks[i], ...allowedMentions };
        if (opts.suppressNotifications) payload.flags = MessageFlags.SuppressNotifications;
        if (i === chunks.length - 1 && components.length) payload.components = components;
        const sent = await (channel as any).send(payload);
        if (sent?.id) {
          lastId = sent.id;
          opts.onSent?.({ id: sent.id, content: chunks[i]! });
        }
      }
      return lastId;
    } catch (error) {
      log.warn("discord send failed", { channelId, error: String(error) });
      return null;
    }
  }

  async function editText(channelId: string, messageId: string, text: string): Promise<boolean> {
    try {
      const channel = await discord.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) return false;
      if (String(channel.guildId ?? "") !== config.guildId) {
        log.warn("blocked discord edit outside configured guild", { channelId, guildId: channel.guildId ?? null });
        return false;
      }
      const message = await (channel as any).messages.fetch(messageId);
      await message.edit({
        content: streamingView(text, DISCORD_TEXT_LIMIT),
        ...NO_MENTIONS,
        flags: MessageFlags.SuppressNotifications,
      });
      return true;
    } catch (error) {
      log.debug("discord edit failed", { messageId, error: String(error) });
      return false;
    }
  }

  async function sendEmbed(
    channelId: string,
    embed: DiscordEmbedPayload,
    opts: {
      content?: string;
      components?: any[];
      suppressNotifications?: boolean;
      mentionUsers?: ReadonlyArray<string>;
    } = {},
  ): Promise<string | null> {
    try {
      const channel = await discord.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) return null;
      if (String(channel.guildId ?? "") !== config.guildId) {
        log.warn("blocked discord embed send outside configured guild", { channelId, guildId: channel.guildId ?? null });
        return null;
      }
      const mentionUsers = extractMentionUserIds(opts.mentionUsers ?? []);
      const allowedMentions = mentionUsers.length > 0
        ? { allowedMentions: { parse: [], users: mentionUsers } }
        : NO_MENTIONS;
      const payload: any = {
        embeds: [embed],
        ...allowedMentions,
      };
      if (opts.content) payload.content = opts.content;
      if (opts.components !== undefined) payload.components = opts.components;
      if (opts.suppressNotifications) payload.flags = MessageFlags.SuppressNotifications;
      const sent = await (channel as any).send(payload);
      return sent?.id ? String(sent.id) : null;
    } catch (error) {
      log.warn("discord embed send failed", { channelId, error: String(error) });
      return null;
    }
  }

  async function editPromptMessage(
    channelId: string,
    messageId: string,
    content: string,
    updatedEmbed?: DiscordEmbedPayload,
  ): Promise<void> {
    try {
      const channel = await discord.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) return;
      if (String(channel.guildId ?? "") !== config.guildId) return;
      const message = await (channel as any).messages.fetch(messageId);
      const patch: any = {
        content,
        components: [],
        allowedMentions: { parse: [], users: [] },
      };
      if (updatedEmbed) patch.embeds = [updatedEmbed];
      await message.edit(patch);
    } catch (error) {
      log.debug("discord prompt message disable failed", { channelId, messageId, error: String(error) });
    }
  }

  async function deletePromptMessage(channelId: string, messageId: string): Promise<boolean> {
    try {
      const channel = await discord.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) return false;
      if (String(channel.guildId ?? "") !== config.guildId) return false;
      const message = await (channel as any).messages.fetch(messageId);
      if (typeof message?.delete !== "function") return false;
      await message.delete();
      log.debug("discord prompt mirror message deleted", { channelId, messageId });
      return true;
    } catch (error: any) {
      // Discord 10008 (Unknown Message): already deleted, nothing left to disable.
      if (error?.code === 10008 || error?.rawError?.code === 10008) {
        log.debug("discord prompt mirror message already deleted", { channelId, messageId });
        return true;
      }
      log.warn("discord prompt mirror delete failed; falling back to edit", {
        channelId,
        messageId,
        error: String(error),
      });
      return false;
    }
  }

  const turnReactions = createTurnReactionTracker({
    addReaction: async (channelId, messageId, emoji) => {
      const channel: any = await discord.channels.fetch(channelId);
      if (!channel || !channel.isTextBased?.()) return false;
      if (String(channel.guildId ?? "") !== config.guildId) return false;
      const message = await channel.messages?.fetch?.(messageId);
      if (!message?.react) return false;
      await message.react(emoji);
      return true;
    },
    removeOwnReaction: async (channelId, messageId, emoji) => {
      const channel: any = await discord.channels.fetch(channelId);
      if (!channel || !channel.isTextBased?.()) return false;
      if (String(channel.guildId ?? "") !== config.guildId) return false;
      const message = await channel.messages?.fetch?.(messageId);
      const botId = discord.user?.id;
      if (!message || !botId) return false;
      const reaction = message.reactions?.cache?.get?.(emoji) ?? message.reactions?.resolve?.(emoji);
      if (!reaction?.users?.remove) return false;
      await reaction.users.remove(botId);
      return true;
    },
    log,
  });

  const mirroredPrompts = createMirroredPromptTracker({
    disableMessage: editPromptMessage,
    deleteMessage: deletePromptMessage,
    log,
  });

  function releaseGuildPromptOnlyTarget(sessionId: string): void {
    if (!guildRuntimeState.promptOnlyTargets?.[sessionId]) return;
    delete guildRuntimeState.promptOnlyTargets[sessionId];
    if (guildRuntimeState.targets?.[sessionId] && guildChannels.isAskChannel(guildRuntimeState.targets[sessionId]!.channelId)) {
      delete guildRuntimeState.targets[sessionId];
    }
  }

  function startTyping(state: DiscordRuntimeUserState, channelId: string): void {
    clearTyping(state);
    const send = () => {
      discord.channels.fetch(channelId)
        .then((channel: any) => channel?.sendTyping?.())
        .catch(() => {});
    };
    send();
    state.typingInterval = setInterval(send, TYPING_REFRESH_MS);
    state.typingSafety = setTimeout(() => clearTyping(state), 5 * 60 * 1000);
  }

  function clearTyping(state: DiscordRuntimeUserState): void {
    if (state.typingInterval) clearInterval(state.typingInterval);
    if (state.typingSafety) clearTimeout(state.typingSafety);
    state.typingInterval = null;
    state.typingSafety = null;
  }

  async function isReachable(rawUrl: string): Promise<boolean> {
    const net = _require("node:net") as typeof import("node:net");
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return false;
    }
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return new Promise((resolve) => {
      const socket = net.connect({ host: url.hostname, port });
      const settle = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(700, () => settle(false));
      socket.once("connect", () => settle(true));
      socket.once("error", () => settle(false));
    });
  }

  function dashboardUrl(): string | null {
    const port = Number(discordEnv.PI_PIDASH_PORT) || 19190;
    const bind = (opts as { bind?: string }).bind || discordEnv.PI_PIDASH_BIND || discordEnv.PI_WS_BIND || DEFAULT_BIND_ADDRESS;
    const resolved = resolveReachableUrl({ bind, port });
    // Never post a 127.0.0.1 loopback button to remote Discord users — omit the link when loopback-only.
    if (resolved.isLoopback) return null;
    return resolved.url;
  }

  async function resolveUsableDiffUrl(session: any): Promise<{ url: string | null; reason?: DiffUnavailableReason }> {
    const diff = resolveDiscordDiffUrl(session?.diffPort, { cwd: session?.cwd });
    if (!diff) return { url: null, reason: "none" };
    if (diff.isLoopback) {
      log.debug("omitting loopback-only diff url for discord", { url: diff.url });
      return { url: null, reason: "loopback" };
    }
    if (!(await isReachable(diff.url))) {
      log.debug("omitting unreachable diff url for discord", { url: diff.url });
      return { url: null, reason: "unreachable" };
    }
    return { url: diff.url };
  }

  function inboxDir(cwd: string | undefined): string {
    const base = cwd && cwd.trim() ? cwd : process.cwd();
    return `${base}/.pi/tmp/discord-inbox`;
  }

  function voiceTempDir(cwd: string | undefined): string {
    const base = cwd && cwd.trim() ? cwd : process.cwd();
    return `${base}/.pi/tmp/discord-voice`;
  }

  function command(sessionId: string, payload: Record<string, unknown>): boolean {
    if (wsBridge) {
      return wsBridge.sendCommand(sessionId, payload);
    }
    if (!useLegacyTestClients) return false;
    const client = piClients.get(sessionId);
    if (!client?.ws || client.session?.subagentChild === true) return false;
    try {
      client.ws.send(JSON.stringify({ type: "pidash-command", sessionId, ...payload }));
      return true;
    } catch (error) {
      log.warn("command send failed", { sessionId, error: String(error) });
      return false;
    }
  }

  function sendPromptToSession(
    sessionId: string,
    payload: {
      text: string;
      images?: Array<{ data: string; mimeType: string; filename: string }>;
      delivery?: "steer" | "followUp";
    },
  ): boolean {
    if (wsBridge) {
      return wsBridge.sendPrompt(sessionId, payload);
    }
    if (!useLegacyTestClients) return false;
    const client = piClients.get(sessionId);
    if (!client?.ws || client.session?.subagentChild === true) return false;
    try {
      const wire: Record<string, unknown> = { type: "prompt", text: payload.text };
      if (payload.images !== undefined) wire.images = payload.images;
      if (payload.delivery === "steer" || payload.delivery === "followUp") wire.delivery = payload.delivery;
      client.ws.send(JSON.stringify(wire));
      return true;
    } catch (error) {
      log.warn("prompt send failed", { sessionId, error: String(error) });
      return false;
    }
  }

  function findLiveSessionByCwd(targetCwd: string, targetRealPath?: string): { sessionId: string; session: any } | null {
    const normalizedTarget = path.resolve(targetCwd);
    const candidates: Array<{ sessionId: string; session: any }> = [];
    for (const [sid, client] of getMergedClients().entries()) {
      if (!client?.ws || client?.session?.subagentChild === true || client?.session?.active === false) continue;
      const raw = typeof client.session?.cwd === "string" ? client.session.cwd.trim() : "";
      if (!raw || !path.isAbsolute(raw)) continue;
      const norm = path.resolve(raw);
      if (norm === normalizedTarget) {
        candidates.push({ sessionId: sid, session: client.session });
        continue;
      }
      if (targetRealPath) {
        try {
          if (fs.realpathSync(norm) === targetRealPath) {
            candidates.push({ sessionId: sid, session: client.session });
          }
        } catch {
          // Ignore virtual/unavailable session cwds when probing realpath.
        }
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => (Number(b.session?.lastActivity) || 0) - (Number(a.session?.lastActivity) || 0));
    return candidates[0]!;
  }

  async function findOrReuseActiveThread(
    parent: any,
    predicate: (thread: any) => boolean,
    archiveDuplicateReason: string | null,
  ): Promise<string | null> {
    if (!parent?.threads) return null;
    const rawCandidates: any[] = [];
    try {
      if (typeof parent.threads.fetchActive === "function") {
        const fetched = await parent.threads.fetchActive();
        const col = fetched?.threads ?? fetched;
        if (col && typeof col.values === "function") {
          for (const t of col.values()) rawCandidates.push(t);
        } else if (Array.isArray(col)) {
          rawCandidates.push(...col);
        }
      }
    } catch (error) {
      log.debug("discord_fetch_active_threads_failed", {
        parentChannelId: parent.id ?? null,
        error: String(error),
      });
    }
    if (rawCandidates.length === 0 && parent.threads.cache) {
      const cache = parent.threads.cache;
      if (typeof cache.values === "function") {
        for (const t of cache.values()) rawCandidates.push(t);
      } else if (Array.isArray(cache)) {
        rawCandidates.push(...cache);
      }
    }
    const matches = rawCandidates.filter(
      (t) =>
        t &&
        t.id &&
        t.archived !== true &&
        (!t.parentId || !parent.id || String(t.parentId) === String(parent.id)) &&
        predicate(t),
    );
    if (matches.length === 0) return null;
    const primary = matches[0];
    let archivedDuplicates = 0;
    if (archiveDuplicateReason) {
      for (const duplicate of matches.slice(1)) {
        if (typeof duplicate?.setArchived === "function") {
          archivedDuplicates += 1;
          void duplicate.setArchived(true, archiveDuplicateReason).catch(() => {});
        }
      }
    }
    log.info("reused existing active discord thread", {
      parentChannelId: parent.id ?? null,
      threadId: String(primary.id),
      threadName: primary.name ?? null,
      archivedDuplicates,
    });
    return String(primary.id);
  }

  // ── Session router (deep policy module behind the transport port) ────────
  const router = createDiscordSessionRouter({
    fetchChannel: (channelId, options) => (options ? discord.channels.fetch(channelId, options) : discord.channels.fetch(channelId)),
    hasSendPermissions: (channel) => {
      const permissions = channel?.permissionsFor?.(discord.user);
      if (!permissions) return true;
      return Boolean(permissions.has(["ViewChannel", channel.isThread?.() ? "SendMessagesInThreads" : "SendMessages"]));
    },
    createThread: async (parentChannelId, name, reason) => {
      const parent: any = await discord.channels.fetch(parentChannelId);
      const normalized = String(name ?? "").trim().toLowerCase();
      const reused = await findOrReuseActiveThread(
        parent,
        (t) => String(t.name ?? "").trim().toLowerCase() === normalized,
        "duplicate pi session thread",
      );
      if (reused) return reused;
      const thread = await parent.threads.create({
        name,
        autoArchiveDuration: 1440,
        reason,
      });
      return thread.id as string;
    },
    sendText: (channelId, text) => sendText(channelId, text),
    clearTyping,
    listLiveSessions: () => [...getMergedClients().entries()]
      .filter(([, client]) => Boolean(client?.ws) && client?.session?.subagentChild !== true)
      .map(([sessionId, client]) => ({
        sessionId,
        lastActivity: Number(client?.session?.lastActivity) || 0,
      })),
    isSessionLive: (sessionId) => {
      const client = getClient(sessionId);
      return Boolean(client?.ws) && client?.session?.subagentChild !== true;
    },
    getSession: (sessionId) => getClient(sessionId)?.session ?? null,
    getActiveSessions,
    sendCommand: command,
    sendPrompt: sendPromptToSession,
    subscribeEvents: (hook) => {
      piEventHooks.push(hook);
      return () => {
        const index = piEventHooks.indexOf(hook);
        if (index >= 0) piEventHooks.splice(index, 1);
      };
    },
    readPersistedState: () => readState(config.stateFile),
    writePersistedState: (state) => writeState(config.stateFile, state),
    isUserAllowed: (userId) => config.allowAll || config.allowedUsers.has(userId),
    getGuildChannelId: (sessionId) => guildChannels.channelIdForSession(sessionId),
    resolveGuildChannelSession: (guildId, channelId) => resolveBoundGuildSession(guildId, channelId),
    hasGuildPendingPrompt: (sessionId) => Boolean(guildRuntimeState.pendingPrompts?.[sessionId]),
    getGuildLastPrompt: (sessionId) => guildLastPrompts.get(sessionId) ?? null,
    cancelActiveGuildUiRequest: (sessionId, replacementPromptId) => {
      const pendingPrompts = guildRuntimeState.pendingPrompts;
      const previousPending = pendingPrompts?.[sessionId];
      if (!pendingPrompts || !previousPending || previousPending.id === replacementPromptId) return;
      void mirroredPrompts.settle(`${sessionId}:${previousPending.id}`, "cancelled");
      delete pendingPrompts[sessionId];
      guildRuntimeState.pendingPrompt = Object.values(pendingPrompts)[0] ?? null;
      releaseGuildPromptOnlyTarget(sessionId);
    },
    getAskDelayMinutes: (cwd) => resolveDiscordAskDelayMinutes(cwd),
    deliverGuildUiRequest: async (sessionId, titled, bridgeRef, isEnded) => {
      const session = getClient(sessionId)?.session;
      const [sessionRes, askRes] = await Promise.allSettled([
        (async () => {
          const existingId = guildChannels.channelIdForSession(sessionId);
          if (existingId) return existingId;
          if (!guildReady || !session || session.subagentChild === true) return null;
          const ensured = await guildChannels.ensureSessionChannel(toGuildSessionDescriptor(sessionId, session));
          return ensured?.channelId ?? null;
        })(),
        (async () => {
          const existingAsk = guildChannels.getAskChannelId();
          if (existingAsk) return existingAsk;
          if (!guildReady) return null;
          const ensured = await guildChannels.ensureAskChannel();
          return ensured?.channelId ?? null;
        })(),
      ]);

      const sessionChannelId = sessionRes.status === "fulfilled" ? sessionRes.value : null;
      const askChannelId = askRes.status === "fulfilled" ? askRes.value : null;
      if (isEnded()) return null;
      if (!sessionChannelId && !askChannelId) return null;

      guildRuntimeState.targets = guildRuntimeState.targets ?? {};
      if (sessionChannelId) {
        guildRuntimeState.targets[sessionId] = { channelId: sessionChannelId, threadId: null };
        if (guildRuntimeState.promptOnlyTargets) delete guildRuntimeState.promptOnlyTargets[sessionId];
      } else if (askChannelId) {
        // Cold-start fallback before session channel exists: prompt-only so normal session output never streams into #ask-user.
        guildRuntimeState.targets[sessionId] = { channelId: askChannelId, threadId: null };
        guildRuntimeState.promptOnlyTargets = { ...(guildRuntimeState.promptOnlyTargets ?? {}), [sessionId]: true };
      }

      const promptId = String(titled?.id ?? "");
      const previousPending = guildRuntimeState.pendingPrompts?.[sessionId];
      if (previousPending && previousPending.id !== promptId) {
        void mirroredPrompts.settle(`${sessionId}:${previousPending.id}`, "cancelled");
      }
      if (promptId) {
        mirroredPrompts.register({
          sessionId,
          promptId,
          ttlMs: config.promptTtlMs,
          onExpire: () => {
            if (guildRuntimeState.pendingPrompts?.[sessionId]?.id === promptId) {
              delete guildRuntimeState.pendingPrompts[sessionId];
              guildRuntimeState.pendingPrompt = Object.values(guildRuntimeState.pendingPrompts)[0] ?? null;
              releaseGuildPromptOnlyTarget(sessionId);
            }
          },
        });
      }

      const prompt = bridgeRef.askUser(sessionId, titled, guildRuntimeState);
      if (!prompt) return null;
      log.info("prompt forwarded to discord guild channels", {
        sessionId,
        sessionChannelId,
        askChannelId,
        promptId: prompt.id,
      });
      return sessionChannelId ?? askChannelId;
    },
    log,
  });

  const seenSubagentToolCalls = new Map<string, Set<string>>();
  const pendingIdlessSubagentTools = new Map<string, string>();

  const turnWorkThreads = createTurnWorkThreadManager({
    startThreadFromMessage: async (channelId, messageId, name) => {
      const ch: any = await discord.channels.fetch(channelId);
      if (!ch?.messages?.fetch) throw new Error(`channel ${channelId} does not support messages.fetch`);
      const msg: any = await ch.messages.fetch(messageId);
      if (msg?.thread?.id) {
        if (msg.thread.archived === true && typeof msg.thread.setArchived === "function") {
          await msg.thread.setArchived(false, "reuse pi turn work thread").catch(() => {});
        }
        return { threadId: String(msg.thread.id) };
      }
      if (!msg?.startThread) throw new Error(`message ${messageId} does not support startThread`);
      const thread: any = await msg.startThread({
        name,
        autoArchiveDuration: ThreadAutoArchiveDuration?.OneHour ?? 60,
        reason: "pi turn tool calls",
      });
      return { threadId: String(thread.id) };
    },
    sendStarterAndStartThread: async (channelId, starterText, name, anchorMessageId) => {
      const ch: any = await discord.channels.fetch(channelId);
      const normalized = String(name ?? "").trim().toLowerCase();
      // Scope reuse strictly to the current turn's anchor message ID (or exact untagged turn name),
      // and never archive unrelated active Work Threads from other turns.
      const reused = await findOrReuseActiveThread(
        ch,
        anchorMessageId
          ? (t) => String(t.id) === String(anchorMessageId)
          : (t) =>
              normalized.length > 0 &&
              String(t.name ?? "").trim().toLowerCase() === normalized &&
              !turnWorkThreads.isWorkThread(String(t.id)),
        null,
      );
      if (reused) {
        return { messageId: null, threadId: reused };
      }
      if (!ch?.send) throw new Error(`channel ${channelId} is not sendable`);
      const flags = MessageFlags?.SuppressNotifications;
      const starter: any = await ch.send({
        content: starterText,
        ...NO_MENTIONS,
        ...(flags ? { flags } : {}),
      });
      try {
        if (!starter?.startThread) throw new Error("starter message does not support startThread");
        const thread: any = await starter.startThread({
          name,
          autoArchiveDuration: ThreadAutoArchiveDuration?.OneHour ?? 60,
          reason: "pi turn tool calls",
        });
        return { messageId: String(starter.id), threadId: String(thread.id) };
      } catch (error) {
        await starter?.delete?.().catch(() => {});
        throw error;
      }
    },
    sendThreadMessage: async (threadId, text) => {
      const sentId = await sendText(threadId, text, undefined, { suppressNotifications: true });
      if (!sentId) throw new Error(`failed to send message to work thread ${threadId}`);
    },
    sendThreadAttachment: async (threadId, plan) => {
      const channel: any = await discord.channels.fetch(threadId);
      if (!channel || !channel.isTextBased?.()) return false;
      if (String(channel.guildId ?? "") !== config.guildId) {
        log.warn("blocked discord work-thread attachment outside configured guild", {
          threadId,
          guildId: channel.guildId ?? null,
        });
        return false;
      }
      const flags = MessageFlags?.SuppressNotifications;
      return deliverOutboundAttachment(channel, plan, null, flags ? { flags } : undefined);
    },
    sendChannelMessage: async (channelId, text) => {
      await sendText(channelId, text);
    },
    editChannelMessage: async (channelId, messageId, text) => {
      return editText(channelId, messageId, text);
    },
    archiveThread: async (threadId, reason) => {
      const thread: any = await discord.channels.fetch(threadId);
      if (!thread || String(thread.guildId ?? "") !== config.guildId) return;
      if (thread.archived === true) return;
      if (thread?.setArchived) await thread.setArchived(true, reason);
    },
    log,
  });

  async function isReadOnlyGuildWorkThread(channelId: string, channelObj?: any): Promise<boolean> {
    if (!channelId) return false;
    // Never classify a user's interactive `/watch` thread as a read-only tool-activity Work Thread.
    if (router.interactionThreadSession(channelId)) return false;
    if (turnWorkThreads.isWorkThread(channelId)) return true;
    // Fast skip for top-level guild session channels, `#ask-user`, and `#pr-ready`.
    if (guildChannels.sessionIdForChannel(channelId) || guildChannels.isAskChannel(channelId) || guildChannels.isPrChannel(channelId)) return false;
    if (guildChannels.isSubagentThread(channelId)) return false;
    const ch = channelObj
      ?? discord.channels?.cache?.get?.(channelId)
      ?? (await discord.channels.fetch(channelId).catch(() => null));
    const isThread = Boolean(ch?.isThread?.());
    const parentId = ch?.parentId ? String(ch.parentId) : null;
    if (!isThread || !parentId) return false;
    if (guildChannels.sessionIdForChannel(parentId) === null) return false;
    return isWorkThreadName(ch?.name);
  }

  const GUILD_TEXT_TYPE = ChannelType?.GuildText ?? 0;
  const GUILD_CATEGORY_TYPE = ChannelType?.GuildCategory ?? 4;
  const OVERWRITE_ROLE = OverwriteType?.Role ?? 0;
  const OVERWRITE_MEMBER = OverwriteType?.Member ?? 1;
  const PERM_FLAGS: Record<string, any> = PermissionsBitField?.Flags ?? {};

  const toRecord = (ch: any): GuildChannelRecord => ({
    id: String(ch.id),
    name: String(ch.name ?? ""),
    type: ch.type === GUILD_TEXT_TYPE ? "text" : ch.type === GUILD_CATEGORY_TYPE ? "category" : "other",
    parentId: ch.parentId ? String(ch.parentId) : null,
    position: typeof ch.position === "number" ? ch.position : undefined,
    topic: typeof ch.topic === "string" ? ch.topic : null,
    createdTimestamp: typeof ch.createdTimestamp === "number" ? ch.createdTimestamp : undefined,
  });

  const fetchPinnedGuild = async () => discord.guilds.fetch(config.guildId);

  guildChannels = createGuildChannelManager({
      guildId: config.guildId,
      activeCategoryId: config.categoryId,
      archiveCategoryId: config.archiveCategoryId,
      askChannelId: config.askChannelId,
      prChannelId: config.prChannelId,
      prAlertsEnabled: config.prAlertsEnabled,
      cleanupMode: config.channelCleanup,
      allowedUsers: config.allowedUsers,
      allowAll: config.allowAll,
      getBotUserId: () => discord.user?.id ?? null,
      listGuildChannels: async () => {
        const guild: any = await fetchPinnedGuild();
        const fetched = await guild.channels.fetch();
        const out: GuildChannelRecord[] = [];
        for (const ch of fetched?.values?.() ?? []) {
          if (ch) out.push(toRecord(ch));
        }
        return out;
      },
      createCategory: async (name, reason) => {
        const guild: any = await fetchPinnedGuild();
        const created = await guild.channels.create({
          name,
          type: GUILD_CATEGORY_TYPE,
          reason,
        });
        return toRecord(created);
      },
      createTextChannel: async ({ name, parentId, position, topic, permissionOverwrites, reason }) => {
        const guild: any = await fetchPinnedGuild();
        const payload: Record<string, unknown> = {
          name,
          type: GUILD_TEXT_TYPE,
          topic,
          reason,
        };
        if (parentId) payload.parent = parentId;
        if (typeof position === "number") payload.position = position;
        if (permissionOverwrites && permissionOverwrites.length > 0) {
          payload.permissionOverwrites = permissionOverwrites.map((ow) => ({
            id: ow.id,
            type: ow.type === "role" ? OVERWRITE_ROLE : OVERWRITE_MEMBER,
            ...(ow.allow ? { allow: ow.allow.map((flag) => PERM_FLAGS[flag] ?? flag) } : {}),
            ...(ow.deny ? { deny: ow.deny.map((flag) => PERM_FLAGS[flag] ?? flag) } : {}),
          }));
        }
        const created = await guild.channels.create(payload);
        return toRecord(created);
      },
      moveChannelToCategory: async (channelId, parentId, reason) => {
        const channel: any = await discord.channels.fetch(channelId);
        if (channel?.setParent) {
          await channel.setParent(parentId, { lockPermissions: false, reason });
        }
      },
      setChannelPosition: async (channelId, position, reason) => {
        const channel: any = await discord.channels.fetch(channelId);
        if (channel?.setPosition) {
          await channel.setPosition(position, { reason });
        }
      },
      renameChannel: async (channelId, name, reason) => {
        const channel: any = await discord.channels.fetch(channelId);
        if (channel?.setName) {
          await channel.setName(name, reason);
        }
      },
      hasChannelMessages: async (channelId) => {
        const channel: any = await discord.channels.fetch(channelId);
        if (!channel?.messages?.fetch) return true;
        const fetched = await channel.messages.fetch({ limit: 1 });
        return (fetched?.size ?? 0) > 0;
      },
      getRecentSessionMessages: (sessionId, limit) => {
        const msgs = getClient(sessionId)?.viewState?.messages;
        if (!Array.isArray(msgs)) return [];
        return msgs
          .filter((m: any) => (m?.role === "user" || m?.role === "assistant") && typeof m?.text === "string" && m.text.trim().length > 0)
          .slice(-limit)
          .map((m: any) => ({ role: m.role as "user" | "assistant", text: m.text.trim() }));
      },
      sendSilentChannelMessage: async (channelId, text) => {
        const sentId = await sendText(channelId, text, [], { suppressNotifications: true });
        return Boolean(sentId);
      },
      sendHeaderCard: async (channelId, card: SessionHeaderCardPayload) => {
        return sendEmbed(channelId, card.embed, { components: [], suppressNotifications: true });
      },
      editHeaderCard: async (channelId, messageId, card: SessionHeaderCardPayload) => {
        try {
          const channel: any = await discord.channels.fetch(channelId);
          if (!channel || !channel.isTextBased?.()) return "error";
          if (String(channel.guildId ?? "") !== config.guildId) return "error";
          const message = await channel.messages?.fetch?.(messageId);
          if (!message?.edit) return "not_found";
          // Explicit `components: []` clears any legacy buttons on already-posted pinned cards.
          await message.edit({
            embeds: [card.embed],
            components: [],
            ...NO_MENTIONS,
          });
          return "ok";
        } catch (error: any) {
          if (error?.code === 10008 || error?.status === 404 || /unknown message/i.test(String(error))) {
            return "not_found";
          }
          log.warn("discord header card edit failed", { channelId, messageId, error: String(error) });
          return "error";
        }
      },
      pinChannelMessage: async (channelId, messageId) => {
        try {
          const channel: any = await discord.channels.fetch(channelId);
          if (!channel || !channel.isTextBased?.()) return false;
          if (String(channel.guildId ?? "") !== config.guildId) return false;
          const message = await channel.messages?.fetch?.(messageId);
          if (!message) return false;
          if (message.pinned === true) return true;
          if (!message.pin) return false;
          await message.pin("Pi live Session Header Card");
          return true;
        } catch (error) {
          log.warn("discord header card pin failed (missing Pin Messages?)", {
            channelId,
            messageId,
            error: String(error),
          });
          return false;
        }
      },
      applyChannelOverwrites: async (channelId, permissionOverwrites, reason) => {
        const channel: any = await discord.channels.fetch(channelId);
        if (channel?.permissionOverwrites?.set) {
          await channel.permissionOverwrites.set(
            permissionOverwrites.map((ow) => ({
              id: ow.id,
              type: ow.type === "role" ? OVERWRITE_ROLE : OVERWRITE_MEMBER,
              ...(ow.allow ? { allow: ow.allow.map((flag) => PERM_FLAGS[flag] ?? flag) } : {}),
              ...(ow.deny ? { deny: ow.deny.map((flag) => PERM_FLAGS[flag] ?? flag) } : {}),
            })),
            reason,
          );
        }
      },
      setChannelTopic: async (channelId, topic) => {
        const channel: any = await discord.channels.fetch(channelId);
        if (channel?.setTopic) await channel.setTopic(topic);
      },
      deleteChannel: async (channelId, reason) => {
        const channel: any = await discord.channels.fetch(channelId);
        if (channel?.delete) await channel.delete(reason);
      },
      createPublicThread: async (parentChannelId, { starterMessage, threadName, reason }) => {
        const parent: any = await discord.channels.fetch(parentChannelId);
        if (!parent?.isTextBased?.()) throw new Error("Parent channel is not text-based");
        const normalized = String(threadName ?? "").trim().toLowerCase();
        const reused = await findOrReuseActiveThread(
          parent,
          (t) => String(t.name ?? "").trim().toLowerCase() === normalized,
          "duplicate pi subagent thread",
        );
        if (reused) return { threadId: reused };
        const starter = await parent.send({ content: starterMessage, ...NO_MENTIONS });
        const thread = await starter.startThread({
          name: threadName,
          autoArchiveDuration: 60,
          reason,
        });
        return { threadId: String(thread.id) };
      },
      sendChannelMessage: async (channelId, text) => {
        await sendText(channelId, text);
      },
      archiveThread: async (threadId, reason) => {
        const thread: any = await discord.channels.fetch(threadId);
        if (thread?.setArchived) await thread.setArchived(true, reason);
      },
      unarchiveThread: async (threadId, reason) => {
        const thread: any = await discord.channels.fetch(threadId);
        if (thread?.setArchived) await thread.setArchived(false, reason);
      },
      isSessionLive: (sessionId) => {
        const client = getClient(sessionId);
        return Boolean(client?.ws) && client?.session?.subagentChild !== true;
      },
      initialMappings: router.getPersistedGuildChannels(),
      onMappingsChanged: (mappings) => router.setPersistedGuildChannels(mappings),
      initialSubagents: router.getPersistedGuildSubagents(),
      onSubagentsChanged: (subagents) => router.setPersistedGuildSubagents(subagents),
      initialAskChannel: router.getPersistedGuildAskChannel(),
      onAskChannelChanged: (askChannel) => router.setPersistedGuildAskChannel(askChannel),
      initialPrChannel: router.getPersistedGuildPrChannel(),
      onPrChannelChanged: (prChannel) => router.setPersistedGuildPrChannel(prChannel),
      onChannelBound: (sessionId, channelId) => {
        guildRuntimeState.targets = guildRuntimeState.targets ?? {};
        if (channelId) {
          guildRuntimeState.targets[sessionId] = { channelId, threadId: null };
          if (guildRuntimeState.promptOnlyTargets) delete guildRuntimeState.promptOnlyTargets[sessionId];
          // Prevent duplicate delivery if any user state still holds the same guild channel as a direct target.
          for (const userState of router.runtime.values()) {
            const t = userState.targets?.[sessionId];
            if (t && t.channelId === channelId && !t.threadId) {
              delete userState.targets![sessionId];
            }
          }
        } else {
          const prev = guildRuntimeState.targets[sessionId]?.channelId;
          if (prev) clearGuildChannelTyping(prev);
          delete guildRuntimeState.targets[sessionId];
          if (guildRuntimeState.promptOnlyTargets) delete guildRuntimeState.promptOnlyTargets[sessionId];
          if (guildRuntimeState.streams) delete guildRuntimeState.streams[sessionId];
          if (guildRuntimeState.pendingPrompts) delete guildRuntimeState.pendingPrompts[sessionId];
          sessionOpenTasks.delete(sessionId);
          sessionLastErrorEmbed.delete(sessionId);
          turnWorkThreads.clearSession(sessionId);
          void turnReactions.clearSession(sessionId, { markError: true });
          void mirroredPrompts.settleForSession(sessionId, null, "cancelled");
        }
      },
      log,
    });

  if (config.prAlertsEnabled) {
    const sendPrAlert = async (channelId: string, payload: DiscordAlertMessagePayload): Promise<string | null> => {
      const channel = await discord.channels.fetch(channelId).catch(() => null);
      if (!channel || !channel.isTextBased?.()) return null;
      const sent = await (channel as any).send(payload);
      return sent?.id ? String(sent.id) : null;
    };
    const editPrAlert = async (channelId: string, messageId: string, payload: DiscordAlertMessagePayload): Promise<PrAlertEditResult> => {
      try {
        const channel = await discord.channels.fetch(channelId);
        if (!channel || !channel.isTextBased?.()) return "not_found";
        const msg = await (channel as any).messages.fetch(messageId);
        await msg.edit(payload);
        return true;
      } catch (error: any) {
        const code = Number(error?.code);
        const status = Number(error?.status);
        if (code === 10003 || code === 10008 || status === 404 || /unknown (channel|message)|10003|10008/i.test(String(error?.message ?? error))) {
          return "not_found";
        }
        log.warn("discord #pr-ready edit failed transiently; will retry on next poll", { channelId, messageId, error: String(error) });
        return false;
      }
    };
    prAlertWatcher = createPrAlertWatcher({
      ensureChannelId: async () => (await guildChannels.ensurePrChannel())?.channelId ?? null,
      sendAlert: sendPrAlert,
      editAlert: editPrAlert,
      getMentionUserIds: () => extractMentionUserIds(config.allowedUsers),
      initialAlerts: router.getPersistedPrAlerts(),
      onAlertsChanged: (alerts) => router.setPersistedPrAlerts(alerts),
      log,
    });
  }

  // Hydrate active guild targets from persisted mappings right away so direct routing works immediately.
  for (const [sessionId, entry] of Object.entries(guildChannels.getMappings())) {
    if (entry.status === "active") {
      guildRuntimeState.targets = guildRuntimeState.targets ?? {};
      guildRuntimeState.targets[sessionId] = { channelId: entry.channelId, threadId: null };
    }
  }

  // ── Shared chat bridge with Discord as its ChatAdapter ───────────────────
  const capabilities: ChatCapabilities = {
    maxMessageLength: DISCORD_TEXT_LIMIT,
    maxButtonsPerRow: BUTTONS_PER_ROW,
    maxActionRows: 5,
    supportsEdit: true,
    supportsTyping: true,
    supportsThreads: true,
    supportsAttachments: true,
  };

  const adapter: ChatAdapter = {
    platform: "discord",
    capabilities,
    log,
    async sendText(target: ChatTarget, text: string): Promise<string | null> {
      return sendText(target.threadId || target.channelId, text);
    },
    async editText(target: ChatTarget, messageId: string, text: string): Promise<boolean> {
      return editText(target.threadId || target.channelId, messageId, text);
    },
    async publishFinalText(
      target: ChatTarget,
      text: string,
      opts: { label: string; liveMessageId: string | null },
    ): Promise<boolean> {
      const plan = planOutboundResponse(text, { label: opts.label });
      if (plan.kind !== "attachment") return false;
      const channelId = target.threadId || target.channelId;
      try {
        const channel = await discord.channels.fetch(channelId);
        if (!channel || !channel.isTextBased()) return false;
        if (String(channel.guildId ?? "") !== config.guildId) {
          log.warn("blocked discord attachment outside configured guild", { channelId, guildId: channel.guildId ?? null });
          return true;
        }
        return await deliverOutboundAttachment(channel as any, plan, opts.liveMessageId);
      } catch (error) {
        log.warn("discord channel fetch failed for outbound attachment", { channelId, error: String(error) });
        return false;
      }
    },
    async setTyping(target: ChatTarget, active: boolean): Promise<void> {
      const channelId = target.threadId || target.channelId;
      if (guildChannels.sessionIdForChannel(channelId)) {
        if (active) startGuildChannelTyping(channelId);
        else clearGuildChannelTyping(channelId);
        return;
      }
      const state = [...router.runtime.values()].find((s) => (s.threadId || s.responseChannelId) === channelId);
      if (!state) return;
      if (active) startTyping(state, channelId);
      else clearTyping(state);
    },
    async sendToolLine(target: ChatTarget, sessionId: string, text: string, turnId?: number): Promise<void> {
      const channelId = target.threadId || target.channelId;
      if (target.threadId || !guildChannels.sessionIdForChannel(channelId)) {
        await sendText(channelId, text);
        return;
      }
      await turnWorkThreads.postToolLine(sessionId, channelId, text, turnId);
    },
    async sendToolResult(target: ChatTarget, sessionId: string, result: ChatToolResult, turnId?: number): Promise<void> {
      const channelId = target.threadId || target.channelId;
      // Strictly Work-Thread-only: never dump tool outputs into non-session channels or /watch threads.
      if (target.threadId || !guildChannels.sessionIdForChannel(channelId)) return;
      await turnWorkThreads.postToolResult(sessionId, channelId, result, turnId);
    },
    async sendThinking(target: ChatTarget, sessionId: string, text: string, turnId?: number): Promise<void> {
      const channelId = target.threadId || target.channelId;
      // Strictly Work-Thread-only: never dump thinking blocks into non-session channels or /watch threads.
      if (target.threadId || !guildChannels.sessionIdForChannel(channelId)) return;
      await turnWorkThreads.postThinking(sessionId, channelId, text, turnId);
    },
    onUserMessageSent(target: ChatTarget, sessionId: string, messageId: string, text: string, turnId?: number): void {
      if (target.threadId || !guildChannels.sessionIdForChannel(target.channelId)) return;
      turnWorkThreads.recordAnchor(sessionId, target.channelId, messageId, text, turnId);
    },
    async onTurnEnd(_target: ChatTarget, sessionId: string, turnId?: number): Promise<void> {
      await turnWorkThreads.finishTurn(sessionId, turnId);
      await turnReactions.finishTurn(sessionId, turnId);
      scheduleHeaderRefresh(sessionId, { working: false });
    },
  };

  function* bridgeUsers(): Iterable<[string, ChatRuntimeState]> {
    if (Object.keys(guildRuntimeState.targets ?? {}).length > 0) {
      yield ["__guild__", guildRuntimeState];
    }
    for (const [userId, state] of router.runtime.entries()) {
      yield [userId, state];
    }
  }

  const bridge: ChatBridge = createChatBridge({
    adapter,
    promptTtlMs: config.promptTtlMs,
    streamEditIntervalMs: STREAM_EDIT_INTERVAL_MS,
    users: () => bridgeUsers(),
    renderPrompt: async (target, prompt, body) => {
      const controls = buildPromptControls(prompt, { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder });
      const targetChannelId = target.threadId || target.channelId;
      const isGuildPrompt = Boolean(
        guildRuntimeState.pendingPrompts?.[prompt.sessionId]?.id === prompt.id &&
        (guildChannels.channelIdForSession(prompt.sessionId) === targetChannelId || guildChannels.isAskChannel(targetChannelId)),
      );
      if (isGuildPrompt) {
        const key = `${prompt.sessionId}:${prompt.id}`;
        const sessionChannelId = guildChannels.channelIdForSession(prompt.sessionId);
        const askChannelId = guildChannels.getAskChannelId();
        const sessionMeta = guildChannels.getSessionMeta(prompt.sessionId);
        const sessionObj = getClient(prompt.sessionId)?.session;
        const projectName = sessionMeta?.projectName ?? deriveProjectName(toGuildSessionDescriptor(prompt.sessionId, sessionObj));
        const deliveries: Array<Promise<boolean>> = [];

        const { prefixChunks, embedBody } = splitPromptForEmbed(body);
        const promptEmbed = buildPromptEmbed({
          body: embedBody,
          projectName,
          channelName: sessionMeta?.channelName ?? null,
          sessionChannelId,
          createdAt: prompt.createdAt,
        });

        if (sessionChannelId && sessionChannelId !== askChannelId) {
          deliveries.push(
            (async () => {
              for (const chunk of prefixChunks) {
                const chunkId = await sendText(sessionChannelId, chunk);
                if (!chunkId) {
                  log.warn("aborting session-channel prompt embed after failed prefix chunk", {
                    promptId: prompt.id,
                    sessionId: prompt.sessionId,
                    channelId: sessionChannelId,
                  });
                  return false;
                }
              }
              const sentId = await sendEmbed(sessionChannelId, promptEmbed, { components: controls });
              if (!sentId) return false;
              await mirroredPrompts.attachMessage(key, {
                channelId: sessionChannelId,
                messageId: sentId,
                body: embedBody,
                usesEmbed: true,
                deleteOnSettle: false,
                projectName,
                channelName: sessionMeta?.channelName ?? null,
                sessionChannelId,
                createdAt: prompt.createdAt,
              });
              return true;
            })(),
          );
        }
        if (askChannelId) {
          const askMentionUsers = extractMentionUserIds(config.allowedUsers);
          const askHeader = formatAskUserMirrorBody({
            projectName,
            channelName: sessionMeta?.channelName ?? null,
            sessionChannelId,
            mentionUserIds: askMentionUsers,
            body: "",
          }).trimEnd();
          const askPrefixSent: Array<{ id: string; content: string }> = [];
          const attachAskPrefixes = async (): Promise<void> => {
            for (const ref of askPrefixSent) {
              await mirroredPrompts.attachMessage(key, {
                channelId: askChannelId,
                messageId: ref.id,
                body: ref.content,
                deleteOnSettle: true,
              });
            }
          };
          deliveries.push(
            (async () => {
              for (const chunk of prefixChunks) {
                const chunkId = await sendText(askChannelId, chunk, [], {
                  suppressNotifications: true,
                  onSent: (sent) => askPrefixSent.push(sent),
                });
                if (!chunkId) {
                  log.warn("aborting #ask-user prompt embed after failed prefix chunk", {
                    promptId: prompt.id,
                    sessionId: prompt.sessionId,
                    channelId: askChannelId,
                  });
                  await attachAskPrefixes();
                  return false;
                }
              }
              const sentId = await sendEmbed(askChannelId, promptEmbed, {
                content: askHeader,
                components: controls,
                mentionUsers: askMentionUsers,
              });
              await attachAskPrefixes();
              if (!sentId) return false;
              await mirroredPrompts.attachMessage(key, {
                channelId: askChannelId,
                messageId: sentId,
                body: embedBody,
                contentHeader: askHeader,
                usesEmbed: true,
                deleteOnSettle: true,
                projectName,
                channelName: sessionMeta?.channelName ?? null,
                sessionChannelId,
                createdAt: prompt.createdAt,
              });
              return true;
            })(),
          );
        }
        const results = await Promise.all(deliveries);
        if (!results.some(Boolean)) {
          log.warn("mirrored guild question could not be delivered to any channel", {
            promptId: prompt.id,
            session: prompt.sessionId,
            sessionChannelId,
            askChannelId,
          });
          releaseGuildPromptOnlyTarget(prompt.sessionId);
          await mirroredPrompts.settle(key, "cancelled");
          throw new Error("mirrored prompt delivery failed");
        }
        log.info("mirrored question delivered with controls", {
          promptId: prompt.id,
          session: prompt.sessionId,
          deliveredChannels: results.filter(Boolean).length,
          controls: controls.length,
        });
        return;
      }

      const { prefixChunks, embedBody } = splitPromptForEmbed(body);
      for (const chunk of prefixChunks) {
        const chunkId = await sendText(targetChannelId, chunk);
        if (!chunkId) {
          log.warn("question could not be delivered (prefix chunk send failed)", {
            promptId: prompt.id,
            session: prompt.sessionId,
            channelId: targetChannelId,
          });
          return;
        }
      }
      const sentId = await sendEmbed(
        targetChannelId,
        buildPromptEmbed({ body: embedBody, createdAt: prompt.createdAt }),
        { components: controls },
      );
      if (!sentId) log.warn("question could not be delivered", { promptId: prompt.id, session: prompt.sessionId });
      else log.info("question delivered with controls", { promptId: prompt.id, controls: controls.length });
    },
    sendToSession: (sessionId, payload) => {
      if (wsBridge) {
        return wsBridge.sendUiResponse(sessionId, payload);
      }
      if (!useLegacyTestClients) return false;
      const client = piClients.get(sessionId);
      if (!client?.ws) return false;
      try {
        client.ws.send(JSON.stringify({ ...payload, sessionId }));
        return true;
      } catch (error) {
        log.warn("bridge send failed", { sessionId, error: String(error) });
        return false;
      }
    },
  });

  piEventHooks.push((sessionId: string, event: any) => {
    const session = getClient(sessionId)?.session ?? event?.session;
    if (event?.type === "subagent_connected") {
      if (
        guildReady &&
        session?.parentSessionId &&
        !shouldSkipSubagentThread({
          subagentAgent: session.subagentAgent,
          subagentName: session.subagentName,
          disablePidash: session.disablePidash === true,
        })
      ) {
        void guildChannels.ensureSubagentThread({
          sessionId,
          parentSessionId: session.parentSessionId,
          subagentAgent: session.subagentAgent,
          subagentName: session.subagentName,
          disablePidash: session.disablePidash === true,
        });
      }
      return;
    }
    if (event?.type === "subagent_event") {
      if (
        guildReady &&
        !shouldSkipSubagentThread({
          subagentAgent: session?.subagentAgent,
          subagentName: session?.subagentName,
          disablePidash: session?.disablePidash === true,
        })
      ) {
        const inner = event?.event;
        if (inner?.type === "tool_execution_start" || inner?.type === "tool_call") {
          const merged = { ...inner, ...(inner?.toolCall || {}) };
          const callId = extractToolCallId(inner);
          const toolName = String(merged?.toolName || merged?.name || merged?.tool || "").trim();
          let duplicate = false;
          if (callId) {
            let seen = seenSubagentToolCalls.get(sessionId);
            if (!seen) {
              seen = new Set<string>();
              seenSubagentToolCalls.set(sessionId, seen);
            }
            if (seen.has(callId)) {
              duplicate = true;
            } else {
              if (seen.size >= 256) {
                const oldest = seen.values().next().value;
                if (oldest !== undefined) seen.delete(oldest);
              }
              seen.add(callId);
            }
            pendingIdlessSubagentTools.delete(sessionId);
          } else if (inner?.type === "tool_execution_start" && toolName && pendingIdlessSubagentTools.get(sessionId) === toolName) {
            pendingIdlessSubagentTools.delete(sessionId);
            duplicate = true;
          } else if (inner?.type === "tool_call" && toolName) {
            pendingIdlessSubagentTools.set(sessionId, toolName);
          } else {
            pendingIdlessSubagentTools.delete(sessionId);
          }
          if (!duplicate) {
            const line = toolLine(merged);
            if (line) void guildChannels.forwardSubagentProgress(sessionId, line);
          }
        } else if (inner?.type === "message_end" && inner?.message?.role === "assistant") {
          const content = inner.message.content;
          const text = Array.isArray(content)
            ? content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n").trim()
            : typeof content === "string"
              ? content.trim()
              : "";
          if (text) void guildChannels.forwardSubagentProgress(sessionId, truncateLine(text, 600));
        }
      }
      return;
    }
    if (event?.type === "subagent_removed") {
      seenSubagentToolCalls.delete(sessionId);
      pendingIdlessSubagentTools.delete(sessionId);
      void guildChannels.onSubagentRemoved(sessionId);
      return;
    }
    if (session?.subagentChild === true || session?.isSubagent === true) {
      if (event?.type === "extension_ui_request") {
        log.warn("discord_ui_request_dropped_subagent_child", {
          sessionId,
          id: typeof event?.id === "string" ? event.id : null,
          method: typeof event?.method === "string" ? event.method : null,
        });
      }
      return;
    }
    if (event?.type === "session_connected") {
      if (guildReady && session?.subagentChild !== true && session?.isSubagent !== true) {
        void guildChannels.ensureSessionChannel(toGuildSessionDescriptor(sessionId, session));
      }
      return;
    }
    if (event?.type === "session_updated") {
      scheduleHeaderRefresh(sessionId);
      return;
    }
    if (event?.type === "tasks-list") {
      const openCount = countOpenTasks(event?.tasks);
      if (openCount !== null) {
        sessionOpenTasks.set(sessionId, openCount);
        scheduleHeaderRefresh(sessionId);
      }
      return;
    }
    if (event?.type === "session_removed" || event?.type === "session_disconnected") {
      router.cancelPendingUiRequests(sessionId, String(event.type));
      void turnReactions.clearSession(sessionId, { markError: true });
      guildChannels.onSessionDisconnected(sessionId);
      return;
    }
    if (event?.type === "extension_ui_request" || event?.type === "ui-dismiss" || event?.type === "ui_prompt_end") {
      if (
        event?.type === "extension_ui_request" &&
        session?.supervisedPeer === true
      ) {
        log.warn("discord_ui_request_dropped_supervised_peer", {
          sessionId,
          id: typeof event?.id === "string" ? event.id : null,
          method: typeof event?.method === "string" ? event.method : null,
        });
        return;
      }
      if (event?.type === "ui-dismiss" || event?.type === "ui_prompt_end") {
        void mirroredPrompts.settleForSession(
          sessionId,
          typeof event?.id === "string" ? event.id : null,
          "answered_in_tui",
        );
        releaseGuildPromptOnlyTarget(sessionId);
      }
      router.handleUiRequest(sessionId, event, bridge);
      return;
    }
    if (event?.type === "replay_start" || event?.type === "replay_end" || event?.type === "replay_complete") {
      return;
    }
    const isReplaying = getClient(sessionId)?.replaying === true;
    const activeTurnId = guildRuntimeState.streams?.[sessionId]?.turnId;
    if (!isReplaying) {
      if (event?.type === "agent_start") {
        scheduleHeaderRefresh(sessionId, { working: true });
      } else if (event?.type === "agent_end" || event?.type === "agent_settled") {
        if (event?.error || event?.isError === true || event?.stopReason === "error" || isAbortedTurnEvent(event)) {
          turnReactions.markError(sessionId, activeTurnId);
        }
        scheduleHeaderRefresh(sessionId, { working: false });
      } else if (event?.type === "message_end" || event?.type === "turn_end") {
        const errText = extractErrorText(event);
        if (errText) {
          turnReactions.markError(sessionId, activeTurnId);
          postSessionErrorEmbed(sessionId, errText);
        } else if (isAbortedTurnEvent(event)) {
          turnReactions.markError(sessionId, activeTurnId);
        }
        scheduleHeaderRefresh(sessionId);
      } else if (event?.type === "error") {
        const errText = extractErrorText(event);
        turnReactions.markError(sessionId, activeTurnId);
        if (errText) postSessionErrorEmbed(sessionId, errText);
      }
    }
    const hasGuildTarget = guildChannels.hasActiveChannel(sessionId);
    if (router.runtime.size === 0 && !hasGuildTarget) return;
    if (isReplaying) return;
    bridge.onPiEvent(sessionId, event);
  });

  // ── Reaction shortcuts ───────────────────────────────────────────────────
  discord.on("messageReactionAdd", async (reaction: any, user: any) => {
    try {
      if (user?.bot) return;
      if (reaction?.partial) await reaction.fetch().catch(() => {});
      const message = reaction?.message?.partial ? await reaction.message.fetch().catch(() => null) : reaction?.message;
      if (!message) return;
      if (!message.guildId || String(message.guildId) !== config.guildId) return;

      const userId = String(user?.id ?? "");
      const channelId = String(message.channelId ?? "");
      const emoji = reaction.emoji?.name ?? "";

      if (message.author?.id !== discord.user?.id) {
        // Allowed user reacting 🛑 (or ⏹) on an active prompt message or active turn immediately aborts.
        if (emoji !== REACTION_ABORT && emoji !== "⏹" && emoji !== "⏹️") return;
        if (!config.allowAll && !config.allowedUsers.has(userId)) return;
        const trackedSession = turnReactions.resolveAbortSession(channelId, String(message.id ?? ""));
        const boundSession = trackedSession ?? (() => {
          const sid = resolveBoundGuildSession(String(message.guildId), channelId);
          if (!sid) return null;
          const live = getClient(sid)?.session;
          return live?.working === true || turnReactions.hasActiveTurn(sid) ? sid : null;
        })();
        if (!boundSession) return;
        const stopped = command(boundSession, { command: "abort" });
        log.info("reaction abort on user prompt message", {
          userId,
          sessionId: boundSession,
          channelId,
          messageId: message.id,
          emoji,
          stopped,
        });
        return;
      }

      await router.handleReaction({
        userId,
        channelId,
        guildId: String(message.guildId),
        emoji,
        messageId: message.id,
        deleteMessage: () => message.delete(),
        expectEcho: (state, sessionId, text) => bridge.expectEcho(state, sessionId, text),
        expectGuildEcho: (sessionId, text) => bridge.expectEcho(guildRuntimeState, sessionId, text),
      });
    } catch (error) {
      log.warn("reaction handling failed", { error: String(error) });
    }
  });

  // ── Slash command registration (dedicated server only) ───────────────────
  async function registerCommands(clientId: string, guildId: string): Promise<void> {
    const rest = new REST().setToken(config.token);
    const body = buildGuildCommandPayloads({
      SlashCommandBuilder,
      ContextMenuCommandBuilder,
      ApplicationCommandType,
      InteractionContextType,
      ApplicationIntegrationType,
    });
    const scope = `guild:${guildId}`;
    let liveSlashCommands: string[] | null = null;
    try {
      const route = Routes.applicationGuildCommands(clientId, guildId);
      const current = (await rest.get(route)) as any[];
      liveSlashCommands = Array.isArray(current)
        ? current
          .filter((cmd: any) => (cmd?.type ?? 1) === 1 && typeof cmd?.name === "string" && cmd.name.trim().length > 0)
          .map((cmd: any) => cmd.name.trim())
        : [];
      const comparison = compareCommandPayloads(current as any[], body as any[]);
      if (!comparison.changed) {
        registeredSlashCommands = liveSlashCommands;
        log.debug("slash commands unchanged", { scope, count: body.length });
        return;
      }
      log.info("command definitions changed", { scope, commands: comparison.differing.slice(0, 10) });
      await rest.put(route, { body });
      registeredSlashCommands = body
        .filter((cmd: any) => (cmd?.type ?? 1) === 1 && typeof cmd?.name === "string" && cmd.name.trim().length > 0)
        .map((cmd: any) => cmd.name.trim());
      log.info("slash commands registered", { scope, count: body.length });
    } catch (error) {
      if (liveSlashCommands !== null) {
        registeredSlashCommands = liveSlashCommands;
      }
      log.warn("slash command registration failed", { scope, error: String(error) });
    }
  }

  async function clearStaleGlobalCommands(clientId: string): Promise<void> {
    const rest = new REST().setToken(config.token);
    const route = Routes.applicationCommands(clientId);
    try {
      const current = (await rest.get(route)) as any[];
      if (!Array.isArray(current) || current.length === 0) {
        log.debug("no stale global slash commands to clear");
        return;
      }
      await rest.put(route, { body: [] });
      log.info("cleared stale global slash commands", { count: current.length });
    } catch (error) {
      log.warn("failed to clear stale global slash commands", { error: String(error) });
    }
  }

  // ── Interaction helpers & UI state maps ──────────────────────────────────
  const isComponent = (interaction: any) => Boolean(interaction.isButton?.() || interaction.isStringSelectMenu?.());

  async function acknowledge(interaction: any, content: string, ephemeral = true): Promise<void> {
    try {
      if (isComponent(interaction)) {
        await interaction.update({ content, components: [], allowedMentions: { parse: [], users: [] } });
      }
      else if (interaction.deferred || interaction.replied) await interaction.editReply({ content });
      else await interaction.reply({ content, ephemeral });
    } catch (error) {
      log.debug("acknowledge failed", { error: String(error) });
    }
  }

  function resolvePrompt(prompt: PendingPrompt, raw: string, state: DiscordRuntimeUserState, interaction: any): void {
    const answered = bridge.answer(state, raw, (content) => void acknowledge(interaction, content), prompt.sessionId);
    if (answered) router.releasePromptOnlyTarget(state, prompt.sessionId);
  }

  async function switchWatch(state: DiscordRuntimeUserState, interaction: any, sessionId: string): Promise<void> {
    const result = await router.switchWatch(state, {
      userId: interaction.user.id,
      username: interaction.user.username,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      canCreateThread: Boolean(interaction.channel?.threads?.create),
      createThread: interaction.channel?.threads?.create
        ? async (name, reason) => {
          const normalized = String(name ?? "").trim().toLowerCase();
          const reused = await findOrReuseActiveThread(
            interaction.channel,
            (t) => String(t.name ?? "").trim().toLowerCase() === normalized,
            "duplicate pi session thread",
          );
          if (reused) return reused;
          const thread = await interaction.channel.threads.create({
            name,
            autoArchiveDuration: 1440,
            reason,
          });
          return thread.id as string;
        }
        : undefined,
    }, sessionId);
    await acknowledge(interaction, result.ackText);
  }

  interface PickerContext {
    sessionId: string;
    preferGroup: string | null;
    ordered: ReturnType<typeof entriesFromModels>;
  }
  interface JobListContext {
    sessionId: string;
    kind: "async" | "cron";
    stoppable: string[];
  }
  interface TaskListContext {
    sessionId: string;
    tasks: DiscordTaskRecord[];
  }
  interface PendingTaskModal {
    userId: string;
    sessionId: string;
    taskId: string;
    createdAt: number;
  }
  interface PendingWorktreeRemoval {
    userId: string;
    sessionId: string;
    cwd: string;
    targetPath: string;
    relativePath: string;
    branch: string | null;
    head: string;
    force: boolean;
    createdAt: number;
  }

  const pickerContexts = new Map<string, PickerContext>();
  const jobLists = new Map<string, JobListContext>();
  const modalPromptSessions = new Map<string, string>();
  const modelAutocompleteCache = new Map<string, { fetchedAt: number; models: AvailableModelInfo[] }>();
  const taskListContexts = new Map<string, TaskListContext>();
  const taskModalSessions = new Map<string, PendingTaskModal>();
  const worktreeAutocompleteCache = new Map<string, { fetchedAt: number; worktrees: WorktreeItem[] }>();
  const pendingWorktreeRemovals = new Map<string, PendingWorktreeRemoval>();
  const mcpAutocompleteCache = new Map<string, { fetchedAt: number; servers: DiscordMcpServerRecord[] }>();
  const comsAutocompleteCache = new Map<
    string,
    { fetchedAt: number; peers: DiscordComsPeerRecord[]; stoppedPeers: DiscordComsPeerRecord[] }
  >();
  let worktreeConfirmSeq = 0;
  let taskModalSeq = 0;

  async function completeUserTaskFromDiscord(
    sessionId: string,
    rawTaskId: string,
    rawNote: string,
  ): Promise<{ ok: boolean; message: string }> {
    const taskId = normalizeTaskId(rawTaskId);
    if (!taskId) {
      return { ok: false, message: "Provide a task ID to complete (e.g. `/tasks action:complete id:3`)." };
    }
    const listRes = await router.requestSessionEvent({
      sessionId,
      command: "tasks-list",
      eventType: "tasks-list",
    });
    if (!listRes.ok) {
      return {
        ok: false,
        message: listRes.reason === "disconnected"
          ? "Session is not connected."
          : "Timed out waiting for the session.",
      };
    }
    const visible = extractTasksList(listRes.value);
    const task = visible.find((t) => String(t.id ?? "") === taskId);
    if (!task) {
      return { ok: false, message: `Task **#${taskId}** was not found in this session.` };
    }
    if (task.status === "completed") {
      return { ok: false, message: `Task **#${taskId}** is already completed.` };
    }
    if (task.assignee !== "user") {
      return {
        ok: false,
        message: `Task **#${taskId}** is assigned to \`[llm]\` — only \`[you]\` user-assigned tasks can be completed from Discord.`,
      };
    }
    const note = String(rawNote ?? "").trim().slice(0, TASK_COMPLETION_NOTE_MAX);
    const opRes = await router.requestSessionEvent({
      sessionId,
      command: "task-op",
      eventType: "task-op-result",
      payload: {
        op: "complete",
        taskId,
        ...(note ? { completionNote: note } : {}),
      },
      match: (ev) => (ev?.op === "complete" && String(ev?.taskId ?? "") === taskId ? ev : undefined),
    });
    if (!opRes.ok) {
      return {
        ok: false,
        message: opRes.reason === "disconnected"
          ? "Session is not connected."
          : "Timed out waiting for task completion.",
      };
    }
    if (opRes.value?.ok !== true) {
      return {
        ok: false,
        message: String(opRes.value?.error || `Task **#${taskId}** could not be completed.`),
      };
    }
    const prevOpen = sessionOpenTasks.get(sessionId);
    if (typeof prevOpen === "number" && prevOpen > 0) {
      sessionOpenTasks.set(sessionId, prevOpen - 1);
      scheduleHeaderRefresh(sessionId);
    }
    log.info("discord_user_task_completed", { sessionId, taskId, hasNote: note.length > 0 });
    const subjectPart = task.subject ? ` — ${truncateLine(String(task.subject), 120)}` : "";
    const notePart = note ? `\nNote: ${note}` : "";
    return {
      ok: true,
      message: `✅ Completed \`[you]\` task **#${taskId}**${subjectPart}${notePart}`,
    };
  }

  function createWorktreeConfirmToken(entry: Omit<PendingWorktreeRemoval, "createdAt">): string {
    const token = `${Date.now().toString(36)}-${++worktreeConfirmSeq}-${Math.random().toString(36).slice(2, 6)}`;
    rememberBounded(pendingWorktreeRemovals, token, { ...entry, createdAt: Date.now() });
    return token;
  }

  function createTaskModalToken(entry: Omit<PendingTaskModal, "createdAt">): string {
    const token = `${Date.now().toString(36)}-${++taskModalSeq}-${Math.random().toString(36).slice(2, 6)}`;
    rememberBounded(taskModalSessions, token, { ...entry, createdAt: Date.now() });
    return token;
  }

  function clampDiscordContent(text: string): string {
    if (text.length <= DISCORD_TEXT_LIMIT) return text;
    return `${text.slice(0, DISCORD_TEXT_LIMIT - 1).trimEnd()}…`;
  }

  /**
   * Worktree operations routed through the live Pi session's `pidash.ts` handlers
   * (which invoke `extensions/pidash/browser-ops.ts` directly without pulling Pi TUI
   * dependencies into the standalone `pidash-server.ts` daemon).
   */
  const worktreeOps: DiscordWorktreeOps = customWorktreeOps ?? {
    load: async (sessionId, cwd, loadOpts) => {
      const res = await router.requestSessionEvent<WorktreeListPayload>({
        sessionId,
        command: "worktrees-list",
        eventType: "worktrees-list",
        timeoutMs: loadOpts?.timeoutMs ?? 10_000,
        payload: {
          forceRefresh: loadOpts?.forceRefresh !== false,
          forceRefreshPrs: loadOpts?.forceRefreshPrs === true,
          includePrs: loadOpts?.includePrs !== false,
        },
      });
      if (!res.ok) {
        return {
          cwd,
          linkedCount: 0,
          dirtyCount: 0,
          inLinkedWorktree: false,
          worktrees: [],
          error: res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for worktree list.",
        };
      }
      return res.value;
    },
    prune: async (sessionId) => {
      const res = await router.requestSessionEvent<WorktreeOpResult>({
        sessionId,
        command: "worktrees-prune",
        eventType: "worktrees-op-result",
        timeoutMs: 15_000,
        match: (ev) => (ev?.op === "prune" ? ev : undefined),
      });
      if (!res.ok) {
        return {
          op: "prune",
          ok: false,
          message: res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for worktree prune.",
          pruned: [],
          removedGhosts: [],
          skippedGhosts: [],
        };
      }
      return res.value;
    },
    remove: async (sessionId, _cwd, paths, removeOpts) => {
      const res = await router.requestSessionEvent<WorktreeOpResult>({
        sessionId,
        command: "worktrees-remove",
        eventType: "worktrees-op-result",
        timeoutMs: 15_000,
        payload: {
          paths,
          force: removeOpts?.force === true,
          ...(removeOpts?.expectedByPath ? { expectedByPath: removeOpts.expectedByPath } : {}),
        },
        match: (ev) => (ev?.op === "remove" ? ev : undefined),
      });
      if (!res.ok) {
        return {
          op: "remove",
          ok: false,
          message: res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for worktree removal.",
          removed: [],
          failed: [],
        };
      }
      return res.value;
    },
  };

  function rememberBounded<T>(map: Map<string, T>, key: string, value: T): void {
    map.set(key, value);
    while (map.size > PICKER_CONTEXT_LIMIT) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  async function getCachedAutocompleteModels(sessionId: string): Promise<AvailableModelInfo[]> {
    const now = Date.now();
    const cached = modelAutocompleteCache.get(sessionId);
    if (cached && now - cached.fetchedAt < MODEL_AUTOCOMPLETE_CACHE_TTL_MS) {
      return cached.models;
    }
    const models = await router.requestModels(sessionId, MODEL_AUTOCOMPLETE_TIMEOUT_MS);
    if (models.length > 0) {
      rememberBounded(modelAutocompleteCache, sessionId, { fetchedAt: Date.now(), models });
    }
    return models;
  }

  function modelPickerComponents(page: ReturnType<typeof slicePickerPage>): any[] {
    const rows: any[] = [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`modelpick:${page.page}`)
        .setPlaceholder(`Choose a model (${page.total})`)
        .addOptions(page.items.map((entry, index) => ({
          label: pickerLabel(entry),
          value: String(page.offset + index),
          default: entry.current === true,
        }))),
    )];
    if (page.pages > 1) {
      rows.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`modelpage:${page.page - 1}`).setLabel("◀").setStyle(ButtonStyle.Secondary).setDisabled(page.page <= 1),
        new ButtonBuilder().setCustomId(`modelpage:${page.page + 1}`).setLabel("▶").setStyle(ButtonStyle.Secondary).setDisabled(page.page >= page.pages),
      ));
    }
    return rows;
  }

  function sessionSummaries(): SessionSummary[] {
    return getActiveSessions().map((session: any) => ({
      sessionId: session.sessionId,
      cwd: session.cwd,
      model: session.model,
      branch: session.branch,
      active: session.active,
      working: session.working,
      name: session.name,
      agentType: session.agentType,
      ...(session.remote === true ? { remote: true } : {}),
      ...(typeof session.machine === "string" && session.machine.trim() ? { machine: session.machine.trim() } : {}),
    }));
  }

  function sessionComponents(page: ReturnType<typeof buildSessionPage>, state: DiscordRuntimeUserState): any[] {
    const rows: any[] = [];
    for (let i = 0; i < page.items.length; i += BUTTONS_PER_ROW) {
      const row = new ActionRowBuilder();
      for (const session of page.items.slice(i, i + BUTTONS_PER_ROW)) {
        row.addComponents(
          new ButtonBuilder()
            .setCustomId(`watch:${session.sessionId}`)
            .setLabel(truncateLine(sessionLabel(session), 80))
            .setStyle(session.sessionId === state.watchedSessionId ? ButtonStyle.Success : ButtonStyle.Secondary),
        );
      }
      rows.push(row);
    }
    const nav = new ActionRowBuilder();
    let navUsed = false;
    if (page.pages > 1) {
      nav.addComponents(
        new ButtonBuilder().setCustomId(`sessions:${page.page - 1}`).setLabel("◀").setStyle(ButtonStyle.Secondary).setDisabled(page.page <= 1),
        new ButtonBuilder().setCustomId(`sessions:${page.page + 1}`).setLabel("▶").setStyle(ButtonStyle.Secondary).setDisabled(page.page >= page.pages),
      );
      navUsed = true;
    }
    if (state.watchedSessionId) {
      nav.addComponents(new ButtonBuilder().setCustomId("unwatch").setLabel("Disconnect").setStyle(ButtonStyle.Danger));
      navUsed = true;
    }
    if (navUsed) rows.push(nav);
    return rows.slice(0, 5);
  }

  async function sendWorkspaceFile(interaction: any, cwd: string, relative: string): Promise<void> {
    try {
      const root = fs.realpathSync(path.resolve(cwd));
      const candidate = path.resolve(root, relative);
      const resolvedPath = fs.realpathSync(candidate);
      if (resolvedPath !== root && !resolvedPath.startsWith(root + path.sep)) {
        await acknowledge(interaction, "That path resolves outside the session directory.");
        return;
      }
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) {
        await acknowledge(interaction, "That is not a file.");
        return;
      }
      if (stat.size > MAX_IMAGE_BYTES) {
        await acknowledge(interaction, `File is ${formatKB(stat.size)} — over the ${formatKB(MAX_IMAGE_BYTES)} limit.`);
        return;
      }
      await interaction.deferReply({ ephemeral: true });
      await interaction.editReply({
        files: [{ attachment: fs.readFileSync(resolvedPath), name: path.basename(resolvedPath) }],
        ...NO_MENTIONS,
      });
      log.info("file sent to discord", { userId: interaction.user.id, channelId: interaction.channelId, size: stat.size });
    } catch (error) {
      log.warn("workspace file delivery failed", { userId: interaction.user.id, channelId: interaction.channelId, code: (error as NodeJS.ErrnoException)?.code ?? null });
      await acknowledge(interaction, "Could not read or deliver that file.");
    }
  }

  async function statusCard(session: any, sessionId: string): Promise<any> {
    const state = session.active ? (session.working ? "busy" : "idle") : "ended";
    const ctxPct = computeContextPercent(getClient(sessionId)?.viewState?.tokens, session.contextWindow);
    const openTasks = sessionOpenTasks.has(sessionId) ? sessionOpenTasks.get(sessionId)! : null;
    const embed = buildStatusEmbed({
      sessionName: router.sessionName(sessionId),
      state,
      model: session.model ?? null,
      thinkingLevel: session.thinkingLevel ?? null,
      branch: session.branch ?? null,
      cwd: session.cwd ?? null,
      contextPercent: ctxPct,
      openTasks,
      supportsImages: session.supportsImages,
      container: Boolean(session.container),
      startedAt: session.startedAt ?? null,
      updatedAt: Date.now(),
    });

    const links: any[] = [];
    const dashboard = dashboardUrl();
    const [dashboardOk, usableDiff] = await Promise.all([
      dashboard ? isReachable(dashboard) : Promise.resolve(false),
      resolveUsableDiffUrl(session),
    ]);
    if (dashboard && dashboardOk) {
      links.push(new ButtonBuilder().setLabel("Dashboard").setStyle(ButtonStyle.Link).setURL(dashboard));
    }
    if (usableDiff.url) {
      links.push(new ButtonBuilder().setLabel("Diff").setStyle(ButtonStyle.Link).setURL(usableDiff.url));
    }
    const components = links.length ? [new ActionRowBuilder().addComponents(...links.slice(0, 5))] : [];
    return { embeds: [embed], components, ephemeral: true, ...NO_MENTIONS };
  }

  // ── Interactions ─────────────────────────────────────────────────────────
  discord.on("interactionCreate", async (interaction: any) => {
    const authorized = config.allowAll || config.allowedUsers.has(interaction.user?.id);
    if (!authorized) {
      if (interaction.isRepliable?.()) {
        await interaction.reply({ content: "Not authorized.", ephemeral: true }).catch(() => {});
      }
      log.warn("unauthorized discord interaction rejected", { user: interaction.user?.id });
      return;
    }

    if (interaction.guildId !== config.guildId) {
      if (interaction.isAutocomplete?.()) {
        await interaction.respond([]).catch(() => {});
      } else if (interaction.isRepliable?.()) {
        await acknowledge(interaction, "This bot only operates inside the configured Pi Discord server.");
      }
      return;
    }

    const state = router.userState(interaction.user.id);
    state.updatedAt = Date.now();

    if (interaction.isAutocomplete?.()) {
      const focused = interaction.options.getFocused(true);
      const commandName = String(interaction.commandName ?? "");
      if (commandName === "watch") {
        await interaction.respond(filterSessionChoices(sessionSummaries(), String(focused?.value ?? ""))).catch(() => {});
        return;
      }
      if (commandName === "model") {
        const channelId = String(interaction.channelId ?? "");
        if (
          guildChannels.isAskChannel(channelId) ||
          guildChannels.isPrChannel(channelId) ||
          guildChannels.isSubagentThread(channelId) ||
          await isReadOnlyGuildWorkThread(channelId, interaction.channel)
        ) {
          await interaction.respond([]).catch(() => {});
          return;
        }
        const route = router.resolveInteractionRoute({
          kind: "chat-input-command",
          handler: "slash-command",
          fallbackHandler: "autocomplete:model",
          commandName: "model",
          channelId,
          guildId: interaction.guildId,
          userId: interaction.user.id,
          disconnectedReply: "",
        });
        if (!route.ok) {
          await interaction.respond([]).catch(() => {});
          return;
        }
        const sessionId = route.sessionId;
        const models = await getCachedAutocompleteModels(sessionId);
        const currentModel = getClient(sessionId)?.session?.model ?? null;
        const choices = filterModelChoices(models, String(focused?.value ?? ""), currentModel);
        log.debug("model autocomplete responded", {
          sessionId,
          query: String(focused?.value ?? "").slice(0, 40),
          choices: choices.length,
        });
        await interaction.respond(choices).catch(() => {});
        return;
      }
      if (commandName === "worktrees") {
        const channelId = String(interaction.channelId ?? "");
        if (
          guildChannels.isAskChannel(channelId) ||
          guildChannels.isPrChannel(channelId) ||
          guildChannels.isSubagentThread(channelId) ||
          await isReadOnlyGuildWorkThread(channelId, interaction.channel)
        ) {
          await interaction.respond([]).catch(() => {});
          return;
        }
        const route = router.resolveInteractionRoute({
          kind: "chat-input-command",
          handler: "slash-command",
          fallbackHandler: "autocomplete:worktrees",
          commandName: "worktrees",
          channelId,
          guildId: interaction.guildId,
          userId: interaction.user.id,
          disconnectedReply: "",
        });
        if (!route.ok) {
          await interaction.respond([]).catch(() => {});
          return;
        }
        const cwd = String(getClient(route.sessionId)?.session?.cwd ?? "").trim();
        if (!cwd) {
          await interaction.respond([]).catch(() => {});
          return;
        }
        const now = Date.now();
        const cached = worktreeAutocompleteCache.get(cwd);
        let worktrees: WorktreeItem[];
        if (cached && now - cached.fetchedAt < WORKTREE_AUTOCOMPLETE_CACHE_TTL_MS) {
          worktrees = cached.worktrees;
        } else {
          const payload = await worktreeOps.load(route.sessionId, cwd, {
            forceRefresh: false,
            includePrs: false,
            timeoutMs: MODEL_AUTOCOMPLETE_TIMEOUT_MS,
          });
          worktrees = payload.error ? [] : payload.worktrees;
          if (!payload.error) {
            rememberBounded(worktreeAutocompleteCache, cwd, { fetchedAt: Date.now(), worktrees });
          }
        }
        const choices = filterWorktreeChoices(worktrees, String(focused?.value ?? ""));
        log.debug("worktrees autocomplete responded", {
          sessionId: route.sessionId,
          query: String(focused?.value ?? "").slice(0, 40),
          choices: choices.length,
        });
        await interaction.respond(choices).catch(() => {});
        return;
      }
      if (commandName === "new-session") {
        const channelId = String(interaction.channelId ?? "");
        if (
          guildChannels.isAskChannel(channelId) ||
          guildChannels.isPrChannel(channelId) ||
          guildChannels.isSubagentThread(channelId) ||
          await isReadOnlyGuildWorkThread(channelId, interaction.channel)
        ) {
          await interaction.respond([]).catch(() => {});
          return;
        }
        const focusedName = String(focused?.name ?? "");
        if (focusedName === "cwd") {
          const boundId = resolveBoundGuildSession(interaction.guildId, channelId)
            ?? router.interactionThreadSession(channelId)
            ?? state.watchedSessionId
            ?? null;
          const preferredCwd = boundId ? (getClient(boundId)?.session?.cwd ?? null) : null;
          const entries = collectKnownProjectPaths({
            sessions: sessionSummaries(),
          });
          const choices = filterCwdChoices(entries, String(focused?.value ?? ""), preferredCwd);
          log.debug("new-session cwd autocomplete responded", {
            query: String(focused?.value ?? "").slice(0, 40),
            choices: choices.length,
          });
          await interaction.respond(choices).catch(() => {});
          return;
        }
        if (focusedName === "model") {
          const enteredCwd = String(interaction.options?.getString?.("cwd") || "").trim();
          let targetSessionId: string | null = null;
          if (enteredCwd) {
            if (enteredCwd.startsWith(NEW_SESSION_SID_VALUE_PREFIX)) {
              const candidateId = enteredCwd.slice(NEW_SESSION_SID_VALUE_PREFIX.length);
              const candidate = getClient(candidateId);
              if (candidate?.ws && candidate?.session?.subagentChild !== true && candidate?.session?.active !== false) {
                targetSessionId = candidateId;
              }
            } else {
              const knownLiveCwds = getActiveSessions().map((s: any) => s?.cwd).filter((c: unknown): c is string => typeof c === "string");
              const validated = validateNewSessionCwd(enteredCwd, { knownLiveCwds });
              if (validated.ok) {
                targetSessionId = findLiveSessionByCwd(validated.cwd, validated.realPath)?.sessionId ?? null;
              }
            }
            // Explicit cwd with no live session: never show models from an unrelated session.
            if (!targetSessionId) {
              await interaction.respond([]).catch(() => {});
              return;
            }
          } else {
            const route = router.resolveInteractionRoute({
              kind: "chat-input-command",
              handler: "slash-command",
              fallbackHandler: "autocomplete:new-session-model",
              commandName: "new-session",
              channelId,
              guildId: interaction.guildId,
              userId: interaction.user.id,
              disconnectedReply: "",
            });
            targetSessionId = route.ok
              ? route.sessionId
              : (sessionSummaries()[0]?.sessionId ?? null);
          }
          if (!targetSessionId) {
            await interaction.respond([]).catch(() => {});
            return;
          }
          const models = await getCachedAutocompleteModels(targetSessionId);
          const currentModel = getClient(targetSessionId)?.session?.model ?? null;
          const choices = filterModelChoices(models, String(focused?.value ?? ""), currentModel);
          log.debug("new-session model autocomplete responded", {
            sessionId: targetSessionId,
            query: String(focused?.value ?? "").slice(0, 40),
            choices: choices.length,
          });
          await interaction.respond(choices).catch(() => {});
          return;
        }
        await interaction.respond([]).catch(() => {});
        return;
      }
      if (commandName === "settings" || commandName === "mcp" || commandName === "coms") {
        const channelId = String(interaction.channelId ?? "");
        if (
          guildChannels.isAskChannel(channelId) ||
          guildChannels.isPrChannel(channelId) ||
          guildChannels.isSubagentThread(channelId) ||
          await isReadOnlyGuildWorkThread(channelId, interaction.channel)
        ) {
          await interaction.respond([]).catch(() => {});
          return;
        }
        const focusedName = String(focused?.name ?? "");
        const focusedValue = String(focused?.value ?? "");
        if (commandName === "settings") {
          const choices = focusedName === "category"
            ? filterSettingCategoryChoices(focusedValue)
            : filterSettingKeyChoices(focusedValue);
          await interaction.respond(choices).catch(() => {});
          return;
        }
        const route = router.resolveInteractionRoute({
          kind: "chat-input-command",
          handler: "slash-command",
          fallbackHandler: `autocomplete:${commandName}`,
          commandName,
          channelId,
          guildId: interaction.guildId,
          userId: interaction.user.id,
          disconnectedReply: "",
        });
        if (!route.ok) {
          await interaction.respond([]).catch(() => {});
          return;
        }
        const sessionId = route.sessionId;
        const now = Date.now();
        if (commandName === "mcp" && focusedName === "server") {
          const cached = mcpAutocompleteCache.get(sessionId);
          let servers: DiscordMcpServerRecord[];
          if (cached && now - cached.fetchedAt < MCP_AUTOCOMPLETE_CACHE_TTL_MS) {
            servers = cached.servers;
          } else {
            const res = await router.requestSessionEvent({
              sessionId,
              command: "mcp-list",
              eventType: "mcp-list",
              timeoutMs: MODEL_AUTOCOMPLETE_TIMEOUT_MS,
              requestIdPrefix: "discord-mcp-ac",
            });
            servers = res.ok && Array.isArray(res.value?.servers) ? res.value.servers : [];
            if (servers.length > 0) {
              rememberBounded(mcpAutocompleteCache, sessionId, { fetchedAt: Date.now(), servers });
            }
          }
          const selectedAction = String(interaction.options?.getString?.("action") || "").trim().toLowerCase();
          const choices = filterMcpServerChoices(servers, focusedValue, {
            includeAll: !selectedAction || selectedAction === "reconnect",
          });
          await interaction.respond(choices).catch(() => {});
          return;
        }
        if (commandName === "coms" && focusedName === "peer") {
          const cached = comsAutocompleteCache.get(sessionId);
          let peers: DiscordComsPeerRecord[];
          let stoppedPeers: DiscordComsPeerRecord[];
          if (cached && now - cached.fetchedAt < COMS_AUTOCOMPLETE_CACHE_TTL_MS) {
            peers = cached.peers;
            stoppedPeers = cached.stoppedPeers;
          } else {
            const res = await router.requestSessionEvent({
              sessionId,
              command: "coms-peers",
              payload: { scope: "project" },
              eventType: "coms-peers",
              timeoutMs: MODEL_AUTOCOMPLETE_TIMEOUT_MS,
              requestIdPrefix: "discord-coms-ac",
            });
            peers = res.ok && Array.isArray(res.value?.peers) ? res.value.peers : [];
            stoppedPeers = res.ok && Array.isArray(res.value?.stoppedPeers) ? res.value.stoppedPeers : [];
            if (peers.length > 0 || stoppedPeers.length > 0) {
              rememberBounded(comsAutocompleteCache, sessionId, { fetchedAt: Date.now(), peers, stoppedPeers });
            }
          }
          const choices = filterComsPeerChoices(peers, stoppedPeers, focusedValue);
          await interaction.respond(choices).catch(() => {});
          return;
        }
      }
      await interaction.respond([]).catch(() => {});
      return;
    }

    if (isComponent(interaction)) {
      const customId: string = interaction.customId || "";
      if (customId === "unwatch") {
        router.disconnectUser(state);
        await acknowledge(interaction, "Disconnected.");
        return;
      }
      const watch = customId.match(/^watch:(.+)$/);
      if (watch) {
        await switchWatch(state, interaction, watch[1]);
        return;
      }
      const picker = pickerContexts.get(String(interaction.message?.id ?? ""));

      const modelPick = customId.match(/^modelpick:(\d+)$/);
      if (modelPick && interaction.isStringSelectMenu?.()) {
        if (!picker) {
          await acknowledge(interaction, "This model list expired — run `/model` again.");
          return;
        }
        const choice = picker.ordered[Number(interaction.values?.[0])];
        if (!choice) {
          await acknowledge(interaction, "That choice is no longer in the list — run `/model` again.");
          return;
        }
        command(picker.sessionId, { command: "set-model", modelId: choice.id });
        await acknowledge(interaction, `Switching **${router.sessionName(picker.sessionId)}** to \`${choice.id}\`.`);
        log.info("model chosen from picker", { session: picker.sessionId, modelId: choice.id });
        return;
      }

      const modelPage = customId.match(/^modelpage:(\d+)$/);
      if (modelPage) {
        if (!picker) {
          await acknowledge(interaction, "This model list expired — run `/model` again.");
          return;
        }
        const page = slicePickerPage(picker.ordered, Number(modelPage[1]));
        await interaction.update({
          content: `**Model** — page ${page.page}/${page.pages} of ${page.total}`,
          components: modelPickerComponents(page),
        }).catch((error: any) => log.warn("model page failed", { error: String(error) }));
        return;
      }

      const killJob = customId.match(/^(async|cron)-kill:(\d+)$/);
      if (killJob) {
        const [, kind, rawIndex] = killJob;
        const list = jobLists.get(String(interaction.message?.id ?? ""));
        const targetId = list ? jobIdAt(list.stoppable, Number(rawIndex)) : null;
        if (!list || !targetId) {
          await acknowledge(interaction, "That list expired — run the command again.");
          return;
        }
        const ok = command(list.sessionId, { command: `${kind}-kill`, target: targetId });
        await acknowledge(interaction, ok ? `Stopped \`${truncateLine(targetId, 40)}\`.` : "Could not stop that job.");
        log.info("job killed from discord", { kind, session: list.sessionId, target: targetId, ok });
        return;
      }

      const mcpReconnectBtn = customId.match(/^mcp-reconnect:([^:]+):(.+)$/);
      if (mcpReconnectBtn) {
        const [, targetSessionId, targetServer] = mcpReconnectBtn;
        const targetClient = getClient(targetSessionId);
        if (!targetClient?.ws || targetClient.session?.subagentChild === true) {
          await acknowledge(interaction, "Session is not connected.");
          return;
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const isAllReconnect = targetServer.toLowerCase() === "all";
        const res = await router.requestSessionEvent({
          sessionId: targetSessionId,
          command: "mcp-reconnect",
          payload: {
            server: targetServer,
            totalTimeoutMs: isAllReconnect ? 85_000 : 28_000,
          },
          eventType: "mcp-op-result",
          timeoutMs: isAllReconnect ? 95_000 : 35_000,
          requestIdPrefix: "discord-mcp-reconnect",
        });
        const content = res.ok
          ? formatMcpOpResponse(res.value, router.sessionName(targetSessionId))
          : res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for MCP reconnect.";
        await interaction.editReply({ content, ...NO_MENTIONS }).catch(() => {});
        log.info("mcp reconnect button handled", {
          session: targetSessionId,
          server: targetServer,
          ok: res.ok && res.value?.ok === true,
        });
        return;
      }

      const page = customId.match(/^sessions:(\d+)$/);
      if (page) {
        const built = buildSessionPage(sessionSummaries(), Number(page[1]));
        await interaction.update({
          content: renderSessionsPage(built, state.watchedSessionId),
          components: sessionComponents(built, state),
        }).catch(() => {});
        return;
      }

      const interactionChannelId = interaction?.channelId ?? interaction?.channel?.id ?? null;
      const channelIdStr = String(interactionChannelId ?? "");
      const boundGuildSessionId = resolveBoundGuildSession(interaction?.guildId, channelIdStr);
      const isAskChannelInteraction = guildChannels.isAskChannel(channelIdStr);

      const parsedTask = parseTaskCustomId(customId);
      if (parsedTask?.kind === "complete-modal-open") {
        if (isAskChannelInteraction || guildChannels.isPrChannel(channelIdStr)) {
          await acknowledge(interaction, "Run task actions inside a session channel.");
          return;
        }
        const msgId = String(interaction.message?.id ?? "");
        const listCtx = (msgId ? taskListContexts.get(msgId) : undefined)
          ?? (boundGuildSessionId ? taskListContexts.get(`${interaction.user.id}:${boundGuildSessionId}`) : undefined);
        const threadSession = router.interactionThreadSession(interactionChannelId);
        const targetSessionId = listCtx?.sessionId
          ?? boundGuildSessionId
          ?? threadSession
          ?? state.watchedSessionId;
        if (!targetSessionId || !getClient(targetSessionId)?.ws) {
          await acknowledge(interaction, "That session is no longer connected.");
          return;
        }
        const cachedTask = listCtx?.tasks.find((t) => String(t.id ?? "") === parsedTask.taskId);
        if (cachedTask) {
          if (cachedTask.status === "completed") {
            await acknowledge(interaction, `Task **#${parsedTask.taskId}** is already completed.`);
            return;
          }
          if (cachedTask.assignee !== "user") {
            await acknowledge(
              interaction,
              `Task **#${parsedTask.taskId}** is assigned to \`[llm]\` — only \`[you]\` user-assigned tasks can be completed from Discord.`,
            );
            return;
          }
        }
        const modalToken = createTaskModalToken({
          userId: interaction.user.id,
          sessionId: targetSessionId,
          taskId: parsedTask.taskId,
        });
        const modal = buildTaskCompleteModal(
          { id: parsedTask.taskId, subject: cachedTask?.subject, token: modalToken },
          { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle },
        );
        await interaction.showModal(modal).catch((error: any) =>
          log.warn("task complete modal open failed", { taskId: parsedTask.taskId, error: String(error) }));
        return;
      }

      const parsedWt = parseWorktreeCustomId(customId);
      if (parsedWt) {
        const pending = pendingWorktreeRemovals.get(parsedWt.token);
        if (!pending || Date.now() - pending.createdAt > WORKTREE_CONFIRM_TTL_MS) {
          pendingWorktreeRemovals.delete(parsedWt.token);
          await acknowledge(interaction, "That worktree removal confirmation expired — run `/worktrees action:remove` again.");
          return;
        }
        if (pending.userId !== interaction.user.id) {
          await acknowledge(interaction, "Only the user who requested this removal can confirm or cancel it.");
          return;
        }
        pendingWorktreeRemovals.delete(parsedWt.token);
        if (parsedWt.kind === "remove-cancel") {
          log.info("discord_worktree_remove_cancelled", { sessionId: pending.sessionId, path: pending.relativePath });
          await acknowledge(interaction, `Cancelled removal of \`${pending.relativePath}\`.`);
          return;
        }
        let didDefer = false;
        if (typeof interaction.deferUpdate === "function") {
          await interaction.deferUpdate().then(() => { didDefer = true; }).catch(() => {});
        } else if (typeof interaction.deferReply === "function") {
          await interaction.deferReply({ ephemeral: true }).then(() => { didDefer = true; }).catch(() => {});
        }
        const res = await worktreeOps.remove(
          pending.sessionId,
          pending.cwd,
          [pending.targetPath],
          {
            force: parsedWt.force,
            expectedByPath: {
              [pending.targetPath]: { head: pending.head, branch: pending.branch },
            },
          },
        );
        worktreeAutocompleteCache.delete(pending.cwd);
        if (res.ok) {
          log.info("discord_worktree_removed", {
            sessionId: pending.sessionId,
            force: parsedWt.force,
          });
        } else {
          log.warn("discord_worktree_remove_failed", {
            sessionId: pending.sessionId,
            force: parsedWt.force,
            needsForce: res.needsForce === true,
            message: truncateLine(res.message, 200),
          });
        }
        const finishComponentReply = async (payload: { content: string; components: any[] }) => {
          const safePayload = { ...payload, content: clampDiscordContent(payload.content) };
          if ((didDefer || interaction.deferred || interaction.replied) && typeof interaction.editReply === "function") {
            await interaction.editReply({ ...safePayload, ...NO_MENTIONS }).catch((error: any) =>
              log.warn("worktree remove editReply failed", { error: String(error) }));
            return;
          }
          if (typeof interaction.update === "function") {
            await interaction.update({ ...safePayload, ...NO_MENTIONS }).catch((error: any) =>
              log.warn("worktree remove update failed", { error: String(error) }));
            return;
          }
          await acknowledge(interaction, safePayload.content);
        };
        const boundedMessage = truncateLine(res.message || "Worktree removal failed.", 1500);
        if (!res.ok && res.needsForce && !parsedWt.force) {
          const forceToken = createWorktreeConfirmToken({ ...pending, force: true });
          const forceRows = buildWorktreeRemoveConfirmControls(
            forceToken,
            { force: true },
            { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder },
          );
          await finishComponentReply({
            content: `⚠️ \`${truncateLine(pending.relativePath, 120)}\` requires \`--force\`:\n${boundedMessage}\n\nClick **Force Remove** to run \`git worktree remove --force\` (permanently discards uncommitted changes), or **Cancel**.`,
            components: forceRows,
          });
          return;
        }
        await finishComponentReply({
          content: res.ok ? `✅ ${boundedMessage}` : `❌ ${boundedMessage}`,
          components: [],
        });
        return;
      }

      const parsedPrompt = parsePromptCustomId(customId);
      if (parsedPrompt?.kind === "modal-open") {
        const promptId = parsedPrompt.promptId;
        const tracked = (isAskChannelInteraction || boundGuildSessionId)
          ? (mirroredPrompts.lookupByMessageId(interaction.message?.id)
            ?? mirroredPrompts.lookupByPromptId(promptId, boundGuildSessionId))
          : null;
        const guildOwned = (isAskChannelInteraction || boundGuildSessionId)
          ? promptById(guildRuntimeState.pendingPrompts, promptId, tracked?.sessionId ?? boundGuildSessionId)
          : null;
        const threadSession = router.interactionThreadSession(interactionChannelId);
        const owned = guildOwned
          ?? (threadSession ? promptById(state.pendingPrompts, promptId, threadSession) : null);
        if (!owned) {
          await acknowledge(interaction, "That prompt is no longer waiting.");
          return;
        }
        if (owned.options.length > 0 && owned.freeText !== true) {
          await acknowledge(interaction, "This prompt requires choosing one of the listed options.");
          return;
        }
        if (guildOwned) {
          rememberBounded(modalPromptSessions, `${interaction.user.id}:${promptId}`, guildOwned.sessionId);
        }
        const modal = buildPromptModal(owned, {
          ActionRowBuilder,
          ModalBuilder,
          TextInputBuilder,
          TextInputStyle,
        });
        await interaction.showModal(modal).catch((error: any) => log.warn("modal open failed", { error: String(error) }));
        return;
      }

      if (parsedPrompt?.kind === "answer") {
        const { promptId, choice } = parsedPrompt;
        const tracked = (isAskChannelInteraction || boundGuildSessionId)
          ? (mirroredPrompts.lookupByMessageId(interaction.message?.id)
            ?? mirroredPrompts.lookupByPromptId(promptId, boundGuildSessionId))
          : null;
        const guildPrompt = (isAskChannelInteraction || boundGuildSessionId)
          ? promptById(guildRuntimeState.pendingPrompts, promptId, tracked?.sessionId ?? boundGuildSessionId)
          : null;
        const threadSession = router.interactionThreadSession(interactionChannelId);
        const prompt = guildPrompt
          ?? (threadSession ? promptById(state.pendingPrompts, promptId, threadSession) : null);
        if (!prompt) {
          await acknowledge(interaction, "That prompt is no longer waiting.");
          return;
        }
        const raw = interaction.isStringSelectMenu?.() ? String(Number(interaction.values?.[0]) + 1) : choice;
        if (guildPrompt) {
          let ackPromise: Promise<void> | null = null;
          const answered = bridge.answer(
            guildRuntimeState,
            String(raw),
            (content) => { ackPromise = acknowledge(interaction, content); },
            guildPrompt.sessionId,
          );
          if (answered) {
            const outcome = /^\/(cancel|dismiss)$/i.test(String(raw).trim()) ? "cancelled" : "answered";
            releaseGuildPromptOnlyTarget(guildPrompt.sessionId);
            await mirroredPrompts.settle(
              `${guildPrompt.sessionId}:${guildPrompt.id}`,
              outcome,
              isAskChannelInteraction
                ? { waitBeforeDelete: ackPromise }
                : {
                    skipChannelId: channelIdStr,
                    skipMessageId: String(interaction.message?.id ?? ""),
                  },
            );
          }
          if (ackPromise) await ackPromise;
        } else {
          resolvePrompt(prompt, String(raw), state, interaction);
        }
        return;
      }
      return;
    }

    if (
      guildChannels.isSubagentThread(String(interaction.channelId ?? "")) &&
      (interaction.isChatInputCommand?.() || interaction.isMessageContextMenuCommand?.())
    ) {
      await acknowledge(interaction, "This subagent thread is read-only.");
      return;
    }

    if (
      (interaction.isChatInputCommand?.() || interaction.isMessageContextMenuCommand?.()) &&
      await isReadOnlyGuildWorkThread(String(interaction.channelId ?? ""), interaction.channel)
    ) {
      await acknowledge(interaction, "This tool-activity thread is read-only. Run commands in the session channel.");
      return;
    }

    if (interaction.isMessageContextMenuCommand?.()) {
      const channelId = String(interaction.channelId ?? "");
      if (guildChannels.isAskChannel(channelId)) {
        await acknowledge(interaction, "Use the prompt controls in `#ask-user`, or run this inside a session channel.");
        return;
      }
      if (guildChannels.isPrChannel(channelId)) {
        await acknowledge(interaction, "`#pr-ready` is a read-only PR alert channel. Run this inside a session channel.");
        return;
      }
      const route = router.resolveInteractionRoute({
        kind: "message-context-menu",
        handler: "message-context-menu",
        fallbackHandler: "context-menu",
        channelId,
        guildId: interaction.guildId,
        userId: interaction.user.id,
        disconnectedReply: "The watched session is disconnected.",
      });
      if (!route.ok) {
        await interaction.reply({ content: route.reply, ephemeral: true }).catch(() => {});
        return;
      }
      const targetSession = route.sessionId;
      const message = interaction.targetMessage;
      const attachmentNames = [...(message.attachments?.values?.() ?? [])].map((a: any) => a.name).filter(Boolean);
      const quoted = (message.content || "").trim();
      if (!quoted && !attachmentNames.length) {
        await interaction.reply({ content: "That message has no text or attachments.", ephemeral: true }).catch(() => {});
        return;
      }
      const header = `Asked from Discord on ${interaction.user.username}'s message`;
      const prompt = [
        `${header}:`,
        "```",
        quoted.slice(0, 1500),
        "```",
        attachmentNames.length ? `Attachments: ${attachmentNames.join(", ")}` : null,
        "",
        "Look at this and tell me what to do.",
      ].filter(Boolean).join("\n");
      if (route.inbound.source === "guild-channel") {
        bridge.expectEcho(guildRuntimeState, targetSession, prompt);
        sendPromptToSession(targetSession, { text: prompt });
        await interaction.reply({ content: `Sent to **${router.sessionName(targetSession)}**.`, ephemeral: true }).catch(() => {});
        log.info("context menu prompt forwarded (guild channel)", { userId: interaction.user.id, session: targetSession, chars: prompt.length });
        return;
      }
      if (!await router.establishReplyTarget(route.state, targetSession, interaction.user.id)) {
        router.logInboundDrop({
          reason: "interaction-reply-destination-unavailable",
          channelId,
          guildId: interaction.guildId,
          userId: interaction.user.id,
          watchedSessionId: targetSession,
          watchLive: true,
          ownsTarget: false,
        });
        await acknowledge(interaction, "Could not resolve a server reply channel for this session.");
        return;
      }
      bridge.expectEcho(route.state, targetSession, prompt);
      sendPromptToSession(targetSession, { text: prompt });
      await interaction.reply({ content: `Sent to **${router.sessionName(targetSession)}**.`, ephemeral: true }).catch(() => {});
      log.info("context menu prompt forwarded", { userId: interaction.user.id, session: targetSession, chars: prompt.length });
      return;
    }

    if (interaction.isModalSubmit?.()) {
      const modalCustomId = String(interaction.customId || "");
      const parsedTaskSubmit = parseTaskCustomId(modalCustomId);
      if (parsedTaskSubmit?.kind === "complete-modal-submit") {
        const interactionChannelId = interaction?.channelId ?? interaction?.channel?.id ?? null;
        const channelIdStr = String(interactionChannelId ?? "");
        if (guildChannels.isAskChannel(channelIdStr) || guildChannels.isPrChannel(channelIdStr)) {
          await acknowledge(interaction, "Run task actions inside a session channel.");
          return;
        }
        const boundGuildSessionId = resolveBoundGuildSession(interaction?.guildId, channelIdStr);
        const threadSession = router.interactionThreadSession(interactionChannelId);
        let targetSessionId: string | null = null;
        if (parsedTaskSubmit.token) {
          const pendingModal = taskModalSessions.get(parsedTaskSubmit.token);
          taskModalSessions.delete(parsedTaskSubmit.token);
          if (
            !pendingModal ||
            pendingModal.userId !== interaction.user.id ||
            pendingModal.taskId !== parsedTaskSubmit.taskId ||
            (boundGuildSessionId && boundGuildSessionId !== pendingModal.sessionId)
          ) {
            await acknowledge(interaction, "That task completion modal expired or does not match this session — run `/tasks` again.");
            return;
          }
          targetSessionId = pendingModal.sessionId;
        } else {
          targetSessionId = boundGuildSessionId ?? threadSession ?? state.watchedSessionId;
        }
        if (!targetSessionId || !getClient(targetSessionId)?.ws) {
          await acknowledge(interaction, "That session is no longer connected.");
          return;
        }
        let rawNote = "";
        try {
          rawNote = String(interaction.fields?.getTextInputValue?.("completion_note") ?? "");
        } catch {
          rawNote = "";
        }
        let didDefer = false;
        if (typeof interaction.deferReply === "function") {
          await interaction.deferReply({ ephemeral: true }).then(() => { didDefer = true; }).catch(() => {});
        }
        const res = await completeUserTaskFromDiscord(targetSessionId, parsedTaskSubmit.taskId, rawNote);
        if (typeof interaction.editReply === "function" && (didDefer || interaction.deferred || interaction.replied)) {
          await interaction.editReply({ content: res.message, ...NO_MENTIONS }).catch(() => {});
        } else {
          await acknowledge(interaction, res.message);
        }
        return;
      }

      const parsedSubmit = parsePromptCustomId(modalCustomId);
      if (parsedSubmit?.kind !== "modal-submit") return;
      const promptId = parsedSubmit.promptId;
      const interactionChannelId = interaction?.channelId ?? interaction?.channel?.id ?? null;
      const channelIdStr = String(interactionChannelId ?? "");
      const boundGuildSessionId = resolveBoundGuildSession(interaction?.guildId, channelIdStr);
      const isAskChannelInteraction = guildChannels.isAskChannel(channelIdStr);
      const modalKey = `${interaction.user.id}:${promptId}`;
      const preferredSid = modalPromptSessions.get(modalKey)
        ?? mirroredPrompts.lookupByPromptId(promptId, boundGuildSessionId)?.sessionId
        ?? boundGuildSessionId;
      const guildOwned = (isAskChannelInteraction || boundGuildSessionId)
        ? promptById(guildRuntimeState.pendingPrompts, promptId, preferredSid)
        : null;
      const threadSession = router.interactionThreadSession(interactionChannelId);
      const owned = guildOwned
        ?? (threadSession ? promptById(state.pendingPrompts, promptId, threadSession) : null);
      if (!owned) {
        modalPromptSessions.delete(modalKey);
        await acknowledge(interaction, "That prompt is no longer waiting.");
        return;
      }
      if (owned.options.length > 0 && owned.freeText !== true) {
        modalPromptSessions.delete(modalKey);
        await acknowledge(interaction, "This prompt requires choosing one of the listed options.");
        return;
      }
      const value = interaction.fields.getTextInputValue("value");
      const targetState = guildOwned ? guildRuntimeState : state;
      let ackPromise: Promise<void> | null = null;
      const answered = bridge.answerLiteral(
        targetState,
        value,
        (content) => { ackPromise = acknowledge(interaction, content); },
        owned.sessionId,
      );
      if (guildOwned && answered) {
        modalPromptSessions.delete(modalKey);
        releaseGuildPromptOnlyTarget(guildOwned.sessionId);
        await mirroredPrompts.settle(
          `${guildOwned.sessionId}:${guildOwned.id}`,
          "answered",
          { waitBeforeDelete: ackPromise },
        );
      } else if (!guildOwned && answered) {
        router.releasePromptOnlyTarget(state, owned.sessionId);
      }
      if (ackPromise) await ackPromise;
      return;
    }

    if (!interaction.isChatInputCommand?.()) return;
    const name = interaction.commandName;

    if (name === "sessions") {
      const sessions = sessionSummaries();
      const built = buildSessionPage(sessions, 1);
      await interaction.reply({
        content: sessions.length ? renderSessionsPage(built, state.watchedSessionId) : "No active sessions.",
        components: sessions.length ? sessionComponents(built, state) : [],
        ephemeral: true,
      }).catch((error: any) => log.warn("sessions reply failed", { error: String(error) }));
      return;
    }

    if (name === "disconnect") {
      const wasWatching = state.watchedSessionId;
      router.disconnectUser(state);
      await interaction.reply({
        content: wasWatching ? `Disconnected from **${router.sessionName(wasWatching)}**.` : "Was not watching anything.",
        ephemeral: true,
      }).catch(() => {});
      return;
    }

    if (name === "watch") {
      const wanted = String(interaction.options?.getString?.(WATCH_OPTION_NAME, true) || "");
      const sessions = sessionSummaries();
      const exact = sessions.find((session) => session.sessionId === wanted);
      const choice = exact || (() => {
        const [first] = filterSessionChoices(sessions, wanted, 1);
        return first ? sessions.find((session) => session.sessionId === first.value) : undefined;
      })();
      if (!choice) {
        await acknowledge(interaction, `No session matches \`${wanted}\`.`);
        return;
      }
      await switchWatch(state, interaction, choice.sessionId);
      return;
    }

    if (name === "cleanup") {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const cleaned = await guildChannels.cleanupArchived();
      const summary = cleaned.deleted === 0 && cleaned.failed === 0
        ? "No archived Pi session channels to delete."
        : `Deleted **${cleaned.deleted}** archived session channel(s)${cleaned.failed ? ` (${cleaned.failed} failed)` : ""}.`;
      await interaction.editReply({ content: summary }).catch(() => {});
      return;
    }

    if (name === "afk") {
      const rawAction = String(interaction.options?.getString?.("action") || "status").trim().toLowerCase();
      if (!(AFK_ACTION_VALUES as readonly string[]).includes(rawAction)) {
        await acknowledge(interaction, `Invalid AFK action \`${rawAction}\`. Choose \`on\`, \`off\`, or \`status\`.`);
        return;
      }
      const channelId = String(interaction.channelId ?? "");
      const candidateSessionId = (guildChannels.isAskChannel(channelId) || guildChannels.isPrChannel(channelId))
        ? null
        : (resolveBoundGuildSession(interaction.guildId, channelId)
          ?? router.interactionThreadSession(channelId)
          ?? (state.watchedSessionId && getClient(state.watchedSessionId)?.ws ? state.watchedSessionId : null));
      const boundClient = candidateSessionId ? getClient(candidateSessionId) : null;
      const boundLive = Boolean(boundClient?.ws) && boundClient?.session?.subagentChild !== true;
      const boundSessionId = boundLive ? candidateSessionId : null;
      const boundSession = boundLive ? boundClient?.session ?? null : null;

      if (rawAction === "status") {
        const content = formatAfkStatusResponse({
          globalPresence: readGlobalAfkPresence(),
          session: boundSession,
          sessionName: boundSessionId ? router.sessionName(boundSessionId) : null,
        });
        await acknowledge(interaction, content);
        return;
      }

      if (rawAction === "on") {
        const now = Date.now();
        let writtenAt: number | null = null;
        const written = updateGlobalAfkPresenceLocked((current) => {
          const activatedAt = Math.max(now, (current?.activatedAt ?? 0) + 1);
          writtenAt = activatedAt;
          return {
            version: GLOBAL_AFK_SCHEMA_VERSION,
            away: true,
            reason: "manual",
            activatedAt,
            sourceSessionKey: boundSessionId ?? "discord",
            sourcePid: process.pid,
            ...(current?.lastHumanActivityAt !== undefined
              ? { lastHumanActivityAt: current.lastHumanActivityAt }
              : {}),
          };
        });
        if (!written || writtenAt === null) {
          log.warn("discord_afk_toggle_failed", {
            action: "on",
            userId: interaction.user.id,
            sessionId: boundSessionId,
          });
          await acknowledge(interaction, "Could not enable global AFK mode (presence file is unwritable).");
          return;
        }
        const notifiedSession = boundSessionId
          ? command(boundSessionId, { command: "set-afk", action: "on", eventAt: writtenAt })
          : false;
        log.info("discord_afk_toggled", {
          action: "on",
          userId: interaction.user.id,
          sessionId: boundSessionId,
          written,
          eventAt: writtenAt,
          notifiedSession,
        });
        await acknowledge(interaction, "🌙 **AFK mode ON** (global presence active across Pi sessions).");
        return;
      }

      // rawAction === "off"
      const now = Date.now();
      let writtenAt: number | null = null;
      const written = updateGlobalAfkPresenceLocked((current) => {
        const activityAt = Math.max(
          now,
          (current?.lastHumanActivityAt ?? 0) + 1,
          (current?.activatedAt ?? 0) + 1,
        );
        writtenAt = activityAt;
        return {
          version: GLOBAL_AFK_SCHEMA_VERSION,
          away: false,
          lastHumanActivityAt: activityAt,
        };
      });
      if (!written || writtenAt === null) {
        log.warn("discord_afk_toggle_failed", {
          action: "off",
          userId: interaction.user.id,
          sessionId: boundSessionId,
        });
        await acknowledge(interaction, "Could not disable global AFK mode (presence file is unwritable).");
        return;
      }
      const notifiedSession = boundSessionId
        ? command(boundSessionId, { command: "set-afk", action: "off", eventAt: writtenAt })
        : false;
      log.info("discord_afk_toggled", {
        action: "off",
        userId: interaction.user.id,
        sessionId: boundSessionId,
        written,
        eventAt: writtenAt,
        notifiedSession,
      });
      await acknowledge(interaction, "☀️ **AFK mode OFF** (returned — global AFK cleared).");
      return;
    }

    if (guildChannels.isAskChannel(String(interaction.channelId ?? ""))) {
      await acknowledge(interaction, "Run session commands inside that session's channel, or use the prompt buttons in `#ask-user`.");
      return;
    }

    if (guildChannels.isPrChannel(String(interaction.channelId ?? ""))) {
      await acknowledge(interaction, "`#pr-ready` is a read-only PR alert channel. Run session commands inside a session channel.");
      return;
    }

    if (name === "usage") {
      const rawPeriod = String(interaction.options?.getString?.("period") || "today").trim().toLowerCase();
      if (!(USAGE_PERIOD_VALUES as readonly string[]).includes(rawPeriod)) {
        await acknowledge(interaction, `Invalid usage period \`${rawPeriod}\`. Choose one of: ${USAGE_PERIOD_VALUES.join(", ")}.`);
        return;
      }
      const rawScope = String(interaction.options?.getString?.("scope") || "session").trim().toLowerCase();
      if (!(USAGE_SCOPE_VALUES as readonly string[]).includes(rawScope)) {
        await acknowledge(interaction, `Invalid usage scope \`${rawScope}\`. Choose one of: ${USAGE_SCOPE_VALUES.join(", ")}.`);
        return;
      }
      const period = rawPeriod as UsagePeriodChoice;
      const scope = rawScope as UsageScopeChoice;

      let targetSessionId: string | null = null;
      let targetSession: any = null;
      if (scope !== "all") {
        const usageRoute = router.resolveInteractionRoute({
          kind: "chat-input-command",
          handler: "slash-command",
          fallbackHandler: "slash-command:usage",
          commandName: "usage",
          channelId: interaction.channelId,
          guildId: interaction.guildId,
          userId: interaction.user.id,
          disconnectedReply: "The selected session is disconnected.",
        });
        if (!usageRoute.ok) {
          await acknowledge(interaction, usageRoute.reply);
          return;
        }
        targetSessionId = usageRoute.sessionId;
        targetSession = getClient(targetSessionId)?.session ?? null;
      }

      let didDeferUsage = false;
      if (typeof interaction.deferReply === "function") {
        await interaction.deferReply({ ephemeral: true }).then(() => { didDeferUsage = true; }).catch(() => {});
        // Yield once so Discord's deferred ACK flushes before synchronous SQLite aggregation runs.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      const usageRes = getUsage
        ? getUsage({ period })
        : ({ ok: true, data: null } as const);
      if (!usageRes.ok) {
        const errContent = clampDiscordContent(`❌ Could not load usage data: ${usageRes.error}`);
        if (didDeferUsage && typeof interaction.editReply === "function") {
          await interaction.editReply({ content: errContent, ...NO_MENTIONS }).catch((error: any) =>
            log.warn("usage error reply failed", { error: String(error) }));
        } else {
          await acknowledge(interaction, errContent);
        }
        return;
      }
      const embed = buildUsageEmbed({
        usage: usageRes.data,
        period,
        scope,
        sessionId: targetSessionId,
        sessionCwd: targetSession?.cwd ?? null,
        sessionName: targetSessionId ? router.sessionName(targetSessionId) : null,
        liveSessionCostUsd: typeof targetSession?.sessionCostUsd === "number" ? targetSession.sessionCostUsd : null,
        liveSessionUsageTotals: targetSession?.sessionUsageTotals ?? null,
        updatedAt: Date.now(),
      });
      if (didDeferUsage && typeof interaction.editReply === "function") {
        await interaction.editReply({
          embeds: [embed],
          ...NO_MENTIONS,
        }).catch((error: any) => log.warn("usage reply failed", { error: String(error) }));
      } else {
        await interaction.reply({
          embeds: [embed],
          ephemeral: true,
          ...NO_MENTIONS,
        }).catch((error: any) => log.warn("usage reply failed", { error: String(error) }));
      }
      log.info("discord_usage_shown", { period, scope, sessionId: targetSessionId });
      return;
    }

    if (name === "new-session") {
      const rawCwd = String(interaction.options?.getString?.("cwd") || "").trim();
      const rawModel = String(interaction.options?.getString?.("model") || "").trim();
      const rawPrompt = String(interaction.options?.getString?.("prompt") || "").trim();
      const knownLiveCwds = getActiveSessions()
        .map((s: any) => s?.cwd)
        .filter((c: unknown): c is string => typeof c === "string");

      let targetSessionId: string | null = null;
      let targetCwd: string | null = null;
      let useGuildEchoState = true;

      if (rawCwd) {
        if (rawCwd.startsWith(NEW_SESSION_SID_VALUE_PREFIX)) {
          const candidateId = rawCwd.slice(NEW_SESSION_SID_VALUE_PREFIX.length);
          const candidate = getClient(candidateId);
          if (!candidate?.ws || candidate?.session?.subagentChild === true || candidate?.session?.active === false) {
            await acknowledge(interaction, "The selected session is no longer connected.");
            return;
          }
          const validated = validateNewSessionCwd(String(candidate.session?.cwd ?? ""), { knownLiveCwds });
          if (!validated.ok) {
            await acknowledge(interaction, `❌ ${validated.error}`);
            return;
          }
          targetSessionId = candidateId;
          targetCwd = validated.cwd;
        } else {
          const validated = validateNewSessionCwd(rawCwd, { knownLiveCwds });
          if (!validated.ok) {
            await acknowledge(interaction, `❌ ${validated.error}`);
            return;
          }
          const matched = findLiveSessionByCwd(validated.cwd, validated.realPath);
          if (!matched) {
            await acknowledge(
              interaction,
              `No active Pi session is running in \`${validated.cwd}\`. Start Pi in that directory first, or pick an active project from autocomplete.`,
            );
            return;
          }
          targetSessionId = matched.sessionId;
          targetCwd = validated.cwd;
        }
      } else {
        const fallbackRoute = router.resolveInteractionRoute({
          kind: "chat-input-command",
          handler: "slash-command",
          fallbackHandler: "slash-command:new-session",
          commandName: "new-session",
          channelId: interaction.channelId,
          guildId: interaction.guildId,
          userId: interaction.user.id,
          disconnectedReply: "The selected session is disconnected. Provide `cwd` or run inside an active session channel.",
        });
        if (!fallbackRoute.ok) {
          await acknowledge(interaction, fallbackRoute.reply);
          return;
        }
        targetSessionId = fallbackRoute.sessionId;
        targetCwd = getClient(targetSessionId)?.session?.cwd ?? null;
        useGuildEchoState = fallbackRoute.inbound.source === "guild-channel";
      }

      const echoState = useGuildEchoState ? guildRuntimeState : state;
      if (rawPrompt) {
        bridge.expectEcho(echoState, targetSessionId, rawPrompt);
      }
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const res = await router.requestSessionEvent({
        sessionId: targetSessionId,
        command: "new-session",
        eventType: "new-session-result",
        timeoutMs: NEW_SESSION_RPC_TIMEOUT_MS,
        requestIdPrefix: "discord-new-session",
        payload: {
          ...(rawModel ? { modelId: rawModel } : {}),
          ...(rawPrompt ? { prompt: rawPrompt } : {}),
        },
      });
      if (!res.ok) {
        if (rawPrompt) bridge.clearExpectedEcho(echoState, targetSessionId, rawPrompt);
        await interaction.editReply({
          content: res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for the session to start a new session.",
          ...NO_MENTIONS,
        }).catch(() => {});
        return;
      }
      const resolvedSessionId =
        typeof res.value?.sessionId === "string" && res.value.sessionId.trim()
          ? res.value.sessionId.trim()
          : targetSessionId;
      if (rawPrompt) {
        if (res.value?.ok !== true || res.value?.promptSent !== true) {
          bridge.clearExpectedEcho(echoState, targetSessionId, rawPrompt);
        } else if (resolvedSessionId !== targetSessionId) {
          bridge.clearExpectedEcho(echoState, targetSessionId, rawPrompt);
          bridge.expectEcho(echoState, resolvedSessionId, rawPrompt);
        }
      }
      let linkedChannelId = guildChannels.channelIdForSession(resolvedSessionId);
      if (!linkedChannelId && res.value?.ok === true) {
        const resolvedSession = getClient(resolvedSessionId)?.session;
        if (resolvedSession && resolvedSession.subagentChild !== true && resolvedSession.isSubagent !== true) {
          const ensured = await guildChannels
            .ensureSessionChannel(toGuildSessionDescriptor(resolvedSessionId, resolvedSession))
            .catch(() => null);
          linkedChannelId = ensured?.channelId ?? null;
        }
      }
      const content = formatNewSessionResponse(res.value, {
        sessionName: router.sessionName(resolvedSessionId),
        cwd: res.value?.cwd ?? targetCwd,
        channelId: linkedChannelId,
        requestedModel: rawModel || null,
      });
      await interaction.editReply({ content, ...NO_MENTIONS }).catch((error: any) =>
        log.warn("new-session reply failed", { error: String(error) }));
      log.info("discord new-session completed", {
        userId: interaction.user.id,
        sessionId: resolvedSessionId,
        ok: res.value?.ok === true,
        linkedChannelId,
      });
      return;
    }

    const route = router.resolveInteractionRoute({
      kind: "chat-input-command",
      handler: "slash-command",
      fallbackHandler: `slash-command:${name}`,
      commandName: name,
      channelId: interaction.channelId,
      guildId: interaction.guildId,
      userId: interaction.user.id,
      disconnectedReply: "The selected session is disconnected.",
    });
    if (!route.ok) {
      await acknowledge(interaction, route.reply);
      return;
    }
    const watched = route.sessionId;
    const client = getClient(watched);
    const session = client.session;

    if (name === "status") {
      await interaction.reply(await statusCard(session, watched)).catch((error: any) =>
        log.warn("status card failed", { error: String(error) }));
      return;
    }

    if (name === "stop" || name === "compact") {
      const sent = command(watched, { command: name === "stop" ? "abort" : "compact" });
      await acknowledge(interaction, sent
        ? (name === "stop" ? "⏹️ Stop sent." : "🗜️ Compacting.")
        : "Session is not connected.");
      return;
    }

    if (name === "steer" || name === "followup") {
      const rawMessage = String(interaction.options?.getString?.("message", true) || "").trim();
      if (!rawMessage) {
        await acknowledge(interaction, "Message cannot be empty.");
        return;
      }
      const delivery: "steer" | "followUp" = name === "steer" ? "steer" : "followUp";
      const isBusy = Boolean(session?.working || session?.streaming);
      if (route.inbound.source !== "guild-channel") {
        if (!await router.establishReplyTarget(route.state, watched, interaction.user.id)) {
          router.logInboundDrop({
            reason: "interaction-reply-destination-unavailable",
            channelId: interaction.channelId,
            guildId: interaction.guildId,
            userId: interaction.user.id,
            watchedSessionId: watched,
            watchLive: true,
            ownsTarget: false,
          });
          await acknowledge(interaction, "Could not resolve a server reply channel for this session.");
          return;
        }
      }
      const sent = sendPromptToSession(watched, { text: rawMessage, delivery });
      if (!sent) {
        await acknowledge(interaction, "Session is not connected.");
        return;
      }
      // Register echo suppression only after sendPromptToSession succeeds so failed sends never hide later prompts.
      bridge.expectEcho(
        route.inbound.source === "guild-channel" ? guildRuntimeState : route.state,
        watched,
        rawMessage,
      );
      const replyText = formatTurnControlReply(name, router.sessionName(watched), rawMessage, isBusy);
      await interaction.reply({ content: replyText, ephemeral: false, ...NO_MENTIONS }).catch((error: any) =>
        log.warn(`${name} reply failed`, { error: String(error) }));
      log.info("discord turn control forwarded", {
        command: name,
        delivery,
        userId: interaction.user.id,
        sessionId: watched,
        busy: isBusy,
        chars: rawMessage.length,
      });
      return;
    }

    if (name === "undo" || name === "redo") {
      if (session?.working === true || session?.streaming === true) {
        await acknowledge(
          interaction,
          `Cannot run \`/${name}\` while **${router.sessionName(watched)}** is busy. Wait for the current turn to finish or run \`/stop\` first.`,
        );
        return;
      }
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const res = await router.requestSessionEvent({
        sessionId: watched,
        command: name,
        eventType: "snapshot-op-result",
        timeoutMs: SNAPSHOT_RPC_TIMEOUT_MS,
        requestIdPrefix: `discord-${name}`,
      });
      if (!res.ok) {
        await interaction.editReply({
          content: res.reason === "disconnected"
            ? "Session is not connected."
            : `Timed out waiting for \`/${name}\` confirmation — check \`/status\` or your working tree before retrying.`,
          ...NO_MENTIONS,
        }).catch(() => {});
        return;
      }
      const content = formatSnapshotResultResponse(name, res.value, router.sessionName(watched));
      await interaction.editReply({ content, ...NO_MENTIONS }).catch((error: any) =>
        log.warn(`${name} reply failed`, { error: String(error) }));
      log.info("discord snapshot command completed", {
        command: name,
        userId: interaction.user.id,
        sessionId: watched,
        ok: res.value?.ok === true,
      });
      return;
    }

    const value = String(interaction.options?.getString?.("value") || "");
    if (name === "model") {
      if (!value) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const models = await router.requestModels(watched);
        if (!models.length) {
          await interaction.editReply({ content: `Model: **${session.model || "—"}** (no model list available)` }).catch(() => {});
          return;
        }
        const entries = entriesFromModels(models, session.model);
        const currentGroup = entries.find((entry) => entry.current)?.group
          ?? entries.find((entry) => entry.label === session.model)?.group
          ?? null;
        const ordered = orderPickerEntries(entries, currentGroup);
        const page = slicePickerPage(ordered, 1);
        const reply: any = await interaction.editReply({
          content: `**Model** — current: ${session.model || "—"}\nPage ${page.page}/${page.pages} of ${page.total}`,
          components: modelPickerComponents(page),
        }).catch((error: any) => {
          log.warn("model picker failed", { error: String(error) });
          return null;
        });
        if (reply?.id) {
          rememberBounded(pickerContexts, reply.id, { sessionId: watched, preferGroup: currentGroup, ordered });
          log.debug("picker context stored", { messageId: reply.id, session: watched, entries: ordered.length });
        }
        return;
      }
      command(watched, { command: "set-model", modelId: value });
      await acknowledge(interaction, `Switching model to \`${value}\`.`);
      return;
    }

    if (name === "thinking") {
      if (!value) {
        await interaction.reply({ content: `Thinking: **${session.thinkingLevel || "medium"}**`, ephemeral: true }).catch(() => {});
        return;
      }
      if (!(THINKING_LEVEL_VALUES as readonly string[]).includes(value)) {
        await acknowledge(interaction, `Invalid thinking level \`${value}\`. Choose one of: ${THINKING_LEVEL_VALUES.join(", ")}.`);
        return;
      }
      command(watched, { command: "set-thinking", level: value });
      await acknowledge(interaction, `Thinking → \`${value}\`.`);
      return;
    }

    if (name === "tasks") {
      const rawAction = String(
        interaction.options?.getString?.("action") ||
          interaction.options?.getSubcommand?.(false) ||
          "list",
      ).trim().toLowerCase();
      if (!(TASK_ACTION_VALUES as readonly string[]).includes(rawAction)) {
        await acknowledge(interaction, `Invalid tasks action \`${rawAction}\`. Choose one of: ${TASK_ACTION_VALUES.join(", ")}.`);
        return;
      }

      if (rawAction === "complete") {
        const taskId = normalizeTaskId(String(interaction.options?.getString?.("id") || ""));
        if (!taskId) {
          await acknowledge(interaction, "Provide a task ID to complete (e.g. `/tasks action:complete id:3`).");
          return;
        }
        const rawNote = String(interaction.options?.getString?.("note") || "");
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const res = await completeUserTaskFromDiscord(watched, taskId, rawNote);
        await interaction.editReply({ content: res.message, ...NO_MENTIONS }).catch((error: any) =>
          log.warn("tasks complete reply failed", { error: String(error) }));
        return;
      }

      if (rawAction === "create") {
        const subject = String(interaction.options?.getString?.("subject") || "").trim().slice(0, TASK_SUBJECT_MAX_CHARS);
        if (!subject) {
          await acknowledge(interaction, "Provide a task subject (e.g. `/tasks action:create subject:Verify deploy`).");
          return;
        }
        const description = String(interaction.options?.getString?.("description") || "").trim().slice(0, TASK_DESCRIPTION_MAX_CHARS);
        const rawAssignee = String(interaction.options?.getString?.("assignee") || "llm").trim().toLowerCase();
        if (!(TASK_ASSIGNEE_VALUES as readonly string[]).includes(rawAssignee)) {
          await acknowledge(interaction, `Invalid assignee \`${rawAssignee}\`. Choose \`llm\` or \`user\`.`);
          return;
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "task-op",
          eventType: "task-op-result",
          payload: { op: "create", subject, description, assignee: rawAssignee },
          match: (ev) => (ev?.op === "create" ? ev : undefined),
        });
        if (!res.ok) {
          await interaction.editReply({
            content: res.reason === "disconnected"
              ? "Session is not connected."
              : "Timed out waiting for task creation.",
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        if (res.value?.ok !== true) {
          await interaction.editReply({
            content: clampDiscordContent(`❌ ${String(res.value?.error || "Could not create task.")}`),
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        const prevOpen = sessionOpenTasks.get(watched);
        if (typeof prevOpen === "number") {
          sessionOpenTasks.set(watched, prevOpen + 1);
          scheduleHeaderRefresh(watched);
        }
        const createdIdPart = res.value?.taskId ? ` **#${res.value.taskId}**` : "";
        const tag = rawAssignee === "user" ? "`[you]`" : "`[llm]`";
        await interaction.editReply({
          content: `✅ Created ${tag} task${createdIdPart}: **${truncateLine(subject, 120)}**.`,
          ...NO_MENTIONS,
        }).catch((error: any) => log.warn("tasks create reply failed", { error: String(error) }));
        log.info("discord_task_created", { session: watched, assignee: rawAssignee, taskId: res.value?.taskId ?? null });
        return;
      }

      if (rawAction === "delete") {
        const taskId = normalizeTaskId(String(interaction.options?.getString?.("id") || ""));
        if (!taskId) {
          await acknowledge(interaction, "Provide a pending task ID to delete (e.g. `/tasks action:delete id:3`).");
          return;
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const listRes = await router.requestSessionEvent({
          sessionId: watched,
          command: "tasks-list",
          eventType: "tasks-list",
        });
        if (!listRes.ok) {
          await interaction.editReply({
            content: listRes.reason === "disconnected"
              ? "Session is not connected."
              : "Timed out waiting for the session.",
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        const task = extractTasksList(listRes.value).find((t) => String(t.id ?? "") === taskId);
        if (!task) {
          await interaction.editReply({ content: `Task **#${taskId}** was not found in this session.`, ...NO_MENTIONS }).catch(() => {});
          return;
        }
        if (task.status !== "pending") {
          await interaction.editReply({
            content: `Only pending tasks can be deleted from Discord (task **#${taskId}** is \`${task.status || "unknown"}\`).`,
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        const delRes = await router.requestSessionEvent({
          sessionId: watched,
          command: "task-op",
          eventType: "task-op-result",
          payload: { op: "delete", taskId, expectedStatus: "pending" },
          match: (ev) => (ev?.op === "delete" && String(ev?.taskId ?? "") === taskId ? ev : undefined),
        });
        if (!delRes.ok) {
          await interaction.editReply({
            content: delRes.reason === "disconnected"
              ? "Session is not connected."
              : "Timed out waiting for task deletion.",
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        if (delRes.value?.ok !== true) {
          await interaction.editReply({
            content: clampDiscordContent(`❌ ${String(delRes.value?.error || `Task #${taskId} could not be deleted.`)}`),
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        const prevOpen = sessionOpenTasks.get(watched);
        if (typeof prevOpen === "number" && prevOpen > 0) {
          sessionOpenTasks.set(watched, prevOpen - 1);
          scheduleHeaderRefresh(watched);
        }
        const subjectPart = task.subject ? ` — ${truncateLine(String(task.subject), 120)}` : "";
        await interaction.editReply({
          content: `🗑️ Deleted pending task **#${taskId}**${subjectPart}.`,
          ...NO_MENTIONS,
        }).catch((error: any) => log.warn("tasks delete reply failed", { error: String(error) }));
        log.info("discord_task_deleted", { session: watched, taskId });
        return;
      }

      // Default: list open tasks + interactive Complete buttons for open `[you]` tasks
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const res = await router.requestSessionEvent({
        sessionId: watched,
        command: "tasks-list",
        eventType: "tasks-list",
      });
      if (!res.ok) {
        await interaction.editReply({
          content: res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for the session.",
          ...NO_MENTIONS,
        }).catch(() => {});
        return;
      }
      const openCount = countOpenTasks(res.value?.tasks);
      if (openCount !== null) {
        sessionOpenTasks.set(watched, openCount);
        scheduleHeaderRefresh(watched);
      }
      const visibleTasks = extractTasksList(res.value);
      const formatted = formatTasksResponse(res.value, router.sessionName(watched));
      const components = buildTaskControls(visibleTasks, {
        ActionRowBuilder,
        ButtonBuilder,
        ButtonStyle,
        StringSelectMenuBuilder,
      });
      const reply: any = await interaction.editReply({
        content: formatted,
        ...(components.length > 0 ? { components } : {}),
        ...NO_MENTIONS,
      }).catch((error: any) => {
        log.warn("tasks reply failed", { error: String(error) });
        return null;
      });
      if (components.length > 0) {
        const ctx: TaskListContext = { sessionId: watched, tasks: visibleTasks };
        rememberBounded(taskListContexts, `${interaction.user.id}:${watched}`, ctx);
        if (reply?.id) rememberBounded(taskListContexts, String(reply.id), ctx);
      }
      log.info("tasks listed", { session: watched, userTaskButtons: components.length });
      return;
    }

    if (name === "worktrees") {
      const rawAction = String(
        interaction.options?.getString?.("action") ||
          interaction.options?.getSubcommand?.(false) ||
          "list",
      ).trim().toLowerCase();
      if (!(WORKTREE_ACTION_VALUES as readonly string[]).includes(rawAction)) {
        await acknowledge(interaction, `Invalid worktrees action \`${rawAction}\`. Choose one of: ${WORKTREE_ACTION_VALUES.join(", ")}.`);
        return;
      }
      const cwd = String(session.cwd ?? "").trim();
      if (!cwd) {
        await acknowledge(interaction, "Session has no working directory.");
        return;
      }

      if (rawAction === "prune") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const res = await worktreeOps.prune(watched, cwd);
        worktreeAutocompleteCache.delete(cwd);
        const boundedMessage = truncateLine(res.message || "Worktree prune failed.", 1800);
        if (res.ok) {
          log.info("discord_worktrees_pruned", { session: watched });
        } else {
          log.warn("discord_worktrees_prune_failed", { session: watched, message: truncateLine(res.message, 200) });
        }
        await interaction.editReply({
          content: clampDiscordContent(res.ok ? `✅ ${boundedMessage}` : `❌ ${boundedMessage}`),
          ...NO_MENTIONS,
        }).catch((error: any) => log.warn("worktrees prune reply failed", { error: String(error) }));
        return;
      }

      if (rawAction === "remove") {
        const rawTarget = String(interaction.options?.getString?.("target") || "").trim();
        if (!rawTarget) {
          await acknowledge(interaction, "Specify a worktree target to remove (e.g. `/worktrees action:remove target:<branch-or-path>`).");
          return;
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const payload = await worktreeOps.load(watched, cwd, { forceRefresh: true, includePrs: false });
        if (payload.error) {
          await interaction.editReply({ content: `❌ ${payload.error}`, ...NO_MENTIONS }).catch(() => {});
          return;
        }
        const target = resolveWorktreeTarget(payload.worktrees, rawTarget);
        if (!target) {
          await interaction.editReply({
            content: `Worktree \`${truncateLine(rawTarget, 80)}\` was not found in this repository.`,
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        if (!target.canRemove && !target.canForceRemove) {
          await interaction.editReply({
            content: `❌ Cannot remove worktree \`${target.relativePath}\`: ${target.removeBlockedReason || "blocked by safety guard"}.`,
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        const needsForce = !target.canRemove && target.canForceRemove === true;
        const token = createWorktreeConfirmToken({
          userId: interaction.user.id,
          sessionId: watched,
          cwd,
          targetPath: target.path,
          relativePath: target.relativePath,
          branch: target.branch,
          head: target.head,
          force: needsForce,
        });
        const controls = buildWorktreeRemoveConfirmControls(
          token,
          { force: needsForce },
          { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder },
        );
        const branchLabel = target.branch ? `\`${target.branch}\`` : `detached \`${target.head.slice(0, 7)}\``;
        const dirtyLine = (target.dirty?.total ?? 0) > 0
          ? `\n⚠️ Dirty: ${target.dirtyText || `${target.dirty!.total} uncommitted change(s)`}`
          : "";
        const forceWarning = needsForce
          ? "\n⚠️ Removing this worktree requires `git worktree remove --force` and will permanently discard uncommitted changes."
          : "";
        await interaction.editReply({
          content: `Confirm removing worktree ${branchLabel} (\`${target.relativePath}\`)?${dirtyLine}${forceWarning}`,
          components: controls,
          ...NO_MENTIONS,
        }).catch((error: any) => log.warn("worktrees remove confirm reply failed", { error: String(error) }));
        log.info("discord_worktree_remove_confirm_shown", { session: watched, path: target.relativePath, force: needsForce });
        return;
      }

      // Default: list worktrees
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const payload = await worktreeOps.load(watched, cwd, { forceRefresh: true, includePrs: true });
      if (!payload.error) {
        rememberBounded(worktreeAutocompleteCache, cwd, { fetchedAt: Date.now(), worktrees: payload.worktrees });
      }
      const formatted = formatWorktreesResponse(payload, router.sessionName(watched));
      await interaction.editReply({ content: formatted, ...NO_MENTIONS }).catch((error: any) =>
        log.warn("worktrees list reply failed", { error: String(error) }));
      log.info("discord_worktrees_listed", { session: watched, count: payload.worktrees.length });
      return;
    }

    if (name === "diff") {
      const usableDiff = await resolveUsableDiffUrl(session);
      const components: any[] = [];
      if (usableDiff.url) {
        components.push(
          new ActionRowBuilder().addComponents(
            new ButtonBuilder().setLabel("Open Diff").setStyle(ButtonStyle.Link).setURL(usableDiff.url),
          ),
        );
      }
      await interaction.reply({
        embeds: [buildDiffEmbed({
          sessionName: router.sessionName(watched),
          url: usableDiff.url,
          unavailableReason: usableDiff.reason,
          branch: session.branch ?? null,
          updatedAt: Date.now(),
        })],
        components,
        ephemeral: true,
        ...NO_MENTIONS,
      }).catch((error: any) => log.warn("diff reply failed", { error: String(error) }));
      return;
    }

    if (name === "file") {
      await sendWorkspaceFile(interaction, session.cwd, String(interaction.options?.getString?.("path", true) || ""));
      return;
    }

    if (name === "async" || name === "cron") {
      const isAsync = name === "async";
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const res = await router.requestSessionEvent({
        sessionId: watched,
        command: isAsync ? "async-list" : "cron-list",
        eventType: isAsync ? "async-list" : "cron-list",
      });
      if (!res.ok) {
        await interaction.editReply({ content: "No data for this session yet." }).catch(() => {});
        return;
      }
      const view = renderJobsView(isAsync ? "async" : "cron", res.value);
      const rows: any[] = [];
      if (view.stoppable.length) {
        rows.push(new ActionRowBuilder().addComponents(
          ...view.stoppable.map((id, index) => new ButtonBuilder()
            .setCustomId(`${isAsync ? "async-kill" : "cron-kill"}:${watched}:${id}`)
            .setLabel(`Stop ${index + 1}`)
            .setStyle(ButtonStyle.Danger)),
        ));
      }
      await interaction.editReply({ content: view.content, components: rows })
        .catch((error: any) => log.warn(`${name} reply failed`, { error: String(error) }));
      log.info(`${name} listed`, { session: watched, stoppable: view.stoppable.length });
      return;
    }

    if (name === "mcp") {
      const action = String(interaction.options?.getString?.("action") || "list").trim().toLowerCase();
      if (!(MCP_ACTION_VALUES as readonly string[]).includes(action)) {
        await acknowledge(interaction, `Invalid MCP action \`${action}\`. Choose one of: ${MCP_ACTION_VALUES.join(", ")}.`);
        return;
      }
      const server = String(interaction.options?.getString?.("server") || "").trim();
      if ((action === "login" || action === "logout") && !server) {
        await acknowledge(interaction, `Please specify a server name: \`/mcp action:${action} server:<name>\`.`);
        return;
      }
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      if (action === "list") {
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "mcp-list",
          eventType: "mcp-list",
          timeoutMs: 15_000,
          requestIdPrefix: "discord-mcp-list",
        });
        if (!res.ok) {
          await interaction.editReply({
            content: res.reason === "disconnected" ? "Session is not connected." : "Timed out waiting for MCP server list.",
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        const servers: DiscordMcpServerRecord[] = Array.isArray(res.value?.servers) ? res.value.servers : [];
        if (servers.length > 0) {
          rememberBounded(mcpAutocompleteCache, watched, { fetchedAt: Date.now(), servers });
        }
        const buttons: any[] = [];
        const seenBtn = new Set<string>();
        for (const s of servers) {
          if (buttons.length >= 4) break;
          const sName = String(s?.name ?? s?.server ?? "").trim();
          const status = String(s?.status ?? s?.state ?? "").trim();
          if (!sName || seenBtn.has(sName) || /^disabled$/i.test(status) || /[\s:]/.test(sName)) continue;
          const cid = `mcp-reconnect:${watched}:${sName}`;
          if (cid.length > 100) continue;
          seenBtn.add(sName);
          buttons.push(
            new ButtonBuilder()
              .setCustomId(cid)
              .setLabel(truncateLine(`Reconnect ${sName}`, 80))
              .setStyle(ButtonStyle.Secondary),
          );
        }
        if (servers.length > 0) {
          const allCid = `mcp-reconnect:${watched}:all`;
          if (allCid.length <= 100) {
            buttons.push(
              new ButtonBuilder()
                .setCustomId(allCid)
                .setLabel("Reconnect All")
                .setStyle(ButtonStyle.Primary),
            );
          }
        }
        const components = buttons.length > 0 ? [new ActionRowBuilder().addComponents(...buttons)] : [];
        await interaction.editReply({
          content: formatMcpListResponse(res.value, router.sessionName(watched)),
          components,
          ...NO_MENTIONS,
        }).catch((error: any) => log.warn("mcp list reply failed", { error: String(error) }));
        log.info("mcp listed", { session: watched, count: servers.length });
        return;
      }

      const cmdName = action === "reconnect" ? "mcp-reconnect" : action === "login" ? "mcp-login" : "mcp-logout";
      const targetServer = action === "reconnect" ? (server || "all") : server;
      const isAllReconnect = action === "reconnect" && targetServer.toLowerCase() === "all";
      const timeoutMs = action === "login" ? 60_000 : isAllReconnect ? 95_000 : action === "reconnect" ? 35_000 : 15_000;
      const res = await router.requestSessionEvent({
        sessionId: watched,
        command: cmdName,
        payload: {
          server: targetServer,
          ...(action === "reconnect" ? { totalTimeoutMs: isAllReconnect ? 85_000 : 28_000 } : {}),
        },
        eventType: "mcp-op-result",
        timeoutMs,
        requestIdPrefix: `discord-mcp-${action}`,
      });
      const content = res.ok
        ? formatMcpOpResponse(res.value, router.sessionName(watched))
        : res.reason === "disconnected"
          ? "Session is not connected."
          : `Timed out waiting for MCP ${action}.`;
      await interaction.editReply({ content, ...NO_MENTIONS }).catch((error: any) =>
        log.warn("mcp op reply failed", { action, error: String(error) }));
      log.info("mcp op handled", { session: watched, action, server: targetServer, ok: res.ok && res.value?.ok === true });
      return;
    }

    if (name === "coms") {
      const action = String(interaction.options?.getString?.("action") || "list").trim().toLowerCase();
      if (!(COMS_ACTION_VALUES as readonly string[]).includes(action)) {
        await acknowledge(interaction, `Invalid COMS action \`${action}\`. Choose one of: ${COMS_ACTION_VALUES.join(", ")}.`);
        return;
      }
      const peer = String(interaction.options?.getString?.("peer") || "").trim();
      const messageText = String(interaction.options?.getString?.("message") || "").trim();
      const rawProject = String(interaction.options?.getString?.("project") || "").trim();
      const isAllProjects = rawProject.toLowerCase() === "all";
      const explicitProject = rawProject && !isAllProjects ? rawProject : undefined;

      if (action === "send" && (!peer || !messageText)) {
        await acknowledge(interaction, "Both `peer` and `message` are required: `/coms action:send peer:<name> message:<text>`.");
        return;
      }
      if ((action === "kill" || action === "revive") && !peer) {
        await acknowledge(interaction, `Please specify a target peer: \`/coms action:${action} peer:<name>\`.`);
        return;
      }

      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      if (action === "list") {
        const requestScope = isAllProjects || Boolean(explicitProject) ? "all" : "project";
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "coms-peers",
          payload: { scope: requestScope },
          eventType: "coms-peers",
          timeoutMs: 10_000,
          requestIdPrefix: "discord-coms-list",
        });
        if (!res.ok) {
          await interaction.editReply({
            content: res.reason === "disconnected" ? "Session is not connected." : "Timed out waiting for coms peers.",
            ...NO_MENTIONS,
          }).catch(() => {});
          return;
        }
        const rawLivePeers: DiscordComsPeerRecord[] = Array.isArray(res.value?.peers)
          ? res.value.peers.map(redactComsPeerForDiscord)
          : [];
        const rawStoppedPeers: DiscordComsPeerRecord[] = Array.isArray(res.value?.stoppedPeers) ? res.value.stoppedPeers : [];
        const livePeers = explicitProject
          ? rawLivePeers.filter((p) => p?.project === explicitProject)
          : rawLivePeers;
        const stoppedPeers = explicitProject
          ? rawStoppedPeers.filter((p) => p?.project === explicitProject)
          : rawStoppedPeers;
        if (rawLivePeers.length > 0 || rawStoppedPeers.length > 0) {
          rememberBounded(comsAutocompleteCache, watched, { fetchedAt: Date.now(), peers: rawLivePeers, stoppedPeers: rawStoppedPeers });
        }
        const displayPayload = {
          ...(res.value && typeof res.value === "object" ? res.value : {}),
          peers: livePeers,
          stoppedPeers,
          ...(explicitProject ? { ownProject: explicitProject } : {}),
        };
        await interaction.editReply({
          content: formatComsListResponse(displayPayload, router.sessionName(watched)),
          ...NO_MENTIONS,
        }).catch((error: any) => log.warn("coms list reply failed", { error: String(error) }));
        log.info("coms listed", { session: watched, project: explicitProject ?? requestScope, live: livePeers.length, stopped: stoppedPeers.length });
        return;
      }

      if (action === "queue") {
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "coms-queue",
          eventType: "coms-queue",
          timeoutMs: 10_000,
          requestIdPrefix: "discord-coms-queue",
        });
        const content = res.ok
          ? formatComsQueueResponse(res.value, router.sessionName(watched))
          : res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for coms queue.";
        await interaction.editReply({ content, ...NO_MENTIONS }).catch(() => {});
        log.info("coms queue inspected", { session: watched, ok: res.ok });
        return;
      }

      if (action === "send") {
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "coms-send",
          payload: {
            target: peer,
            prompt: messageText,
            ...(explicitProject ? { project: explicitProject } : {}),
          },
          eventType: "coms-send-result",
          timeoutMs: 15_000,
          requestIdPrefix: "discord-coms-send",
        });
        const content = !res.ok
          ? (res.reason === "disconnected" ? "Session is not connected." : "Timed out waiting for coms send.")
          : res.value?.ok
            ? `✅ Sent message to **${res.value.target || peer}**${res.value.msg_id ? ` (\`${res.value.msg_id}\`)` : ""}.`
            : `❌ Failed to send to **${peer}**: ${String(res.value?.error || "unknown error")}`;
        await interaction.editReply({ content: truncateLine(content, DISCORD_TEXT_LIMIT), ...NO_MENTIONS }).catch(() => {});
        log.info("coms send handled", { session: watched, peer, ok: res.ok && res.value?.ok === true });
        return;
      }

      if (action === "kill") {
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "coms-kill",
          payload: {
            name: peer,
            ...(explicitProject ? { project: explicitProject } : {}),
            scope: isAllProjects ? "all" : "project",
          },
          eventType: "coms-kill-result",
          timeoutMs: 15_000,
          requestIdPrefix: "discord-coms-kill",
        });
        const content = !res.ok
          ? (res.reason === "disconnected" ? "Session is not connected." : "Timed out waiting for coms kill.")
          : res.value?.ok
            ? `✅ ${String(res.value.message || `Stopped peer "${peer}".`)}`
            : `❌ ${String(res.value?.message || `Failed to stop peer "${peer}".`)}`;
        await interaction.editReply({ content: truncateLine(content, DISCORD_TEXT_LIMIT), ...NO_MENTIONS }).catch(() => {});
        log.info("coms kill handled", { session: watched, peer, ok: res.ok && res.value?.ok === true });
        return;
      }

      // action === "revive"
      const res = await router.requestSessionEvent({
        sessionId: watched,
        command: "coms-revive",
        payload: {
          name: peer,
          ...(explicitProject ? { project: explicitProject } : {}),
          scope: isAllProjects ? "all" : "project",
        },
        eventType: "coms-revive-result",
        timeoutMs: 20_000,
        requestIdPrefix: "discord-coms-revive",
      });
      const content = !res.ok
        ? (res.reason === "disconnected" ? "Session is not connected." : "Timed out waiting for coms revive.")
        : res.value?.ok
          ? `✅ ${String(res.value.message || `Reviving peer "${peer}".`)}`
          : `❌ ${String(res.value?.message || `Failed to revive peer "${peer}".`)}`;
      await interaction.editReply({ content: truncateLine(content, DISCORD_TEXT_LIMIT), ...NO_MENTIONS }).catch(() => {});
      log.info("coms revive handled", { session: watched, peer, ok: res.ok && res.value?.ok === true });
      return;
    }

    if (name === "memory") {
      const action = String(interaction.options?.getString?.("action") || "status").trim().toLowerCase();
      if (!(MEMORY_ACTION_VALUES as readonly string[]).includes(action)) {
        await acknowledge(interaction, `Invalid memory action \`${action}\`. Choose one of: ${MEMORY_ACTION_VALUES.join(", ")}.`);
        return;
      }
      const query = String(interaction.options?.getString?.("query") || "").trim();
      const text = String(interaction.options?.getString?.("text") || "").trim();
      const category = String(interaction.options?.getString?.("category") || "").trim().toLowerCase();
      const dreamAction = String(interaction.options?.getString?.("dream_action") || "status").trim().toLowerCase();

      if (category && !(MEMORY_CATEGORY_VALUES as readonly string[]).includes(category)) {
        await acknowledge(interaction, `Invalid category \`${category}\`. Choose one of: ${MEMORY_CATEGORY_VALUES.join(", ")}.`);
        return;
      }
      if (action === "search" && !(query || text)) {
        await acknowledge(interaction, "Please provide a search query: `/memory action:search query:<text>`.");
        return;
      }
      if (action === "add" && !(text || query)) {
        await acknowledge(interaction, "Please provide memory text: `/memory action:add text:<entry> [category:<cat>]`.");
        return;
      }
      if (action === "forget" && !(query || text)) {
        await acknowledge(interaction, "Please provide a query or entry ID: `/memory action:forget query:<text-or-id>`.");
        return;
      }
      if (action === "dream" && !(MEMORY_DREAM_ACTION_VALUES as readonly string[]).includes(dreamAction)) {
        await acknowledge(interaction, `Invalid dream action \`${dreamAction}\`. Choose \`status\` or \`run\`.`);
        return;
      }

      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const sessionName = router.sessionName(watched);

      if (action === "status") {
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "memory-status",
          eventType: "memory-status",
          timeoutMs: 10_000,
          requestIdPrefix: "discord-mem-status",
        });
        const content = res.ok
          ? formatMemoryStatusResponse(res.value, sessionName)
          : res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for memory status.";
        await interaction.editReply({ content, ...NO_MENTIONS }).catch(() => {});
        log.info("memory status handled", { session: watched, ok: res.ok });
        return;
      }

      if (action === "search") {
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "memory-search",
          payload: { query: query || text, ...(category ? { category } : {}) },
          eventType: "memory-search-result",
          timeoutMs: 15_000,
          requestIdPrefix: "discord-mem-search",
        });
        const content = res.ok
          ? formatMemorySearchResponse(res.value, sessionName)
          : res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for memory search.";
        await interaction.editReply({ content, ...NO_MENTIONS }).catch(() => {});
        log.info("memory search handled", { session: watched, ok: res.ok });
        return;
      }

      if (action === "add") {
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "memory-add",
          payload: { text: text || query, ...(category ? { category } : {}) },
          eventType: "memory-add-result",
          timeoutMs: 15_000,
          requestIdPrefix: "discord-mem-add",
        });
        const content = res.ok
          ? formatMemoryAddResponse(res.value, sessionName)
          : res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for memory add.";
        await interaction.editReply({ content, ...NO_MENTIONS }).catch(() => {});
        log.info("memory add handled", { session: watched, ok: res.ok && res.value?.ok === true });
        return;
      }

      if (action === "forget") {
        const res = await router.requestSessionEvent({
          sessionId: watched,
          command: "memory-forget",
          payload: { query: query || text, ...(category ? { category } : {}) },
          eventType: "memory-forget-result",
          timeoutMs: 10_000,
          requestIdPrefix: "discord-mem-forget",
        });
        const content = res.ok
          ? formatMemoryForgetResponse(res.value, sessionName)
          : res.reason === "disconnected"
            ? "Session is not connected."
            : "Timed out waiting for memory forget.";
        await interaction.editReply({ content, ...NO_MENTIONS }).catch(() => {});
        log.info("memory forget handled", { session: watched, ok: res.ok && res.value?.ok === true });
        return;
      }

      // action === "dream"
      const res = await router.requestSessionEvent({
        sessionId: watched,
        command: "memory-dream",
        payload: { action: dreamAction },
        eventType: "memory-dream-result",
        timeoutMs: 15_000,
        requestIdPrefix: "discord-mem-dream",
      });
      const content = res.ok
        ? formatMemoryDreamResponse(res.value, sessionName)
        : res.reason === "disconnected"
          ? "Session is not connected."
          : "Timed out waiting for memory dream.";
      await interaction.editReply({ content, ...NO_MENTIONS }).catch(() => {});
      log.info("memory dream handled", { session: watched, dreamAction, ok: res.ok && res.value?.ok === true });
      return;
    }

    if (name === "settings") {
      // Strictly read-only: never mutates settings from Discord and masks secrets via buildSettingBreakdown.
      const keyFilter = String(interaction.options?.getString?.("key") || "").trim();
      const categoryFilter = String(interaction.options?.getString?.("category") || "").trim();
      const cwd = typeof session?.cwd === "string" && session.cwd.trim() ? session.cwd : process.cwd();
      const content = formatSettingsResponse(cwd, {
        key: keyFilter || undefined,
        category: categoryFilter || undefined,
        sessionName: router.sessionName(watched),
      });
      await interaction.reply({ content, ephemeral: true, ...NO_MENTIONS }).catch((error: any) =>
        log.warn("settings reply failed", { error: String(error) }));
      log.info("settings viewed from discord", {
        session: watched,
        key: keyFilter || null,
        category: categoryFilter || null,
      });
      return;
    }
  });

  // ── Inbound messages (configured server channels & owned threads) ────────
  discord.on("messageCreate", async (message: any) => {
    if (!message || message.author?.bot) return;
    if (!message.guildId || String(message.guildId) !== config.guildId) return;
    if (!router.firstSighting(message.id)) return;

    const userId = message.author.id;
    const authorized = config.allowAll || config.allowedUsers.has(userId);
    if (!authorized) {
      const state = router.userState(userId);
      const now = Date.now();
      if (now - state.unauthorizedNotifiedAt > UNAUTHORIZED_NOTICE_MS) {
        state.unauthorizedNotifiedAt = now;
        await message.reply("Not authorized.").catch(() => {});
      }
      log.warn("unauthorized discord message", { userId });
      return;
    }

    if (guildChannels.isSubagentThread(String(message.channelId ?? ""))) {
      await message.reply("This subagent thread is read-only.").catch(() => {});
      return;
    }

    if (await isReadOnlyGuildWorkThread(String(message.channelId ?? ""), message.channel)) {
      await message.reply("This tool-activity thread is read-only. Send prompts in the session channel.").catch(() => {});
      return;
    }

    if (guildChannels.isAskChannel(String(message.channelId ?? ""))) {
      await message.reply("Use the attached buttons, dropdown, or Answer button on a prompt to reply, or message the session's channel directly.").catch(() => {});
      return;
    }

    if (guildChannels.isPrChannel(String(message.channelId ?? ""))) {
      await message.reply("`#pr-ready` is a read-only PR alert channel. Message a session's channel directly.").catch(() => {});
      return;
    }

    const gate = router.resolveMessageGate({
      userId,
      channelId: message.channelId,
      guildId: message.guildId,
    });
    if (!gate.allowed) return;
    const { state, threadSessionId, guildChannelSessionId } = gate;

    const text = (message.content || "").trim();
    const resolveInbound = () => router.resolveMessageSession({
      state,
      userId,
      channelId: message.channelId,
      guildId: message.guildId,
      threadSessionId,
      guildChannelSessionId,
    });
    let inbound = resolveInbound();
    const isGuildSessionChannel = inbound.source === "guild-channel";
    const promptState = isGuildSessionChannel ? guildRuntimeState : state;

    const noTargetReply = () => message.reply(inbound.deadTarget
      ? "The session this channel belonged to is gone. Use `/sessions` and pick one."
      : "Not watching any session. Use `/sessions` and pick one.").catch(() => {});

    const authorOwnsChannel = state.target?.channelId === message.channelId
      || Object.values(state.targets ?? {}).some((target) => target?.channelId === message.channelId);
    const drop = (reason: string, level: "info" | "warn" = "warn") => router.logInboundDrop({
      reason,
      channelId: message.channelId,
      guildId: message.guildId,
      threadSessionId,
      watchedSessionId: state.watchedSessionId ?? null,
      watchLive: Boolean(state.watchedSessionId && getClient(state.watchedSessionId)?.ws),
      targets: state.targets,
      ownsTarget: authorOwnsChannel,
      userId,
      inbound,
    }, level);

    if (/^\/stop$/i.test(text)) {
      if (!inbound.sessionId) {
        drop("stop-no-target");
        await noTargetReply();
        return;
      }
      const sent = command(inbound.sessionId, { command: "abort" });
      await message.reply(sent ? "⏹️ Stop sent." : "Session is not connected.").catch(() => {});
      return;
    }

    const askers = router.resolveChannelAskers({
      state,
      channelId: message.channelId,
      guildId: message.guildId,
      inbound,
    });
    if (askers.ambiguous) {
      drop("ambiguous-askers");
      await message.reply("This channel carries more than one session. Send in that session's thread or use `/sessions`.").catch(() => {});
      return;
    }
    const { answerSession, hasPrompt } = askers;

    if (/^\/(cancel|dismiss)$/i.test(text)) {
      if (!hasPrompt) {
        drop("cancel-nothing-pending", "info");
        await message.reply("Nothing pending.").catch(() => {});
        return;
      }
      const pendingGuildPrompt = isGuildSessionChannel && answerSession
        ? guildRuntimeState.pendingPrompts?.[answerSession] ?? null
        : null;
      const dismissed = bridge.answer(promptState, "/cancel", (content) => void message.reply(content).catch(() => {}), answerSession);
      if (isGuildSessionChannel && dismissed && pendingGuildPrompt) {
        releaseGuildPromptOnlyTarget(pendingGuildPrompt.sessionId);
        void mirroredPrompts.settle(`${pendingGuildPrompt.sessionId}:${pendingGuildPrompt.id}`, "cancelled");
      } else if (!isGuildSessionChannel && dismissed && answerSession && !(state.pendingPrompts ?? {})[answerSession]) {
        router.releasePromptOnlyTarget(state, answerSession);
      }
      return;
    }

    router.logRoutedDecision(message.channelId, inbound, answerSession, {
      kind: "message",
      handler: "messageCreate",
      channelId: message.channelId,
      guildId: message.guildId,
      threadSessionId,
      watchedSessionId: state.watchedSessionId ?? null,
      watchLive: Boolean(state.watchedSessionId && getClient(state.watchedSessionId)?.ws),
      targets: state.targets,
      inbound,
      answerSessionId: answerSession ?? null,
    });

    let voiceHintReplied = false;
    const preTranscribedVoice: string[] = [];
    let audioAlreadyProcessed = false;

    async function transcribeAudioAttachments(cwd: string | undefined): Promise<string[]> {
      audioAlreadyProcessed = true;
      const out: string[] = [];
      for (const attachment of message.attachments?.values?.() ?? []) {
        const plan = classifyAttachment({
          url: attachment.url,
          filename: attachment.name,
          contentType: attachment.contentType ?? undefined,
          size: attachment.size,
        });
        if (plan.kind !== "audio") continue;
        if (config.voiceStt.backend === null) {
          if (!voiceHintReplied) {
            voiceHintReplied = true;
            const hint = config.voiceStt.configError
              ? `🎙️ Voice transcription is misconfigured (${config.voiceStt.configError}).\n\n${VOICE_STT_UNCONFIGURED_HINT}`
              : VOICE_STT_UNCONFIGURED_HINT;
            await message.reply({ content: hint, ...NO_MENTIONS }).catch(() => {});
          }
          continue;
        }
        const fetched = await fetchAttachment(plan.url, MAX_AUDIO_BYTES);
        if (!fetched) {
          await message.reply({
            content: `🎙️ Could not download voice message \`${plan.filename}\` (too large or unavailable).`,
            ...NO_MENTIONS,
          }).catch(() => {});
          continue;
        }
        const sttResult = await transcribeVoiceAudio(
          { audio: fetched.buffer, filename: plan.filename, contentType: plan.contentType || fetched.contentType },
          { config: config.voiceStt, tempDir: voiceTempDir(cwd) },
        );
        if (!sttResult.ok) {
          await message.reply({
            content: `🎙️ Could not transcribe voice message \`${plan.filename}\`: ${sttResult.error}`,
            ...NO_MENTIONS,
          }).catch(() => {});
          continue;
        }
        for (const echoChunk of formatVoiceTranscriptEchoChunks(sttResult.transcript)) {
          await message.reply({ content: echoChunk, ...NO_MENTIONS }).catch(() => {});
        }
        out.push(sttResult.transcript);
      }
      return out;
    }

    let forwardText = text;
    const hasAudioAttachment = [...(message.attachments?.values?.() ?? [])].some((attachment: any) =>
      classifyAttachment({
        url: attachment.url,
        filename: attachment.name,
        contentType: attachment.contentType ?? undefined,
        size: attachment.size,
      }).kind === "audio",
    );

    if (hasPrompt) {
      let promptInputText = text;
      if (!promptInputText && hasAudioAttachment) {
        const promptCwd = getClient(answerSession || inbound.sessionId || "")?.session?.cwd;
        preTranscribedVoice.push(...(await transcribeAudioAttachments(promptCwd)));
        promptInputText = preTranscribedVoice.join("\n\n").trim();
      }

      const answeredSessionId = answerSession ?? promptState.pendingPrompt?.sessionId ?? null;
      const pendingGuildPrompt = isGuildSessionChannel && answerSession
        ? guildRuntimeState.pendingPrompts?.[answerSession] ?? null
        : null;
      const outcome = bridge.handleInbound(
        promptState, promptInputText,
        (content) => void message.reply(content).catch(() => {}),
        answerSession,
      );
      if (outcome === "answered" || outcome === "cancelled") {
        if (isGuildSessionChannel && pendingGuildPrompt) {
          releaseGuildPromptOnlyTarget(pendingGuildPrompt.sessionId);
          void mirroredPrompts.settle(`${pendingGuildPrompt.sessionId}:${pendingGuildPrompt.id}`, outcome);
        } else if (!isGuildSessionChannel && answerSession) {
          router.releasePromptOnlyTarget(state, answerSession);
        }
        // If accompanying text answered the waiting prompt while a voice note was also
        // attached, do not silently discard the voice note — retain the answered session
        // as the destination so a released prompt-only target cannot vanish or misroute
        // to a different watched session.
        if (!text || !hasAudioAttachment) {
          return;
        }
        forwardText = "";
        if (answeredSessionId) {
          inbound = {
            sessionId: answeredSessionId,
            source: isGuildSessionChannel
              ? "guild-channel"
              : threadSessionId === answeredSessionId
                ? "thread"
                : "target",
          };
        }
      }
      if (outcome === "expired") {
        if (isGuildSessionChannel && pendingGuildPrompt) {
          releaseGuildPromptOnlyTarget(pendingGuildPrompt.sessionId);
          void mirroredPrompts.settle(`${pendingGuildPrompt.sessionId}:${pendingGuildPrompt.id}`, "expired");
        }
        await message.reply("The waiting prompt expired; sending your message as a new prompt.").catch(() => {});
        inbound = resolveInbound();
      } else if (outcome === "not-an-answer" && (promptState.pendingPrompt?.method === "confirm" || hasPrompt) && promptInputText) {
        await message.reply("That isn't an answer to the pending question (still waiting). Forwarding it as a prompt.").catch(() => {});
      }
    }

    if (inbound.ambiguous) {
      drop("ambiguous");
      await message.reply("This channel carries more than one session. Send in that session's thread or use `/sessions`.").catch(() => {});
      return;
    }
    const targetSessionId = inbound.sessionId;
    if (!targetSessionId) {
      drop("no-target");
      await noTargetReply();
      return;
    }
    if (inbound.source === "target") {
      log.debug("discord_prompt_via_target", { sessionId: targetSessionId, channelId: message.channelId });
    }
    const client = getClient(targetSessionId);
    if (!client?.ws) {
      drop("session-disconnected");
      const streams = router.streamsHere(state, targetSessionId, message.channelId);
      await message.reply(inbound.source === "guild-channel"
        ? "This channel's session is not connected."
        : inbound.source === "thread"
          ? "That thread's session is not connected."
          : streams
            ? `This channel streams ${router.sessionNameFor(targetSessionId)}, but that session is not connected to the daemon right now.`
            : "The watched session is disconnected.").catch(() => {});
      return;
    }

    if (inbound.source === "active" && !await router.establishReplyTarget(state, targetSessionId, userId)) {
      drop("reply-destination-unavailable");
      await message.reply("Could not resolve a server reply channel for this session.").catch(() => {});
      return;
    }

    const notes: string[] = [];
    const transcripts: string[] = [...preTranscribedVoice];
    const images: Array<{ data: string; mimeType: string; filename: string }> = [];
    if (!audioAlreadyProcessed) {
      transcripts.push(...(await transcribeAudioAttachments(client?.session?.cwd)));
    }
    for (const attachment of message.attachments?.values?.() ?? []) {
      const plan = classifyAttachment({
        url: attachment.url,
        filename: attachment.name,
        contentType: attachment.contentType ?? undefined,
        size: attachment.size,
      });
      if (plan.kind === "audio") {
        continue;
      }
      if (plan.kind === "image") {
        const fetched = await fetchAttachment(plan.url, MAX_IMAGE_BYTES);
        if (fetched) {
          images.push({ data: fetched.buffer.toString("base64"), mimeType: fetched.contentType, filename: plan.filename });
          const saved = saveInboundAttachment(inboxDir(client?.session?.cwd), plan.filename, fetched.buffer);
          if (saved) notes.push(`[Saved to ${saved}]`);
        } else {
          notes.push(`[Could not download ${plan.filename} (too large or unavailable)]`);
        }
        continue;
      }
      if (plan.kind === "text") {
        const fetched = await fetchAttachment(plan.url, MAX_INLINE_TEXT_BYTES);
        if (fetched) {
          notes.push(`--- ${plan.filename} ---\n${fetched.buffer.toString("utf-8")}`);
          const saved = saveInboundAttachment(inboxDir(client?.session?.cwd), plan.filename, fetched.buffer);
          if (saved) notes.push(`[Saved to ${saved}]`);
        } else {
          notes.push(`[Could not download ${plan.filename} (too large or unavailable)]`);
        }
        continue;
      }
      const described = describeSkippedAttachment(plan);
      if (described) notes.push(described);
    }

    const imageNote = imageSupportNote(client.session?.supportsImages, images.length);
    if (imageNote) {
      notes.push(imageNote);
      images.length = 0;
      await message.reply(imageNote).catch(() => {});
    }

    const promptParts: string[] = [];
    if (forwardText) promptParts.push(forwardText);
    if (transcripts.length) promptParts.push(transcripts.join("\n\n"));
    if (notes.length) promptParts.push(notes.join("\n\n"));
    if (promptParts.length === 0 && images.length === 0) return;

    const fullText = promptParts.join("\n\n");
    const lastPromptEntry: LastPromptEntry = {
      text: fullText.slice(0, MAX_LAST_PROMPT_CHARS),
      hadImages: images.length > 0,
      truncated: fullText.length > MAX_LAST_PROMPT_CHARS,
    };
    if (isGuildSessionChannel) {
      const boundTurnId = bridge.expectEcho(guildRuntimeState, targetSessionId, fullText);
      recordGuildLastPrompt(targetSessionId, lastPromptEntry);
      turnWorkThreads.recordAnchor(targetSessionId, String(message.channelId ?? ""), String(message.id ?? ""), forwardText || fullText, boundTurnId);
      void turnReactions.trackPrompt(targetSessionId, String(message.channelId ?? ""), String(message.id ?? ""), boundTurnId);
    } else {
      bridge.expectEcho(state, targetSessionId, fullText);
    }
    state.lastPrompts = {
      ...(state.lastPrompts ?? {}),
      [targetSessionId]: lastPromptEntry,
    };
    router.persist();
    sendPromptToSession(targetSessionId, { text: fullText, images: images.length ? images : undefined });
    log.info("prompt forwarded from discord", {
      userId,
      session: router.sessionName(targetSessionId),
      chars: fullText.length,
      images: images.length,
      voiceTranscripts: transcripts.length,
      supportsImages: client.session?.supportsImages ?? null,
    });
  });

  // ── Lifecycle ────────────────────────────────────────────────────────────
  discord.once("ready", async (client: any) => {
    log.info("bot connected", {
      tag: client.user.tag,
      allowAll: config.allowAll,
      allowed: config.allowedUsers.size,
      guildId: config.guildId,
    });
    const active = getActiveSessions();
    log.info("session capabilities", {
      count: active.length,
      unknown: active.filter((session: any) => session.supportsImages === undefined).length,
      sessions: active.map((session: any) => ({
        session: String(session.sessionId).split(":").pop(),
        supportsImages: session.supportsImages ?? null,
      })),
    });
    guildReady = true;
    const liveSubagents = [...getMergedClients().values()]
      .map((c: any) => c?.session)
      .filter((s: any) =>
        s &&
        s.active &&
        s.subagentChild === true &&
        s.parentSessionId &&
        !shouldSkipSubagentThread({
          subagentAgent: s.subagentAgent,
          subagentName: s.subagentName,
          disablePidash: s.disablePidash === true,
        }),
      )
      .map((s: any) => ({
        sessionId: String(s.sessionId),
        parentSessionId: String(s.parentSessionId),
        subagentAgent: s.subagentAgent ?? null,
        subagentName: s.subagentName ?? null,
        disablePidash: s.disablePidash === true,
      }));
    await guildChannels.reconcileActiveSessions(
      active.map((session: any) => toGuildSessionDescriptor(String(session.sessionId), session)),
      liveSubagents,
    );
    prAlertWatcher?.start();
    await router.purgeNonGuildTargets(async (channelId) => {
      const ch = await discord.channels.fetch(channelId).catch(() => null);
      return Boolean(ch && String(ch.guildId ?? "") === config.guildId);
    });
    await clearStaleGlobalCommands(client.user.id);
    await registerCommands(client.user.id, config.guildId);
  });

  discord.on("guildCreate", async (guild: any) => {
    if (guild.id !== config.guildId) return;
    log.info("joined configured guild, registering commands", { guild: guild.name });
    if (discord.user?.id) await registerCommands(discord.user.id, guild.id);
  });

  discord.on("error", (error: any) => log.error("discord client error", { error: String(error) }));

  discord.login(config.token).catch((error: any) => log.error("discord login failed", { error: String(error) }));

  let shuttingDown = false;
  const shutdown = (signal?: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const channelId of [...guildTypingTimers.keys()]) clearGuildChannelTyping(channelId);
    prAlertWatcher?.stop();
    mirroredPrompts.dispose();
    guildChannels.dispose();
    router.shutdown();
    wsBridge?.stop();
    releaseBotLock?.();
    releaseBotLock = null;
    try { discord.destroy(); } catch {}
    log.info("discord bot stopped", { signal: signal ?? null });
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      shutdown(signal);
      if (signal === "SIGINT") process.exit(0);
    });
  }
  process.once("beforeExit", () => shutdown());

  return {
    getStatus: (cwd?: string | null): DiscordGuildStatusSnapshot => {
      const snapshot = guildChannels.getStatusSnapshot();
      const mappings = guildChannels.getMappings();
      const baseDelay = resolveDiscordAskDelayMinutes(cwd ?? null);
      const mappedSessions = snapshot.mappedSessions.map((entry) => {
        const sessionCwd =
          getClient(entry.sessionId)?.session?.cwd ??
          mappings[entry.sessionId]?.cwd ??
          null;
        if (!sessionCwd) return entry;
        const sessionDelay = resolveDiscordAskDelayMinutes(sessionCwd);
        return sessionDelay !== baseDelay ? { ...entry, askDelayMinutes: sessionDelay } : entry;
      });
      return {
        ...snapshot,
        ...getVoiceSttPublicStatus(config.voiceStt),
        commands: [...registeredSlashCommands],
        askDelayMinutes: baseDelay,
        mappedSessions,
      };
    },
    stop: () => shutdown("stop"),
  };
}
