/**
 * Discord bot configuration resolution — pure, so startup is testable.
 *
 * `setupDiscordBot` used to read env, decide authorization and build the client
 * inline, which left the whole startup path uncovered (Qodo 5e9bc957). The
 * decisions live here; the wiring stays in discord-bot.ts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_PENDING_PROMPT_TTL_MS } from "../shared/chat/chat-prompts.ts";
import { createLogger } from "../shared/logger.ts";
import { resolveVoiceSttConfig, type DiscordVoiceSttConfig } from "./discord-voice.ts";

const log = createLogger("pidash-discord-config");

export type DiscordChannelCleanup = "archive" | "delete" | "keep";

const VALID_CHANNEL_CLEANUP = new Set<DiscordChannelCleanup>(["archive", "delete", "keep"]);

export interface DiscordConfig {
  token: string;
  allowedUsers: Set<string>;
  allowAll: boolean;
  promptTtlMs: number;
  /** Dedicated Discord server id for automatic channel-per-session mode (required). */
  guildId: string;
  /** Optional active session category id (auto-creates/reuses per-project categories when unset). */
  categoryId: string | null;
  /** Optional archive category id (auto-creates/reuses "Pi Archive" when unset and cleanup is "archive"). */
  archiveCategoryId: string | null;
  /** Optional dedicated #ask-user channel id override (auto-creates/reuses #ask-user when unset). */
  askChannelId: string | null;
  /** Optional dedicated #pr-ready channel id override (auto-creates/reuses #pr-ready when unset). */
  prChannelId: string | null;
  /** Enable automatic #pr-ready Status Page alerts (default true; DISCORD_PR_ALERTS="0"|"false" disables). */
  prAlertsEnabled: boolean;
  /** Channel lifecycle policy on session disconnect ("delete" | "archive" | "keep"). */
  channelCleanup: DiscordChannelCleanup;
  /** Sanitized voice message STT configuration (Gemini, OpenAI/Whisper HTTP, or local execFile CLI). */
  voiceStt: DiscordVoiceSttConfig;
  stateFile: string;
  envFile: string;
}

export type ConfigResult =
  | { ok: true; config: DiscordConfig }
  | { ok: false; reason: string };

function expandHome(value: string, home: string | undefined): string {
  if (!value.startsWith("~")) return value;
  if (!home) return value;
  return `${home}${value.slice(1)}`;
}

/**
 * Resolve configuration from the environment.
 *
 * Fails closed: requires DISCORD_BOT_TOKEN, an allowlist (or DISCORD_ALLOW_ALL=true),
 * and DISCORD_GUILD_ID (dedicated Discord server mode only).
 */
export function resolveDiscordConfig(
  env: Record<string, string | undefined>,
  home: string | undefined = env.HOME,
): ConfigResult {
  const token = (env.DISCORD_BOT_TOKEN || "").trim();
  if (!token) return { ok: false, reason: "no DISCORD_BOT_TOKEN" };
  if (!home) return { ok: false, reason: "HOME not set" };

  const allowedUsers = new Set(
    (env.DISCORD_ALLOWED_USERS || "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  const allowAll = env.DISCORD_ALLOW_ALL === "true";
  if (allowedUsers.size === 0 && !allowAll) {
    return {
      ok: false,
      reason: "DISCORD_ALLOWED_USERS is empty — refusing to start (set DISCORD_ALLOW_ALL=true to allow every user)",
    };
  }

  const guildId = (env.DISCORD_GUILD_ID || "").trim();
  if (!guildId) {
    return {
      ok: false,
      reason: "DISCORD_GUILD_ID is required — dedicated Discord server mode only",
    };
  }

  const ttl = Number(env.DISCORD_PROMPT_TTL_MS);
  const promptTtlMs = Number.isFinite(ttl) && ttl > 0
    ? Math.max(30_000, Math.min(ttl, 24 * 60 * 60 * 1000))
    : DEFAULT_PENDING_PROMPT_TTL_MS;

  const rawCleanup = (env.DISCORD_CHANNEL_CLEANUP || "").trim().toLowerCase();
  let channelCleanup: DiscordChannelCleanup = "delete";
  if (rawCleanup) {
    if (VALID_CHANNEL_CLEANUP.has(rawCleanup as DiscordChannelCleanup)) {
      channelCleanup = rawCleanup as DiscordChannelCleanup;
    } else {
      channelCleanup = "archive";
      log.warn("invalid DISCORD_CHANNEL_CLEANUP, falling back safely to archive", {
        value: env.DISCORD_CHANNEL_CLEANUP,
      });
    }
  }

  const voiceStt = resolveVoiceSttConfig(env);
  const rawPrAlerts = (env.DISCORD_PR_ALERTS || "").trim().toLowerCase();
  const prAlertsEnabled = rawPrAlerts !== "0" && rawPrAlerts !== "false";

  const config: DiscordConfig = {
    token,
    allowedUsers,
    allowAll,
    guildId,
    categoryId: (env.DISCORD_CATEGORY_ID || "").trim() || null,
    archiveCategoryId: (env.DISCORD_ARCHIVE_CATEGORY_ID || "").trim() || null,
    askChannelId: (env.DISCORD_ASK_CHANNEL_ID || "").trim() || null,
    prChannelId: (env.DISCORD_PR_CHANNEL_ID || "").trim() || null,
    prAlertsEnabled,
    channelCleanup,
    voiceStt,
    promptTtlMs,
    stateFile: expandHome(env.PIDASH_DISCORD_STATE_FILE || "~/.pi/discord-state.json", home),
    envFile: expandHome(env.PIDASH_DISCORD_ENV_FILE || "~/.pi/discord.env", home),
  };
  log.debug("discord config resolved", {
    allowAll,
    allowed: allowedUsers.size,
    promptTtlMs,
    guildId: config.guildId,
    prAlertsEnabled: config.prAlertsEnabled,
    channelCleanup: config.channelCleanup,
    voiceSttBackend: config.voiceStt.backend,
    voiceSttModel: config.voiceStt.model,
    stateFile: config.stateFile,
  });
  return { ok: true, config };
}

const ENV_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Parse a key=value credentials file body.
 *
 * Performs single-pass expansion of explicit `${VAR_NAME}` references against
 * `sourceEnv` (default `process.env`). Unset references expand to `""` so missing
 * secrets fail closed rather than being sent literally. Bare `$...` tokens are
 * left untouched and values are never expanded recursively.
 */
export function parseEnvFile(
  body: string,
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const rawValue = match[2]!.trim();
    out[match[1]!] = rawValue.replace(ENV_REF_RE, (_full, name: string) => {
      const resolved = Object.prototype.hasOwnProperty.call(sourceEnv, name)
        ? sourceEnv[name]
        : undefined;
      return typeof resolved === "string" ? resolved : "";
    });
  }
  return out;
}

/**
 * Load `~/.pi/discord.env` (or `PIDASH_DISCORD_ENV_FILE`) with single-pass `${VAR}`
 * expansion against `env` and merge process/override env on top without mutating `env`.
 */
export function loadMergedDiscordEnv(
  env: Record<string, string | undefined> = process.env,
  home: string | undefined = env.HOME,
): Record<string, string | undefined> {
  const envFile = env.PIDASH_DISCORD_ENV_FILE || (home ? path.join(home, ".pi", "discord.env") : "");
  let fileEnv: Record<string, string> = {};
  if (envFile) {
    try {
      if (fs.existsSync(envFile)) {
        fileEnv = parseEnvFile(fs.readFileSync(envFile, "utf8"), env);
      }
    } catch (error) {
      log.warn("failed to read discord env file", { error: String(error) });
      fileEnv = {};
    }
  }
  return {
    ...fileEnv,
    ...Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)),
  };
}
