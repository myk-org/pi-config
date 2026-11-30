/**
 * Git diff and worktree helpers for pidiff-server.
 *
 * Uses `git cat-file --batch` to read all object blobs for a diff pass in a
 * single subprocess instead of spawning `git show` up to twice per file.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { createLogger } from "../extensions/shared/logger.ts";
import { parseGitIgnoredWatchFilter, type GitIgnoredWatchFilter } from "./pidiff-git-ignore.ts";
import {
  resetHostGlobalGitignoreCache,
  resolveHostGlobalGitignore,
  resolveHostGlobalGitignoreAsync,
  setHostGlobalGitignoreOverride,
} from "./podman-peer-image.mjs";

export {
  resetHostGlobalGitignoreCache,
  resolveHostGlobalGitignore,
  resolveHostGlobalGitignoreAsync,
  setHostGlobalGitignoreOverride,
};

const execFileAsync = promisify(execFile);

const log = createLogger("pidiff");

/** Hardened git flags preventing container/repo `.git/config` from executing host commands. */
export const SAFE_GIT_FLAGS = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.sshCommand=false",
  "-c", "core.pager=cat",
  "-c", "core.editor=false",
  "-c", "core.attributesFile=/dev/null",
  "-c", "diff.external=",
  "-c", "diff.textconv=",
  "-c", "diff.ignoreSubmodules=all",
  "-c", "status.submoduleSummary=false",
  "-c", "submodule.recurse=false",
  "-c", "gpg.program=false",
  "-c", "log.showSignature=false",
  "-c", "credential.helper=",
] as const;

/** Hardened environment isolating host git calls from system/global/env config and attributes. */
export function buildSafeGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.GIT_CONFIG_COUNT;
  delete env.GIT_CONFIG_PARAMETERS;
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  env.GIT_ATTR_NOSYSTEM = "1";
  return env;
}

const DRIVER_ENUM_ARGS = [
  ...SAFE_GIT_FLAGS,
  "config",
  "--includes",
  "--show-origin",
  "--null",
  "--name-only",
  "--get-regexp",
  "^(filter|diff|include|includeIf)\\.",
] as const;

interface DriverFlagsCacheEntry {
  fingerprint: string;
  flags: string[];
}

const DRIVER_FLAGS_CACHE_MAX = 64;
const driverFlagsCache = new Map<string, DriverFlagsCacheEntry>();

function resolveConfigFilesToStat(cwd: string): string[] {
  const resolvedCwd = path.resolve(cwd);
  const dotGit = path.join(resolvedCwd, ".git");
  const files: string[] = [];
  try {
    const st = fs.lstatSync(dotGit);
    if (st.isDirectory()) {
      files.push(path.join(dotGit, "config"));
      files.push(path.join(dotGit, "config.worktree"));
      return files;
    }
    if (st.isFile() && st.size <= 4096) {
      const raw = fs.readFileSync(dotGit, "utf-8").trim();
      const match = /^gitdir:\s*(.+)$/i.exec(raw);
      if (match) {
        const wtGitDir = path.resolve(resolvedCwd, match[1].trim());
        files.push(path.join(wtGitDir, "config"));
        files.push(path.join(wtGitDir, "config.worktree"));
        const commondirFile = path.join(wtGitDir, "commondir");
        try {
          const cst = fs.lstatSync(commondirFile);
          if (cst.isFile() && cst.size <= 4096) {
            const commonRel = fs.readFileSync(commondirFile, "utf-8").trim();
            if (commonRel) {
              const commonDir = path.resolve(wtGitDir, commonRel);
              files.push(path.join(commonDir, "config"));
            }
          }
        } catch { /* no commondir */ }
        return files;
      }
    }
  } catch {
    // Non-root subdirectory or non-git path — return empty to bypass cache.
  }
  return files;
}

const MAX_CACHED_CONFIG_BYTES = 256 * 1024;

function computeConfigFingerprint(cwd: string): string | null {
  const files = resolveConfigFilesToStat(cwd);
  if (files.length === 0) return null;
  const parts: string[] = [];
  for (const file of files) {
    let fd: number | null = null;
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CACHED_CONFIG_BYTES) return null;
      const flags =
        fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0);
      fd = fs.openSync(file, flags);
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.size > MAX_CACHED_CONFIG_BYTES) return null;
      const content = fs.readFileSync(fd);
      const digest = createHash("sha256").update(content).digest("hex");
      parts.push(`${file}:${digest}`);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        parts.push(`${file}:absent`);
      } else {
        return null;
      }
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  return parts.join("|");
}

function isNoMatchingConfigKeysError(err: any): boolean {
  const exitCode = typeof err?.status === "number" ? err.status : err?.code;
  return (
    exitCode === 1 &&
    !err?.killed &&
    !err?.signal &&
    err?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
  );
}

function parseDriverDisableOutput(raw: string): { flags: string[]; hasIncludes: boolean } {
  const filterDrivers = new Set<string>();
  const diffDrivers = new Set<string>();
  let hasIncludes = false;
  const tokens = raw.split("\0");
  // `--show-origin --null --name-only` emits alternating `origin\0key\0` pairs.
  for (let i = 1; i < tokens.length; i += 2) {
    const key = tokens[i];
    if (!key) continue;
    if (key.startsWith("include.") || key.startsWith("includeif.")) {
      hasIncludes = true;
      continue;
    }
    if (key.startsWith("filter.")) {
      const lastDot = key.lastIndexOf(".");
      if (lastDot > 7) {
        const attr = key.slice(lastDot + 1);
        if (attr === "clean" || attr === "smudge" || attr === "process" || attr === "required") {
          const driver = key.slice(7, lastDot);
          if (driver) filterDrivers.add(driver);
        }
      }
    } else if (key.startsWith("diff.")) {
      const lastDot = key.lastIndexOf(".");
      if (lastDot > 5) {
        const attr = key.slice(lastDot + 1);
        if (attr === "command" || attr === "textconv") {
          const driver = key.slice(5, lastDot);
          if (driver) diffDrivers.add(driver);
        }
      }
    }
  }

  const flags: string[] = [];
  for (const name of filterDrivers) {
    flags.push(
      "-c", `filter.${name}.clean=`,
      "-c", `filter.${name}.smudge=`,
      "-c", `filter.${name}.process=`,
      "-c", `filter.${name}.required=false`,
    );
  }
  for (const name of diffDrivers) {
    flags.push(
      "-c", `diff.${name}.command=`,
      "-c", `diff.${name}.textconv=`,
    );
  }
  return { flags, hasIncludes };
}

function storeDriverFlagsCache(cacheKey: string, fingerprint: string | null, flags: string[], hasIncludes: boolean): void {
  if (!fingerprint || hasIncludes) {
    driverFlagsCache.delete(cacheKey);
    return;
  }
  if (driverFlagsCache.size >= DRIVER_FLAGS_CACHE_MAX && !driverFlagsCache.has(cacheKey)) {
    const oldest = driverFlagsCache.keys().next().value;
    if (oldest !== undefined) driverFlagsCache.delete(oldest);
  }
  driverFlagsCache.set(cacheKey, { fingerprint, flags });
}

/**
 * Enumerate repository-configured `filter.<name>.*` and `diff.<name>.*` driver names
 * (using `git config --includes` under `buildSafeGitEnv()`, covering `.git/config`,
 * `config.worktree`, and all `include.*`/`includeIf.*` targets without executing external
 * programs) and return `-c` overrides neutralizing every driver's executable hooks.
 * Never caches Podman sandbox workspaces (which are container-writable); for host repos
 * without includes, caches only when before- and after-enumeration SHA-256 content hashes match.
 */
export function collectRepoDriverDisableFlags(gitBin: string, cwd: string): string[] {
  const isUntrustedSandbox = inspectVerifiedPodmanSandbox(cwd) !== null;
  const cacheKey = `${gitBin}\0${path.resolve(cwd)}`;
  const beforeFingerprint = isUntrustedSandbox ? null : computeConfigFingerprint(cwd);
  if (beforeFingerprint) {
    const cached = driverFlagsCache.get(cacheKey);
    if (cached && cached.fingerprint === beforeFingerprint) {
      return cached.flags;
    }
  }

  let raw = "";
  try {
    raw = execFileSync(gitBin, [...DRIVER_ENUM_ARGS], {
      cwd,
      encoding: "utf-8",
      timeout: 2000,
      env: buildSafeGitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1024 * 1024,
    });
  } catch (err: any) {
    if (!isNoMatchingConfigKeysError(err)) {
      driverFlagsCache.delete(cacheKey);
      log.warn("driver_enum_failed_closed", { cwd, code: err?.code ?? err?.status ?? null, message: err?.message });
      throw err;
    }
  }

  const { flags, hasIncludes } = parseDriverDisableOutput(raw);
  const afterFingerprint = beforeFingerprint ? computeConfigFingerprint(cwd) : null;
  const stableFingerprint = beforeFingerprint && afterFingerprint === beforeFingerprint ? afterFingerprint : null;
  storeDriverFlagsCache(cacheKey, stableFingerprint, flags, hasIncludes);
  return flags;
}

/** Async non-blocking counterpart to `collectRepoDriverDisableFlags` for async registration/refresh paths. */
export async function collectRepoDriverDisableFlagsAsync(gitBin: string, cwd: string): Promise<string[]> {
  const isUntrustedSandbox = inspectVerifiedPodmanSandbox(cwd) !== null;
  const cacheKey = `${gitBin}\0${path.resolve(cwd)}`;
  const beforeFingerprint = isUntrustedSandbox ? null : computeConfigFingerprint(cwd);
  if (beforeFingerprint) {
    const cached = driverFlagsCache.get(cacheKey);
    if (cached && cached.fingerprint === beforeFingerprint) {
      return cached.flags;
    }
  }

  let raw = "";
  try {
    const { stdout } = await execFileAsync(gitBin, [...DRIVER_ENUM_ARGS], {
      cwd,
      encoding: "utf-8",
      timeout: 2000,
      env: buildSafeGitEnv(),
      maxBuffer: 1024 * 1024,
    });
    raw = stdout;
  } catch (err: any) {
    if (!isNoMatchingConfigKeysError(err)) {
      driverFlagsCache.delete(cacheKey);
      log.warn("driver_enum_async_failed_closed", { cwd, code: err?.code ?? err?.status ?? null, message: err?.message });
      throw err;
    }
  }

  const { flags, hasIncludes } = parseDriverDisableOutput(raw);
  const afterFingerprint = beforeFingerprint ? computeConfigFingerprint(cwd) : null;
  const stableFingerprint = beforeFingerprint && afterFingerprint === beforeFingerprint ? afterFingerprint : null;
  storeDriverFlagsCache(cacheKey, stableFingerprint, flags, hasIncludes);
  return flags;
}

function formatGlobalGitignoreFlags(resolved: string | null | undefined): string[] {
  if (
    typeof resolved !== "string" ||
    !resolved ||
    !path.isAbsolute(resolved) ||
    /[\r\n\x00-\x1f\x7f]/.test(resolved)
  ) {
    return [];
  }
  return ["-c", `core.excludesFile=${resolved}`];
}

function buildGlobalGitignoreFlags(gitBin: string, globalGitignorePath?: string | null): string[] {
  const resolved =
    globalGitignorePath !== undefined
      ? globalGitignorePath
      : resolveHostGlobalGitignore({ gitBin, logger: log });
  return formatGlobalGitignoreFlags(resolved);
}

async function buildGlobalGitignoreFlagsAsync(
  gitBin: string,
  globalGitignorePath?: string | null,
): Promise<string[]> {
  const resolved =
    globalGitignorePath !== undefined
      ? globalGitignorePath
      : await resolveHostGlobalGitignoreAsync({ gitBin, logger: log });
  return formatGlobalGitignoreFlags(resolved);
}

/** Build full hardened git argv neutralizing both static and repo-declared driver commands. */
export function buildSafeGitArgs(
  gitBin: string,
  cwd: string,
  args: readonly string[],
  opts?: { globalGitignorePath?: string | null },
): string[] {
  return [
    ...SAFE_GIT_FLAGS,
    ...buildGlobalGitignoreFlags(gitBin, opts?.globalGitignorePath),
    ...collectRepoDriverDisableFlags(gitBin, cwd),
    ...args,
  ];
}

/** Async non-blocking variant of `buildSafeGitArgs`. */
export async function buildSafeGitArgsAsync(
  gitBin: string,
  cwd: string,
  args: readonly string[],
  opts?: { globalGitignorePath?: string | null },
): Promise<string[]> {
  const [globalGitignoreFlags, driverFlags] = await Promise.all([
    buildGlobalGitignoreFlagsAsync(gitBin, opts?.globalGitignorePath),
    collectRepoDriverDisableFlagsAsync(gitBin, cwd),
  ]);
  return [
    ...SAFE_GIT_FLAGS,
    ...globalGitignoreFlags,
    ...driverFlags,
    ...args,
  ];
}

/** Read gitignored directories/prefixes for chokidar watch filtering, honoring host `core.excludesFile`. */
export function readGitIgnoredDirs(
  gitBin: string,
  worktreePath: string,
  opts?: { globalGitignorePath?: string | null; env?: NodeJS.ProcessEnv },
): GitIgnoredWatchFilter {
  const raw = execFileSync(
    gitBin,
    buildSafeGitArgs(gitBin, worktreePath, ["ls-files", "-oi", "--directory", "--exclude-standard"], opts),
    {
      cwd: worktreePath,
      encoding: "utf-8",
      timeout: 5000,
      env: buildSafeGitEnv(opts?.env),
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 5 * 1024 * 1024,
    },
  ).trim();
  return parseGitIgnoredWatchFilter(raw);
}

const MAX_WORKSPACE_READ_BYTES = 10 * 1024 * 1024;

export type WorkspaceFileUnavailableReason = "oversized" | "symlink" | "unavailable";

export type SafeWorkspaceReadResult =
  | { ok: true; content: string }
  | { ok: false; reason: WorkspaceFileUnavailableReason };

/**
 * Safely read a regular, non-symlink file strictly contained inside `workspaceRoot`.
 * Rejects symlinks and non-regular files (such as FIFOs) before opening, opens with
 * `O_NOFOLLOW | O_NONBLOCK` so a TOCTOU swap to a symlink or FIFO cannot leak host files
 * or block the event loop, verifies `(dev, ino)` against the realpath-verified target
 * inside `workspaceRoot`, and bounds file size to prevent memory DoS.
 */
export function readWorkspaceFileSafelyDetailed(
  workspaceRoot: string,
  relFile: string,
): SafeWorkspaceReadResult {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
    return { ok: false, reason: "unavailable" };
  }
  if (typeof relFile !== "string" || !relFile || relFile.includes("\0") || path.isAbsolute(relFile)) {
    return { ok: false, reason: "unavailable" };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(workspaceRoot));
  } catch {
    return { ok: false, reason: "unavailable" };
  }

  const segments = relFile.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    return { ok: false, reason: "unavailable" };
  }

  // Walk every intermediate path component rejecting symlinks before touching the leaf.
  let current = realRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        log.warn("workspace_file_symlink_parent_rejected", { workspaceRoot, relFile });
        return { ok: false, reason: "symlink" };
      }
      if (!st.isDirectory()) {
        return { ok: false, reason: "unavailable" };
      }
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  }

  const targetPath = path.join(current, segments[segments.length - 1]);
  // Pre-open lstat rejects symlinks, FIFOs, devices, dirs, and oversized files before openSync.
  try {
    const preStat = fs.lstatSync(targetPath);
    if (preStat.isSymbolicLink()) {
      log.warn("workspace_file_prestat_rejected", { workspaceRoot, relFile, isSymlink: true });
      return { ok: false, reason: "symlink" };
    }
    if (!preStat.isFile()) {
      log.warn("workspace_file_prestat_rejected", { workspaceRoot, relFile, isFile: false });
      return { ok: false, reason: "unavailable" };
    }
    if (preStat.size > MAX_WORKSPACE_READ_BYTES) {
      log.warn("workspace_file_prestat_rejected", { workspaceRoot, relFile, size: preStat.size });
      return { ok: false, reason: "oversized" };
    }
  } catch {
    return { ok: false, reason: "unavailable" };
  }

  let fd: number | null = null;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(targetPath, flags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      log.warn("workspace_file_non_regular_rejected", { workspaceRoot, relFile, size: fstat.size });
      return { ok: false, reason: "unavailable" };
    }
    if (fstat.size > MAX_WORKSPACE_READ_BYTES) {
      log.warn("workspace_file_non_regular_rejected", { workspaceRoot, relFile, size: fstat.size });
      return { ok: false, reason: "oversized" };
    }
    const realTarget = fs.realpathSync(targetPath);
    if (!realTarget.startsWith(`${realRoot}${path.sep}`)) {
      log.warn("workspace_file_escape_rejected", { workspaceRoot, relFile });
      return { ok: false, reason: "symlink" };
    }
    const postStat = fs.lstatSync(realTarget);
    if (postStat.isSymbolicLink() || postStat.dev !== fstat.dev || postStat.ino !== fstat.ino) {
      log.warn("workspace_file_toctou_rejected", { workspaceRoot, relFile });
      return { ok: false, reason: "symlink" };
    }
    return { ok: true, content: fs.readFileSync(fd, "utf-8") };
  } catch (err: any) {
    if (err?.code === "ELOOP") {
      log.warn("workspace_file_symlink_rejected", { workspaceRoot, relFile });
      return { ok: false, reason: "symlink" };
    }
    return { ok: false, reason: "unavailable" };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/** Convenience wrapper returning UTF-8 contents or `null` when unavailable/rejected. */
export function readWorkspaceFileSafely(workspaceRoot: string, relFile: string): string | null {
  const res = readWorkspaceFileSafelyDetailed(workspaceRoot, relFile);
  return res.ok ? res.content : null;
}

/** Strict container-name validation matching `scripts/podman-peer-image.mjs`. */
export const VALID_PEER_CONTAINER_RE = /^pi-peer-[a-z0-9][a-z0-9._-]{0,55}$/;

const MAX_SANDBOX_META_BYTES = 65_536;
const DEFAULT_BASE_BRANCH_NAMES = new Set(["main", "master", "develop"]);

export interface FileContentsData {
  name: string;
  oldContents: string;
  newContents: string;
  status: "added" | "modified" | "deleted" | "renamed";
  contentUnavailable?: boolean;
  unavailableReason?: WorkspaceFileUnavailableReason;
}

export interface ParsedDiffEntry {
  name: string;
  oldName: string;
  status: FileContentsData["status"];
}

export interface WorktreeInfo {
  path: string;
  canonicalPath?: string;
  branch: string;
  head: string;
  isMain: boolean;
  sandbox?: "podman";
  containerName?: string;
  peerName?: string;
}

export interface VerifiedPodmanSandbox {
  sandboxDir: string;
  workspaceDir: string;
  displayWorkspacePath: string;
  containerName: string;
  sourceCwd: string;
  cname?: string;
  project?: string;
}

export interface GitLogEntry {
  hash: string;
  short: string;
  subject: string;
  date: string;
}

export const GIT_LOG_FORMAT = "%H%x01%h%x01%s%x01%ai";

/** Parse NUL-delimited `git log -z --format=...` output into clean commit records. */
export function parseGitLog(raw: string): GitLogEntry[] {
  if (!raw) return [];
  const commits: GitLogEntry[] = [];
  for (const record of raw.split("\0")) {
    const cleaned = record.replace(/^\r?\n+|\r?\n+$/g, "");
    if (!cleaned) continue;
    const fields = cleaned.split("\x01");
    if (fields.length >= 4) {
      const hash = fields[0].trim();
      const short = fields[1].trim();
      const subject = fields[2];
      const date = fields[3].trim();
      if (hash && short) {
        commits.push({ hash, short, subject, date });
      }
    }
  }
  return commits;
}

/**
 * Sanitize a git commit ref supplied over WebSocket/API:
 * reject control chars (including CR/LF/NUL), trim outer spaces, and reject
 * empty refs, leading dashes (git option injection), or internal whitespace.
 */
export function sanitizeCommitRef(ref: unknown): string | null {
  if (typeof ref !== "string") return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(ref)) return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || /\s/.test(trimmed)) return null;
  return trimmed;
}

/** Validate and sanitize a `(fromRef, toRef)` pair for `git diff`. */
export function parseCommitRefs(
  fromRef: unknown,
  toRef: unknown,
): { from: string; to: string } | null {
  const from = sanitizeCommitRef(fromRef);
  const to = sanitizeCommitRef(toRef);
  if (!from || !to) return null;
  return { from, to };
}

export interface ResolvedRequestDiffsParams {
  mode: "branch" | "commits";
  refs?: { from: string; to: string };
  rejected?: boolean;
}

/**
 * Parse and validate browser `request-diffs` parameters before invoking git.
 * Returns `rejected: true` when `commits` mode supplies an invalid ref pair.
 */
export function resolveRequestDiffsParams(parsed: {
  mode?: unknown;
  fromRef?: unknown;
  toRef?: unknown;
}): ResolvedRequestDiffsParams {
  const mode: "branch" | "commits" = parsed.mode === "commits" ? "commits" : "branch";
  if (mode !== "commits") return { mode: "branch" };
  if (parsed.fromRef === undefined && parsed.toRef === undefined) {
    return { mode: "commits" };
  }
  const refs = parseCommitRefs(parsed.fromRef, parsed.toRef);
  if (!refs) return { mode: "commits", rejected: true };
  return { mode: "commits", refs };
}

/** Read recent git commits using `-z` (NUL record separator) so hashes never carry a leading newline. */
export function readGitLog(
  gitBin: string,
  cwd: string,
  count = 30,
  defaultBranch?: string,
  onEnoent?: () => string,
): GitLogEntry[] {
  const clamped = Number.isFinite(count) ? Math.max(0, Math.min(Math.floor(count), 100)) : 30;
  if (clamped === 0) return [];
  const args = ["log", "-z", `--format=${GIT_LOG_FORMAT}`, `-${clamped}`];
  const safeDefaultBranch = defaultBranch ? sanitizeCommitRef(defaultBranch) : null;
  if (safeDefaultBranch) {
    args.push(`${safeDefaultBranch}..HEAD`);
  }
  let bin = gitBin;
  const run = () =>
    execFileSync(bin, buildSafeGitArgs(bin, cwd, args), {
      cwd,
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 10 * 1024 * 1024,
      env: buildSafeGitEnv(),
    });
  try {
    return parseGitLog(run());
  } catch (e: any) {
    if (e?.code === "ENOENT" && onEnoent) {
      bin = onEnoent();
      try {
        return parseGitLog(run());
      } catch (retryErr: any) {
        log.warn("readGitLog retry failed", { cwd, err: retryErr?.message });
        return [];
      }
    }
    log.warn("readGitLog failed", { cwd, err: e?.message });
    return [];
  }
}

/** Read file diffs between two validated git refs using batched `git cat-file --batch`. */
export function readChangedFiles(
  gitBin: string,
  cwd: string,
  baseRef: string,
  headRef = "HEAD",
  onEnoent?: () => string,
): FileContentsData[] {
  const refs = parseCommitRefs(baseRef, headRef);
  if (!refs) {
    log.warn("readChangedFiles rejected invalid refs", { cwd, baseRef, headRef });
    return [];
  }
  let bin = gitBin;
  const runDiff = () =>
    execFileSync(
      bin,
      buildSafeGitArgs(bin, cwd, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=all",
        "--name-status",
        refs.from,
        refs.to,
        "--",
      ]),
      {
        cwd,
        encoding: "utf-8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 10 * 1024 * 1024,
        env: buildSafeGitEnv(),
      },
    ).trim();
  try {
    let raw: string;
    try {
      raw = runDiff();
    } catch (e: any) {
      if (e?.code === "ENOENT" && onEnoent) {
        bin = onEnoent();
        raw = runDiff();
      } else {
        throw e;
      }
    }
    if (!raw) return [];
    const entries = parseDiffEntries(raw);
    const specs: string[] = [];
    for (const entry of entries) {
      if (entry.status !== "added") specs.push(`${refs.from}:${entry.oldName}`);
      if (entry.status !== "deleted") specs.push(`${refs.to}:${entry.name}`);
    }
    const blobs = batchReadGitObjects(bin, cwd, specs, onEnoent);
    return entries.map((entry) => ({
      name: entry.name,
      oldContents: entry.status !== "added" ? (blobs.get(`${refs.from}:${entry.oldName}`) ?? "") : "",
      newContents: entry.status !== "deleted" ? (blobs.get(`${refs.to}:${entry.name}`) ?? "") : "",
      status: entry.status,
    }));
  } catch (e: any) {
    log.warn("readChangedFiles failed", { cwd, baseRef: refs.from, headRef: refs.to, err: e?.message });
    return [];
  }
}

/** Build the `diff_update` payload for `commits` mode with defensive ref validation. */
export function buildCommitsDiffPayload(
  gitBin: string,
  cwd: string,
  branch: string,
  refs?: { from: unknown; to: unknown },
  onEnoent?: () => string,
): {
  type: "diff_update";
  mode: "commits";
  committed: FileContentsData[];
  staged: FileContentsData[];
  unstaged: FileContentsData[];
  branch: string;
  cwd: string;
  fromRef?: string;
  toRef?: string;
} {
  if (!refs) {
    return { type: "diff_update", mode: "commits", committed: [], staged: [], unstaged: [], branch, cwd };
  }
  const sanitized = parseCommitRefs(refs.from, refs.to);
  if (!sanitized) {
    log.warn("buildCommitsDiffPayload rejected invalid refs", { cwd, from: refs.from, to: refs.to });
    return { type: "diff_update", mode: "commits", committed: [], staged: [], unstaged: [], branch, cwd };
  }
  const committed = readChangedFiles(gitBin, cwd, sanitized.from, sanitized.to, onEnoent);
  return {
    type: "diff_update",
    mode: "commits",
    committed,
    staged: [],
    unstaged: [],
    branch,
    cwd,
    fromRef: sanitized.from,
    toRef: sanitized.to,
  };
}

/** Parse `git diff --name-status` stdout into structured entries. */
export function parseDiffEntries(raw: string): ParsedDiffEntry[] {
  const entries: ParsedDiffEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 2 || !parts[0]) continue;
    const statusChar = parts[0][0];
    const name = parts.length > 2 ? parts[2] : parts[1];
    const oldName = parts.length > 2 ? parts[1] : name;
    let status: FileContentsData["status"] = "modified";
    if (statusChar === "A") status = "added";
    else if (statusChar === "D") status = "deleted";
    else if (statusChar === "R") status = "renamed";
    entries.push({ name, oldName, status });
  }
  return entries;
}

export interface CatFileBatchParsed {
  blobs: Map<string, string>;
  /** Specs that resolved to a non-blob git object (e.g. a locally present submodule commit). */
  nonBlobSpecs: string[];
}

/**
 * Parse raw Buffer stdout from `git cat-file --batch`, returning decoded blobs
 * and listing any resolved non-blob specs (e.g. gitlink commit objects) so
 * callers can fall back to `git show` for exact parity.
 *
 * Git emits byte lengths (not UTF-16 code units), so parsing MUST slice the
 * Buffer by byte offsets before decoding UTF-8.
 */
export function parseCatFileBatchDetailed(specs: readonly string[], output: Buffer): CatFileBatchParsed {
  const blobs = new Map<string, string>();
  const nonBlobSpecs: string[] = [];
  let offset = 0;

  for (const spec of specs) {
    if (offset >= output.length) break;
    const nl = output.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = output.toString("utf-8", offset, nl);
    offset = nl + 1;

    // Found object header is "<oid> <type> <size>"; missing/ambiguous lines have no body.
    const parts = header.split(" ");
    if (parts.length !== 3 || !/^\d+$/.test(parts[2])) {
      continue;
    }

    const type = parts[1];
    const size = parseInt(parts[2], 10);
    if (offset + size > output.length) {
      log.warn("cat-file batch truncated", { spec, size, remaining: output.length - offset });
      break;
    }

    if (type === "blob") {
      blobs.set(spec, output.toString("utf-8", offset, offset + size));
    } else {
      nonBlobSpecs.push(spec);
    }
    // Skip payload bytes plus the trailing LF emitted by `git cat-file --batch`.
    offset += size + 1;
  }

  return { blobs, nonBlobSpecs };
}

/**
 * Parse raw Buffer stdout from `git cat-file --batch` into a spec → blob map.
 */
export function parseCatFileBatch(specs: readonly string[], output: Buffer): Map<string, string> {
  return parseCatFileBatchDetailed(specs, output).blobs;
}

const CAT_FILE_BATCH_MAX_BUFFER = 64 * 1024 * 1024;
const CAT_FILE_BATCH_TIMEOUT_MS = 15000;
const FALLBACK_SHOW_MAX_BUFFER = 5 * 1024 * 1024;
const FALLBACK_SHOW_TIMEOUT_MS = 5000;

/**
 * Read multiple `<ref>:<path>` git objects in one `git cat-file --batch` call.
 * Falls back to individual `git show` calls if a spec contains line breaks or
 * if the batch call fails (e.g. ENOBUFS on very large repos).
 */
export function batchReadGitObjects(
  gitBin: string,
  cwd: string,
  specs: readonly string[],
  onEnoent?: () => string,
): Map<string, string> {
  if (specs.length === 0) return new Map();

  const batchable: string[] = [];
  const fallbackSpecs: string[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    if (seen.has(spec)) continue;
    seen.add(spec);
    if (spec.includes("\n") || spec.includes("\r")) fallbackSpecs.push(spec);
    else batchable.push(spec);
  }

  const results = new Map<string, string>();
  let bin = gitBin;

  const runShowFallback = (targetSpecs: readonly string[]) => {
    const safeEnv = buildSafeGitEnv();
    for (const spec of targetSpecs) {
      try {
        const content = execFileSync(bin, buildSafeGitArgs(bin, cwd, ["show", spec]), {
          cwd,
          encoding: "utf-8",
          timeout: FALLBACK_SHOW_TIMEOUT_MS,
          env: safeEnv,
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: FALLBACK_SHOW_MAX_BUFFER,
        });
        results.set(spec, content);
      } catch {
        // Missing or unreadable object maps to empty string at caller.
      }
    }
  };

  if (batchable.length > 0) {
    const input = `${batchable.join("\n")}\n`;
    const safeEnv = buildSafeGitEnv();
    const runBatch = () =>
      execFileSync(bin, buildSafeGitArgs(bin, cwd, ["cat-file", "--batch"]), {
        cwd,
        input,
        timeout: CAT_FILE_BATCH_TIMEOUT_MS,
        env: safeEnv,
        stdio: ["pipe", "pipe", "ignore"],
        maxBuffer: CAT_FILE_BATCH_MAX_BUFFER,
      });

    const applyBatchOutput = (output: Buffer) => {
      const { blobs, nonBlobSpecs } = parseCatFileBatchDetailed(batchable, output);
      for (const [k, v] of blobs) {
        results.set(k, v);
      }
      if (nonBlobSpecs.length > 0) {
        if (log.isDebugEnabled()) {
          log.debug("batchReadGitObjects falling back to git show for non-blob objects", { count: nonBlobSpecs.length });
        }
        runShowFallback(nonBlobSpecs);
      }
    };

    try {
      applyBatchOutput(runBatch());
      if (log.isDebugEnabled()) {
        log.debug("batchReadGitObjects", { cwd, requested: batchable.length, resolved: results.size });
      }
    } catch (e: any) {
      if (e?.code === "ENOENT" && onEnoent) {
        bin = onEnoent();
        try {
          applyBatchOutput(runBatch());
        } catch (retryErr: any) {
          log.warn("batchReadGitObjects retry failed, falling back to git show", { err: retryErr?.message });
          runShowFallback(batchable);
        }
      } else {
        log.warn("batchReadGitObjects failed, falling back to git show", { count: batchable.length, err: e?.message });
        runShowFallback(batchable);
      }
    }
  }

  if (fallbackSpecs.length > 0) {
    runShowFallback(fallbackSpecs);
  }

  return results;
}

/** Parse `git worktree list --porcelain` stdout into WorktreeInfo records. */
export function parseWorktreeList(raw: string): WorktreeInfo[] {
  const worktrees: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> = {};
  const pushIfValid = () => {
    if (current.path) {
      worktrees.push({
        path: current.path,
        branch: current.branch || "(unknown)",
        head: current.head || "",
        isMain: current.isMain || false,
      });
    }
  };
  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      pushIfValid();
      current = { path: line.slice(9), isMain: worktrees.length === 0 };
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice(5);
    } else if (line.startsWith("branch ")) {
      // "branch refs/heads/main" → "main"
      current.branch = line.slice(7).replace("refs/heads/", "");
    } else if (line === "detached") {
      current.branch = "(detached)";
    } else if (line === "") {
      pushIfValid();
      current = {};
    }
  }
  pushIfValid();
  return worktrees;
}

function normalizeCheckoutPath(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function resolveGitCommonDir(gitBin: string, cwd: string): string | null {
  try {
    const out = execFileSync(gitBin, [...SAFE_GIT_FLAGS, "rev-parse", "--git-common-dir"], {
      cwd,
      encoding: "utf-8",
      timeout: 3000,
      env: buildSafeGitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    return normalizeCheckoutPath(path.resolve(cwd, out));
  } catch {
    return null;
  }
}

async function resolveGitCommonDirAsync(gitBin: string, cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(gitBin, [...SAFE_GIT_FLAGS, "rev-parse", "--git-common-dir"], {
      cwd,
      encoding: "utf-8",
      timeout: 3000,
      env: buildSafeGitEnv(),
    });
    const out = stdout.trim();
    if (!out) return null;
    return normalizeCheckoutPath(path.resolve(cwd, out));
  } catch {
    return null;
  }
}

/**
 * Resolve the base branch for branch diffs and commit logs.
 * Local clones of a feature worktree (such as rootless Podman sandboxes) inherit
 * `refs/remotes/origin/HEAD -> refs/remotes/origin/<featureBranch>`, which would
 * collapse the branch diff to empty once pushed. Fall back to `origin/main` /
 * `origin/master` / `origin/develop` (or local `main` / `master`) in that case.
 */
export function resolveDefaultBaseBranch(
  gitExecFn: (args: string[], cwd: string) => string,
  cwd: string,
): string {
  let currentBranch = "";
  try {
    currentBranch = gitExecFn(["branch", "--show-current"], cwd).trim();
  } catch {
    currentBranch = "";
  }

  try {
    const ref = gitExecFn(["symbolic-ref", "refs/remotes/origin/HEAD"], cwd).trim();
    const branch = ref.replace("refs/remotes/", "");
    const isSelfFeatureBranch =
      Boolean(currentBranch) &&
      branch === `origin/${currentBranch}` &&
      !DEFAULT_BASE_BRANCH_NAMES.has(currentBranch);
    if (branch && !isSelfFeatureBranch) {
      return branch;
    }
  } catch {
    // Fall through to standard default branch refs.
  }

  for (const name of ["origin/main", "origin/master", "origin/develop", "main", "master"]) {
    try {
      gitExecFn(["rev-parse", "--verify", name], cwd);
      return name;
    } catch {
      // Try next candidate.
    }
  }
  return "";
}

/** Resolve the trusted host Podman sandbox base directory (`~/.pi/sandboxes` or `PI_COMS_SANDBOX_DIR`). */
export function resolveTrustedSandboxBaseDir(opts?: {
  sandboxBaseDir?: string;
  env?: Record<string, string | undefined>;
}): string {
  if (typeof opts?.sandboxBaseDir === "string" && opts.sandboxBaseDir.trim()) {
    return path.resolve(opts.sandboxBaseDir.trim());
  }
  const env = opts?.env ?? process.env;
  const fromEnv = (env?.PI_COMS_SANDBOX_DIR || "").trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".pi", "sandboxes");
}

/**
 * Strictly verify whether `candidateCwd` is a host-created rootless Podman peer sandbox
 * workspace (`<sandboxBase>/<validContainerName>/workspace`) with host-owned sibling
 * metadata `<sandboxBase>/<validContainerName>/source.json` (outside the container's `:rw`
 * mount so the container cannot forge or edit it).
 *
 * Returns verified metadata or `null` on any missing/invalid/symlinked/escaped path.
 */
export function inspectVerifiedPodmanSandbox(
  candidateCwd: string,
  opts?: { sandboxBaseDir?: string; env?: Record<string, string | undefined> },
): VerifiedPodmanSandbox | null {
  if (typeof candidateCwd !== "string" || !candidateCwd.trim()) return null;

  const sandboxBase = resolveTrustedSandboxBaseDir(opts);
  let realSandboxBase: string;
  try {
    realSandboxBase = fs.realpathSync(sandboxBase);
  } catch {
    return null;
  }

  const resolvedCandidate = path.resolve(candidateCwd);
  let candidateLstat: fs.Stats;
  try {
    candidateLstat = fs.lstatSync(resolvedCandidate);
  } catch {
    return null;
  }
  if (candidateLstat.isSymbolicLink() || !candidateLstat.isDirectory()) return null;

  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(resolvedCandidate);
  } catch {
    return null;
  }

  const rel = path.relative(realSandboxBase, realCandidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length !== 2 || parts[1] !== "workspace") return null;

  const containerName = parts[0];
  if (!VALID_PEER_CONTAINER_RE.test(containerName)) return null;

  const sandboxDir = path.join(realSandboxBase, containerName);
  const workspaceDir = path.join(sandboxDir, "workspace");
  try {
    const sbStat = fs.lstatSync(sandboxDir);
    if (sbStat.isSymbolicLink() || !sbStat.isDirectory()) return null;
    const wsStat = fs.lstatSync(workspaceDir);
    if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) return null;
    fs.lstatSync(path.join(workspaceDir, ".git"));
  } catch {
    return null;
  }

  // Host-owned metadata sits outside `<sandboxDir>/workspace` so the container cannot forge it.
  const metaPath = path.join(sandboxDir, "source.json");
  let metaLstat: fs.Stats;
  try {
    metaLstat = fs.lstatSync(metaPath);
  } catch {
    return null;
  }
  if (
    metaLstat.isSymbolicLink() ||
    !metaLstat.isFile() ||
    metaLstat.size <= 0 ||
    metaLstat.size > MAX_SANDBOX_META_BYTES
  ) {
    log.warn("podman_sandbox_meta_rejected", {
      metaPath,
      isSymlink: metaLstat.isSymbolicLink(),
      isFile: metaLstat.isFile(),
      size: metaLstat.size,
    });
    return null;
  }

  let rawMeta = "";
  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(metaPath, flags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.size <= 0 || fstat.size > MAX_SANDBOX_META_BYTES) {
      return null;
    }
    rawMeta = fs.readFileSync(fd, "utf-8");
  } catch (err: any) {
    log.warn("podman_sandbox_meta_open_failed", { metaPath, error: err?.code || err?.message });
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }

  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawMeta);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }

  const sourceCwd = typeof parsed.sourceCwd === "string" ? parsed.sourceCwd.trim() : "";
  if (!sourceCwd || !path.isAbsolute(sourceCwd)) return null;

  // Reject recursive/chained sandboxes: `sourceCwd` must point outside the sandbox base.
  const normalizedSource = normalizeCheckoutPath(sourceCwd);
  if (
    normalizedSource === realSandboxBase ||
    normalizedSource.startsWith(`${realSandboxBase}${path.sep}`)
  ) {
    log.warn("podman_sandbox_recursive_source_rejected", { metaPath, sourceCwd });
    return null;
  }

  const cname = typeof parsed.cname === "string" && parsed.cname.trim() ? parsed.cname.trim() : undefined;
  const project = typeof parsed.project === "string" && parsed.project.trim() ? parsed.project.trim() : undefined;
  // Logical path under the configured sandbox base (preserves Stow/symlinked `~/.pi` prefixes
  // matching `session.cwd` and Statuspage `?worktree=` URLs while `workspaceDir` stays canonical).
  const displayWorkspacePath = path.join(sandboxBase, containerName, "workspace");

  return {
    sandboxDir,
    workspaceDir: realCandidate,
    displayWorkspacePath,
    containerName,
    sourceCwd,
    ...(cname ? { cname } : {}),
    ...(project ? { project } : {}),
  };
}

/**
 * Return true when `candidateCwd` is the same checkout as `projectCwd` or a
 * linked worktree (or subdirectory) belonging to the same git repository.
 */
export function isSameGitRepoCheckout(
  projectCwd: string,
  candidateCwd: string,
  gitBin = "git",
): boolean {
  if (!projectCwd) return true;
  if (!candidateCwd) return false;
  if (normalizeCheckoutPath(projectCwd) === normalizeCheckoutPath(candidateCwd)) return true;
  const projectCommon = resolveGitCommonDir(gitBin, projectCwd);
  if (!projectCommon) return false;
  const candidateCommon = resolveGitCommonDir(gitBin, candidateCwd);
  const same = candidateCommon !== null && projectCommon === candidateCommon;
  log.debug("isSameGitRepoCheckout", { projectCwd, candidateCwd, same });
  return same;
}

export interface RepoCheckoutMatcher {
  isExactMatch: (candidateCwd: string) => boolean;
  matchesAsync: (candidateCwd: string) => Promise<boolean>;
}

export interface RepoCheckoutMatcherOptions {
  sandboxBaseDir?: string;
}

/**
 * Insert or refresh an entry in a bounded insertion-ordered map, evicting the oldest entry
 * (and invoking `onEvict` when provided) whenever inserting a new key would exceed `maxEntries`.
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
  onEvict?: (evictedKey: K, evictedValue: V) => void,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      const oldestValue = map.get(oldestKey)!;
      map.delete(oldestKey);
      onEvict?.(oldestKey, oldestValue);
    }
  }
  map.set(key, value);
}

/**
 * Return watcher map keys belonging strictly to `owner` (prefixed `${owner}:`) whose path
 * suffix matches `targetPath` either directly or via `normalizeFn`, leaving all other
 * session-owned keys (including `pid:cwd` keys containing colons) untouched.
 */
export function collectOwnerWatcherKeysForPath(
  keys: Iterable<string>,
  owner: string,
  targetPath: string,
  normalizeFn: (p: string) => string = (p) => path.resolve(p),
): string[] {
  const prefix = `${owner}:`;
  const targetNorm = normalizeFn(targetPath);
  const matched: string[] = [];
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const watchedPath = key.slice(prefix.length);
    if (watchedPath === targetPath || normalizeFn(watchedPath) === targetNorm) {
      matched.push(key);
    }
  }
  return matched;
}

/**
 * Non-blocking checkout matcher for `pidiff-server`'s `register` path.
 * Resolves `projectCwd`'s git common dir once asynchronously, deduplicates
 * concurrent in-flight candidate lookups, revalidates each registration's
 * candidate checkout against Git so a replaced path can never reuse a stale match,
 * and accepts host-verified rootless Podman sandbox clones whose sibling
 * `source.json` resolves to a valid checkout/worktree of `projectCwd`.
 */
export function createRepoCheckoutMatcher(
  projectCwd: string,
  getGitBin: () => string = () => "git",
  resolveCommonDir: (gitBin: string, cwd: string) => Promise<string | null> = resolveGitCommonDirAsync,
  options: RepoCheckoutMatcherOptions = {},
): RepoCheckoutMatcher {
  const normalizedProject = projectCwd ? normalizeCheckoutPath(projectCwd) : "";
  const inFlight = new Map<string, Promise<string | null>>();
  let projectCommonPromise: Promise<string | null> | null = normalizedProject
    ? resolveCommonDir(getGitBin(), projectCwd)
    : null;

  function isExactMatch(candidateCwd: string): boolean {
    if (!normalizedProject) return true;
    if (!candidateCwd) return false;
    return normalizeCheckoutPath(candidateCwd) === normalizedProject;
  }

  async function getProjectCommonDir(): Promise<string | null> {
    if (!normalizedProject) return null;
    if (!projectCommonPromise) {
      projectCommonPromise = resolveCommonDir(getGitBin(), projectCwd);
    }
    const common = await projectCommonPromise;
    if (common === null) projectCommonPromise = null;
    return common;
  }

  async function getCandidateCommonDir(normalizedCandidate: string, rawCandidate: string): Promise<string | null> {
    let pending = inFlight.get(normalizedCandidate);
    if (!pending) {
      pending = resolveCommonDir(getGitBin(), rawCandidate).finally(() => {
        inFlight.delete(normalizedCandidate);
      });
      inFlight.set(normalizedCandidate, pending);
    }
    return pending;
  }

  async function matchesDirectCheckoutAsync(targetCwd: string): Promise<boolean> {
    const normalizedTarget = normalizeCheckoutPath(targetCwd);
    if (normalizedTarget === normalizedProject) return true;
    const [projectCommon, targetCommon] = await Promise.all([
      getProjectCommonDir(),
      getCandidateCommonDir(normalizedTarget, targetCwd),
    ]);
    return projectCommon !== null && targetCommon !== null && projectCommon === targetCommon;
  }

  async function matchesAsync(candidateCwd: string): Promise<boolean> {
    if (!normalizedProject) return true;
    if (!candidateCwd) return false;
    if (await matchesDirectCheckoutAsync(candidateCwd)) {
      log.debug("repoCheckoutMatcher.matchesAsync", { projectCwd, candidateCwd, same: true, via: "git-worktree" });
      return true;
    }

    const sandbox = inspectVerifiedPodmanSandbox(candidateCwd, { sandboxBaseDir: options.sandboxBaseDir });
    if (!sandbox) {
      log.debug("repoCheckoutMatcher.matchesAsync", { projectCwd, candidateCwd, same: false });
      return false;
    }

    const same = await matchesDirectCheckoutAsync(sandbox.sourceCwd);
    log.debug("repoCheckoutMatcher.matchesAsync", {
      projectCwd,
      candidateCwd,
      sourceCwd: sandbox.sourceCwd,
      containerName: sandbox.containerName,
      same,
      via: "podman-sandbox",
    });
    return same;
  }

  return { isExactMatch, matchesAsync };
}
