/**
 * Working-directory (`cwd`) boundary guard & `bwrap` write-only kernel containment (issue #1732).
 *
 * Enforces the `outside_cwd_access` setting (`allow` | `ask` | `deny`, default `allow`):
 * - `allow`: unrestricted (fast no-op, identical to legacy Pi behavior).
 * - `ask`: prompts via bridged TUI/PiDash UI before any tool accesses paths outside `cwd`
 *   (fail-closed in headless/subagent/AFK contexts), and runs `bash` inside `bwrap` with
 *   a read-only host filesystem (`--ro-bind / /`) + writable `cwd` + explicitly approved paths.
 * - `deny`: blocks all outside-`cwd` tool access (`read`/`write`/`edit`/`grep`/`find`/`ls`/
 *   `bash`/`subagent`/`coms_peer_spawn`/local-file `fetch_content`) and wraps every `bash`
 *   command in `bwrap` write-only kernel containment so scripts written inside `cwd` get
 *   kernel `EROFS` if they try to modify files outside `cwd`.
 *
 * Reuses hardened path/symlink normalization primitives from `restricted-folders.ts` and
 * shell segmentation from `bash-policy.ts`. Keeps runtime imports strictly free of
 * `@earendil-works/*` and `typebox` so `scripts/pidash-api.ts` stays architecture-clean.
 */

import { spawn, spawnSync } from "node:child_process";
import { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { createLogger, type Logger } from "../shared/logger.js";
import {
  preprocessAnsiCQuotes,
  projectSettingsTrust,
  resolveEffectiveCwd,
  tokenize,
  unquotedSegments,
} from "./bash-policy.js";
import {
  getCachedSettingsLayers,
  type OutsideCwdAccessMode,
  resolveEffectiveOutsideCwdAccess,
  resolveMainCheckoutRoot,
  SETTINGS_FILENAMES,
  updateSettingsTransaction,
} from "./project-settings.js";
import {
  expandHomePath,
  isPathInsideFolder,
  normalizeToolPath,
  resolveCanonicalPath,
  type RestrictedFolderPromptUi,
} from "./restricted-folders.js";

const defaultLog = createLogger("cwd-boundary");

export type CwdBoundaryDecision = { block: true; reason: string } | undefined;

export interface CwdBoundarySessionGrant {
  scope: "path" | "directory" | "symlink";
  targetPath: string;
  /** Lexical symlink path inside `cwd` when `scope === "symlink"`. */
  symlinkPath?: string;
  createdAt: string;
}

export interface EvaluateCwdBoundaryInput {
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  toolCallId?: string | null;
  sessionId?: string | null;
  ui?: RestrictedFolderPromptUi | null;
  /** Optional explicit mode override (defaults to `resolveEffectiveOutsideCwdAccess(cwd, env)`). */
  mode?: OutsideCwdAccessMode;
  /** Optional explicit boundary root override (defaults to `resolveCwdBoundaryRoot(cwd, env, homeDir)`). */
  boundaryRoot?: string;
  /** Optional explicit allowlists override for unit tests (defaults to settings layers). */
  allowlists?: OutsideCwdAllowlists;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  log?: Logger;
}

export interface OutsideCwdAllowlists {
  outsidePaths: string[];
  outsideSymlinks: string[];
}

export interface BwrapCapabilities {
  available: boolean;
  overlaySupported: boolean;
  reason?: string;
}

// ── Choice Labels ──────────────────────────────────────────────────────────

export const CWD_CHOICE_DENY = "Deny";
export const CWD_CHOICE_ALLOW_ONCE = "Allow Once";
export const CWD_CHOICE_ALLOW_PATH_SESSION = "Allow Path (this session)";
export const CWD_CHOICE_ALLOW_DIR_SESSION = "Allow Directory (this session)";
export const CWD_CHOICE_ALLOW_SYMLINK_SESSION = "Allow Symlink (this session)";
export const CWD_CHOICE_ALWAYS_ALLOW_PATH = "Always Allow Path (add to outside_cwd_allowlist)";
export const CWD_CHOICE_ALWAYS_ALLOW_DIR = "Always Allow Directory (add to outside_cwd_allowlist)";
export const CWD_CHOICE_ALWAYS_ALLOW_SYMLINK = "Always Allow Symlink (add to outside_symlinks_cwd_allowlist)";
export const CWD_CHOICE_DECLINE_BWRAP_INSTALL = "No — do not install";

export function bwrapInstallChoice(label: string): string {
  return `Install bubblewrap now (${label})`;
}

// ── Session Grants & Per-Call Approved Writable Paths ──────────────────────

const SESSION_GRANTS_KEY = "__piConfigCwdBoundarySessionGrants";
const PER_CALL_WRITABLE_KEY = "__piConfigCwdBoundaryPerCallWritable";

function getSessionGrantMap(): Map<string, CwdBoundarySessionGrant[]> {
  const g = globalThis as Record<string, unknown>;
  let map = g[SESSION_GRANTS_KEY] as Map<string, CwdBoundarySessionGrant[]> | undefined;
  if (!map) {
    map = new Map<string, CwdBoundarySessionGrant[]>();
    g[SESSION_GRANTS_KEY] = map;
  }
  return map;
}

function getPerCallWritableMap(): Map<string, Set<string>> {
  const g = globalThis as Record<string, unknown>;
  let map = g[PER_CALL_WRITABLE_KEY] as Map<string, Set<string>> | undefined;
  if (!map) {
    map = new Map<string, Set<string>>();
    g[PER_CALL_WRITABLE_KEY] = map;
  }
  return map;
}

function normalizeSessionKey(sessionId?: string | null): string | null {
  if (typeof sessionId !== "string") return null;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function addCwdBoundarySessionGrant(
  sessionId: string | null | undefined,
  grant: Omit<CwdBoundarySessionGrant, "createdAt">,
): boolean {
  const key = normalizeSessionKey(sessionId);
  if (!key) return false;
  const map = getSessionGrantMap();
  const list = map.get(key) ?? [];
  const exists = list.some(
    (g) =>
      g.scope === grant.scope &&
      g.targetPath === grant.targetPath &&
      (g.symlinkPath ?? null) === (grant.symlinkPath ?? null),
  );
  if (!exists) {
    list.push({ ...grant, createdAt: new Date().toISOString() });
    map.set(key, list);
  }
  return true;
}

export function listCwdBoundarySessionGrants(sessionId?: string | null): CwdBoundarySessionGrant[] {
  const key = normalizeSessionKey(sessionId);
  if (!key) return [];
  return [...(getSessionGrantMap().get(key) ?? [])];
}

export function clearCwdBoundarySessionGrants(sessionId?: string | null): number {
  const map = getSessionGrantMap();
  const key = normalizeSessionKey(sessionId);
  if (!key) return 0;
  const count = map.get(key)?.length ?? 0;
  map.delete(key);
  return count;
}

function grantMatchesTarget(
  grant: CwdBoundarySessionGrant,
  canonicalTarget: string,
  escapingSymlink: EscapingSymlinkInfo | null,
): boolean {
  if (grant.scope === "symlink") {
    if (!escapingSymlink || !grant.symlinkPath) return false;
    return (
      escapingSymlink.symlinkPath === grant.symlinkPath &&
      escapingSymlink.canonicalLinkTarget === grant.targetPath &&
      isPathInsideFolder(canonicalTarget, grant.targetPath)
    );
  }
  if (grant.scope === "path") return canonicalTarget === grant.targetPath;
  return isPathInsideFolder(canonicalTarget, grant.targetPath);
}

function recordPerCallWritablePath(toolCallId: string | null | undefined, canonicalPath: string): void {
  if (!toolCallId) return;
  const map = getPerCallWritableMap();
  let set = map.get(toolCallId);
  if (!set) {
    set = new Set<string>();
    map.set(toolCallId, set);
  }
  set.add(canonicalPath);
}

export function consumePerCallWritablePaths(toolCallId?: string | null): string[] {
  if (!toolCallId) return [];
  const map = getPerCallWritableMap();
  const set = map.get(toolCallId);
  if (!set) return [];
  map.delete(toolCallId);
  return [...set];
}

export function collectApprovedWritablePaths(
  sessionId: string | null | undefined,
  toolCallId?: string | null,
): string[] {
  const out = new Set<string>();
  for (const g of listCwdBoundarySessionGrants(sessionId)) {
    out.add(g.targetPath);
  }
  for (const p of consumePerCallWritablePaths(toolCallId)) {
    out.add(p);
  }
  return [...out];
}

// ── Persistent Allowlists (`outside_cwd_allowlist` & `outside_symlinks_cwd_allowlist`) ──

export type OutsideCwdAllowlistKey = "outside_cwd_allowlist" | "outside_symlinks_cwd_allowlist";

function stringListOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/**
 * Load effective `outside_cwd_allowlist` and `outside_symlinks_cwd_allowlist`:
 * global entries always apply; project entries apply only when `.pi/pi-config-settings.json`
 * is untracked & non-symlinked (`projectSettingsTrust(cwd) === "untracked"`), matching
 * `dangerous_command_allowlist` so a cloned repo cannot smuggle allowlist entries.
 */
export function loadOutsideCwdAllowlists(cwd: string): OutsideCwdAllowlists {
  const layers = getCachedSettingsLayers(cwd, { verifyFresh: true });
  const trustProject = projectSettingsTrust(cwd) === "untracked";

  const gPaths = stringListOf((layers.global as Record<string, unknown>).outside_cwd_allowlist);
  const pPaths = trustProject
    ? stringListOf((layers.project as Record<string, unknown>).outside_cwd_allowlist)
    : [];
  const gLinks = stringListOf((layers.global as Record<string, unknown>).outside_symlinks_cwd_allowlist);
  const pLinks = trustProject
    ? stringListOf((layers.project as Record<string, unknown>).outside_symlinks_cwd_allowlist)
    : [];

  return {
    outsidePaths: Array.from(new Set([...gPaths, ...pPaths])),
    outsideSymlinks: Array.from(new Set([...gLinks, ...pLinks])),
  };
}

/**
 * Persist one entry into `outside_cwd_allowlist` or `outside_symlinks_cwd_allowlist`.
 * Mirrors `addDangerousAllowlistEntry`: writes to project scope when untracked, falls
 * back to global scope when project settings is tracked/symlinked, and refuses when trust
 * is unknown.
 */
export function addOutsideCwdAllowlistEntry(
  cwd: string,
  key: OutsideCwdAllowlistKey,
  entry: string,
  log: Logger = defaultLog,
): { ok: true; scope: "project" | "global" } | { ok: false; error: string } {
  const trimmed = entry.trim();
  if (!trimmed) return { ok: false, error: "empty allowlist entry" };

  const trust = projectSettingsTrust(cwd);
  if (trust === "unknown") {
    log.warn("outside_cwd_allowlist_persist_refused_trust_unknown", { key, cwd });
    return { ok: false, error: "cannot verify project settings trust (git check failed)" };
  }
  const scope: "project" | "global" = trust === "untracked" ? "project" : "global";
  for (let attempt = 0; attempt < 3; attempt++) {
    const layers = getCachedSettingsLayers(cwd, { verifyFresh: true });
    const scopeObj = (scope === "project" ? layers.project : layers.global) as Record<string, unknown>;
    const hadKey = Object.prototype.hasOwnProperty.call(scopeObj, key);
    const current = stringListOf(scopeObj[key]);
    if (current.includes(trimmed)) {
      return { ok: true, scope };
    }
    const res = updateSettingsTransaction(cwd, scope, [
      { key, value: [...current, trimmed], expected: { exists: hadKey, value: hadKey ? scopeObj[key] : undefined } },
    ]);
    if (res.ok) {
      log.info("outside_cwd_allowlist_added", { key, scope, entry: trimmed });
      return { ok: true, scope };
    }
    if (res.reason === "conflict" && attempt < 2) continue;
    log.error("outside_cwd_allowlist_persist_failed", { key, scope, error: res.error });
    return { ok: false, error: res.error ?? "failed to save setting" };
  }
  return { ok: false, error: "concurrent settings conflict while saving allowlist entry" };
}

interface ParsedSymlinkAllowEntry {
  lexicalLinkPath: string;
  pinnedCanonicalTarget: string | null;
}

function parseSymlinkAllowEntry(
  rawEntry: string,
  cwd: string,
  boundaryRoot: string,
  homeDir: string,
): ParsedSymlinkAllowEntry | null {
  const trimmed = rawEntry.trim();
  if (!trimmed) return null;
  const arrowIdx = trimmed.indexOf(" -> ");
  const linkPart = (arrowIdx === -1 ? trimmed : trimmed.slice(0, arrowIdx)).trim();
  const targetPart = arrowIdx === -1 ? null : trimmed.slice(arrowIdx + 4).trim();
  if (!linkPart) return null;

  const expandedLink = expandHomePath(linkPart, homeDir);
  const lexicalLinkPath = resolve(boundaryRoot, expandedLink);
  const pinnedCanonicalTarget = targetPart ? resolveCanonicalPath(targetPart, cwd, homeDir) : null;
  return { lexicalLinkPath, pinnedCanonicalTarget };
}

export interface EscapingSymlinkInfo {
  /** Lexical path to the symlink inside `cwd` (relative to `boundaryRoot` when possible). */
  symlinkPath: string;
  /** Canonical resolved target of that symlink outside `boundaryRoot`. */
  canonicalLinkTarget: string;
}

const SYMLINK_SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  ".worktrees",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  "__pycache__",
  "dist",
  "build",
  ".next",
  "target",
]);

const DEFAULT_SYMLINK_SCAN_MAX_DEPTH = 8;
const DEFAULT_SYMLINK_SCAN_MAX_ENTRIES = 10_000;

/**
 * Scan `cwd` (bounded walk, skipping heavy/ephemeral dirs including `.pi/tmp`) for symlinks
 * whose canonical target resolves outside the working-directory boundary root.
 * Never follows symlinked directories and skips dangling/unreadable symlinks.
 */
export function scanEscapingSymlinksInCwd(
  cwd: string,
  options?: { maxDepth?: number; maxEntries?: number; env?: NodeJS.ProcessEnv; homeDir?: string },
): EscapingSymlinkInfo[] {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? homedir();
  const boundaryRoot = resolveCwdBoundaryRoot(cwd, env);
  const canonicalRoot = resolveCanonicalPath(boundaryRoot, boundaryRoot, homeDir);
  const maxDepth = options?.maxDepth ?? DEFAULT_SYMLINK_SCAN_MAX_DEPTH;
  const maxEntries = options?.maxEntries ?? DEFAULT_SYMLINK_SCAN_MAX_ENTRIES;

  const found: EscapingSymlinkInfo[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: boundaryRoot, depth: 0 }];
  let scanned = 0;

  while (queue.length > 0 && scanned < maxEntries) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (scanned >= maxEntries) break;
      scanned++;
      const name = entry.name;
      const fullPath = join(current.dir, name);
      const rel = relative(boundaryRoot, fullPath);
      const relPosix = rel.split(sep).join("/");

      if (entry.isSymbolicLink()) {
        let canonicalTarget: string;
        try {
          canonicalTarget = realpathSync(fullPath);
        } catch {
          continue; // skip broken/dangling symlinks
        }
        if (!isPathInsideFolder(canonicalTarget, canonicalRoot)) {
          found.push({ symlinkPath: relPosix, canonicalLinkTarget: canonicalTarget });
        }
        continue; // never recurse into symlink targets
      }

      if (entry.isDirectory()) {
        if (current.depth >= maxDepth) continue;
        if (SYMLINK_SCAN_SKIP_DIRS.has(name)) continue;
        if (relPosix === ".pi/tmp" || relPosix.startsWith(".pi/tmp/")) continue;
        // Skip nested git repositories / submodules so their tracked symlinks are never auto-allowlisted (#1732).
        if (existsSync(join(fullPath, ".git"))) continue;
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }

  found.sort((a, b) => a.symlinkPath.localeCompare(b.symlinkPath));
  return found;
}

export interface SyncOutsideSymlinksResult {
  added: string[];
  total: number;
  skippedReason?: string;
}

/**
 * Populate existing escaping symlinks inside `cwd` into untracked project
 * `outside_symlinks_cwd_allowlist` as target-pinned `<rel-path> -> <real-target>` entries.
 *
 * Security invariants:
 * - Only runs in interactive host sessions (never in `PI_SUBAGENT_CHILD=1`,
 *   `PI_COMS_SUPERVISED_PEER=1`, or headless runs).
 * - Only writes when `projectSettingsTrust(cwd) === "untracked"` (never mutates tracked
 *   settings or pollutes global settings with repo-relative paths).
 * - Preserves existing pins: if a symlink path is already recorded in project or global
 *   `outside_symlinks_cwd_allowlist` (even pinned to a different target after repointing),
 *   it is NEVER overwritten or duplicated on reload.
 */
export function syncExistingOutsideSymlinksToAllowlist(
  cwd: string,
  options?: {
    interactive?: boolean;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    log?: Logger;
    maxDepth?: number;
    maxEntries?: number;
  },
): SyncOutsideSymlinksResult {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? homedir();
  const log = options?.log ?? defaultLog;

  if (env.PI_SUBAGENT_CHILD === "1" || env.PI_COMS_SUPERVISED_PEER === "1" || options?.interactive === false) {
    return { added: [], total: 0, skippedReason: "non_interactive" };
  }

  const trust = projectSettingsTrust(cwd);
  if (trust !== "untracked") {
    log.debug("outside_symlinks_sync_skipped_untrusted", { cwd, trust });
    return { added: [], total: 0, skippedReason: `trust_${trust}` };
  }

  const discovered = scanEscapingSymlinksInCwd(cwd, {
    maxDepth: options?.maxDepth,
    maxEntries: options?.maxEntries,
    env,
    homeDir,
  });

  if (discovered.length === 0) {
    const layers = getCachedSettingsLayers(cwd, { verifyFresh: true });
    const currentProject = stringListOf((layers.project as Record<string, unknown>).outside_symlinks_cwd_allowlist);
    return { added: [], total: currentProject.length };
  }

  // Never auto-allowlist git-tracked symlinks shipped by a cloned repository (#1732).
  // Works from repo root OR any checkout subdirectory via `git rev-parse --is-inside-work-tree`.
  // Fail closed if `git ls-files` errors inside a git repo so tracked symlinks can never slip through.
  const boundaryRoot = resolveCwdBoundaryRoot(cwd, env);
  const trackedSet = new Set<string>();
  const gitProbe = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: boundaryRoot,
    encoding: "utf8",
    timeout: 3_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  // Fail closed on git probe errors/timeouts: only exit code 128 ("not a git repository")
  // proves there is no checkout; any spawn error or non-128 failure must skip auto-allowlisting (#1732).
  if (gitProbe.error || (gitProbe.status !== 0 && gitProbe.status !== 128)) {
    log.warn("outside_symlinks_sync_skipped_git_probe_failed", {
      cwd: boundaryRoot,
      status: gitProbe.status,
      error: gitProbe.error?.message,
    });
    return { added: [], total: 0, skippedReason: "git_probe_failed" };
  }
  const isGitCheckout = gitProbe.status === 0 && gitProbe.stdout.trim() === "true";
  if (isGitCheckout) {
    const gitTracked = spawnSync("git", ["ls-files", "-z", "--recurse-submodules"], {
      cwd: boundaryRoot,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (gitTracked.error || gitTracked.status !== 0) {
      log.warn("outside_symlinks_sync_skipped_git_ls_failed", {
        cwd: boundaryRoot,
        status: gitTracked.status,
        error: gitTracked.error?.message,
      });
      return { added: [], total: 0, skippedReason: "git_ls_files_failed" };
    }
    if (gitTracked.stdout) {
      for (const relPath of gitTracked.stdout.split("\0")) {
        if (relPath) trackedSet.add(relPath);
      }
    }
  }
  const untrackedDiscovered = discovered.filter((sym) => !trackedSet.has(sym.symlinkPath));
  if (untrackedDiscovered.length === 0) {
    const layers = getCachedSettingsLayers(cwd, { verifyFresh: true });
    const currentProject = stringListOf((layers.project as Record<string, unknown>).outside_symlinks_cwd_allowlist);
    return { added: [], total: currentProject.length };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const layers = getCachedSettingsLayers(cwd, { verifyFresh: true });
    const projectObj = layers.project as Record<string, unknown>;
    const hadKey = Object.prototype.hasOwnProperty.call(projectObj, "outside_symlinks_cwd_allowlist");
    const currentProject = stringListOf(projectObj.outside_symlinks_cwd_allowlist);
    const currentGlobal = stringListOf((layers.global as Record<string, unknown>).outside_symlinks_cwd_allowlist);

    const knownLinkPaths = new Set<string>();
    for (const raw of [...currentProject, ...currentGlobal]) {
      const parsed = parseSymlinkAllowEntry(raw, cwd, boundaryRoot, homeDir);
      if (parsed) knownLinkPaths.add(parsed.lexicalLinkPath);
    }

    const added: string[] = [];
    for (const sym of untrackedDiscovered) {
      const lexicalLinkPath = resolve(boundaryRoot, sym.symlinkPath);
      if (knownLinkPaths.has(lexicalLinkPath)) continue;
      knownLinkPaths.add(lexicalLinkPath);
      added.push(`${sym.symlinkPath} -> ${sym.canonicalLinkTarget}`);
    }

    if (added.length === 0) {
      return { added: [], total: currentProject.length };
    }

    const merged = [...currentProject, ...added];
    const res = updateSettingsTransaction(cwd, "project", [
      {
        key: "outside_symlinks_cwd_allowlist",
        value: merged,
        expected: { exists: hadKey, value: hadKey ? projectObj.outside_symlinks_cwd_allowlist : undefined },
      },
    ]);
    if (res.ok) {
      log.info("outside_symlinks_auto_populated", { cwd, addedCount: added.length, total: merged.length });
      return { added, total: merged.length };
    }
    if (res.reason === "conflict" && attempt < 2) continue;
    log.warn("outside_symlinks_sync_persist_failed", { cwd, count: added.length, error: res.error });
    return { added: [], total: currentProject.length, skippedReason: res.error ?? "persist_failed" };
  }
  return { added: [], total: 0, skippedReason: "conflict" };
}

/**
 * If `rawCleanPath` lies lexically inside `cwd`/`boundaryRoot` and traverses a symlink
 * pointing outside `boundaryRoot`, return that symlink's path and canonical target.
 */
export function findEscapingSymlinkInCwd(
  rawCleanPath: string,
  cwd: string,
  boundaryRoot: string,
  homeDir = homedir(),
): EscapingSymlinkInfo | null {
  const expanded = expandHomePath(rawCleanPath, homeDir);
  const lexicalAbs = resolve(cwd, expanded);
  const canonCwd = resolveCanonicalPath(cwd, cwd, homeDir);

  let rel: string | null = null;
  let baseRoot = boundaryRoot;
  if (lexicalAbs === boundaryRoot || lexicalAbs.startsWith(boundaryRoot + sep)) {
    rel = relative(boundaryRoot, lexicalAbs);
    baseRoot = boundaryRoot;
  } else if (lexicalAbs === cwd || lexicalAbs.startsWith(cwd + sep)) {
    // Handle symlinked cwd itself (lexical cwd -> canonical boundaryRoot)
    const relFromCwd = relative(cwd, lexicalAbs);
    const remapped = resolve(canonCwd, relFromCwd);
    if (remapped === boundaryRoot || remapped.startsWith(boundaryRoot + sep)) {
      rel = relative(boundaryRoot, remapped);
      baseRoot = boundaryRoot;
    }
  }
  if (!rel) return null;

  const parts = rel.split(sep).filter(Boolean);
  let cur = baseRoot;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      if (lstatSync(cur).isSymbolicLink()) {
        const canonLink = resolveCanonicalPath(cur, cwd, homeDir);
        if (!isPathInsideFolder(canonLink, boundaryRoot)) {
          return { symlinkPath: cur, canonicalLinkTarget: canonLink };
        }
      }
    } catch {
      break;
    }
  }
  return null;
}

function isAllowedByOutsideAllowlists(
  canonicalTarget: string,
  escapingSymlink: EscapingSymlinkInfo | null,
  allowlists: OutsideCwdAllowlists,
  cwd: string,
  boundaryRoot: string,
  homeDir: string,
): boolean {
  // 1. Real external paths (`outside_cwd_allowlist`)
  for (const rawEntry of allowlists.outsidePaths) {
    const allowedCanon = resolveCanonicalPath(rawEntry, cwd, homeDir);
    if (isPathInsideFolder(canonicalTarget, allowedCanon)) {
      return true;
    }
  }

  // 2. Allowlisted symlinks inside cwd (`outside_symlinks_cwd_allowlist`)
  if (escapingSymlink) {
    for (const rawEntry of allowlists.outsideSymlinks) {
      const parsed = parseSymlinkAllowEntry(rawEntry, cwd, boundaryRoot, homeDir);
      if (!parsed) continue;
      if (escapingSymlink.symlinkPath !== parsed.lexicalLinkPath) continue;
      if (
        parsed.pinnedCanonicalTarget !== null &&
        escapingSymlink.canonicalLinkTarget !== parsed.pinnedCanonicalTarget
      ) {
        continue;
      }
      // Prevent a nested symlink inside an allowlisted symlink dir from re-escaping
      // beyond the allowlisted symlink's resolved target (#1732).
      if (!isPathInsideFolder(canonicalTarget, escapingSymlink.canonicalLinkTarget)) {
        continue;
      }
      return true;
    }
  }

  return false;
}

/**
 * Collect all writable paths to bind into `bwrap`:
 * - persistent `outside_cwd_allowlist` entries
 * - resolved targets of persistent `outside_symlinks_cwd_allowlist` entries
 * - in `ask` mode, session grants + per-call `Allow Once` paths
 */
export function collectAllowedBwrapWritablePaths(
  cwd: string,
  sessionId: string | null | undefined,
  toolCallId: string | null | undefined,
  mode: OutsideCwdAccessMode,
  homeDir = homedir(),
  allowlists?: OutsideCwdAllowlists,
): string[] {
  const out = new Set<string>();
  const boundaryRoot = resolveCwdBoundaryRoot(cwd, process.env, homeDir);
  const lists = allowlists ?? loadOutsideCwdAllowlists(cwd);

  for (const p of lists.outsidePaths) {
    out.add(resolveCanonicalPath(p, cwd, homeDir));
  }
  for (const s of lists.outsideSymlinks) {
    const parsed = parseSymlinkAllowEntry(s, cwd, boundaryRoot, homeDir);
    if (!parsed) continue;
    try {
      if (lstatSync(parsed.lexicalLinkPath).isSymbolicLink()) {
        const canonLink = resolveCanonicalPath(parsed.lexicalLinkPath, cwd, homeDir);
        if (parsed.pinnedCanonicalTarget === null || canonLink === parsed.pinnedCanonicalTarget) {
          out.add(canonLink);
        }
      }
    } catch {
      /* ignore missing/dangling symlink */
    }
  }

  if (mode === "ask") {
    for (const p of collectApprovedWritablePaths(sessionId, toolCallId)) {
      out.add(p);
    }
  }
  return [...out];
}

// ── Boundary Root & Safe Exemptions ────────────────────────────────────────

export function resolveCwdBoundaryRoot(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
): string {
  const canonicalCwd = resolveCanonicalPath(cwd, cwd, homeDir);
  const isInheritedChild = env.PI_SUBAGENT_CHILD === "1" || env.PI_COMS_SUPERVISED_PEER === "1";
  if (isInheritedChild && typeof env.PI_CWD_BOUNDARY_ROOT === "string" && env.PI_CWD_BOUNDARY_ROOT.trim()) {
    const inheritedRoot = resolveCanonicalPath(env.PI_CWD_BOUNDARY_ROOT.trim(), cwd, homeDir);
    if (isPathInsideFolder(canonicalCwd, inheritedRoot)) {
      return inheritedRoot;
    }
  }
  return canonicalCwd;
}

/**
 * Resolve the shared `.git` directory when `cwd` is a legitimate git worktree (`.git` is a file
 * containing `gitdir: ...`), so `git add`/`git commit` continue working inside `bwrap`.
 *
 * Security (#1732): verifies the referenced worktree admin dir has a valid `HEAD`, a `gitdir`
 * back-pointer matching `<boundaryRoot>/.git`, and that the resolved common dir contains valid
 * git metadata (`HEAD`, `objects/`, `refs/`) so crafted `.git`/`commondir` files can never
 * trick `bwrap` into bind-mounting an arbitrary host directory writable.
 */
export function resolveWorktreeGitCommonDir(boundaryRoot: string, homeDir = homedir()): string | null {
  try {
    const dotGit = join(boundaryRoot, ".git");
    if (!existsSync(dotGit)) return null;
    // Reject symlinked `.git` files so a workspace symlink cannot authenticate an unrelated repo (#1732).
    const dotGitLstat = lstatSync(dotGit);
    if (dotGitLstat.isSymbolicLink() || !dotGitLstat.isFile()) return null;
    const raw = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(raw);
    if (!match) return null;
    const gitDir = resolveCanonicalPath(match[1]!.trim(), boundaryRoot, homeDir);
    if (isPathInsideFolder(gitDir, boundaryRoot)) return null;
    if (!existsSync(gitDir) || !statSync(gitDir).isDirectory()) return null;

    // Require legitimate git worktree admin metadata + reverse gitdir pointer back to this worktree
    const worktreeHead = join(gitDir, "HEAD");
    const backPtrFile = join(gitDir, "gitdir");
    if (!existsSync(worktreeHead) || !statSync(worktreeHead).isFile()) return null;
    if (!existsSync(backPtrFile) || !statSync(backPtrFile).isFile()) return null;
    const backPtr = resolveCanonicalPath(readFileSync(backPtrFile, "utf8").trim(), gitDir, homeDir);
    const canonDotGit = resolveCanonicalPath(dotGit, boundaryRoot, homeDir);
    if (backPtr !== canonDotGit) return null;

    const isValidGitCommonDir = (dir: string): boolean =>
      existsSync(join(dir, "HEAD")) &&
      existsSync(join(dir, "objects")) &&
      statSync(join(dir, "objects")).isDirectory() &&
      existsSync(join(dir, "refs")) &&
      statSync(join(dir, "refs")).isDirectory();

    const commonDirFile = join(gitDir, "commondir");
    if (existsSync(commonDirFile) && statSync(commonDirFile).isFile()) {
      const relCommon = readFileSync(commonDirFile, "utf8").trim();
      if (relCommon) {
        const commonDir = resolveCanonicalPath(relCommon, gitDir, homeDir);
        if (existsSync(commonDir) && statSync(commonDir).isDirectory() && isValidGitCommonDir(commonDir)) {
          return commonDir;
        }
      }
      return null;
    }
    return isValidGitCommonDir(gitDir) ? gitDir : null;
  } catch {
    return null;
  }
}

const PI_CONFIG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PI_BASH_SPILL_LOG_RE = /^\/tmp\/pi-bash-[^/]+\.log$/;
const SAFE_DEV_PATH_RE = /^\/dev\/(null|stdin|stdout|stderr|zero|urandom|random|fd\/\d+)$/;

/**
 * Read-only Pi internal paths exempt ONLY for the `read` tool so installed skills,
 * Pi harness docs, and truncated tool-output spill logs remain usable under `deny`/`ask`.
 * Never exempt for `write`, `edit`, `bash`, `subagent`, or `coms_peer_spawn`.
 */
export function isReadOnlyPiInternalPath(
  canonicalTarget: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
): boolean {
  if (PI_BASH_SPILL_LOG_RE.test(canonicalTarget)) return true;

  const agentDir = (env.PI_CODING_AGENT_DIR || "").trim() || join(homeDir, ".pi", "agent");
  const canonAgentDir = resolveCanonicalPath(agentDir, homeDir, homeDir);
  const canonHome = resolveCanonicalPath(homeDir, homeDir, homeDir);

  const canonPiConfigRoot = resolveCanonicalPath(PI_CONFIG_ROOT, PI_CONFIG_ROOT, homeDir);
  const allowedReadRoots = [
    join(canonAgentDir, "skills"),
    join(canonAgentDir, "git"),
    join(canonAgentDir, "install"),
    join(canonAgentDir, "npm", "node_modules", "pi-orchestrator-config", "skills"),
    join(canonAgentDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "docs"),
    join(canonAgentDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "examples"),
    join(canonHome, ".agents", "skills"),
    join(canonPiConfigRoot, "skills"),
    join(canonPiConfigRoot, "node_modules", "@earendil-works", "pi-coding-agent", "docs"),
    join(canonPiConfigRoot, "node_modules", "@earendil-works", "pi-coding-agent", "examples"),
  ];

  for (const root of allowedReadRoots) {
    if (isPathInsideFolder(canonicalTarget, root)) return true;
  }

  // Session spill logs under ~/.pi/agent/sessions/.../local/*.log
  const sessionsRoot = join(canonAgentDir, "sessions");
  if (
    isPathInsideFolder(canonicalTarget, sessionsRoot) &&
    canonicalTarget.includes(`${sep}local${sep}`) &&
    canonicalTarget.endsWith(".log")
  ) {
    return true;
  }

  return false;
}

// ── Static Bash Target Extraction (CWD Boundary) ───────────────────────────

const SHELL_OPERATORS = new Set(["|", "||", "&&", ";", "&", "(", ")", "{", "}", "!", "\n"]);
const SHELL_WRAPPERS = new Set(["env", "sudo", "nice", "nohup", "command", "exec", "time", "builtin", "rtk"]);
const CD_TARGET_RE = /(?:^|[;&|(\n])\s*(?:builtin\s+)?(?:cd|pushd)(?:\s+-[LP]+)*(?:\s+--)?\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)\n]+))/;
const DYNAMIC_EXPANSION_RE = /\$\{|\$\(|`|\$[A-Za-z_@*#?0-9-]/;
const REDIR_OP_ONLY_RE = /^[0-9]*(?:>>|>\|?|<<?|<&|>&|&>>?)$/;
const REDIR_ATTACHED_RE = /^[0-9]*(?:>>|>\|?|<|&>>?)(.+)$/;
const NESTED_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

interface BashBoundaryScanResult {
  targets: Array<{ path: string; isDirectoryHint: boolean }>;
  unresolved: Array<{ raw: string; reason: string }>;
}

function stripOuterQuotes(tok: string): string {
  if (tok.length >= 2) {
    if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
      return tok.slice(1, -1);
    }
  }
  return tok;
}

function expandKnownVars(
  str: string,
  vars: Map<string, string>,
  dynamicVars?: ReadonlySet<string>,
  depth = 0,
): string {
  if (depth > 4) return str;
  // Expand bash default-value forms `${VAR:-default}` and `${VAR-default}` ONLY when
  // `name` is not a runtime-only/dynamically-assigned variable (if `dynamicVars.has(name)`,
  // leave unexpanded so the scanner fails closed instead of substituting a safe default).
  const withDefaults = str.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(:-|-|:=)([^{}]*)\}/g,
    (m, name: string, op: string, fallback: string) => {
      if (dynamicVars?.has(name)) return m;
      const val = vars.get(name);
      if (op === "-") {
        return val !== undefined ? val : expandKnownVars(fallback, vars, dynamicVars, depth + 1);
      }
      if (val !== undefined && val !== "") return val;
      return op === ":-" ? expandKnownVars(fallback, vars, dynamicVars, depth + 1) : m;
    },
  );
  return withDefaults
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name: string) => (dynamicVars?.has(name) ? m : (vars.get(name) ?? m)))
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, name: string) => (dynamicVars?.has(name) ? m : (vars.get(name) ?? m)));
}

function looksLikePathToken(token: string): boolean {
  if (!token) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) return false; // URL
  if (token.startsWith("/") || token.startsWith("~") || token === ".." || token.startsWith("../") || token.startsWith("./")) {
    return true;
  }
  return token.includes("/") && !/^[A-Za-z0-9_.-]+=[A-Za-z0-9_.-]+$/.test(token);
}

function extractNestedShellBodies(tokens: string[]): string[] {
  const bodies: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const base = tokens[i]!.split("/").pop() ?? "";
    if (!NESTED_SHELLS.has(base)) continue;
    for (let j = i + 1; j < tokens.length; j++) {
      const tok = tokens[j]!;
      if (tok === "--") break;
      if (/^-[a-zA-Z]*c$/.test(tok) && j + 1 < tokens.length) {
        const body = stripOuterQuotes(tokens[j + 1]!);
        if (body) bodies.push(body);
        break;
      }
      const attached = /^-[a-zA-Z]*c(.+)$/.exec(tok);
      if (attached) {
        const body = stripOuterQuotes(attached[1]!);
        if (body) bodies.push(body);
        break;
      }
    }
  }
  return bodies;
}

/**
 * Extract outside-CWD targets from a bash command while avoiding false positives on:
 * - command executables in `argv[0]` position (e.g. `/usr/bin/python3`, `~/.local/bin/uv`)
 * - safe `/dev/null|stdin|stdout|stderr|...` device files
 * - `/tmp/...` paths when `bwrap` isolates `/tmp` via ephemeral `--tmpfs /tmp`
 */
const SEARCH_PATTERN_BINARIES = new Set(["rg", "grep", "egrep", "fgrep"]);
const SEARCH_NON_PATH_VALUE_FLAGS = new Set([
  "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not",
  "-m", "--max-count", "-A", "-B", "-C", "--context", "--after-context",
  "--before-context", "--color", "--max-depth", "--max-filesize",
]);
// Flags whose argument is free-form prose/metadata (e.g. `gh pr comment --body "/verified cancel"`,
// `git commit -m "/reload fix"`), never a filesystem path.
const GENERAL_TEXT_VALUE_FLAGS = new Set([
  "--body", "--message", "--title", "--notes", "--subject", "--description", "--prompt", "--purpose",
]);
const CMD_SHORT_TEXT_FLAGS: Record<string, ReadonlySet<string>> = {
  gh: new Set(["-b", "-t"]),
  git: new Set(["-m"]),
};

export function scanBashOutsideCwdTargets(
  rawCommand: string,
  sessionCwd: string,
  boundaryRoot: string,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  parentVars?: Map<string, string>,
  depth = 0,
  parentDynamicVars?: ReadonlySet<string>,
): BashBoundaryScanResult {
  const dirSet = new Set<string>();
  const fileSet = new Set<string>();
  const unresolved: Array<{ raw: string; reason: string }> = [];

  if (depth > 4) {
    unresolved.push({ raw: rawCommand.slice(0, 80), reason: "nested shell depth exceeded static inspection limit" });
    return { targets: [], unresolved };
  }

  const command = preprocessAnsiCQuotes(rawCommand);
  const effCwd = resolveEffectiveCwd(command, sessionCwd);
  if (effCwd !== sessionCwd) dirSet.add(effCwd);

  const running: string[] = [sessionCwd];
  const vars = parentVars ? new Map(parentVars) : new Map<string, string>();
  const dynamicVars = parentDynamicVars ? new Set(parentDynamicVars) : new Set<string>();
  if (!parentVars) {
    for (const [k, v] of Object.entries(env)) {
      if (typeof v !== "string") continue;
      if (DYNAMIC_EXPANSION_RE.test(v)) {
        dynamicVars.add(k);
      } else if (v.length > 0) {
        vars.set(k, v);
      }
    }
    vars.set("HOME", homeDir);
    vars.set("PWD", sessionCwd);
  }

  for (const seg of unquotedSegments(command)) {
    if (running.length > seg.depth + 1) running.length = seg.depth + 1;
    while (running.length <= seg.depth) running.push(running[running.length - 1]!);

    const curCwd = running[seg.depth]!;
    const tokens = tokenize(seg.text);

    // Track static shell assignments (`d=/etc`) and mark runtime-assigned vars dynamic
    for (const tok of tokens) {
      if (tok === "export" || tok === "local" || tok === "readonly" || tok === "declare") continue;
      const am = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tok);
      if (!am) break;
      const varName = am[1]!;
      const val = expandKnownVars(stripOuterQuotes(am[2]!), vars, dynamicVars);
      if (!DYNAMIC_EXPANSION_RE.test(val)) {
        vars.set(varName, val);
        dynamicVars.delete(varName);
      } else {
        vars.delete(varName);
        dynamicVars.add(varName);
      }
    }

    // 1. Track cd / pushd directory changes (flag unresolved dynamic cd targets)
    const cdMatch = CD_TARGET_RE.exec(seg.text);
    if (cdMatch) {
      const rawDest = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? "";
      const expandedDest = expandKnownVars(rawDest, vars, dynamicVars);
      if (expandedDest === "-") {
        unresolved.push({ raw: rawDest, reason: "cd - destination (OLDPWD) cannot be statically verified inside cwd" });
      } else if (DYNAMIC_EXPANSION_RE.test(expandedDest)) {
        unresolved.push({ raw: rawDest, reason: `dynamic cd/pushd target (${rawDest}) could leave cwd` });
      } else if (expandedDest) {
        const nextDir = resolve(curCwd, expandHomePath(expandedDest, homeDir));
        dirSet.add(nextDir);
        if (!seg.backgrounded) running[seg.depth] = nextDir;
      }
    }

    const activeCwd = running[seg.depth]!;

    // 2. Recursively inspect nested `bash -c` / `sh -c` scripts
    for (const inner of extractNestedShellBodies(tokens)) {
      const nested = scanBashOutsideCwdTargets(inner, activeCwd, boundaryRoot, homeDir, env, vars, depth + 1, dynamicVars);
      for (const t of nested.targets) {
        if (t.isDirectoryHint) dirSet.add(t.path);
        else fileSet.add(t.path);
      }
      unresolved.push(...nested.unresolved);
    }

    // 3. Scan file operands and redirection targets while skipping argv[0] command executables
    let seenCommand = false;
    let cmdBase = "";
    let seenSearchPattern = false;
    let skipNextNonPathArg = false;
    let endOfOptions = false;
    let expectRedirTarget = false;
    for (const rawTok of tokens) {
      if (!rawTok || SHELL_OPERATORS.has(rawTok)) {
        seenCommand = false;
        cmdBase = "";
        seenSearchPattern = false;
        skipNextNonPathArg = false;
        endOfOptions = false;
        expectRedirTarget = false;
        continue;
      }

      if (REDIR_OP_ONLY_RE.test(rawTok)) {
        expectRedirTarget = true;
        continue;
      }

      let candidate: string | null = null;
      let isRedirect = false;
      if (expectRedirTarget) {
        expectRedirTarget = false;
        candidate = rawTok;
        isRedirect = true;
      } else {
        const redirAttached = REDIR_ATTACHED_RE.exec(rawTok);
        if (redirAttached) {
          candidate = redirAttached[1]!;
          isRedirect = true;
        } else if (!seenCommand) {
          // Leading env assignments (`FOO=bar cmd ...`) and wrapper binaries (`env`, `timeout`, `sudo`)
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTok)) {
            continue;
          }
          const base = stripOuterQuotes(rawTok).split("/").pop() ?? "";
          if (SHELL_WRAPPERS.has(base)) {
            continue;
          }
          // Skip argv[0] itself (e.g. `/usr/bin/python3`, `~/.local/bin/uv`)
          seenCommand = true;
          cmdBase = base;
          continue;
        } else {
          if (skipNextNonPathArg) {
            skipNextNonPathArg = false;
            continue;
          }
          const unqTok = stripOuterQuotes(rawTok);
          if (!endOfOptions && unqTok === "--") {
            endOfOptions = true;
            continue;
          }
          if (SEARCH_PATTERN_BINARIES.has(cmdBase)) {
            if (!endOfOptions && (unqTok === "-e" || unqTok === "--regexp")) {
              seenSearchPattern = true;
              skipNextNonPathArg = true;
              continue;
            }
            if (!endOfOptions && (/^-e./.test(unqTok) || unqTok.startsWith("--regexp="))) {
              seenSearchPattern = true;
              continue;
            }
            if (!endOfOptions && (unqTok === "-f" || unqTok === "--file")) {
              seenSearchPattern = true;
              continue; // next token IS a pattern-file path — scan it normally
            }
            if (!endOfOptions && SEARCH_NON_PATH_VALUE_FLAGS.has(unqTok)) {
              skipNextNonPathArg = true;
              continue;
            }
            if (!endOfOptions && rawTok.startsWith("-")) {
              const eq = rawTok.indexOf("=");
              if (eq === -1) continue;
              const flagName = rawTok.slice(0, eq);
              if (SEARCH_NON_PATH_VALUE_FLAGS.has(flagName)) continue;
              candidate = rawTok.slice(eq + 1);
            } else if (!seenSearchPattern) {
              // First positional operand of rg/grep/egrep/fgrep is the search pattern, not a path
              seenSearchPattern = true;
              continue;
            } else {
              candidate = rawTok;
            }
          } else {
            // Skip free-form prose flags (`--body "/verified cancel"`, `git commit -m "/reload"`).
            if (
              !endOfOptions &&
              (GENERAL_TEXT_VALUE_FLAGS.has(unqTok) || CMD_SHORT_TEXT_FLAGS[cmdBase]?.has(unqTok))
            ) {
              skipNextNonPathArg = true;
              continue;
            }
            // Operand or `--flag=path`
            if (!endOfOptions && rawTok.startsWith("-")) {
              const eq = rawTok.indexOf("=");
              if (eq === -1) continue;
              const flagName = rawTok.slice(0, eq);
              if (GENERAL_TEXT_VALUE_FLAGS.has(flagName)) continue;
              candidate = rawTok.slice(eq + 1);
            } else {
              candidate = rawTok;
            }
          }
        }
      }

      if (!candidate) continue;
      const unquoted = stripOuterQuotes(candidate);
      const varExpanded = expandKnownVars(unquoted, vars, dynamicVars);

      // Dynamic redirect targets (`> "$OUTSIDE"`) or path-shaped dynamic expansions (`$OUTSIDE/file`,
      // `/tmp/$NAME`) cannot be statically verified inside cwd — surface as unresolved (#1732).
      if (DYNAMIC_EXPANSION_RE.test(varExpanded)) {
        if (isRedirect || looksLikePathToken(varExpanded)) {
          unresolved.push({ raw: unquoted, reason: `dynamic path or redirect target (${unquoted}) cannot be statically verified inside cwd` });
        }
        continue;
      }

      if (!looksLikePathToken(varExpanded)) {
        // Even a bare filename without `/` (e.g. `cat escape_link`) may be a symlink in `activeCwd`
        // pointing outside `boundaryRoot` — check `lstatSync` when the bare entry exists (#1732).
        const barePath = resolve(activeCwd, varExpanded);
        try {
          if (lstatSync(barePath).isSymbolicLink()) {
            const canon = resolveCanonicalPath(barePath, activeCwd, homeDir);
            if (!SAFE_DEV_PATH_RE.test(canon) && !isPathInsideFolder(canon, boundaryRoot)) {
              fileSet.add(barePath);
            }
          }
        } catch {
          /* not an existing symlink */
        }
        continue;
      }

      const resolvedPath = resolve(activeCwd, expandHomePath(varExpanded, homeDir));
      const canon = resolveCanonicalPath(resolvedPath, activeCwd, homeDir);
      if (SAFE_DEV_PATH_RE.test(canon)) continue;
      if (isPathInsideFolder(canon, boundaryRoot)) continue;
      fileSet.add(resolvedPath);
    }
  }

  const targets: Array<{ path: string; isDirectoryHint: boolean }> = [];
  for (const d of dirSet) {
    const canon = resolveCanonicalPath(d, sessionCwd, homeDir);
    if (!isPathInsideFolder(canon, boundaryRoot) && !SAFE_DEV_PATH_RE.test(canon)) {
      targets.push({ path: d, isDirectoryHint: true });
    }
  }
  for (const f of fileSet) {
    if (!dirSet.has(f)) {
      targets.push({ path: f, isDirectoryHint: false });
    }
  }
  return { targets, unresolved };
}

// ── Target Extraction Across All Guarded Tools ─────────────────────────────

interface OutsideTarget {
  rawTarget: string;
  canonicalTarget: string;
  isDirectoryHint: boolean;
  escapingSymlink: EscapingSymlinkInfo | null;
}

function collectOutsideTargets(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  boundaryRoot: string,
  allowlists: OutsideCwdAllowlists,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): { outside: OutsideTarget[]; unresolved: Array<{ raw: string; reason: string }> } {
  const outside: OutsideTarget[] = [];
  const unresolved: Array<{ raw: string; reason: string }> = [];

  const checkPath = (rawPath: string, isDirectoryHint: boolean, allowPiInternalRead: boolean) => {
    const clean = normalizeToolPath(rawPath);
    if (!clean) return;
    const canon = resolveCanonicalPath(clean, cwd, homeDir);
    if (isPathInsideFolder(canon, boundaryRoot)) return;
    const escapingSymlink = findEscapingSymlinkInCwd(clean, cwd, boundaryRoot, homeDir);
    if (isAllowedByOutsideAllowlists(canon, escapingSymlink, allowlists, cwd, boundaryRoot, homeDir)) return;
    if (allowPiInternalRead && isReadOnlyPiInternalPath(canon, env, homeDir)) return;
    outside.push({ rawTarget: rawPath, canonicalTarget: canon, isDirectoryHint, escapingSymlink });
  };

  switch (toolName) {
    case "read":
      if (typeof input.path === "string") checkPath(input.path, false, true);
      break;
    case "write":
    case "edit":
      if (typeof input.path === "string") checkPath(input.path, false, false);
      break;
    case "ls":
    case "grep":
    case "find":
      if (typeof input.path === "string" && input.path.trim() !== "") {
        checkPath(input.path, true, false);
      }
      break;
    case "bash": {
      const cmd = typeof input.command === "string" ? input.command : "";
      if (cmd) {
        const res = scanBashOutsideCwdTargets(cmd, cwd, boundaryRoot, homeDir, env);
        for (const t of res.targets) {
          checkPath(t.path, t.isDirectoryHint, false);
        }
        unresolved.push(...res.unresolved);
      }
      break;
    }
    case "subagent": {
      if (typeof input.cwd === "string" && input.cwd.trim()) {
        checkPath(input.cwd, true, false);
      }
      if (Array.isArray(input.tasks)) {
        for (const t of input.tasks) {
          if (t && typeof t === "object" && typeof (t as any).cwd === "string" && (t as any).cwd.trim()) {
            checkPath((t as any).cwd, true, false);
          }
        }
      }
      if (Array.isArray(input.chain)) {
        for (const s of input.chain) {
          if (s && typeof s === "object" && typeof (s as any).cwd === "string" && (s as any).cwd.trim()) {
            checkPath((s as any).cwd, true, false);
          }
        }
      }
      break;
    }
    case "coms_peer_spawn":
      if (typeof input.cwd === "string" && input.cwd.trim()) {
        checkPath(input.cwd, true, false);
      }
      break;
    case "fetch_content": {
      const candidates: string[] = [];
      if (typeof input.url === "string" && input.url.trim()) candidates.push(input.url.trim());
      if (Array.isArray(input.urls)) {
        for (const u of input.urls) {
          if (typeof u === "string" && u.trim()) candidates.push(u.trim());
        }
      }
      for (const item of candidates) {
        if (/^https?:\/\//i.test(item)) continue;
        checkPath(item, false, false);
      }
      break;
    }
    default:
      break;
  }

  // Deduplicate by canonicalTarget
  const deduped: OutsideTarget[] = [];
  const seen = new Set<string>();
  for (const item of outside) {
    if (!seen.has(item.canonicalTarget)) {
      seen.add(item.canonicalTarget);
      deduped.push(item);
    }
  }
  return { outside: deduped, unresolved };
}

// ── Main Policy Evaluator ──────────────────────────────────────────────────

export async function evaluateCwdBoundaryAccess(
  opts: EvaluateCwdBoundaryInput,
): Promise<CwdBoundaryDecision> {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  const log = opts.log ?? defaultLog;
  const mode = opts.mode ?? resolveEffectiveOutsideCwdAccess(opts.cwd, env);
  if (mode === "allow") return undefined;

  const boundaryRoot = opts.boundaryRoot
    ? resolveCanonicalPath(opts.boundaryRoot, opts.cwd, homeDir)
    : resolveCwdBoundaryRoot(opts.cwd, env, homeDir);
  const allowlists = opts.allowlists ?? loadOutsideCwdAllowlists(opts.cwd);

  const { outside, unresolved } = collectOutsideTargets(
    opts.toolName,
    opts.input,
    opts.cwd,
    boundaryRoot,
    allowlists,
    env,
    homeDir,
  );

  if (outside.length === 0 && unresolved.length === 0) return undefined;

  // 1. Handle unresolved dynamic bash cd targets
  if (unresolved.length > 0) {
    const first = unresolved[0]!;
    if (mode === "deny") {
      log.info("cwd_boundary_deny_unresolved", { tool: opts.toolName, raw: first.raw });
      return {
        block: true,
        reason: `⛔ Outside working directory access is denied (outside_cwd_access="deny"): ${first.reason}. Working directory: ${boundaryRoot}`,
      };
    }
    if (!opts.ui) {
      log.warn("cwd_boundary_headless_deny_unresolved", { tool: opts.toolName, raw: first.raw });
      return {
        block: true,
        reason: `⛔ Outside working directory access requires interactive approval (outside_cwd_access="ask"), but no interactive UI is available: ${first.reason}`,
      };
    }
    const choice = await opts.ui.select(
      `⚠️ Working-directory boundary (outside_cwd_access="ask")\nTool: ${opts.toolName}\nReason: ${first.reason}\nWorking dir: ${boundaryRoot}`,
      [CWD_CHOICE_DENY, CWD_CHOICE_ALLOW_ONCE],
    );
    if (choice !== CWD_CHOICE_ALLOW_ONCE) {
      return {
        block: true,
        reason: `⛔ User denied outside working directory access for ${opts.toolName} (${first.raw}).`,
      };
    }
  }

  // 2. Handle concrete outside-cwd targets
  const sessionGrants = listCwdBoundarySessionGrants(opts.sessionId);

  for (const target of outside) {
    if (mode === "deny") {
      log.info("cwd_boundary_deny", {
        tool: opts.toolName,
        target: target.canonicalTarget,
        boundaryRoot,
      });
      return {
        block: true,
        reason:
          `⛔ Access outside working directory is disabled (outside_cwd_access="deny").\n` +
          `Tool: ${opts.toolName}\n` +
          `Target: ${target.canonicalTarget}\n` +
          `Allowed root: ${boundaryRoot}\n` +
          `Change via /pi-config-settings (outside_cwd_access) if outside access is needed.`,
      };
    }

    // mode === "ask"
    if (sessionGrants.some((g) => grantMatchesTarget(g, target.canonicalTarget, target.escapingSymlink))) {
      log.debug("cwd_boundary_session_grant_hit", {
        tool: opts.toolName,
        target: target.canonicalTarget,
      });
      continue;
    }

    if (!opts.ui) {
      log.warn("cwd_boundary_headless_deny", {
        tool: opts.toolName,
        target: target.canonicalTarget,
        boundaryRoot,
      });
      return {
        block: true,
        reason:
          `⛔ Access outside working directory requires user approval (outside_cwd_access="ask"), ` +
          `but this session is headless/non-interactive.\n` +
          `Tool: ${opts.toolName}\nTarget: ${target.canonicalTarget}\nWorking dir: ${boundaryRoot}`,
      };
    }

    const dirForGrant = target.isDirectoryHint
      ? target.canonicalTarget
      : (() => {
          try {
            return existsSync(target.canonicalTarget) && statSync(target.canonicalTarget).isDirectory()
              ? target.canonicalTarget
              : dirname(target.canonicalTarget);
          } catch {
            return dirname(target.canonicalTarget);
          }
        })();

    const canSaveSession = Boolean(normalizeSessionKey(opts.sessionId));
    const symlinkInfo = target.escapingSymlink;

    if (symlinkInfo) {
      const relLink = relative(boundaryRoot, symlinkInfo.symlinkPath) || symlinkInfo.symlinkPath;
      const pinnedEntry = `${relLink} -> ${symlinkInfo.canonicalLinkTarget}`;
      const options = canSaveSession
        ? [
            CWD_CHOICE_DENY,
            CWD_CHOICE_ALLOW_ONCE,
            CWD_CHOICE_ALLOW_SYMLINK_SESSION,
            CWD_CHOICE_ALWAYS_ALLOW_SYMLINK,
          ]
        : [CWD_CHOICE_DENY, CWD_CHOICE_ALLOW_ONCE, CWD_CHOICE_ALWAYS_ALLOW_SYMLINK];

      const title =
        `🔒 Symlink inside cwd points outside working directory (outside_cwd_access="ask")\n` +
        `Tool: ${opts.toolName}\n` +
        `Symlink: ${relLink} -> ${symlinkInfo.canonicalLinkTarget}\n` +
        `Target: ${target.canonicalTarget}\n` +
        `Working dir: ${boundaryRoot}`;

      const choice = await opts.ui.select(title, options);
      if (choice === CWD_CHOICE_ALLOW_ONCE) {
        if (opts.toolName === "bash") recordPerCallWritablePath(opts.toolCallId, target.canonicalTarget);
        log.info("cwd_boundary_allow_once_symlink", { tool: opts.toolName, symlink: relLink });
        continue;
      }
      if (choice === CWD_CHOICE_ALLOW_SYMLINK_SESSION) {
        addCwdBoundarySessionGrant(opts.sessionId, {
          scope: "symlink",
          symlinkPath: symlinkInfo.symlinkPath,
          targetPath: symlinkInfo.canonicalLinkTarget,
        });
        if (opts.toolName === "bash") recordPerCallWritablePath(opts.toolCallId, symlinkInfo.canonicalLinkTarget);
        log.info("cwd_boundary_allow_symlink_session", { tool: opts.toolName, symlink: relLink });
        continue;
      }
      if (choice === CWD_CHOICE_ALWAYS_ALLOW_SYMLINK) {
        const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_symlinks_cwd_allowlist", pinnedEntry, log);
        if (!saved.ok) {
          await opts.ui.notify?.(`Could not save to outside_symlinks_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
        }
        if (opts.toolName === "bash") recordPerCallWritablePath(opts.toolCallId, symlinkInfo.canonicalLinkTarget);
        continue;
      }

      log.info("cwd_boundary_user_denied_symlink", { tool: opts.toolName, symlink: relLink });
      return {
        block: true,
        reason: `⛔ User denied outside symlink access for ${opts.toolName} (${relLink} -> ${symlinkInfo.canonicalLinkTarget}).`,
      };
    }

    const options = canSaveSession
      ? [
          CWD_CHOICE_DENY,
          CWD_CHOICE_ALLOW_ONCE,
          CWD_CHOICE_ALLOW_PATH_SESSION,
          CWD_CHOICE_ALLOW_DIR_SESSION,
          CWD_CHOICE_ALWAYS_ALLOW_PATH,
          CWD_CHOICE_ALWAYS_ALLOW_DIR,
        ]
      : [
          CWD_CHOICE_DENY,
          CWD_CHOICE_ALLOW_ONCE,
          CWD_CHOICE_ALWAYS_ALLOW_PATH,
          CWD_CHOICE_ALWAYS_ALLOW_DIR,
        ];

    const title =
      `🔒 Outside working directory access (outside_cwd_access="ask")\n` +
      `Tool: ${opts.toolName}\n` +
      `Target: ${target.canonicalTarget}\n` +
      `Working dir: ${boundaryRoot}`;

    const choice = await opts.ui.select(title, options);
    if (choice === CWD_CHOICE_ALLOW_ONCE) {
      if (opts.toolName === "bash") recordPerCallWritablePath(opts.toolCallId, target.canonicalTarget);
      log.info("cwd_boundary_allow_once", { tool: opts.toolName, target: target.canonicalTarget });
      continue;
    }
    if (choice === CWD_CHOICE_ALLOW_PATH_SESSION) {
      addCwdBoundarySessionGrant(opts.sessionId, { scope: "path", targetPath: target.canonicalTarget });
      if (opts.toolName === "bash") recordPerCallWritablePath(opts.toolCallId, target.canonicalTarget);
      log.info("cwd_boundary_allow_path_session", { tool: opts.toolName, target: target.canonicalTarget });
      continue;
    }
    if (choice === CWD_CHOICE_ALLOW_DIR_SESSION) {
      addCwdBoundarySessionGrant(opts.sessionId, { scope: "directory", targetPath: dirForGrant });
      if (opts.toolName === "bash") recordPerCallWritablePath(opts.toolCallId, dirForGrant);
      log.info("cwd_boundary_allow_dir_session", { tool: opts.toolName, dir: dirForGrant });
      continue;
    }
    if (choice === CWD_CHOICE_ALWAYS_ALLOW_PATH) {
      const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_cwd_allowlist", target.canonicalTarget, log);
      if (!saved.ok) {
        await opts.ui.notify?.(`Could not save to outside_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
      }
      if (opts.toolName === "bash") recordPerCallWritablePath(opts.toolCallId, target.canonicalTarget);
      continue;
    }
    if (choice === CWD_CHOICE_ALWAYS_ALLOW_DIR) {
      const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_cwd_allowlist", dirForGrant, log);
      if (!saved.ok) {
        await opts.ui.notify?.(`Could not save to outside_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
      }
      if (opts.toolName === "bash") recordPerCallWritablePath(opts.toolCallId, dirForGrant);
      continue;
    }

    log.info("cwd_boundary_user_denied", { tool: opts.toolName, target: target.canonicalTarget });
    return {
      block: true,
      reason: `⛔ User denied outside working directory access for ${opts.toolName} (${target.canonicalTarget}).`,
    };
  }

  return undefined;
}

// ── Bubblewrap (bwrap) Write-Only Kernel Containment for Bash ──────────────

let cachedBwrapProbe: BwrapCapabilities | null = null;
let cachedBwrapProbeExpiresAt = 0;
const BWRAP_FAILED_PROBE_TTL_MS = 5_000;

/** Test hook: override or reset cached `bwrap` probe result. */
export function setBwrapCapabilitiesForTests(caps: BwrapCapabilities | null): void {
  cachedBwrapProbe = caps;
  cachedBwrapProbeExpiresAt = caps ? Number.POSITIVE_INFINITY : 0;
}

export interface BwrapInstallPlan {
  label: string;
  commands: string[][];
  manualHint: string;
}

function defaultWhich(bin: string): boolean {
  const res = spawnSync("which", [bin], { stdio: "ignore", timeout: 3_000 });
  return !res.error && res.status === 0;
}

function defaultPasswordlessSudo(): boolean {
  const res = spawnSync("sudo", ["-n", "true"], { stdio: "ignore", timeout: 5_000 });
  return !res.error && res.status === 0;
}

/**
 * Detect a Linux package manager command to install `bubblewrap`.
 * Uses direct commands when root, `sudo -n` when passwordless sudo is available,
 * and returns `null` when automatic non-interactive installation is unavailable.
 */
export function detectBubblewrapInstallPlan(opts?: {
  platform?: NodeJS.Platform;
  which?: (bin: string) => boolean;
  isRoot?: boolean;
  hasPasswordlessSudo?: () => boolean;
}): BwrapInstallPlan | null {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux") return null;
  const which = opts?.which ?? defaultWhich;
  const isRoot = opts?.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);

  let baseCommands: string[][] | null = null;
  let manualHint = "sudo dnf install -y bubblewrap  # or: sudo apt-get install -y bubblewrap";
  if (which("dnf")) {
    baseCommands = [["dnf", "install", "-y", "bubblewrap"]];
    manualHint = "sudo dnf install -y bubblewrap";
  } else if (which("apt-get")) {
    baseCommands = [
      ["apt-get", "update"],
      ["apt-get", "install", "-y", "bubblewrap"],
    ];
    manualHint = "sudo apt-get update && sudo apt-get install -y bubblewrap";
  } else if (which("pacman")) {
    baseCommands = [["pacman", "-S", "--noconfirm", "bubblewrap"]];
    manualHint = "sudo pacman -S --noconfirm bubblewrap";
  } else if (which("zypper")) {
    baseCommands = [["zypper", "install", "-y", "bubblewrap"]];
    manualHint = "sudo zypper install -y bubblewrap";
  }
  if (!baseCommands) return null;

  if (isRoot) {
    return {
      label: baseCommands.map((c) => c.join(" ")).join(" && "),
      commands: baseCommands,
      manualHint,
    };
  }
  const checkSudo = opts?.hasPasswordlessSudo ?? defaultPasswordlessSudo;
  if (which("sudo") && checkSudo()) {
    const prefixed = baseCommands.map((c) => ["sudo", "-n", ...c]);
    return {
      label: prefixed.map((c) => c.join(" ")).join(" && "),
      commands: prefixed,
      manualHint,
    };
  }
  return null;
}

const BWRAP_DECLINED_KEY = "__piConfigBwrapInstallDeclinedSessions";

function getBwrapDeclinedSet(): Set<string> {
  const g = globalThis as Record<string, unknown>;
  let set = g[BWRAP_DECLINED_KEY] as Set<string> | undefined;
  if (!set) {
    set = new Set<string>();
    g[BWRAP_DECLINED_KEY] = set;
  }
  return set;
}

export function clearBwrapDeclinedSessions(): void {
  getBwrapDeclinedSet().clear();
}

export interface EnsureBwrapResult {
  caps: BwrapCapabilities;
  prompted: boolean;
  declined: boolean;
  installError?: string;
}

/**
 * When `outside_cwd_access` is `"deny"` or `"ask"` on host Linux and `bwrap` is missing,
 * ask the user interactively whether to install `bubblewrap` right now.
 * Never prompts headless, inside containers, or repeatedly after a decline in `ask` mode.
 */
export async function ensureBwrapOrPromptInstall(opts: {
  mode: OutsideCwdAccessMode;
  inContainer?: boolean;
  sessionId?: string | null;
  ui?: RestrictedFolderPromptUi | null;
  probe?: () => BwrapCapabilities;
  detectPlan?: () => BwrapInstallPlan | null;
  runCommand?: (cmd: string[]) => { ok: boolean; stderr: string };
  log?: Logger;
}): Promise<EnsureBwrapResult> {
  const log = opts.log ?? defaultLog;
  const probe = opts.probe ?? probeBwrapCapabilities;
  const initial = probe();
  if (initial.available || opts.inContainer || !opts.ui) {
    return { caps: initial, prompted: false, declined: false };
  }

  const sessionKey = normalizeSessionKey(opts.sessionId) ?? "__anon__";
  const declinedSet = getBwrapDeclinedSet();
  if (opts.mode === "ask" && declinedSet.has(sessionKey)) {
    return { caps: initial, prompted: false, declined: true };
  }

  const plan = (opts.detectPlan ?? detectBubblewrapInstallPlan)();
  if (!plan) {
    await opts.ui.notify?.(
      `bubblewrap (bwrap) is not installed (${initial.reason ?? "unavailable"}). Install it manually: sudo dnf install -y bubblewrap / sudo apt-get install -y bubblewrap`,
      "warning",
    );
    return { caps: initial, prompted: false, declined: false };
  }

  const installOpt = bwrapInstallChoice(plan.label);
  const title =
    `⚠️ bubblewrap (bwrap) is not installed (outside_cwd_access="${opts.mode}")\n` +
    `bwrap enforces kernel-level write containment so scripts inside cwd cannot modify files outside cwd.\n` +
    `Install bubblewrap now?`;
  const choice = await opts.ui.select(title, [installOpt, CWD_CHOICE_DECLINE_BWRAP_INSTALL]);
  if (choice !== installOpt) {
    declinedSet.add(sessionKey);
    log.info("bwrap_install_declined", { mode: opts.mode });
    return { caps: initial, prompted: true, declined: true };
  }

  const execCmd =
    opts.runCommand ??
    ((cmd: string[]) => {
      const env = process.env;
      const isApt = cmd.includes("apt-get");
      const res = spawnSync(cmd[0]!, cmd.slice(1), {
        encoding: "utf8",
        timeout: 300_000,
        env: isApt ? { ...env, DEBIAN_FRONTEND: "noninteractive" } : env,
      });
      return {
        ok: !res.error && res.status === 0,
        stderr: res.error ? res.error.message : (res.stderr || res.stdout || "").trim(),
      };
    });

  log.info("bwrap_install_started", { label: plan.label });
  for (const cmd of plan.commands) {
    const res = execCmd(cmd);
    if (!res.ok) {
      log.error("bwrap_install_failed", { cmd: cmd.join(" "), stderr: res.stderr.slice(0, 300) });
      await opts.ui.notify?.(
        `Failed to install bubblewrap (${res.stderr.slice(0, 140) || "command failed"}). Install manually: ${plan.manualHint}`,
        "error",
      );
      return { caps: initial, prompted: true, declined: false, installError: res.stderr || "install failed" };
    }
  }

  // Reset cached probe and re-verify bwrap now works
  if (!opts.probe) cachedBwrapProbe = null;
  const refreshed = probe();
  if (refreshed.available) {
    declinedSet.delete(sessionKey);
    log.info("bwrap_install_verified", { overlaySupported: refreshed.overlaySupported });
    await opts.ui.notify?.("✅ bubblewrap installed — kernel write containment is now active.", "info");
  } else {
    log.error("bwrap_install_probe_failed", { reason: refreshed.reason });
    await opts.ui.notify?.(
      `bubblewrap installed but probe failed (${refreshed.reason ?? "unknown"}). Manual hint: ${plan.manualHint}`,
      "error",
    );
  }
  return { caps: refreshed, prompted: true, declined: false };
}

export function probeBwrapCapabilities(): BwrapCapabilities {
  if (cachedBwrapProbe && (cachedBwrapProbe.available || Date.now() < cachedBwrapProbeExpiresAt)) {
    return cachedBwrapProbe;
  }
  if (process.platform !== "linux") {
    cachedBwrapProbe = { available: false, overlaySupported: false, reason: "bwrap requires Linux" };
    cachedBwrapProbeExpiresAt = Number.POSITIVE_INFINITY;
    return cachedBwrapProbe;
  }

  const basic = spawnSync(
    "bwrap",
    ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/true"],
    { stdio: "ignore", timeout: 5_000 },
  );
  if (basic.error || basic.status !== 0) {
    const reason = basic.error
      ? (basic.error as NodeJS.ErrnoException).code === "ENOENT"
        ? "bwrap binary not found in PATH"
        : basic.error.message
      : `bwrap exited with status ${basic.status}`;
    cachedBwrapProbe = { available: false, overlaySupported: false, reason };
    // Short TTL on failed probe so manually installing bubblewrap works without restarting Pi (#1732).
    cachedBwrapProbeExpiresAt = Date.now() + BWRAP_FAILED_PROBE_TTL_MS;
    return cachedBwrapProbe;
  }

  // Probe copy-on-write tmp-overlay support (bwrap >= 0.9) on a real disk dir (/usr — never /tmp,
  // because Linux overlayfs rejects stacking a tmp-overlay over a tmpfs mount!).
  const overlay = spawnSync(
    "bwrap",
    [
      "--die-with-parent",
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--overlay-src", "/usr",
      "--tmp-overlay", "/usr",
      "--",
      "/bin/true",
    ],
    { stdio: "ignore", timeout: 5_000 },
  );
  cachedBwrapProbe = {
    available: true,
    overlaySupported: !overlay.error && overlay.status === 0,
  };
  return cachedBwrapProbe;
}

export interface BuildBwrapArgsOptions {
  boundaryRoot: string;
  cwd: string;
  writablePaths?: readonly string[];
  homeDir?: string;
  overlaySupported: boolean;
  /** Optional user-owned copy of `/etc/ssh/ssh_config.d` to bind read-only over host drop-ins. */
  sshConfigBindDir?: string | null;
}

const BWRAP_SCRUB_IPC_ENV_KEYS = [
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "DOCKER_HOST",
  "PODMAN_HOST",
  "WAYLAND_DISPLAY",
  "DISPLAY",
];

/**
 * Stage readable `Include <path>` targets (such as Fedora/RHEL
 * `Include /etc/crypto-policies/back-ends/openssh.config`) as separate user-owned
 * files under `stageDir` and rewrite each `Include` line to point at the staged
 * files. Preserves OpenSSH `Host`/`Match` boundary restoration on `Include` return
 * and resolves relative system-config paths against `/etc/ssh` per `ssh_config(5)` (#1732).
 */
/** Tokenize OpenSSH `Include` arguments respecting `"quoted paths"` and stopping at unquoted `#` comments. */
function tokenizeSshIncludeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    if (i >= raw.length || raw[i] === "#") break;
    if (raw[i] === '"') {
      const end = raw.indexOf('"', i + 1);
      if (end === -1) break;
      const tok = raw.slice(i + 1, end);
      if (tok) tokens.push(tok);
      i = end + 1;
    } else {
      let start = i;
      // OpenSSH recognizes `#` as a comment only at token start (checked above),
      // so `#` inside an unquoted pathname is a literal filename character (#1732).
      while (i < raw.length && !/\s/.test(raw[i]!)) i++;
      const tok = raw.slice(start, i);
      if (tok) tokens.push(tok);
    }
  }
  return tokens;
}

function rewriteSshConfigIncludes(
  rawText: string,
  stageDir: string,
  counter: { next: number },
  depth = 0,
): string {
  if (depth > 3) return rawText;
  const out: string[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const inc = /^(\s*Include\s+)(.+)$/i.exec(line);
    if (!inc) {
      out.push(line);
      continue;
    }
    const patterns = tokenizeSshIncludeArgs(inc[2]!.trim());
    const stagedTargets: string[] = [];
    for (const pat of patterns) {
      // OpenSSH resolves relative Include paths in system config against /etc/ssh.
      const fullPat = pat.startsWith("/") ? pat : join("/etc/ssh", pat);
      const isGlob = fullPat.includes("*") || fullPat.includes("?");
      const matchedFiles: string[] = [];
      if (isGlob) {
        const dir = dirname(fullPat);
        const globName = fullPat.slice(dir.length + 1);
        const rx = new RegExp(`^${globName.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
        try {
          for (const f of readdirSync(dir).sort()) {
            if (!rx.test(f)) continue;
            const childPath = join(dir, f);
            try {
              if (statSync(childPath).isFile()) matchedFiles.push(childPath);
            } catch { /* skip unreadable include */ }
          }
        } catch { /* skip missing dir */ }
      } else {
        try {
          if (statSync(fullPat).isFile()) matchedFiles.push(fullPat);
        } catch {
          // Preserve unstageable/existing-but-unreadable literal targets so OpenSSH fails loudly
          // instead of silently dropping host-key or proxy policy (#1732).
          if (existsSync(fullPat)) {
            stagedTargets.push(pat.includes(" ") ? `"${pat}"` : pat);
          }
        }
      }
      for (const childPath of matchedFiles) {
        try {
          const childContent = readFileSync(childPath, "utf8");
          const stagedName = `.inc-${counter.next++}.conf`;
          const stagedFile = join(stageDir, stagedName);
          writeFileSync(stagedFile, rewriteSshConfigIncludes(childContent, stageDir, counter, depth + 1), {
            mode: 0o644,
          });
          // Mounted inside bwrap at `/etc/ssh/ssh_config.d`, so point Include at that path.
          stagedTargets.push(join("/etc/ssh/ssh_config.d", stagedName));
        } catch {
          // Preserve unstageable file so OpenSSH reports the error instead of silently dropping policy.
          stagedTargets.push(childPath.includes(" ") ? `"${childPath}"` : childPath);
        }
      }
    }
    if (stagedTargets.length > 0) {
      out.push(`${inc[1]}${stagedTargets.join(" ")}`);
    }
  }
  return out.join("\n") + "\n";
}

function prepareBwrapSshConfigDir(): string | null {
  const srcDir = "/etc/ssh/ssh_config.d";
  if (!existsSync(srcDir)) return null;
  try {
    const entries = readdirSync(srcDir, { withFileTypes: true });
    const stageDir = mkdtempSync(join(tmpdir(), "pi-bwrap-sshcfg-"));
    const counter = { next: 0 };
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const srcFile = join(srcDir, entry.name);
      const dstFile = join(stageDir, entry.name);
      try {
        const content = readFileSync(srcFile, "utf8");
        writeFileSync(dstFile, rewriteSshConfigIncludes(content, stageDir, counter), { mode: 0o644 });
      } catch {
        try {
          copyFileSync(srcFile, dstFile);
        } catch {
          /* skip unreadable root-only drop-in */
        }
      }
    }
    return stageDir;
  } catch {
    return null;
  }
}

/**
 * Build `bwrap` arguments for write-only kernel containment + read-only host:
 * - Entire host mounted `--ro-bind / /`
 * - Ephemeral RAM `--tmpfs /tmp` (+ `/var/tmp` and `/run/user/<uid>` IPC socket mask)
 * - Preserves host `/etc/ssh/ssh_config.d` drop-ins via user-owned copy when provided
 * - Copy-on-write `--tmp-overlay` on existing `~/.cache` and `~/.npm` (if supported) so
 *   `uv`/`npm` caches work at full speed without writing to the host
 * - Read-write `--bind` ONLY for `boundaryRoot`, verified worktree `.git` common dir,
 *   and existing user-approved/allowlisted paths (never widening missing files to parents)
 * - Re-mounts project `pi-config-settings.json(c)` read-only inside `boundaryRoot` so
 *   opaque workspace scripts cannot weaken `outside_cwd_access` or widen allowlists
 */
export function buildBwrapArgs(opts: BuildBwrapArgsOptions): string[] {
  const homeDir = opts.homeDir ?? homedir();
  const canonHome = resolveCanonicalPath(homeDir, homeDir, homeDir);
  const canonRoot = resolveCanonicalPath(opts.boundaryRoot, opts.cwd, homeDir);
  const canonCwd = resolveCanonicalPath(opts.cwd, opts.cwd, homeDir);

  const args: string[] = [
    "--die-with-parent",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
  ];
  if (existsSync("/var/tmp")) {
    args.push("--tmpfs", "/var/tmp");
  }
  // Mask host user runtime IPC sockets (D-Bus, Wayland, Podman/Docker) inside bwrap (#1732).
  if (typeof process.getuid === "function") {
    const runUserDir = `/run/user/${process.getuid()}`;
    if (existsSync(runUserDir)) {
      args.push("--tmpfs", runUserDir);
    }
  }
  // Mask host system container/IPC sockets (Docker, root Podman, system D-Bus) visible under /run & /var/run (#1732).
  for (const sysSock of [
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/podman/podman.sock",
    "/var/run/podman/podman.sock",
    "/run/dbus/system_bus_socket",
    "/var/run/dbus/system_bus_socket",
  ]) {
    if (existsSync(sysSock)) {
      args.push("--ro-bind", "/dev/null", sysSock);
    }
  }
  // Preserve host `/etc/ssh/ssh_config.d` drop-ins via a user-owned read-only copy when
  // available so OpenSSH accepts them inside unprivileged user namespaces without dropping site policy.
  if (existsSync("/etc/ssh/ssh_config.d")) {
    if (opts.sshConfigBindDir && existsSync(opts.sshConfigBindDir)) {
      args.push("--ro-bind", opts.sshConfigBindDir, "/etc/ssh/ssh_config.d");
    } else {
      args.push("--tmpfs", "/etc/ssh/ssh_config.d");
    }
  }

  // Ephemeral copy-on-write overlays for package manager caches so uv/npm work read-only on host
  if (opts.overlaySupported) {
    for (const rel of [".cache", ".npm"]) {
      const cacheDir = join(canonHome, rel);
      if (
        !isPathInsideFolder(cacheDir, canonRoot) &&
        existsSync(cacheDir) &&
        statSync(cacheDir).isDirectory()
      ) {
        args.push("--overlay-src", cacheDir, "--tmp-overlay", cacheDir);
      }
    }
  }

  // Writable binds (deduplicated) — NEVER bind non-existent targets' parent directories (#1732).
  const bindSet = new Set<string>([canonRoot]);
  const gitCommon = resolveWorktreeGitCommonDir(canonRoot, homeDir);
  if (gitCommon) bindSet.add(gitCommon);

  for (const rawPath of opts.writablePaths ?? []) {
    const canon = resolveCanonicalPath(rawPath, opts.cwd, homeDir);
    if (isPathInsideFolder(canon, canonRoot)) continue;
    if (existsSync(canon)) {
      bindSet.add(canon);
    }
  }

  for (const p of bindSet) {
    args.push("--bind", p, p);
  }

  // Lock `<pRoot>/.pi` read-only AFTER binding `canonRoot` writable (while re-binding only
  // non-symlink runtime subdirs `.pi/{tmp,data,memory,run,tasks,cron,logs}` inside `canonRoot`
  // writable) so opaque workspace scripts can neither modify existing `.pi/pi-config-settings.json(c)`
  // nor create new ones — including in fresh workspaces where `.pi` does not exist yet (masked with
  // ephemeral `--tmpfs` so forged policies vanish on exit) or nested checkouts under child `cwd` (#1732).
  const policyRoots = new Set<string>([canonRoot]);
  if (isPathInsideFolder(canonCwd, canonRoot)) {
    policyRoots.add(canonCwd);
  }
  for (const base of [canonRoot, canonCwd]) {
    try {
      const mainRoot = resolveCanonicalPath(resolveMainCheckoutRoot(base), base, homeDir);
      policyRoots.add(mainRoot);
    } catch { /* ignore */ }
  }
  const runtimePiSubdirs = ["tmp", "data", "memory", "run", "tasks", "cron", "logs"];
  for (const pRoot of policyRoots) {
    const piDir = join(pRoot, ".pi");
    try {
      const piLstat = existsSync(piDir) ? lstatSync(piDir) : null;
      let isEmptyPiDir = false;
      if (piLstat !== null && !piLstat.isSymbolicLink() && piLstat.isDirectory()) {
        try {
          isEmptyPiDir = readdirSync(piDir).length === 0;
        } catch {
          // Unlistable `.pi` directory (e.g. mode 0300): fail closed by treating as non-empty (`--ro-bind`).
          isEmptyPiDir = false;
        }
      }
      const isNonEmptyPiDir =
        piLstat !== null &&
        !piLstat.isSymbolicLink() &&
        piLstat.isDirectory() &&
        !isEmptyPiDir;
      if (isNonEmptyPiDir) {
        args.push("--ro-bind", piDir, piDir);
        // Only re-bind runtime subdirs for policy roots strictly inside `canonRoot`
        // (never main checkout when running in a linked worktree) and reject any symlink or external realpath.
        if (isPathInsideFolder(pRoot, canonRoot)) {
          for (const sub of runtimePiSubdirs) {
            const subPath = join(piDir, sub);
            try {
              const subLstat = lstatSync(subPath);
              if (subLstat.isSymbolicLink() || !subLstat.isDirectory()) continue;
              const subReal = realpathSync(subPath);
              if (!isPathInsideFolder(subReal, canonRoot)) continue;
              args.push("--bind", subPath, subPath);
            } catch { /* absent or unreadable */ }
          }
        }
      } else if ((!piLstat || (!piLstat.isSymbolicLink() && piLstat.isDirectory())) && isPathInsideFolder(pRoot, canonRoot)) {
        // Fresh workspace without `.pi/` (or with only an empty leftover `.pi/` mountpoint):
        // mount ephemeral `--tmpfs` at `<pRoot>/.pi` so scratch writes like `.pi/tmp` keep
        // working across calls while any forged `.pi/pi-config-settings.json(c)` vanishes on exit (#1732).
        args.push("--tmpfs", piDir);
      }
    } catch { /* ignore */ }
    for (const fname of SETTINGS_FILENAMES) {
      const policyFile = join(pRoot, ".pi", fname);
      try {
        const pfLstat = lstatSync(policyFile);
        if (!pfLstat.isSymbolicLink() && pfLstat.isFile()) {
          args.push("--ro-bind", policyFile, policyFile);
        }
      } catch { /* absent */ }
    }
  }

  const chdirTarget = isPathInsideFolder(canonCwd, canonRoot) ? canonCwd : canonRoot;
  args.push("--chdir", chdirTarget);
  return args;
}

/**
 * Create a `BashOperations` backend that executes commands inside `bwrap` write-only
 * kernel containment when `outside_cwd_access` is `deny` or `ask`.
 */
export function createBwrapBashOperations(opts: {
  boundaryRoot: string;
  writablePaths?: readonly string[];
  homeDir?: string;
  overlaySupported: boolean;
  shellPath?: string;
  log?: Logger;
}): BashOperations {
  const log = opts.log ?? defaultLog;
  const homeDir = opts.homeDir ?? homedir();
  const shellPath = opts.shellPath || "/bin/bash";

  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      if (signal?.aborted) throw new Error("aborted");
      try {
        await fsAccess(cwd, fsConstants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
      }

      const sshConfigBindDir = prepareBwrapSshConfigDir();
      // Track any non-existent `.pi` mountpoints that `bwrap --tmpfs` creates empty on the host
      // so we remove only those empty mountpoints in `finally` without polluting fresh workspaces.
      const preExistingPiDirs = new Set<string>();
      const bwrapArgs = buildBwrapArgs({
        boundaryRoot: opts.boundaryRoot,
        cwd,
        writablePaths: opts.writablePaths,
        homeDir,
        overlaySupported: opts.overlaySupported,
        sshConfigBindDir,
      });
      const ephemeralPiMountpoints: string[] = [];
      for (let bi = 0; bi + 1 < bwrapArgs.length; bi++) {
        if (bwrapArgs[bi] === "--tmpfs" && bwrapArgs[bi + 1]!.endsWith("/.pi")) {
          const mp = bwrapArgs[bi + 1]!;
          if (existsSync(mp)) preExistingPiDirs.add(mp);
          else ephemeralPiMountpoints.push(mp);
        }
      }

      const childEnv: NodeJS.ProcessEnv = { ...(env ?? process.env) };
      for (const ipcKey of BWRAP_SCRUB_IPC_ENV_KEYS) {
        delete childEnv[ipcKey];
      }
      if (!opts.overlaySupported) {
        if (!childEnv.UV_CACHE_DIR) childEnv.UV_CACHE_DIR = "/tmp/uv-cache";
        if (!childEnv.npm_config_cache) childEnv.npm_config_cache = "/tmp/npm-cache";
      }

      log.debug("bwrap_exec", { cwd, boundaryRoot: opts.boundaryRoot, writableCount: opts.writablePaths?.length ?? 0 });

      const child = spawn("bwrap", [...bwrapArgs, "--", shellPath, "-c", command], {
        cwd,
        detached: true,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const killTree = () => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      };

      let timedOut = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          killTree();
        }, timeout * 1000);
      }

      const onAbort = () => killTree();
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);

      try {
        const result = await new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((res, rej) => {
          child.once("error", rej);
          child.once("close", (code, sig) => res({ code, sig }));
        });
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeout}`);
        const exitCode =
          result.code ?? (result.sig ? 128 + ((osConstants.signals as Record<string, number>)[result.sig] ?? 1) : 1);
        return { exitCode };
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (sshConfigBindDir) {
          try { rmSync(sshConfigBindDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        // Only remove an ephemeral empty `.pi` mountpoint directly under `canonBoundary`
        // (which is itself the bwrap `--bind` mountpoint root and cannot be swapped for a
        // symlink by any contained process — zero ancestor-swap TOCTOU) (#1732).
        const canonBoundary = resolveCanonicalPath(opts.boundaryRoot, opts.boundaryRoot, homeDir);
        const rootPiMountpoint = join(canonBoundary, ".pi");
        if (ephemeralPiMountpoints.includes(rootPiMountpoint) && !preExistingPiDirs.has(rootPiMountpoint)) {
          try {
            const mpLstat = lstatSync(rootPiMountpoint);
            if (!mpLstat.isSymbolicLink() && mpLstat.isDirectory()) {
              rmdirSync(rootPiMountpoint);
            }
          } catch { /* non-empty, already gone, or still mounted */ }
        }
      }
    },
  };
}
