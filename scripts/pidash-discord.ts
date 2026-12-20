#!/usr/bin/env node
/**
 * Discord bot entry point for pi-config (embedded in PiDash or standalone via `pi-ws-server`).
 *
 * The transport implementation lives in `extensions/pidash/discord-bot.ts` and
 * its `pi-ws-server` bridge lives in `extensions/pidash/discord-ws-hub.ts`.
 * This module stays as the daemon/CLI entry point and the path the npm package
 * has always shipped, so existing installs, imports, and standalone runs work
 * even when the PiDash browser UI is disabled.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DISCORD_BOT_LOCKFILE_NAME,
  readDiscordBotLockfile,
  setupDiscordBot,
  type DiscordBotHandle,
  type SetupDiscordBotOptions,
} from "../extensions/pidash/discord-bot.ts";
import { loadMergedDiscordEnv, resolveDiscordConfig } from "../extensions/pidash/discord-config.ts";
import {
  createWsHubDiscordBridge,
  fetchPiWsJson,
  resolvePiWsHubTarget,
  type FetchPiWsJsonResult,
  type PiWsHubTarget,
  type ResolvePiWsHubTargetOptions,
  type WsHubDiscordBridge,
  type WsHubDiscordBridgeOptions,
} from "../extensions/pidash/discord-ws-hub.ts";
import { isPidAlive } from "../extensions/shared/file-lock.ts";
import { DEFAULT_BIND_ADDRESS } from "../extensions/shared/lan-host.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import { collectUsage, type PidashApiDeps } from "./pidash-api.ts";
import type { ActiveAsyncAgentInfo } from "./pidash-session-state.ts";

export { setupDiscordBot, type DiscordBotHandle, type SetupDiscordBotOptions };
export {
  createWsHubDiscordBridge,
  resolvePiWsHubTarget,
  fetchPiWsJson,
  type FetchPiWsJsonResult,
  type PiWsHubTarget,
  type ResolvePiWsHubTargetOptions,
  type WsHubDiscordBridge,
  type WsHubDiscordBridgeOptions,
};

const log = createLogger("pidash-discord-cli");
const MAX_LOCKFILE_BYTES = 4096;

function readPidashLockPid(lockPath: string): number | null {
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_LOCKFILE_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const pid = Number((parsed as { pid?: unknown }).pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function detectActiveDiscordOwner(
  homeDir: string,
  config: { guildId: string; envFile: string },
): { source: "discord-lock" | "pidash-lock"; pid: number; mode: string; lockPath: string } | null {
  const botLockPath = path.join(homeDir, ".pi", DISCORD_BOT_LOCKFILE_NAME);
  const botLock = readDiscordBotLockfile(botLockPath);
  if (botLock && isPidAlive(botLock.pid)) {
    const sameGuild = Boolean(botLock.guildId && botLock.guildId === config.guildId);
    const sameEnv = Boolean(botLock.envFile && path.resolve(botLock.envFile) === path.resolve(config.envFile));
    if (sameGuild || sameEnv) {
      return { source: "discord-lock", pid: botLock.pid, mode: botLock.mode, lockPath: botLockPath };
    }
  }
  const pidashLockPath = path.join(homeDir, ".pi", "pidash.lock");
  const pidashPid = readPidashLockPid(pidashLockPath);
  if (pidashPid !== null && isPidAlive(pidashPid)) {
    return { source: "pidash-lock", pid: pidashPid, mode: "pidash", lockPath: pidashLockPath };
  }
  return null;
}

export interface StartStandaloneDiscordBotOptions {
  wsUrl?: string;
  wsPort?: number;
  wsBind?: string;
  wsLockfile?: string;
  wsToken?: string;
  bind?: string;
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  reconnect?: boolean;
  allowDuplicate?: boolean;
  wsHub?: WsHubDiscordBridgeOptions | WsHubDiscordBridge | false;
}

export function parseStandaloneDiscordCliArgs(
  argv: readonly string[],
): Pick<StartStandaloneDiscordBotOptions, "wsUrl" | "wsPort" | "wsBind" | "wsLockfile"> {
  const out: Pick<StartStandaloneDiscordBotOptions, "wsUrl" | "wsPort" | "wsBind" | "wsLockfile"> = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ws-url" && i + 1 < argv.length) {
      out.wsUrl = argv[++i];
    } else if (arg.startsWith("--ws-url=")) {
      out.wsUrl = arg.slice("--ws-url=".length);
    } else if (arg === "--ws-port" && i + 1 < argv.length) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) out.wsPort = p;
    } else if (arg.startsWith("--ws-port=")) {
      const p = Number(arg.slice("--ws-port=".length));
      if (Number.isInteger(p) && p >= 1 && p <= 65535) out.wsPort = p;
    } else if (arg === "--ws-bind" && i + 1 < argv.length) {
      out.wsBind = argv[++i];
    } else if (arg.startsWith("--ws-bind=")) {
      out.wsBind = arg.slice("--ws-bind=".length);
    } else if (arg === "--ws-lockfile" && i + 1 < argv.length) {
      out.wsLockfile = argv[++i];
    } else if (arg.startsWith("--ws-lockfile=")) {
      out.wsLockfile = arg.slice("--ws-lockfile=".length);
    }
  }
  return out;
}

export function startStandaloneDiscordBot(opts: StartStandaloneDiscordBotOptions = {}): DiscordBotHandle {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const homeDir = opts.homeDir ?? (env.HOME || os.homedir());
  const emptyPiClients = new Map<string, any>();
  const emptyAsyncAgents: ActiveAsyncAgentInfo[] = [];

  const minimalUsageDeps: PidashApiDeps = {
    getPort: () => 0,
    getBind: () => opts.bind ?? DEFAULT_BIND_ADDRESS,
    getPiClients: () => emptyPiClients,
    getBrowserCount: () => 0,
    getAsyncAgents: () => emptyAsyncAgents,
    defaultCwd: cwd,
    homeDir,
    env,
  };

  const wsHub: WsHubDiscordBridgeOptions | WsHubDiscordBridge | false =
    opts.wsHub !== undefined
      ? opts.wsHub
      : {
          url: opts.wsUrl,
          port: opts.wsPort,
          bind: opts.wsBind,
          lockfilePath: opts.wsLockfile,
          token: opts.wsToken,
          cwd,
          homeDir,
          env,
          reconnect: opts.reconnect,
        };

  const mergedDiscordEnv = loadMergedDiscordEnv(env, homeDir);
  const resolvedDiscord = resolveDiscordConfig(mergedDiscordEnv, homeDir);
  if (resolvedDiscord.ok && !opts.allowDuplicate) {
    const conflict = detectActiveDiscordOwner(homeDir, resolvedDiscord.config);
    if (conflict) {
      const msg =
        `Refusing to start standalone Discord bot: another active Discord bot (${conflict.mode}, pid ${conflict.pid}) ` +
        `already owns this configuration (${conflict.lockPath}). Stop PiDash or the existing bot first to prevent duplicate replies.`;
      log.error("discord_standalone_duplicate_owner", {
        ownerPid: conflict.pid,
        ownerMode: conflict.mode,
        source: conflict.source,
        lockPath: conflict.lockPath,
        guildId: resolvedDiscord.config.guildId,
        hint: "Stop PiDash or the existing Discord bot instance before starting standalone pidash-discord",
      });
      throw new Error(msg);
    }
  }

  log.info("discord_standalone_starting", {
    cwd,
    wsConfigured: wsHub !== false,
    hasWsUrl: Boolean(opts.wsUrl || env.PI_WS_URL),
  });

  return setupDiscordBot({
    bind: opts.bind,
    env,
    homeDir,
    allowDuplicate: opts.allowDuplicate,
    ownerMode: "standalone",
    wsHub,
    getUsage: ({ period }) => collectUsage(minimalUsageDeps, period),
  });
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}

if (isDirectExecution()) {
  const cli = parseStandaloneDiscordCliArgs(process.argv);
  try {
    const handle = startStandaloneDiscordBot(cli);
    const status = handle.getStatus();
    if (!status.enabled) {
      log.info("discord_standalone_disabled", { mode: status.mode });
    } else {
      log.info("discord_standalone_started", { guildId: status.guildId });
    }
  } catch (error) {
    log.error("discord_standalone_aborted", { error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  }
}
