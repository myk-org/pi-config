/**
 * Dedicated pidiff lockfile, PID, port-probe, and spawn-lock module.
 *
 * Owns all per-project `.pi/run/pidiff.{port,pid,spawning}` control files. Zero
 * pi-tui or ExtensionAPI runtime dependencies so `pidiff.ts`,
 * `scripts/pidiff-server.ts`, and unit tests can all import it directly.
 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { checkHealth } from "../shared/daemon-manager.js";
import { isPidAlive, syncSleep } from "../shared/file-lock.js";
import { DEFAULT_BIND_ADDRESS, parseBindAddress } from "../shared/lan-host.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("pidiff");

export const PIDIFF_PORT_FILE = "pidiff.port";
export const PIDIFF_PID_FILE = "pidiff.pid";
export const PIDIFF_SPAWN_LOCK_FILE = "pidiff.spawning";

/** A pid file holds digits and a newline; anything bigger is not one. */
const MAX_PID_FILE_BYTES = 64;

function emitDebug(message: string, onLog?: (msg: string) => void): void {
  log.debug(message);
  onLog?.(message);
}

/** True for a path that exists and is a regular file. Lockfiles are never FIFOs, and reading
 *  one would block the event loop, so every control-file read goes through this. */
function isRegularFile(target: string): boolean {
  try {
    return fs.lstatSync(target).isFile();
  } catch {
    return false;
  }
}

/** Read a positive integer PID from a bounded regular file, or null if absent/invalid. */
function readRegularPidFile(pidFile: string): number | null {
  try {
    const st = fs.lstatSync(pidFile);
    if (!st.isFile()) {
      log.debug("pid_file_not_regular", { pidFile });
      return null;
    }
    // Project-controlled dir: refuse large files rather than reading arbitrary data at startup.
    if (st.size > MAX_PID_FILE_BYTES) {
      log.debug("pid_file_too_large", { pidFile, size: st.size });
      return null;
    }
    const raw = fs.readFileSync(pidFile, "utf-8").trim();
    const pid = /^\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
    if (isNaN(pid) || pid <= 0) {
      log.debug("pid_file_unparseable", { pidFile });
      return null;
    }
    return pid;
  } catch (e: any) {
    log.debug("pid_file_unreadable", { pidFile, error: e?.message });
    return null;
  }
}

// ── Port discovery & probing ────────────────────────────────────────

/** Find a free TCP port by binding to port 0 on `bind` (default `127.0.0.1`). */
export function findFreePort(op = "listen", bind = DEFAULT_BIND_ADDRESS): Promise<number> {
  const host = parseBindAddress(bind) ?? DEFAULT_BIND_ADDRESS;
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, host, () => {
      const addr = srv.address();
      if (typeof addr !== "object" || addr === null) {
        // Unexpected address shape — the port-0 fallback below silently picks
        // an arbitrary port, so leave a diagnostic for operators (Qodo PR #954).
        log.warn("find_free_port_unexpected_address", { op, host, address: String(addr) });
      }
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/** Return true if `port` can be bound on `bind` (default `127.0.0.1`). */
export function isPortFree(port: number, bind = DEFAULT_BIND_ADDRESS): Promise<boolean> {
  const host = parseBindAddress(bind) ?? DEFAULT_BIND_ADDRESS;
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => {
      try { srv.close(); } catch {}
      resolve(false);
    });
    srv.listen(port, host, () => {
      srv.close(() => resolve(true));
    });
  });
}

/** Reuse preferred port if free on `bind`; otherwise allocate a new one. */
export async function resolveSpawnPort(
  preferred: number | null | undefined,
  bind = DEFAULT_BIND_ADDRESS,
): Promise<number> {
  if (!preferred) {
    const port = await findFreePort("listen", bind);
    log.debug(`allocated new port: ${port}`);
    return port;
  }
  if (await isPortFree(preferred, bind)) {
    log.debug(`reusing lockfile port: ${preferred}`);
    return preferred;
  }
  log.debug(`lockfile port ${preferred} in use, allocating new port`);
  const port = await findFreePort("listen", bind);
  log.debug(`allocated new port: ${port}`);
  return port;
}

// ── Lockfile management ─────────────────────────────────────────────

/** Write pidiff port (and optional PID) lockfiles into `lockDir`. */
export function writeLockfile(
  lockDir: string,
  port: number,
  pid: number | null,
  onLog?: (msg: string) => void,
): void {
  try {
    if (!fs.existsSync(lockDir)) fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, PIDIFF_PORT_FILE), String(port), { mode: 0o600 });
    if (pid !== null) fs.writeFileSync(path.join(lockDir, PIDIFF_PID_FILE), String(pid), { mode: 0o600 });
    emitDebug(`lockfile written: port=${port} pid=${pid}`, onLog);
  } catch (e: any) {
    log.warn("write_lockfile_error", { lockDir, error: e?.message });
    onLog?.(`writeLockfile error: ${e.message}`);
  }
}

/** Read port and optional PID from lockfile in `lockDir`. Returns null when absent/invalid. */
export function readLockfile(lockDir: string): { port: number; pid: number | null } | null {
  try {
    const portFile = path.join(lockDir, PIDIFF_PORT_FILE);
    // Only a regular file is a lockfile: reading a FIFO here would block the event loop.
    if (!isRegularFile(portFile)) return null;
    const port = parseInt(fs.readFileSync(portFile, "utf-8").trim(), 10);
    if (isNaN(port)) return null;
    let pid: number | null = null;
    const pidFile = path.join(lockDir, PIDIFF_PID_FILE);
    if (isRegularFile(pidFile)) {
      pid = parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10);
      if (isNaN(pid)) pid = null;
    }
    return { port, pid };
  } catch (e: any) {
    log.debug("readLockfile error: %s", e?.message);
    return null;
  }
}

/** First lockfile port (in `dirs` order) whose daemon answers /api/health, or
 *  null. Ports in `skipPorts` or already probed in an earlier dir are skipped
 *  so dead ports are never probed twice. */
export async function findLiveLockfile(
  dirs: string[],
  skipPorts?: ReadonlySet<number>,
  probe: (port: number) => Promise<boolean> = checkHealth,
): Promise<number | null> {
  const probed = new Set<number>(skipPorts);
  for (const dir of dirs) {
    if (!dir) continue;
    const lock = readLockfile(dir);
    if (!lock || probed.has(lock.port)) continue;
    probed.add(lock.port);
    if (await probe(lock.port)) return lock.port;
  }
  return null;
}

/** Port of a pidiff daemon that answers /api/health, or null. `preferred` (this
 *  session's known port) is probed first; otherwise `.pi/run` lockfile is probed. */
export async function findRunningPidiffPort(
  lockDir: string,
  preferred = 0,
  probe: (port: number) => Promise<boolean> = checkHealth,
): Promise<number | null> {
  if (preferred && await probe(preferred)) return preferred;
  const skipPorts = preferred ? new Set([preferred]) : undefined;
  return findLiveLockfile([lockDir], skipPorts, probe);
}

/** Clean up lockfiles in `lockDir`. */
export function removeLockfile(lockDir: string, onLog?: (msg: string) => void): void {
  try {
    if (!lockDir) return;
    const portFile = path.join(lockDir, PIDIFF_PORT_FILE);
    const pidFile = path.join(lockDir, PIDIFF_PID_FILE);
    if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
    if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
    emitDebug("lockfiles removed", onLog);
  } catch (e: any) {
    log.warn("remove_lockfile_error", { lockDir, error: e?.message });
    onLog?.(`removeLockfile error: ${e.message}`);
  }
}

// ── PID lifecycle & daemon termination ──────────────────────────────

/** Kill a pidiff daemon by its stored PID. Returns true if killed. */
export function killDaemonByPid(
  pidFile: string,
  onLog?: (msg: string) => void,
): boolean {
  try {
    if (!isRegularFile(pidFile)) return false;
    const pid = parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10);
    if (isNaN(pid) || pid <= 0) {
      emitDebug(`invalid PID in ${pidFile}`, onLog);
      return false;
    }
    try {
      process.kill(pid, 0);
    } catch {
      emitDebug(`PID ${pid} not running`, onLog);
      fs.unlinkSync(pidFile);
      return false;
    }
    // Verify PID belongs to a pidiff-server to avoid killing unrelated processes
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
      if (!cmdline.includes("pidiff-server")) {
        emitDebug(`PID ${pid} is not a pidiff-server process — skipping kill`, onLog);
        fs.unlinkSync(pidFile);
        return false;
      }
    } catch { /* /proc not available (non-Linux) — proceed with kill */ }
    process.kill(pid, "SIGTERM");
    log.info("killed_pidiff_daemon", { pid });
    onLog?.(`killed daemon PID ${pid}`);
    // Wait briefly for process to exit without spawning shell processes
    for (let i = 0; i < 10; i++) {
      try { process.kill(pid, 0); } catch { break; }
      syncSleep(100);
    }
    // Force kill if still alive
    try { process.kill(pid, "SIGKILL"); } catch {}
    try { fs.unlinkSync(pidFile); } catch {}
    return true;
  } catch (e: any) {
    log.warn("kill_daemon_by_pid_error", { pidFile, error: e?.message });
    onLog?.(`killDaemonByPid error: ${e.message}`);
    return false;
  }
}

/** Stop any running pidiff daemon in `.pi/run` and remove its lockfiles. */
export function stopPidiffDaemon(
  lockDir: string,
  onLog?: (msg: string) => void,
): void {
  if (!lockDir) return;
  const pidFile = path.join(lockDir, PIDIFF_PID_FILE);
  killDaemonByPid(pidFile, onLog);
  removeLockfile(lockDir, onLog);
}

/** Write the server PID file into `<projectCwd>/.pi/run/pidiff.pid` and return
 *  an exit cleanup callback that unlinks the file if it still belongs to `pid`.
 *  Used by `scripts/pidiff-server.ts`. */
export function registerServerPidFile(
  projectCwd: string,
  onLog?: (msg: string) => void,
  pid = process.pid,
): () => void {
  if (!projectCwd) return () => {};
  const runDir = path.join(projectCwd, ".pi", "run");
  const pidFile = path.join(runDir, PIDIFF_PID_FILE);
  try {
    if (!fs.existsSync(runDir)) fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(pidFile, String(pid), { mode: 0o600 });
    log.info("server_pid_file_written", { pidFile, pid });
    onLog?.(`PID file written: ${pidFile} (PID ${pid})`);
  } catch (e: any) {
    log.warn("server_pid_file_write_error", { pidFile, error: e?.message });
    onLog?.(`PID file write error: ${e.message}`);
    return () => {};
  }

  return () => {
    try {
      const owner = readRegularPidFile(pidFile);
      if (owner !== null && owner !== pid && isPidAlive(owner)) return;
      fs.unlinkSync(pidFile);
    } catch {}
  };
}

// ── Concurrent-spawn lock ───────────────────────────────────────────

/** Take the spawn lock in every existing dir in `dirs`, or none of them.
 *  A missing dir means no lockfile can be there — not contention — so missing
 *  dirs are skipped without creating them. */
export function acquireSpawnLocks(dirs: string[]): { held: string[]; contended: string | null } {
  const held: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    const file = path.join(dir, PIDIFF_SPAWN_LOCK_FILE);
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      held.push(file);
    } catch (e: any) {
      // ENOENT: dir missing (or removed under us) — nobody can hold a lock there.
      if (e?.code === "ENOENT") continue;
      releaseSpawnLocks(held);
      return { held: [], contended: file };
    }
  }
  return { held, contended: null };
}

/** Release every lock `acquireSpawnLocks` took. Best effort. */
export function releaseSpawnLocks(held: string[]): void {
  for (const file of held) {
    try { fs.unlinkSync(file); } catch {}
  }
}

/** Evaluate a stale spawn lockfile and decide the recovery action. */
export function evaluateSpawnLock(
  lockPath: string,
  staleTimeoutMs: number,
): { action: "wait" | "recover" | "recover_pid_reuse"; reason: string } {
  log.debug("evaluate_spawn_lock", "lockPath", lockPath, "staleTimeoutMs", staleTimeoutMs);
  const effectiveTimeout = Math.max(staleTimeoutMs, 1000); // Floor at 1s to prevent thrashing
  let result: { action: "wait" | "recover" | "recover_pid_reuse"; reason: string };

  try {
    const content = fs.readFileSync(lockPath, "utf-8").trim();
    const spawnerPid = /^\d+$/.test(content) ? parseInt(content, 10) : NaN;

    if (!spawnerPid || isNaN(spawnerPid)) {
      const lockAge = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (lockAge > effectiveTimeout) {
        result = { action: "recover", reason: `no valid PID, age ${Math.round(lockAge / 1000)}s > timeout` };
      } else {
        result = { action: "wait", reason: "no valid PID but lock is young" };
      }
    } else if (!isPidAlive(spawnerPid)) {
      result = { action: "recover", reason: `PID ${spawnerPid} is dead` };
    } else {
      // PID alive — check for PID reuse (lock age > timeout)
      const lockAge = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (lockAge > effectiveTimeout) {
        result = {
          action: "recover_pid_reuse",
          reason: `PID ${spawnerPid} alive but lock age ${Math.round(lockAge / 1000)}s > timeout (likely PID reuse)`,
        };
      } else {
        result = {
          action: "wait",
          reason: `PID ${spawnerPid} alive, lock age ${Math.round(lockAge / 1000)}s within threshold`,
        };
      }
    }
  } catch {
    result = { action: "recover", reason: "cannot read/stat lockfile" };
  }

  log.debug("evaluate_spawn_lock", result.action, result.reason);
  return result;
}
