/**
 * Checkout matching and request validation for pidiff-server.
 * The diffs themselves are read by the Pi session (`extensions/pidiff/diff-ops.ts`).
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { buildSafeGitEnv, SAFE_GIT_FLAGS, sanitizeCommitRef } from "../extensions/pidiff/diff-ops.ts";
import type { PeerFileContentsData, PeerGitLogEntry, PeerWorktreeInfo } from "../extensions/pidiff/diff-ops.ts";
import { createLogger } from "../extensions/shared/logger.ts";

const execFileAsync = promisify(execFile);

const log = createLogger("pidiff");

/** Strict container-name validation matching `scripts/podman-peer-image.mjs`. */
export const VALID_PEER_CONTAINER_RE = /^pi-peer-[a-z0-9][a-z0-9._-]{0,55}$/;

const MAX_SANDBOX_META_BYTES = 65_536;

export type FileContentsData = Omit<PeerFileContentsData, "oldName" | "deferred" | "baseRef" | "headRef">;
export type GitLogEntry = PeerGitLogEntry;
export type WorktreeInfo = PeerWorktreeInfo;

export interface VerifiedPodmanSandbox {
  sandboxDir: string;
  workspaceDir: string;
  displayWorkspacePath: string;
  containerName: string;
  sourceCwd: string;
  cname?: string;
  project?: string;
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

function normalizeCheckoutPath(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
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

export interface RepoCheckoutMatcher {
  isExactMatch: (candidateCwd: string) => boolean;
  matchesAsync: (candidateCwd: string) => Promise<boolean>;
}

export interface RepoCheckoutMatcherOptions {
  sandboxBaseDir?: string;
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
