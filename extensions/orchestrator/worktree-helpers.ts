/**
 * Pure helpers for worktree visibility: COMS peer matching, safe cleanup guards,
 * formatting (/worktree list, /status, detail pane), prune parsing, and clipboard copy.
 */

import { execFile, spawn } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { hyperlink } from "@earendil-works/pi-tui";
import { sanitizePeerText } from "../coms/peer-text.js";
import { createLogger } from "../shared/logger.js";
import { resolveWsHubConnection } from "../shared/ws-hub-client.js";
import {
  countLinkedWorktrees,
  matchPathToWorktrees,
  type OpenPr,
  type WorktreeEntry,
} from "./git-helpers.js";

const log = createLogger("worktree-helpers");

export interface WorktreePeerInfo {
  name: string;
  project: string;
  cwd: string;
  busy: boolean;
  pid: number | null;
  purpose: string;
}

export interface WorktreeView extends WorktreeEntry {
  id: string;
  peers: WorktreePeerInfo[];
  peersUnverifiedReason?: string;
  pr?: OpenPr;
  headSubject?: string;
  statusLines?: string[];
}

export type GhPrListRunner = (cwd: string) => Promise<string>;

export interface FetchOpenPrsOptions {
  runner?: GhPrListRunner;
  ttlMs?: number;
  forceRefresh?: boolean;
}

const SAFE_PR_URL = /^https:\/\/[^\x00-\x1f\x7f\s]+$/;
const OPEN_PRS_TTL_MS = 15_000;
const OPEN_PRS_CACHE_MAX = 32;

const defaultGhPrListRunner: GhPrListRunner = (cwd) =>
  new Promise((resolve, reject) => {
    execFile(
      "gh",
      ["pr", "list", "--state", "open", "--limit", "100", "--json", "number,url,headRefName"],
      { cwd, timeout: 5000, encoding: "utf-8", maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(typeof stdout === "string" ? stdout : String(stdout));
      },
    );
  });

type OpenPrsStore = {
  cache: Map<string, { at: number; prs: Map<string, OpenPr> }>;
  inFlight: Map<string, Promise<Map<string, OpenPr>>>;
  gen: Map<string, number>;
};

const openPrsStoreByRunner = new WeakMap<GhPrListRunner, OpenPrsStore>();

function getOpenPrsStore(runner: GhPrListRunner): OpenPrsStore {
  let store = openPrsStoreByRunner.get(runner);
  if (!store) {
    store = { cache: new Map(), inFlight: new Map(), gen: new Map() };
    openPrsStoreByRunner.set(runner, store);
  }
  return store;
}

/** Clear cached open PRs (tests / manual invalidation). */
export function invalidateOpenPrsCache(cwd?: string, runner: GhPrListRunner = defaultGhPrListRunner): void {
  const store = openPrsStoreByRunner.get(runner);
  if (!store) return;
  if (cwd) {
    const key = path.resolve(cwd);
    store.gen.set(key, (store.gen.get(key) ?? 0) + 1);
    store.cache.delete(key);
    store.inFlight.delete(key);
  } else {
    for (const k of store.cache.keys()) store.gen.set(k, (store.gen.get(k) ?? 0) + 1);
    for (const k of store.inFlight.keys()) store.gen.set(k, (store.gen.get(k) ?? 0) + 1);
    store.cache.clear();
    store.inFlight.clear();
  }
}

/** Parse `gh pr list --json number,url,headRefName` output into a branch -> OpenPr map. */
export function parseOpenPrsByBranch(raw: string): Map<string, OpenPr> {
  const result = new Map<string, OpenPr>();
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) return result;
  for (const item of parsed) {
    if (
      item &&
      typeof item.headRefName === "string" &&
      item.headRefName.length > 0 &&
      Number.isInteger(item.number) &&
      item.number > 0 &&
      typeof item.url === "string" &&
      SAFE_PR_URL.test(item.url) &&
      !result.has(item.headRefName)
    ) {
      result.set(item.headRefName, { number: item.number, url: item.url });
    }
  }
  return result;
}

/**
 * Fetch open GitHub PRs keyed by head branch name in one batched `gh pr list` call.
 * Short-TTL cached per runner+cwd with generation ordering; fails open to an empty Map on any error.
 */
export async function fetchOpenPrsByBranchAsync(
  cwd: string,
  opts: FetchOpenPrsOptions = {},
): Promise<Map<string, OpenPr>> {
  const runner = opts.runner ?? defaultGhPrListRunner;
  const ttlMs = opts.ttlMs ?? OPEN_PRS_TTL_MS;
  const effectiveCwd = cwd || process.cwd();
  const key = path.resolve(effectiveCwd);
  const { cache, inFlight, gen } = getOpenPrsStore(runner);

  if (!opts.forceRefresh) {
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < ttlMs) {
      return new Map(cached.prs);
    }
    const pending = inFlight.get(key);
    if (pending) {
      return new Map(await pending);
    }
  }

  const myGen = (gen.get(key) ?? 0) + 1;
  gen.set(key, myGen);

  let promise!: Promise<Map<string, OpenPr>>;
  promise = (async (): Promise<Map<string, OpenPr>> => {
    try {
      const raw = await runner(effectiveCwd);
      const prs = parseOpenPrsByBranch(raw);
      if (gen.get(key) === myGen) {
        cache.delete(key);
        cache.set(key, { at: Date.now(), prs });
        while (cache.size > OPEN_PRS_CACHE_MAX) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
      }
      return prs;
    } catch (e: any) {
      log.debug("open_prs_fetch_failed", { cwd: effectiveCwd, error: e?.message || String(e) });
      return new Map();
    }
  })().finally(() => {
    if (inFlight.get(key) === promise) {
      inFlight.delete(key);
    }
  });

  inFlight.set(key, promise);
  return new Map(await promise);
}

export type RemoveGuardResult =
  | { allowed: true }
  | { allowed: false; reason: string; needsForce?: boolean };

export interface ReadLivePeersOptions {
  wsHubUrl?: string;
  wsHubToken?: string;
  env?: NodeJS.ProcessEnv;
  lockfilePath?: string;
  homeDir?: string;
  allowAmbientInNodeTest?: boolean;
  timeoutMs?: number;
  /** Retained for destructive removal guards; fails closed on malformed `/api/peers` payloads. */
  strict?: boolean;
}

export interface PeerInspectionResult {
  peers: WorktreePeerInfo[];
  verified: boolean;
  error?: string;
}

const DEFAULT_PEERS_QUERY_TIMEOUT_MS = 1_500;
const MAX_PEERS_BODY_BYTES = 2 * 1024 * 1024;

function fetchWsHubPeersRaw(
  httpBaseUrl: string,
  token: string | undefined,
  timeoutMs: number,
): Promise<{ ok: true; body: string } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL("/api/peers", httpBaseUrl);
    } catch {
      resolve({ ok: false, reason: "invalid_url" });
      return;
    }

    let settled = false;
    const finish = (res: { ok: true; body: string } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const transport = parsed.protocol === "https:" ? https : http;
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;

    const req = transport.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers,
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish({ ok: false, reason: `http_${res.statusCode ?? 0}` });
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
          totalBytes += buf.length;
          if (totalBytes > MAX_PEERS_BODY_BYTES) {
            req.destroy();
            finish({ ok: false, reason: "response_too_large" });
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          finish({ ok: true, body: Buffer.concat(chunks, totalBytes).toString("utf8") });
        });
      },
    );
    req.on("socket", (sock) => sock.unref?.());
    req.on("error", (err) => finish({ ok: false, reason: err.message }));
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, reason: "timeout" });
    });
    req.end();
  });
}

/**
 * Query live peers from `pi-ws-server` (`GET /api/peers` via `resolveWsHubConnection()`).
 * Zero legacy disk scanning; returns `{ peers: [], verified: false }` whenever the hub
 * is unconfigured, unreachable, returns a non-200 status, or returns a malformed payload
 * so destructive worktree cleanup guards fail closed during a hub outage.
 */
export async function inspectLiveComsPeers(
  _cwd: string,
  opts: ReadLivePeersOptions = {},
): Promise<PeerInspectionResult> {
  const conn = resolveWsHubConnection({
    wsHubUrl: opts.wsHubUrl,
    wsHubToken: opts.wsHubToken,
    env: opts.env,
    lockfilePath: opts.lockfilePath,
    homeDir: opts.homeDir,
    allowAmbientInNodeTest: opts.allowAmbientInNodeTest,
  });
  if (!conn) {
    return { peers: [], verified: false, error: "pi-ws-server unavailable" };
  }

  const timeoutMs =
    typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PEERS_QUERY_TIMEOUT_MS;
  const fetched = await fetchWsHubPeersRaw(conn.httpBaseUrl, conn.token, timeoutMs);
  if (!fetched.ok) {
    log.debug("ws_hub_peers_unreachable", { httpBaseUrl: conn.httpBaseUrl, reason: fetched.reason });
    return { peers: [], verified: false, error: `pi-ws-server unreachable (${fetched.reason})` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fetched.body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.debug("ws_hub_peers_invalid_json", { httpBaseUrl: conn.httpBaseUrl, error: msg });
    return { peers: [], verified: false, error: "malformed /api/peers response" };
  }

  const rawPeers = (parsed as { peers?: unknown } | null)?.peers;
  if (!Array.isArray(rawPeers)) {
    log.debug("ws_hub_peers_missing_array", { httpBaseUrl: conn.httpBaseUrl });
    return { peers: [], verified: false, error: "malformed /api/peers response" };
  }

  const peers: WorktreePeerInfo[] = [];
  for (const item of rawPeers) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const rawName =
      (typeof entry.cname === "string" && entry.cname.trim()) ||
      (typeof entry.name === "string" && entry.name.trim()) ||
      (typeof entry.sessionId === "string" && entry.sessionId.trim()) ||
      "";
    if (!rawName) continue;

    peers.push({
      name: sanitizePeerText(rawName, 40),
      project: sanitizePeerText(typeof entry.project === "string" ? entry.project : "", 60),
      cwd: typeof entry.cwd === "string" ? entry.cwd : "",
      busy: entry.status === "working" || entry.busy === true,
      pid: typeof entry.pid === "number" && Number.isInteger(entry.pid) ? entry.pid : null,
      purpose: sanitizePeerText(typeof entry.purpose === "string" ? entry.purpose : "", 120),
    });
  }
  return { peers, verified: true };
}

/**
 * Query live peers from `pi-ws-server` (`GET /api/peers`), returning an empty array when unreachable.
 */
export async function readLiveComsPeers(
  cwd: string,
  opts: ReadLivePeersOptions = {},
): Promise<WorktreePeerInfo[]> {
  return (await inspectLiveComsPeers(cwd, opts)).peers;
}

/** Match live COMS peers (and optional open PRs by branch) to worktrees. */
export function attachPeersToWorktrees(
  worktrees: readonly WorktreeEntry[],
  peers: readonly WorktreePeerInfo[],
  prsByBranch?: ReadonlyMap<string, OpenPr>,
  peersUnverifiedReason?: string,
): WorktreeView[] {
  const views: WorktreeView[] = worktrees.map((wt) => {
    const pr = wt.branch ? prsByBranch?.get(wt.branch) : undefined;
    return {
      ...wt,
      id: wt.path,
      peers: [],
      ...(peersUnverifiedReason ? { peersUnverifiedReason } : {}),
      ...(pr ? { pr } : {}),
    };
  });
  for (const peer of peers) {
    if (!peer.cwd) continue;
    const matched = matchPathToWorktrees(peer.cwd, views);
    if (matched) matched.peers.push(peer);
  }
  for (const view of views) {
    view.peers.sort((a, b) => a.name.localeCompare(b.name));
  }
  return views;
}

/**
 * Guard `git worktree remove`: fails closed on main, current, live COMS peer,
 * unverifiable COMS peer state, locked, dirty, or unknown dirty state worktrees.
 * Main, current, active/unverifiable COMS peers, and locked worktrees are strictly
 * hard-blocked (`needsForce: false`). Dirty or unknown-dirty worktrees return
 * `needsForce: true` unless `options.force` is explicitly set.
 */
export function canRemoveWorktree(
  wt: WorktreeView,
  options?: { force?: boolean },
): RemoveGuardResult {
  if (wt.isMain) {
    return { allowed: false, reason: "Cannot remove the main worktree.", needsForce: false };
  }
  if (wt.isCurrent) {
    return { allowed: false, reason: "Cannot remove the current session's worktree.", needsForce: false };
  }
  if (wt.peers.length > 0) {
    const names = wt.peers.map((p) => p.name).join(", ");
    return {
      allowed: false,
      reason: `Cannot remove worktree with active COMS peer${wt.peers.length > 1 ? "s" : ""}: ${names}.`,
      needsForce: false,
    };
  }
  if (wt.peersUnverifiedReason) {
    return {
      allowed: false,
      reason: `Cannot verify active COMS peers (${wt.peersUnverifiedReason}) — refusing to remove worktree.`,
      needsForce: false,
    };
  }
  if (wt.locked) {
    const detail = wt.lockedReason ? ` (${wt.lockedReason})` : "";
    return {
      allowed: false,
      reason: `Worktree is locked${detail} — unlock it first.`,
      needsForce: false,
    };
  }
  if (!wt.prunable && !wt.bare && !options?.force) {
    if (wt.dirty === undefined) {
      return {
        allowed: false,
        reason: "Cannot verify clean working tree — refusing to remove worktree.",
        needsForce: true,
      };
    }
    if (wt.dirty.total > 0) {
      return {
        allowed: false,
        reason: `Worktree has ${wt.dirty.total} uncommitted change${wt.dirty.total === 1 ? "" : "s"} — commit or discard them first.`,
        needsForce: true,
      };
    }
  }
  return { allowed: true };
}

/**
 * Detect git stderr output indicating `git worktree remove` requires `--force`
 * (e.g. modified/untracked files or submodules). Strips single-quoted paths first
 * so path segments like `locked` or `--force` never misclassify Git's diagnostic.
 */
export function isGitForceRemoveError(detail: string): boolean {
  if (!detail) return false;
  const diagnostic = detail.replace(/'[^']*'/g, "''");
  if (/\blocked\b/i.test(diagnostic)) return false;
  return /\buse --force\b|contains modified or untracked files|working trees containing submodules/i.test(diagnostic);
}

/** Primary display label: branch name, detached short SHA, or (bare). */
export function formatWorktreeLabel(wt: Pick<WorktreeEntry, "branch" | "detached" | "bare" | "head">): string {
  if (wt.bare) return "(bare)";
  if (wt.branch) return wt.branch;
  const shortSha = wt.head ? wt.head.slice(0, 7) : "HEAD";
  return wt.detached ? `(detached ${shortSha})` : `(${shortSha})`;
}

/** Status tags for a worktree row. */
export function formatWorktreeTags(
  wt: Pick<WorktreeEntry, "isCurrent" | "isMain" | "locked" | "prunable">,
): string[] {
  const tags: string[] = [];
  if (wt.isCurrent) tags.push("[current]");
  if (wt.isMain) tags.push("[main]");
  if (wt.locked) tags.push("[locked]");
  if (wt.prunable) tags.push("[prunable]");
  return tags;
}

/** Compact dirty summary text (e.g. "clean", "~2 +1 ?3", "prunable", "unknown"). */
export function formatDirtyText(
  wt: Pick<WorktreeEntry, "dirty" | "prunable" | "bare">,
): string {
  if (wt.prunable) return "prunable";
  if (wt.bare) return "bare";
  if (!wt.dirty) return "unknown";
  if (wt.dirty.total === 0) return "clean";
  const parts: string[] = [];
  if (wt.dirty.modified > 0) parts.push(`~${wt.dirty.modified}`);
  if (wt.dirty.added > 0) parts.push(`+${wt.dirty.added}`);
  if (wt.dirty.deleted > 0) parts.push(`-${wt.dirty.deleted}`);
  if (wt.dirty.untracked > 0) parts.push(`?${wt.dirty.untracked}`);
  return parts.length > 0 ? parts.join(" ") : `${wt.dirty.total} dirty`;
}

/** Relative path from `cwd` when shorter/cleaner, else full path. */
export function displayWorktreePath(wtPath: string, cwd: string): string {
  if (!cwd) return wtPath;
  const rel = path.relative(cwd, wtPath);
  if (!rel) return ".";
  if (!rel.startsWith("..") || rel.split(path.sep).length <= 3) return rel;
  return wtPath;
}

/** Format compact table for `/worktree list` (OSC 8 hyperlinks in TUI, markdown links in headless). */
export function formatWorktreeTable(
  worktrees: readonly WorktreeView[],
  cwd: string,
  opts: { hyperlinks?: boolean } = {},
): string {
  if (worktrees.length === 0) return "Not in a git repository (no worktrees found).";
  const useHyperlinks = opts.hyperlinks ?? true;
  const linked = countLinkedWorktrees(worktrees);
  const header = `⊞ Worktrees (${worktrees.length} total, ${linked} linked):`;
  const hasAnyPr = worktrees.some((wt) => Boolean(wt.pr));

  const rows = worktrees.map((wt) => {
    const tags = formatWorktreeTags(wt).join(" ");
    const branch = formatWorktreeLabel(wt);
    const prPlain = wt.pr ? `#${wt.pr.number}` : hasAnyPr ? "-" : "";
    const prDisplay = wt.pr
      ? useHyperlinks
        ? hyperlink(prPlain, wt.pr.url)
        : `[${prPlain}](${wt.pr.url})`
      : prPlain;
    const prWidth = useHyperlinks ? prPlain.length : prDisplay.length;
    const state = formatDirtyText(wt);
    const peer =
      wt.peers.length === 0
        ? ""
        : wt.peers.length === 1
          ? `@${wt.peers[0].name}`
          : `@${wt.peers[0].name} +${wt.peers.length - 1}`;
    const relPath = displayWorktreePath(wt.path, cwd);
    return { branch, tags, prDisplay, prWidth, state, peer, relPath };
  });

  const wBranch = Math.max(...rows.map((r) => r.branch.length));
  const wTags = Math.max(0, ...rows.map((r) => r.tags.length));
  const wPr = Math.max(0, ...rows.map((r) => r.prWidth));
  const wState = Math.max(...rows.map((r) => r.state.length));
  const wPeer = Math.max(0, ...rows.map((r) => r.peer.length));

  const lines = rows.map((r) => {
    const cols = [
      r.branch.padEnd(wBranch),
      ...(wTags > 0 ? [r.tags.padEnd(wTags)] : []),
      ...(wPr > 0 ? [r.prDisplay + " ".repeat(wPr - r.prWidth)] : []),
      r.state.padEnd(wState),
      ...(wPeer > 0 ? [r.peer.padEnd(wPeer)] : []),
      r.relPath,
    ];
    return `  ${cols.join("  ").trimEnd()}`;
  });

  return [header, ...lines].join("\n");
}

/** 1-line `Worktrees:` summary for `/status`; returns null when no linked worktrees exist. */
export function formatWorktreeStatusSummary(
  worktrees: readonly WorktreeEntry[],
): string | null {
  const linked = countLinkedWorktrees(worktrees);
  if (linked === 0) return null;
  const current = worktrees.find((wt) => wt.isCurrent);
  const where = current
    ? current.isMain
      ? "main checkout"
      : `current: ${formatWorktreeLabel(current)} [wt]`
    : `${worktrees.length} total`;
  return `⊞ Worktrees: ${linked} linked (${where})`;
}

/** Top-level entries inside an unregistered `.worktrees/<name>` dir that are safe runtime leftovers (#1504). */
export const SAFE_WORKTREE_GHOST_ENTRIES: ReadonlySet<string> = new Set([".pi", "graft"]);

export type GhostDirClassification =
  | { safe: true; entries: string[] }
  | {
      safe: false;
      reason: "symlink" | "not_dir" | "empty" | "unexpected_entries" | "unreadable";
      entries?: string[];
      unexpectedEntries?: string[];
      error?: string;
    };

export interface GhostPruneResult {
  ok: boolean;
  removed: string[];
  skipped: string[];
  error?: string;
}

/**
 * Classify whether a directory on disk is a safe unregistered worktree ghost shell
 * containing exclusively allowlisted runtime leftovers (`.pi`, `graft`) and zero user files.
 */
export function classifyGhostWorktreeDir(dirPath: string): GhostDirClassification {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (e: any) {
    return { safe: false, reason: "unreadable", error: e?.message || String(e) };
  }
  if (st.isSymbolicLink()) return { safe: false, reason: "symlink" };
  if (!st.isDirectory()) return { safe: false, reason: "not_dir" };

  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch (e: any) {
    return { safe: false, reason: "unreadable", error: e?.message || String(e) };
  }
  if (entries.length === 0) return { safe: false, reason: "empty", entries };

  const unexpectedEntries = entries.filter((name) => !SAFE_WORKTREE_GHOST_ENTRIES.has(name));
  if (unexpectedEntries.length > 0) {
    return { safe: false, reason: "unexpected_entries", entries, unexpectedEntries };
  }
  return { safe: true, entries };
}

/** Parse `git worktree prune -v` output (stdout + stderr) and optional `.worktrees/` ghost cleanup summary. */
export function formatPruneResult(
  stdout: string,
  stderr: string,
  code: number,
  ghosts?: GhostPruneResult,
): {
  ok: boolean;
  pruned: string[];
  removedGhosts: string[];
  skippedGhosts: string[];
  message: string;
} {
  if (code !== 0) {
    const detail = (stderr || stdout || "git worktree prune failed").trim();
    return {
      ok: false,
      pruned: [],
      removedGhosts: [],
      skippedGhosts: [],
      message: `Worktree prune failed: ${detail}`,
    };
  }
  const combined = [stdout, stderr].filter(Boolean).join("\n");
  const pruned = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const removedGhosts = ghosts?.removed ? [...ghosts.removed] : [];
  const skippedGhosts = ghosts?.skipped ? [...ghosts.skipped] : [];
  const ok = ghosts ? ghosts.ok : true;

  const sections: string[] = [];
  if (pruned.length > 0) {
    sections.push(
      `Pruned ${pruned.length} stale worktree${pruned.length === 1 ? "" : "s"}:\n${pruned.map((l) => `  • ${l}`).join("\n")}`,
    );
  }
  if (removedGhosts.length > 0) {
    sections.push(
      `Removed ${removedGhosts.length} ghost worktree dir${removedGhosts.length === 1 ? "" : "s"} under .worktrees/:\n${removedGhosts.map((n) => `  • .worktrees/${n}`).join("\n")}`,
    );
  }
  if (skippedGhosts.length > 0) {
    sections.push(
      `Skipped ${skippedGhosts.length} unregistered dir${skippedGhosts.length === 1 ? "" : "s"} under .worktrees/ (left untouched): ${skippedGhosts.join(", ")}`,
    );
  }
  if (ghosts && !ghosts.ok) {
    sections.push(
      `Ghost directory sweep skipped (${ghosts.error || "git worktree list failed"}).`,
    );
  }

  const message = sections.length > 0 ? sections.join("\n") : "No stale worktrees to prune.";
  return { ok, pruned, removedGhosts, skippedGhosts, message };
}

export interface CopyClipboardOptions {
  platform?: NodeJS.Platform;
  waylandDisplay?: string;
  runCommand?: (cmd: string, args: string[], text: string) => Promise<boolean>;
  isTTY?: boolean;
  writeStdout?: (data: string) => void;
}

export function runClipboardCommand(
  cmd: string,
  args: string[],
  text: string,
  timeoutMs = 2000,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
      let settled = false;
      const done = (ok: boolean) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        done(false);
      }, timeoutMs);
      if (timer.unref) timer.unref();
      child.on("error", () => { clearTimeout(timer); done(false); });
      child.on("close", (code) => { clearTimeout(timer); done(code === 0); });
      child.stdin.on("error", () => {});
      child.stdin.end(text);
    } catch {
      resolve(false);
    }
  });
}

/** Copy text to the system clipboard (pbcopy / clip / wl-copy / xclip / xsel / OSC 52 fallback). */
export async function copyTextToClipboard(
  text: string,
  opts: CopyClipboardOptions = {},
): Promise<{ ok: boolean; method?: string; error?: string }> {
  const platform = opts.platform ?? process.platform;
  const waylandDisplay = opts.waylandDisplay ?? process.env.WAYLAND_DISPLAY;
  const runCmd = opts.runCommand ?? runClipboardCommand;
  const isTTY = opts.isTTY ?? Boolean(process.stdout.isTTY);
  const writeStdout = opts.writeStdout ?? ((data: string) => { process.stdout.write(data); });

  const candidates: Array<{ cmd: string; args: string[]; label: string }> =
    platform === "darwin"
      ? [{ cmd: "pbcopy", args: [], label: "pbcopy" }]
      : platform === "win32"
        ? [{ cmd: "clip", args: [], label: "clip" }]
        : [
            ...(waylandDisplay ? [{ cmd: "wl-copy", args: ["--type", "text/plain"], label: "wl-copy" }] : []),
            { cmd: "xclip", args: ["-selection", "clipboard"], label: "xclip" },
            { cmd: "xsel", args: ["--clipboard", "--input"], label: "xsel" },
          ];

  for (const c of candidates) {
    if (await runCmd(c.cmd, c.args, text)) {
      log.debug("clipboard_copied", { method: c.label });
      return { ok: true, method: c.label };
    }
  }

  if (isTTY) {
    try {
      const encoded = Buffer.from(text, "utf-8").toString("base64");
      writeStdout(`\x1b]52;c;${encoded}\x07`);
      log.debug("clipboard_copied", { method: "osc52" });
      return { ok: true, method: "osc52" };
    } catch (e: any) {
      log.debug("clipboard_osc52_failed", { error: e?.message || String(e) });
    }
  }

  return { ok: false, error: "No clipboard utility found (pbcopy/wl-copy/xclip/xsel)." };
}
