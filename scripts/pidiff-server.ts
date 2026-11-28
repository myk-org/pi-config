#!/usr/bin/env node
/**
 * pidiff-server — multi-session diff viewer hub.
 *
 * Single server on a fixed port (like pidash-server).
 * Pi sessions connect via /ws/pi and register their cwd.
 * Browsers connect via /ws/browser, pick a session, and get diffs.
 *
 * The server runs git commands for the selected session's cwd.
 */

import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { createDaemonServer, resolveUiDir } from "./daemon-shared.ts";
import {
  batchReadGitObjects,
  buildSafeGitArgs,
  buildSafeGitArgsAsync,
  buildSafeGitEnv,
  collectOwnerWatcherKeysForPath,
  createRepoCheckoutMatcher,
  inspectVerifiedPodmanSandbox,
  parseDiffEntries,
  parseWorktreeList,
  readWorkspaceFileSafely,
  readWorkspaceFileSafelyDetailed,
  resolveDefaultBaseBranch,
  resolveGitCommonDir,
  setBoundedMapEntry,
  type FileContentsData,
  type VerifiedPodmanSandbox,
  type WorktreeInfo,
} from "./pidiff-git-diff.ts";
import { isGitIgnoredRelPath, parseGitIgnoredWatchFilter, type GitIgnoredWatchFilter } from "./pidiff-git-ignore.ts";
import { registerServerPidFile } from "../extensions/pidiff/lockfile.ts";
import { createLogger } from "../extensions/shared/logger.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_PORT = 19290;
const port = parseInt(process.env.PI_PIDIFF_PORT || "", 10) || DEFAULT_PORT;

const PROJECT_CWD = process.env.PI_PIDIFF_CWD || "";
if (!PROJECT_CWD) {
  console.log(`${new Date().toISOString()} [pidiff] WARNING: PI_PIDIFF_CWD not set — server will only work when sessions register`);
}

function log(msg: string) {
  console.log(`${new Date().toISOString()} [pidiff] ${msg}`);
}

const slog = createLogger("pidiff");

// ── Git helpers ─────────────────────────────────────────────────────

const GIT_OPTS = { encoding: "utf-8" as const, timeout: 3000, stdio: ["ignore", "pipe", "ignore"] as const, maxBuffer: 10 * 1024 * 1024 };

// Resolve git binary — search common paths, no PI_GIT_BIN dependency
let GIT_BIN = "git";
let gitBinResolved = false;

const GIT_SEARCH_PATHS = [
  "git",                                    // PATH lookup
  "/usr/bin/git",                            // standard Linux/container
  "/usr/local/bin/git",                      // macOS / manual install
  "/home/linuxbrew/.linuxbrew/bin/git",      // Homebrew on Linux
  "/opt/homebrew/bin/git",                   // Homebrew on macOS ARM
];

function resolveGitBin(): string {
  for (const candidate of GIT_SEARCH_PATHS) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore", timeout: 3000 });
      GIT_BIN = candidate;
      gitBinResolved = true;
      if (candidate !== "git") log(`resolved git binary: ${candidate}`);
      return GIT_BIN;
    } catch {}
  }
  log("WARNING: git binary not found in any known location");
  gitBinResolved = false;
  return GIT_BIN;
}

// Initial resolution
resolveGitBin();

const repoCheckoutMatcher = createRepoCheckoutMatcher(PROJECT_CWD, () => GIT_BIN);

function gitExec(args: string[], cwd: string): string {
  const fullArgs = buildSafeGitArgs(GIT_BIN, cwd, args);
  const safeEnv = buildSafeGitEnv();
  try {
    return execFileSync(GIT_BIN, fullArgs, { ...GIT_OPTS, cwd, env: safeEnv }).trim();
  } catch (e: any) {
    if (e.code === "ENOENT") {
      slog.warn("gitExec ENOENT — re-resolving git binary", { binary: GIT_BIN, args: args.join(" "), cwd });
      resolveGitBin();
      if (gitBinResolved) {
        return execFileSync(GIT_BIN, buildSafeGitArgs(GIT_BIN, cwd, args), { ...GIT_OPTS, cwd, env: safeEnv }).trim();
      }
    }
    throw e;
  }
}

function getDefaultRemoteBranch(cwd: string): string {
  const branch = resolveDefaultBaseBranch(gitExec, cwd);
  slog.debug("getDefaultRemoteBranch", { cwd, branch: branch || "(none)" });
  return branch;
}

function getBranch(cwd: string): string {
  try { return gitExec(["branch", "--show-current"], cwd); } catch { return ""; }
}

function getHead(cwd: string): string {
  try { return gitExec(["rev-parse", "HEAD"], cwd); } catch { return ""; }
}

function getWorktrees(cwd: string): WorktreeInfo[] {
  try {
    const raw = execFileSync(GIT_BIN, buildSafeGitArgs(GIT_BIN, cwd, ["worktree", "list", "--porcelain"]), {
      cwd, encoding: "utf-8", timeout: 5000, env: buildSafeGitEnv(),
      stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024,
    });
    return parseWorktreeList(raw);
  } catch (e: any) { slog.warn("getWorktrees error", { cwd, err: e?.message }); return []; }
}

async function getWorktreesAsync(cwd: string): Promise<WorktreeInfo[]> {
  try {
    const args = await buildSafeGitArgsAsync(GIT_BIN, cwd, ["worktree", "list", "--porcelain"]);
    const { stdout } = await execFileAsync(GIT_BIN, args, {
      cwd, encoding: "utf-8", timeout: 5000, env: buildSafeGitEnv(), maxBuffer: 1024 * 1024,
    });
    return parseWorktreeList(stdout);
  } catch (e: any) {
    slog.warn("getWorktreesAsync error", { cwd, err: e?.message });
    return [];
  }
}

function getStatus(cwd: string): { dirty: boolean; changes: number } {
  try {
    const s = gitExec(["status", "--porcelain", "--ignore-submodules=all"], cwd);
    const changes = s ? s.split("\n").length : 0;
    return { dirty: changes > 0, changes };
  } catch { return { dirty: false, changes: 0 }; }
}



function getLog(
  cwd: string,
  count: number = 30,
  resolvedDefaultBranch?: string,
): Array<{ hash: string; short: string; subject: string; date: string }> {
  count = Math.min(count, 100); // Clamp to prevent DoS
  try {
    const defaultBranch = resolvedDefaultBranch !== undefined ? resolvedDefaultBranch : getDefaultRemoteBranch(cwd);
    // Use %x00 (NUL) as record separator and %x01 as field separator to handle newlines in subjects
    const fmt = "%H%x01%h%x01%s%x01%ai%x00";
    let args = ["log", `--format=${fmt}`, `-${count}`];
    if (defaultBranch) {
      args = ["log", `--format=${fmt}`, `-${count}`, `${defaultBranch}..HEAD`];
    }
    const raw = gitExec(args, cwd);
    if (!raw) return [];
    const commits: Array<{ hash: string; short: string; subject: string; date: string }> = [];
    for (const record of raw.split("\0").filter(Boolean)) {
      const fields = record.split("\x01");
      if (fields.length >= 4) {
        commits.push({ hash: fields[0], short: fields[1], subject: fields[2], date: fields[3] });
      }
    }
    return commits;
  } catch (e: any) { log(`getLog error: ${e.message}`); return []; }
}

// ── File-contents diff helpers ───────────────────────────────────────

function readGitObjects(cwd: string, specs: string[]): Map<string, string> {
  return batchReadGitObjects(GIT_BIN, cwd, specs, () => resolveGitBin());
}

function getChangedFiles(cwd: string, baseRef: string, headRef: string = "HEAD"): FileContentsData[] {
  try {
    const raw = gitExec(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--name-status", baseRef, headRef], cwd);
    if (!raw) return [];
    const entries = parseDiffEntries(raw);
    const specs: string[] = [];
    for (const entry of entries) {
      if (entry.status !== "added") specs.push(`${baseRef}:${entry.oldName}`);
      if (entry.status !== "deleted") specs.push(`${headRef}:${entry.name}`);
    }
    const blobs = readGitObjects(cwd, specs);
    return entries.map((entry) => ({
      name: entry.name,
      oldContents: entry.status !== "added" ? (blobs.get(`${baseRef}:${entry.oldName}`) ?? "") : "",
      newContents: entry.status !== "deleted" ? (blobs.get(`${headRef}:${entry.name}`) ?? "") : "",
      status: entry.status,
    }));
  } catch (e: any) { log(`getChangedFiles error (base=${baseRef} head=${headRef}): ${e.message}`); return []; }
}

function getStagedFiles(cwd: string): FileContentsData[] {
  try {
    const stagedRaw = gitExec(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--name-status", "--staged"], cwd);
    if (!stagedRaw) return [];
    const entries = parseDiffEntries(stagedRaw);
    const specs: string[] = [];
    for (const entry of entries) {
      if (entry.status !== "added") specs.push(`HEAD:${entry.oldName}`);
      if (entry.status !== "deleted") specs.push(`:${entry.name}`);
    }
    const blobs = readGitObjects(cwd, specs);
    return entries.map((entry) => ({
      name: entry.name,
      oldContents: entry.status !== "added" ? (blobs.get(`HEAD:${entry.oldName}`) ?? "") : "",
      newContents: entry.status !== "deleted" ? (blobs.get(`:${entry.name}`) ?? "") : "",
      status: entry.status,
    }));
  } catch (e: any) { log(`getWorkingTreeFiles staged error: ${e.message}`); return []; }
}

function getUnstagedFiles(cwd: string): FileContentsData[] {
  const unstaged: FileContentsData[] = [];
  try {
    const unstagedRaw = gitExec(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--name-status"], cwd);
    if (unstagedRaw) {
      const entries = parseDiffEntries(unstagedRaw);
      const specs: string[] = [];
      for (const entry of entries) {
        if (entry.status !== "added") specs.push(`:${entry.oldName}`);
      }
      const blobs = readGitObjects(cwd, specs);
      for (const entry of entries) {
        if (entry.status !== "deleted") {
          const readRes = readWorkspaceFileSafelyDetailed(cwd, entry.name);
          if (!readRes.ok) {
            // Retain the tracked change row explicitly marked unavailable so oversized files,
            // tracked symlinks, or submodules never render as full-content deletions.
            unstaged.push({
              name: entry.name,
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
            oldContents: entry.status !== "added" ? (blobs.get(`:${entry.oldName}`) ?? "") : "",
            newContents: readRes.content,
            status: entry.status,
          });
          continue;
        }
        unstaged.push({
          name: entry.name,
          oldContents: blobs.get(`:${entry.oldName}`) ?? "",
          newContents: "",
          status: entry.status,
        });
      }
    }
    const untrackedRaw = gitExec(["ls-files", "--others", "--exclude-standard"], cwd);
    if (untrackedRaw) {
      for (const file of untrackedRaw.split("\n").filter(Boolean)) {
        const newContents = readWorkspaceFileSafely(cwd, file);
        if (newContents !== null) {
          unstaged.push({ name: file, oldContents: "", newContents, status: "added" });
        }
      }
    }
  } catch (e: any) { slog.warn("getWorkingTreeFiles unstaged error", { cwd, err: e?.message }); }
  return unstaged;
}

function getWorkingTreeFiles(cwd: string): { staged: FileContentsData[]; unstaged: FileContentsData[] } {
  return { staged: getStagedFiles(cwd), unstaged: getUnstagedFiles(cwd) };
}

// ── Diff modes ──────────────────────────────────────────────────────

type DiffMode = "branch" | "commits";

function buildDiffPayloadWithBranch(
  cwd: string,
  mode: DiffMode,
  refs?: { from: string; to: string },
  displayCwd?: string,
): { payload: object; defaultBranch?: string } {
  const reportedCwd = displayCwd || cwd;
  const branch = getBranch(cwd);
  const status = getStatus(cwd);

  if (mode === "branch") {
    const defaultBranch = getDefaultRemoteBranch(cwd);
    let base = "";
    try {
      base = defaultBranch ? gitExec(["merge-base", defaultBranch, "HEAD"], cwd) : "";
    } catch (e: any) {
      log(`buildDiffPayload: merge-base failed (defaultBranch=${defaultBranch}): ${e.message}`);
    }
    const committed = base ? getChangedFiles(cwd, base, "HEAD") : [];
    const working = status.dirty ? getWorkingTreeFiles(cwd) : { staged: [], unstaged: [] };
    log(`buildDiffPayload: branch mode, cwd=${cwd} defaultBranch=${defaultBranch} base=${base.slice(0, 8) || "(empty)"} branch=${branch} committed=${committed.length} staged=${working.staged.length} unstaged=${working.unstaged.length}`);
    return {
      payload: { type: "diff_update", mode: "branch", committed, staged: working.staged, unstaged: working.unstaged, branch, cwd: reportedCwd },
      defaultBranch,
    };
  }

  if (mode === "commits" && refs) {
    const committed = getChangedFiles(cwd, refs.from, refs.to);
    return { payload: { type: "diff_update", mode: "commits", committed, staged: [], unstaged: [], branch, cwd: reportedCwd, fromRef: refs.from, toRef: refs.to } };
  }

  return { payload: { type: "diff_update", mode, committed: [], staged: [], unstaged: [], branch, cwd: reportedCwd } };
}

function buildDiffPayload(cwd: string, mode: DiffMode, refs?: { from: string; to: string }, displayCwd?: string): object {
  return buildDiffPayloadWithBranch(cwd, mode, refs, displayCwd).payload;
}

function sendBranchDiffAndCommits(ws: any, cwd: string, displayCwd?: string): void {
  const { payload, defaultBranch } = buildDiffPayloadWithBranch(cwd, "branch", undefined, displayCwd);
  try { ws.send(JSON.stringify(payload)); } catch {}
  const commits = getLog(cwd, 30, defaultBranch);
  try { ws.send(JSON.stringify({ type: "commits-list", commits })); } catch {}
}

// ── Session state ───────────────────────────────────────────────────

interface SessionInfo {
  sessionId: string;
  cwd: string;
  canonicalPath?: string;
  branch: string;
  repo: string; // basename of repo (host repo name for Podman sandboxes)
  worktrees: WorktreeInfo[];
  sandbox?: "podman";
  containerName?: string;
  peerName?: string;
}

interface PiClient {
  ws: any;
  session: SessionInfo;
  ownWorktrees: WorktreeInfo[];
  repoKey: string | null;
}

function resolveClientRepoKey(cwd: string, sandbox: VerifiedPodmanSandbox | null): string | null {
  if (PROJECT_CWD) {
    return resolveGitCommonDir(GIT_BIN, PROJECT_CWD) || path.resolve(PROJECT_CWD);
  }
  const source = sandbox ? sandbox.sourceCwd : cwd;
  return resolveGitCommonDir(GIT_BIN, source);
}

function findOwningClientForWorktree(worktreePath: string): PiClient | null {
  const target = normalizeFsPath(worktreePath);
  // First pass: prefer a client whose active session cwd matches the target checkout exactly
  // (covers both Podman sandbox peers and linked-worktree agents when multiple agents share a repo).
  for (const client of piClients.values() as Iterable<PiClient>) {
    if (normalizeFsPath(client.session.cwd) === target) return client;
  }
  // Second pass: only fall back to a dedicated Podman sandbox entry in ownWorktrees; unmanaged
  // native worktrees fall back to the browser's watched session at the caller.
  for (const client of piClients.values() as Iterable<PiClient>) {
    if (client.ownWorktrees?.some((wt) => wt.sandbox === "podman" && normalizeFsPath(wt.path) === target)) {
      return client;
    }
  }
  return null;
}

function tagOwnWorktrees(
  cwd: string,
  branch: string,
  rawWorktrees: WorktreeInfo[],
  sandbox: VerifiedPodmanSandbox | null,
): WorktreeInfo[] {
  if (!sandbox) return rawWorktrees;
  const peerName = sandbox.cname || sandbox.containerName;
  const canonicalCwd = normalizeFsPath(cwd);
  const canonicalAlias =
    sandbox.workspaceDir !== sandbox.displayWorkspacePath ? { canonicalPath: sandbox.workspaceDir } : {};
  if (rawWorktrees.length === 0) {
    return [{
      path: sandbox.displayWorkspacePath,
      ...canonicalAlias,
      branch: branch || getBranch(sandbox.workspaceDir) || "(unknown)",
      head: "",
      isMain: true,
      sandbox: "podman",
      containerName: sandbox.containerName,
      peerName,
    }];
  }
  return rawWorktrees.map((wt, idx) => {
    const isSelf = normalizeFsPath(wt.path) === canonicalCwd || idx === 0;
    return {
      ...wt,
      path: isSelf ? sandbox.displayWorkspacePath : wt.path,
      ...(isSelf ? canonicalAlias : {}),
      isMain: isSelf,
      sandbox: "podman" as const,
      containerName: sandbox.containerName,
      peerName,
    };
  });
}

function worktreesFingerprint(worktrees: readonly WorktreeInfo[]): string {
  return worktrees
    .map((w) => `${w.path}:${w.branch}:${w.isMain ? "1" : "0"}:${w.sandbox ?? ""}:${w.containerName ?? ""}:${w.peerName ?? ""}`)
    .sort()
    .join("|");
}

const MAX_ON_DISK_SANDBOXES = 32;
const ON_DISK_SANDBOX_WATCH_OWNER = "__on_disk_sandbox__";
const onDiskVerifiedSandboxes = new Map<string, { worktree: WorktreeInfo; repoKey: string; canonicalPath: string }>();
const browserWatchGen = new WeakMap<object, number>();

function nextBrowserWatchGen(ws: object): number {
  const next = (browserWatchGen.get(ws) ?? 0) + 1;
  browserWatchGen.set(ws, next);
  return next;
}

function buildOnDiskSandboxWorktree(sandbox: VerifiedPodmanSandbox): WorktreeInfo {
  return {
    path: sandbox.displayWorkspacePath,
    ...(sandbox.workspaceDir !== sandbox.displayWorkspacePath ? { canonicalPath: sandbox.workspaceDir } : {}),
    branch: getBranch(sandbox.workspaceDir) || "(unknown)",
    head: getHead(sandbox.workspaceDir),
    isMain: false,
    sandbox: "podman",
    containerName: sandbox.containerName,
    peerName: sandbox.cname || sandbox.containerName,
  };
}

async function verifyOnDiskPodmanSandboxForClient(
  client: PiClient,
  requestedPath: string,
): Promise<VerifiedPodmanSandbox | null> {
  if (!client.repoKey) return null;
  const sandbox = inspectVerifiedPodmanSandbox(requestedPath);
  if (!sandbox) return null;
  if (PROJECT_CWD) {
    const allowed = await repoCheckoutMatcher.matchesAsync(sandbox.workspaceDir);
    return allowed ? sandbox : null;
  }
  const sourceCommon = resolveGitCommonDir(GIT_BIN, sandbox.sourceCwd);
  return sourceCommon !== null && sourceCommon === client.repoKey ? sandbox : null;
}

function stopOnDiskSandboxWatchers(workspacePath: string): void {
  // Always close only the dedicated on-disk watcher entry (`__on_disk_sandbox__:<path>`),
  // leaving any session-owned watchers untouched (even if a live peer also watches this path).
  const keysToClose = collectOwnerWatcherKeysForPath(
    activeWatchers.keys(),
    ON_DISK_SANDBOX_WATCH_OWNER,
    workspacePath,
    normalizeFsPath,
  );
  for (const wKey of keysToClose) {
    const state = activeWatchers.get(wKey);
    if (!state) continue;
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.watcher.close();
    if (state.gitignoreWatcher) state.gitignoreWatcher.close();
    activeWatchers.delete(wKey);
  }
}

function recordOnDiskVerifiedSandbox(sandbox: VerifiedPodmanSandbox, repoKey: string): WorktreeInfo {
  const key = normalizeFsPath(sandbox.workspaceDir);
  const worktree = buildOnDiskSandboxWorktree(sandbox);
  setBoundedMapEntry(
    onDiskVerifiedSandboxes,
    key,
    { worktree, repoKey, canonicalPath: sandbox.workspaceDir },
    MAX_ON_DISK_SANDBOXES,
    (_evictedKey, evicted) => stopOnDiskSandboxWatchers(evicted.canonicalPath),
  );
  return worktree;
}

function buildMergedWorktrees(targetClient: PiClient): WorktreeInfo[] {
  const merged: WorktreeInfo[] = targetClient.ownWorktrees.map((wt) => ({ ...wt }));
  if (!targetClient.repoKey) return merged;
  const seen = new Set(merged.map((wt) => normalizeFsPath(wt.path)));
  for (const other of piClients.values() as Iterable<PiClient>) {
    if (other === targetClient) continue;
    if (!other.repoKey || other.repoKey !== targetClient.repoKey) continue;
    for (const wt of other.ownWorktrees || []) {
      const norm = normalizeFsPath(wt.path);
      if (seen.has(norm)) continue;
      seen.add(norm);
      merged.push({ ...wt, isMain: false });
    }
  }
  for (const entry of onDiskVerifiedSandboxes.values()) {
    if (entry.repoKey !== targetClient.repoKey) continue;
    const norm = normalizeFsPath(entry.canonicalPath);
    if (seen.has(norm)) continue;
    seen.add(norm);
    merged.push({ ...entry.worktree, isMain: false });
  }
  return merged;
}

function syncMergedWorktreesAcrossSessions(skipBroadcastSessionId?: string): void {
  for (const client of piClients.values() as Iterable<PiClient>) {
    const merged = buildMergedWorktrees(client);
    if (worktreesFingerprint(client.session.worktrees) !== worktreesFingerprint(merged)) {
      client.session.worktrees = merged;
      if (client.session.sessionId !== skipBroadcastSessionId) {
        broadcastToBrowsers({ type: "session_updated", session: client.session });
      }
    }
  }
}

const piBridgeWorkspaceMap = new WeakMap<object, string>();

function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function decodeBridgeWorkspaceHeader(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("b64u:")) {
    const encoded = trimmed.slice(5);
    if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
    try {
      const decoded = Buffer.from(encoded, "base64url").toString("utf8");
      if (!decoded || decoded.includes("\0") || !path.isAbsolute(decoded)) return null;
      return normalizeFsPath(decoded);
    } catch {
      return null;
    }
  }
  if (trimmed.includes("\0") || !path.isAbsolute(trimmed)) return null;
  return normalizeFsPath(trimmed);
}

// Keep pidiff-server strictly bound to host loopback (127.0.0.1) — never expose a plaintext
// diff listener on non-loopback interfaces; rootless Podman peers connect via a per-container
// host-side Unix-domain-socket bridge that pins `X-Pi-Pidiff-Bridge-Workspace` to their sandbox.
const { piClients, browserClients, browserWatchMap, broadcastToBrowsers, sendToMatchingBrowsers, start } = createDaemonServer({
  port,
  uiDir: resolveUiDir(process.argv[1], import.meta.url, "..", "extensions", "pidiff", "pidiff-ui", "dist"),
  uiName: "pidiff-ui",
  log,
  listenAddress: "127.0.0.1",

  onPiConnect: (ws, req) => {
    const rawHeader = req?.headers?.["x-pi-pidiff-bridge-workspace"];
    const bound = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof bound === "string" && bound.trim()) {
      const decoded = decodeBridgeWorkspaceHeader(bound);
      if (!decoded) {
        slog.warn("rejected malformed bridge workspace header");
        try { ws.close(1008, "invalid bridge workspace header"); } catch {}
        return;
      }
      piBridgeWorkspaceMap.set(ws, decoded);
    }
  },

  onPiMessage: (ws, parsed, getPiClient, setPiClient) => {
    if (parsed.type === "register") {
      const sessionId = parsed.sessionId || `${parsed.pid}:${parsed.cwd}`;
      const cwd = parsed.cwd || "";
      if (!cwd) { slog.warn("register rejected: empty cwd", { sessionId }); return; }

      // Enforce per-container bridge binding so a sandboxed container cannot register
      // another checkout or impersonate a host session.
      const boundBridgeWorkspace = piBridgeWorkspaceMap.get(ws);
      if (boundBridgeWorkspace && normalizeFsPath(cwd) !== boundBridgeWorkspace) {
        slog.warn("register rejected: bridged container cwd mismatch", {
          sessionId,
          cwd,
          boundBridgeWorkspace,
        });
        try { ws.close(1008, "workspace mismatch"); } catch {}
        return;
      }

      const existing = piClients.get(sessionId) as PiClient | undefined;
      if (existing && existing.ws !== ws && existing.ws?.readyState === 1) {
        slog.warn("register rejected: sessionId already owned by an active connection", { sessionId, cwd });
        return;
      }

      const completeRegister = (rawWorktrees: WorktreeInfo[], sandbox: VerifiedPodmanSandbox | null) => {
        if (ws.readyState !== 1) return;
        const currentOwner = piClients.get(sessionId) as PiClient | undefined;
        if (currentOwner && currentOwner.ws !== ws && currentOwner.ws?.readyState === 1) {
          slog.warn("register rejected: sessionId claimed while validation was in flight", { sessionId, cwd });
          return;
        }
        const ownWorktrees = tagOwnWorktrees(cwd, parsed.branch || "", rawWorktrees, sandbox);
        const repo = sandbox
          ? (path.basename(PROJECT_CWD || sandbox.sourceCwd) || "workspace")
          : (path.basename(cwd) || "");
        const peerName = sandbox ? (sandbox.cname || sandbox.containerName) : undefined;
        const session: SessionInfo = {
          sessionId,
          cwd,
          ...(sandbox && sandbox.workspaceDir !== cwd ? { canonicalPath: sandbox.workspaceDir } : {}),
          branch: parsed.branch || ownWorktrees[0]?.branch || "",
          repo,
          worktrees: ownWorktrees,
          ...(sandbox ? { sandbox: "podman" as const, containerName: sandbox.containerName, peerName } : {}),
        };
        const piClient: PiClient = {
          ws,
          session,
          ownWorktrees,
          repoKey: resolveClientRepoKey(cwd, sandbox),
        };
        setPiClient(piClient);
        piClients.set(sessionId, piClient);
        session.worktrees = buildMergedWorktrees(piClient);
        slog.info("session registered", {
          sessionId,
          repo: session.repo,
          sandbox: session.sandbox ?? "native",
          containerName: session.containerName ?? null,
          peerName: session.peerName ?? null,
        });
        syncMergedWorktreesAcrossSessions(sessionId);
        broadcastToBrowsers({ type: "session_added", session });
        // Auto-watch for browsers without a session (per-project mode); build payloads once lazily
        let diffJson: string | null = null;
        let commitsJson: string | null = null;
        for (const browser of browserClients) {
          const watchInfo = browserWatchMap.get(browser);
          if (!watchInfo?.sessionId) {
            browserWatchMap.set(browser, { sessionId, worktreePath: null });
            if (diffJson === null) {
              const { payload, defaultBranch } = buildDiffPayloadWithBranch(cwd, "branch");
              diffJson = JSON.stringify(payload);
              commitsJson = JSON.stringify({ type: "commits-list", commits: getLog(cwd, 30, defaultBranch) });
            }
            try { browser.send(diffJson); } catch { browserClients.delete(browser); continue; }
            try { browser.send(commitsJson!); } catch { browserClients.delete(browser); }
          }
        }
        for (const wt of piClient.ownWorktrees) startWatching(sessionId, wt.path);
        if (piClient.ownWorktrees.length === 0) startWatching(sessionId, session.cwd);
      };

      // In per-project mode, allow the project checkout, linked worktrees, and host-verified Podman sandboxes
      if (!PROJECT_CWD || repoCheckoutMatcher.isExactMatch(cwd)) {
        const sandbox = inspectVerifiedPodmanSandbox(cwd);
        completeRegister(getWorktrees(cwd), sandbox);
        return;
      }
      void repoCheckoutMatcher.matchesAsync(cwd).then(async (allowed) => {
        if (!allowed) {
          slog.warn("register rejected: cwd does not match PROJECT_CWD", { cwd, projectCwd: PROJECT_CWD });
          return;
        }
        if (ws.readyState !== 1) return;
        const sandbox = inspectVerifiedPodmanSandbox(cwd);
        const worktrees = await getWorktreesAsync(cwd);
        completeRegister(worktrees, sandbox);
      }).catch((err: unknown) => {
        slog.error("register checkout validation failed", { sessionId, cwd, err });
      });
      return;
    }

    if (parsed.type === "update_info" && getPiClient()) {
      const piClient = getPiClient() as PiClient;
      const branchChanged = parsed.branch !== undefined && parsed.branch !== piClient.session.branch;
      if (parsed.branch !== undefined) {
        piClient.session.branch = parsed.branch;
        const canonicalCwd = normalizeFsPath(piClient.session.cwd);
        piClient.ownWorktrees = piClient.ownWorktrees.map((wt) =>
          normalizeFsPath(wt.path) === canonicalCwd ? { ...wt, branch: parsed.branch } : wt,
        );
        piClient.session.worktrees = buildMergedWorktrees(piClient);
      }
      broadcastToBrowsers({ type: "session_updated", session: piClient.session });
      if (branchChanged) {
        syncMergedWorktreesAcrossSessions(piClient.session.sessionId);
        slog.info("branch changed", { sessionId: piClient.session.sessionId, branch: parsed.branch });
        notifyWatchingBrowsers(piClient.session.sessionId, [piClient.session.cwd]);
      }
      return;
    }
  },

  onPiClose: (piClient) => {
    if (piClients.get(piClient.session.sessionId) !== piClient) return;
    stopAllWatchers(piClient.session.sessionId);
    piClients.delete(piClient.session.sessionId);
    slog.info("session disconnected", { sessionId: piClient.session.sessionId });
    broadcastToBrowsers({ type: "session_removed", sessionId: piClient.session.sessionId });
    // Last session gone — server exits
    if (piClients.size === 0) {
      slog.info("last session disconnected — shutting down");
      process.exit(0);
    }
    // Prune any on-disk verified sandboxes whose repoKey no longer has a live session.
    const activeRepoKeys = new Set(
      Array.from(piClients.values() as Iterable<PiClient>)
        .map((c) => c.repoKey)
        .filter((k): k is string => Boolean(k)),
    );
    for (const [key, entry] of [...onDiskVerifiedSandboxes.entries()]) {
      if (!activeRepoKeys.has(entry.repoKey)) {
        onDiskVerifiedSandboxes.delete(key);
        stopOnDiskSandboxWatchers(entry.canonicalPath);
      }
    }
    syncMergedWorktreesAcrossSessions();
  },

  onBrowserWatch: (ws, watchId, client) => {
    nextBrowserWatchGen(ws);
    if (client) {
      sendBranchDiffAndCommits(ws, client.session.cwd);
    }
    return { sessionId: watchId, worktreePath: null };  // pidiff stores {sessionId, worktreePath}
  },

  onBrowserConnect: (ws) => {
    browserWatchMap.set(ws, { sessionId: null, worktreePath: null });
    const sessions = Array.from(piClients.values()).map((c: any) => c.session);
    try { ws.send(JSON.stringify({ type: "sessions-list", sessions })); } catch {}
    // In per-project mode, auto-watch the first registered session
    if (PROJECT_CWD && sessions.length > 0) {
      const firstSession = sessions[0];
      browserWatchMap.set(ws, { sessionId: firstSession.sessionId, worktreePath: null });
      sendBranchDiffAndCommits(ws, firstSession.cwd);
    }
    // Refresh worktrees asynchronously if they drifted while no browser was connected
    void refreshWorktreesForAllSessions();
  },

  onBrowserMessage: (ws, parsed) => {
    // Watch a specific worktree within a session
    if (parsed.type === "watch-worktree") {
      const watchInfo = browserWatchMap.get(ws);
      if (!watchInfo?.sessionId) return;
      const client = piClients.get(watchInfo.sessionId) as PiClient | undefined;
      if (!client) return;

      const requestedPath = parsed.worktreePath || client.session.cwd;
      const reqGen = nextBrowserWatchGen(ws);
      // Validate: allow known worktree paths (matching logical or canonical paths), session cwd,
      // or a host-verified same-repo on-disk Podman sandbox (e.g. deep-linked from Statuspage).
      const allowedPathMap = new Map<string, { canonicalPath: string; displayPath: string }>();
      const registerAllowed = (displayPath: string) => {
        const canonicalPath = normalizeFsPath(displayPath);
        allowedPathMap.set(canonicalPath, { canonicalPath, displayPath });
        allowedPathMap.set(path.resolve(displayPath), { canonicalPath, displayPath });
      };
      registerAllowed(client.session.cwd);
      for (const w of client.session.worktrees as WorktreeInfo[]) {
        registerAllowed(w.path);
      }

      const resolvedPath = normalizeFsPath(requestedPath);
      const allowed = allowedPathMap.get(resolvedPath) ?? allowedPathMap.get(path.resolve(requestedPath));
      if (allowed) {
        browserWatchMap.set(ws, {
          ...watchInfo,
          worktreePath: allowed.canonicalPath,
          displayWorktreePath: allowed.displayPath,
        });
        slog.debug("browser watching worktree", {
          worktreePath: allowed.canonicalPath,
          displayWorktreePath: allowed.displayPath,
        });
        sendBranchDiffAndCommits(ws, allowed.canonicalPath, allowed.displayPath);
        return;
      }

      const expectedSessionId = watchInfo.sessionId;
      void verifyOnDiskPodmanSandboxForClient(client, requestedPath).then((sandbox) => {
        if (!sandbox) {
          slog.warn("watch-worktree rejected", { requestedPath, sessionId: expectedSessionId });
          return;
        }
        if (ws.readyState !== 1) return;
        if ((browserWatchGen.get(ws) ?? 0) !== reqGen) return;
        const latestWatch = browserWatchMap.get(ws);
        if (!latestWatch || latestWatch.sessionId !== expectedSessionId) return;
        if (piClients.get(expectedSessionId) !== client) return;

        recordOnDiskVerifiedSandbox(sandbox, client.repoKey!);
        // Use a session-independent watch owner so retained sandboxes keep reporting edits
        // even if the initial session disconnects while another same-repo session survives.
        startWatching(ON_DISK_SANDBOX_WATCH_OWNER, sandbox.workspaceDir);
        syncMergedWorktreesAcrossSessions();
        browserWatchMap.set(ws, {
          ...latestWatch,
          worktreePath: sandbox.workspaceDir,
          displayWorktreePath: sandbox.displayWorkspacePath,
        });
        slog.info("browser watching verified on-disk Podman sandbox", {
          sessionId: expectedSessionId,
          workspaceDir: sandbox.workspaceDir,
          displayWorkspacePath: sandbox.displayWorkspacePath,
          containerName: sandbox.containerName,
          peerName: sandbox.cname ?? sandbox.containerName,
        });
        sendBranchDiffAndCommits(ws, sandbox.workspaceDir, sandbox.displayWorkspacePath);
      }).catch((err: unknown) => {
        slog.error("watch-worktree sandbox validation failed", { requestedPath, sessionId: expectedSessionId, err });
      });
      return;
    }

    // Request diffs for watched session
    if (parsed.type === "request-diffs") {
      const watchInfo = browserWatchMap.get(ws);
      if (!watchInfo?.sessionId) return;
      const client = piClients.get(watchInfo.sessionId);
      if (!client) return;

      const cwd = watchInfo.worktreePath || client.session.cwd;
      const displayCwd = watchInfo.displayWorktreePath || watchInfo.worktreePath || client.session.cwd;
      const mode: DiffMode = parsed.mode || "branch";
      const refs = parsed.fromRef && parsed.toRef ? { from: parsed.fromRef, to: parsed.toRef } : undefined;
      slog.debug("request-diffs", { cwd, displayCwd, mode, fromRef: refs?.from, toRef: refs?.to });
      const payload = buildDiffPayload(cwd, mode, refs, displayCwd);
      try { ws.send(JSON.stringify(payload)); } catch {}
      return;
    }

    // Request commits
    if (parsed.type === "request-commits") {
      const watchInfo = browserWatchMap.get(ws);
      if (!watchInfo?.sessionId) return;
      const client = piClients.get(watchInfo.sessionId);
      if (!client) return;

      const cwd = watchInfo.worktreePath || client.session.cwd;
      const commits = getLog(cwd, 30);
      try { ws.send(JSON.stringify({ type: "commits-list", commits })); } catch {}
      return;
    }

    // Publish review comments → route to the client owning the active worktree (e.g. Podman peer)
    // rather than always sending to the watched host session.
    if (parsed.type === "publish-review") {
      const watchInfo = browserWatchMap.get(ws);
      if (!watchInfo?.sessionId) return;
      const targetClient =
        (typeof watchInfo.worktreePath === "string" && watchInfo.worktreePath
          ? findOwningClientForWorktree(watchInfo.worktreePath)
          : null) ?? (piClients.get(watchInfo.sessionId) as PiClient | undefined);
      if (targetClient?.ws) {
        slog.info("review published", {
          watchedSessionId: watchInfo.sessionId,
          targetSessionId: targetClient.session.sessionId,
          worktreePath: watchInfo.worktreePath ?? null,
          comments: parsed.comments?.length || 0,
        });
        try { targetClient.ws.send(JSON.stringify(parsed)); } catch {}
      }
      return;
    }
  },
});

// ── Change detection — notify browsers ──────────────────────────────

// ── File watcher (chokidar) ─ real-time change detection ───────────────

function notifyWatchingBrowsers(sessionId: string, changedWorktrees: string[]): void {
  const changedCanonical = new Set(changedWorktrees.map((p) => normalizeFsPath(p)));
  // Include any matching logical display paths (e.g. symlinked ~/.pi/sandboxes/...) alongside
  // canonical paths so browsers match stale tabs regardless of Stow/symlinked home dirs.
  const reportedSet = new Set(changedWorktrees);
  for (const entry of onDiskVerifiedSandboxes.values()) {
    if (changedCanonical.has(normalizeFsPath(entry.canonicalPath))) {
      reportedSet.add(entry.worktree.path);
    }
  }
  for (const client of piClients.values() as Iterable<PiClient>) {
    for (const wt of client.session.worktrees) {
      if (changedCanonical.has(normalizeFsPath(wt.path))) {
        reportedSet.add(wt.path);
      }
    }
  }
  const reportedWorktrees = Array.from(reportedSet);
  sendToMatchingBrowsers(
    (_browser, watchInfo) => {
      if (!watchInfo?.sessionId) return false;
      if (watchInfo.sessionId === sessionId) return true;
      if (typeof watchInfo.worktreePath === "string" && changedCanonical.has(normalizeFsPath(watchInfo.worktreePath))) {
        return true;
      }
      const watchedClient = piClients.get(watchInfo.sessionId) as PiClient | undefined;
      return Boolean(watchedClient?.session.worktrees.some((wt) => changedCanonical.has(normalizeFsPath(wt.path))));
    },
    { type: "status_changed", sessionId, changedWorktrees: reportedWorktrees },
  );
}

let _chokidar: any = null;
import("chokidar").then(m => { _chokidar = m; log("chokidar loaded"); }).catch(e => log(`chokidar load failed: ${e.message}`));
const activeWatchers = new Map<string, { watcher: any; debounceTimer: ReturnType<typeof setTimeout> | null }>();

const chokidarRetries = new Map<string, number>();
const MAX_CHOKIDAR_RETRIES = 10;

/** Gitignored paths for chokidar: whole top-level dirs plus nested prefixes. */
function getGitIgnoredDirs(worktreePath: string): GitIgnoredWatchFilter {
  try {
    const raw = execFileSync(GIT_BIN, buildSafeGitArgs(GIT_BIN, worktreePath, ["ls-files", "-oi", "--directory", "--exclude-standard"]), {
      cwd: worktreePath, encoding: "utf-8", timeout: 5000, env: buildSafeGitEnv(),
      stdio: ["ignore", "pipe", "ignore"], maxBuffer: 5 * 1024 * 1024,
    }).trim();
    const filter = parseGitIgnoredWatchFilter(raw);
    slog.info("gitignored watch filter", { worktreePath, topLevel: [...filter.topLevel].join(",") || "(none)", nested: filter.nested.length });
    return filter;
  } catch (e: any) {
    slog.error("getGitIgnoredDirs failed", { worktreePath, err: e.message });
    return { topLevel: new Set(), nested: [] };
  }
}

/** Get the global gitignore file path (cached once per server lifetime). */
let cachedGlobalGitignore: string | null | undefined;
function getGlobalGitignore(): string | null {
  if (cachedGlobalGitignore !== undefined) return cachedGlobalGitignore;
  try {
    const result = execFileSync(GIT_BIN, ["config", "--global", "core.excludesfile"], {
      encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (result) {
      if (result.startsWith("~")) {
        const home = process.env.HOME;
        if (!home) {
          log("getGlobalGitignore: HOME unset, skipping tilde expansion");
          cachedGlobalGitignore = null;
          return null;
        }
        cachedGlobalGitignore = path.join(home, result.slice(1));
        return cachedGlobalGitignore;
      }
      cachedGlobalGitignore = result;
      return cachedGlobalGitignore;
    }
  } catch { log("getGlobalGitignore: no global core.excludesfile configured"); }
  cachedGlobalGitignore = null;
  return null;
}

function startWatching(sessionId: string, worktreePath: string) {
  const retryKey = `${sessionId}:${worktreePath}`;
  if (!_chokidar) {
    const retries = chokidarRetries.get(retryKey) || 0;
    if (retries >= MAX_CHOKIDAR_RETRIES) {
      slog.error("chokidar failed to load", { worktreePath, retries: MAX_CHOKIDAR_RETRIES });
      return;
    }
    chokidarRetries.set(retryKey, retries + 1);
    setTimeout(() => startWatching(sessionId, worktreePath), 1000 * Math.min(retries + 1, 5));
    return;
  }
  chokidarRetries.delete(retryKey);
  const key = `${sessionId}:${worktreePath}`;
  if (activeWatchers.has(key)) {
    slog.debug("startWatching already active", { worktreePath });
    return;
  }

  let gitIgnoredDirs = getGitIgnoredDirs(worktreePath);
  slog.info("starting chokidar watch", { worktreePath });

  const watcher = _chokidar.watch(worktreePath, {
    ignoreInitial: true,
    persistent: true,
    ignored: (filePath: string) => {
      const rel = path.relative(worktreePath, filePath);
      if (rel === "") return false;
      if (rel.startsWith("..")) return true;
      const relPosix = rel.split(path.sep).join("/");
      return isGitIgnoredRelPath(relPosix, gitIgnoredDirs);
    },
    depth: 20,
  });

  const state = { watcher, debounceTimer: null as ReturnType<typeof setTimeout> | null, gitignoreWatcher: null as any };
  activeWatchers.set(key, state);

  const onChange = () => {
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      notifyWatchingBrowsers(sessionId, [worktreePath]);
    }, 500);
  };

  watcher.on("add", onChange);
  watcher.on("change", onChange);
  watcher.on("unlink", onChange);
  watcher.on("addDir", onChange);
  watcher.on("unlinkDir", onChange);

  // Watch .gitignore files for changes and refresh ignored dirs.
  // Note: refreshing gitIgnoredDirs only affects event filtering for future changes.
  // Chokidar won't start watching previously-ignored dirs that become un-ignored,
  // and won't release watchers for newly-ignored dirs (they just get filtered).
  // A pidiff restart is needed for full gitignore changes to take effect.
  const gitignoreFiles = [path.join(worktreePath, ".gitignore")];
  const globalGitignore = getGlobalGitignore();
  if (globalGitignore) gitignoreFiles.push(globalGitignore);

  try {
    const gitignoreWatcher = _chokidar.watch(gitignoreFiles, {
      ignoreInitial: true,
      persistent: true,
    });
    gitignoreWatcher.on("change", () => {
      slog.info("gitignore changed, refreshing ignored dirs", { worktreePath });
      gitIgnoredDirs = getGitIgnoredDirs(worktreePath);
    });
    state.gitignoreWatcher = gitignoreWatcher;
  } catch (e: any) { slog.warn("gitignore watcher setup failed", { err: e.message }); }
}

function stopWatching(sessionId: string, worktreePath: string) {
  const key = `${sessionId}:${worktreePath}`;
  const state = activeWatchers.get(key);
  if (state) {
    log(`stopping chokidar watch: ${worktreePath}`);
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.watcher.close();
    if (state.gitignoreWatcher) state.gitignoreWatcher.close();
    activeWatchers.delete(key);
  }
}

function stopAllWatchers(sessionId: string) {
  for (const [key, state] of activeWatchers) {
    if (key.startsWith(`${sessionId}:`)) {
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
      state.watcher.close();
      if (state.gitignoreWatcher) state.gitignoreWatcher.close();
      activeWatchers.delete(key);
    }
  }
}

// Periodically refresh worktree list asynchronously (skipped when no browser is connected)
let worktreeRefreshInFlight = false;
async function refreshWorktreesForAllSessions(): Promise<void> {
  if (worktreeRefreshInFlight || piClients.size === 0) return;
  worktreeRefreshInFlight = true;
  try {
    for (const [sessionId, client] of [...(piClients.entries() as Iterable<[string, PiClient]>)]) {
      try {
        const freshRaw = await getWorktreesAsync(client.session.cwd);
        if (piClients.get(sessionId) !== client) continue;
        const sandbox = client.session.sandbox === "podman"
          ? inspectVerifiedPodmanSandbox(client.session.cwd)
          : null;
        const freshOwn = tagOwnWorktrees(client.session.cwd, client.session.branch, freshRaw, sandbox);
        if (worktreesFingerprint(client.ownWorktrees) !== worktreesFingerprint(freshOwn)) {
          // Start/stop watchers for new/removed own worktrees
          const oldPaths = new Set(client.ownWorktrees.map((w: WorktreeInfo) => w.path));
          const newPaths = new Set(freshOwn.map((w) => w.path));
          for (const wt of freshOwn) {
            if (!oldPaths.has(wt.path)) startWatching(sessionId, wt.path);
          }
          for (const wt of client.ownWorktrees) {
            if (!newPaths.has(wt.path)) stopWatching(sessionId, wt.path);
          }
          client.ownWorktrees = freshOwn;
        }
      } catch (e: any) { slog.warn("worktreeRefresh error", { sessionId, err: e?.message }); }
    }
    // Revalidate and refresh any on-disk verified Podman sandboxes so deleted/tampered
    // or re-targeted sandboxes are dropped and branch/head changes stay up to date.
    for (const [key, entry] of [...onDiskVerifiedSandboxes.entries()]) {
      const stillValid = inspectVerifiedPodmanSandbox(entry.canonicalPath);
      const stillSameRepo = stillValid
        ? (PROJECT_CWD
            ? await repoCheckoutMatcher.matchesAsync(stillValid.workspaceDir)
            : resolveGitCommonDir(GIT_BIN, stillValid.sourceCwd) === entry.repoKey)
        : false;
      if (!stillValid || !stillSameRepo) {
        onDiskVerifiedSandboxes.delete(key);
        stopOnDiskSandboxWatchers(entry.canonicalPath);
        continue;
      }
      const freshRaw = await getWorktreesAsync(stillValid.workspaceDir);
      const primary = freshRaw[0];
      entry.worktree = {
        ...entry.worktree,
        path: stillValid.displayWorkspacePath,
        branch: primary?.branch || getBranch(stillValid.workspaceDir) || "(unknown)",
        head: primary?.head || getHead(stillValid.workspaceDir),
      };
    }
    syncMergedWorktreesAcrossSessions();
  } finally {
    worktreeRefreshInFlight = false;
  }
}

const worktreeRefreshInterval = setInterval(() => {
  if (browserClients.size === 0) return;
  void refreshWorktreesForAllSessions();
}, 10000);
if (worktreeRefreshInterval.unref) worktreeRefreshInterval.unref();

// ── Start ───────────────────────────────────────────────────────────

// Write PID file for lockfile-based management (before start so /pidiff stop works during startup)
// and remove it on exit. Control files live in .pi/run; dead pre-#1020 .pi/tmp copies are cleaned (#1020).
const cleanupPidFile = registerServerPidFile(PROJECT_CWD, (msg) => log(msg));
process.on("exit", cleanupPidFile);

start();
