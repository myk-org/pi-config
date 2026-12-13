/**
 * Working-directory (`cwd`) boundary guard (issue #1732).
 *
 * Enforces the `outside_cwd_access` setting (`allow` | `ask` | `deny`, default `allow`):
 * - `allow`: unrestricted (fast no-op, identical to legacy Pi behavior).
 * - `ask`: prompts via bridged TUI/PiDash UI before any tool accesses paths outside `cwd`
 *   (fail-closed in headless/subagent/AFK contexts).
 * - `deny`: blocks all outside-`cwd` tool access (`read`/`write`/`edit`/`grep`/`find`/`ls`/
 *   `bash`/`subagent`/`coms_peer_spawn`/local-file `fetch_content`).
 *
 * Reuses hardened path/symlink normalization primitives from `restricted-folders.ts` and
 * shell segmentation from `bash-policy.ts`. Keeps runtime imports strictly free of
 * `@earendil-works/*` and `typebox` so `scripts/pidash-api.ts` stays architecture-clean.
 */

import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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

// ── Choice Labels ──────────────────────────────────────────────────────────

export const CWD_CHOICE_DENY = "Deny";
export const CWD_CHOICE_ALLOW_ONCE = "Allow Once";
export const CWD_CHOICE_ALLOW_PATH_SESSION = "Allow Path (this session)";
export const CWD_CHOICE_ALLOW_DIR_SESSION = "Allow Directory (this session)";
export const CWD_CHOICE_ALLOW_SYMLINK_SESSION = "Allow Symlink (this session)";
export const CWD_CHOICE_ALWAYS_ALLOW_PATH = "Always Allow Path (add to outside_cwd_allowlist)";
export const CWD_CHOICE_ALWAYS_ALLOW_DIR = "Always Allow Directory (add to outside_cwd_allowlist)";
export const CWD_CHOICE_ALWAYS_ALLOW_SYMLINK = "Always Allow Symlink (add to outside_symlinks_cwd_allowlist)";

// ── Session Grants ─────────────────────────────────────────────────────────

const SESSION_GRANTS_KEY = "__piConfigCwdBoundarySessionGrants";

function getSessionGrantMap(): Map<string, CwdBoundarySessionGrant[]> {
  const g = globalThis as Record<string, unknown>;
  let map = g[SESSION_GRANTS_KEY] as Map<string, CwdBoundarySessionGrant[]> | undefined;
  if (!map) {
    map = new Map<string, CwdBoundarySessionGrant[]>();
    g[SESSION_GRANTS_KEY] = map;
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

const PI_CONFIG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PI_BASH_SPILL_LOG_RE = /^\/tmp\/pi-bash-[^/]+\.log$/;
const SAFE_DEV_PATH_RE = /^\/dev\/(null|stdin|stdout|stderr|zero|urandom|random|fd\/\d+)$/;

const MAX_SKILL_FRONTMATTER_BYTES = 8192;

/**
 * True when `filePath` starts with YAML frontmatter containing a non-empty `description`
 * (the exact condition Pi's skill loader requires before advertising a skill file).
 */
function hasSkillFrontmatter(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(MAX_SKILL_FRONTMATTER_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_SKILL_FRONTMATTER_BYTES, 0);
    if (bytesRead <= 0) return false;
    const raw = buf.toString("utf8", 0, bytesRead).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    if (!raw.startsWith("---\n")) return false;
    const endIdx = raw.indexOf("\n---", 4);
    if (endIdx === -1) return false;
    const afterEnd = raw[endIdx + 4];
    if (afterEnd !== undefined && afterEnd !== "\n" && afterEnd !== " " && afterEnd !== "\t") return false;
    const lines = raw.slice(4, endIdx).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const match = /^description[ \t]*:[ \t]*(.*)$/.exec(lines[i]!);
      if (!match) continue;
      const value = match[1]!.trim();
      if (value === "" || /^[|>][+-]?$/.test(value)) {
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j]!;
          if (next.trim() === "") continue;
          if (/^[ \t]+/.test(next)) return next.trim().length > 0;
          break;
        }
        return false;
      }
      const unquoted =
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
          ? value.slice(1, -1).trim()
          : value;
      return unquoted.length > 0 && unquoted !== "null" && unquoted !== "~";
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * True when a symlinked terminal file inside a skill root matches an advertised Pi skill file:
 * - `SKILL.md` inside a skill root or subdirectory, or
 * - a direct `.md` child of the skill root (`depth === 1`),
 * whose canonical target is a regular file with valid skill frontmatter (`description`).
 */
function isAdvertisedSkillFile(canonTarget: string, part: string, depth: number): boolean {
  const isDeclaredSkillFile = part === "SKILL.md";
  const isRootMarkdownSkill = depth === 1 && part.endsWith(".md");
  if (!isDeclaredSkillFile && !isRootMarkdownSkill) return false;
  try {
    if (!statSync(canonTarget).isFile()) return false;
    return hasSkillFrontmatter(canonTarget);
  } catch {
    return false;
  }
}

function hasSkillManifest(dirPath: string): boolean {
  try {
    return statSync(join(dirPath, "SKILL.md")).isFile();
  } catch {
    return false;
  }
}

/**
 * True when `dirPath` resolves to a directory containing a `SKILL.md` regular file
 * whose canonical path stays inside that directory (prevents spoofing a skill dir
 * with a `SKILL.md` symlink pointing elsewhere).
 */
function isSkillDirectory(dirPath: string, baseCwd: string, homeDir: string): boolean {
  try {
    const canonDir = resolveCanonicalPath(dirPath, baseCwd, homeDir);
    if (!statSync(canonDir).isDirectory()) return false;
    const manifestPath = join(canonDir, "SKILL.md");
    if (!statSync(manifestPath).isFile()) return false;
    const canonManifest = resolveCanonicalPath(manifestPath, baseCwd, homeDir);
    return isPathInsideFolder(canonManifest, canonDir);
  } catch {
    return false;
  }
}

/**
 * Read-only Pi internal paths exempt ONLY for the `read` tool so installed skills,
 * Pi harness docs, and truncated tool-output spill logs remain usable under `deny`/`ask`.
 * Never exempt for `write`, `edit`, `bash`, `subagent`, or `coms_peer_spawn`.
 */
export function isReadOnlyPiInternalPath(
  canonicalTarget: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  rawCleanPath?: string,
  cwd?: string,
): boolean {
  if (PI_BASH_SPILL_LOG_RE.test(canonicalTarget)) return true;

  const agentDir = (env.PI_CODING_AGENT_DIR || "").trim() || join(homeDir, ".pi", "agent");
  const lexicalAgentDir = resolve(homeDir, expandHomePath(agentDir, homeDir));
  const canonAgentDir = resolveCanonicalPath(agentDir, homeDir, homeDir);
  const lexicalHome = resolve(homeDir);
  const canonHome = resolveCanonicalPath(homeDir, homeDir, homeDir);

  const canonPiConfigRoot = resolveCanonicalPath(PI_CONFIG_ROOT, PI_CONFIG_ROOT, homeDir);
  const baseCwd = cwd ?? homeDir;
  const lexicalAbs = rawCleanPath ? resolve(baseCwd, expandHomePath(rawCleanPath, homeDir)) : null;

  const symlinkSkillRoots: Array<{ lexicalRoot: string; root: string }> = [
    { lexicalRoot: join(lexicalAgentDir, "skills"), root: join(canonAgentDir, "skills") },
    {
      lexicalRoot: join(lexicalAgentDir, "npm", "node_modules", "pi-orchestrator-config", "skills"),
      root: join(canonAgentDir, "npm", "node_modules", "pi-orchestrator-config", "skills"),
    },
    { lexicalRoot: join(lexicalHome, ".agents", "skills"), root: join(canonHome, ".agents", "skills") },
    { lexicalRoot: join(PI_CONFIG_ROOT, "skills"), root: join(canonPiConfigRoot, "skills") },
  ];
  const allowedReadRoots: Array<{ lexicalRoot: string; root: string }> = [
    ...symlinkSkillRoots,
    { lexicalRoot: join(lexicalAgentDir, "git"), root: join(canonAgentDir, "git") },
    { lexicalRoot: join(lexicalAgentDir, "install"), root: join(canonAgentDir, "install") },
    {
      lexicalRoot: join(lexicalAgentDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "docs"),
      root: join(canonAgentDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "docs"),
    },
    {
      lexicalRoot: join(lexicalAgentDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "examples"),
      root: join(canonAgentDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "examples"),
    },
    {
      lexicalRoot: join(PI_CONFIG_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "docs"),
      root: join(canonPiConfigRoot, "node_modules", "@earendil-works", "pi-coding-agent", "docs"),
    },
    {
      lexicalRoot: join(PI_CONFIG_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "examples"),
      root: join(canonPiConfigRoot, "node_modules", "@earendil-works", "pi-coding-agent", "examples"),
    },
  ];

  for (const entry of allowedReadRoots) {
    const canonRoot = resolveCanonicalPath(entry.root, homeDir, homeDir);
    if (!isPathInsideFolder(canonicalTarget, canonRoot)) continue;
    // When a skill/doc root itself is symlinked, require the requested path to go
    // through the configured root so direct reads of its external destination stay guarded.
    if (
      canonRoot === entry.root ||
      (lexicalAbs !== null &&
        (isPathInsideFolder(lexicalAbs, entry.lexicalRoot) || isPathInsideFolder(lexicalAbs, entry.root)))
    ) {
      return true;
    }
  }

  // Allow read-only access to symlinked individual skill directories inside dedicated skill roots
  // (e.g. `~/.agents/skills/rex/SKILL.md -> ~/dotfiles/.agents/skills/rex/SKILL.md`),
  // while blocking `..` traversal, arbitrary file/non-skill symlinks, and nested re-escapes (#1753).
  if (lexicalAbs !== null) {
    const candidateSkillRoots = new Set<string>();
    for (const entry of symlinkSkillRoots) {
      candidateSkillRoots.add(entry.lexicalRoot);
      candidateSkillRoots.add(entry.root);
    }

    for (const skillRoot of candidateSkillRoots) {
      if (!isPathInsideFolder(lexicalAbs, skillRoot)) continue;
      const rel = relative(skillRoot, lexicalAbs);
      if (!rel) continue;
      const parts = rel.split(sep).filter(Boolean);
      let cur = skillRoot;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        cur = join(cur, part);
        try {
          if (lstatSync(cur).isSymbolicLink()) {
            const canonLink = resolveCanonicalPath(cur, baseCwd, homeDir);
            const isTerminal = i === parts.length - 1;
            const allowedDir =
              isSkillDirectory(canonLink, baseCwd, homeDir) && isPathInsideFolder(canonicalTarget, canonLink);
            const allowedFile =
              isTerminal && canonicalTarget === canonLink && isAdvertisedSkillFile(canonLink, part, parts.length);
            if (allowedDir || allowedFile) {
              defaultLog.debug("read_only_symlinked_skill_allowed", {
                skillRoot,
                symlinkPath: cur,
                canonicalTarget,
              });
              return true;
            }
            defaultLog.debug("read_only_symlinked_skill_rejected", {
              skillRoot,
              symlinkPath: cur,
              canonLink,
              canonicalTarget,
            });
            break;
          }
          // Mirror Pi's skill loader: once a directory already contains a SKILL.md,
          // do not recurse into subdirectories (only allow reaching that directory's own SKILL.md).
          if (i < parts.length - 1 && parts[i + 1] !== "SKILL.md" && hasSkillManifest(cur)) {
            break;
          }
        } catch {
          break;
        }
      }
    }
  }

  // Session spill logs under ~/.pi/agent/sessions/.../<session>/local/*.log
  const rawSessionsRoot = join(canonAgentDir, "sessions");
  const lexicalSessionsRoot = join(lexicalAgentDir, "sessions");
  const canonSessionsRoot = resolveCanonicalPath(rawSessionsRoot, homeDir, homeDir);
  const sessionsViaConfiguredRoot =
    canonSessionsRoot === rawSessionsRoot ||
    (lexicalAbs !== null &&
      (isPathInsideFolder(lexicalAbs, lexicalSessionsRoot) || isPathInsideFolder(lexicalAbs, rawSessionsRoot)));
  if (sessionsViaConfiguredRoot && isPathInsideFolder(canonicalTarget, canonSessionsRoot)) {
    const relSegments = relative(canonSessionsRoot, canonicalTarget).split(sep).filter(Boolean);
    const localIdx = relSegments.indexOf("local");
    if (localIdx >= 1 && localIdx === relSegments.length - 2 && relSegments[relSegments.length - 1]!.endsWith(".log")) {
      return true;
    }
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
    if (allowPiInternalRead && isReadOnlyPiInternalPath(canon, env, homeDir, clean, cwd)) return;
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
        log.info("cwd_boundary_allow_once_symlink", { tool: opts.toolName, symlink: relLink });
        continue;
      }
      if (choice === CWD_CHOICE_ALLOW_SYMLINK_SESSION) {
        addCwdBoundarySessionGrant(opts.sessionId, {
          scope: "symlink",
          symlinkPath: symlinkInfo.symlinkPath,
          targetPath: symlinkInfo.canonicalLinkTarget,
        });
        log.info("cwd_boundary_allow_symlink_session", { tool: opts.toolName, symlink: relLink });
        continue;
      }
      if (choice === CWD_CHOICE_ALWAYS_ALLOW_SYMLINK) {
        const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_symlinks_cwd_allowlist", pinnedEntry, log);
        if (!saved.ok) {
          await opts.ui.notify?.(`Could not save to outside_symlinks_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
        }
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
      log.info("cwd_boundary_allow_once", { tool: opts.toolName, target: target.canonicalTarget });
      continue;
    }
    if (choice === CWD_CHOICE_ALLOW_PATH_SESSION) {
      addCwdBoundarySessionGrant(opts.sessionId, { scope: "path", targetPath: target.canonicalTarget });
      log.info("cwd_boundary_allow_path_session", { tool: opts.toolName, target: target.canonicalTarget });
      continue;
    }
    if (choice === CWD_CHOICE_ALLOW_DIR_SESSION) {
      addCwdBoundarySessionGrant(opts.sessionId, { scope: "directory", targetPath: dirForGrant });
      log.info("cwd_boundary_allow_dir_session", { tool: opts.toolName, dir: dirForGrant });
      continue;
    }
    if (choice === CWD_CHOICE_ALWAYS_ALLOW_PATH) {
      const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_cwd_allowlist", target.canonicalTarget, log);
      if (!saved.ok) {
        await opts.ui.notify?.(`Could not save to outside_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
      }
      continue;
    }
    if (choice === CWD_CHOICE_ALWAYS_ALLOW_DIR) {
      const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_cwd_allowlist", dirForGrant, log);
      if (!saved.ok) {
        await opts.ui.notify?.(`Could not save to outside_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
      }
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
