/**
 * Reload-safe TypeScript Podman COMS peer helpers for Pi extensions and PiDash API.
 *
 * Why this module is TypeScript instead of importing `scripts/podman-peer-image.mjs`:
 * Pi's `/reload` reloads `.ts` extensions through jiti (`moduleCache: false`), whereas
 * static `.mjs` imports resolve through Node's native ESM loader whose cache is immutable
 * for the process lifetime (#1568). Any new export or logic change deployed to a `.mjs`
 * file causes `TypeError: ... is not a function` or stale execution after `/reload` until
 * Pi restarts. Keeping extension-imported helpers in `.ts` guarantees fresh evaluation on
 * every `/reload`, while standalone plain-Node scripts (`scripts/coms-peer-supervisor.mjs`
 * and background `node scripts/podman-peer-image.mjs build ...` workers) run in fresh
 * child processes with zero TypeScript dependency.
 *
 * Parity with `scripts/podman-peer-image.mjs` is enforced by
 * `tests/node/coms/podman-reload-safety.test.ts`.
 *
 * Standalone-daemon safe: zero imports from `@earendil-works/*` or `typebox`.
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getPiLogsDir } from "../shared/file-logger.js";
import { createLogger, type Logger } from "../shared/logger.js";
import { MIN_PI_VERSION } from "../shared/pi-version.js";
import type * as PodmanPeerSpecModule from "../shared/podman-peer-spec.cjs";
import type { HostGitIdentity, PodmanRunArgsOptions, StagedQodoAuthFile } from "../shared/podman-peer-spec.cjs";

// Evict CJS require cache on every evaluation so Pi's jiti `/reload` always picks up fresh edits
// to `podman-peer-spec.cjs`, while plain Node under `node_modules/` loads it natively without
// hitting `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` (#1568, #1958).
const _specRequire = createRequire(import.meta.url);
const _specPath = _specRequire.resolve("../shared/podman-peer-spec.cjs");
delete _specRequire.cache[_specPath];
const {
  BUNDLED_CONTAINER_PACKAGES,
  CONTAINER_AGENT_DIR,
  CONTAINER_ENTRYPOINT_PATH,
  CONTAINER_GLOBAL_GITIGNORE_PATH,
  CONTAINER_HOST_QODO_DIR,
  CONTAINER_PI_CONFIG_DIR,
  DEFAULT_PASSTHROUGH_ENV_KEYS,
  DEFAULT_PIDS_LIMIT,
  DEFAULT_PODMAN_CPUS,
  DEFAULT_PODMAN_MEMORY,
  HOST_QODO_ALLOWLIST_FILES,
  MAX_PODMAN_CPUS,
  MAX_PODMAN_PIDS_LIMIT,
  MIN_PODMAN_CPUS,
  MIN_PODMAN_PIDS_LIMIT,
  PROVIDER_ENV_PASSTHROUGH_MAP,
  VALID_PEER_CONTAINER_RE,
  buildContainerSettingsJson,
  buildPeerContainerName,
  buildPodmanRunArgs,
  collectHostQodoAuthFiles,
  collectPodmanPassthroughEnvEntries,
  readCodexPeerLogin,
  formatGitconfigSeed,
  isMountableHostGlobalGitignore,
  isValidPeerContainerName,
  isValidPeerModelToken,
  normalizePodmanResources,
  resolveHostGitIdentity,
  resolveHostGlobalGitignore,
  resolveProviderPassthroughEnvKeys,
  rewriteRemotePodmanSettingsJson,
  sanitizeContainerToken,
  validatePodmanMemory,
} = _specRequire(_specPath) as typeof PodmanPeerSpecModule;
import {
  DEFAULT_BASE_IMAGE,
  IMAGE_REPO,
  buildPeerImageTag,
  clearCachedHostPiVersion,
  compareSemver,
  computePeerImageHash,
  detectHostPiVersionAsync,
  detectHostPiVersionSync,
  isPodmanAvailableAsync,
  listCachedPeerImageTagsAsync,
  parsePeerImageLines,
  parseSemver,
  podmanImageExistsAsync,
  resolvePackageRoot,
  resolveTargetPeerImageAsync,
  resolveTargetPeerImageSync,
  tryResolveTargetPeerImageSync,
  validateBaseImage,
  type PodmanImageTargetOptions,
  type TargetPeerImage,
} from "../shared/podman-image-target.js";

const execFileAsync = promisify(execFile);
const sessionLog = createLogger("podman-peer");
const LOG_LEVEL_ORDER: Record<string, number> = { off: -1, debug: 0, info: 1, warn: 2, error: 3 };

function formatBuildLogLine(level: "debug" | "info" | "warn" | "error", args: unknown[]): string {
  const formatted = args
    .map((value) => {
      if (typeof value === "string") return value;
      try { return JSON.stringify(value); } catch { return String(value); }
    })
    .join(" ")
    .replace(/\r\n|\r|\n/g, "\\n");
  return `${new Date().toISOString()} [${level}] [podman-peer] ${formatted}\n`;
}

/**
 * Dual-sink logger for parent-side Podman build events: forwards to the session
 * `createLogger("podman-peer")` AND appends to the resolved build `logPath`
 * advertised to users by `coms_peer_spawn` (matching `scripts/podman-peer-image.mjs`).
 */
function createPodmanBuildLogger(logPath: string): PodmanImageLogger {
  const levelName = (process.env.PI_LOG_COMS || process.env.PI_LOG_LEVEL || "info").toLowerCase();
  const minimum = LOG_LEVEL_ORDER[levelName] ?? LOG_LEVEL_ORDER.info!;
  const appendToBuildLog = (level: "debug" | "info" | "warn" | "error", args: unknown[]): void => {
    if (minimum < 0 || (LOG_LEVEL_ORDER[level] ?? 1) < minimum) return;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(logPath, formatBuildLogLine(level, args), { mode: 0o600 });
    } catch {
      // Logging must never break build status or spawn control flow.
    }
  };
  return {
    debug: (...args: unknown[]) => {
      sessionLog.debug(...args);
      appendToBuildLog("debug", args);
    },
    info: (...args: unknown[]) => {
      sessionLog.info(...args);
      appendToBuildLog("info", args);
    },
    warn: (...args: unknown[]) => {
      sessionLog.warn(...args);
      appendToBuildLog("warn", args);
    },
    error: (...args: unknown[]) => {
      sessionLog.error(...args);
      appendToBuildLog("error", args);
    },
  };
}

export {
  DEFAULT_BASE_IMAGE,
  IMAGE_REPO,
  MIN_PI_VERSION,
  buildPeerImageTag,
  clearCachedHostPiVersion,
  compareSemver,
  computePeerImageHash,
  detectHostPiVersionAsync,
  detectHostPiVersionSync,
  isPodmanAvailableAsync,
  listCachedPeerImageTagsAsync,
  parsePeerImageLines,
  parseSemver,
  podmanImageExistsAsync,
  resolvePackageRoot,
  resolveTargetPeerImageAsync,
  resolveTargetPeerImageSync,
  tryResolveTargetPeerImageSync,
  validateBaseImage,
  type PodmanImageTargetOptions,
  type TargetPeerImage,
  BUNDLED_CONTAINER_PACKAGES,
  CONTAINER_AGENT_DIR,
  CONTAINER_ENTRYPOINT_PATH,
  CONTAINER_GLOBAL_GITIGNORE_PATH,
  CONTAINER_HOST_QODO_DIR,
  CONTAINER_PI_CONFIG_DIR,
  DEFAULT_PASSTHROUGH_ENV_KEYS,
  DEFAULT_PIDS_LIMIT,
  DEFAULT_PODMAN_CPUS,
  DEFAULT_PODMAN_MEMORY,
  HOST_QODO_ALLOWLIST_FILES,
  MAX_PODMAN_CPUS,
  MAX_PODMAN_PIDS_LIMIT,
  MIN_PODMAN_CPUS,
  MIN_PODMAN_PIDS_LIMIT,
  PROVIDER_ENV_PASSTHROUGH_MAP,
  VALID_PEER_CONTAINER_RE,
  buildContainerSettingsJson,
  buildPeerContainerName,
  buildPodmanRunArgs,
  collectHostQodoAuthFiles,
  collectPodmanPassthroughEnvEntries,
  readCodexPeerLogin,
  formatGitconfigSeed,
  isMountableHostGlobalGitignore,
  isValidPeerContainerName,
  isValidPeerModelToken,
  normalizePodmanResources,
  resolveHostGitIdentity,
  resolveHostGlobalGitignore,
  resolveProviderPassthroughEnvKeys,
  rewriteRemotePodmanSettingsJson,
  sanitizeContainerToken,
  validatePodmanMemory,
  type HostGitIdentity,
  type PodmanRunArgsOptions,
  type StagedQodoAuthFile,
};

export interface BuildPaths {
  lockPath: string;
  statusPath: string;
  logPath: string;
}

export interface BuildStatusSnapshot {
  state: "idle" | "building" | "ready" | "error";
  targetTag: string | null;
  pid?: number | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
  logPath: string;
}

export interface BackgroundBuildResult {
  status: "ready" | "building" | "error";
  targetTag: string | null;
  logPath: string;
  pid?: number | null;
  error?: string;
}

export interface ResolveImageForSpawnResult {
  action: "run" | "building" | "error";
  imageTag: string | null;
  targetTag: string | null;
  usingFallback: boolean;
  logPath: string;
  pid?: number | null;
  error?: string;
}

export type PodmanImageLogger = Pick<Logger, "debug" | "info" | "warn" | "error">;

export interface PodmanImageBuildOptions {
  homeDir?: string;
  lockPath?: string;
  statusPath?: string;
  logPath?: string;
  baseImage?: string;
  /** Only an older image with this label may stand in while the current one is built. */
  fallbackLabel?: string;
  piVersion?: string;
  minVersion?: string;
  packageRoot?: string;
  containerfilePath?: string;
  installPyPath?: string;
  installSourcesPath?: string;
  containerfileContent?: string;
  installPyContent?: string;
  installSourcesContent?: string;
  builderScriptPath?: string;
  execFile?: (...args: any[]) => Promise<any>;
  spawn?: typeof spawn;
  pidAliveFn?: (pid: number) => boolean;
  logger?: PodmanImageLogger;
}

export function resolveDefaultBuildPaths(homeDir?: string): BuildPaths {
  const resolvedHome = homeDir ?? os.homedir();
  const logPath =
    homeDir === undefined
      ? path.join(getPiLogsDir(), "coms", "podman-build.log")
      : path.join(homeDir, ".pi", "logs", "coms", "podman-build.log");
  return {
    lockPath: path.join(resolvedHome, ".pi", "run", "podman-peer-build.lock"),
    statusPath: path.join(resolvedHome, ".pi", "run", "podman-peer-build.status.json"),
    logPath,
  };
}

export function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function writeJsonAtomic(filePath: string, data: unknown, mode: number = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmpPath, filePath);
}

export function readBuildLock(lockPath: string): Record<string, any> | null {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as Record<string, any>;
  } catch {
    return null;
  }
}

export function isBuildLockActive(
  lockPath: string,
  pidAliveFn: (pid: number) => boolean = isPidAlive,
): { active: boolean; owner: Record<string, any> | null } {
  if (!fs.existsSync(lockPath)) return { active: false, owner: null };
  const owner = readBuildLock(lockPath);
  if (owner && Number.isInteger(owner.pid) && pidAliveFn(owner.pid)) {
    return { active: true, owner };
  }
  try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  return { active: false, owner: null };
}

export function readBuildStatus(opts: {
  homeDir?: string;
  lockPath?: string;
  statusPath?: string;
  logPath?: string;
  pidAliveFn?: (pid: number) => boolean;
} = {}): BuildStatusSnapshot {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const lockPath = opts.lockPath ?? defaults.lockPath;
  const statusPath = opts.statusPath ?? defaults.statusPath;
  const logPath = opts.logPath ?? defaults.logPath;
  const pidAliveFn = opts.pidAliveFn ?? isPidAlive;

  const lock = isBuildLockActive(lockPath, pidAliveFn);
  let persisted: Record<string, any> | null = null;
  try {
    persisted = JSON.parse(fs.readFileSync(statusPath, "utf8")) as Record<string, any>;
  } catch {
    persisted = null;
  }

  if (lock.active) {
    return {
      state: "building",
      targetTag: lock.owner?.targetTag ?? persisted?.targetTag ?? null,
      pid: lock.owner?.pid ?? null,
      startedAt: lock.owner?.startedAt ?? persisted?.startedAt ?? null,
      logPath: lock.owner?.logPath ?? logPath,
    };
  }

  if (persisted && (persisted.state === "ready" || persisted.state === "error")) {
    return {
      state: persisted.state,
      targetTag: persisted.targetTag ?? null,
      finishedAt: persisted.finishedAt ?? null,
      error: persisted.error ?? null,
      logPath: persisted.logPath ?? logPath,
    };
  }

  return { state: "idle", targetTag: null, logPath };
}

function spawnBuildWorker(
  opts: PodmanImageBuildOptions,
  target: TargetPeerImage,
  lockPath: string,
  statusPath: string,
  logPath: string,
  log: PodmanImageLogger,
): BackgroundBuildResult {
  const spawnFn = opts.spawn ?? spawn;
  const defaultPkgRoot = resolvePackageRoot();
  const scriptPath = opts.builderScriptPath ?? path.join(defaultPkgRoot, "scripts", "podman-peer-image.mjs");
  const attemptId = randomBytes(8).toString("hex");
  const startedAt = new Date().toISOString();

  // Write initial `building` status BEFORE spawning the worker so a fast worker finishing
  // immediately with `ready`/`error` can never be overwritten by the parent.
  writeJsonAtomic(statusPath, {
    state: "building",
    attemptId,
    targetTag: target.tag,
    startedAt,
    logPath,
  });

  const workerArgs = [
    scriptPath,
    "build",
    "--base-image", target.baseImage,
    "--pi-version", target.piVersion,
    "--target-tag", target.tag,
    "--lock-path", lockPath,
    "--status-path", statusPath,
    "--log-path", logPath,
    "--package-root", opts.packageRoot ?? defaultPkgRoot,
    "--attempt-id", attemptId,
  ];

  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    const child = spawnFn(process.execPath, workerArgs, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    });
    child.unref?.();
    log.info("podman_background_build_started", { pid: child.pid ?? null, targetTag: target.tag, attemptId, logPath });
    return { status: "building", targetTag: target.tag, logPath, pid: child.pid ?? null };
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    log.error("podman_background_build_spawn_failed", { targetTag: target.tag, error });
    try {
      writeJsonAtomic(statusPath, {
        state: "error",
        attemptId,
        targetTag: target.tag,
        finishedAt: new Date().toISOString(),
        error,
        logPath,
      });
    } catch { /* ignore */ }
    return { status: "error", targetTag: target.tag, logPath, error };
  }
}

export async function startBackgroundPeerImageBuildAsync(
  opts: PodmanImageBuildOptions = {},
): Promise<BackgroundBuildResult> {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const lockPath = opts.lockPath ?? defaults.lockPath;
  const statusPath = opts.statusPath ?? defaults.statusPath;
  const logPath = opts.logPath ?? defaults.logPath;
  const execFn = opts.execFile ?? execFileAsync;
  const pidAliveFn = opts.pidAliveFn ?? isPidAlive;
  const log = opts.logger ?? createPodmanBuildLogger(logPath);

  if (!(await isPodmanAvailableAsync(execFn))) {
    const error = 'podman not found on PATH — install rootless Podman or set coms_peer_sandbox="off" via /pi-config-settings';
    log.error("podman_unavailable", { error });
    return { status: "error", targetTag: null, logPath, error };
  }

  let target: TargetPeerImage;
  try {
    target = await resolveTargetPeerImageAsync(opts);
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    log.error("podman_target_resolve_failed", { error });
    return { status: "error", targetTag: null, logPath, error };
  }

  if (await podmanImageExistsAsync(target.tag, execFn)) {
    writeJsonAtomic(statusPath, {
      state: "ready",
      targetTag: target.tag,
      finishedAt: new Date().toISOString(),
      logPath,
    });
    return { status: "ready", targetTag: target.tag, logPath };
  }

  const lock = isBuildLockActive(lockPath, pidAliveFn);
  if (lock.active) {
    log.debug("podman_build_already_running", { pid: lock.owner?.pid, targetTag: lock.owner?.targetTag });
    return {
      status: "building",
      targetTag: lock.owner?.targetTag ?? target.tag,
      logPath: lock.owner?.logPath ?? logPath,
      pid: lock.owner?.pid ?? null,
    };
  }

  return spawnBuildWorker(opts, target, lockPath, statusPath, logPath, log);
}

/** Non-blocking async variant for interactive session tool calls (`coms_peer_spawn`). */
export async function resolveImageForSpawnAsync(
  opts: PodmanImageBuildOptions = {},
): Promise<ResolveImageForSpawnResult> {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const logPath = opts.logPath ?? defaults.logPath;
  const execFn = opts.execFile ?? execFileAsync;
  const log = opts.logger ?? createPodmanBuildLogger(logPath);

  if (!(await isPodmanAvailableAsync(execFn))) {
    return {
      action: "error",
      imageTag: null,
      targetTag: null,
      usingFallback: false,
      logPath,
      error: 'podman not found on PATH — install rootless Podman or set coms_peer_sandbox="off" via /pi-config-settings',
    };
  }

  let target: TargetPeerImage;
  try {
    target = await resolveTargetPeerImageAsync(opts);
  } catch (err: unknown) {
    return {
      action: "error",
      imageTag: null,
      targetTag: null,
      usingFallback: false,
      logPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (await podmanImageExistsAsync(target.tag, execFn)) {
    return {
      action: "run",
      imageTag: target.tag,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
    };
  }

  const bg = await startBackgroundPeerImageBuildAsync(opts);
  if (bg.status === "ready") {
    return {
      action: "run",
      imageTag: target.tag,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
    };
  }

  const cachedTags = await listCachedPeerImageTagsAsync({ execFile: execFn, label: opts.fallbackLabel });
  if (cachedTags.length > 0) {
    log.info("podman_spawn_using_cached_fallback", {
      fallbackTag: cachedTags[0],
      targetTag: target.tag,
      logPath,
    });
    return {
      action: "run",
      imageTag: cachedTags[0]!,
      targetTag: target.tag,
      usingFallback: true,
      logPath,
    };
  }

  if (bg.status === "error") {
    return {
      action: "error",
      imageTag: null,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
      error: bg.error || "Failed to start background Podman peer image build",
    };
  }

  return {
    action: "building",
    imageTag: null,
    targetTag: target.tag,
    usingFallback: false,
    logPath,
    pid: bg.pid ?? null,
  };
}
