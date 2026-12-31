/**
 * PiDash, PiDiff and the Status Page as children of the hub. The hub starts them, starts a crashed one again,
 * and stops them when it ends. They listen on the hub's address and have only a port of their own.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearSettingsCache, getSetting } from "../../extensions/orchestrator/project-settings.ts";
import { isPidAlive } from "../../extensions/shared/file-lock.ts";
import { findJitiPath } from "../../extensions/shared/find-jiti.ts";
import { createLogger } from "../../extensions/shared/logger.ts";
import { resolvePackageRoot } from "../../extensions/shared/package-root.ts";
import { JITI_ENV, WEB_SERVERS, type WebServerAction, type WebServerName, type WebServerStates } from "../../extensions/shared/web-servers.ts";

const log = createLogger("web-servers");

const FIRST_RESTART_MS = 1_000;
const MAX_RESTART_MS = 60_000;
/** A server that ran this long did not fail at its start. */
const STABLE_MS = 60_000;
const STOP_WAIT_MS = 4_000;
const STOP_POLL_MS = 100;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

const SCRIPTS: Record<WebServerName, string> = {
  pidash: "scripts/pidash-server.ts",
  pidiff: "scripts/pidiff-server.ts",
  statuspage: "scripts/statuspage/statuspage_server.py",
};

export interface HubAddress {
  port: number;
  bind: string;
}

type Child = Pick<ChildProcess, "pid" | "kill" | "once">;

export interface WebServersDeps {
  portOf: (name: WebServerName) => number;
  spawnServer: (name: WebServerName, port: number, hub: HubAddress) => Child;
  /** Ends servers of this user that were started without this hub. */
  stopLeftovers: (name: WebServerName, port: number) => Promise<void>;
  /** `/pidash stop` lasts until the next start by the user, also over a restart of the hub. */
  isTurnedOff: (name: WebServerName) => boolean;
  setTurnedOff: (name: WebServerName, off: boolean) => void;
  now: () => number;
}

interface Entry {
  child: Child | null;
  ended: Promise<void>;
  port: number;
  startedAt: number;
  failures: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Actions of one server run one after the other. */
  queue: Promise<void>;
}

export interface WebServers {
  startAll: () => Promise<void>;
  run: (name: WebServerName, action: WebServerAction, opts?: { remember?: boolean }) => Promise<void>;
  states: () => WebServerStates;
  stopAll: () => Promise<void>;
}

export function createWebServers(hub: HubAddress, deps: WebServersDeps = realDeps()): WebServers {
  let closing = false;
  const entries = new Map<WebServerName, Entry>(
    WEB_SERVERS.map(({ name }) => [name, { child: null, ended: Promise.resolve(), port: 0, startedAt: 0, failures: 0, timer: null, queue: Promise.resolve() }]),
  );

  const cancelRestart = (entry: Entry): void => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  };

  function enqueue(name: WebServerName, work: (entry: Entry) => Promise<void>): Promise<void> {
    const entry = entries.get(name)!;
    const result = entry.queue.then(() => work(entry));
    entry.queue = result.catch(() => {});
    return result;
  }

  function scheduleRestart(name: WebServerName, entry: Entry): void {
    if (closing) return;
    cancelRestart(entry);
    entry.failures = deps.now() - entry.startedAt >= STABLE_MS ? 1 : entry.failures + 1;
    const delayMs = Math.min(FIRST_RESTART_MS * 2 ** (entry.failures - 1), MAX_RESTART_MS);
    log.warn("web_server_restart_scheduled", { name, failures: entry.failures, delayMs });
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void enqueue(name, (current) => start(name, current)).catch((error) => log.error("web_server_restart_failed", { name, error: String(error) }));
    }, delayMs);
    entry.timer.unref?.();
  }

  async function start(name: WebServerName, entry: Entry): Promise<void> {
    if (closing || entry.child) return;
    cancelRestart(entry);
    entry.port = deps.portOf(name);
    entry.startedAt = deps.now();
    try {
      await deps.stopLeftovers(name, entry.port);
      if (closing) return;
      const child = deps.spawnServer(name, entry.port, hub);
      entry.child = child;
      entry.ended = new Promise((resolve) => {
        const end = (reason: Record<string, unknown>): void => {
          resolve();
          if (entry.child !== child) return;
          entry.child = null;
          log.warn("web_server_ended", { name, ...reason });
          scheduleRestart(name, entry);
        };
        child.once("error", (error: Error) => end({ error: error.message }));
        child.once("exit", (code: number | null, signal: string | null) => end({ code, signal }));
      });
      log.info("web_server_started", { name, port: entry.port, bind: hub.bind, pid: child.pid });
    } catch (error) {
      scheduleRestart(name, entry);
      throw error;
    }
  }

  async function stop(name: WebServerName, entry: Entry): Promise<void> {
    cancelRestart(entry);
    entry.failures = 0;
    const { child } = entry;
    if (!child) return;
    // Before the signal, so that its end does not count as a crash.
    entry.child = null;
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), STOP_WAIT_MS);
    await entry.ended;
    clearTimeout(kill);
    log.info("web_server_stopped", { name });
  }

  return {
    async startAll() {
      await Promise.all(WEB_SERVERS.map(({ name }) => {
        if (deps.isTurnedOff(name)) return undefined;
        return enqueue(name, (entry) => start(name, entry)).catch((error) => log.error("web_server_start_failed", { name, error: String(error) }));
      }));
    },
    run: (name, action, { remember = true } = {}) =>
      enqueue(name, async (entry) => {
        if (action === "stop") {
          if (remember) deps.setTurnedOff(name, true);
          return stop(name, entry);
        }
        if (action === "restart") {
          // A changed setting does not turn on what the user has turned off.
          if (!remember && deps.isTurnedOff(name)) return;
          await stop(name, entry);
        }
        deps.setTurnedOff(name, false);
        await start(name, entry);
      }),
    states: () =>
      Object.fromEntries(WEB_SERVERS.map(({ name }) => {
        const entry = entries.get(name)!;
        const state = entry.child ? "running" : deps.isTurnedOff(name) ? "stopped" : "restarting";
        return [name, { state, port: entry.port || deps.portOf(name), pid: entry.child?.pid ?? null }];
      })) as WebServerStates,
    async stopAll() {
      closing = true;
      await Promise.all(WEB_SERVERS.map(({ name }) => enqueue(name, (entry) => stop(name, entry))));
    },
  };
}

function realDeps(): WebServersDeps {
  const piDir = path.join(os.homedir(), ".pi");
  const root = resolvePackageRoot(import.meta.url);
  const marker = (name: WebServerName): string => path.join(piDir, "run", `${name}.stopped`);

  function readLockPid(name: WebServerName): number {
    try {
      return Number(JSON.parse(fs.readFileSync(path.join(piDir, `${name}-server.lock`), "utf8"))?.pid) || 0;
    } catch {
      return 0;
    }
  }

  return {
    portOf(name) {
      // A restart follows a changed port at once, and the cache still has the old one.
      clearSettingsCache();
      return Number(getSetting(os.homedir(), `${name}_port`));
    },
    now: () => Date.now(),
    isTurnedOff: (name) => fs.existsSync(marker(name)),
    setTurnedOff(name, off) {
      if (!off) return fs.rmSync(marker(name), { force: true });
      fs.mkdirSync(path.dirname(marker(name)), { recursive: true });
      fs.writeFileSync(marker(name), "");
    },
    async stopLeftovers(name, port) {
      const pids = new Set([readLockPid(name), ...pidsOnPort(port)]);
      for (const pid of pids) if (pid > 0 && isOwnServer(pid, SCRIPTS[name])) await stopPid(name, pid);
    },
    spawnServer(name, port, hub) {
      const script = path.join(root, SCRIPTS[name]);
      const env = { ...process.env, PI_WS_PORT: String(hub.port), PI_WS_BIND: hub.bind, [`PI_${name.toUpperCase()}_PORT`]: String(port) };
      let command = [process.execPath, "", script];
      if (name === "statuspage") {
        command = ["python3", script, "--hub", "--port", String(port), "--bind", hub.bind, "--lockfile", path.join(piDir, "statuspage-server.lock")];
      } else {
        const given = process.env[JITI_ENV];
        const jiti = given && fs.existsSync(given) ? given : findJitiPath();
        if (!jiti) throw new Error("jiti-cli.mjs was not found");
        command[1] = jiti;
      }
      const logFile = path.join(piDir, WEB_SERVERS.find((server) => server.name === name)!.logFile);
      const size = fs.statSync(logFile, { throwIfNoEntry: false })?.size ?? 0;
      const output = fs.openSync(logFile, size > MAX_LOG_BYTES ? "w" : "a", 0o600);
      try {
        return spawn(command[0], command.slice(1), { env, stdio: ["ignore", output, output] });
      } finally {
        fs.closeSync(output);
      }
    },
  };
}

/** The processes that listen on a port. PiDash up to 8.23 has no lock file and does not report its process number. */
function pidsOnPort(port: number): number[] {
  try {
    if (process.platform !== "linux") {
      return execFileSync("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8", timeout: STOP_WAIT_MS }).split("\n").map(Number);
    }
    const tables = ["/proc/net/tcp", "/proc/net/tcp6"].filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, "utf8"));
    const sockets = listeningSockets(tables.join("\n"), port);
    if (sockets.size === 0) return [];
    return fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry) && holdsSocket(entry, sockets)).map(Number);
  } catch {
    // Without lsof, or when nothing listens there.
    return [];
  }
}

/** The sockets in `/proc/net/tcp` that listen on a port. */
export function listeningSockets(table: string, port: number): Set<string> {
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const rows = table.split("\n").map((line) => line.trim().split(/\s+/));
  return new Set(rows.filter((row) => row[1]?.endsWith(suffix) && row[3] === "0A").map((row) => `socket:[${row[9]}]`));
}

function holdsSocket(pid: string, sockets: Set<string>): boolean {
  try {
    return fs.readdirSync(`/proc/${pid}/fd`).some((fd) => {
      try {
        return sockets.has(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
      } catch {
        return false;
      }
    });
  } catch {
    // Of another user, or gone.
    return false;
  }
}

/** An old process number can belong to another program, and a server with another home folder is not ours. */
function isOwnServer(pid: number, script: string): boolean {
  try {
    if (process.platform !== "linux") {
      // -E adds the variables after the command.
      const text = execFileSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: STOP_WAIT_MS });
      return text.includes(script) && `${text.trim()} `.includes(` HOME=${process.env.HOME} `);
    }
    if (!fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(script)) return false;
    return fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${process.env.HOME}`);
  } catch {
    return false;
  }
}

async function stopPid(name: WebServerName, pid: number): Promise<void> {
  const signal = (value: NodeJS.Signals): void => {
    try {
      process.kill(pid, value);
    } catch {}
  };
  signal("SIGTERM");
  for (let waited = 0; waited < STOP_WAIT_MS && isPidAlive(pid); waited += STOP_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
  }
  if (isPidAlive(pid)) signal("SIGKILL");
  log.info("web_server_leftover_stopped", { name, pid });
}
