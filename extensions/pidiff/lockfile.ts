/** `~/.pi/pidiff-server.lock`: where the one pidiff server of this machine runs. The Status Page reads it too. */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPidAlive } from "../shared/file-lock.js";
import { parseBindAddress } from "../shared/lan-host.js";
import { createLogger } from "../shared/logger.js";
import { stopThroughService } from "../shared/user-service.js";

const log = createLogger("pidiff");

/** A real lock file is far smaller. */
const MAX_LOCK_BYTES = 4096;
const STOP_WAIT_MS = 2_000;
const STOP_POLL_MS = 100;

export interface PidiffLock {
  pid: number;
  port: number;
  bind: string;
}

export const pidiffLockPath = (): string => path.join(os.homedir(), ".pi", "pidiff-server.lock");

/** Exists after `/pidiff stop`, until the next start. */
export const pidiffStoppedPath = (): string => path.join(os.homedir(), ".pi", "run", "pidiff.stopped");

function readSmallFile(file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= MAX_LOCK_BYTES ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/** The entry of a server that still runs, else null. */
export function readPidiffLock(file = pidiffLockPath()): PidiffLock | null {
  try {
    const { pid, port, bind } = JSON.parse(readSmallFile(file) ?? "null") ?? {};
    const address = parseBindAddress(bind);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || !address) return null;
    return isPidAlive(pid) ? { pid, port, bind: address } : null;
  } catch {
    return null;
  }
}

/** Writes the entry of this server. The returned function removes it, unless another server has replaced it. */
export function writePidiffLock(lock: PidiffLock, file = pidiffLockPath()): () => void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = `${file}.${lock.pid}`;
  fs.writeFileSync(next, JSON.stringify(lock), { mode: 0o600 });
  fs.renameSync(next, file);
  return () => {
    if (readPidiffLock(file)?.pid === lock.pid) fs.rmSync(file, { force: true });
  };
}

/** The number of an ended process can belong to another program by now. */
function isPidiffServer(pid: number): boolean {
  try {
    const command = process.platform === "linux"
      ? fs.readFileSync(`/proc/${pid}/cmdline`, "utf8")
      : execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: STOP_WAIT_MS });
    return command.includes("pidiff-server");
  } catch {
    return false;
  }
}

async function stopProcess(pid: number): Promise<void> {
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(pid, name);
    } catch {}
  };
  signal("SIGTERM");
  for (let waited = 0; waited < STOP_WAIT_MS && isPidAlive(pid); waited += STOP_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
  }
  if (isPidAlive(pid)) signal("SIGKILL");
  log.info("pidiff_server_stopped", { pid });
}

/** Stops the server of this machine and waits for its end. */
export async function stopPidiffServer(): Promise<void> {
  const pid = readPidiffLock()?.pid;
  stopThroughService("pidiff", pid);
  if (pid && isPidiffServer(pid)) await stopProcess(pid);
}

/** Before 8.23 every project had a server of its own, recorded in `<project>/.pi/run`. Nothing else ends it now. */
export async function stopOldProjectServer(projectDir: string): Promise<void> {
  const files = ["pidiff.pid", "pidiff.port", "pidiff.spawning"].map((name) => path.join(projectDir, ".pi", "run", name));
  const pid = Number(readSmallFile(files[0]));
  if (Number.isInteger(pid) && pid > 0 && isPidiffServer(pid)) await stopProcess(pid);
  for (const file of files) fs.rmSync(file, { force: true });
}
