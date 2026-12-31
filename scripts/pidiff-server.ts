#!/usr/bin/env node
/**
 * pidiff-server — thin browser UI client consuming `pi-ws-server` (#1892). One per machine with a hub: it shows the
 * sessions of all projects that the hub knows.
 *
 * Serves the `/pidiff` React UI over HTTP and `/ws/browser` WebSockets while
 * sourcing live session discovery, worktrees, git diffs, commits, file contents,
 * change invalidations (`diff.changed`), and review publishing (`diff.review`)
 * exclusively over `pi-ws-server` `/ws/client` RPCs.
 *
 * Hosts zero `/ws/pi` sockets and requires zero local disk access to peer workspaces.
 */

import * as fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  isAllowedDaemonOrigin,
  isLocalHostClient,
  isLoopbackBindAddress,
  isValidDaemonHostHeader,
  parseBindAddress,
  resolveLocalProbeHost,
} from "../extensions/shared/lan-host.ts";
import { RUNNING_VERSION } from "../extensions/shared/daemon-version.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import { createWsHubClient, type WsHubClient } from "../extensions/shared/ws-hub-client.ts";
import {
  DEFAULT_PI_WS_PORT,
  type WsHubEventMessage,
  type WsHubSessionRecord,
} from "../extensions/shared/ws-hub-protocol.ts";
import { writePidiffLock } from "../extensions/pidiff/lockfile.ts";
import { getSetting } from "../extensions/orchestrator/project-settings.ts";
import { checkHealth, ensureUiBuilt } from "../extensions/shared/daemon-health.ts";
import { normalizeRemoteMachinesList } from "../extensions/shared/remote-machines.ts";
import { buildRexAttachPlan } from "../extensions/shared/rex-remote.ts";
import {
  parseBindArgFromArgv,
  parseRequestUrl,
  rejectInvalidRequestUrl,
  rejectInvalidUpgradeUrl,
  resolveUiDir,
} from "./daemon-shared.ts";
import {
  resolveRequestDiffsParams,
  type FileContentsData,
  type GitLogEntry,
  type WorktreeInfo,
} from "./pidiff-git-diff.ts";
import { serveUi } from "./serve-ui.ts";

const slog = createLogger("pidiff");
const _require = createRequire(import.meta.url);
const { WebSocketServer } = _require("ws");

const DEFAULT_PORT = 19290;
const WS_OPEN = 1;
const BROWSER_PING_MS = 30_000;
const CLOSE_GRACE_MS = 500;
/** The page waits longer than this (DEFAULT_REQUEST_TIMEOUT_MS in diff-session-controller.ts). */
const DIFF_RPC_TIMEOUT_MS = 45_000;
const HYDRATE_FILE_CONCURRENCY = 8;

export interface PiDiffSessionInfo {
  sessionId: string;
  cwd: string;
  canonicalPath?: string;
  branch: string;
  repo: string;
  worktrees: WorktreeInfo[];
  sandbox?: "podman";
  containerName?: string;
  peerName?: string;
  remote?: boolean;
  machine?: string | null;
  remoteAttachCommand?: string | null;
}

interface TrackedSession {
  record: WsHubSessionRecord;
  session: PiDiffSessionInfo;
  ownWorktrees: WorktreeInfo[];
}

interface BrowserWatchInfo {
  sessionId: string | null;
  targetSessionId: string | null;
  worktreePath: string | null;
  displayWorktreePath?: string;
}

interface DiffChangesRpcResponse {
  mode: "branch" | "commits";
  committed: Array<FileContentsData & { oldName?: string; deferred?: boolean; baseRef?: string; headRef?: string }>;
  staged: Array<FileContentsData & { oldName?: string; deferred?: boolean }>;
  unstaged: Array<FileContentsData & { oldName?: string; deferred?: boolean }>;
  branch: string;
  cwd: string;
  fromRef?: string;
  toRef?: string;
  defaultBranch?: string;
  commits?: GitLogEntry[];
}

interface DiffWorktreesRpcResponse {
  cwd: string;
  canonicalPath?: string;
  branch: string;
  repo: string;
  worktrees: WorktreeInfo[];
  sandbox?: "podman";
  containerName?: string;
  peerName?: string;
}

interface DiffCommitsRpcResponse {
  commits: GitLogEntry[];
  cwd: string;
  branch: string;
}

export interface StartPidiffServerOptions {
  port?: number;
  bind?: string;
  uiDir?: string;
  wsHubUrl?: string;
  wsHubToken?: string;
  wsLockfilePath?: string;
  /** Record this server in `~/.pi/pidiff-server.lock`. */
  writeLock?: boolean;
  registerSignalHandlers?: boolean;
  isLocalClient?: (remoteAddress: string | undefined, bind: string, localAddress: string | undefined) => boolean;
  /** For tests: a hub without a connection. */
  createHubClient?: typeof createWsHubClient;
}

export interface PidiffServerHandle {
  readonly port: number;
  readonly bind: string;
  readonly wsClient: WsHubClient;
  getSessions(): PiDiffSessionInfo[];
  stop(): Promise<void>;
}

function normalizePathSafe(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  return trimmed.replace(/\/+$/, "");
}

function resolveWsHubUrl(opts: StartPidiffServerOptions): string {
  if (opts.wsHubUrl) return opts.wsHubUrl;
  const envUrl = (process.env.PI_WS_URL || "").trim();
  if (envUrl) return envUrl;

  const envHost = (process.env.PI_WS_HOST || "").trim();
  const envPort = Number.parseInt((process.env.PI_WS_PORT || "").trim(), 10);
  if (envHost || (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535)) {
    const host = envHost || resolveLocalProbeHost(parseBindAddress(process.env.PI_WS_BIND) ?? DEFAULT_BIND_ADDRESS);
    const port = Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : DEFAULT_PI_WS_PORT;
    return `ws://${formatHostForUrl(host)}:${port}/ws/client`;
  }

  const lockPath = opts.wsLockfilePath || process.env.PI_WS_LOCKFILE?.trim() || path.join(os.homedir(), ".pi", "pi-ws-server.lock");
  try {
    const st = fs.lstatSync(lockPath);
    if (st.isFile() && st.size <= 4096) {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      const port = Number(parsed?.port);
      const bind = typeof parsed?.bind === "string" && parsed.bind ? parsed.bind : DEFAULT_BIND_ADDRESS;
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        const host = resolveLocalProbeHost(bind);
        return `ws://${formatHostForUrl(host)}:${port}/ws/client`;
      }
    }
  } catch {
    // The hub has not started yet: it will be where the settings say.
  }

  const host = resolveLocalProbeHost(parseBindAddress(getSetting(os.homedir(), "pi_ws_bind")) ?? DEFAULT_BIND_ADDRESS);
  return `ws://${formatHostForUrl(host)}:${Number(getSetting(os.homedir(), "pi_ws_port")) || DEFAULT_PI_WS_PORT}/ws/client`;
}

/** The ports of the web pages that run now, by name. Null when the hub does not answer. */
async function fetchRunningPages(wsHubUrl: string): Promise<Record<string, number> | null> {
  try {
    const res = await fetch(new URL("/api/health", wsHubUrl.replace(/^ws/, "http")), { signal: AbortSignal.timeout(2_000) });
    return res.ok ? ((await res.json()).runningPages ?? null) : null;
  } catch (error) {
    slog.debug("running_pages_unknown", { error: String(error) });
    return null;
  }
}

function worktreesFingerprint(worktrees: readonly WorktreeInfo[]): string {
  return worktrees
    .map((w) => `${w.path}:${w.branch}:${w.isMain ? "1" : "0"}:${w.sandbox ?? ""}:${w.containerName ?? ""}:${w.peerName ?? ""}`)
    .sort()
    .join("|");
}

function resolveSessionRemoteAttachCommand(
  machineAlias: string | null,
  containerName: string | undefined,
  _workspaceDir: string,
  includeIdentityFile: boolean,
): string | null {
  if (!machineAlias) return null;
  try {
    const raw = getSetting(process.cwd(), "remote_machines");
    const normalized = normalizeRemoteMachinesList(raw, { mode: "lenient" });
    if (!normalized.ok) return null;
    const machine = normalized.value.find((m) => m.alias === machineAlias);
    if (!machine) return null;
    return buildRexAttachPlan(machine, {
      containerName: containerName?.trim() || undefined,
      remoteCaller: !includeIdentityFile,
    }).command;
  } catch {
    return null;
  }
}

function buildFallbackSession(record: WsHubSessionRecord): { session: PiDiffSessionInfo; ownWorktrees: WorktreeInfo[] } {
  const isPodman = record.backend === "podman";
  const peerName = isPodman ? (record.cname || record.sessionId) : record.cname;
  const isRemote = record.remote === true;
  const remoteMachine = isRemote && typeof record.machine === "string" && record.machine.trim() ? record.machine.trim() : null;
  const remoteAttachCommand = isRemote
    ? resolveSessionRemoteAttachCommand(remoteMachine, undefined, record.cwd, true)
    : null;
  const wt: WorktreeInfo = {
    path: record.cwd,
    branch: record.branch || "(unknown)",
    head: "",
    isMain: true,
    ...(isPodman ? { sandbox: "podman" as const, peerName } : {}),
  };
  return {
    ownWorktrees: [wt],
    session: {
      sessionId: record.sessionId,
      cwd: record.cwd,
      branch: record.branch || "",
      repo: record.project || path.basename(record.cwd) || "workspace",
      worktrees: [wt],
      ...(isPodman ? { sandbox: "podman" as const, peerName } : {}),
      ...(isRemote ? { remote: true } : {}),
      ...(remoteMachine ? { machine: remoteMachine } : {}),
      ...(remoteAttachCommand ? { remoteAttachCommand } : {}),
    },
  };
}

/**
 * Session that owns a worktree: one running in it, else one that lists it.
 * Several sessions can share a folder, and other machines can have the same path, so the
 * preferred session wins, then sessions on its machine. Falls back to the preferred session.
 */
export function findOwningSession<T extends Pick<TrackedSession, "session" | "ownWorktrees">>(
  entries: readonly T[],
  worktreePath: string,
  preferredSessionId?: string | null,
): T | null {
  const target = normalizePathSafe(worktreePath);
  const isTarget = (p: string | undefined) => Boolean(p) && normalizePathSafe(p!) === target;
  const runsIn = (e: T) => isTarget(e.session.cwd) || isTarget(e.session.canonicalPath);
  const lists = (e: T) => e.ownWorktrees.some((wt) => isTarget(wt.path) || isTarget(wt.canonicalPath));

  const preferred = preferredSessionId ? entries.find((e) => e.session.sessionId === preferredSessionId) : undefined;
  if (!preferred) return entries.find(runsIn) ?? entries.find(lists) ?? null;
  if (runsIn(preferred)) return preferred;
  const machine = preferred.session.machine ?? "";
  const near = [preferred, ...entries.filter((e) => e !== preferred && (e.session.machine ?? "") === machine)];
  return near.find(runsIn) ?? near.find(lists) ?? entries.find(runsIn) ?? entries.find(lists) ?? preferred;
}

export async function startPidiffServer(opts: StartPidiffServerOptions = {}): Promise<PidiffServerHandle> {
  const requestedPort =
    opts.port !== undefined
      ? opts.port
      : parseInt(process.env.PI_PIDIFF_PORT || "", 10) || DEFAULT_PORT;
  const rawBind =
    opts.bind ??
    parseBindArgFromArgv(process.argv, process.env.PI_WS_BIND, DEFAULT_BIND_ADDRESS);
  const listenAddress = parseBindAddress(rawBind) ?? DEFAULT_BIND_ADDRESS;
  const uiDir =
    opts.uiDir ?? resolveUiDir(process.argv[1], import.meta.url, "..", "extensions", "pidiff", "pidiff-ui", "dist");
  const wsHubUrl = resolveWsHubUrl(opts);
  const wsHubToken =
    opts.wsHubToken !== undefined
      ? opts.wsHubToken.trim() || undefined
      : opts.wsHubUrl !== undefined
        ? undefined
        : process.env.PI_WS_TOKEN?.trim() || undefined;
  const checkLocalClient =
    opts.isLocalClient ??
    ((remote: string | undefined, bind: string, local: string | undefined) =>
      isLocalHostClient(remote, bind, local));

  const sessions = new Map<string, TrackedSession>();
  const activeHubSessionIds = new Set<string>();
  const sessionGen = new Map<string, number>();
  const browserClients = new Set<any>();
  const browserWatchMap = new WeakMap<any, BrowserWatchInfo>();
  const browserRemoteAddrMap = new WeakMap<any, { remote?: string; local?: string }>();
  const browserRequestGen = new WeakMap<any, number>();

  let actualPort = requestedPort;
  let stopped = false;

  function bumpSessionGen(sessionId: string): number {
    const next = (sessionGen.get(sessionId) ?? 0) + 1;
    sessionGen.set(sessionId, next);
    return next;
  }

  function nextReqGen(ws: any): number {
    const next = (browserRequestGen.get(ws) ?? 0) + 1;
    browserRequestGen.set(ws, next);
    return next;
  }

  function safeBrowserSend(ws: any, payload: object): boolean {
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      browserClients.delete(ws);
      return false;
    }
  }

  function isBrowserLocal(ws: any): boolean {
    const sockAddr = browserRemoteAddrMap.get(ws);
    return checkLocalClient(sockAddr?.remote, listenAddress, sockAddr?.local);
  }

  function sanitizeSessionForClient(session: PiDiffSessionInfo, isLocal: boolean): PiDiffSessionInfo {
    if (isLocal || session.remote !== true || !session.machine) return session;
    const redactedCmd = resolveSessionRemoteAttachCommand(
      session.machine,
      session.containerName,
      session.cwd,
      false,
    );
    if (redactedCmd === session.remoteAttachCommand) return session;
    if (redactedCmd) {
      return { ...session, remoteAttachCommand: redactedCmd };
    }
    const { remoteAttachCommand: _omitted, ...rest } = session;
    return rest;
  }

  function broadcastToBrowsers(payload: object): void {
    const json = JSON.stringify(payload);
    for (const browser of browserClients) {
      if (browser.readyState !== WS_OPEN) continue;
      try {
        browser.send(json);
      } catch {
        browserClients.delete(browser);
      }
    }
  }

  function broadcastPerClient(buildPayload: (isLocal: boolean) => object): void {
    let localJson: string | undefined;
    let remoteJson: string | undefined;
    for (const browser of browserClients) {
      if (browser.readyState !== WS_OPEN) continue;
      const isLocal = isBrowserLocal(browser);
      const json = isLocal
        ? (localJson ??= JSON.stringify(buildPayload(true)))
        : (remoteJson ??= JSON.stringify(buildPayload(false)));
      try {
        browser.send(json);
      } catch {
        browserClients.delete(browser);
      }
    }
  }

  function sendToMatchingBrowsers(
    predicate: (browser: any, watchInfo: BrowserWatchInfo | undefined) => boolean,
    payload: object,
  ): void {
    const json = JSON.stringify(payload);
    for (const browser of browserClients) {
      if (browser.readyState !== WS_OPEN) continue;
      if (!predicate(browser, browserWatchMap.get(browser))) continue;
      try {
        browser.send(json);
      } catch {
        browserClients.delete(browser);
      }
    }
  }

  function buildMergedWorktrees(target: TrackedSession): WorktreeInfo[] {
    const merged: WorktreeInfo[] = target.ownWorktrees.map((wt) => ({ ...wt }));
    const seen = new Set(merged.map((wt) => normalizePathSafe(wt.path)));
    for (const other of sessions.values()) {
      if (other === target) continue;
      if (other.record.project !== target.record.project) continue;
      // Two repos can have the same folder name.
      const origins = [other.record.repo?.origin, target.record.repo?.origin];
      if (origins[0] && origins[1] && origins[0] !== origins[1]) continue;
      for (const wt of other.ownWorktrees) {
        const norm = normalizePathSafe(wt.path);
        if (seen.has(norm)) continue;
        seen.add(norm);
        merged.push({ ...wt, isMain: false });
      }
    }
    return merged;
  }

  function syncMergedWorktrees(skipBroadcastSessionId?: string): void {
    for (const entry of sessions.values()) {
      const merged = buildMergedWorktrees(entry);
      if (worktreesFingerprint(entry.session.worktrees) !== worktreesFingerprint(merged)) {
        entry.session.worktrees = merged;
        if (entry.session.sessionId !== skipBroadcastSessionId) {
          broadcastPerClient((isLocal) => ({
            type: "session_updated",
            session: sanitizeSessionForClient(entry.session, isLocal),
          }));
        }
      }
    }
  }

  function findOwningSessionForWorktree(worktreePath: string, preferredSessionId: string | null): TrackedSession | null {
    return findOwningSession([...sessions.values()], worktreePath, preferredSessionId);
  }

  /** The session can answer `diff.*` and works in a Git repo. */
  function hasDiffs(record: WsHubSessionRecord): boolean {
    if (!Array.isArray(record.capabilities) || !record.capabilities.includes("diff")) return false;
    return record.repo?.worktrees.length !== 0;
  }

  // ── `pi-ws-server` `/ws/client` connection ────────────────────────

  const wsClient = (opts.createHubClient ?? createWsHubClient)({
    url: wsHubUrl,
    token: wsHubToken,
    reconnect: true,
  });

  type DeferredFileInput = FileContentsData & {
    oldName?: string;
    deferred?: boolean;
    baseRef?: string;
    headRef?: string;
  };

  const peerHydratePools = new Map<string, { active: number; queue: Array<() => void> }>();
  async function withPeerHydrateSlot<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    let pool = peerHydratePools.get(sessionId);
    if (!pool) {
      pool = { active: 0, queue: [] };
      peerHydratePools.set(sessionId, pool);
    }
    if (pool.active >= HYDRATE_FILE_CONCURRENCY) {
      await new Promise<void>((resolve) => pool!.queue.push(resolve));
    }
    pool.active++;
    try {
      return await fn();
    } finally {
      pool.active--;
      const next = pool.queue.shift();
      if (next) next();
      else if (pool.active === 0) peerHydratePools.delete(sessionId);
    }
  }

  async function hydrateDeferredAreas(
    targetSessionId: string,
    worktreePath: string | undefined,
    areas: {
      committed: DeferredFileInput[];
      staged: DeferredFileInput[];
      unstaged: DeferredFileInput[];
    },
  ): Promise<{ committed: FileContentsData[]; staged: FileContentsData[]; unstaged: FileContentsData[] }> {
    const out: { committed: FileContentsData[]; staged: FileContentsData[]; unstaged: FileContentsData[] } = {
      committed: new Array(areas.committed.length),
      staged: new Array(areas.staged.length),
      unstaged: new Array(areas.unstaged.length),
    };
    const tasks: Array<{ area: "committed" | "staged" | "unstaged"; index: number; file: DeferredFileInput }> = [];

    for (const area of ["committed", "staged", "unstaged"] as const) {
      const files = areas[area];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (!f.deferred) {
          out[area][i] = {
            name: f.name,
            oldContents: f.oldContents,
            newContents: f.newContents,
            status: f.status,
            ...(f.oldName ? { oldName: f.oldName } : {}),
            ...(f.contentUnavailable ? { contentUnavailable: true, unavailableReason: f.unavailableReason } : {}),
          };
        } else {
          tasks.push({ area, index: i, file: f });
        }
      }
    }

    if (tasks.length === 0) return out;

    let cursor = 0;
    const workerCount = Math.min(HYDRATE_FILE_CONCURRENCY, tasks.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < tasks.length) {
          const { area, index, file: f } = tasks[cursor++];
          try {
            const file = await withPeerHydrateSlot(targetSessionId, () =>
              wsClient.rpc<FileContentsData>(
                "diff",
                "file",
                {
                  name: f.name,
                  oldName: f.oldName ?? f.name,
                  area,
                  status: f.status,
                  ...(worktreePath ? { worktreePath } : {}),
                  ...(f.baseRef ? { baseRef: f.baseRef } : {}),
                  ...(f.headRef ? { headRef: f.headRef } : {}),
                },
                { targetSessionId, timeoutMs: DIFF_RPC_TIMEOUT_MS },
              ),
            );
            out[area][index] = { ...file, ...(f.oldName ? { oldName: f.oldName } : {}) };
          } catch (err: any) {
            slog.warn("pidiff_hydrate_file_failed", {
              targetSessionId,
              file: f.name,
              area,
              error: err?.message ?? String(err),
            });
            out[area][index] = {
              name: f.name,
              oldContents: "",
              newContents: "",
              status: f.status,
              contentUnavailable: true,
              unavailableReason: "unavailable",
            };
          }
        }
      }),
    );

    return out;
  }

  async function fetchDiffChanges(
    targetSessionId: string,
    params: {
      mode: "branch" | "commits";
      worktreePath?: string;
      fromRef?: string;
      toRef?: string;
      includeCommits?: boolean;
      commitCount?: number;
    },
    displayCwd: string,
  ): Promise<{ diffPayload: object; commits?: GitLogEntry[] }> {
    const res = await wsClient.rpc<DiffChangesRpcResponse>(
      "diff",
      "changes",
      {
        mode: params.mode,
        ...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
        ...(params.fromRef ? { fromRef: params.fromRef } : {}),
        ...(params.toRef ? { toRef: params.toRef } : {}),
        ...(params.includeCommits ? { includeCommits: true, commitCount: params.commitCount ?? 30 } : {}),
      },
      { targetSessionId, timeoutMs: DIFF_RPC_TIMEOUT_MS },
    );

    const { committed, staged, unstaged } = await hydrateDeferredAreas(targetSessionId, params.worktreePath, {
      committed: res.committed ?? [],
      staged: res.staged ?? [],
      unstaged: res.unstaged ?? [],
    });

    return {
      diffPayload: {
        type: "diff_update",
        mode: res.mode || params.mode,
        committed,
        staged,
        unstaged,
        branch: res.branch || "",
        cwd: displayCwd || res.cwd,
        ...(res.fromRef ? { fromRef: res.fromRef } : {}),
        ...(res.toRef ? { toRef: res.toRef } : {}),
      },
      commits: res.commits,
    };
  }

  /** Without it the page takes a failed load for "No changes". */
  function sendDiffError(ws: any, mode: "branch" | "commits", cwd: string, expectedGen: number, err: any): void {
    if (ws.readyState !== WS_OPEN || (browserRequestGen.get(ws) ?? 0) !== expectedGen) return;
    safeBrowserSend(ws, { type: "diff_error", mode, cwd, error: err?.message ?? String(err) });
  }

  async function sendBranchDiffAndCommits(
    ws: any,
    targetSessionId: string,
    worktreePath: string | undefined,
    displayCwd: string,
    expectedGen: number,
  ): Promise<void> {
    try {
      const { diffPayload, commits } = await fetchDiffChanges(
        targetSessionId,
        { mode: "branch", worktreePath, includeCommits: true, commitCount: 30 },
        displayCwd,
      );
      if (ws.readyState !== WS_OPEN || (browserRequestGen.get(ws) ?? 0) !== expectedGen) return;
      safeBrowserSend(ws, diffPayload);
      safeBrowserSend(ws, { type: "commits-list", commits: commits ?? [], cwd: displayCwd });
    } catch (err: any) {
      slog.warn("pidiff_fetch_branch_diff_failed", {
        targetSessionId,
        worktreePath: worktreePath ?? null,
        error: err?.message ?? String(err),
      });
      sendDiffError(ws, "branch", displayCwd, expectedGen, err);
      if (err?.code === "peer_offline") {
        activeHubSessionIds.delete(targetSessionId);
        bumpSessionGen(targetSessionId);
        removeTrackedSession(targetSessionId);
      }
    }
  }

  async function upsertSessionFromRecord(record: WsHubSessionRecord): Promise<void> {
    if (stopped || !activeHubSessionIds.has(record.sessionId)) return;
    const gen = bumpSessionGen(record.sessionId);
    const isStillActive = () =>
      !stopped && activeHubSessionIds.has(record.sessionId) && sessionGen.get(record.sessionId) === gen;

    if (!hasDiffs(record)) {
      // A session can lose the capability or move to a folder without Git.
      if (sessions.has(record.sessionId)) {
        removeTrackedSession(record.sessionId);
      }
      return;
    }
    if (!isStillActive()) return;

    const existed = sessions.has(record.sessionId);
    let sessionInfo: PiDiffSessionInfo;
    let ownWorktrees: WorktreeInfo[];

    try {
      const wtRes = await wsClient.rpc<DiffWorktreesRpcResponse>(
        "diff",
        "worktrees",
        {},
        { targetSessionId: record.sessionId },
      );
      if (!isStillActive()) return;
      ownWorktrees = Array.isArray(wtRes.worktrees) ? wtRes.worktrees : [];
      const isRemote = record.remote === true;
      const remoteMachine = isRemote && typeof record.machine === "string" && record.machine.trim() ? record.machine.trim() : null;
      const sessionCwd = wtRes.cwd || record.cwd;
      const remoteAttachCommand = isRemote
        ? resolveSessionRemoteAttachCommand(remoteMachine, wtRes.containerName, sessionCwd, true)
        : null;
      sessionInfo = {
        sessionId: record.sessionId,
        cwd: sessionCwd,
        ...(wtRes.canonicalPath ? { canonicalPath: wtRes.canonicalPath } : {}),
        branch: wtRes.branch || record.branch || "",
        repo: wtRes.repo || record.project || path.basename(record.cwd) || "workspace",
        worktrees: ownWorktrees,
        ...(wtRes.sandbox ? { sandbox: wtRes.sandbox } : record.backend === "podman" ? { sandbox: "podman" as const } : {}),
        ...(wtRes.containerName ? { containerName: wtRes.containerName } : {}),
        ...(wtRes.peerName ? { peerName: wtRes.peerName } : record.cname ? { peerName: record.cname } : {}),
        ...(isRemote ? { remote: true } : {}),
        ...(remoteMachine ? { machine: remoteMachine } : {}),
        ...(remoteAttachCommand ? { remoteAttachCommand } : {}),
      };
    } catch (err: any) {
      // Never resurrect a session that disconnected while diff.worktrees was in flight.
      if (!isStillActive() || err?.code === "peer_offline" || err?.code === "connection_closed") {
        slog.debug("pidiff_worktrees_rpc_aborted_offline", {
          sessionId: record.sessionId,
          error: err?.message ?? String(err),
        });
        return;
      }
      if (err?.code === "unavailable") {
        // Its folder is no Git repo. When it becomes one, an update of the session brings its branch.
        removeTrackedSession(record.sessionId);
        return;
      }
      slog.debug("pidiff_worktrees_rpc_fallback", {
        sessionId: record.sessionId,
        error: err?.message ?? String(err),
      });
      const fallback = buildFallbackSession(record);
      sessionInfo = fallback.session;
      ownWorktrees = fallback.ownWorktrees;
    }

    if (!isStillActive()) return;

    const entry: TrackedSession = {
      record,
      session: sessionInfo,
      ownWorktrees,
    };
    sessions.set(record.sessionId, entry);

    entry.session.worktrees = buildMergedWorktrees(entry);
    syncMergedWorktrees(record.sessionId);

    if (existed) {
      broadcastPerClient((isLocal) => ({
        type: "session_updated",
        session: sanitizeSessionForClient(entry.session, isLocal),
      }));
    } else {
      slog.info("pidiff_session_added", {
        sessionId: record.sessionId,
        project: record.project,
        backend: record.backend,
      });
      broadcastPerClient((isLocal) => ({
        type: "session_added",
        session: sanitizeSessionForClient(entry.session, isLocal),
      }));
    }
  }

  function removeTrackedSession(sessionId: string): void {
    if (!sessions.delete(sessionId)) return;
    slog.info("pidiff_session_removed", { sessionId });
    broadcastToBrowsers({ type: "session_removed", sessionId });
    syncMergedWorktrees();
  }

  function handleDiffChangedEvent(ev: WsHubEventMessage): void {
    const sessionId = ev.sessionId;
    if (!sessionId) return;
    const entry = sessions.get(sessionId);
    if (!entry) return;

    const payload = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;
    const rawWorktrees = Array.isArray(payload.worktrees)
      ? payload.worktrees.filter((w): w is string => typeof w === "string" && w.length > 0)
      : [];
    const changedWorktrees =
      rawWorktrees.length > 0
        ? rawWorktrees
        : [typeof payload.cwd === "string" && payload.cwd ? payload.cwd : entry.session.cwd];
    const changedNorm = new Set(changedWorktrees.map(normalizePathSafe));

    const reportedSet = new Set(changedWorktrees);
    for (const s of sessions.values()) {
      for (const wt of s.session.worktrees) {
        if (changedNorm.has(normalizePathSafe(wt.path))) reportedSet.add(wt.path);
      }
    }
    const reportedWorktrees = Array.from(reportedSet);

    sendToMatchingBrowsers(
      (_browser, watchInfo) => {
        if (!watchInfo?.sessionId) return false;
        if (watchInfo.sessionId === sessionId || watchInfo.targetSessionId === sessionId) return true;
        if (watchInfo.worktreePath && changedNorm.has(normalizePathSafe(watchInfo.worktreePath))) return true;
        const watched = sessions.get(watchInfo.sessionId);
        return Boolean(watched?.session.worktrees.some((wt) => changedNorm.has(normalizePathSafe(wt.path))));
      },
      { type: "status_changed", sessionId, changedWorktrees: reportedWorktrees },
    );
  }

  async function syncInitialSessionsFromHub(): Promise<void> {
    try {
      const res = await wsClient.rpc<{ sessions: WsHubSessionRecord[] }>("session", "list");
      const list = Array.isArray(res?.sessions) ? res.sessions : [];
      const listedIds = new Set(list.map((r) => r.sessionId));
      for (const oldId of [...activeHubSessionIds]) {
        if (!listedIds.has(oldId)) {
          activeHubSessionIds.delete(oldId);
          bumpSessionGen(oldId);
        }
      }
      for (const id of listedIds) {
        activeHubSessionIds.add(id);
      }

      const shown = list.filter(hasDiffs);
      const activeIds = new Set(shown.map((rec) => rec.sessionId));
      // All at once: a remote session that answers slowly must not hold up the others.
      await Promise.all(shown.map((rec) => upsertSessionFromRecord(rec)));
      for (const existingId of [...sessions.keys()]) {
        if (!activeIds.has(existingId) || !activeHubSessionIds.has(existingId)) {
          removeTrackedSession(existingId);
        }
      }
      broadcastPerClient((isLocal) => ({
        type: "sessions-list",
        sessions: Array.from(sessions.values()).map((e) => sanitizeSessionForClient(e.session, isLocal)),
      }));
    } catch (err: any) {
      slog.warn("pidiff_hub_session_sync_failed", { error: err?.message ?? String(err) });
    }
  }

  wsClient.onWelcome((welcome) => {
    slog.info("pidiff_ws_hub_connected", { serverId: welcome.serverId, url: wsHubUrl });
    void syncInitialSessionsFromHub();
  });

  wsClient.onDisconnect(() => {
    const allIds = new Set<string>([...activeHubSessionIds, ...sessions.keys()]);
    for (const sid of allIds) {
      bumpSessionGen(sid);
    }
    activeHubSessionIds.clear();
    for (const sid of [...sessions.keys()]) {
      removeTrackedSession(sid);
    }
  });

  wsClient.onEvent((ev) => {
    if (ev.domain === "session") {
      const payload = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;
      if (ev.event === "session.joined" || ev.event === "session.updated") {
        const record = payload.session as WsHubSessionRecord | undefined;
        if (record && typeof record.sessionId === "string") {
          activeHubSessionIds.add(record.sessionId);
          void upsertSessionFromRecord(record);
        }
      } else if (ev.event === "session.left") {
        const sid = ev.sessionId ?? (typeof payload.sessionId === "string" ? payload.sessionId : undefined);
        if (sid) {
          activeHubSessionIds.delete(sid);
          bumpSessionGen(sid);
          removeTrackedSession(sid);
        }
      }
      return;
    }

    if (ev.domain === "diff" && ev.event === "diff.changed") {
      handleDiffChangedEvent(ev);
    }
  });

  // ── HTTP Server + Browser-only WebSocket (`/ws/browser`) ──────────

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = parseRequestUrl(req);
    if (!url) {
      rejectInvalidRequestUrl(res);
      return;
    }

    if (req.headers.host && !isValidDaemonHostHeader(req.headers.host, listenAddress)) {
      slog.warn("pidiff_rejected_host_header", { host: req.headers.host });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden host" }));
      return;
    }

    const origin = req.headers.origin || "";
    const originAllowed = !origin || isAllowedDaemonOrigin(origin, req.headers.host, listenAddress);
    const allowedOrigin = origin && originAllowed ? origin : `http://localhost:${actualPort}`;
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          version: RUNNING_VERSION,
          pid: process.pid,
          port: actualPort,
          bind: listenAddress,
          sessions: sessions.size,
          browsers: browserClients.size,
          wsHubConnected: wsClient.isConnected(),
          uptime: process.uptime(),
        }),
      );
      return;
    }

    if (url.pathname === "/api/pages") {
      if (req.method !== "GET") {
        res.writeHead(405, { "Content-Type": "application/json", Allow: "GET" });
        res.end(JSON.stringify({ error: "Method Not Allowed: only GET is supported" }));
        return;
      }
      void fetchRunningPages(wsHubUrl).then((pages) => {
        res.writeHead(pages ? 200 : 503, { "Content-Type": "application/json" });
        res.end(JSON.stringify(pages ?? { error: "The hub does not answer" }));
      });
      return;
    }

    if (url.pathname === "/api/sessions") {
      // Strict GET-only policy: any other method must fail closed with 405 (matches pidash-api).
      if (req.method !== "GET") {
        res.writeHead(405, { "Content-Type": "application/json", Allow: "GET" });
        res.end(JSON.stringify({ error: "Method Not Allowed: only GET is supported" }));
        return;
      }
      const isLocal = checkLocalClient(req.socket?.remoteAddress, listenAddress, req.socket?.localAddress);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          Array.from(sessions.values()).map((e) => sanitizeSessionForClient(e.session, isLocal)),
        ),
      );
      return;
    }

    serveUi(url.pathname, res, { uiDir, name: "pidiff-ui", log: (m) => slog.debug(m) });
  });

  const browserWss = new WebSocketServer({ noServer: true });

  browserWss.on("connection", (ws: any, req?: IncomingMessage) => {
    browserClients.add(ws);
    browserRemoteAddrMap.set(ws, {
      remote: req?.socket?.remoteAddress,
      local: req?.socket?.localAddress,
    });
    browserWatchMap.set(ws, { sessionId: null, targetSessionId: null, worktreePath: null });
    slog.debug("pidiff_browser_connected", { total: browserClients.size });

    const isLocal = isBrowserLocal(ws);
    const sessionList = Array.from(sessions.values()).map((e) => sanitizeSessionForClient(e.session, isLocal));
    safeBrowserSend(ws, { type: "sessions-list", sessions: sessionList });

    ws.on("message", (rawData: Buffer | string) => {
      let parsed: any;
      try {
        parsed = JSON.parse(typeof rawData === "string" ? rawData : rawData.toString("utf8"));
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;

      if (parsed.type === "watch") {
        const watchId = typeof parsed.sessionId === "string" ? parsed.sessionId : null;
        const entry = watchId ? sessions.get(watchId) : undefined;
        const gen = nextReqGen(ws);
        browserWatchMap.set(ws, {
          sessionId: watchId,
          targetSessionId: entry ? entry.session.sessionId : watchId,
          worktreePath: null,
        });
        if (entry) {
          void sendBranchDiffAndCommits(ws, entry.session.sessionId, undefined, entry.session.cwd, gen);
        }
        return;
      }

      if (parsed.type === "watch-worktree") {
        const watchInfo = browserWatchMap.get(ws);
        if (!watchInfo?.sessionId) return;
        const watched = sessions.get(watchInfo.sessionId);
        if (!watched) return;

        const requestedPath = typeof parsed.worktreePath === "string" && parsed.worktreePath
          ? parsed.worktreePath
          : watched.session.cwd;
        const requestedNorm = normalizePathSafe(requestedPath);

        const matchedWt = watched.session.worktrees.find(
          (w) =>
            normalizePathSafe(w.path) === requestedNorm ||
            (w.canonicalPath && normalizePathSafe(w.canonicalPath) === requestedNorm),
        );
        const isWatchedRoot =
          normalizePathSafe(watched.session.cwd) === requestedNorm ||
          (watched.session.canonicalPath && normalizePathSafe(watched.session.canonicalPath) === requestedNorm);

        const owner = findOwningSessionForWorktree(requestedPath, isWatchedRoot || matchedWt ? watched.session.sessionId : null);
        if (!owner || (!isWatchedRoot && !matchedWt && owner === watched)) {
          slog.warn("pidiff_watch_worktree_rejected", { requestedPath, sessionId: watchInfo.sessionId });
          return;
        }

        const displayPath = matchedWt?.path ?? (isWatchedRoot ? watched.session.cwd : owner.session.cwd);
        const rpcWorktreePath =
          normalizePathSafe(owner.session.cwd) === normalizePathSafe(displayPath) ? undefined : displayPath;

        browserWatchMap.set(ws, {
          sessionId: watchInfo.sessionId,
          targetSessionId: owner.session.sessionId,
          worktreePath: displayPath,
          displayWorktreePath: displayPath,
        });
        const gen = nextReqGen(ws);
        void sendBranchDiffAndCommits(ws, owner.session.sessionId, rpcWorktreePath, displayPath, gen);
        return;
      }

      if (parsed.type === "request-diffs") {
        const watchInfo = browserWatchMap.get(ws);
        if (!watchInfo?.sessionId) return;
        const targetId = watchInfo.targetSessionId || watchInfo.sessionId;
        const target = sessions.get(targetId) ?? sessions.get(watchInfo.sessionId);
        if (!target) return;

        const displayCwd = watchInfo.displayWorktreePath || watchInfo.worktreePath || target.session.cwd;
        const rpcWorktreePath =
          watchInfo.worktreePath && normalizePathSafe(watchInfo.worktreePath) !== normalizePathSafe(target.session.cwd)
            ? watchInfo.worktreePath
            : undefined;
        const resolved = resolveRequestDiffsParams(parsed);
        if (resolved.rejected) {
          slog.warn("pidiff_request_diffs_invalid_refs", {
            targetSessionId: target.session.sessionId,
            fromRef: parsed.fromRef,
            toRef: parsed.toRef,
          });
          safeBrowserSend(ws, {
            type: "diff_update",
            mode: "commits",
            committed: [],
            staged: [],
            unstaged: [],
            branch: target.session.branch,
            cwd: displayCwd,
          });
          return;
        }

        const gen = nextReqGen(ws);
        void fetchDiffChanges(
          target.session.sessionId,
          {
            mode: resolved.mode,
            worktreePath: rpcWorktreePath,
            fromRef: resolved.refs?.from,
            toRef: resolved.refs?.to,
          },
          displayCwd,
        )
          .then(({ diffPayload }) => {
            if (ws.readyState === WS_OPEN && (browserRequestGen.get(ws) ?? 0) === gen) {
              safeBrowserSend(ws, diffPayload);
            }
          })
          .catch((err: any) => {
            slog.warn("pidiff_request_diffs_failed", {
              targetSessionId: target.session.sessionId,
              error: err?.message ?? String(err),
            });
            sendDiffError(ws, resolved.mode, displayCwd, gen, err);
            if (err?.code === "peer_offline") {
              activeHubSessionIds.delete(target.session.sessionId);
              bumpSessionGen(target.session.sessionId);
              removeTrackedSession(target.session.sessionId);
            }
          });
        return;
      }

      if (parsed.type === "request-commits") {
        const watchInfo = browserWatchMap.get(ws);
        if (!watchInfo?.sessionId) return;
        const targetId = watchInfo.targetSessionId || watchInfo.sessionId;
        const target = sessions.get(targetId) ?? sessions.get(watchInfo.sessionId);
        if (!target) return;

        const displayCwd = watchInfo.displayWorktreePath || watchInfo.worktreePath || target.session.cwd;
        const rpcWorktreePath =
          watchInfo.worktreePath && normalizePathSafe(watchInfo.worktreePath) !== normalizePathSafe(target.session.cwd)
            ? watchInfo.worktreePath
            : undefined;

        const gen = nextReqGen(ws);
        void wsClient
          .rpc<DiffCommitsRpcResponse>(
            "diff",
            "commits",
            { count: 30, ...(rpcWorktreePath ? { worktreePath: rpcWorktreePath } : {}) },
            { targetSessionId: target.session.sessionId },
          )
          .then((res) => {
            if (ws.readyState !== WS_OPEN || browserRequestGen.get(ws) !== gen) return;
            safeBrowserSend(ws, { type: "commits-list", commits: res.commits ?? [], cwd: displayCwd });
          })
          .catch((err: any) => {
            slog.warn("pidiff_request_commits_failed", {
              targetSessionId: target.session.sessionId,
              error: err?.message ?? String(err),
            });
          });
        return;
      }

      if (parsed.type === "publish-review") {
        const sockAddr = browserRemoteAddrMap.get(ws);
        if (
          isLoopbackBindAddress(listenAddress) &&
          !checkLocalClient(sockAddr?.remote, listenAddress, sockAddr?.local)
        ) {
          slog.warn("pidiff_publish_review_rejected_nonlocal", {
            remoteAddress: sockAddr?.remote ?? "unknown",
          });
          safeBrowserSend(ws, {
            type: "publish-review-error",
            error: "Publishing review comments is restricted to localhost clients when pidiff is bound to loopback.",
          });
          return;
        }
        const watchInfo = browserWatchMap.get(ws);
        if (!watchInfo?.sessionId) return;
        const owner =
          (watchInfo.worktreePath
            ? findOwningSessionForWorktree(watchInfo.worktreePath, watchInfo.targetSessionId || watchInfo.sessionId)
            : null) ??
          sessions.get(watchInfo.targetSessionId || watchInfo.sessionId) ??
          sessions.get(watchInfo.sessionId);
        if (!owner) return;

        const comments = Array.isArray(parsed.comments) ? parsed.comments : [];
        if (comments.length === 0) return;

        slog.info("pidiff_review_published", {
          watchedSessionId: watchInfo.sessionId,
          targetSessionId: owner.session.sessionId,
          comments: comments.length,
        });
        void wsClient
          .rpc(
            "diff",
            "review",
            {
              comments,
              ...(typeof parsed.summary === "string" ? { summary: parsed.summary } : {}),
            },
            { targetSessionId: owner.session.sessionId },
          )
          .catch((err: any) => {
            slog.warn("pidiff_publish_review_rpc_failed", {
              targetSessionId: owner.session.sessionId,
              error: err?.message ?? String(err),
            });
            safeBrowserSend(ws, {
              type: "publish-review-error",
              error: err?.message ?? "Failed to deliver review comments to peer session.",
            });
          });
      }
    });

    ws.on("close", () => {
      browserClients.delete(ws);
      slog.debug("pidiff_browser_disconnected", { total: browserClients.size });
    });
    ws.on("error", () => {
      browserClients.delete(ws);
    });
  });

  server.on("upgrade", (req: IncomingMessage, socket: any, head: Buffer) => {
    const url = parseRequestUrl(req);
    if (!url) {
      rejectInvalidUpgradeUrl(socket);
      return;
    }

    if (req.headers.host && !isValidDaemonHostHeader(req.headers.host, listenAddress)) {
      slog.warn("pidiff_rejected_upgrade_host", { host: req.headers.host, pathname: url.pathname });
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const origin = req.headers.origin || "";
    if (origin && !isAllowedDaemonOrigin(origin, req.headers.host, listenAddress)) {
      slog.warn("pidiff_rejected_upgrade_origin", { origin, pathname: url.pathname });
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    if (url.pathname === "/ws/browser") {
      browserWss.handleUpgrade(req, socket, head, (ws: any) => {
        browserWss.emit("connection", ws, req);
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  });

  const pingInterval = setInterval(() => {
    for (const ws of browserClients) {
      if (ws.readyState === WS_OPEN) {
        try { ws.ping(); } catch {}
      }
    }
  }, BROWSER_PING_MS);
  if (typeof pingInterval.unref === "function") pingInterval.unref();

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      if (addr && typeof addr === "object") {
        actualPort = addr.port;
      }
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, listenAddress);
  });

  const removeLock = opts.writeLock ? writePidiffLock({ pid: process.pid, port: actualPort, bind: listenAddress }) : null;
  if (removeLock) process.on("exit", removeLock);

  wsClient.connect();
  slog.info("pidiff_server_listening", {
    port: actualPort,
    bind: listenAddress,
    wsHubUrl,
  });

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearInterval(pingInterval);
    // Ends listening at once, before the lock goes: nobody may find a server that is about to end.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    removeLock?.();
    wsClient.close();
    const browsers = [...browserClients];
    for (const ws of browsers) {
      try { ws.close(1001, "Server shutting down"); } catch {}
    }
    browserClients.clear();
    // Open pages must not hold up a stop or restart.
    const cut = setTimeout(() => {
      for (const ws of browsers) ws.terminate();
      server.closeAllConnections();
    }, CLOSE_GRACE_MS);
    browserWss.close();
    await closed;
    clearTimeout(cut);
  };

  if (opts.registerSignalHandlers) {
    const onSignal = (sig: string) => {
      slog.info("pidiff_server_signal", { signal: sig });
      void stop().finally(() => process.exit(0));
    };
    process.once("SIGTERM", () => onSignal("SIGTERM"));
    process.once("SIGINT", () => onSignal("SIGINT"));
  }

  return {
    port: actualPort,
    bind: listenAddress,
    wsClient,
    getSessions: () => Array.from(sessions.values()).map((e) => e.session),
    stop,
  };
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
  ensureUiBuilt(import.meta.url, "../extensions/pidiff/pidiff-ui", (message) => slog.info(message));
  void startPidiffServer({
    writeLock: true,
    registerSignalHandlers: true,
  }).catch(async (err: any) => {
    if (err?.code === "EADDRINUSE") {
      const port = parseInt(process.env.PI_PIDIFF_PORT || "", 10) || DEFAULT_PORT;
      const bind =
        parseBindAddress(
          parseBindArgFromArgv(process.argv, process.env.PI_WS_BIND, DEFAULT_BIND_ADDRESS),
        ) ?? DEFAULT_BIND_ADDRESS;
      if (await checkHealth(port, resolveLocalProbeHost(bind))) {
        slog.info("pidiff_server_already_running", { port, bind });
        process.exit(0);
      }
      process.stderr.write(`Port ${port} is already in use by another program.\n`);
    }
    slog.error("pidiff_server_fatal", { error: err?.message ?? String(err) });
    process.exit(1);
  });
}
