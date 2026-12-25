/**
 * Peer-side hardened git diff executor for `diff.*` RPC handlers (#1892).
 *
 * Runs strictly inside the Pi session's own workspace (native, linked worktree,
 * Podman sandbox, or remote machine) so host `pidiff-server` never needs direct
 * local disk access to peer workspaces.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { createLogger } from "../shared/logger.js";
import type * as PodmanPeerSpecModule from "../shared/podman-peer-spec.cjs";
import type { WsHubRpcHandler } from "../shared/ws-hub-client.js";

const log = createLogger("pidiff-ops");

const GIT_TIMEOUT_MS = 5_000;
const CAT_FILE_BATCH_TIMEOUT_MS = 15_000;
const CAT_FILE_BATCH_MAX_BUFFER = 64 * 1024 * 1024;
const MAX_WORKSPACE_READ_BYTES = 10 * 1024 * 1024;
/** Stay comfortably beneath `MAX_WS_HUB_FRAME_BYTES` (16 MiB) after JSON escaping. */
const MAX_INLINE_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_INLINE_BYTES = 6 * 1024 * 1024;
const MAX_SINGLE_RPC_FILE_BYTES = 6 * 1024 * 1024;

const DEFAULT_BASE_BRANCH_NAMES = new Set(["main", "master", "develop"]);
const _require = createRequire(import.meta.url);
const GIT_LOG_FORMAT = "%H%x01%h%x01%s%x01%ai";

/** Hardened git flags preventing repo `.git/config` from executing commands. */
export const SAFE_GIT_FLAGS = [
  "--no-optional-locks",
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

export type WorkspaceFileUnavailableReason = "oversized" | "symlink" | "unavailable";

export interface PeerFileContentsData {
  name: string;
  oldName?: string;
  oldContents: string;
  newContents: string;
  status: "added" | "modified" | "deleted" | "renamed";
  contentUnavailable?: boolean;
  unavailableReason?: WorkspaceFileUnavailableReason;
  deferred?: boolean;
  baseRef?: string;
  headRef?: string;
}

export interface PeerWorktreeInfo {
  path: string;
  canonicalPath?: string;
  branch: string;
  head: string;
  isMain: boolean;
  sandbox?: "podman";
  containerName?: string;
  peerName?: string;
}

export interface PeerGitLogEntry {
  hash: string;
  short: string;
  subject: string;
  date: string;
}

export interface PeerDiffStatusResult {
  cwd: string;
  branch: string;
  head: string;
  defaultBranch: string;
  dirty: boolean;
  changes: number;
}

export interface PeerDiffChangesResult {
  mode: "branch" | "commits";
  committed: PeerFileContentsData[];
  staged: PeerFileContentsData[];
  unstaged: PeerFileContentsData[];
  branch: string;
  cwd: string;
  defaultBranch?: string;
  fromRef?: string;
  toRef?: string;
  commits?: PeerGitLogEntry[];
}

export interface PeerDiffWorktreesResult {
  cwd: string;
  canonicalPath?: string;
  branch: string;
  repo: string;
  worktrees: PeerWorktreeInfo[];
  sandbox?: "podman";
  containerName?: string;
  peerName?: string;
}

export interface PeerDiffCommitsResult {
  commits: PeerGitLogEntry[];
  cwd: string;
  branch: string;
}

export interface PeerDiffSessionContext {
  cwd: string;
  containerName?: string;
  peerName?: string;
  peerProject?: string;
  onReview?: (payload: { comments: unknown[]; summary?: string }) => void | Promise<void>;
}

function rpcError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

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

function execGitUtf8(
  args: readonly string[],
  cwd: string,
  opts: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf-8",
        timeout: opts.timeout,
        env: opts.env ?? buildSafeGitEnv(),
        maxBuffer: opts.maxBuffer,
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(typeof stdout === "string" ? stdout : String(stdout));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

function execGitBufferWithStdin(
  args: readonly string[],
  cwd: string,
  stdinPayload: string,
  opts: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd,
        encoding: "buffer",
        timeout: opts.timeout,
        env: opts.env ?? buildSafeGitEnv(),
        maxBuffer: opts.maxBuffer,
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdinPayload);
    }
  });
}

async function collectRepoDriverDisableFlags(cwd: string): Promise<string[]> {
  let raw = "";
  try {
    raw = await execGitUtf8([...DRIVER_ENUM_ARGS], cwd, {
      timeout: 2_000,
      maxBuffer: 1024 * 1024,
    });
  } catch (err: any) {
    const code = typeof err?.status === "number" ? err.status : err?.code;
    if (code === 1 && !err?.killed && !err?.signal) {
      return [];
    }
    throw err;
  }

  const filterDrivers = new Set<string>();
  const diffDrivers = new Set<string>();
  const tokens = raw.split("\0");
  for (let i = 1; i < tokens.length; i += 2) {
    const key = tokens[i];
    if (!key) continue;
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
  return flags;
}

/** The user's global gitignore. Safe git calls run without the global git config that names it. */
async function globalGitignoreFlags(): Promise<string[]> {
  const spec = _require("../shared/podman-peer-spec.cjs") as typeof PodmanPeerSpecModule;
  const file = await spec.resolveHostGlobalGitignoreAsync({ logger: log });
  if (!file || !path.isAbsolute(file) || /[\x00-\x1f\x7f]/.test(file)) return [];
  return ["-c", `core.excludesFile=${file}`];
}

/** Hardened git argv: static flags, the global gitignore, and repo-declared drivers switched off. */
export async function buildSafeGitArgs(cwd: string, args: readonly string[]): Promise<string[]> {
  const [ignoreFlags, driverFlags] = await Promise.all([globalGitignoreFlags(), collectRepoDriverDisableFlags(cwd)]);
  return [...SAFE_GIT_FLAGS, ...ignoreFlags, ...driverFlags, ...args];
}

/** Git output as is. Use with `-z`: without it git quotes file names that are not plain ASCII. */
async function gitExecRaw(args: readonly string[], cwd: string): Promise<string> {
  return execGitUtf8(await buildSafeGitArgs(cwd, args), cwd, {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function gitExecAsync(args: readonly string[], cwd: string): Promise<string> {
  return (await gitExecRaw(args, cwd)).trim();
}

export function sanitizeCommitRef(ref: unknown): string | null {
  if (typeof ref !== "string") return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(ref)) return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || /\s/.test(trimmed)) return null;
  return trimmed;
}

/** Parse `git diff --name-status -z`: status, name, and for renames and copies a second name. */
export function parseDiffEntries(
  raw: string,
): Array<{ name: string; oldName: string; status: PeerFileContentsData["status"] }> {
  const entries: Array<{ name: string; oldName: string; status: PeerFileContentsData["status"] }> = [];
  const fields = raw.split("\0");
  for (let i = 0; i + 1 < fields.length; ) {
    const statusChar = fields[i++][0];
    const oldName = fields[i++];
    const name = statusChar === "R" || statusChar === "C" ? fields[i++] : oldName;
    if (!name) break;
    let status: PeerFileContentsData["status"] = "modified";
    if (statusChar === "A" || statusChar === "C") status = "added";
    else if (statusChar === "D") status = "deleted";
    else if (statusChar === "R") status = "renamed";
    entries.push({ name, oldName, status });
  }
  return entries;
}

export function parseCatFileBatch(specs: readonly string[], output: Buffer): { blobs: Map<string, string>; nonBlobSpecs: string[] } {
  const blobs = new Map<string, string>();
  const nonBlobSpecs: string[] = [];
  let offset = 0;

  for (const spec of specs) {
    if (offset >= output.length) break;
    const nl = output.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = output.toString("utf-8", offset, nl);
    offset = nl + 1;

    const parts = header.split(" ");
    if (parts.length !== 3 || !/^\d+$/.test(parts[2])) continue;

    const type = parts[1];
    const size = parseInt(parts[2], 10);
    if (offset + size > output.length) break;

    if (type === "blob") {
      blobs.set(spec, output.toString("utf-8", offset, offset + size));
    } else {
      nonBlobSpecs.push(spec);
    }
    offset += size + 1;
  }

  return { blobs, nonBlobSpecs };
}

export async function batchReadGitObjects(cwd: string, specs: readonly string[]): Promise<Map<string, string>> {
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
  const safeArgs = await buildSafeGitArgs(cwd, []);
  const safeEnv = buildSafeGitEnv();

  const runShowFallback = async (targetSpecs: readonly string[]) => {
    for (const spec of targetSpecs) {
      try {
        const content = await execGitUtf8([...safeArgs, "show", spec], cwd, {
          timeout: GIT_TIMEOUT_MS,
          env: safeEnv,
          maxBuffer: 5 * 1024 * 1024,
        });
        results.set(spec, content);
      } catch {
        // Missing/unreadable object maps to empty string at caller.
      }
    }
  };

  if (batchable.length > 0) {
    try {
      const output = await execGitBufferWithStdin(
        [...safeArgs, "cat-file", "--batch"],
        cwd,
        `${batchable.join("\n")}\n`,
        {
          timeout: CAT_FILE_BATCH_TIMEOUT_MS,
          env: safeEnv,
          maxBuffer: CAT_FILE_BATCH_MAX_BUFFER,
        },
      );
      const { blobs, nonBlobSpecs } = parseCatFileBatch(batchable, output);
      for (const [k, v] of blobs) results.set(k, v);
      if (nonBlobSpecs.length > 0) await runShowFallback(nonBlobSpecs);
    } catch (err: any) {
      log.warn("peer_cat_file_batch_fallback", { cwd, count: batchable.length, error: err?.message });
      await runShowFallback(batchable);
    }
  }

  if (fallbackSpecs.length > 0) await runShowFallback(fallbackSpecs);
  return results;
}

export function readWorkspaceFileSafelyDetailed(
  workspaceRoot: string,
  relFile: string,
): { ok: true; content: string } | { ok: false; reason: WorkspaceFileUnavailableReason } {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) return { ok: false, reason: "unavailable" };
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

  let current = realRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
      if (!st.isDirectory()) return { ok: false, reason: "unavailable" };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  }

  const targetPath = path.join(current, segments[segments.length - 1]);
  try {
    const preStat = fs.lstatSync(targetPath);
    if (preStat.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!preStat.isFile()) return { ok: false, reason: "unavailable" };
    if (preStat.size > MAX_WORKSPACE_READ_BYTES) return { ok: false, reason: "oversized" };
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
    if (!fstat.isFile()) return { ok: false, reason: "unavailable" };
    if (fstat.size > MAX_WORKSPACE_READ_BYTES) return { ok: false, reason: "oversized" };
    const realTarget = fs.realpathSync(targetPath);
    if (!realTarget.startsWith(`${realRoot}${path.sep}`)) return { ok: false, reason: "symlink" };
    const postStat = fs.lstatSync(realTarget);
    if (postStat.isSymbolicLink() || postStat.dev !== fstat.dev || postStat.ino !== fstat.ino) {
      return { ok: false, reason: "symlink" };
    }
    return { ok: true, content: fs.readFileSync(fd, "utf-8") };
  } catch (err: any) {
    if (err?.code === "ELOOP") return { ok: false, reason: "symlink" };
    return { ok: false, reason: "unavailable" };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function parseWorktreeList(raw: string): PeerWorktreeInfo[] {
  const worktrees: PeerWorktreeInfo[] = [];
  let current: Partial<PeerWorktreeInfo> = {};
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

async function getRawWorktrees(cwd: string): Promise<PeerWorktreeInfo[]> {
  try {
    const raw = await gitExecAsync(["worktree", "list", "--porcelain"], cwd);
    return parseWorktreeList(raw);
  } catch (err: any) {
    log.debug("peer_get_worktrees_failed", { cwd, error: err?.message });
    return [];
  }
}

async function getBranch(cwd: string): Promise<string> {
  try {
    return await gitExecAsync(["branch", "--show-current"], cwd);
  } catch {
    return "";
  }
}

async function getHead(cwd: string): Promise<string> {
  try {
    return await gitExecAsync(["rev-parse", "HEAD"], cwd);
  } catch {
    return "";
  }
}

export async function resolveDefaultBaseBranch(cwd: string): Promise<string> {
  const currentBranch = await getBranch(cwd);
  try {
    const ref = await gitExecAsync(["symbolic-ref", "refs/remotes/origin/HEAD"], cwd);
    const branch = ref.replace("refs/remotes/", "");
    const isSelfFeature =
      Boolean(currentBranch) &&
      branch === `origin/${currentBranch}` &&
      !DEFAULT_BASE_BRANCH_NAMES.has(currentBranch);
    if (branch && !isSelfFeature) return branch;
  } catch {
    // Fall through to standard default branch refs.
  }

  for (const candidate of ["origin/main", "origin/master", "origin/develop", "main", "master"]) {
    try {
      await gitExecAsync(["rev-parse", "--verify", candidate], cwd);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return "";
}

export function parseGitLog(raw: string): PeerGitLogEntry[] {
  if (!raw) return [];
  const commits: PeerGitLogEntry[] = [];
  for (const record of raw.split("\0")) {
    const cleaned = record.replace(/^\r?\n+|\r?\n+$/g, "");
    if (!cleaned) continue;
    const fields = cleaned.split("\x01");
    if (fields.length >= 4) {
      const hash = fields[0].trim();
      const short = fields[1].trim();
      const subject = fields[2];
      const date = fields[3].trim();
      if (hash && short) commits.push({ hash, short, subject, date });
    }
  }
  return commits;
}

async function readGitLog(cwd: string, count = 30, defaultBranch?: string): Promise<PeerGitLogEntry[]> {
  const clamped = Number.isFinite(count) ? Math.max(0, Math.min(Math.floor(count), 100)) : 30;
  if (clamped === 0) return [];
  const args = ["log", "-z", `--format=${GIT_LOG_FORMAT}`, `-${clamped}`];
  const safeBase = defaultBranch ? sanitizeCommitRef(defaultBranch) : null;
  if (safeBase) args.push(`${safeBase}..HEAD`);
  try {
    return parseGitLog(await gitExecAsync(args, cwd));
  } catch (err: any) {
    log.debug("peer_read_git_log_failed", { cwd, error: err?.message });
    return [];
  }
}

/** Top folder of the checkout. File names in a diff are relative to it, also when the session runs in a subfolder. */
async function getCheckoutRoot(cwd: string): Promise<string> {
  try {
    return (await gitExecRaw(["rev-parse", "--show-toplevel"], cwd)).replace(/\r?\n$/, "") || cwd;
  } catch {
    return cwd;
  }
}

/**
 * Validate `requestedWorktreePath` strictly against the peer's own `sessionCwd`
 * and its own git worktree list so a caller cannot read arbitrary paths.
 */
async function resolveAllowedTargetCwd(
  sessionCwd: string,
  requestedWorktreePath?: unknown,
): Promise<{ targetCwd: string; displayCwd: string }> {
  if (typeof requestedWorktreePath !== "string" || !requestedWorktreePath.trim()) {
    return { targetCwd: await getCheckoutRoot(sessionCwd), displayCwd: sessionCwd };
  }
  const canonicalSession = normalizeFsPath(sessionCwd);
  const canonicalReq = normalizeFsPath(requestedWorktreePath);
  if (canonicalReq === canonicalSession) {
    return { targetCwd: await getCheckoutRoot(sessionCwd), displayCwd: requestedWorktreePath };
  }
  const worktrees = await getRawWorktrees(sessionCwd);
  for (const wt of worktrees) {
    if (normalizeFsPath(wt.path) === canonicalReq) {
      return { targetCwd: wt.path, displayCwd: wt.path };
    }
  }
  throw rpcError("invalid_params", `Worktree path is outside peer workspace: ${requestedWorktreePath}`);
}

async function readChangedFilesBetweenRefs(cwd: string, baseRef: string, headRef = "HEAD"): Promise<PeerFileContentsData[]> {
  const from = sanitizeCommitRef(baseRef);
  const to = sanitizeCommitRef(headRef);
  if (!from || !to) return [];
  try {
    const raw = await gitExecRaw(
      ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--name-status", "-z", from, to, "--"],
      cwd,
    );
    if (!raw) return [];
    const entries = parseDiffEntries(raw);
    const specs: string[] = [];
    for (const entry of entries) {
      if (entry.status !== "added") specs.push(`${from}:${entry.oldName}`);
      if (entry.status !== "deleted") specs.push(`${to}:${entry.name}`);
    }
    const blobs = await batchReadGitObjects(cwd, specs);
    return entries.map((entry) => ({
      name: entry.name,
      ...(entry.oldName !== entry.name ? { oldName: entry.oldName } : {}),
      oldContents: entry.status !== "added" ? (blobs.get(`${from}:${entry.oldName}`) ?? "") : "",
      newContents: entry.status !== "deleted" ? (blobs.get(`${to}:${entry.name}`) ?? "") : "",
      status: entry.status,
      baseRef: from,
      headRef: to,
    }));
  } catch (err: any) {
    log.warn("peer_read_changed_files_failed", { cwd, from, to, error: err?.message });
    return [];
  }
}

async function readStagedFiles(cwd: string): Promise<PeerFileContentsData[]> {
  try {
    const raw = await gitExecRaw(
      ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--name-status", "-z", "--staged"],
      cwd,
    );
    if (!raw) return [];
    const entries = parseDiffEntries(raw);
    const specs: string[] = [];
    for (const entry of entries) {
      if (entry.status !== "added") specs.push(`HEAD:${entry.oldName}`);
      if (entry.status !== "deleted") specs.push(`:${entry.name}`);
    }
    const blobs = await batchReadGitObjects(cwd, specs);
    return entries.map((entry) => ({
      name: entry.name,
      ...(entry.oldName !== entry.name ? { oldName: entry.oldName } : {}),
      oldContents: entry.status !== "added" ? (blobs.get(`HEAD:${entry.oldName}`) ?? "") : "",
      newContents: entry.status !== "deleted" ? (blobs.get(`:${entry.name}`) ?? "") : "",
      status: entry.status,
    }));
  } catch (err: any) {
    log.warn("peer_read_staged_failed", { cwd, error: err?.message });
    return [];
  }
}

async function readUnstagedFiles(cwd: string): Promise<PeerFileContentsData[]> {
  const unstaged: PeerFileContentsData[] = [];
  try {
    const raw = await gitExecRaw(
      ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--name-status", "-z"],
      cwd,
    );
    if (raw) {
      const entries = parseDiffEntries(raw);
      const specs: string[] = [];
      for (const entry of entries) {
        if (entry.status !== "added") specs.push(`:${entry.oldName}`);
      }
      const blobs = await batchReadGitObjects(cwd, specs);
      for (const entry of entries) {
        if (entry.status !== "deleted") {
          const readRes = readWorkspaceFileSafelyDetailed(cwd, entry.name);
          if (!readRes.ok) {
            unstaged.push({
              name: entry.name,
              ...(entry.oldName !== entry.name ? { oldName: entry.oldName } : {}),
              oldContents: "",
              newContents: "",
              status: entry.status,
              contentUnavailable: true,
              unavailableReason: readRes.reason,
            });
            continue;
          }
          unstaged.push({
            name: entry.name,
            ...(entry.oldName !== entry.name ? { oldName: entry.oldName } : {}),
            oldContents: entry.status !== "added" ? (blobs.get(`:${entry.oldName}`) ?? "") : "",
            newContents: readRes.content,
            status: entry.status,
          });
          continue;
        }
        unstaged.push({
          name: entry.name,
          ...(entry.oldName !== entry.name ? { oldName: entry.oldName } : {}),
          oldContents: blobs.get(`:${entry.oldName}`) ?? "",
          newContents: "",
          status: entry.status,
        });
      }
    }
    const untrackedRaw = await gitExecRaw(["ls-files", "--others", "--exclude-standard", "-z"], cwd);
    if (untrackedRaw) {
      for (const file of untrackedRaw.split("\0").filter(Boolean)) {
        const readRes = readWorkspaceFileSafelyDetailed(cwd, file);
        if (readRes.ok) {
          unstaged.push({ name: file, oldContents: "", newContents: readRes.content, status: "added" });
        }
      }
    }
  } catch (err: any) {
    log.warn("peer_read_unstaged_failed", { cwd, error: err?.message });
  }
  return unstaged;
}

/**
 * Enforce WebSocket frame budget by deferring oversized/overflow file payloads
 * so the caller can hydrate them one-by-one via `diff.file`.
 */
function applyInlineFrameBudget(files: PeerFileContentsData[], budget: { remaining: number }): PeerFileContentsData[] {
  return files.map((file) => {
    if (file.contentUnavailable) return file;
    const bytes = Buffer.byteLength(file.oldContents, "utf8") + Buffer.byteLength(file.newContents, "utf8");
    if (bytes > MAX_SINGLE_RPC_FILE_BYTES) {
      return {
        ...file,
        oldContents: "",
        newContents: "",
        contentUnavailable: true,
        unavailableReason: "oversized" as const,
      };
    }
    if (bytes > MAX_INLINE_FILE_BYTES || bytes > budget.remaining) {
      return {
        ...file,
        oldContents: "",
        newContents: "",
        deferred: true,
      };
    }
    budget.remaining -= bytes;
    return file;
  });
}

export async function executeDiffStatus(
  sessionCwd: string,
  params?: Record<string, unknown>,
): Promise<PeerDiffStatusResult> {
  const { targetCwd, displayCwd } = await resolveAllowedTargetCwd(sessionCwd, params?.worktreePath);
  const [branch, head, defaultBranch] = await Promise.all([
    getBranch(targetCwd),
    getHead(targetCwd),
    resolveDefaultBaseBranch(targetCwd),
  ]);
  let changes = 0;
  try {
    const s = await gitExecAsync(["status", "--porcelain", "--ignore-submodules=all"], targetCwd);
    changes = s ? s.split("\n").filter(Boolean).length : 0;
  } catch {
    changes = 0;
  }
  return {
    cwd: displayCwd,
    branch,
    head,
    defaultBranch,
    dirty: changes > 0,
    changes,
  };
}

export async function executeDiffChanges(
  sessionCwd: string,
  params?: Record<string, unknown>,
): Promise<PeerDiffChangesResult> {
  const { targetCwd, displayCwd } = await resolveAllowedTargetCwd(sessionCwd, params?.worktreePath);
  const mode: "branch" | "commits" = params?.mode === "commits" ? "commits" : "branch";
  const branch = await getBranch(targetCwd);
  const budget = { remaining: MAX_TOTAL_INLINE_BYTES };

  if (mode === "commits") {
    const from = sanitizeCommitRef(params?.fromRef);
    const to = sanitizeCommitRef(params?.toRef);
    if (!from || !to) {
      return { mode: "commits", committed: [], staged: [], unstaged: [], branch, cwd: displayCwd };
    }
    const committed = applyInlineFrameBudget(await readChangedFilesBetweenRefs(targetCwd, from, to), budget);
    return {
      mode: "commits",
      committed,
      staged: [],
      unstaged: [],
      branch,
      cwd: displayCwd,
      fromRef: from,
      toRef: to,
    };
  }

  const defaultBranch = await resolveDefaultBaseBranch(targetCwd);
  let base = "";
  if (defaultBranch) {
    try {
      base = await gitExecAsync(["merge-base", defaultBranch, "HEAD"], targetCwd);
    } catch {
      base = "";
    }
  }
  const committed = base ? applyInlineFrameBudget(await readChangedFilesBetweenRefs(targetCwd, base, "HEAD"), budget) : [];
  let dirty = false;
  try {
    dirty = Boolean(await gitExecAsync(["status", "--porcelain", "--ignore-submodules=all"], targetCwd));
  } catch {
    dirty = false;
  }
  const staged = dirty ? applyInlineFrameBudget(await readStagedFiles(targetCwd), budget) : [];
  const unstaged = dirty ? applyInlineFrameBudget(await readUnstagedFiles(targetCwd), budget) : [];

  const includeCommits = Boolean(params?.includeCommits);
  const commitCount = typeof params?.commitCount === "number" ? params.commitCount : 30;
  const commits = includeCommits ? await readGitLog(targetCwd, commitCount, defaultBranch) : undefined;

  return {
    mode: "branch",
    committed,
    staged,
    unstaged,
    branch,
    cwd: displayCwd,
    defaultBranch,
    ...(commits !== undefined ? { commits } : {}),
  };
}

export async function executeDiffFile(
  sessionCwd: string,
  params?: Record<string, unknown>,
): Promise<PeerFileContentsData> {
  const name = typeof params?.name === "string" ? params.name : "";
  if (!name || name.includes("\0") || path.isAbsolute(name)) {
    throw rpcError("invalid_params", "diff.file requires a valid relative file name");
  }
  const oldName = typeof params?.oldName === "string" && params.oldName ? params.oldName : name;
  const area = params?.area === "committed" || params?.area === "staged" || params?.area === "unstaged"
    ? params.area
    : "unstaged";
  const status: PeerFileContentsData["status"] =
    params?.status === "added" || params?.status === "deleted" || params?.status === "renamed"
      ? params.status
      : "modified";
  const { targetCwd } = await resolveAllowedTargetCwd(sessionCwd, params?.worktreePath);

  let oldContents = "";
  let newContents = "";

  if (area === "committed") {
    const baseRef = sanitizeCommitRef(params?.baseRef);
    const headRef = sanitizeCommitRef(params?.headRef ?? "HEAD");
    if (!baseRef || !headRef) {
      throw rpcError("invalid_params", "diff.file (committed) requires valid baseRef and headRef");
    }
    const specs: string[] = [];
    if (status !== "added") specs.push(`${baseRef}:${oldName}`);
    if (status !== "deleted") specs.push(`${headRef}:${name}`);
    const blobs = await batchReadGitObjects(targetCwd, specs);
    oldContents = status !== "added" ? (blobs.get(`${baseRef}:${oldName}`) ?? "") : "";
    newContents = status !== "deleted" ? (blobs.get(`${headRef}:${name}`) ?? "") : "";
  } else if (area === "staged") {
    const specs: string[] = [];
    if (status !== "added") specs.push(`HEAD:${oldName}`);
    if (status !== "deleted") specs.push(`:${name}`);
    const blobs = await batchReadGitObjects(targetCwd, specs);
    oldContents = status !== "added" ? (blobs.get(`HEAD:${oldName}`) ?? "") : "";
    newContents = status !== "deleted" ? (blobs.get(`:${name}`) ?? "") : "";
  } else {
    if (status !== "added") {
      const blobs = await batchReadGitObjects(targetCwd, [`:${oldName}`]);
      oldContents = blobs.get(`:${oldName}`) ?? "";
    }
    if (status !== "deleted") {
      const readRes = readWorkspaceFileSafelyDetailed(targetCwd, name);
      if (!readRes.ok) {
        return {
          name,
          ...(oldName !== name ? { oldName } : {}),
          oldContents: "",
          newContents: "",
          status,
          contentUnavailable: true,
          unavailableReason: readRes.reason,
        };
      }
      newContents = readRes.content;
    }
  }

  const totalBytes = Buffer.byteLength(oldContents, "utf8") + Buffer.byteLength(newContents, "utf8");
  if (totalBytes > MAX_SINGLE_RPC_FILE_BYTES) {
    return {
      name,
      ...(oldName !== name ? { oldName } : {}),
      oldContents: "",
      newContents: "",
      status,
      contentUnavailable: true,
      unavailableReason: "oversized",
    };
  }

  return {
    name,
    ...(oldName !== name ? { oldName } : {}),
    oldContents,
    newContents,
    status,
  };
}

export async function executeDiffCommits(
  sessionCwd: string,
  params?: Record<string, unknown>,
): Promise<PeerDiffCommitsResult> {
  const { targetCwd, displayCwd } = await resolveAllowedTargetCwd(sessionCwd, params?.worktreePath);
  const count = typeof params?.count === "number" ? params.count : 30;
  const defaultBranch =
    typeof params?.defaultBranch === "string"
      ? params.defaultBranch
      : await resolveDefaultBaseBranch(targetCwd);
  const [commits, branch] = await Promise.all([
    readGitLog(targetCwd, count, defaultBranch),
    getBranch(targetCwd),
  ]);
  return {
    commits,
    cwd: displayCwd,
    branch,
  };
}

function resolveRepoDisplayName(cwd: string, containerName?: string, peerProject?: string): string {
  if (containerName && peerProject) {
    const seg = peerProject.split("__").filter(Boolean).pop();
    if (seg) return seg;
  }
  return path.basename(cwd) || "workspace";
}

export async function executeDiffWorktrees(ctx: PeerDiffSessionContext): Promise<PeerDiffWorktreesResult> {
  const { cwd, containerName, peerName, peerProject } = ctx;
  const [branch, rawWorktrees] = await Promise.all([getBranch(cwd), getRawWorktrees(cwd)]);
  const canonicalCwd = normalizeFsPath(cwd);
  const isPodman = Boolean(containerName);
  const resolvedPeerName = isPodman ? (peerName || containerName) : peerName;
  const canonicalAlias = canonicalCwd !== path.resolve(cwd) ? { canonicalPath: canonicalCwd } : {};

  let worktrees: PeerWorktreeInfo[];
  if (isPodman) {
    if (rawWorktrees.length === 0) {
      worktrees = [{
        path: cwd,
        ...canonicalAlias,
        branch: branch || "(unknown)",
        head: await getHead(cwd),
        isMain: true,
        sandbox: "podman",
        containerName,
        peerName: resolvedPeerName,
      }];
    } else {
      worktrees = rawWorktrees.map((wt, idx) => {
        const isSelf = normalizeFsPath(wt.path) === canonicalCwd || idx === 0;
        return {
          ...wt,
          path: isSelf ? cwd : wt.path,
          ...(isSelf ? canonicalAlias : {}),
          isMain: isSelf,
          sandbox: "podman" as const,
          containerName,
          peerName: resolvedPeerName,
        };
      });
    }
  } else {
    worktrees = rawWorktrees.length > 0
      ? rawWorktrees
      : [{ path: cwd, ...canonicalAlias, branch: branch || "(unknown)", head: await getHead(cwd), isMain: true }];
  }

  return {
    cwd,
    ...canonicalAlias,
    branch: branch || worktrees[0]?.branch || "",
    repo: resolveRepoDisplayName(cwd, containerName, peerProject),
    worktrees,
    ...(isPodman ? { sandbox: "podman" as const, containerName, peerName: resolvedPeerName } : {}),
  };
}

export function createPeerDiffRpcHandlers(
  getCtx: () => PeerDiffSessionContext | null,
): Record<string, WsHubRpcHandler> {
  const requireCtx = (): PeerDiffSessionContext => {
    const ctx = getCtx();
    if (!ctx?.cwd) throw rpcError("unavailable", "Peer session workspace is not initialized");
    return ctx;
  };

  return {
    "diff.status": async (params) => executeDiffStatus(requireCtx().cwd, params),
    "diff.changes": async (params) => executeDiffChanges(requireCtx().cwd, params),
    "diff.file": async (params) => executeDiffFile(requireCtx().cwd, params),
    "diff.worktrees": async () => executeDiffWorktrees(requireCtx()),
    "diff.commits": async (params) => executeDiffCommits(requireCtx().cwd, params),
    "diff.review": async (params) => {
      const ctx = requireCtx();
      const comments = Array.isArray(params?.comments) ? params.comments : [];
      if (comments.length === 0) {
        throw rpcError("invalid_params", "diff.review requires a non-empty comments array");
      }
      if (!ctx.onReview) {
        throw rpcError("unavailable", "Review handler not attached on peer");
      }
      const summary = typeof params?.summary === "string" ? params.summary : undefined;
      await ctx.onReview({ comments, summary });
      return { ok: true, commentCount: comments.length };
    },
  };
}
