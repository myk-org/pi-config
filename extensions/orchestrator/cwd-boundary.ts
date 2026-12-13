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
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger, type Logger } from "../shared/logger.js";
import {
  extractCommandSubstitutionsPreservingQuotes,
  preprocessAnsiCQuotes,
  projectSettingsTrust,
  resolveEffectiveCwd,
  stripHeredocBodiesPreservingOpeners,
  stripUnquotedShellComments,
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
const SHELL_CONTROL_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!"]);
const CD_TARGET_RE = /(?:^|[;&|(\n])\s*(?:builtin\s+)?(?:cd|pushd)(?:\s+-[LP]+)*(?:\s+--)?\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)\n]+))/;
const DYNAMIC_EXPANSION_RE = /\$\{|\$\(|`|\$[A-Za-z_@*#?0-9-]/;
const REDIR_OP_ONLY_RE = /^[0-9]*(?:>>|>\|?|<|<&|>&|&>>?)$/;
const REDIR_ATTACHED_RE = /^[0-9]*(?:>>|>\|?|<|&>>?)(.+)$/;
const HEREDOC_OR_HERESTRING_OP_ONLY_RE = /^[0-9]*(?:<<-?|<<<)$/;
const HEREDOC_OR_HERESTRING_ATTACHED_RE = /^[0-9]*(?:<<-?|<<<).+$/;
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

function openerInvokesShell(openerLine: string): boolean {
  const segs = unquotedSegments(openerLine);
  const groups: (typeof segs)[] = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const prev = i > 0 ? segs[i - 1]! : null;
    const prevEnd = prev ? prev.start + prev.text.length : -1;
    if (prev && openerLine.slice(prevEnd, seg.start).trim() === "|") {
      groups[groups.length - 1]!.push(seg);
    } else {
      groups.push([seg]);
    }
  }

  for (const group of groups) {
    if (!group.some((seg) => seg.text.includes("<<"))) continue;
    for (const seg of group) {
      const cleaned = seg.text.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=)?\$\(\s*|^\(\s*/, "");
      if (!cleaned) continue;
      const tokens = tokenize(cleaned);
      let cmdIdx = -1;
      let cmdBase = "";
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
        if (HEREDOC_OR_HERESTRING_OP_ONLY_RE.test(tok) || REDIR_OP_ONLY_RE.test(tok)) {
          i++;
          continue;
        }
        if (HEREDOC_OR_HERESTRING_ATTACHED_RE.test(tok) || REDIR_ATTACHED_RE.test(tok)) {
          continue;
        }
        const base = stripOuterQuotes(tok).split("/").pop() ?? "";
        if (SHELL_WRAPPERS.has(base) || SHELL_CONTROL_KEYWORDS.has(tok)) continue;
        cmdIdx = i;
        cmdBase = base;
        break;
      }
      if (cmdIdx === -1 || !NESTED_SHELLS.has(cmdBase)) continue;
      let hasCommandFlag = false;
      for (let j = cmdIdx + 1; j < tokens.length; j++) {
        const tok = stripOuterQuotes(tokens[j]!);
        if (tok === "--") break;
        if (/^-[a-zA-Z]*c/.test(tok)) {
          hasCommandFlag = true;
          break;
        }
      }
      if (!hasCommandFlag) return true;
    }
  }
  return false;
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
const CMD_TEXT_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  gh: new Set(["-b", "-t"]),
  git: new Set(["-m", "-S", "-G", "--grep"]),
};
const GIT_GLOBAL_PATH_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);

// ── Layer 1: Unified Foreign-Namespace Exec Grammar ────────────────────────

type FlagValueOutcome =
  | { kind: "skip" }
  | { kind: "path"; value: string }
  | { kind: "nested-cmd"; value: string };

type FlagValueHandler = (rawVal: string) => FlagValueOutcome;
type PendingArgAction = "skip" | "path" | FlagValueHandler;

interface FlagSpec {
  pathFlags?: ReadonlySet<string>;
  nonPathFlags?: ReadonlySet<string>;
  /** Single-char short path flags that accept an attached path (`-f/path`, `-i/path`). */
  attachedPathShortFlags?: ReadonlySet<string>;
  /** Single-char short non-path flags that accept an attached value (`-H...`, `-f...`). */
  attachedNonPathShortFlags?: ReadonlySet<string>;
  /** Custom flag value parsers (`--mount`, `-v`/`--volume`, ssh `-o`, curl `-d`/`-F`, forge `-F`). */
  flagHandlers?: Readonly<Record<string, FlagValueHandler>>;
  /** Combined short flag regex whose next token is a non-path value (`-itw /app`). */
  combinedNonPathRe?: RegExp;
  /** Attached short non-path flag regex (`-eFOO=val`). */
  attachedNonPathRe?: RegExp;
  /** Combined short flag regex whose next token uses a custom value handler (`-itv /etc:/mnt`). */
  combinedHandled?: { re: RegExp; handler: FlagValueHandler };
}

interface ForeignExecSpec extends FlagSpec {
  /** Subcommand transitions. When omitted, the stage expects target options/positionals. */
  subcommands?: Readonly<Record<string, ForeignExecSpec>>;
  /** Whether the 1st positional transitions into `"foreign-args"`. */
  positionalEntersForeign?: boolean;
  /** Whether `--` immediately transitions into `"foreign-args"`. */
  doubleDashEntersForeign?: boolean;
}

type ForeignExecStage = ForeignExecSpec | "foreign-args" | "other";

interface ForeignExecStepResult {
  nextStage: ForeignExecStage;
  action:
    | "skip"
    | "skip-foreign-arg"
    | "skip-next-non-path"
    | "expect-host-path-next"
    | "expect-handled-next"
    | "scan-candidate"
    | "scan-nested-cmd"
    | "end-of-options"
    | "fallthrough";
  candidate?: string;
  nestedCmd?: string;
  handler?: FlagValueHandler;
}

function handleDockerVolumeValue(rawVal: string): FlagValueOutcome {
  const unq = stripOuterQuotes(rawVal);
  const colon = unq.indexOf(":");
  if (colon === -1) return { kind: "skip" };
  const hostSide = unq.slice(0, colon);
  if (
    hostSide.startsWith("/") ||
    hostSide.startsWith("~") ||
    hostSide.startsWith(".") ||
    hostSide.startsWith("$")
  ) {
    return { kind: "path", value: hostSide };
  }
  return { kind: "skip" };
}

function handleDockerMountValue(rawVal: string): FlagValueOutcome {
  const unq = stripOuterQuotes(rawVal);
  for (const part of unq.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (key === "source" || key === "src") {
      const val = stripOuterQuotes(part.slice(eq + 1).trim());
      return val ? { kind: "path", value: val } : { kind: "skip" };
    }
  }
  return { kind: "skip" };
}

const SSH_PATH_OPTIONS = new Set([
  "identityfile",
  "controlpath",
  "userknownhostsfile",
  "globalknownhostsfile",
  "certificatefile",
]);
const SSH_LOCAL_CMD_OPTIONS = new Set(["proxycommand", "localcommand"]);

function handleSshOptionValue(rawVal: string): FlagValueOutcome {
  const unq = stripOuterQuotes(rawVal).trim();
  const m = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s+)\s*(.+)$/.exec(unq);
  if (!m) return { kind: "skip" };
  const key = m[1]!.toLowerCase();
  const val = stripOuterQuotes(m[2]!.trim());
  if (!val) return { kind: "skip" };
  if (SSH_PATH_OPTIONS.has(key)) return { kind: "path", value: val };
  if (SSH_LOCAL_CMD_OPTIONS.has(key)) return { kind: "nested-cmd", value: val };
  return { kind: "skip" };
}

function outcomeToForeignStep(stage: ForeignExecStage, outcome: FlagValueOutcome): ForeignExecStepResult {
  if (outcome.kind === "path") return { nextStage: stage, action: "scan-candidate", candidate: outcome.value };
  if (outcome.kind === "nested-cmd") return { nextStage: stage, action: "scan-nested-cmd", nestedCmd: outcome.value };
  return { nextStage: stage, action: "skip" };
}

const CONTAINER_GLOBAL_PATH_FLAGS = new Set([
  "--config", "--tlscacert", "--tlscert", "--tlskey", "--identity", "--root", "--runroot",
  "--tmpdir", "--network-config-dir", "--hooks-dir", "--volumepath", "--imagestore", "--conmon",
]);
const CONTAINER_GLOBAL_NON_PATH_FLAGS = new Set([
  "-c", "--context", "--connection", "-H", "--host", "--url", "-l", "--log-level",
  "--storage-driver", "--storage-opt", "--events-backend", "--cgroup-manager",
  "--runtime", "--runtime-flag", "--module", "--secret", "--address", "--namespace",
]);
const COMPOSE_GLOBAL_PATH_FLAGS = new Set(["-f", "--file", "--project-directory", "--env-file"]);
const COMPOSE_GLOBAL_NON_PATH_FLAGS = new Set([
  "-p", "--project-name", "--profile", "--ansi", "--progress", "--parallel",
]);
const CONTAINER_EXEC_SPEC: ForeignExecSpec = {
  pathFlags: new Set(["--env-file"]),
  nonPathFlags: new Set([
    "-e", "--env", "-u", "--user", "-w", "--workdir", "--detach-keys", "--index", "--preserve-fds",
  ]),
  combinedNonPathRe: /^-[a-zA-Z]*[euw]$/,
  attachedNonPathRe: /^-[a-zA-Z]*e.+/,
  positionalEntersForeign: true,
};
const CONTAINER_RUN_SPEC: ForeignExecSpec = {
  pathFlags: new Set(["--env-file", "--cidfile", "--label-file", "--device"]),
  flagHandlers: {
    "-v": handleDockerVolumeValue,
    "--volume": handleDockerVolumeValue,
    "--mount": handleDockerMountValue,
  },
  nonPathFlags: new Set([
    "-e", "--env", "-u", "--user", "-w", "--workdir", "-p", "--publish", "--name",
    "--network", "--net", "--entrypoint", "-h", "--hostname", "--restart", "-m", "--memory",
    "--cpus", "--platform", "--pull", "--log-driver", "--log-opt", "-l", "--label",
    "--cap-add", "--cap-drop", "--userns", "--pid", "--ipc", "--uts", "--shm-size", "--ulimit",
    "--stop-signal", "--health-cmd", "--tmpfs", "--add-host", "--dns", "--expose",
    "--group-add", "--mac-address", "--runtime", "--security-opt", "--sysctl",
  ]),
  combinedNonPathRe: /^-[a-zA-Z]*[euwp]$/,
  attachedNonPathRe: /^-[a-zA-Z]*e.+/,
  combinedHandled: { re: /^-[a-zA-Z]*v$/, handler: handleDockerVolumeValue },
  positionalEntersForeign: true,
};
const COMPOSE_GLOBAL_SPEC: ForeignExecSpec = {
  pathFlags: COMPOSE_GLOBAL_PATH_FLAGS,
  attachedPathShortFlags: new Set(["-f"]),
  nonPathFlags: COMPOSE_GLOBAL_NON_PATH_FLAGS,
  subcommands: { exec: CONTAINER_EXEC_SPEC, run: CONTAINER_RUN_SPEC },
};
const CONTAINER_GLOBAL_SPEC: ForeignExecSpec = {
  pathFlags: CONTAINER_GLOBAL_PATH_FLAGS,
  nonPathFlags: CONTAINER_GLOBAL_NON_PATH_FLAGS,
  subcommands: {
    exec: CONTAINER_EXEC_SPEC,
    run: CONTAINER_RUN_SPEC,
    create: CONTAINER_RUN_SPEC,
    compose: COMPOSE_GLOBAL_SPEC,
  },
};

const KUBECTL_PATH_FLAGS = new Set([
  "--kubeconfig", "--certificate-authority", "--client-certificate", "--client-key",
  "--token-file", "--cache-dir", "-f", "--filename",
]);
const KUBECTL_NON_PATH_FLAGS = new Set([
  "-n", "--namespace", "--context", "--cluster", "--user", "-s", "--server",
  "--as", "--as-group", "--as-uid", "--request-timeout", "-v", "--v", "--token",
  "--username", "--password", "-c", "--container", "--image", "--env", "--overrides",
  "--pod-running-timeout", "-l", "--selector", "--target", "--profile", "--restart",
  "--port", "--labels", "--annotations",
]);
const KUBECTL_TARGET_SPEC: ForeignExecSpec = {
  pathFlags: KUBECTL_PATH_FLAGS,
  attachedPathShortFlags: new Set(["-f"]),
  nonPathFlags: KUBECTL_NON_PATH_FLAGS,
  positionalEntersForeign: true,
  doubleDashEntersForeign: true,
};
const KUBECTL_GLOBAL_SPEC: ForeignExecSpec = {
  pathFlags: KUBECTL_PATH_FLAGS,
  attachedPathShortFlags: new Set(["-f"]),
  nonPathFlags: KUBECTL_NON_PATH_FLAGS,
  subcommands: {
    exec: KUBECTL_TARGET_SPEC,
    run: KUBECTL_TARGET_SPEC,
    debug: KUBECTL_TARGET_SPEC,
  },
};

const SSH_PATH_FLAGS = new Set(["-i", "-F", "-S", "-E", "-b"]);
const SSH_SPEC: ForeignExecSpec = {
  pathFlags: SSH_PATH_FLAGS,
  attachedPathShortFlags: SSH_PATH_FLAGS,
  flagHandlers: { "-o": handleSshOptionValue },
  nonPathFlags: new Set([
    "-p", "-l", "-J", "-L", "-R", "-D", "-W", "-c", "-m", "-B", "-Q", "-w", "--ssh",
  ]),
  positionalEntersForeign: true,
};

const LXC_GLOBAL_SPEC: ForeignExecSpec = {
  subcommands: {
    exec: {
      nonPathFlags: new Set(["--env", "--cwd", "--user", "--group", "--mode"]),
      positionalEntersForeign: true,
      doubleDashEntersForeign: true,
    },
  },
};
const MULTIPASS_GLOBAL_SPEC: ForeignExecSpec = {
  subcommands: {
    exec: {
      nonPathFlags: new Set(["-d", "--working-directory"]),
      positionalEntersForeign: true,
      doubleDashEntersForeign: true,
    },
  },
};
const LIMACTL_GLOBAL_SPEC: ForeignExecSpec = {
  subcommands: {
    shell: {
      nonPathFlags: new Set(["--workdir", "--shell"]),
      positionalEntersForeign: true,
    },
  },
};
const VAGRANT_GLOBAL_SPEC: ForeignExecSpec = {
  subcommands: {
    ssh: {
      nonPathFlags: new Set(["-c", "--command"]),
      attachedNonPathRe: /^-c.+/,
      positionalEntersForeign: false,
    },
  },
};

const FOREIGN_EXEC_SPECS: Readonly<Record<string, ForeignExecSpec>> = {
  docker: CONTAINER_GLOBAL_SPEC,
  podman: CONTAINER_GLOBAL_SPEC,
  nerdctl: CONTAINER_GLOBAL_SPEC,
  crictl: CONTAINER_GLOBAL_SPEC,
  "docker-compose": COMPOSE_GLOBAL_SPEC,
  "podman-compose": COMPOSE_GLOBAL_SPEC,
  kubectl: KUBECTL_GLOBAL_SPEC,
  oc: KUBECTL_GLOBAL_SPEC,
  ssh: SSH_SPEC,
  slogin: SSH_SPEC,
  mosh: SSH_SPEC,
  lxc: LXC_GLOBAL_SPEC,
  incus: LXC_GLOBAL_SPEC,
  multipass: MULTIPASS_GLOBAL_SPEC,
  limactl: LIMACTL_GLOBAL_SPEC,
  vagrant: VAGRANT_GLOBAL_SPEC,
};

function matchFlagSpec(spec: FlagSpec, rawTok: string, unqTok: string): Omit<ForeignExecStepResult, "nextStage"> {
  const exactHandler = spec.flagHandlers?.[unqTok];
  if (exactHandler) return { action: "expect-handled-next", handler: exactHandler };
  if (spec.pathFlags?.has(unqTok)) return { action: "expect-host-path-next" };
  if (spec.nonPathFlags?.has(unqTok)) return { action: "skip-next-non-path" };

  if (unqTok.length > 2 && unqTok[1] !== "-") {
    const shortFlag = unqTok.slice(0, 2);
    const shortHandler = spec.flagHandlers?.[shortFlag];
    if (shortHandler) {
      const attached = rawTok.startsWith(shortFlag) ? rawTok.slice(2) : unqTok.slice(2);
      const outcome = shortHandler(attached.startsWith("=") ? attached.slice(1) : attached);
      return outcomeToForeignStep("other", outcome);
    }
    if (spec.attachedPathShortFlags?.has(shortFlag)) {
      const attached = rawTok.startsWith(shortFlag) ? rawTok.slice(2) : unqTok.slice(2);
      return { action: "scan-candidate", candidate: attached.startsWith("=") ? attached.slice(1) : attached };
    }
    if (spec.attachedNonPathShortFlags?.has(shortFlag)) return { action: "skip" };
  }

  if (spec.attachedNonPathRe?.test(unqTok)) return { action: "skip" };
  if (spec.combinedHandled?.re.test(unqTok)) {
    return { action: "expect-handled-next", handler: spec.combinedHandled.handler };
  }
  if (spec.combinedNonPathRe?.test(unqTok)) return { action: "skip-next-non-path" };

  const eq = rawTok.indexOf("=");
  if (eq !== -1) {
    const flagName = stripOuterQuotes(rawTok.slice(0, eq));
    const rawVal = rawTok.slice(eq + 1);
    const eqHandler = spec.flagHandlers?.[flagName];
    if (eqHandler) return outcomeToForeignStep("other", eqHandler(rawVal));
    if (spec.nonPathFlags?.has(flagName)) return { action: "skip" };
    // Fail-closed: scan unknown or path `--flag=val` values as host path candidates.
    return { action: "scan-candidate", candidate: rawVal };
  }
  return { action: "skip" };
}

function stepForeignExecStage(
  stage: ForeignExecStage,
  rawTok: string,
  unqTok: string,
  endOfOptions: boolean,
): ForeignExecStepResult {
  if (stage === "foreign-args") return { nextStage: "foreign-args", action: "skip-foreign-arg" };
  if (stage === "other") return { nextStage: "other", action: "fallthrough" };

  if (!endOfOptions && unqTok === "--") {
    if (stage.doubleDashEntersForeign) {
      return { nextStage: "foreign-args", action: "skip-foreign-arg" };
    }
    return { nextStage: stage, action: "end-of-options" };
  }

  if (!endOfOptions && unqTok.startsWith("-")) {
    return { ...matchFlagSpec(stage, rawTok, unqTok), nextStage: stage };
  }

  if (stage.subcommands) {
    const sub = stage.subcommands[unqTok];
    return sub ? { nextStage: sub, action: "skip" } : { nextStage: "other", action: "fallthrough" };
  }
  if (stage.positionalEntersForeign) {
    return { nextStage: "foreign-args", action: "skip-foreign-arg" };
  }
  return { nextStage: stage, action: "fallthrough" };
}

// ── Layer 2: Non-Filesystem Operand & Flag Tables ──────────────────────────

const TEXT_OUTPUT_BINARIES = new Set(["echo", "printf"]);
const SED_BINARIES = new Set(["sed", "gsed"]);
const AWK_BINARIES = new Set(["awk", "gawk", "mawk", "nawk"]);
const JQ_YQ_BINARIES = new Set(["jq", "yq"]);
const PROGRAM_FIRST_BINARIES = new Set([...SED_BINARIES, ...AWK_BINARIES, ...JQ_YQ_BINARIES]);
const PROGRAM_FILE_FLAGS = new Set(["-f", "--file", "--from-file"]);
const AWK_NON_PATH_FLAGS = new Set(["-F", "-v"]);
const JQ_YQ_NON_PATH_FLAGS = new Set(["--indent", "-o", "--output-format", "-p", "--input-format"]);
const JQ_YQ_PAIR_NON_PATH_FLAGS = new Set(["--arg", "--argjson"]);
const JQ_YQ_PAIR_FILE_FLAGS = new Set(["--rawfile", "--slurpfile"]);

const INLINE_CODE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  python: new Set(["-c"]),
  python3: new Set(["-c"]),
  node: new Set(["-e", "-E"]),
  perl: new Set(["-e", "-E"]),
  ruby: new Set(["-e", "-E"]),
  lua: new Set(["-e", "-E"]),
  bun: new Set(["-e", "-E"]),
  php: new Set(["-r"]),
};

const FORGE_API_BINARIES = new Set(["gh", "glab"]);

function handleForgeFieldValue(rawVal: string): FlagValueOutcome {
  const unq = stripOuterQuotes(rawVal);
  const idx = unq.indexOf("=@");
  if (idx === -1) return { kind: "skip" };
  const pathVal = stripOuterQuotes(unq.slice(idx + 2));
  return pathVal ? { kind: "path", value: pathVal } : { kind: "skip" };
}

const FORGE_API_FLAG_SPEC: FlagSpec = {
  pathFlags: new Set(["--input"]),
  nonPathFlags: new Set([
    "-X", "--method", "-H", "--header", "-q", "--jq", "-t", "--template",
    "--hostname", "--cache", "--preview", "-f", "--raw-field",
  ]),
  attachedNonPathShortFlags: new Set(["-X", "-H", "-q", "-t", "-f"]),
  flagHandlers: { "-F": handleForgeFieldValue, "--field": handleForgeFieldValue },
};

function handleCurlDataValue(rawVal: string): FlagValueOutcome {
  const unq = stripOuterQuotes(rawVal);
  if (!unq.startsWith("@")) return { kind: "skip" };
  const pathVal = stripOuterQuotes(unq.slice(1));
  return pathVal ? { kind: "path", value: pathVal } : { kind: "skip" };
}

function handleCurlFormValue(rawVal: string): FlagValueOutcome {
  const unq = stripOuterQuotes(rawVal);
  const m = /=[@<]([^;]+)/.exec(unq);
  if (!m) return { kind: "skip" };
  const pathVal = stripOuterQuotes(m[1]!.trim());
  return pathVal ? { kind: "path", value: pathVal } : { kind: "skip" };
}

const CURL_FLAG_SPEC: FlagSpec = {
  nonPathFlags: new Set([
    "-H", "--header", "-X", "--request", "-A", "--user-agent", "-u", "--user",
    "-e", "--referer", "--resolve", "--connect-to", "-x", "--proxy",
    "-m", "--max-time", "--connect-timeout", "--retry",
    "--data-raw", "--data-urlencode", "--oauth2-bearer", "--form-string",
  ]),
  attachedNonPathShortFlags: new Set(["-H", "-X", "-A", "-u", "-e", "-x", "-m"]),
  attachedPathShortFlags: new Set(["-o", "-K", "-T", "-D", "-c", "-b", "-E"]),
  flagHandlers: {
    "-d": handleCurlDataValue,
    "--data": handleCurlDataValue,
    "--data-binary": handleCurlDataValue,
    "--data-ascii": handleCurlDataValue,
    "-F": handleCurlFormValue,
    "--form": handleCurlFormValue,
  },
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

  const decoded = preprocessAnsiCQuotes(rawCommand);
  const withoutComments = stripUnquotedShellComments(decoded);
  const { stripped: command, expandedSubs, heredocs } = stripHeredocBodiesPreservingOpeners(withoutComments);
  if (heredocs.length > 0) {
    defaultLog.debug("scan_bash_heredocs_stripped", { count: heredocs.length, expandedSubs: expandedSubs.length });
  }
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

  const mergeNestedScan = (inner: string, nestedCwd: string) => {
    if (!inner.trim()) return;
    const nested = scanBashOutsideCwdTargets(inner, nestedCwd, boundaryRoot, homeDir, env, vars, depth + 1, dynamicVars);
    for (const t of nested.targets) {
      if (t.isDirectoryHint) dirSet.add(t.path);
      else fileSet.add(t.path);
    }
    unresolved.push(...nested.unresolved);
  };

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

    // 2. Scan file operands and redirection targets while skipping argv[0] command executables,
    //    foreign-namespace exec arguments (docker/kubectl/ssh/vm CLIs), and non-path operands.
    const hostTokens: string[] = [];
    const pendingArgs: PendingArgAction[] = [];
    let seenCommand = false;
    let cmdBase = "";
    let cmdSubcommand: string | null = null;
    let seenSearchPattern = false;
    let seenProgram = false;
    let foreignExecStage: ForeignExecStage | null = null;
    let skippedForeignExecArgs = 0;
    let endOfOptions = false;
    let expectRedirTarget = false;
    let skipNextHeredocArg = false;

    const resetCommandState = () => {
      if (skippedForeignExecArgs > 0) {
        defaultLog.debug("scan_bash_foreign_exec_args_skipped", {
          cmd: cmdBase,
          skippedArgs: skippedForeignExecArgs,
        });
      }
      pendingArgs.length = 0;
      seenCommand = false;
      cmdBase = "";
      cmdSubcommand = null;
      seenSearchPattern = false;
      seenProgram = false;
      foreignExecStage = null;
      skippedForeignExecArgs = 0;
      endOfOptions = false;
      expectRedirTarget = false;
      skipNextHeredocArg = false;
    };

    for (const rawTok of tokens) {
      if (!rawTok || SHELL_OPERATORS.has(rawTok)) {
        resetCommandState();
        if (rawTok) hostTokens.push(rawTok);
        continue;
      }

      // Popped below if skipped as a foreign-namespace target/argument so nested host shell scan ignores it.
      hostTokens.push(rawTok);

      if (skipNextHeredocArg) {
        skipNextHeredocArg = false;
        continue;
      }

      if (HEREDOC_OR_HERESTRING_OP_ONLY_RE.test(rawTok)) {
        skipNextHeredocArg = true;
        continue;
      }

      if (HEREDOC_OR_HERESTRING_ATTACHED_RE.test(rawTok)) {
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
          foreignExecStage = FOREIGN_EXEC_SPECS[base] ?? null;
          continue;
        } else if (pendingArgs.length > 0) {
          const nextAction = pendingArgs.shift()!;
          if (nextAction === "skip") continue;
          if (nextAction === "path") {
            candidate = rawTok;
          } else {
            const outcome = nextAction(rawTok);
            if (outcome.kind === "skip") continue;
            if (outcome.kind === "nested-cmd") {
              mergeNestedScan(outcome.value, activeCwd);
              continue;
            }
            candidate = outcome.value;
          }
        } else if (foreignExecStage === "foreign-args") {
          hostTokens.pop();
          skippedForeignExecArgs++;
          continue;
        } else {
          const unqTok = stripOuterQuotes(rawTok);
          let fallthroughToGeneral = true;

          if (foreignExecStage !== null && foreignExecStage !== "other") {
            const step = stepForeignExecStage(foreignExecStage, rawTok, unqTok, endOfOptions);
            foreignExecStage = step.nextStage;
            if (step.action === "skip") continue;
            if (step.action === "end-of-options") {
              endOfOptions = true;
              continue;
            }
            if (step.action === "skip-foreign-arg") {
              hostTokens.pop();
              skippedForeignExecArgs++;
              continue;
            }
            if (step.action === "skip-next-non-path") {
              pendingArgs.push("skip");
              continue;
            }
            if (step.action === "expect-host-path-next") {
              pendingArgs.push("path");
              continue;
            }
            if (step.action === "expect-handled-next" && step.handler) {
              pendingArgs.push(step.handler);
              continue;
            }
            if (step.action === "scan-nested-cmd" && step.nestedCmd) {
              mergeNestedScan(step.nestedCmd, activeCwd);
              continue;
            }
            if (step.action === "scan-candidate") {
              candidate = step.candidate ?? null;
              fallthroughToGeneral = false;
            }
          }

          if (fallthroughToGeneral) {
            if (!endOfOptions && unqTok === "--") {
              endOfOptions = true;
              continue;
            }

            // Pure text output (`echo`, `printf`): non-redirect operands are data/format strings.
            if (TEXT_OUTPUT_BINARIES.has(cmdBase)) {
              continue;
            }

            // Capture first positional subcommand for multi-subcommand CLIs (`gh`/`glab`/`git`/`deno`).
            const tracksSubcommand =
              FORGE_API_BINARIES.has(cmdBase) || cmdBase === "git" || cmdBase === "deno";
            if (tracksSubcommand && cmdSubcommand === null) {
              if (!endOfOptions && cmdBase === "git" && GIT_GLOBAL_PATH_FLAGS.has(unqTok)) {
                pendingArgs.push("path");
                continue;
              }
              if (endOfOptions || !unqTok.startsWith("-")) {
                cmdSubcommand = unqTok;
                if (
                  (FORGE_API_BINARIES.has(cmdBase) && cmdSubcommand === "api") ||
                  (cmdBase === "git" && cmdSubcommand === "grep") ||
                  (cmdBase === "deno" && cmdSubcommand === "eval")
                ) {
                  continue;
                }
              }
            }

            const isSearchMode =
              SEARCH_PATTERN_BINARIES.has(cmdBase) || (cmdBase === "git" && cmdSubcommand === "grep");

            if (isSearchMode) {
              if (!endOfOptions && (unqTok === "-e" || unqTok === "--regexp")) {
                seenSearchPattern = true;
                pendingArgs.push("skip");
                continue;
              }
              if (!endOfOptions && (/^-e./.test(unqTok) || unqTok.startsWith("--regexp="))) {
                seenSearchPattern = true;
                continue;
              }
              if (!endOfOptions && (unqTok === "-f" || unqTok === "--file")) {
                seenSearchPattern = true;
                pendingArgs.push("path");
                continue;
              }
              if (!endOfOptions && SEARCH_NON_PATH_VALUE_FLAGS.has(unqTok)) {
                pendingArgs.push("skip");
                continue;
              }
              if (!endOfOptions && rawTok.startsWith("-")) {
                const eq = rawTok.indexOf("=");
                if (eq === -1) continue;
                const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                if (flagName === "-f" || flagName === "--file") seenSearchPattern = true;
                if (SEARCH_NON_PATH_VALUE_FLAGS.has(flagName)) continue;
                candidate = rawTok.slice(eq + 1);
              } else if (!seenSearchPattern) {
                // First positional operand of rg/grep/egrep/fgrep/git grep is the search pattern, not a path
                seenSearchPattern = true;
                continue;
              } else {
                candidate = rawTok;
              }
            } else if (PROGRAM_FIRST_BINARIES.has(cmdBase)) {
              if (!endOfOptions && unqTok.startsWith("-")) {
                if (PROGRAM_FILE_FLAGS.has(unqTok)) {
                  seenProgram = true;
                  pendingArgs.push("path");
                  continue;
                }
                if (unqTok.startsWith("-f") && unqTok.length > 2) {
                  seenProgram = true;
                  const attached = rawTok.startsWith("-f") ? rawTok.slice(2) : unqTok.slice(2);
                  candidate = attached.startsWith("=") ? attached.slice(1) : attached;
                } else if (
                  SED_BINARIES.has(cmdBase) &&
                  (unqTok === "-e" || unqTok === "--expression" || /^-[a-zA-Z]*e$/.test(unqTok))
                ) {
                  seenProgram = true;
                  pendingArgs.push("skip");
                  continue;
                } else if (
                  SED_BINARIES.has(cmdBase) &&
                  ((unqTok.startsWith("-e") && unqTok.length > 2) || unqTok.startsWith("--expression="))
                ) {
                  seenProgram = true;
                  continue;
                } else if (AWK_BINARIES.has(cmdBase) && AWK_NON_PATH_FLAGS.has(unqTok)) {
                  pendingArgs.push("skip");
                  continue;
                } else if (
                  AWK_BINARIES.has(cmdBase) &&
                  unqTok.length > 2 &&
                  AWK_NON_PATH_FLAGS.has(unqTok.slice(0, 2))
                ) {
                  continue;
                } else if (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_PAIR_NON_PATH_FLAGS.has(unqTok)) {
                  pendingArgs.push("skip", "skip");
                  continue;
                } else if (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_PAIR_FILE_FLAGS.has(unqTok)) {
                  pendingArgs.push("skip", "path");
                  continue;
                } else if (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_NON_PATH_FLAGS.has(unqTok)) {
                  pendingArgs.push("skip");
                  continue;
                } else {
                  const eq = rawTok.indexOf("=");
                  if (eq === -1) continue;
                  const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                  if (PROGRAM_FILE_FLAGS.has(flagName)) {
                    seenProgram = true;
                    candidate = rawTok.slice(eq + 1);
                  } else if (
                    (AWK_BINARIES.has(cmdBase) && AWK_NON_PATH_FLAGS.has(flagName)) ||
                    (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_NON_PATH_FLAGS.has(flagName))
                  ) {
                    continue;
                  } else {
                    candidate = rawTok.slice(eq + 1);
                  }
                }
              } else if (!seenProgram) {
                seenProgram = true;
                continue;
              } else {
                candidate = rawTok;
              }
            } else if ((FORGE_API_BINARIES.has(cmdBase) && cmdSubcommand === "api") || cmdBase === "curl") {
              const isForgeApi = FORGE_API_BINARIES.has(cmdBase);
              if (!endOfOptions && unqTok.startsWith("-")) {
                const matched = matchFlagSpec(isForgeApi ? FORGE_API_FLAG_SPEC : CURL_FLAG_SPEC, rawTok, unqTok);
                if (matched.action === "skip") continue;
                if (matched.action === "skip-next-non-path") {
                  pendingArgs.push("skip");
                  continue;
                }
                if (matched.action === "expect-host-path-next") {
                  pendingArgs.push("path");
                  continue;
                }
                if (matched.action === "expect-handled-next" && matched.handler) {
                  pendingArgs.push(matched.handler);
                  continue;
                }
                if (matched.action === "scan-candidate") {
                  candidate = matched.candidate ?? null;
                }
              } else if (isForgeApi) {
                // Endpoint positional(s) (e.g. `/repos/owner/repo/pulls/1`) are API paths, not host files.
                continue;
              } else {
                candidate = rawTok;
              }
            } else {
              // Inline-code interpreter flags (`python -c`, `node/perl/ruby/lua/bun -e/-E`, `php -r`, `deno eval`)
              const inlineFlags = INLINE_CODE_FLAGS[cmdBase];
              if (!endOfOptions && inlineFlags && unqTok.startsWith("-")) {
                if (
                  inlineFlags.has(unqTok) ||
                  ((cmdBase === "perl" || cmdBase === "ruby") && /^-[a-zA-Z]*[eE]$/.test(unqTok))
                ) {
                  pendingArgs.push("skip");
                  continue;
                }
                if (unqTok.length > 2 && unqTok[1] !== "-" && inlineFlags.has(unqTok.slice(0, 2))) {
                  continue;
                }
              }
              if (cmdBase === "deno" && cmdSubcommand === "eval" && !seenProgram && (endOfOptions || !unqTok.startsWith("-"))) {
                seenProgram = true;
                continue;
              }
              // Skip free-form prose & search-pattern flags (`--body "/verified cancel"`, `git log -S "/api"`).
              if (
                !endOfOptions &&
                (GENERAL_TEXT_VALUE_FLAGS.has(unqTok) || CMD_TEXT_VALUE_FLAGS[cmdBase]?.has(unqTok))
              ) {
                pendingArgs.push("skip");
                continue;
              }
              if (!endOfOptions && cmdBase === "git" && /^-[SGm].+/.test(unqTok)) {
                continue;
              }
              // Operand or `--flag=path`
              if (!endOfOptions && rawTok.startsWith("-")) {
                const eq = rawTok.indexOf("=");
                if (eq === -1) continue;
                const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                if (GENERAL_TEXT_VALUE_FLAGS.has(flagName) || CMD_TEXT_VALUE_FLAGS[cmdBase]?.has(flagName)) continue;
                candidate = rawTok.slice(eq + 1);
              } else {
                candidate = rawTok;
              }
            }
          }
        }
      }

      if (!candidate) continue;
      const unquoted = stripOuterQuotes(candidate);
      const varExpanded = expandKnownVars(unquoted, vars, dynamicVars);

      // Dynamic redirect targets (`> "$OUTSIDE"`) or path-shaped dynamic expansions (`$OUTSIDE/file`,
      // `/tmp/$NAME`) cannot be statically verified inside cwd — surface as unresolved (#1732).
      // Collapse `$(...)` bodies before checking path shape because command substitutions are
      // already recursively scanned above and their internal args (e.g. `$(git rev-parse origin/main)`)
      // should not make a non-path substitution value look like a host path.
      if (DYNAMIC_EXPANSION_RE.test(varExpanded)) {
        let staticShape = varExpanded;
        for (let prev = ""; prev !== staticShape; ) {
          prev = staticShape;
          staticShape = staticShape.replace(/\$\([^()]*\)/g, "$()");
        }
        if (isRedirect || looksLikePathToken(staticShape)) {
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

    if (skippedForeignExecArgs > 0) {
      defaultLog.debug("scan_bash_foreign_exec_args_skipped", {
        cmd: cmdBase,
        skippedArgs: skippedForeignExecArgs,
      });
    }

    // 3. Recursively inspect host-level nested `bash -c` / `sh -c` scripts
    for (const inner of extractNestedShellBodies(hostTokens)) {
      mergeNestedScan(inner, activeCwd);
    }
  }

  for (const sub of expandedSubs) {
    mergeNestedScan(sub, effCwd);
  }
  if (
    command.includes("$(") ||
    command.includes("`") ||
    command.includes("<(") ||
    command.includes(">(")
  ) {
    for (const sub of extractCommandSubstitutionsPreservingQuotes(command, true)) {
      mergeNestedScan(sub, effCwd);
    }
  }
  for (const h of heredocs) {
    if (openerInvokesShell(h.openerLine)) {
      defaultLog.debug("scan_bash_heredoc_shell_body", { opener: h.openerLine.slice(0, 80) });
      mergeNestedScan(h.body, effCwd);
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
