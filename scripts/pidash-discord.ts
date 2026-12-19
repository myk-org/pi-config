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
  setupDiscordBot,
  type DiscordBotHandle,
  type SetupDiscordBotOptions,
} from "../extensions/pidash/discord-bot.ts";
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

  log.info("discord_standalone_starting", {
    cwd,
    wsConfigured: wsHub !== false,
    hasWsUrl: Boolean(opts.wsUrl || env.PI_WS_URL),
  });

  return setupDiscordBot({
    bind: opts.bind,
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
  const handle = startStandaloneDiscordBot(cli);
  const status = handle.getStatus();
  if (!status.enabled) {
    log.info("discord_standalone_disabled", { mode: status.mode });
  } else {
    log.info("discord_standalone_started", { guildId: status.guildId });
  }
}
