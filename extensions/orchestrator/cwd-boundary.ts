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
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { formatDecisionModelAttribution } from "../shared/decision-model.js";
import { createLogger, type Logger } from "../shared/logger.js";
import { resolvePackageRoot } from "../shared/package-root.js";
import {
  extractCommandSubstitutionsWithOffsets,
  findBalancedCommandSubstEnd,
  isShellVarSetOnce,
  mktempAssignment,
  preprocessAnsiCQuotes,
  projectSettingsTrust,
  resolveEffectiveCwd,
  resolveWriteSegmentCommand,
  type SelectPersistResult,
  stripHeredocBodiesPreservingOpeners,
  stripUnquotedShellComments,
  tokenize,
  unquotedSegments,
} from "./bash-policy.js";
import { parentPathsStayInside } from "./parent-paths.js";
import { escapeRegExp } from "./utils.js";
import {
  expandWildcards,
  hasLinkOut,
  isInPiPlace,
  type PiPlace,
  piReadablePlaces,
  piWritablePlaces,
  userSkillPlaces,
} from "./pi-own-paths.js";
import {
  getCachedSettingsLayers,
  type OutsideCwdAccessMode,
  resolveEffectiveOutsideCwdAccess,
} from "./project-settings.js";
import {
  authorizeInteractiveConfirmAllowlistMutation,
  mutateSettingsTransaction,
} from "./settings-authority.js";
import {
  expandHomePath,
  expandReadToolPathCandidates,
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
  /** Optional skill file identity pins captured from Pi's loaded skill registry at `session_start`. */
  loadedSkillPins?: readonly LoadedSkillFilePin[];
  /** Optional callback invoked when a `read` exemption is granted via a `LoadedSkillFilePin` (avoids re-lookup races). */
  onMatchedLoadedSkillPin?: (pin: LoadedSkillFilePin) => void;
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
  authOpts?: { ctx?: unknown; env?: NodeJS.ProcessEnv },
): { ok: true; scope: "project" | "global" } | { ok: false; error: string } {
  const trimmed = entry.trim();
  if (!trimmed) return { ok: false, error: "empty allowlist entry" };

  const trust = projectSettingsTrust(cwd);
  if (trust === "unknown") {
    log.warn("outside_cwd_allowlist_persist_refused_trust_unknown", { key, cwd });
    return { ok: false, error: "cannot verify project settings trust (git check failed)" };
  }
  const scope: "project" | "global" = trust === "untracked" ? "project" : "global";
  const auth = authorizeInteractiveConfirmAllowlistMutation(`cwd-boundary:${key}`, {
    allowedKey: key,
    confirmed: true,
    ctx: authOpts?.ctx,
    env: authOpts?.env,
  });
  if (!auth.ok) {
    log.warn("outside_cwd_allowlist_persist_forbidden", { key, scope, error: auth.error });
    return { ok: false, error: auth.error };
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const layers = getCachedSettingsLayers(cwd, { verifyFresh: true });
    const scopeObj = (scope === "project" ? layers.project : layers.global) as Record<string, unknown>;
    const hadKey = Object.prototype.hasOwnProperty.call(scopeObj, key);
    const current = stringListOf(scopeObj[key]);
    if (current.includes(trimmed)) {
      return { ok: true, scope };
    }
    const res = mutateSettingsTransaction(auth.proof, cwd, scope, [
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

/**
 * Stage-A allowlist classification for an escaping symlink inside `cwd`:
 * - `"read_write"`: explicitly allowlisted (`outside_symlinks_cwd_allowlist`, `outside_cwd_allowlist`, or session grant)
 * - `"read_only"`: points to a trusted read-only Pi internal/installed-skill root (never writable)
 * - `"not_allowlisted"`: resolves outside `cwd` and has no allowlist exemption
 */
export type EscapingSymlinkAllowlistMode = "not_allowlisted" | "read_only" | "read_write";

/**
 * Stage-A escaping-symlink map entry passed to Stage-B semantic classification.
 * Only symlinks resolving outside `cwd` (`inside_cwd: false`) are emitted.
 */
export interface EscapingSymlinkMapEntry {
  /** POSIX-normalized relative path inside `cwd` (e.g. `"docs/ext-link"`). */
  symlinkPath: string;
  /** Canonical target outside `cwd`, or lexical resolved target when dangling. */
  realpath: string;
  /** Always `false` — internal symlinks resolving inside `cwd` are omitted. */
  inside_cwd: false;
  /** True when the symlink target does not exist on disk (`realpathSync` failed). */
  dangling: boolean;
  /** Effective Stage-A allowlist policy for this symlink. */
  allowlist_mode: EscapingSymlinkAllowlistMode;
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

function classifyEscapingSymlinkAllowlistMode(
  lexicalAbsLinkPath: string,
  relPosix: string,
  resolvedTarget: string,
  dangling: boolean,
  cwd: string,
  boundaryRoot: string,
  allowlists: OutsideCwdAllowlists,
  sessionGrants: readonly CwdBoundarySessionGrant[],
  env: NodeJS.ProcessEnv,
  homeDir: string,
): EscapingSymlinkAllowlistMode {
  const escapingInfo: EscapingSymlinkInfo = {
    symlinkPath: lexicalAbsLinkPath,
    canonicalLinkTarget: resolvedTarget,
  };
  if (
    !dangling &&
    (isAllowedByOutsideAllowlists(resolvedTarget, escapingInfo, allowlists, cwd, boundaryRoot, homeDir) ||
      sessionGrants.some((g) => grantMatchesTarget(g, resolvedTarget, escapingInfo)))
  ) {
    return "read_write";
  }
  if (!dangling && isWritablePiPath(resolvedTarget, cwd, env, homeDir)) return "read_write";
  if (!dangling && isReadOnlyPiInternalPath(resolvedTarget, env, homeDir, relPosix, cwd)) {
    return "read_only";
  }
  return "not_allowlisted";
}

const ESCAPING_SYMLINK_MAP_CACHE_TTL_MS = 5_000;
const ESCAPING_SYMLINK_MAP_CACHE_MAX = 32;
const escapingSymlinkMapCache = new Map<string, { entries: EscapingSymlinkMapEntry[]; expiresAt: number }>();

/** Clear the short-TTL escaping-symlink map cache (primarily for tests). */
export function clearEscapingSymlinkMapCache(): void {
  escapingSymlinkMapCache.clear();
}

/**
 * Stage-A escaping-symlink map builder for `cwd` (issue #1856).
 *
 * Performs a streaming bounded walk of `cwd` via `opendirSync`/`readSync`
 * (never reading unbounded directory listings into memory, never following
 * symlinked directories), caches per workspace root for a short TTL, and
 * returns ONLY symlinks that resolve outside `cwd` (`inside_cwd: false`),
 * annotated with `realpath`, `dangling`, and `allowlist_mode`
 * (`"not_allowlisted" | "read_only" | "read_write"`).
 */
export function buildEscapingSymlinkMap(
  cwd: string,
  options?: {
    maxDepth?: number;
    maxEntries?: number;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    allowlists?: OutsideCwdAllowlists;
    sessionId?: string | null;
    boundaryRoot?: string;
    noCache?: boolean;
  },
): EscapingSymlinkMapEntry[] {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? homedir();
  const boundaryRoot = options?.boundaryRoot
    ? resolveCanonicalPath(options.boundaryRoot, cwd, homeDir)
    : resolveCwdBoundaryRoot(cwd, env, homeDir);
  const canonicalRoot = resolveCanonicalPath(boundaryRoot, boundaryRoot, homeDir);
  const allowlists = options?.allowlists ?? loadOutsideCwdAllowlists(cwd);
  const sessionGrants = listCwdBoundarySessionGrants(options?.sessionId);
  const maxDepth = options?.maxDepth ?? DEFAULT_SYMLINK_SCAN_MAX_DEPTH;
  const maxEntries = options?.maxEntries ?? DEFAULT_SYMLINK_SCAN_MAX_ENTRIES;

  const cacheKey = `${canonicalRoot}\0${homeDir}\0${maxDepth}\0${maxEntries}\0${allowlists.outsidePaths.join(",")}\0${allowlists.outsideSymlinks.join(",")}\0${sessionGrants.map((g) => `${g.scope}:${g.symlinkPath ?? ""}:${g.targetPath}`).join(",")}`;
  const now = Date.now();
  if (!options?.noCache) {
    const cached = escapingSymlinkMapCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.entries.map((e) => ({ ...e }));
    }
  }

  const found: EscapingSymlinkMapEntry[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: boundaryRoot, depth: 0 }];
  let scanned = 0;

  while (queue.length > 0 && scanned < maxEntries) {
    const current = queue.shift()!;
    let dirHandle;
    try {
      dirHandle = opendirSync(current.dir);
    } catch {
      continue;
    }
    try {
      while (scanned < maxEntries) {
        const entry = dirHandle.readSync();
        if (!entry) break;
        scanned++;
        const name = entry.name;
        const fullPath = join(current.dir, name);
        const rel = relative(boundaryRoot, fullPath);
        const relPosix = rel.split(sep).join("/");

        if (entry.isSymbolicLink()) {
          let resolvedTarget: string;
          let dangling = false;
          try {
            resolvedTarget = realpathSync(fullPath);
          } catch {
            // Dangling symlink: resolve its raw target lexically relative to its parent
            // so an escaping dangling symlink (e.g. pointing to /etc/nonexistent) is still surfaced.
            dangling = true;
            try {
              const rawLink = readlinkSync(fullPath);
              resolvedTarget = resolveCanonicalPath(resolve(dirname(fullPath), rawLink), cwd, homeDir);
            } catch {
              continue;
            }
          }
          if (!isPathInsideFolder(resolvedTarget, canonicalRoot)) {
            found.push({
              symlinkPath: relPosix,
              realpath: resolvedTarget,
              inside_cwd: false,
              dangling,
              allowlist_mode: classifyEscapingSymlinkAllowlistMode(
                fullPath,
                relPosix,
                resolvedTarget,
                dangling,
                cwd,
                canonicalRoot,
                allowlists,
                sessionGrants,
                env,
                homeDir,
              ),
            });
          }
          continue; // never recurse into symlink targets
        }

        if (entry.isDirectory()) {
          if (current.depth >= maxDepth) continue;
          if (SYMLINK_SCAN_SKIP_DIRS.has(name)) continue;
          if (relPosix === ".pi/tmp" || relPosix.startsWith(".pi/tmp/")) continue;
          if (existsSync(join(fullPath, ".git"))) continue;
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      }
    } finally {
      try {
        dirHandle.closeSync();
      } catch {
        /* ignore close errors */
      }
    }
  }

  found.sort((a, b) => a.symlinkPath.localeCompare(b.symlinkPath));
  if (!options?.noCache) {
    if (escapingSymlinkMapCache.size >= ESCAPING_SYMLINK_MAP_CACHE_MAX) {
      const oldest = escapingSymlinkMapCache.keys().next().value;
      if (oldest !== undefined) escapingSymlinkMapCache.delete(oldest);
    }
    escapingSymlinkMapCache.set(cacheKey, {
      entries: found.map((e) => ({ ...e })),
      expiresAt: now + ESCAPING_SYMLINK_MAP_CACHE_TTL_MS,
    });
  }
  return found;
}

/**
 * Stage-A exact zero-FP literal on-disk `realpathSync` guard for unscanned symlinks:
 * inspects explicit literal path tokens in a bash command so symlinks deeper than
 * `maxDepth`, beyond `maxEntries`, or inside skipped subdirs are still resolved and
 * added to the escaping-symlink map before Stage B executes.
 */
export function augmentEscapingSymlinkMapForCommand(
  command: string,
  cwd: string,
  existingMap: readonly EscapingSymlinkMapEntry[],
  options?: {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    allowlists?: OutsideCwdAllowlists;
    sessionId?: string | null;
    boundaryRoot?: string;
  },
): EscapingSymlinkMapEntry[] {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? homedir();
  const boundaryRoot = options?.boundaryRoot
    ? resolveCanonicalPath(options.boundaryRoot, cwd, homeDir)
    : resolveCwdBoundaryRoot(cwd, env, homeDir);
  const canonicalRoot = resolveCanonicalPath(boundaryRoot, boundaryRoot, homeDir);
  const allowlists = options?.allowlists ?? loadOutsideCwdAllowlists(cwd);
  const sessionGrants = listCwdBoundarySessionGrants(options?.sessionId);

  const byPath = new Map<string, EscapingSymlinkMapEntry>();
  for (const item of existingMap) {
    byPath.set(item.symlinkPath, item);
  }

  const cleaned = stripUnquotedShellComments(preprocessAnsiCQuotes(command));
  const rawTokens = tokenize(cleaned);
  for (const rawTok of rawTokens) {
    let tok = rawTok.trim();
    if (!tok || DYNAMIC_EXPANSION_RE.test(tok)) continue;
    // Strip common redirection/assignment prefixes (e.g., >foo/link, OUT=foo/link)
    const redirAttached = REDIR_ATTACHED_RE.exec(tok);
    if (redirAttached && redirAttached[1]) {
      tok = redirAttached[1].trim();
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      tok = tok.slice(tok.indexOf("=") + 1).trim();
    }
    if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
      tok = tok.slice(1, -1);
    }
    if (!tok || tok.startsWith("-")) continue;

    const escaping = findEscapingSymlinkInCwd(tok, cwd, canonicalRoot, homeDir);
    if (!escaping) continue;
    const relPosix = relative(canonicalRoot, escaping.symlinkPath).split(sep).join("/");
    if (!relPosix || relPosix.startsWith("..") || byPath.has(relPosix)) continue;
    let dangling = false;
    try {
      realpathSync(escaping.symlinkPath);
    } catch {
      dangling = true;
    }
    byPath.set(relPosix, {
      symlinkPath: relPosix,
      realpath: escaping.canonicalLinkTarget,
      inside_cwd: false,
      dangling,
      allowlist_mode: classifyEscapingSymlinkAllowlistMode(
        escaping.symlinkPath,
        relPosix,
        escaping.canonicalLinkTarget,
        dangling,
        cwd,
        canonicalRoot,
        allowlists,
        sessionGrants,
        env,
        homeDir,
      ),
    });
  }

  return [...byPath.values()].sort((a, b) => a.symlinkPath.localeCompare(b.symlinkPath));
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
    const auth = authorizeInteractiveConfirmAllowlistMutation("cwd-boundary:outside_symlinks_sync", {
      allowedKey: "outside_symlinks_cwd_allowlist",
      confirmed: true,
    });
    if (!auth.ok) {
      log.warn("outside_symlinks_sync_forbidden", { cwd, count: added.length, error: auth.error });
      return { added: [], total: currentProject.length, skippedReason: "forbidden" };
    }
    const res = mutateSettingsTransaction(auth.proof, cwd, "project", [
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

const PI_CONFIG_ROOT = resolvePackageRoot(import.meta.url);
const PI_BASH_SPILL_LOG_RE = /^\/tmp\/pi-bash-[^/]+\.log$/;
const SAFE_DEV_PATH_RE = /^\/dev\/(null|stdin|stdout|stderr|zero|urandom|random|fd\/\d+)$/;

export interface LoadedSkillPinInput {
  filePath: string;
  /** Exact skill name Pi loaded (without `skill:` prefix). */
  name?: string;
  /** Exact description string Pi parsed from frontmatter during discovery. */
  description?: string;
}

export type FrontmatterParserFn = (content: string) => { frontmatter: Record<string, unknown> };

export interface LoadedSkillFilePin {
  /** Lexical skill path as loaded by Pi (`sourceInfo.path`). */
  filePath: string;
  /** Canonical parent directory pinned when Pi discovered the skill. */
  parentCanonical?: string;
  /** Canonical file target pinned when Pi discovered the skill. */
  canonicalTarget: string;
  /** POSIX device + inode + size + content hash + exact UTF-8 text pinned when Pi discovered the skill. */
  dev?: number;
  ino?: number;
  size?: number;
  contentSha256?: string;
  contentText?: string;
}

const MAX_PINNED_SKILL_FILE_BYTES = 1024 * 1024;
const PINNED_OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);

function readPinnedFileSnapshot(
  filePath: string,
): { dev: number; ino: number; size: number; content: Buffer; contentSha256: string } | null {
  let fd: number | null = null;
  try {
    // Open non-blocking with O_NOFOLLOW so a FIFO/named pipe without a writer never stalls
    // the event loop before fstatSync rejects non-regular files (#1753).
    fd = openSync(filePath, PINNED_OPEN_FLAGS);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_PINNED_SKILL_FILE_BYTES) return null;
    const content = readFileSync(fd);
    if (content.length !== st.size) return null;
    const contentSha256 = createHash("sha256").update(content).digest("hex");
    return { dev: st.dev, ino: st.ino, size: st.size, content, contentSha256 };
  } catch {
    return null;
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
 * Verify that `pin.canonicalTarget` still refers to the exact file identity (`dev`, `ino`,
 * `size`, `contentSha256`) captured when Pi loaded the skill (#1753).
 */
export function verifyLoadedSkillPinTarget(pin: LoadedSkillFilePin): boolean {
  const snap = readPinnedFileSnapshot(pin.canonicalTarget);
  if (!snap) return false;
  if (pin.dev !== undefined && snap.dev !== pin.dev) return false;
  if (pin.ino !== undefined && snap.ino !== pin.ino) return false;
  if (pin.size !== undefined && snap.size !== pin.size) return false;
  if (pin.contentSha256 !== undefined && snap.contentSha256 !== pin.contentSha256) return false;
  return true;
}

const PINNED_READ_MAX_LINES = 2000;
const PINNED_READ_MAX_BYTES = 50 * 1024;

/**
 * Render a `read` tool result strictly from the in-memory UTF-8 text pinned at skill
 * discovery (`pin.contentText`), discarding all bytes and details produced by Pi's disk
 * read so swap-and-restore TOCTOU can never leak unpinned text, digits, or metadata (#1753).
 */
export function renderPinnedSkillReadResult(
  pin: LoadedSkillFilePin,
  input?: Record<string, unknown>,
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError: boolean } {
  if (typeof pin.contentText !== "string") {
    return {
      content: [
        {
          type: "text",
          text: `⛔ Outside working directory read blocked: pinned skill text unavailable (${pin.filePath}).`,
        },
      ],
      details: { blocked: true, reason: "pinned_skill_missing_text" },
      isError: true,
    };
  }

  const allLines = pin.contentText.split("\n");
  const totalFileLines = allLines.length;
  const rawOffset = typeof input?.offset === "number" && Number.isFinite(input.offset) ? input.offset : undefined;
  const rawLimit = typeof input?.limit === "number" && Number.isFinite(input.limit) ? input.limit : undefined;
  const startLine = rawOffset ? Math.max(0, Math.floor(rawOffset) - 1) : 0;
  if (startLine >= totalFileLines) {
    return {
      content: [{ type: "text", text: `Offset ${rawOffset} is beyond end of file (${totalFileLines} lines total)` }],
      details: { pinnedSkill: true },
      isError: true,
    };
  }

  const endLine =
    rawLimit === undefined ? totalFileLines : Math.min(startLine + Math.max(0, Math.floor(rawLimit)), totalFileLines);
  const selected = allLines.slice(startLine, endLine);

  const outputLines: string[] = [];
  let bytes = 0;
  let truncatedBy: "lines" | "bytes" | null = null;
  for (let i = 0; i < selected.length; i++) {
    if (i >= PINNED_READ_MAX_LINES) {
      truncatedBy = "lines";
      break;
    }
    const line = selected[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (i > 0 ? 1 : 0);
    if (bytes + lineBytes > PINNED_READ_MAX_BYTES) {
      truncatedBy = "bytes";
      break;
    }
    outputLines.push(line);
    bytes += lineBytes;
  }

  const startLineDisplay = startLine + 1;
  let text = outputLines.join("\n");
  if (truncatedBy === "bytes" && outputLines.length === 0) {
    const firstLineBytes = Buffer.byteLength(selected[0]!, "utf8");
    text = `[Line ${startLineDisplay} is ${firstLineBytes}B, exceeds 50.0KB limit.]`;
  } else if (truncatedBy !== null) {
    const endLineDisplay = startLineDisplay + outputLines.length - 1;
    const nextOffset = endLineDisplay + 1;
    text +=
      truncatedBy === "lines"
        ? `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`
        : `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (50.0KB limit). Use offset=${nextOffset} to continue.]`;
  } else if (endLine < totalFileLines) {
    const remaining = totalFileLines - endLine;
    const nextOffset = endLine + 1;
    text += `\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
  }

  return {
    content: [{ type: "text", text }],
    details: { pinnedSkill: true },
    isError: false,
  };
}

/**
 * Snapshot canonical target, POSIX file identity (`dev`/`ino`/`size`), and SHA-256 content
 * digest for skill files loaded by Pi at `session_start`. When `parseFrontmatterFn` and
 * `description`/`name` metadata are provided, parses the exact bytes read from the open fd
 * and refuses to pin any file whose manifest no longer matches what Pi loaded (#1753).
 */
export function pinLoadedSkillFiles(
  entries: ReadonlyArray<string | LoadedSkillPinInput>,
  cwd: string,
  homeDir = homedir(),
  parseFrontmatterFn?: FrontmatterParserFn,
): LoadedSkillFilePin[] {
  const pins: LoadedSkillFilePin[] = [];
  for (const rawEntry of entries) {
    const entry: LoadedSkillPinInput = typeof rawEntry === "string" ? { filePath: rawEntry } : rawEntry;
    if (!entry || typeof entry.filePath !== "string" || entry.filePath.trim() === "") continue;
    const lexical = resolve(cwd, expandHomePath(entry.filePath, homeDir));
    try {
      const canon = resolveCanonicalPath(lexical, cwd, homeDir);
      const snap = readPinnedFileSnapshot(canon);
      if (!snap) continue;
      if (parseFrontmatterFn && entry.description !== undefined) {
        let frontmatter: Record<string, unknown>;
        try {
          ({ frontmatter } = parseFrontmatterFn(snap.content.toString("utf8")));
        } catch {
          defaultLog.warn("loaded_skill_pin_frontmatter_parse_failed", { filePath: lexical, canonicalTarget: canon });
          continue;
        }
        if (typeof frontmatter.description !== "string" || frontmatter.description !== entry.description) {
          defaultLog.warn("loaded_skill_pin_description_mismatch", { filePath: lexical, canonicalTarget: canon });
          continue;
        }
        if (entry.name !== undefined) {
          const parsedName =
            typeof frontmatter.name === "string" && frontmatter.name.trim() !== ""
              ? frontmatter.name
              : basename(dirname(lexical));
          if (parsedName !== entry.name) {
            defaultLog.warn("loaded_skill_pin_name_mismatch", {
              filePath: lexical,
              expected: entry.name,
              actual: parsedName,
            });
            continue;
          }
        }
      }
      const parentCanonical = resolveCanonicalPath(dirname(lexical), cwd, homeDir);
      pins.push({
        filePath: lexical,
        parentCanonical,
        canonicalTarget: canon,
        dev: snap.dev,
        ino: snap.ino,
        size: snap.size,
        contentSha256: snap.contentSha256,
        contentText: snap.content.toString("utf8"),
      });
    } catch {
      continue;
    }
  }
  return pins;
}

/**
 * Find and verify a matching `LoadedSkillFilePin` for a symlinked terminal file under a
 * skill root without ever re-resolving the registered symlink at authorization time (#1753).
 */
export function matchLoadedSkillFilePin(
  lexicalAbs: string,
  canonicalTarget: string,
  baseCwd: string,
  homeDir: string,
  loadedSkillPins?: readonly LoadedSkillFilePin[],
): LoadedSkillFilePin | null {
  if (!loadedSkillPins || loadedSkillPins.length === 0) return null;
  const reqBase = basename(lexicalAbs);
  const reqParentCanon = resolveCanonicalPath(dirname(lexicalAbs), baseCwd, homeDir);
  for (const pin of loadedSkillPins) {
    if (!pin || typeof pin.filePath !== "string" || typeof pin.canonicalTarget !== "string") continue;
    const loadedLexical = resolve(baseCwd, expandHomePath(pin.filePath, homeDir));
    if (basename(loadedLexical) !== reqBase) continue;
    const pinParent = pin.parentCanonical ?? resolveCanonicalPath(dirname(loadedLexical), baseCwd, homeDir);
    if (pinParent !== reqParentCanon) continue;
    if (pin.canonicalTarget !== canonicalTarget) continue;
    if (!verifyLoadedSkillPinTarget(pin)) continue;
    return pin;
  }
  return null;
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
 * True when agents may read and change `rawPath` although it is outside the working directory: the user's
 * global skills (also a skill folder that is a link), agents and prompts, and the project's Pi memory.
 * A path with wildcards counts only when everything it matches does. For a `command` that goes through the
 * links in a folder, no link in the folder may lead out either.
 */
export function isWritablePiPath(
  rawPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  command = "",
): boolean {
  const places = piWritablePlaces({ env, homeDir, cwd });
  const readOnly = piReadablePlaces({ env, homeDir });
  const skillRoots = userSkillPlaces({ env, homeDir });
  const isWritable = (path: string): boolean => {
    const lexical = resolve(cwd, expandHomePath(path, homeDir));
    const canon = resolveCanonicalPath(lexical, cwd, homeDir);
    // A global skill that links into an installed package belongs to the package.
    if (isInPiPlace(canon, canon, readOnly, homeDir)) return false;
    return (
      isInPiPlace(canon, lexical, places, homeDir) || isInSkillRoots(skillRoots, canon, lexical, cwd, homeDir)
    );
  };
  if (!FOLLOWS_LINKS_RE.test(command)) return everyMatch(rawPath, cwd, homeDir, isWritable);
  return everyMatch(rawPath, cwd, homeDir, (path) =>
    isWritable(path) && !hasLinkOut(resolve(cwd, expandHomePath(path, homeDir)), isWritable));
}

/** Commands that read what the links inside a folder point to, such as `grep -R` and `cp -rL`. */
const FOLLOWS_LINKS_RE = new RegExp(
  [
    String.raw`\b[ef]?grep\b.*\s-(?:\w*R|-deref)`,
    String.raw`\bfind\b.*\s-(?:L|follow)\b`,
    String.raw`\b(?:rg|fd|ls|du|cp|rsync|tree|chmod|chown|stat)\b.*\s-(?:\w*[LHkl]|-(?:follow|deref|copy-))`,
    String.raw`\btar\b.*\s-?(?:\w*h|-deref)`,
    String.raw`\bdiff\b.*\s-(?:\w*r|-recursive)`,
    String.raw`\b(?:zip|scp|rgrep)\b`,
  ].join("|"),
  "s",
);

/** Applies `check` to a path, or to all files its `*` and `?` match. Other shell patterns never pass. */
function everyMatch(rawPath: string, cwd: string, homeDir: string, check: (path: string) => boolean): boolean {
  if (!/[*?[\]{}]/.test(rawPath)) return check(rawPath);
  if (/[[\]{}]|\*\*/.test(rawPath)) return false;
  return expandWildcards(resolve(cwd, expandHomePath(rawPath, homeDir)))?.every(check) ?? false;
}

function getInstalledSkillRoots(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): PiPlace[] {
  const agentDir = (env.PI_CODING_AGENT_DIR || "").trim() || join(homeDir, ".pi", "agent");
  const lexicalAgentDir = resolve(homeDir, expandHomePath(agentDir, homeDir));
  const canonAgentDir = resolveCanonicalPath(agentDir, homeDir, homeDir);
  const canonPiConfigRoot = resolveCanonicalPath(PI_CONFIG_ROOT, PI_CONFIG_ROOT, homeDir);

  return [
    ...userSkillPlaces({ env, homeDir }),
    {
      lexicalRoot: join(lexicalAgentDir, "npm", "node_modules", "pi-orchestrator-config", "skills"),
      root: join(canonAgentDir, "npm", "node_modules", "pi-orchestrator-config", "skills"),
    },
    { lexicalRoot: join(PI_CONFIG_ROOT, "skills"), root: join(canonPiConfigRoot, "skills") },
  ];
}

/**
 * True ONLY when `canonicalTarget` resides strictly inside a trusted installed skill root
 * (`~/.pi/agent/skills/`, `~/.agents/skills/`, or installed `pi-config` `skills/`) or a
 * validated symlinked skill directory within one of those roots (preserving traversal,
 * non-skill symlink, and nested re-escape guards).
 * Never matches arbitrary `~/.pi/` files (e.g. `auth.json`, `pi-config-settings.json`),
 * Pi docs/examples, or spill logs.
 */
export function isInstalledSkillPath(
  canonicalTarget: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  rawCleanPath?: string,
  cwd?: string,
  loadedSkillPins?: readonly LoadedSkillFilePin[],
  onMatchedLoadedSkillPin?: (pin: LoadedSkillFilePin) => void,
): boolean {
  const baseCwd = cwd ?? homeDir;
  const lexicalAbs = rawCleanPath ? resolve(baseCwd, expandHomePath(rawCleanPath, homeDir)) : null;
  return isInSkillRoots(
    getInstalledSkillRoots(env, homeDir),
    canonicalTarget,
    lexicalAbs,
    baseCwd,
    homeDir,
    loadedSkillPins,
    onMatchedLoadedSkillPin,
  );
}

function isInSkillRoots(
  skillRoots: readonly PiPlace[],
  canonicalTarget: string,
  lexicalAbs: string | null,
  baseCwd: string,
  homeDir: string,
  loadedSkillPins?: readonly LoadedSkillFilePin[],
  onMatchedLoadedSkillPin?: (pin: LoadedSkillFilePin) => void,
): boolean {
  if (isInPiPlace(canonicalTarget, lexicalAbs, skillRoots, homeDir)) return true;

  // Allow read/execute access to symlinked individual skill directories inside dedicated skill roots
  // (e.g. a linked `~/.agents/skills/<name>/SKILL.md`),
  // while blocking `..` traversal, arbitrary file/non-skill symlinks, and nested re-escapes (#1753, #1780).
  if (lexicalAbs !== null) {
    const candidateSkillRoots = new Set<string>();
    for (const entry of skillRoots) {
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
            const matchedFilePin =
              !allowedDir && isTerminal && canonicalTarget === canonLink
                ? matchLoadedSkillFilePin(lexicalAbs, canonicalTarget, baseCwd, homeDir, loadedSkillPins)
                : null;
            if (allowedDir || matchedFilePin) {
              if (matchedFilePin) onMatchedLoadedSkillPin?.(matchedFilePin);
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

  return false;
}

const BUNDLED_PI_CONFIG_ASSET_SUBDIRS = [
  "scripts",
  "templates",
  "agents",
  "rules",
  "prompts",
  "docs",
] as const;

interface BundledAssetRootSpec {
  /** Trusted canonical ancestor (resolved past a linked `~/.pi` or `PI_CONFIG_ROOT`). */
  trustedBase: string;
  /** Exact non-symlink relative segments from `trustedBase` to the asset subdirectory. */
  relSegments: readonly string[];
  /** Expected canonical asset subdirectory (`join(trustedBase, ...relSegments)`). */
  root: string;
}

function getBundledPiConfigAssetRoots(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): BundledAssetRootSpec[] {
  const agentDir = (env.PI_CODING_AGENT_DIR || "").trim() || join(homeDir, ".pi", "agent");
  const canonAgentDir = resolveCanonicalPath(agentDir, homeDir, homeDir);
  const canonPiConfigRoot = resolveCanonicalPath(PI_CONFIG_ROOT, PI_CONFIG_ROOT, homeDir);

  const packageBases: Array<{ trustedBase: string; pkgSegments: readonly string[] }> = [
    { trustedBase: canonAgentDir, pkgSegments: ["npm", "node_modules", "pi-orchestrator-config"] },
    { trustedBase: canonAgentDir, pkgSegments: ["git", "github.com", "myk-org", "pi-config"] },
    { trustedBase: canonPiConfigRoot, pkgSegments: [] },
  ];

  const roots: BundledAssetRootSpec[] = [];
  for (const { trustedBase, pkgSegments } of packageBases) {
    for (const sub of BUNDLED_PI_CONFIG_ASSET_SUBDIRS) {
      const relSegments = [...pkgSegments, sub];
      roots.push({
        trustedBase,
        relSegments,
        root: join(trustedBase, ...relSegments),
      });
    }
  }
  return roots;
}

/**
 * True if any existing component along `relSegments` beneath `baseDir` is a symlink
 * (or fails `lstatSync` with a non-ENOENT error). Prevents symlinked package or asset
 * directories from redirecting bundled-asset trust to arbitrary host locations.
 */
function hasSymlinkInRelativeSegments(baseDir: string, relSegments: readonly string[]): boolean {
  let cur = baseDir;
  for (const seg of relSegments) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      return true;
    }
  }
  return false;
}

/**
 * True ONLY when `canonicalTarget` resides strictly inside a non-symlinked trusted
 * read/exec-only `pi-orchestrator-config` package subdirectory (`scripts/`, `templates/`,
 * `agents/`, `rules/`, `prompts/`, `docs/`).
 *
 * Allows a linked `~/.pi` because `agentDir` is
 * canonicalized once before appending package/asset components, while rejecting symlinks
 * at the package boundary, asset-directory boundary, or file level. Never matches `~/.pi/`
 * config or secret files (`auth.json`, `pi-config-settings.json`, `.env`, `discord.env`, `models.json`).
 */
export function isBundledPiConfigAssetPath(
  canonicalTarget: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  _rawCleanPath?: string,
  _cwd?: string,
): boolean {
  for (const entry of getBundledPiConfigAssetRoots(env, homeDir)) {
    if (!isPathInsideFolder(canonicalTarget, entry.root)) continue;
    if (hasSymlinkInRelativeSegments(entry.trustedBase, entry.relSegments)) continue;
    return true;
  }
  return false;
}

/**
 * Read-only Pi internal paths exempt ONLY for the `read` tool so installed skills,
 * bundled `pi-orchestrator-config` assets, Pi harness docs, and truncated tool-output
 * spill logs remain usable under `deny`/`ask`.
 * Never exempt for `write`, `edit`, mutating `bash`, `subagent`, or `coms_peer_spawn`.
 */
export function isReadOnlyPiInternalPath(
  canonicalTarget: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  rawCleanPath?: string,
  cwd?: string,
  loadedSkillPins?: readonly LoadedSkillFilePin[],
  onMatchedLoadedSkillPin?: (pin: LoadedSkillFilePin) => void,
): boolean {
  if (PI_BASH_SPILL_LOG_RE.test(canonicalTarget)) return true;

  if (
    isInstalledSkillPath(
      canonicalTarget,
      env,
      homeDir,
      rawCleanPath,
      cwd,
      loadedSkillPins,
      onMatchedLoadedSkillPin,
    ) ||
    isBundledPiConfigAssetPath(canonicalTarget, env, homeDir, rawCleanPath, cwd)
  ) {
    return true;
  }

  const agentDir = (env.PI_CODING_AGENT_DIR || "").trim() || join(homeDir, ".pi", "agent");
  const lexicalAgentDir = resolve(homeDir, expandHomePath(agentDir, homeDir));
  const canonAgentDir = resolveCanonicalPath(agentDir, homeDir, homeDir);
  const canonPiConfigRoot = resolveCanonicalPath(PI_CONFIG_ROOT, PI_CONFIG_ROOT, homeDir);
  const baseCwd = cwd ?? homeDir;
  const lexicalAbs = rawCleanPath ? resolve(baseCwd, expandHomePath(rawCleanPath, homeDir)) : null;

  const piPackage = ["node_modules", "@earendil-works", "pi-coding-agent"];
  const places = [
    ...piReadablePlaces({ env, homeDir, cwd }),
    ...["docs", "examples"].map((name) => ({
      lexicalRoot: join(PI_CONFIG_ROOT, ...piPackage, name),
      root: join(canonPiConfigRoot, ...piPackage, name),
    })),
  ];
  if (isInPiPlace(canonicalTarget, lexicalAbs, places, homeDir)) return true;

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
const DYNAMIC_EXPANSION_RE = /\$\{|\$\(|`|\$[A-Za-z_@*#?!$0-9-]/;
const REDIR_OP_ONLY_RE = /^[0-9]*(?:<>|>>|>\|?|<|<&|>&|&>>?)$/;
const REDIR_ATTACHED_RE = /^[0-9]*(?:<>|>>|>\|?|<|&>>?)(.+)$/;
const HEREDOC_OR_HERESTRING_OP_ONLY_RE = /^[0-9]*(?:<<-?|<<<)$/;
const HEREDOC_OR_HERESTRING_ATTACHED_RE = /^[0-9]*(?:<<-?|<<<).+$/;
const NESTED_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
/** Bash opens a network socket for these, but only as a redirect target; elsewhere they are paths. */
const BASH_SOCKET_RE = /^\/dev\/(?:tcp|udp)\/(?!\.{1,2}\/)[^/]+\/(?!\.{1,2}$)[^/]+$/;

export interface BashBoundaryTarget {
  path: string;
  isDirectoryHint: boolean;
  /**
   * True ONLY when static inspection proves this target is accessed strictly in a
   * read-only or script-execution role (never redirection, never mutating command,
   * never write flag, never inline code execution). Defaults fail-closed to `false`.
   */
  readExecOnly: boolean;
  /**
   * True ONLY when `readExecOnly` comes from a verified safe reader, executed script
   * positional, or `uv run --with-requirements` — NEVER from the generic external-script
   * operand fallback. Restricts bundled `pi-orchestrator-config` asset exemptions so
   * unknown script flags (`--lockfile`, `--repo-path`, `--cwd`, etc.) stay fail-closed.
   */
  allowBundledAsset: boolean;
}

interface BashBoundaryScanResult {
  targets: BashBoundaryTarget[];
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

const SINGLE_PASS_VAR_RE =
  /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-|:=)([^{}]*))?\}|\$\{|\$([A-Za-z_][A-Za-z0-9_]*)|\$[@*#?!0-9(-]|`/g;

/**
 * Single-pass variable substitution matching Bash semantics: a substituted variable value is
 * NEVER re-scanned for `$` parameter syntax (only an unexpanded `fallback` branch recurses),
 * and `hasDynamic` reports whether any unresolved/dynamic `$` expansion (including `$$`, `$!`,
 * `$?`, `$#`, `$*`, `$@`, `$-`, `$0`-`$9`, `$(`, `` ` ``, or complex `${...}`) remained.
 */
function expandKnownVarsDetailed(
  str: string,
  vars: Map<string, string>,
  dynamicVars?: ReadonlySet<string>,
  depth = 0,
): { text: string; hasDynamic: boolean } {
  if (depth > 4) return { text: str, hasDynamic: DYNAMIC_EXPANSION_RE.test(str) };
  let out = "";
  let hasDynamic = false;
  let lastIndex = 0;
  for (const m of str.matchAll(SINGLE_PASS_VAR_RE)) {
    const matchIdx = m.index ?? 0;
    const gap = str.slice(lastIndex, matchIdx);
    if (gap) {
      if (DYNAMIC_EXPANSION_RE.test(gap)) hasDynamic = true;
      out += gap;
    }
    const full = m[0]!;
    const bracedName = m[1];
    const op = m[2];
    const fallback = m[3];
    const bareName = m[4];
    const name = bracedName ?? bareName;
    if (!name) {
      // Matched `$$`, complex `${`, `$!`, `$?`, `$#`, `$*`, `$@`, `$-`, `$0`-`$9`, `$(`, or `` ` ``.
      hasDynamic = true;
      out += full;
    } else if (dynamicVars?.has(name)) {
      hasDynamic = true;
      out += full;
    } else if (op) {
      const val = vars.get(name);
      if (op === "-") {
        if (val !== undefined) {
          out += val;
        } else {
          const fb = expandKnownVarsDetailed(fallback ?? "", vars, dynamicVars, depth + 1);
          out += fb.text;
          if (fb.hasDynamic) hasDynamic = true;
        }
      } else if (val !== undefined && val !== "") {
        out += val;
      } else if (op === ":-") {
        const fb = expandKnownVarsDetailed(fallback ?? "", vars, dynamicVars, depth + 1);
        out += fb.text;
        if (fb.hasDynamic) hasDynamic = true;
      } else {
        hasDynamic = true;
        out += full;
      }
    } else {
      const val = vars.get(name);
      if (val !== undefined) {
        out += val;
      } else {
        hasDynamic = true;
        out += full;
      }
    }
    lastIndex = matchIdx + full.length;
  }
  const tail = str.slice(lastIndex);
  if (tail) {
    if (DYNAMIC_EXPANSION_RE.test(tail)) hasDynamic = true;
    out += tail;
  }
  return { text: out, hasDynamic };
}

function expandKnownVars(
  str: string,
  vars: Map<string, string>,
  dynamicVars?: ReadonlySet<string>,
  depth = 0,
): string {
  return expandKnownVarsDetailed(str, vars, dynamicVars, depth).text;
}

function looksLikePathToken(token: string): boolean {
  if (!token) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) return false; // URL
  if (token.startsWith("/") || token.startsWith("~") || token === ".." || token.startsWith("../") || token.startsWith("./")) {
    return true;
  }
  return token.includes("/") && !/^[A-Za-z0-9_.-]+=[A-Za-z0-9_.-]+$/.test(token);
}

function extractNestedShellBodies(tokens: string[]): Array<{ shell: string; body: string }> {
  const bodies: Array<{ shell: string; body: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const base = tokens[i]!.split("/").pop() ?? "";
    if (!NESTED_SHELLS.has(base)) continue;
    for (let j = i + 1; j < tokens.length; j++) {
      const tok = tokens[j]!;
      if (tok === "--") break;
      if (/^-[a-zA-Z]*c$/.test(tok) && j + 1 < tokens.length) {
        const body = stripOuterQuotes(tokens[j + 1]!);
        if (body) bodies.push({ shell: base, body });
        break;
      }
      const attached = /^-[a-zA-Z]*c(.+)$/.exec(tok);
      if (attached) {
        const body = stripOuterQuotes(attached[1]!);
        if (body) bodies.push({ shell: base, body });
        break;
      }
    }
  }
  return bodies;
}

/**
 * Return the shell executable name (e.g. `"bash"`) if the pipeline containing
 * the heredoc opener at `openerCol` invokes a shell without `-c`, else `null`.
 */
function openerInvokesShell(openerLine: string, openerCol?: number): string | null {
  const segs = unquotedSegments(openerLine).filter((s) => s.text.trim().length > 0);
  const groups: Array<{ segs: typeof segs; start: number; end: number }> = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const segEnd = seg.start + seg.text.length;
    const prev = i > 0 ? segs[i - 1]! : null;
    const prevEnd = prev ? prev.start + prev.text.length : -1;
    const sepBetween = prev ? openerLine.slice(prevEnd, seg.start).trim() : "";
    if (prev && (sepBetween === "|" || sepBetween === "|&")) {
      const cur = groups[groups.length - 1]!;
      cur.segs.push(seg);
      cur.end = segEnd;
    } else {
      groups.push({ segs: [seg], start: seg.start, end: segEnd });
    }
  }

  for (const group of groups) {
    if (openerCol !== undefined) {
      if (openerCol < group.start || openerCol > group.end) continue;
    } else if (!group.segs.some((seg) => seg.text.includes("<<"))) {
      continue;
    }
    for (const seg of group.segs) {
      const cleaned = seg.text.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=)?\$\(\s*|^\(\s*/, "");
      if (!cleaned) continue;
      const resolved = resolveWriteSegmentCommand(tokenize(cleaned));
      if (!resolved || !NESTED_SHELLS.has(resolved.word)) continue;
      let hasCommandFlag = false;
      for (let j = resolved.idx + 1; j < resolved.tokens.length; j++) {
        const raw = resolved.tokens[j]!;
        if (HEREDOC_OR_HERESTRING_OP_ONLY_RE.test(raw) || REDIR_OP_ONLY_RE.test(raw)) {
          j++; // skip redirection operand (e.g. `bash <<'SH' > -c`)
          continue;
        }
        if (HEREDOC_OR_HERESTRING_ATTACHED_RE.test(raw) || REDIR_ATTACHED_RE.test(raw)) {
          continue;
        }
        const tok = stripOuterQuotes(raw);
        if (tok === "--") break;
        if (tok === "-o" || tok === "+o") {
          j++; // skip shell option name operand
          continue;
        }
        if (!tok.startsWith("-") && !tok.startsWith("+")) break;
        if (/^-[a-zA-Z]*c/.test(tok)) {
          hasCommandFlag = true;
          break;
        }
      }
      if (!hasCommandFlag) return resolved.word;
    }
  }
  return null;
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
};
const GIT_GLOBAL_PATH_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);
const GIT_MESSAGE_SUBCOMMANDS = new Set(["commit", "tag", "merge", "stash", "notes"]);
const GIT_PICKAXE_SUBCOMMANDS = new Set(["log", "diff", "show", "whatchanged", "rev-list", "shortlog"]);
const GIT_PICKAXE_FLAGS = new Set(["-S", "-G", "--grep"]);
const GIT_REF_ONLY_SUBCOMMANDS = new Set([
  "merge-base", "rev-parse", "symbolic-ref", "show-ref", "name-rev", "describe",
]);
const GIT_REV_PARSE_PATH_FLAGS = new Set(["--resolve-git-dir", "--git-path"]);

// ── Layer 1: Unified Foreign-Namespace Exec Grammar ────────────────────────

type FlagValueOutcome =
  | { kind: "skip" }
  | { kind: "path"; value: string }
  | { kind: "nested-cmd"; value: string };

type FlagValueHandler = (rawVal: string) => FlagValueOutcome;
type PendingArgAction = "skip" | "path" | "read-exec-path" | FlagValueHandler;

interface FlagSpec {
  pathFlags?: ReadonlySet<string>;
  nonPathFlags?: ReadonlySet<string>;
  /** Known boolean flags (no separate value). Unknown flags without `=` fail closed in foreign-exec stages. */
  boolFlags?: ReadonlySet<string>;
  /** Single-char boolean short flags allowed in combined clusters (e.g. `-it`, `-rm`). */
  boolShortChars?: ReadonlySet<string>;
  /** Single-char short path flags that accept an attached path (`-f/path`, `-i/path`). */
  attachedPathShortFlags?: ReadonlySet<string>;
  /** Single-char short non-path flags that accept an attached value (`-H...`, `-f...`). */
  attachedNonPathShortFlags?: ReadonlySet<string>;
  /** Custom flag value parsers (`--mount`, `-v`/`--volume`, ssh `-o`, mosh `--ssh`, curl `-d`/`-F`, forge `-F`). */
  flagHandlers?: Readonly<Record<string, FlagValueHandler>>;
  /** Combined short flag regex whose next token is a non-path value (`-itw /app`). */
  combinedNonPathRe?: RegExp;
  /** Attached short non-path flag regex (`-eFOO=val`). */
  attachedNonPathRe?: RegExp;
  /** Combined short flag regex whose next token uses a custom value handler (`-itv /etc:/mnt`). */
  combinedHandled?: { re: RegExp; handler: FlagValueHandler };
  /** When true, an unrecognized flag without `=` returns `"unknown-flag"` instead of assuming boolean. */
  failClosedOnUnknownFlag?: boolean;
}

interface ForeignExecSpec extends FlagSpec {
  /** Subcommand transitions. When omitted, the stage expects target options/positionals. */
  subcommands?: Readonly<Record<string, ForeignExecSpec>>;
  /** Whether the 1st positional transitions into `"foreign-args"`. */
  positionalEntersForeign?: boolean;
  /** Whether `--` immediately transitions into `"foreign-args"`. */
  doubleDashEntersForeign?: boolean;
  /** Whether CLI options may still appear after the 1st positional target before `--` (e.g. `kubectl exec POD --kubeconfig ... -- cmd`). */
  flagsAfterTarget?: boolean;
  /** Path flags that still apply in pflag-style CLIs if foreign args were entered without `--`. */
  postTargetPathFlags?: ReadonlySet<string>;
  /** Boolean flags that turn the 1st positional target into a host filesystem path (e.g. Podman `--rootfs`). */
  positionalIsHostPathFlags?: ReadonlySet<string>;
}

type ForeignExecStage = ForeignExecSpec | "foreign-args" | "other";

interface ForeignExecStepResult {
  nextStage: ForeignExecStage;
  action:
    | "skip"
    | "skip-foreign-arg"
    | "skip-target-keep-stage"
    | "mark-target-host-path"
    | "scan-target-enter-foreign"
    | "skip-next-non-path"
    | "expect-host-path-next"
    | "expect-handled-next"
    | "scan-candidate"
    | "scan-nested-cmd"
    | "end-of-options"
    | "unknown-flag"
    | "fallthrough";
  candidate?: string;
  nestedCmd?: string;
  handler?: FlagValueHandler;
  enteredViaDoubleDash?: boolean;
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

function handleMoshSshValue(rawVal: string): FlagValueOutcome {
  const cmd = stripOuterQuotes(rawVal).trim();
  return cmd ? { kind: "nested-cmd", value: cmd } : { kind: "skip" };
}

function outcomeToForeignStep(stage: ForeignExecStage, outcome: FlagValueOutcome): ForeignExecStepResult {
  if (outcome.kind === "path") return { nextStage: stage, action: "scan-candidate", candidate: outcome.value };
  if (outcome.kind === "nested-cmd") return { nextStage: stage, action: "scan-nested-cmd", nestedCmd: outcome.value };
  return { nextStage: stage, action: "skip" };
}

const CONTAINER_GLOBAL_PATH_FLAGS = new Set([
  "--config", "--tlscacert", "--tlscert", "--tlskey", "--identity", "--root", "--runroot",
  "--tmpdir", "--network-config-dir", "--hooks-dir", "--volumepath", "--imagestore", "--conmon",
  "--authfile", "--cert-dir",
]);
const CONTAINER_GLOBAL_NON_PATH_FLAGS = new Set([
  "-c", "--context", "--connection", "-H", "--host", "--url", "-l", "--log-level",
  "--storage-driver", "--storage-opt", "--events-backend", "--cgroup-manager",
  "--runtime", "--runtime-flag", "--module", "--secret", "--address", "--namespace",
]);
const CONTAINER_GLOBAL_BOOL_FLAGS = new Set([
  "-D", "--debug", "--tls", "--tlsverify", "-r", "--remote", "--noout", "--syslog",
  "--transient-store", "--version", "-v",
]);
const COMPOSE_GLOBAL_PATH_FLAGS = new Set(["-f", "--file", "--project-directory", "--env-file"]);
const COMPOSE_GLOBAL_NON_PATH_FLAGS = new Set([
  "-p", "--project-name", "--profile", "--ansi", "--progress", "--parallel",
]);
const COMPOSE_GLOBAL_BOOL_FLAGS = new Set([
  "--compatibility", "--dry-run", "--verbose", "--no-ansi", "--all-resources",
]);
const CONTAINER_EXEC_SPEC: ForeignExecSpec = {
  pathFlags: new Set(["--env-file"]),
  nonPathFlags: new Set([
    "-e", "--env", "-u", "--user", "-w", "--workdir", "--detach-keys", "--index", "--preserve-fds",
  ]),
  boolFlags: new Set([
    "-i", "--interactive", "-t", "--tty", "-d", "--detach", "--privileged", "-T", "--no-TTY",
    "--env-host", "--preserve-status",
  ]),
  boolShortChars: new Set(["i", "t", "d", "T"]),
  combinedNonPathRe: /^-[a-zA-Z]*[euw]$/,
  attachedNonPathRe: /^-[a-zA-Z]*e.+/,
  positionalEntersForeign: true,
  failClosedOnUnknownFlag: true,
};
const CONTAINER_RUN_SPEC: ForeignExecSpec = {
  pathFlags: new Set([
    "--env-file", "--cidfile", "--label-file", "--device", "--authfile", "--init-path",
    "--seccomp-policy", "--conmon-pidfile", "--pidfile", "--signature-policy",
    "--decryption-key", "--cert-dir", "--cgroup-conf", "--chrootdirs",
    "--hooks-dir", "--passwd-entry", "--device-cgroup-rule",
  ]),
  positionalIsHostPathFlags: new Set(["--rootfs"]),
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
    "--group-add", "--mac-address", "--runtime", "--security-opt", "--sysctl", "--tz",
  ]),
  boolFlags: new Set([
    "--rm", "-i", "--interactive", "-t", "--tty", "-d", "--detach", "--privileged",
    "--read-only", "--init", "--oom-kill-disable", "-P", "--publish-all", "--sig-proxy",
    "--no-healthcheck", "--replace", "--env-host", "--service-ports", "-T", "--no-TTY",
    "--no-deps", "--quiet-pull", "--build", "--remove-orphans",
  ]),
  boolShortChars: new Set(["i", "t", "d", "P", "T"]),
  combinedNonPathRe: /^-[a-zA-Z]*[euwp]$/,
  attachedNonPathRe: /^-[a-zA-Z]*e.+/,
  combinedHandled: { re: /^-[a-zA-Z]*v$/, handler: handleDockerVolumeValue },
  positionalEntersForeign: true,
  failClosedOnUnknownFlag: true,
};
const COMPOSE_GLOBAL_SPEC: ForeignExecSpec = {
  pathFlags: COMPOSE_GLOBAL_PATH_FLAGS,
  attachedPathShortFlags: new Set(["-f"]),
  nonPathFlags: COMPOSE_GLOBAL_NON_PATH_FLAGS,
  boolFlags: COMPOSE_GLOBAL_BOOL_FLAGS,
  subcommands: { exec: CONTAINER_EXEC_SPEC, run: CONTAINER_RUN_SPEC },
  failClosedOnUnknownFlag: true,
};
const CONTAINER_GLOBAL_SPEC: ForeignExecSpec = {
  pathFlags: CONTAINER_GLOBAL_PATH_FLAGS,
  nonPathFlags: CONTAINER_GLOBAL_NON_PATH_FLAGS,
  boolFlags: CONTAINER_GLOBAL_BOOL_FLAGS,
  boolShortChars: new Set(["D", "r", "v"]),
  subcommands: {
    exec: CONTAINER_EXEC_SPEC,
    run: CONTAINER_RUN_SPEC,
    create: CONTAINER_RUN_SPEC,
    compose: COMPOSE_GLOBAL_SPEC,
  },
  failClosedOnUnknownFlag: true,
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
const KUBECTL_BOOL_FLAGS = new Set([
  "-i", "--stdin", "-t", "--tty", "-q", "--quiet", "--rm", "--attach", "--command",
  "--insecure-skip-tls-verify", "--disable-compression", "--warnings-as-errors",
  "--copy-to", "--share-processes", "--same-node",
]);
const KUBECTL_TARGET_SPEC: ForeignExecSpec = {
  pathFlags: KUBECTL_PATH_FLAGS,
  attachedPathShortFlags: new Set(["-f"]),
  nonPathFlags: KUBECTL_NON_PATH_FLAGS,
  boolFlags: KUBECTL_BOOL_FLAGS,
  boolShortChars: new Set(["i", "t", "q"]),
  positionalEntersForeign: true,
  doubleDashEntersForeign: true,
  flagsAfterTarget: true,
  postTargetPathFlags: KUBECTL_PATH_FLAGS,
  failClosedOnUnknownFlag: true,
};
const KUBECTL_GLOBAL_SPEC: ForeignExecSpec = {
  pathFlags: KUBECTL_PATH_FLAGS,
  attachedPathShortFlags: new Set(["-f"]),
  nonPathFlags: KUBECTL_NON_PATH_FLAGS,
  boolFlags: KUBECTL_BOOL_FLAGS,
  boolShortChars: new Set(["i", "t", "q"]),
  subcommands: {
    exec: KUBECTL_TARGET_SPEC,
    run: KUBECTL_TARGET_SPEC,
    debug: KUBECTL_TARGET_SPEC,
  },
  failClosedOnUnknownFlag: true,
};

const SSH_PATH_FLAGS = new Set(["-i", "-F", "-S", "-E", "-b"]);
const SSH_BOOL_CHARS = new Set([
  "4", "6", "A", "a", "C", "f", "G", "g", "K", "k", "M", "N", "n", "q", "s", "T", "t", "V", "v", "X", "x", "Y", "y",
]);
const SSH_SPEC: ForeignExecSpec = {
  pathFlags: SSH_PATH_FLAGS,
  attachedPathShortFlags: SSH_PATH_FLAGS,
  flagHandlers: { "-o": handleSshOptionValue },
  nonPathFlags: new Set([
    "-p", "-l", "-J", "-L", "-R", "-D", "-W", "-c", "-m", "-B", "-Q", "-w",
  ]),
  boolShortChars: SSH_BOOL_CHARS,
  positionalEntersForeign: true,
  failClosedOnUnknownFlag: true,
};
const MOSH_SPEC: ForeignExecSpec = {
  pathFlags: SSH_PATH_FLAGS,
  attachedPathShortFlags: SSH_PATH_FLAGS,
  flagHandlers: {
    "-o": handleSshOptionValue,
    "--ssh": handleMoshSshValue,
  },
  nonPathFlags: new Set([
    "-p", "--port", "--predict", "--client", "--server", "--bind-server", "--family",
    "-a", "-n",
  ]),
  boolFlags: new Set([
    "-4", "-6", "--local", "--experimental-remote-ip", "--no-init", "--no-ssh-pty",
  ]),
  boolShortChars: SSH_BOOL_CHARS,
  positionalEntersForeign: true,
  doubleDashEntersForeign: true,
  failClosedOnUnknownFlag: true,
};

const LXC_GLOBAL_SPEC: ForeignExecSpec = {
  boolFlags: new Set(["-v", "--verbose", "--debug", "-q", "--quiet", "--force-local"]),
  subcommands: {
    exec: {
      nonPathFlags: new Set(["--env", "--cwd", "--user", "--group", "--mode"]),
      boolFlags: new Set(["-n", "--disable-stdin", "-t", "-T", "--force-interactive", "--force-noninteractive"]),
      boolShortChars: new Set(["n", "t", "T"]),
      positionalEntersForeign: true,
      doubleDashEntersForeign: true,
      flagsAfterTarget: true,
      failClosedOnUnknownFlag: true,
    },
  },
  failClosedOnUnknownFlag: true,
};
const MULTIPASS_GLOBAL_SPEC: ForeignExecSpec = {
  boolFlags: new Set(["-v", "--verbose"]),
  subcommands: {
    exec: {
      nonPathFlags: new Set(["-d", "--working-directory"]),
      positionalEntersForeign: true,
      doubleDashEntersForeign: true,
      flagsAfterTarget: true,
      failClosedOnUnknownFlag: true,
    },
  },
  failClosedOnUnknownFlag: true,
};
const LIMACTL_GLOBAL_SPEC: ForeignExecSpec = {
  boolFlags: new Set(["--debug", "--tty"]),
  subcommands: {
    shell: {
      nonPathFlags: new Set(["--workdir", "--shell"]),
      boolFlags: new Set(["--start", "--sync"]),
      positionalEntersForeign: true,
      failClosedOnUnknownFlag: true,
    },
  },
  failClosedOnUnknownFlag: true,
};
const VAGRANT_GLOBAL_SPEC: ForeignExecSpec = {
  boolFlags: new Set(["--debug", "--color", "--no-color", "--machine-readable"]),
  subcommands: {
    ssh: {
      nonPathFlags: new Set(["-c", "--command"]),
      boolFlags: new Set(["-p", "--plain", "-t", "--tty", "--no-tty", "--debug"]),
      attachedNonPathRe: /^-c.+/,
      positionalEntersForeign: false,
      failClosedOnUnknownFlag: true,
    },
  },
  failClosedOnUnknownFlag: true,
};

const REX_GLOBAL_VALUE_FLAGS = ["-S", "--server", "-C", "--client", "--timeout", "--color"];
const REX_GLOBAL_BOOL_FLAGS = ["--autostart", "-v", "--verbose"];
/** `rex -S SERVER run [flags] -- COMMAND`: the command and its `--cwd` belong to the server. */
const REX_REMOTE_SPEC: ForeignExecSpec = {
  nonPathFlags: new Set(REX_GLOBAL_VALUE_FLAGS),
  boolFlags: new Set(REX_GLOBAL_BOOL_FLAGS),
  subcommands: {
    run: {
      nonPathFlags: new Set([
        ...REX_GLOBAL_VALUE_FLAGS, "--split", "--ratio", "-b", "--block", "-s", "--session", "-w", "--window",
        "-H", "--host", "-c", "--cwd", "--shell", "--env", "--label",
      ]),
      boolFlags: new Set([...REX_GLOBAL_BOOL_FLAGS, "--keep-open", "--interactive", "--focus", "--json", "--wait"]),
      doubleDashEntersForeign: true,
      failClosedOnUnknownFlag: true,
    },
  },
  failClosedOnUnknownFlag: true,
};

/** Whether rex is told to use another machine's server. Its default server is the local one. */
function rexNamesRemoteServer(args: readonly string[]): boolean {
  for (const [i, arg] of args.entries()) {
    if (arg === "--" || /^[;&|]/.test(arg)) return false;
    const inline = /^--server=(.*)$/s.exec(arg);
    if (!inline && arg !== "-S" && arg !== "--server") continue;
    const server = stripOuterQuotes(inline ? inline[1]! : (args[i + 1] ?? ""));
    // LABEL, HOST[:PORT] or SCHEME://[USER@]HOST[:PORT]. Anything else can be this machine: a socket path, a variable.
    const host = /^(?:[a-z]+:\/\/)?(?:[\w.-]+@)?([A-Za-z0-9][\w.-]*)(?::\d+)?\/?$/.exec(server)?.[1]?.toLowerCase();
    if (host === undefined || /^(?:local|localhost|.*\.localhost|127\..*|0\.0\.0\.0)$/.test(host)) return false;
    // This machine answers to its short and its full name.
    if (host.split(".", 1)[0] === hostname().toLowerCase().split(".", 1)[0]) return false;
    return !Object.values(networkInterfaces()).some((addresses) => addresses?.some((a) => a.address === host));
  }
  return false;
}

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
  mosh: MOSH_SPEC,
  lxc: LXC_GLOBAL_SPEC,
  incus: LXC_GLOBAL_SPEC,
  multipass: MULTIPASS_GLOBAL_SPEC,
  limactl: LIMACTL_GLOBAL_SPEC,
  vagrant: VAGRANT_GLOBAL_SPEC,
};

function isKnownBoolShortCluster(unqTok: string, boolShortChars?: ReadonlySet<string>): boolean {
  if (!boolShortChars || unqTok.length < 2 || unqTok[0] !== "-" || unqTok[1] === "-") return false;
  for (let i = 1; i < unqTok.length; i++) {
    if (!boolShortChars.has(unqTok[i]!)) return false;
  }
  return true;
}

function matchFlagSpec(spec: FlagSpec, rawTok: string, unqTok: string): Omit<ForeignExecStepResult, "nextStage"> {
  const exactHandler = spec.flagHandlers?.[unqTok];
  if (exactHandler) return { action: "expect-handled-next", handler: exactHandler };
  if (spec.pathFlags?.has(unqTok)) return { action: "expect-host-path-next" };
  if (spec.nonPathFlags?.has(unqTok)) return { action: "skip-next-non-path" };
  if (spec.boolFlags?.has(unqTok) || isKnownBoolShortCluster(unqTok, spec.boolShortChars)) {
    return { action: "skip" };
  }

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
  if (spec.failClosedOnUnknownFlag) return { action: "unknown-flag" };
  return { action: "skip" };
}

function stepForeignExecStage(
  stage: ForeignExecStage,
  rawTok: string,
  unqTok: string,
  endOfOptions: boolean,
  seenForeignTarget: boolean,
  foreignTargetIsHostPath: boolean,
): ForeignExecStepResult {
  if (stage === "foreign-args") return { nextStage: "foreign-args", action: "skip-foreign-arg" };
  if (stage === "other") return { nextStage: "other", action: "fallthrough" };

  if (!endOfOptions && unqTok === "--") {
    if (stage.doubleDashEntersForeign) {
      return { nextStage: "foreign-args", action: "skip-foreign-arg", enteredViaDoubleDash: true };
    }
    return { nextStage: stage, action: "end-of-options" };
  }

  if (!endOfOptions && unqTok.startsWith("-")) {
    if (stage.positionalIsHostPathFlags?.has(unqTok)) {
      return { nextStage: stage, action: "mark-target-host-path" };
    }
    const eq = rawTok.indexOf("=");
    if (eq !== -1) {
      const flagName = stripOuterQuotes(rawTok.slice(0, eq));
      if (stage.positionalIsHostPathFlags?.has(flagName)) {
        const val = stripOuterQuotes(rawTok.slice(eq + 1)).trim().toLowerCase();
        return val === "false" || val === "0"
          ? { nextStage: stage, action: "skip" }
          : { nextStage: stage, action: "mark-target-host-path" };
      }
    }
    const matched = matchFlagSpec(stage, rawTok, unqTok);
    if (matched.action === "unknown-flag") {
      // Fail closed on unrecognized options (e.g. an unlisted host-file option like `--authfile`):
      // fall out of foreign-exec mode so its argument and subsequent tokens are scanned as host paths.
      return { nextStage: "other", action: "skip" };
    }
    return { ...matched, nextStage: stage };
  }

  if (stage.subcommands) {
    const sub = stage.subcommands[unqTok];
    return sub ? { nextStage: sub, action: "skip" } : { nextStage: "other", action: "fallthrough" };
  }
  if (stage.positionalEntersForeign) {
    if (stage.flagsAfterTarget && !seenForeignTarget) {
      // Target name (e.g. kubectl pod name) — keep parsing host-side options until `--` or 2nd positional.
      return { nextStage: stage, action: "skip-target-keep-stage" };
    }
    if (foreignTargetIsHostPath) {
      // Podman `NewSpecGenerator` strips ONLY `:O`, `:idmap`, or `:idmap=...` after the last colon;
      // any other `:suffix` (e.g. `:ro`, `:nooverlay`) is part of the actual host directory name.
      const lastColon = unqTok.lastIndexOf(":");
      const suffix = lastColon === -1 ? "" : unqTok.slice(lastColon + 1);
      const hasPodmanRootfsSuffix = lastColon > 0 && /^(?:O|idmap(?:=[^:]*)?)$/.test(suffix);
      const hostPath = hasPodmanRootfsSuffix ? unqTok.slice(0, lastColon) : unqTok;
      return {
        nextStage: "foreign-args",
        action: "scan-target-enter-foreign",
        candidate: hostPath,
        enteredViaDoubleDash: false,
      };
    }
    return { nextStage: "foreign-args", action: "skip-foreign-arg", enteredViaDoubleDash: false };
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
const SED_BOOL_FLAGS = new Set([
  "-n", "--quiet", "--silent", "-r", "-E", "--regexp-extended", "--posix",
  "-s", "--separate", "-u", "--unbuffered", "-z", "--null-data", "-i", "--in-place",
]);
const SED_BOOL_SHORT_CHARS = new Set(["n", "r", "E", "s", "u", "z", "i"]);
const AWK_NON_PATH_FLAGS = new Set(["-F", "-v"]);
const AWK_EXTRA_PATH_FLAGS = new Set(["-i", "--include", "-l", "--load"]);
const AWK_BOOL_FLAGS = new Set([
  "-b", "-c", "-C", "-g", "-M", "-n", "-N", "-O", "-P", "-r", "-S", "-t", "-V",
  "--posix", "--traditional", "--sandbox", "--lint", "--bignum", "--csv",
]);
const JQ_YQ_NON_PATH_FLAGS = new Set(["--indent", "-o", "--output-format", "-p", "--input-format"]);
const JQ_YQ_PATH_FLAGS = new Set(["-L", "--library-path"]);
const JQ_YQ_PAIR_NON_PATH_FLAGS = new Set(["--arg", "--argjson"]);
const JQ_YQ_PAIR_FILE_FLAGS = new Set(["--rawfile", "--slurpfile"]);
const JQ_YQ_BOOL_FLAGS = new Set([
  "-c", "--compact-output", "-r", "--raw-output", "-R", "--raw-input", "-s", "--slurp",
  "-S", "--sort-keys", "-n", "--null-input", "-e", "--exit-status", "-a", "--ascii-output",
  "-M", "--monochrome-output", "-C", "--color-output", "-j", "--join-output", "-0", "--raw-output0",
  "--tab", "--unbuffered", "--stream", "--seq",
]);
const JQ_YQ_BOOL_SHORT_CHARS = new Set(["c", "r", "R", "s", "S", "n", "e", "a", "M", "C", "j", "0"]);

const INLINE_CODE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  python: new Set(["-c"]),
  python3: new Set(["-c"]),
  node: new Set(["-e", "-E"]),
  perl: new Set(["-e", "-E"]),
  ruby: new Set(["-e", "-E"]),
  lua: new Set(["-e"]),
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

function handleCurlDataUrlencodeValue(rawVal: string): FlagValueOutcome {
  const unq = stripOuterQuotes(rawVal);
  // Per curl(1): `@filename` or `name@filename` reads from a host file; `=content` or `name=content` is literal data.
  if (unq.startsWith("=")) return { kind: "skip" };
  const eqIdx = unq.indexOf("=");
  const atIdx = unq.indexOf("@");
  if (atIdx !== -1 && (eqIdx === -1 || atIdx < eqIdx)) {
    const pathVal = stripOuterQuotes(unq.slice(atIdx + 1));
    return pathVal ? { kind: "path", value: pathVal } : { kind: "skip" };
  }
  return { kind: "skip" };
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
    "--data-raw", "--oauth2-bearer", "--form-string",
  ]),
  attachedNonPathShortFlags: new Set(["-H", "-X", "-A", "-u", "-e", "-x", "-m"]),
  attachedPathShortFlags: new Set(["-o", "-K", "-T", "-D", "-c", "-b", "-E"]),
  flagHandlers: {
    "-d": handleCurlDataValue,
    "--data": handleCurlDataValue,
    "--data-binary": handleCurlDataValue,
    "--data-ascii": handleCurlDataValue,
    "--data-urlencode": handleCurlDataUrlencodeValue,
    "-F": handleCurlFormValue,
    "--form": handleCurlFormValue,
  },
};

// ── Layer 3: Fail-Closed Read/Execute Skill Classification (#1780) ─────────

/** Strictly read-only inspection commands whose non-redirect file operands are non-mutating. */
const SAFE_READ_BINARIES = new Set([
  "cat", "head", "tail", "rg", "grep", "egrep", "fgrep", "jq", "ls", "stat",
  "wc", "file", "nl", "bat", "readlink", "realpath", "md5sum", "sha256sum",
  "shasum", "diff", "cmp", "test", "[", "find",
]);

/** `find` action/traversal/file-list flags that mutate, follow symlinks, or read extra paths (force fail-closed). */
const FIND_MUTATING_FLAGS = new Set([
  "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fls", "-fprint", "-fprint0", "-fprintf",
  "-follow", "-files0-from", "--files0-from",
]);

/** Env vars that can hijack command lookup or runtime execution when prefixed on a command. */
const EXEC_HIJACK_ENV_VARS = new Set([
  "PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
  "PYTHONPATH", "PYTHONSTARTUP", "NODE_OPTIONS", "BASH_ENV", "ENV", "ZDOTDIR",
  "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "UV_PYTHON",
]);

const HAS_DOTDOT_SEGMENT_RE = /(?:^|\/)\.\.(?:$|\/)/;

const TRUSTED_SYSTEM_BIN_DIRS = [
  "/usr/bin",
  "/bin",
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/usr/sbin",
  "/sbin",
];

/**
 * Walk path components in OS kernel order so `symlink/..` resolves `symlink`
 * before ascending `..` (unlike Node's lexical `path.resolve()`).
 * Splits on `/` only, so literal backslashes in filenames are never split as separators.
 */
function resolvePathThroughSymlinks(rawPath: string, baseCwd: string, homeDir: string): string {
  // Expand leading `~` without `path.join()` because `path.join()` lexically collapses `..`
  // before we can resolve symlinked ancestors in OS kernel order (#1780).
  const normalized = normalizeToolPath(rawPath);
  const hasHomePrefix = normalized.startsWith("~/");
  const strippedHome = homeDir.replace(/\/+$/, "");
  const expanded =
    normalized === "~"
      ? homeDir
      : hasHomePrefix
        ? `${strippedHome}${sep}${normalized.slice(2)}`
        : normalized;
  const rawParts = expanded.split(/\/+/);
  let cur = expanded.startsWith("/") ? sep : resolve(baseCwd);
  for (const part of rawParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      try {
        cur = realpathSync(cur);
      } catch {
        // Also handle dangling symlinks before `..` so `dangling_link/..` resolves
        // relative to the symlink's target parent rather than lexically inside cwd.
        try {
          if (lstatSync(cur).isSymbolicLink()) {
            cur = resolveCanonicalPath(cur, baseCwd, homeDir);
          }
        } catch {
          // Ancestor does not exist on disk; fall back to lexical parent.
        }
      }
      cur = dirname(cur);
      continue;
    }
    cur = join(cur, part);
  }
  return cur;
}

interface TokenPart {
  /** `"literal"` spans (single-quoted or backslash-escaped) are never expanded; `"expand"` spans are. */
  kind: "literal" | "expand";
  text: string;
  /** True when this span was outside quotes (so expanded values undergo Bash pathname expansion). */
  unquoted: boolean;
}

interface ScannedBashToken {
  /** Decoded token text verbatim (no in-band sentinel bytes; safe for cmdBase, flags, hostTokens, and control-char filenames). */
  text: string;
  /** Structured literal vs expandable spans preserving exact POSIX quoting without in-band sentinels (#1780). */
  parts: TokenPart[];
  /** True when the input word contained an unquoted glob/brace metacharacter (`*`, `?`, `[`, `{`). */
  hasUnquotedGlob: boolean;
}

function sliceTokenParts(parts: readonly TokenPart[], startOffset: number): TokenPart[] {
  if (startOffset <= 0) return [...parts];
  const out: TokenPart[] = [];
  let pos = 0;
  for (const p of parts) {
    const end = pos + p.text.length;
    if (end > startOffset) {
      const sliceStart = Math.max(0, startOffset - pos);
      out.push({ kind: p.kind, text: p.text.slice(sliceStart), unquoted: p.unquoted });
    }
    pos = end;
  }
  return out;
}

function expandTokenParts(
  parts: readonly TokenPart[],
  vars: Map<string, string>,
  dynamicVars?: ReadonlySet<string>,
): { text: string; hasDynamic: boolean; expandedUnquotedGlob: boolean } {
  let text = "";
  let hasDynamic = false;
  let expandedUnquotedGlob = false;
  for (const p of parts) {
    if (p.kind === "literal") {
      text += p.text;
      continue;
    }
    const res = expandKnownVarsDetailed(p.text, vars, dynamicVars);
    if (res.hasDynamic) hasDynamic = true;
    if (p.unquoted && res.text !== p.text && /[*?[]/.test(res.text)) {
      expandedUnquotedGlob = true;
    }
    text += res.text;
  }
  return { text, hasDynamic, expandedUnquotedGlob };
}

/**
 * POSIX-aware shell word tokenizer for `scanBashOutsideCwdTargets`:
 * - Decodes POSIX double-quoted escapes (`\\`, `\"`, `\$`, `` \` ``, `\<newline>`) into
 *   typed `"literal"` vs `"expand"` spans with ZERO in-band sentinels so control characters
 *   like U+0001 in filenames are preserved verbatim (#1780).
 * - Leaves single-quoted spans strictly `"literal"`.
 * - Captures `hasUnquotedGlob` before quote delimiters are stripped.
 * - Ends a word at an unquoted redirect like Bash does (`x>/etc/f` is `x` and `>/etc/f`), except
 *   where `isArithmetic` says `<`/`>` is a comparison.
 */
function tokenizeBashForCwdScan(text: string, isArithmetic?: (offset: number) => boolean): ScannedBashToken[] {
  const tokens: ScannedBashToken[] = [];
  let current = "";
  let parts: TokenPart[] = [];
  let quote: "'" | '"' | null = null;
  let has = false;
  let hasUnquotedGlob = false;

  const appendPart = (kind: "literal" | "expand", ch: string, unquoted: boolean) => {
    current += ch;
    const prev = parts[parts.length - 1];
    if (prev && prev.kind === kind && prev.unquoted === unquoted) {
      prev.text += ch;
    } else {
      parts.push({ kind, text: ch, unquoted });
    }
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else appendPart("literal", ch, false);
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < text.length) {
        const next = text[i + 1]!;
        if (next === "\n") {
          i++;
          continue;
        }
        if (next === "\\" || next === '"' || next === "$" || next === "`") {
          appendPart("literal", next, false);
          i++;
          continue;
        }
      }
      if (ch === "$" && text[i + 1] === "(") {
        const end = findBalancedCommandSubstEnd(text, i);
        if (end !== -1) {
          appendPart("expand", text.slice(i, end + 1), false);
          i = end;
          continue;
        }
      }
      appendPart("expand", ch, false);
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1]!;
      if (next === "\n") {
        i++;
        continue;
      }
      appendPart("literal", next, true);
      has = true;
      i++;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const end = findBalancedCommandSubstEnd(text, i);
      if (end !== -1) {
        appendPart("expand", text.slice(i, end + 1), true);
        has = true;
        i = end;
        continue;
      }
    }
    if (/\s/.test(ch)) {
      if (has) {
        tokens.push({ text: current, parts, hasUnquotedGlob });
      }
      current = "";
      parts = [];
      has = false;
      hasUnquotedGlob = false;
      continue;
    }
    if (
      (ch === "<" || ch === ">") &&
      has &&
      text[i + 1] !== "(" &&
      !/^(?:\d*|&)[<>]*[&|]?$/.test(current) &&
      current.lastIndexOf("${") <= current.lastIndexOf("}") &&
      !isArithmetic?.(i)
    ) {
      tokens.push({ text: current, parts, hasUnquotedGlob });
      current = "";
      parts = [];
      hasUnquotedGlob = false;
    }
    if (ch === "*" || ch === "?" || ch === "[" || (ch === "{" && text[i - 1] !== "$")) {
      hasUnquotedGlob = true;
    }
    appendPart("expand", ch, true);
    has = true;
  }
  if (has) {
    tokens.push({ text: current, parts, hasUnquotedGlob });
  }
  return tokens;
}

/**
 * True ONLY when `unqArgv0` is a bare command name (resolved from system PATH) or an
 * absolute binary inside a standard system/toolchain bin dir outside `boundaryRoot`.
 * Rejects workspace/relative executables like `./cat`, `./env`, `./python3`, or `/tmp/cat`.
 */
function isTrustedCommandInvocation(
  unqArgv0: string,
  boundaryRoot: string,
  homeDir: string,
  activeCwd: string,
): boolean {
  if (!unqArgv0) return false;
  if (!unqArgv0.includes("/")) return true;
  const expanded = expandHomePath(unqArgv0, homeDir);
  if (!expanded.startsWith("/")) return false;
  const effective = HAS_DOTDOT_SEGMENT_RE.test(expanded)
    ? resolvePathThroughSymlinks(expanded, activeCwd, homeDir)
    : expanded;
  const canon = resolveCanonicalPath(effective, activeCwd, homeDir);
  if (isPathInsideFolder(canon, boundaryRoot)) return false;
  const trustedDirs = [
    ...TRUSTED_SYSTEM_BIN_DIRS,
    resolveCanonicalPath(join(homeDir, ".local", "bin"), homeDir, homeDir),
    resolveCanonicalPath(join(homeDir, ".cargo", "bin"), homeDir, homeDir),
  ];
  return trustedDirs.some((dir) => isPathInsideFolder(canon, dir));
}

/** Output/write/directory-changing flags whose target path MUST remain fail-closed (`readExecOnly: false`). */
const WRITE_TARGET_FLAGS = new Set([
  "-o", "--output", "--out", "--out-file", "--output-file", "--write", "--dest",
  "--destination", "--target", "--target-dir", "--output-dir", "--log-file",
  "--save", "--cache-dir", "--directory", "--project",
]);

interface ScriptRunnerSpec {
  requiredSubcommand?: string;
  optionalSubcommand?: string;
  boolFlags?: ReadonlySet<string>;
  boolShortChars?: ReadonlySet<string>;
  /** Flags taking a value before the script positional: non-path values skip, path-like values fail closed. */
  valueFlags?: ReadonlySet<string>;
  attachedValueShortFlags?: ReadonlySet<string>;
  /** Flags that disallow read/exec skill exemption for the entire command (inline code, in-place edit, stdin/module). */
  disallowedFlags?: ReadonlySet<string>;
  disallowedShortChars?: ReadonlySet<string>;
  /** Optional long-flag prefix treated as safe boolean/value options (e.g. `deno run --allow-*`). */
  allowPrefix?: string;
}

const PYTHON_RUNNER_SPEC: ScriptRunnerSpec = {
  boolFlags: new Set([
    "-b", "-B", "-d", "-E", "-h", "-I", "-O", "-P", "-q", "-s", "-S", "-u", "-v", "-V", "-x",
    "--version", "--help",
  ]),
  boolShortChars: new Set(["b", "B", "d", "E", "I", "O", "P", "q", "s", "S", "u", "v", "x"]),
  valueFlags: new Set(["-W", "-X", "--check-hash-based-pycs"]),
  disallowedFlags: new Set(["-c", "-m", "-i"]),
  disallowedShortChars: new Set(["c", "m", "i"]),
};

const NODE_RUNNER_SPEC: ScriptRunnerSpec = {
  boolFlags: new Set([
    "--no-warnings", "--experimental-strip-types", "--experimental-transform-types",
    "--enable-source-maps", "--no-deprecation", "--trace-warnings", "--preserve-symlinks",
    "--preserve-symlinks-main", "--no-cache", "--esm", "--transpile-only", "-T",
  ]),
  valueFlags: new Set([
    "-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions",
    "--env-file", "--env-file-if-exists", "--max-old-space-size", "--tsconfig",
    "--inspect", "--inspect-brk", "--title", "--redirect-warnings",
  ]),
  disallowedFlags: new Set(["-e", "-E", "--eval", "-p", "--print", "-i", "--interactive", "-c", "--check", "--test"]),
  disallowedShortChars: new Set(["e", "E", "p", "i", "c"]),
};

const SHELL_RUNNER_SPEC: ScriptRunnerSpec = {
  boolFlags: new Set([
    "-e", "-u", "-x", "-v", "-n", "-f", "-a", "-h", "-m", "-p",
    "+e", "+u", "+x", "+v", "+n", "+f", "+a", "+h", "+m", "+p",
    "--noprofile", "--norc", "--posix", "--restricted",
  ]),
  boolShortChars: new Set(["e", "u", "x", "v", "n", "f", "a", "h", "m", "p"]),
  valueFlags: new Set(["-o", "+o"]),
  disallowedFlags: new Set(["-c", "-s", "-i"]),
  disallowedShortChars: new Set(["c", "s", "i"]),
};

const SCRIPT_RUNNER_SPECS: Readonly<Record<string, ScriptRunnerSpec>> = {
  python: PYTHON_RUNNER_SPEC,
  python3: PYTHON_RUNNER_SPEC,
  node: NODE_RUNNER_SPEC,
  tsx: NODE_RUNNER_SPEC,
  "ts-node": NODE_RUNNER_SPEC,
  bun: {
    optionalSubcommand: "run",
    boolFlags: new Set(["--silent", "--hot", "--watch", "--smol", "--no-install", "--bun", "-b"]),
    valueFlags: new Set(["--env-file", "--config", "-c", "--preload", "-r", "--conditions"]),
    disallowedFlags: new Set(["-e", "-E", "--eval", "-p", "--print", "-i"]),
    disallowedShortChars: new Set(["e", "E", "p", "i"]),
  },
  deno: {
    requiredSubcommand: "run",
    boolFlags: new Set(["-A", "--allow-all", "-q", "--quiet", "--no-prompt", "--no-check", "--no-lock", "--cached-only"]),
    valueFlags: new Set(["--config", "-c", "--import-map", "--env-file"]),
    disallowedFlags: new Set(["--eval"]),
    allowPrefix: "--allow-",
  },
  bash: SHELL_RUNNER_SPEC,
  sh: SHELL_RUNNER_SPEC,
  zsh: SHELL_RUNNER_SPEC,
  dash: SHELL_RUNNER_SPEC,
  ksh: SHELL_RUNNER_SPEC,
  ruby: {
    boolFlags: new Set(["-w", "-W", "-v", "-d", "--disable-gems", "--frozen-string-literal"]),
    boolShortChars: new Set(["w", "W", "v", "d"]),
    valueFlags: new Set(["-I", "-r", "-K", "-E"]),
    attachedValueShortFlags: new Set(["-I", "-r"]),
    disallowedFlags: new Set(["-e", "-i", "-p", "-n", "-C"]),
    disallowedShortChars: new Set(["e", "i", "p", "n", "C"]),
  },
  perl: {
    boolFlags: new Set(["-w", "-W", "-T", "-t", "-v", "-c", "-l", "-s", "-S", "-a", "-F"]),
    boolShortChars: new Set(["w", "W", "T", "t", "v", "c", "l", "s", "S", "a"]),
    valueFlags: new Set(["-I", "-M", "-m"]),
    attachedValueShortFlags: new Set(["-I", "-M", "-m"]),
    disallowedFlags: new Set(["-e", "-E", "-i", "-p", "-n"]),
    disallowedShortChars: new Set(["e", "E", "i", "p", "n"]),
  },
  ".": {},
  source: {},
};

const UV_GLOBAL_BOOL_FLAGS = new Set([
  "-q", "--quiet", "-v", "--verbose", "-n", "--no-cache", "--offline", "--no-config",
  "--no-progress", "--native-tls", "--allow-insecure-host", "--managed-python",
  "--no-managed-python", "--no-python-downloads", "--preview",
]);
const UV_GLOBAL_VALUE_FLAGS = new Set(["--color", "--python-preference", "--python-fetch"]);
const UV_RUN_BOOL_FLAGS = new Set([
  ...UV_GLOBAL_BOOL_FLAGS,
  "-s", "--script", "--gui-script", "--no-project", "--isolated", "--active", "--no-sync",
  "--locked", "--frozen", "--all-extras", "--no-dev", "--only-dev", "--no-default-groups",
  "--all-groups", "--no-editable", "--exact", "--no-env-file", "--all-packages", "--no-index",
  "-U", "--upgrade", "--refresh", "--no-build", "--no-binary", "--compile-bytecode",
  "--no-compile-bytecode",
]);
const UV_RUN_NON_PATH_VALUE_FLAGS = new Set([
  ...UV_GLOBAL_VALUE_FLAGS,
  "--extra", "--no-extra", "--group", "--no-group", "--only-group",
  "--package", "--python-platform", "--index", "--default-index", "-i", "--index-url",
  "--extra-index-url", "--index-strategy", "--keyring-provider", "-P", "--upgrade-package",
  "--upgrade-group", "--resolution", "--prerelease", "--link-mode", "--no-editable-package",
]);
const UV_RUN_PATH_CHECK_VALUE_FLAGS = new Set(["-w", "--with", "-f", "--find-links", "-p", "--python"]);
const UV_RUN_MUTATING_PATH_FLAGS = new Set([
  "--directory", "--project", "--with-editable", "--cache-dir", "--config-file",
  "--env-file", "--python-install-dir",
]);

function handlePathCheckNonPathValue(rawVal: string): FlagValueOutcome {
  const unq = stripOuterQuotes(rawVal);
  return looksLikePathToken(unq) ? { kind: "path", value: rawVal } : { kind: "skip" };
}

function hasDisallowedShortChar(unqTok: string, disallowed?: ReadonlySet<string>): boolean {
  if (!disallowed || unqTok.length < 2 || unqTok[0] !== "-" || unqTok[1] === "-") return false;
  for (let i = 1; i < unqTok.length; i++) {
    if (disallowed.has(unqTok[i]!)) return true;
  }
  return false;
}

/**
 * The output of a balanced `$(basename [--] <static in-cwd path> [suffix])`: one filename without slashes.
 *
 * Fails closed (`null`) on pipelines, chained commands, redirections, nested substitutions,
 * globs, dynamic arguments, `..` traversal, unknown flags, or outside-cwd inputs.
 */
function staticBasenameSubst(
  substText: string,
  vars: Map<string, string>,
  dynamicVars: ReadonlySet<string>,
  activeCwd: string,
  boundaryRoot: string,
  homeDir: string,
): string | null {
  if (!substText.startsWith("$(") || !substText.endsWith(")")) return null;
  if (findBalancedCommandSubstEnd(substText, 0) !== substText.length - 1) return null;
  const inner = substText.slice(2, -1).trim();
  if (!inner || inner.includes("\n") || inner.includes("`") || inner.includes("$(")) return null;
  const segs = unquotedSegments(inner).filter((s) => s.text.trim().length > 0);
  if (segs.length !== 1) return null;
  const toks = tokenizeBashForCwdScan(segs[0]!.text);
  if (toks.length < 2) return null;
  for (const t of toks) {
    if (
      t.hasUnquotedGlob ||
      SHELL_OPERATORS.has(t.text) ||
      REDIR_OP_ONLY_RE.test(t.text) ||
      REDIR_ATTACHED_RE.test(t.text) ||
      HEREDOC_OR_HERESTRING_OP_ONLY_RE.test(t.text) ||
      HEREDOC_OR_HERESTRING_ATTACHED_RE.test(t.text)
    ) {
      return null;
    }
  }

  const unq0 = stripOuterQuotes(toks[0]!.text);
  const base0 = unq0.split("/").pop() ?? "";
  if (!isTrustedCommandInvocation(unq0, boundaryRoot, homeDir, activeCwd)) return null;

  if (base0 !== "basename") return null;
  let bIdx = 1;
  if (bIdx < toks.length && stripOuterQuotes(toks[bIdx]!.text) === "--") bIdx++;
  const remaining = toks.length - bIdx;
  if (remaining !== 1 && remaining !== 2) return null;
  const pathTok = toks[bIdx]!;
  if (bIdx === 1 && stripOuterQuotes(pathTok.text).startsWith("-")) return null;
  const pathExp = expandTokenParts(pathTok.parts, vars, dynamicVars);
  if (pathExp.hasDynamic || pathExp.expandedUnquotedGlob || HAS_DOTDOT_SEGMENT_RE.test(pathExp.text)) {
    return null;
  }
  const rawArg = pathExp.text;
  if (!rawArg) return null;
  const resolvedArg = resolve(activeCwd, expandHomePath(rawArg, homeDir));
  const canonArg = resolveCanonicalPath(resolvedArg, activeCwd, homeDir);
  if (!isPathInsideFolder(canonArg, boundaryRoot)) return null;
  const trimmed = rawArg.replace(/\/+$/, "");
  if (!trimmed) return null;
  const slashIdx = trimmed.lastIndexOf("/");
  let baseName = slashIdx === -1 ? trimmed : trimmed.slice(slashIdx + 1);
  if (remaining === 2) {
    const sufExp = expandTokenParts(toks[bIdx + 1]!.parts, vars, dynamicVars);
    if (sufExp.hasDynamic || sufExp.expandedUnquotedGlob) return null;
    if (sufExp.text && baseName.endsWith(sufExp.text) && baseName.length > sufExp.text.length) {
      baseName = baseName.slice(0, baseName.length - sufExp.text.length);
    }
  }
  if (
    !baseName ||
    baseName === "." ||
    baseName === ".." ||
    baseName.includes("/") ||
    baseName.includes("\\") ||
    baseName.startsWith("~") ||
    /[\s*?[\]]/.test(baseName)
  ) {
    return null;
  }
  return baseName;
}

const SAFE_FOREIGN_EXEC_WRAPPER_BINARIES = new Set([
  "docker",
  "podman",
  "nerdctl",
  "crictl",
  "docker-compose",
  "podman-compose",
  "kubectl",
  "oc",
]);

function validateSafeForeignExecWrapperTokens(
  rawText: string,
  boundaryRoot: string,
  homeDir: string,
  activeCwd: string,
): ForeignExecSpec | null {
  if (!rawText || /[\n\r'"`$\\;|&<>(){}*?[\]]/.test(rawText)) return null;
  const tokens = rawText.trim().split(/[ \t]+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const cmd0 = tokens[0]!;
  const base0 = cmd0.split("/").pop() ?? "";
  if (
    !SAFE_FOREIGN_EXEC_WRAPPER_BINARIES.has(base0) ||
    !isTrustedCommandInvocation(cmd0, boundaryRoot, homeDir, activeCwd)
  ) {
    return null;
  }
  let stage: ForeignExecSpec | null = FOREIGN_EXEC_SPECS[base0] ?? null;
  if (!stage) return null;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const step = stepForeignExecStage(stage, tok, tok, false, false, false);
    if (step.nextStage === "other" || step.nextStage === "foreign-args") return null;
    if (step.action === "skip") {
      stage = step.nextStage;
      continue;
    }
    if (step.action === "skip-next-non-path") {
      if (i + 1 >= tokens.length || tokens[i + 1]!.startsWith("-")) return null;
      stage = step.nextStage;
      i++;
      continue;
    }
    return null;
  }
  return stage;
}

function splitShellBranchSegments(text: string): Array<{ text: string; sep: string }> | null {
  const parts: Array<{ text: string; sep: string }> = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === ")") return null;
    const two = text.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      parts.push({ text: text.slice(start, i).trim(), sep: two });
      i++;
      start = i + 1;
      continue;
    }
    if (ch === "|" || ch === "&") return null;
    if (ch === ";" || ch === "\n") {
      parts.push({ text: text.slice(start, i).trim(), sep: ch });
      start = i + 1;
    }
  }
  if (quote !== null) return null;
  parts.push({ text: text.slice(start).trim(), sep: "" });
  return parts;
}

function classifySafeForeignExecCommandSubst(
  substText: string,
  vars: Map<string, string>,
  dynamicVars: ReadonlySet<string>,
  activeCwd: string,
  boundaryRoot: string,
  homeDir: string,
): ForeignExecSpec | null {
  if (!substText.startsWith("$(") || !substText.endsWith(")")) return null;
  if (findBalancedCommandSubstEnd(substText, 0) !== substText.length - 1) return null;
  const inner = substText.slice(2, -1).trim();
  if (!inner || inner.includes("`") || inner.includes("$(") || inner.includes("<(") || inner.includes(">(")) {
    return null;
  }
  const rawParts = splitShellBranchSegments(inner);
  if (!rawParts) return null;

  const hasDisallowedMeta = (toks: readonly ScannedBashToken[]): boolean =>
    toks.some(
      (t) =>
        SHELL_OPERATORS.has(t.text) ||
        REDIR_OP_ONLY_RE.test(t.text) ||
        REDIR_ATTACHED_RE.test(t.text) ||
        HEREDOC_OR_HERESTRING_OP_ONLY_RE.test(t.text) ||
        HEREDOC_OR_HERESTRING_ATTACHED_RE.test(t.text),
    );

  const isSilentTestCondition = (segText: string): boolean => {
    const toks = tokenizeBashForCwdScan(segText);
    if (toks.length === 0 || hasDisallowedMeta(toks)) return false;
    let idx = 0;
    if (toks[0]!.text === "!" && toks[0]!.parts.every((p) => p.unquoted)) idx = 1;
    if (idx >= toks.length) return false;
    const head = toks[idx]!;
    if (!head.parts.every((p) => p.unquoted)) return false;
    if (head.text === "[") {
      const tail = toks[toks.length - 1]!;
      return toks.length - idx >= 3 && tail.text === "]" && tail.parts.every((p) => p.unquoted);
    }
    if (head.text === "[[") {
      const tail = toks[toks.length - 1]!;
      return toks.length - idx >= 3 && tail.text === "]]" && tail.parts.every((p) => p.unquoted);
    }
    return head.text === "test" && toks.length - idx >= 2;
  };

  const extractStaticOutputBranch = (segText: string): string | null => {
    const toks = tokenizeBashForCwdScan(segText);
    if (toks.length < 2 || hasDisallowedMeta(toks) || toks.some((t) => t.hasUnquotedGlob)) return null;
    const unq0 = stripOuterQuotes(toks[0]!.text);
    const base0 = unq0.split("/").pop() ?? "";
    if (
      (base0 !== "echo" && base0 !== "printf") ||
      !isTrustedCommandInvocation(unq0, boundaryRoot, homeDir, activeCwd)
    ) {
      return null;
    }
    const args: string[] = [];
    for (let i = 1; i < toks.length; i++) {
      const exp = expandTokenParts(toks[i]!.parts, vars, dynamicVars);
      if (exp.hasDynamic || exp.expandedUnquotedGlob) return null;
      args.push(exp.text);
    }
    if (base0 === "echo") {
      if (args[0] === "-n") args.shift();
      if (args.length === 0 || args[0]!.startsWith("-")) return null;
      return args.join(" ");
    }
    if (args[0]?.startsWith("-")) return null;
    if (args.length === 1 && !args[0]!.includes("%") && !args[0]!.includes("\\")) return args[0]!;
    if (args.length === 2 && (args[0] === "%s" || args[0] === "%s\\n")) return args[1]!;
    return null;
  };

  const outputs: string[] = [];
  const firstNonEmpty = rawParts.find((p) => p.text.length > 0);
  if (!firstNonEmpty) return null;

  if (rawParts.length === 1) {
    const out = extractStaticOutputBranch(rawParts[0]!.text);
    if (!out) return null;
    outputs.push(out);
  } else if (/^if(?:[ \t]|$)/.test(firstNonEmpty.text)) {
    // Parse `if COND; then OUT; [elif COND; then OUT;]* else OUT; fi` (single-line or multi-line).
    const items: Array<{ text: string; sep: string }> = [];
    for (const part of rawParts) {
      if (!part.text) {
        if (part.sep === "&&" || part.sep === "||") return null;
        continue;
      }
      const kw = /^(if|then|elif|else|fi)(?:[ \t]+([\s\S]+))?$/.exec(part.text);
      if (kw) {
        const keyword = kw[1]!;
        const rest = kw[2]?.trim() ?? "";
        if (rest) {
          items.push({ text: keyword, sep: "" });
          items.push({ text: rest, sep: part.sep });
        } else {
          items.push({ text: keyword, sep: part.sep });
        }
      } else {
        items.push(part);
      }
    }
    type IfState = "start" | "cond" | "expect-then" | "branch" | "branch-after" | "else" | "else-after" | "done";
    let state: IfState = "start";
    for (const item of items) {
      if (state === "start") {
        if (item.text !== "if") return null;
        state = "cond";
      } else if (state === "cond") {
        if (!isSilentTestCondition(item.text)) return null;
        state = item.sep === "&&" || item.sep === "||" ? "cond" : "expect-then";
      } else if (state === "expect-then") {
        if (item.text !== "then") return null;
        state = "branch";
      } else if (state === "branch") {
        if (item.sep === "&&" || item.sep === "||") return null;
        const out = extractStaticOutputBranch(item.text);
        if (!out) return null;
        outputs.push(out);
        state = "branch-after";
      } else if (state === "branch-after") {
        if (item.text === "elif") state = "cond";
        else if (item.text === "else") state = "else";
        else return null;
      } else if (state === "else") {
        if (item.sep === "&&" || item.sep === "||") return null;
        const out = extractStaticOutputBranch(item.text);
        if (!out) return null;
        outputs.push(out);
        state = "else-after";
      } else if (state === "else-after") {
        if (item.text !== "fi") return null;
        state = "done";
      } else {
        return null;
      }
    }
    if (state !== "done" || outputs.length < 2) return null;
  } else {
    // Parse `COND [&& COND]* && OUT1 || OUT2`.
    if (rawParts.length < 3 || rawParts.some((p) => !p.text)) return null;
    const last = rawParts[rawParts.length - 1]!;
    const prev = rawParts[rawParts.length - 2]!;
    if (prev.sep !== "||" || last.sep !== "") return null;
    for (let i = 0; i < rawParts.length - 2; i++) {
      if (rawParts[i]!.sep !== "&&" || !isSilentTestCondition(rawParts[i]!.text)) return null;
    }
    const out1 = extractStaticOutputBranch(prev.text);
    const out2 = extractStaticOutputBranch(last.text);
    if (!out1 || !out2) return null;
    outputs.push(out1, out2);
  }

  let sharedSpec: ForeignExecSpec | null = null;
  for (const out of outputs) {
    const spec = validateSafeForeignExecWrapperTokens(out, boundaryRoot, homeDir, activeCwd);
    if (!spec) return null;
    if (sharedSpec === null) sharedSpec = spec;
    else if (spec !== sharedSpec) return null;
  }
  return sharedSpec;
}

function replaceSafeCommandSubstsInParts(
  parts: readonly TokenPart[],
  vars: Map<string, string>,
  dynamicVars: ReadonlySet<string>,
  activeCwd: string,
  boundaryRoot: string,
  homeDir: string,
): { parts: TokenPart[]; replaced: boolean } {
  let replaced = false;
  const out: TokenPart[] = [];
  for (const part of parts) {
    if (part.kind !== "expand" || !part.text.includes("$(")) {
      out.push(part);
      continue;
    }
    let cursor = 0;
    let buf = "";
    const text = part.text;
    while (cursor < text.length) {
      const idx = text.indexOf("$(", cursor);
      if (idx === -1) {
        buf += text.slice(cursor);
        break;
      }
      buf += text.slice(cursor, idx);
      const end = findBalancedCommandSubstEnd(text, idx);
      if (end === -1) {
        buf += text.slice(idx);
        break;
      }
      const subst = text.slice(idx, end + 1);
      const name = staticBasenameSubst(subst, vars, dynamicVars, activeCwd, boundaryRoot, homeDir);
      if (name !== null) {
        if (buf) {
          out.push({ kind: "expand", text: buf, unquoted: part.unquoted });
          buf = "";
        }
        // Push as "literal" so literal `$` chars inside the computed filename are never re-expanded.
        out.push({ kind: "literal", text: name, unquoted: part.unquoted });
        replaced = true;
      } else {
        buf += subst;
      }
      cursor = end + 1;
    }
    if (buf) {
      out.push({ kind: "expand", text: buf, unquoted: part.unquoted });
    }
  }
  return { parts: out, replaced };
}

function stripBalancedCommandSubsts(text: string): string {
  if (!text.includes("$(")) return text;
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < text.length) {
        out += ch + text[i + 1]!;
        i++;
        continue;
      }
      if (ch === "$" && text[i + 1] === "(") {
        const end = findBalancedCommandSubstEnd(text, i);
        if (end !== -1) {
          out += "$()";
          i = end;
          continue;
        }
      }
      out += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      out += ch + text[i + 1]!;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const end = findBalancedCommandSubstEnd(text, i);
      if (end !== -1) {
        out += "$()";
        i = end;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

const INDIRECT_VAR_MUTATION_CMDS = new Set([
  "declare",
  "typeset",
  "local",
  "export",
  "readonly",
  "unset",
  "read",
  "printf",
  "mapfile",
  "readarray",
  "for",
  "select",
  "eval",
  "source",
  ".",
  "let",
  "getopts",
  "coproc",
  "set",
]);

/**
 * Matches shell constructs that can mutate variables without a leading `NAME=` token
 * (function definitions, `${VAR:=...}` / `${VAR=...}`, arithmetic `((...))` / `$[...]`).
 * When present, `safeForeignExecVars` stays empty for the entire scan.
 */
const INDIRECT_SHELL_VAR_SYNTAX_RE =
  /(?:^|[;&|(\n\s])(?:function\s+[A-Za-z_]|[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\))|\$\{[A-Za-z_][A-Za-z0-9_]*:?=|\(\(|\$\[/;

const CONTROL_OPEN_KEYWORDS = new Set(["if", "for", "while", "until", "select", "case", "{"]);
const CONTROL_MID_KEYWORDS = new Set(["then", "elif", "else", "do"]);
const CONTROL_CLOSE_KEYWORDS = new Set(["fi", "done", "esac", "}"]);
/** Keywords followed by words rather than by a command. */
const WORD_LIST_KEYWORDS = new Set(["for", "select", "case"]);

/** Reserved words only count when written plainly: `\\if` and `"if"` are ordinary command names. */
function isPlainWord(tok: ScannedBashToken): boolean {
  return tok.parts.every((p) => p.unquoted && p.kind === "expand");
}

/** Every combination of loop values costs a scan; loops past this stay dynamic (fail closed). */
const MAX_LOOP_COMBINATIONS = 32;
/** No spaces, globs or `$` (an unquoted use would expand them), no leading `-`, no `~user`. */
const STATIC_LOOP_VALUE_RE = /^(?:~(?=\/|$)|[A-Za-z0-9_./])[A-Za-z0-9_./@%+,-]*$/;

/** `for NAME in a b` loops with a literal list whose variable nothing else in `command` can set. */
function collectStaticLoops(
  command: string,
  segments: readonly { text: string }[],
  isInherited: (name: string) => boolean,
): Map<string, string[]> {
  const loops = new Map<string, string[]>();
  let combinations = 1;
  for (const seg of segments) {
    const toks = tokenizeBashForCwdScan(seg.text);
    const forIdx = toks.findIndex((t) => t.text === "for" && isPlainWord(t));
    if (forIdx === -1 || toks[forIdx + 2]?.text !== "in") continue;
    const isKeyword = (t: ScannedBashToken): boolean =>
      isPlainWord(t) &&
      (t.text === "!" ||
        CONTROL_OPEN_KEYWORDS.has(t.text) ||
        CONTROL_MID_KEYWORDS.has(t.text) ||
        CONTROL_CLOSE_KEYWORDS.has(t.text));
    if (!toks.slice(0, forIdx).every(isKeyword)) continue;
    const name = toks[forIdx + 1]!.text;
    const values = toks.slice(forIdx + 3);
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      values.length === 0 ||
      values.some((v) => v.hasUnquotedGlob || !STATIC_LOOP_VALUE_RE.test(v.text)) ||
      combinations * values.length > MAX_LOOP_COMBINATIONS ||
      isInherited(name) ||
      !isShellVarSetOnce(command, name)
    ) {
      continue;
    }
    combinations *= values.length;
    loops.set(name, values.map((v) => v.text));
  }
  return loops;
}

/**
 * True when the value of loop variable `name` cannot leave its loop: nothing before the header or
 * after the first `done` mentions it, and the body neither assigns it on nor writes any file.
 */
function isLoopVarConfined(command: string, headerStart: number, headerLength: number, name: string): boolean {
  const rest = command.slice(headerStart + headerLength);
  const doneAt = rest.search(/\bdone\b/);
  if (doneAt === -1) return false;
  const body = rest.slice(0, doneAt).replace(/[0-9&]?>\s*(?:\/dev\/null\b|&[0-9])/g, "");
  if (/>|\btee\b/.test(body) || new RegExp(`=[^\\s;]*\\$\\{?${name}(?!\\w)`).test(body)) return false;
  const outside = `${command.slice(0, headerStart)}\n${rest.slice(doneAt)}`;
  return !new RegExp(`(?<!\\w)${name}(?!\\w)`).test(outside);
}

/** Names `command` defines as shell functions; they no longer mean the external command. */
function collectFunctionNames(command: string): Set<string> {
  const names = new Set<string>();
  const re = /(?<![^\s;&|(){}])(?:function\s+([^\s;&|(){}<>]+)|([^\s;&|(){}<>$=]+)\s*\(\s*\))/g;
  for (const m of stripAllQuotedRegions(command).matchAll(re)) names.add(m[1] ?? m[2]!);
  return names;
}

/** `$1`, `$@`, `${1#x}`, `${!x}`, `$_`: anything that can yield a function argument. */
const ARGUMENT_REF_RE = /\$(?:[0-9@*#!_-]|\{(?![A-Za-z]))/;
const REDEFINES_COMMANDS_RE =
  /\b(?:eval|source|alias|unset|enable|hash|trap|shopt|IFS|PATH)\b|BASH|(?:^|[;&|({\n])[ \t]*\.\s/;

/**
 * True when the function whose `NAME()` header ends at `bodyFrom` is defined exactly once, always,
 * in this shell, and passes its arguments only to `curl`/`wget` inside `"https://host$1"` words, so
 * a call's operands are URL text and never files. Any construct not understood here returns false.
 */
function usesArgumentsOnlyInUrls(
  command: string,
  headerStart: number,
  bodyFrom: number,
  name: string,
  functionNames: ReadonlySet<string>,
): boolean {
  const before = command.slice(0, headerStart);
  if (/\b(?:if|case|while|until|for|select|function|coproc)\b/.test(before)) return false;
  if (!/^\s*$|;\s*$|[^&|\\\s][ \t]*\n\s*$/.test(before)) return false;

  const plain = command.replace(/\\\r?\n|["'\\]/g, "");
  if (REDEFINES_COMMANDS_RE.test(plain)) return false;
  const definitions = plain.match(
    new RegExp(`\\bfunction\\s+${name}(?![\\w-])|(?<![\\w-])${name}\\s*\\(\\s*\\)`, "g"),
  );
  if (definitions?.length !== 1) return false;

  const open = /^\s*\{(?=\s)/.exec(command.slice(bodyFrom));
  if (!open) return false;
  const start = bodyFrom + open[0].length;
  const masked = stripAllQuotedRegions(command);
  const end = masked.indexOf("}", start);
  const body = command.slice(start, end);
  const maskedBody = masked.slice(start, end);
  if (
    end === -1 ||
    !/[;&\n]\s*$/.test(maskedBody) ||
    /[(){]/.test(maskedBody) ||
    /`|\$\(/.test(body) ||
    /\b(?:for|select|set|shift|getopts)\b/.test(body.replace(/["'\\]/g, "")) ||
    !/^[ \t]*(?:[;\n]|$)/.test(command.slice(end + 1))
  ) {
    return false;
  }
  return unquotedSegments(body).every((seg) => {
    const toks = tokenizeBashForCwdScan(seg.text);
    const fetches = (toks[0]?.text === "curl" || toks[0]?.text === "wget") && !functionNames.has(toks[0].text);
    return toks.every((tok) => {
      const expanded = tok.parts.filter((p) => p.kind === "expand").map((p) => p.text).join("\u0000");
      if (!ARGUMENT_REF_RE.test(expanded)) return true;
      return (
        fetches &&
        /^https?:\/\/[A-Za-z0-9$]/.test(tok.text) &&
        !ARGUMENT_REF_RE.test(expanded.replace(/\$(?:[0-9]|\{[0-9]\})/g, ""))
      );
    });
  });
}

/** True when a pipeline stage runs its stdin: `sh`, `bash -s`, `source /dev/stdin`, `xargs cmd`. */
function runsStdinAsCode(segText: string): boolean {
  const tokens = tokenize(segText);
  if (tokens.some((t) => /(?:^|\/)(?:xargs|parallel)$/.test(t))) return true;
  const resolved = resolveWriteSegmentCommand(tokens);
  if (!resolved || !(NESTED_SHELLS.has(resolved.word) || resolved.word === "source" || resolved.word === ".")) {
    return false;
  }
  for (let i = resolved.idx + 1; i < resolved.tokens.length; i++) {
    const tok = resolved.tokens[i]!;
    if (REDIR_OP_ONLY_RE.test(tok) || /^(?:[-+]o|--rcfile|--init-file)$/.test(tok)) {
      i++;
      continue;
    }
    if (REDIR_ATTACHED_RE.test(tok)) continue;
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(tok) || /^(?:-|\/dev\/stdin|\/dev\/fd\/0)$/.test(tok)) return true;
    if (/^[-+]/.test(tok) && !/^-[a-zA-Z]*c/.test(tok)) continue;
    return false;
  }
  return true;
}

interface BashScanScope {
  /** Value of each statically listed loop variable for this pass. */
  loopValues?: ReadonlyMap<string, string>;
  /** Shell functions the enclosing script defines. */
  functionNames?: ReadonlySet<string>;
  /** The enclosing script reads this one's output, as in `$(...)`. */
  isOutputCaptured?: boolean;
  /** Segments whose `cd` fails in this pass. */
  failedCds?: ReadonlySet<number>;
  /** How many more passes for a failed `cd` the whole scan may make, nested scripts included. */
  passBudget?: { left: number };
}

/** With more `cd`s that may fail, only "all" and "one at a time" are scanned, not every combination. */
const MAX_COMBINED_FAILED_CDS = 3;
const MAX_FAILED_CD_PASSES = 64;

/**
 * True when the `cd` in the segment at `start`..`end` can fail while the commands after its `&&` chain still run in the
 * folder before it. A folder that exists now counts as safe, unless the command removes or replaces it first.
 */
function mayGoOnAfterFailedCd(command: string, start: number, end: number, folder: string): boolean {
  const after = command.slice(end);
  if (/^\s*\|\|\s*(?:\{[^{}]*[\s;](?:exit|return)\b[^{}|&]*\}|(?:exit|return|break|continue)\b)/.test(after)) return false;
  const before = command.slice(0, start);
  // `set -e` stops the script, but not for a `cd` that `&&` or `||` follows.
  if (/(?:^|[;\n])\s*set\s+-\w*e/.test(before) && !/\bset\s+\+/.test(before) && !/^\s*(?:&&|\|\|)/.test(after)) return false;
  const name = basename(folder);
  if (new RegExp(`(?<![\\w-])(?:rm|rmdir|mv|chmod)\\s[^;&|\\n]*${escapeRegExp(name)}`).test(before)) return true;
  try {
    return !statSync(folder).isDirectory();
  } catch {
    return true;
  }
}

export function scanBashOutsideCwdTargets(
  rawCommand: string,
  sessionCwd: string,
  boundaryRoot: string,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  parentVars?: Map<string, string>,
  depth = 0,
  parentDynamicVars?: ReadonlySet<string>,
  parentSafeForeignExecVars?: ReadonlyMap<string, ForeignExecSpec>,
  scope: BashScanScope = {},
): BashBoundaryScanResult {
  const targetMap = new Map<string, { isDirectoryHint: boolean; readExecOnly: boolean; allowBundledAsset: boolean }>();
  const unresolved: Array<{ raw: string; reason: string }> = [];

  const recordTarget = (
    path: string,
    isDirectoryHint: boolean,
    readExecOnly: boolean,
    allowBundledAsset = false,
  ) => {
    const existing = targetMap.get(path);
    if (!existing) {
      targetMap.set(path, { isDirectoryHint, readExecOnly, allowBundledAsset });
    } else {
      existing.isDirectoryHint = existing.isDirectoryHint || isDirectoryHint;
      // Monotonic fail-closed: once any reference is mutating/non-readExecOnly, it stays false.
      existing.readExecOnly = existing.readExecOnly && readExecOnly;
      existing.allowBundledAsset = existing.allowBundledAsset && allowBundledAsset;
    }
  };

  if (depth > 4) {
    unresolved.push({ raw: rawCommand.slice(0, 80), reason: "nested shell depth exceeded static inspection limit" });
    return { targets: [], unresolved };
  }

  const decoded = preprocessAnsiCQuotes(rawCommand);
  const withoutComments = stripUnquotedShellComments(decoded);
  const { stripped: command, expandedSubs, heredocs, unclosed } =
    stripHeredocBodiesPreservingOpeners(withoutComments, { omitMatchedOpeners: true });
  if (heredocs.length > 0) {
    defaultLog.debug("scan_bash_heredocs_stripped", { count: heredocs.length, expandedSubs: expandedSubs.length });
  }
  if (unclosed) {
    unresolved.push({ raw: "<<", reason: "unclosed heredoc cannot be statically verified inside cwd" });
  }
  const effCwd = resolveEffectiveCwd(command, sessionCwd);
  if (effCwd !== sessionCwd) recordTarget(effCwd, true, false);

  const running: string[] = [sessionCwd];
  const vars = parentVars ? new Map(parentVars) : new Map<string, string>();
  const dynamicVars = parentDynamicVars ? new Set(parentDynamicVars) : new Set<string>();
  const hasIndirectVarSyntax = INDIRECT_SHELL_VAR_SYNTAX_RE.test(command);
  const safeForeignExecVars =
    !hasIndirectVarSyntax && parentSafeForeignExecVars
      ? new Map(parentSafeForeignExecVars)
      : new Map<string, ForeignExecSpec>();
  let mutatedExecHijackEnv = hasIndirectVarSyntax;
  let mutatedIfs = false;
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

  const segments = unquotedSegments(command, { preserveCommandSubstitutions: true });
  const passBudget = scope.passBudget ?? { left: MAX_FAILED_CD_PASSES };

  // Scan once per combination of literal loop values, so each path is checked as it really expands.
  if (!scope.loopValues && depth <= 1) {
    const loops = collectStaticLoops(withoutComments, segments, (name) => vars.has(name) || dynamicVars.has(name));
    if (loops.size > 0) {
      let combos: Array<Map<string, string>> = [new Map()];
      for (const [name, values] of loops) {
        combos = combos.flatMap((combo) => values.map((value) => new Map(combo).set(name, value)));
      }
      const seenUnresolved = new Set<string>();
      for (const loopValues of combos) {
        const pass = scanBashOutsideCwdTargets(
          rawCommand,
          sessionCwd,
          boundaryRoot,
          homeDir,
          env,
          parentVars,
          depth,
          parentDynamicVars,
          parentSafeForeignExecVars,
          { ...scope, loopValues, passBudget },
        );
        for (const t of pass.targets) recordTarget(t.path, t.isDirectoryHint, t.readExecOnly, t.allowBundledAsset);
        for (const u of pass.unresolved) {
          if (seenUnresolved.has(u.reason)) continue;
          seenUnresolved.add(u.reason);
          unresolved.push(u);
        }
      }
      return { targets: [...targetMap].map(([path, meta]) => ({ path, ...meta })), unresolved };
    }
  }

  const functionNames = new Set([...(scope.functionNames ?? []), ...collectFunctionNames(command)]);
  const urlOnlyFunctions = new Set<string>();

  const arithmeticSpans: Array<[number, number]> = [];
  if (command.includes("((")) {
    const masked = stripAllQuotedRegions(command);
    for (let i = masked.indexOf("(("); i !== -1; i = masked.indexOf("((", i + 1)) {
      const end = findBalancedCommandSubstEnd(masked, i);
      // `((a); b)` is two nested subshells, not arithmetic.
      if (end !== -1 && findBalancedCommandSubstEnd(masked, i + 1) === end - 1) arithmeticSpans.push([i, end]);
    }
  }

  const isPrecededByPipe = (start: number): boolean =>
    start > 0 &&
    ((command[start - 1] === "|" && command[start - 2] !== "|") ||
      (start >= 2 && command.slice(start - 2, start) === "|&"));

  /** True when text printed by segment `idx` may be piped to a stage that `consumes` it. */
  const isPrintedTextPipedTo = (
    consumes: (segText: string) => boolean,
    idx: number,
    insideCompound: boolean,
  ): boolean => {
    let fed = false;
    for (let j = idx + 1; j < segments.length; j++) {
      if (isPrecededByPipe(segments[j]!.start) && (j === idx + 1 || insideCompound)) fed = true;
      if (fed && consumes(segments[j]!.text)) return true;
    }
    return false;
  };

  const mergeNestedScan = (
    inner: string,
    nestedCwd: string,
    forceMutating = false,
    isOutputCaptured = false,
  ) => {
    if (!inner.trim()) return;
    const nested = scanBashOutsideCwdTargets(
      inner,
      nestedCwd,
      boundaryRoot,
      homeDir,
      env,
      new Map(vars),
      depth + 1,
      new Set(dynamicVars),
      forceMutating ? undefined : new Map(safeForeignExecVars),
      { functionNames, isOutputCaptured, passBudget },
    );
    for (const t of nested.targets) {
      recordTarget(
        t.path,
        t.isDirectoryHint,
        forceMutating ? false : t.readExecOnly,
        forceMutating ? false : t.allowBundledAsset,
      );
    }
    unresolved.push(...nested.unresolved);
  };

  // Inline shell code fails closed: it never exempts skill paths.
  const mergeShellBody = (shell: string, body: string, nestedCwd: string) => {
    if (shell !== "bash" && /\/dev\/(?:tcp|udp)\//.test(body)) {
      unresolved.push({ raw: body.slice(0, 80), reason: `/dev/tcp and /dev/udp are ordinary paths in ${shell}` });
    }
    mergeNestedScan(body, nestedCwd, true);
  };

  const commandSubs =
    command.includes("$(") || command.includes("`") || command.includes("<(") || command.includes(">(")
      ? extractCommandSubstitutionsWithOffsets(command, true)
      : [];
  let nextSubIdx = 0;
  let nextHeredocIdx = 0;

  const flushNestedUpTo = (offset: number, nestedCwd: string) => {
    while (nextSubIdx < commandSubs.length && commandSubs[nextSubIdx]!.offset <= offset) {
      mergeNestedScan(commandSubs[nextSubIdx]!.text, nestedCwd, false, true);
      nextSubIdx++;
    }
    while (nextHeredocIdx < heredocs.length && heredocs[nextHeredocIdx]!.strippedOffset <= offset) {
      const h = heredocs[nextHeredocIdx]!;
      nextHeredocIdx++;
      for (const sub of h.expandedSubs) {
        mergeNestedScan(sub, nestedCwd, false, true);
      }
      const shellName = openerInvokesShell(h.openerLine, h.openerCol);
      if (shellName) {
        defaultLog.debug("scan_bash_heredoc_shell_body", {
          shell: shellName,
          bodyLength: h.body.length,
          expand: h.expand,
        });
        mergeShellBody(shellName, h.body, nestedCwd);
      }
    }
  };

  const fallibleCds: number[] = [];
  /** Per depth, the folder to go back to once the `&&` chain of a failed `cd` ends. */
  const folderAfterFailure = new Map<number, string>();
  let controlDepth = 0;
  const openStaticLoops: Array<{ name: string; controlDepth: number }> = [];

  for (const [segIdx, seg] of segments.entries()) {
    if (running.length > seg.depth + 1) running.length = seg.depth + 1;
    while (running.length <= seg.depth) running.push(running[running.length - 1]!);
    for (const [level, folder] of folderAfterFailure) {
      if (level < seg.depth || (level === seg.depth && /&&\s*$/.test(command.slice(0, seg.start)))) continue;
      if (level === seg.depth) running[level] = folder;
      folderAfterFailure.delete(level);
    }

    const curCwd = running[seg.depth]!;
    const scannedTokens = tokenizeBashForCwdScan(seg.text, (offset) =>
      arithmeticSpans.some(([from, to]) => seg.start + offset > from && seg.start + offset < to),
    );

    const precededByPipe = isPrecededByPipe(seg.start);

    const functionHeader = /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*$/.exec(seg.text);
    if (
      functionHeader &&
      seg.depth === 1 &&
      controlDepth === 0 &&
      heredocs.length === 0 &&
      usesArgumentsOnlyInUrls(command, seg.start, seg.start + seg.text.length + 1, functionHeader[1]!, functionNames)
    ) {
      urlOnlyFunctions.add(functionHeader[1]!);
    }
    let isStaticLoopHeader = false;
    let leadingIdx = 0;
    let segHasControlKeyword = false;
    let segHasCaseKeyword = false;
    while (leadingIdx < scannedTokens.length) {
      const t = scannedTokens[leadingIdx]!;
      if (!isPlainWord(t)) break;
      const word = t.text;
      if (word === "!") {
        segHasControlKeyword = true;
        leadingIdx++;
        continue;
      }
      if (CONTROL_CLOSE_KEYWORDS.has(word)) {
        controlDepth = Math.max(0, controlDepth - 1);
        // Past `done` the variable may be unset (the loop could have run in a subshell).
        while (openStaticLoops.length > 0 && controlDepth < openStaticLoops[openStaticLoops.length - 1]!.controlDepth) {
          const { name } = openStaticLoops.pop()!;
          vars.delete(name);
          dynamicVars.add(name);
        }
        segHasControlKeyword = true;
        leadingIdx++;
        continue;
      }
      if (CONTROL_OPEN_KEYWORDS.has(word)) {
        controlDepth++;
        segHasControlKeyword = true;
        if (word === "case") segHasCaseKeyword = true;
        if (word === "for" || word === "select") {
          const loopVarTok = scannedTokens[leadingIdx + 1];
          if (loopVarTok && loopVarTok.parts.every((p) => p.unquoted) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(loopVarTok.text)) {
            safeForeignExecVars.delete(loopVarTok.text);
            const loopValue = word === "for" ? scope.loopValues?.get(loopVarTok.text) : undefined;
            if (loopValue !== undefined) {
              vars.set(loopVarTok.text, loopValue);
              dynamicVars.delete(loopVarTok.text);
              openStaticLoops.push({ name: loopVarTok.text, controlDepth });
              isStaticLoopHeader = isLoopVarConfined(command, seg.start, seg.text.length, loopVarTok.text);
            } else {
              vars.delete(loopVarTok.text);
              dynamicVars.add(loopVarTok.text);
            }
          }
        }
        leadingIdx++;
        continue;
      }
      if (CONTROL_MID_KEYWORDS.has(word)) {
        segHasControlKeyword = true;
        leadingIdx++;
        continue;
      }
      break;
    }

    const isConditionalOrScoped =
      seg.conditional ||
      Boolean(seg.backgrounded) ||
      precededByPipe ||
      seg.depth > 0 ||
      controlDepth > 0 ||
      segHasControlKeyword;

    let assignEndIdx = leadingIdx;
    let sawDeclBuiltin = false;
    while (assignEndIdx < scannedTokens.length) {
      const tok = scannedTokens[assignEndIdx]!.text;
      if (tok === "export" || tok === "local" || tok === "readonly" || tok === "declare" || tok === "typeset") {
        sawDeclBuiltin = true;
        assignEndIdx++;
        continue;
      }
      if (!/^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?=)(.*)$/.test(tok)) break;
      assignEndIdx++;
    }
    const isCommandPrefixAssign = !sawDeclBuiltin && assignEndIdx < scannedTokens.length;
    const canPopulateInSegment = !isConditionalOrScoped && !isCommandPrefixAssign && !hasIndirectVarSyntax;

    // Track static shell assignments (`d=/etc`) and mark runtime-assigned vars dynamic
    for (let i = leadingIdx; i < assignEndIdx; i++) {
      const tokObj = scannedTokens[i]!;
      const tok = tokObj.text;
      if (tok === "export" || tok === "local" || tok === "readonly" || tok === "declare" || tok === "typeset") {
        continue;
      }
      const am = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?=)(.*)$/.exec(tok);
      if (!am) break;
      const varName = am[1]!;
      const isIndexedOrAppend = Boolean(am[2]) || am[3] === "+=";
      safeForeignExecVars.delete(varName);
      if (EXEC_HIJACK_ENV_VARS.has(varName)) {
        mutatedExecHijackEnv = true;
        safeForeignExecVars.clear();
      } else if (varName === "IFS") {
        mutatedIfs = true;
        safeForeignExecVars.clear();
      }
      const tempFile = mktempAssignment(command, seg.start);
      if (tempFile?.name === varName) {
        vars.set(varName, tempFile.template);
        dynamicVars.delete(varName);
        continue;
      }
      if (isIndexedOrAppend || isConditionalOrScoped) {
        vars.delete(varName);
        dynamicVars.add(varName);
        continue;
      }
      const canPopulateForeignNow = canPopulateInSegment && !mutatedExecHijackEnv && !mutatedIfs;
      const valParts = sliceTokenParts(tokObj.parts, varName.length + 1);
      const valRes = expandTokenParts(valParts, vars, dynamicVars);
      if (!valRes.hasDynamic) {
        vars.set(varName, valRes.text);
        dynamicVars.delete(varName);
        if (canPopulateForeignNow) {
          const wrapperSpec = validateSafeForeignExecWrapperTokens(valRes.text, boundaryRoot, homeDir, curCwd);
          if (wrapperSpec) {
            safeForeignExecVars.set(varName, wrapperSpec);
          }
        }
      } else {
        vars.delete(varName);
        dynamicVars.add(varName);
        if (canPopulateForeignNow && valParts.length === 1 && valParts[0]!.kind === "expand") {
          const substText = valParts[0]!.text;
          const wrapperSpec = classifySafeForeignExecCommandSubst(
            substText,
            vars,
            dynamicVars,
            curCwd,
            boundaryRoot,
            homeDir,
          );
          if (wrapperSpec) {
            safeForeignExecVars.set(varName, wrapperSpec);
          }
        }
      }
    }

    // Fail closed if a `case` arm or compound block reassigns a tracked variable mid-segment.
    if (segHasCaseKeyword || controlDepth > 0) {
      for (let i = assignEndIdx; i < scannedTokens.length; i++) {
        const cm = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=/.exec(scannedTokens[i]!.text);
        if (!cm) continue;
        const vn = cm[1]!;
        safeForeignExecVars.delete(vn);
        if (EXEC_HIJACK_ENV_VARS.has(vn)) {
          mutatedExecHijackEnv = true;
          safeForeignExecVars.clear();
        } else if (vn === "IFS") {
          safeForeignExecVars.clear();
        }
      }
    }

    // 1. Track cd / pushd directory changes (flag unresolved dynamic cd targets).
    // Strip balanced `$(...)` bodies first so a `cd` inside a subshell substitution never
    // mutates the outer shell's `running` cwd (`flushNestedUpTo` scans the body separately).
    // When the segment runs a remote-exec or text-output command, a `cd` in its arguments is not local.
    const segCommand = resolveWriteSegmentCommand(scannedTokens.map((tok) => tok.text));
    const segArgsAreNotLocalCode =
      segCommand !== null &&
      (Object.hasOwn(FOREIGN_EXEC_SPECS, segCommand.word) ||
        TEXT_OUTPUT_BINARIES.has(segCommand.word) ||
        (segCommand.word === "rex" && rexNamesRemoteServer(segCommand.tokens.slice(segCommand.idx + 1)))) &&
      !functionNames.has(segCommand.word) &&
      isTrustedCommandInvocation(
        segCommand.tokens[segCommand.idx]!.replace(/^[({]+/, ""),
        boundaryRoot,
        homeDir,
        curCwd,
      );
    const cdMatch = segArgsAreNotLocalCode ? null : CD_TARGET_RE.exec(stripBalancedCommandSubsts(seg.text));
    if (cdMatch) {
      const rawDest = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? "";
      const expandedDest = expandKnownVars(rawDest, vars, dynamicVars);
      if (expandedDest === "-") {
        unresolved.push({ raw: rawDest, reason: "cd - destination (OLDPWD) cannot be statically verified inside cwd" });
      } else if (DYNAMIC_EXPANSION_RE.test(expandedDest)) {
        unresolved.push({ raw: rawDest, reason: `dynamic cd/pushd target (${rawDest}) could leave cwd` });
      } else if (expandedDest) {
        const nextDir = resolve(curCwd, expandHomePath(expandedDest, homeDir));
        recordTarget(nextDir, true, false);
        if (!seg.backgrounded) {
          if (nextDir !== curCwd && mayGoOnAfterFailedCd(command, seg.start, seg.start + seg.text.length, nextDir)) {
            fallibleCds.push(segIdx);
          }
          if (scope.failedCds?.has(segIdx)) folderAfterFailure.set(seg.depth, folderAfterFailure.get(seg.depth) ?? curCwd);
          running[seg.depth] = nextDir;
        }
      }
    }

    const activeCwd = running[seg.depth]!;

    // 2. Scan file operands and redirection targets while skipping argv[0] command executables,
    //    foreign-namespace exec arguments (docker/kubectl/ssh/vm CLIs), and non-path operands.
    const hostTokens: string[] = [];
    const pendingArgs: PendingArgAction[] = [];
    const cmdTargets: Array<{
      path: string;
      isDirectoryHint: boolean;
      readExecOnly: boolean;
      allowBundledAsset: boolean;
    }> = [];
    let seenCommand = false;
    let cmdBase = "";
    let cmdSubcommand: string | null = null;
    let seenSearchPattern = false;
    let seenProgram = false;
    let seenScriptPositional = false;
    let executesExternalScript = false;
    let cmdForceMutating = false;
    let cmdHasExecHijackEnv = false;
    let uvRunScriptFlag = false;
    let foreignExecStage: ForeignExecStage | null = null;
    let foreignExecPostTargetPathFlags: ReadonlySet<string> | null = null;
    let foreignEnteredViaDoubleDash = false;
    let seenForeignTarget = false;
    let foreignTargetIsHostPath = false;
    let skippedForeignExecArgs = 0;
    let endOfOptions = false;
    let expectRedirTarget = false;
    let skipNextHeredocArg = false;
    let sawCommandWrapper = false;
    let callsUrlOnlyFunction = false;
    let callsFunction = false;
    const printedText: string[] = [];

    const flushCmdTargets = () => {
      for (const t of cmdTargets) {
        recordTarget(
          t.path,
          t.isDirectoryHint,
          cmdForceMutating ? false : t.readExecOnly,
          cmdForceMutating ? false : t.allowBundledAsset,
        );
      }
      cmdTargets.length = 0;
    };

    const resetCommandState = () => {
      flushCmdTargets();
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
      seenScriptPositional = false;
      executesExternalScript = false;
      cmdForceMutating = false;
      cmdHasExecHijackEnv = false;
      uvRunScriptFlag = false;
      foreignExecStage = null;
      foreignExecPostTargetPathFlags = null;
      foreignEnteredViaDoubleDash = false;
      seenForeignTarget = false;
      foreignTargetIsHostPath = false;
      skippedForeignExecArgs = 0;
      endOfOptions = false;
      expectRedirTarget = false;
      skipNextHeredocArg = false;
      sawCommandWrapper = false;
      callsUrlOnlyFunction = false;
      callsFunction = false;
    };

    for (const [tokIdx, tokObj] of scannedTokens.entries()) {
      // The list only names values, and every use of the variable is checked with each of them.
      if (isStaticLoopHeader) break;
      const rawTok = tokObj.text;
      // `do echo x` runs `echo`: a leading keyword is not the command.
      if (tokIdx < leadingIdx && !WORD_LIST_KEYWORDS.has(rawTok)) continue;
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
      let candidateFromPathFlag = false;
      let candidateReadExecOnly = false;
      let candidateFromExternalScriptFallback = false;
      let candidateIsScriptPositional = false;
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
          const envAssign = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(rawTok);
          if (envAssign) {
            if (EXEC_HIJACK_ENV_VARS.has(envAssign[1]!)) {
              cmdForceMutating = true;
              cmdHasExecHijackEnv = true;
            } else if (envAssign[1] === "IFS") {
              cmdHasExecHijackEnv = true;
            }
            continue;
          }
          const singleUnquotedVarMatch =
            tokObj.parts.length === 1 && tokObj.parts[0]!.kind === "expand" && tokObj.parts[0]!.unquoted
              ? /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(rawTok)
              : null;
          const dispatchVarName = singleUnquotedVarMatch
            ? (singleUnquotedVarMatch[1] ?? singleUnquotedVarMatch[2] ?? null)
            : null;
          // Behind a keyword (`do $RUN ...`) a later loop pass may see a different `$RUN`.
          const safeWrapperSpec =
            dispatchVarName && !cmdHasExecHijackEnv && leadingIdx === 0
              ? safeForeignExecVars.get(dispatchVarName)
              : undefined;
          if (safeWrapperSpec) {
            seenCommand = true;
            cmdBase = dispatchVarName!;
            foreignExecStage = safeWrapperSpec;
            continue;
          }
          if (dispatchVarName) {
            const staticMultiWord = vars.get(dispatchVarName);
            if (staticMultiWord && /\s/.test(staticMultiWord)) {
              mergeNestedScan(staticMultiWord, activeCwd, true);
            }
          }
          const unqArgv0 = stripOuterQuotes(rawTok);
          const base = unqArgv0.split("/").pop() ?? "";
          const isFunctionCall = functionNames.has(unqArgv0);
          const trustedCmd =
            !isFunctionCall && isTrustedCommandInvocation(unqArgv0, boundaryRoot, homeDir, activeCwd);
          if (trustedCmd && SHELL_WRAPPERS.has(base)) {
            if (base === "sudo") cmdForceMutating = true;
            sawCommandWrapper = true;
            continue;
          }
          // Skip argv[0] itself (e.g. `/usr/bin/python3`, `~/.local/bin/uv`, `~/.pi/agent/skills/.../tool.sh`)
          seenCommand = true;
          // `command g` skips the function, so only a direct call is known to run it.
          callsUrlOnlyFunction = !sawCommandWrapper && urlOnlyFunctions.has(rawTok);
          callsFunction = isFunctionCall;
          cmdBase = isFunctionCall ? "" : base;
          foreignExecStage = trustedCmd ? (FOREIGN_EXEC_SPECS[base] ?? null) : null;
          if (trustedCmd && base === "rex" && rexNamesRemoteServer(scannedTokens.slice(tokIdx + 1).map((t) => t.text))) {
            foreignExecStage = REX_REMOTE_SPEC;
          }
          // Local/untrusted executables (e.g. `./cat`, `./env`, `./python3`, `/tmp/cat`) must NEVER
          // inherit reader/runner readExecOnly exemptions based on basename alone (#1780).
          const expandedArgv0 = expandKnownVars(unqArgv0, vars, dynamicVars);
          const expandedBase = expandedArgv0.split("/").pop() ?? "";
          if (
            INDIRECT_VAR_MUTATION_CMDS.has(base) ||
            INDIRECT_VAR_MUTATION_CMDS.has(expandedBase) ||
            DYNAMIC_EXPANSION_RE.test(expandedArgv0)
          ) {
            safeForeignExecVars.clear();
          }
          const argv0TrustKind: "none" | "installed-skill" | "bundled-asset" =
            !DYNAMIC_EXPANSION_RE.test(expandedArgv0) &&
            !HAS_DOTDOT_SEGMENT_RE.test(expandedArgv0) &&
            looksLikePathToken(expandedArgv0)
              ? (() => {
                  const resolvedArgv0 = resolve(activeCwd, expandHomePath(expandedArgv0, homeDir));
                  const canonArgv0 = resolveCanonicalPath(resolvedArgv0, activeCwd, homeDir);
                  if (isPathInsideFolder(canonArgv0, boundaryRoot)) return "none";
                  if (isInstalledSkillPath(canonArgv0, env, homeDir, resolvedArgv0, activeCwd)) {
                    return "installed-skill";
                  }
                  if (isBundledPiConfigAssetPath(canonArgv0, env, homeDir, resolvedArgv0, activeCwd)) {
                    return "bundled-asset";
                  }
                  return "none";
                })()
              : "none";
          if (argv0TrustKind === "installed-skill") {
            executesExternalScript = true;
            seenScriptPositional = true;
          } else if (argv0TrustKind === "bundled-asset") {
            // Bundled scripts themselves may execute, but their arbitrary operands never inherit
            // external-script readExecOnly so flags like `--lockfile`/`--repo-path`/`--cwd` stay fail-closed.
            seenScriptPositional = true;
          } else if (!trustedCmd) {
            cmdForceMutating = true;
          }
          continue;
        } else if (pendingArgs.length > 0) {
          const nextAction = pendingArgs.shift()!;
          if (nextAction === "skip") continue;
          if (nextAction === "path") {
            candidate = rawTok;
            candidateFromPathFlag = true;
            candidateReadExecOnly = false;
          } else if (nextAction === "read-exec-path") {
            candidate = rawTok;
            candidateFromPathFlag = true;
            candidateReadExecOnly = !cmdForceMutating;
          } else {
            const outcome = nextAction(rawTok);
            if (outcome.kind === "skip") continue;
            if (outcome.kind === "nested-cmd") {
              mergeNestedScan(outcome.value, activeCwd, true);
              continue;
            }
            candidate = outcome.value;
            candidateFromPathFlag = true;
            candidateReadExecOnly = false;
          }
        } else if (foreignExecStage === "foreign-args") {
          // For pflag-style CLIs (kubectl/oc) entered without `--`, keep checking host-side
          // path flags (e.g. `--kubeconfig /tmp/kube`) that pflag still parses after the command.
          if (!foreignEnteredViaDoubleDash && foreignExecPostTargetPathFlags) {
            const unqPost = stripOuterQuotes(rawTok);
            if (unqPost === "--") {
              foreignEnteredViaDoubleDash = true;
              hostTokens.pop();
              skippedForeignExecArgs++;
              continue;
            }
            if (foreignExecPostTargetPathFlags.has(unqPost)) {
              pendingArgs.push("path");
              continue;
            }
            const eq = rawTok.indexOf("=");
            if (eq !== -1 && foreignExecPostTargetPathFlags.has(stripOuterQuotes(rawTok.slice(0, eq)))) {
              candidate = rawTok.slice(eq + 1);
            } else {
              hostTokens.pop();
              skippedForeignExecArgs++;
              continue;
            }
          } else {
            hostTokens.pop();
            skippedForeignExecArgs++;
            continue;
          }
        } else {
          const unqTok = stripOuterQuotes(rawTok);
          let fallthroughToGeneral = true;

          if (foreignExecStage !== null && foreignExecStage !== "other") {
            const prevStage = foreignExecStage;
            const step = stepForeignExecStage(
              prevStage,
              rawTok,
              unqTok,
              endOfOptions,
              seenForeignTarget,
              foreignTargetIsHostPath,
            );
            foreignExecStage = step.nextStage;
            if (step.nextStage === "foreign-args") {
              foreignEnteredViaDoubleDash = Boolean(step.enteredViaDoubleDash);
              foreignExecPostTargetPathFlags = prevStage.postTargetPathFlags ?? null;
            }
            if (step.action === "skip") continue;
            if (step.action === "mark-target-host-path") {
              foreignTargetIsHostPath = true;
              continue;
            }
            if (step.action === "scan-target-enter-foreign") {
              hostTokens.pop();
              candidate = step.candidate ?? null;
              candidateFromPathFlag = true;
              fallthroughToGeneral = false;
            } else if (step.action === "end-of-options") {
              endOfOptions = true;
              continue;
            } else if (step.action === "skip-target-keep-stage") {
              seenForeignTarget = true;
              hostTokens.pop();
              skippedForeignExecArgs++;
              continue;
            } else if (step.action === "skip-foreign-arg") {
              hostTokens.pop();
              skippedForeignExecArgs++;
              continue;
            } else if (step.action === "skip-next-non-path") {
              pendingArgs.push("skip");
              continue;
            } else if (step.action === "expect-host-path-next") {
              pendingArgs.push("path");
              continue;
            } else if (step.action === "expect-handled-next" && step.handler) {
              pendingArgs.push(step.handler);
              continue;
            } else if (step.action === "scan-nested-cmd" && step.nestedCmd) {
              mergeNestedScan(step.nestedCmd, activeCwd, true);
              continue;
            } else if (step.action === "scan-candidate") {
              candidate = step.candidate ?? null;
              candidateFromPathFlag = true;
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
              printedText.push(rawTok);
              continue;
            }

            if (callsUrlOnlyFunction) {
              const arg = expandTokenParts(tokObj.parts, vars, dynamicVars);
              if (
                !arg.hasDynamic &&
                !arg.expandedUnquotedGlob &&
                !tokObj.hasUnquotedGlob &&
                !/\s/.test(arg.text)
              ) {
                continue;
              }
            }

            // `uv` global options before subcommand & `uv run` fail-closed skill script classification (#1780).
            if (cmdBase === "uv" && cmdSubcommand === null) {
              if (!endOfOptions && unqTok.startsWith("-")) {
                const eq = rawTok.indexOf("=");
                if (eq !== -1) {
                  const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                  if (UV_GLOBAL_VALUE_FLAGS.has(flagName)) continue;
                  cmdForceMutating = true;
                  candidate = rawTok.slice(eq + 1);
                  candidateFromPathFlag = true;
                } else if (UV_GLOBAL_BOOL_FLAGS.has(unqTok)) {
                  continue;
                } else if (UV_GLOBAL_VALUE_FLAGS.has(unqTok)) {
                  pendingArgs.push("skip");
                  continue;
                } else {
                  cmdForceMutating = true;
                  if (UV_RUN_MUTATING_PATH_FLAGS.has(unqTok)) {
                    pendingArgs.push("path");
                  }
                  continue;
                }
              } else {
                cmdSubcommand = unqTok;
                if (cmdSubcommand === "run") {
                  continue;
                }
                // Non-`run` `uv` subcommands (`init`, `venv`, `add`, `sync`, `pip`, etc.) fail closed.
                cmdForceMutating = true;
                continue;
              }
            } else if (cmdBase === "uv" && cmdSubcommand === "run" && !seenScriptPositional) {
              if (!endOfOptions && unqTok.startsWith("-")) {
                const eq = rawTok.indexOf("=");
                if (eq !== -1) {
                  const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                  const rawVal = rawTok.slice(eq + 1);
                  if (UV_RUN_NON_PATH_VALUE_FLAGS.has(flagName)) continue;
                  if (UV_RUN_PATH_CHECK_VALUE_FLAGS.has(flagName)) {
                    const outcome = handlePathCheckNonPathValue(rawVal);
                    if (outcome.kind === "skip") continue;
                    candidate = outcome.value;
                    candidateFromPathFlag = true;
                    candidateReadExecOnly = false;
                  } else if (flagName === "--with-requirements") {
                    candidate = rawVal;
                    candidateFromPathFlag = true;
                    candidateReadExecOnly = !cmdForceMutating;
                  } else {
                    cmdForceMutating = true;
                    candidate = rawVal;
                    candidateFromPathFlag = true;
                  }
                } else if (UV_RUN_BOOL_FLAGS.has(unqTok)) {
                  if (unqTok === "-s" || unqTok === "--script" || unqTok === "--gui-script") {
                    uvRunScriptFlag = true;
                  }
                  continue;
                } else if (UV_RUN_NON_PATH_VALUE_FLAGS.has(unqTok)) {
                  pendingArgs.push("skip");
                  continue;
                } else if (UV_RUN_PATH_CHECK_VALUE_FLAGS.has(unqTok)) {
                  pendingArgs.push(handlePathCheckNonPathValue);
                  continue;
                } else if (
                  unqTok.length > 2 &&
                  unqTok[1] !== "-" &&
                  UV_RUN_PATH_CHECK_VALUE_FLAGS.has(unqTok.slice(0, 2))
                ) {
                  const attached = rawTok.startsWith(unqTok.slice(0, 2)) ? rawTok.slice(2) : unqTok.slice(2);
                  const outcome = handlePathCheckNonPathValue(attached);
                  if (outcome.kind === "skip") continue;
                  candidate = outcome.value;
                  candidateFromPathFlag = true;
                  candidateReadExecOnly = false;
                } else if (unqTok === "--with-requirements") {
                  pendingArgs.push("read-exec-path");
                  continue;
                } else {
                  // `-m`/`--module`, `--directory`, `--project`, `--with-editable`, or unknown flag: fail closed.
                  cmdForceMutating = true;
                  if (UV_RUN_MUTATING_PATH_FLAGS.has(unqTok)) {
                    pendingArgs.push("path");
                  }
                  continue;
                }
              } else {
                const expandedTarget = expandKnownVars(unqTok, vars, dynamicVars);
                const targetLooksLikePath =
                  DYNAMIC_EXPANSION_RE.test(expandedTarget) || looksLikePathToken(expandedTarget);
                if (!uvRunScriptFlag && !targetLooksLikePath && unqTok !== "-") {
                  // Bare command handoff (`uv run python3 ...`, `uv run rm ...`, `uv run cat ...`).
                  cmdBase = unqTok.split("/").pop() ?? unqTok;
                  cmdSubcommand = null;
                  endOfOptions = false;
                  seenScriptPositional = false;
                  executesExternalScript = false;
                  foreignExecStage = FOREIGN_EXEC_SPECS[cmdBase] ?? null;
                  continue;
                }
                seenScriptPositional = true;
                endOfOptions = false;
                if (unqTok === "-") continue;
                candidate = rawTok;
                candidateIsScriptPositional = true;
                candidateReadExecOnly = !cmdForceMutating;
              }
            }

            if (candidate === null) {
              // Capture first positional subcommand for multi-subcommand CLIs (`gh`/`glab`/`git`/`deno`/`bun`).
              const tracksSubcommand =
                FORGE_API_BINARIES.has(cmdBase) ||
                cmdBase === "git" ||
                cmdBase === "deno" ||
                cmdBase === "bun";
              if (tracksSubcommand && cmdSubcommand === null) {
                if (!endOfOptions && cmdBase === "git" && GIT_GLOBAL_PATH_FLAGS.has(unqTok)) {
                  pendingArgs.push("path");
                  continue;
                }
                if (endOfOptions || !unqTok.startsWith("-")) {
                  if (cmdBase === "bun" && unqTok !== "run") {
                    // `bun <script.ts>` (without `run` subcommand): fall through to script runner below.
                    cmdSubcommand = "";
                  } else {
                    cmdSubcommand = unqTok;
                    if (
                      (FORGE_API_BINARIES.has(cmdBase) && cmdSubcommand === "api") ||
                      (cmdBase === "git" && cmdSubcommand === "grep") ||
                      (cmdBase === "deno" && (cmdSubcommand === "eval" || cmdSubcommand === "run")) ||
                      (cmdBase === "bun" && cmdSubcommand === "run")
                    ) {
                      if (cmdBase === "deno" && cmdSubcommand === "eval") {
                        cmdForceMutating = true;
                      }
                      continue;
                    }
                  }
                }
              }

              const isSearchMode =
                SEARCH_PATTERN_BINARIES.has(cmdBase) || (cmdBase === "git" && cmdSubcommand === "grep");

              if (isSearchMode) {
                const isSafeSearchReader = SAFE_READ_BINARIES.has(cmdBase);
                // Fail closed on symlink-following or ripgrep preprocessor flags (`rg --pre`/`--pre-glob`/`-L`/`--follow`,
                // `grep -R`/`--dereference-recursive`).
                if (!endOfOptions && unqTok.startsWith("-")) {
                  if (
                    cmdBase === "rg" &&
                    (unqTok === "--pre" ||
                      unqTok.startsWith("--pre=") ||
                      unqTok === "--pre-glob" ||
                      unqTok.startsWith("--pre-glob=") ||
                      unqTok === "-L" ||
                      unqTok === "--follow" ||
                      (/^-[a-zA-Z]+$/.test(unqTok) && unqTok.includes("L")))
                  ) {
                    cmdForceMutating = true;
                    if (unqTok === "--pre" || unqTok === "--pre-glob") {
                      pendingArgs.push(handlePathCheckNonPathValue);
                      continue;
                    }
                    if (unqTok.startsWith("--pre=") || unqTok.startsWith("--pre-glob=")) {
                      const outcome = handlePathCheckNonPathValue(rawTok.slice(rawTok.indexOf("=") + 1));
                      if (outcome.kind === "skip") continue;
                      candidate = outcome.value;
                      candidateFromPathFlag = true;
                      candidateReadExecOnly = false;
                    } else {
                      continue;
                    }
                  } else if (
                    (cmdBase === "grep" || cmdBase === "egrep" || cmdBase === "fgrep") &&
                    (unqTok === "-R" ||
                      unqTok === "--dereference-recursive" ||
                      (/^-[a-zA-Z]+$/.test(unqTok) && unqTok.includes("R")))
                  ) {
                    cmdForceMutating = true;
                    continue;
                  }
                }
                if (candidate !== null) {
                  // Preprocessor path candidate already extracted above.
                } else if (!endOfOptions && (unqTok === "-e" || unqTok === "--regexp")) {
                  seenSearchPattern = true;
                  pendingArgs.push("skip");
                  continue;
                } else if (!endOfOptions && (/^-e./.test(unqTok) || unqTok.startsWith("--regexp="))) {
                  seenSearchPattern = true;
                  continue;
                } else if (!endOfOptions && (unqTok === "-f" || unqTok === "--file")) {
                  seenSearchPattern = true;
                  pendingArgs.push(isSafeSearchReader ? "read-exec-path" : "path");
                  continue;
                } else if (!endOfOptions && SEARCH_NON_PATH_VALUE_FLAGS.has(unqTok)) {
                  pendingArgs.push("skip");
                  continue;
                } else if (!endOfOptions && rawTok.startsWith("-")) {
                  const eq = rawTok.indexOf("=");
                  if (eq === -1) continue;
                  const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                  if (flagName === "-f" || flagName === "--file") seenSearchPattern = true;
                  if (SEARCH_NON_PATH_VALUE_FLAGS.has(flagName)) continue;
                  candidate = rawTok.slice(eq + 1);
                  candidateReadExecOnly = isSafeSearchReader && !cmdForceMutating;
                } else if (!seenSearchPattern) {
                  // First positional operand of rg/grep/egrep/fgrep/git grep is the search pattern, not a path
                  seenSearchPattern = true;
                  continue;
                } else {
                  candidate = rawTok;
                  candidateReadExecOnly = isSafeSearchReader && !cmdForceMutating;
                }
              } else if (PROGRAM_FIRST_BINARIES.has(cmdBase)) {
                const isSafeProgramReader = SAFE_READ_BINARIES.has(cmdBase);
                if (!endOfOptions && unqTok.startsWith("-")) {
                  if (
                    PROGRAM_FILE_FLAGS.has(unqTok) ||
                    (SED_BINARIES.has(cmdBase) && /^-[a-zA-Z]*f$/.test(unqTok))
                  ) {
                    seenProgram = true;
                    pendingArgs.push(isSafeProgramReader ? "read-exec-path" : "path");
                    continue;
                  }
                  const sedAttachedF = SED_BINARIES.has(cmdBase) ? /^-[a-zA-Z]*f(.+)$/.exec(unqTok) : null;
                  if (sedAttachedF) {
                    seenProgram = true;
                    const attached = sedAttachedF[1]!;
                    candidate = attached.startsWith("=") ? attached.slice(1) : attached;
                  } else if (unqTok.startsWith("-f") && unqTok.length > 2) {
                    seenProgram = true;
                    const attached = rawTok.startsWith("-f") ? rawTok.slice(2) : unqTok.slice(2);
                    candidate = attached.startsWith("=") ? attached.slice(1) : attached;
                    candidateReadExecOnly = isSafeProgramReader && !cmdForceMutating;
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
                  } else if (AWK_BINARIES.has(cmdBase) && AWK_EXTRA_PATH_FLAGS.has(unqTok)) {
                    pendingArgs.push("path");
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
                  } else if (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_PATH_FLAGS.has(unqTok)) {
                    pendingArgs.push(isSafeProgramReader ? "read-exec-path" : "path");
                    continue;
                  } else if (JQ_YQ_BINARIES.has(cmdBase) && unqTok.startsWith("-L") && unqTok.length > 2) {
                    const attached = rawTok.startsWith("-L") ? rawTok.slice(2) : unqTok.slice(2);
                    candidate = attached.startsWith("=") ? attached.slice(1) : attached;
                    candidateReadExecOnly = isSafeProgramReader && !cmdForceMutating;
                  } else if (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_PAIR_NON_PATH_FLAGS.has(unqTok)) {
                    pendingArgs.push("skip", "skip");
                    continue;
                  } else if (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_PAIR_FILE_FLAGS.has(unqTok)) {
                    pendingArgs.push("skip", isSafeProgramReader ? "read-exec-path" : "path");
                    continue;
                  } else if (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_NON_PATH_FLAGS.has(unqTok)) {
                    pendingArgs.push("skip");
                    continue;
                  } else {
                    const eq = rawTok.indexOf("=");
                    if (eq === -1) {
                      const isKnownBool =
                        (SED_BINARIES.has(cmdBase) &&
                          (SED_BOOL_FLAGS.has(unqTok) || isKnownBoolShortCluster(unqTok, SED_BOOL_SHORT_CHARS))) ||
                        (AWK_BINARIES.has(cmdBase) && AWK_BOOL_FLAGS.has(unqTok)) ||
                        (JQ_YQ_BINARIES.has(cmdBase) &&
                          (JQ_YQ_BOOL_FLAGS.has(unqTok) || isKnownBoolShortCluster(unqTok, JQ_YQ_BOOL_SHORT_CHARS)));
                      // Fail closed: an unrecognized option without `=` could take a host path argument,
                      // so do not discard the next token as the program/filter.
                      if (!isKnownBool) {
                        seenProgram = true;
                        cmdForceMutating = true;
                      }
                      continue;
                    }
                    const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                    if (PROGRAM_FILE_FLAGS.has(flagName)) {
                      seenProgram = true;
                      candidate = rawTok.slice(eq + 1);
                      candidateReadExecOnly = isSafeProgramReader && !cmdForceMutating;
                    } else if (
                      (AWK_BINARIES.has(cmdBase) && AWK_NON_PATH_FLAGS.has(flagName)) ||
                      (JQ_YQ_BINARIES.has(cmdBase) && JQ_YQ_NON_PATH_FLAGS.has(flagName))
                    ) {
                      continue;
                    } else {
                      candidate = rawTok.slice(eq + 1);
                      candidateReadExecOnly = false;
                    }
                  }
                } else if (!seenProgram) {
                  seenProgram = true;
                  continue;
                } else {
                  candidate = rawTok;
                  candidateReadExecOnly = isSafeProgramReader && !cmdForceMutating;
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
              } else if (SCRIPT_RUNNER_SPECS[cmdBase] && !seenScriptPositional) {
                const runnerSpec = SCRIPT_RUNNER_SPECS[cmdBase]!;
                const subcommandOk =
                  !runnerSpec.requiredSubcommand || cmdSubcommand === runnerSpec.requiredSubcommand;
                const inlineFlags = INLINE_CODE_FLAGS[cmdBase];

                if (cmdBase === "deno" && cmdSubcommand === "eval") {
                  cmdForceMutating = true;
                  if (!seenProgram && (endOfOptions || !unqTok.startsWith("-"))) {
                    seenProgram = true;
                    continue;
                  }
                  candidate = rawTok;
                } else if (!endOfOptions && unqTok.startsWith("-") && unqTok !== "-") {
                  // Check inline-code / disallowed flags first (preserving #1746 inline code skip while forcing fail-closed).
                  const isInlineCodeFlag = Boolean(
                    inlineFlags &&
                      (inlineFlags.has(unqTok) ||
                        ((cmdBase === "perl" || cmdBase === "ruby") && /^-[a-zA-Z]*[eE]$/.test(unqTok))),
                  );
                  const isAttachedInlineCodeFlag = Boolean(
                    inlineFlags && unqTok.length > 2 && unqTok[1] !== "-" && inlineFlags.has(unqTok.slice(0, 2)),
                  );
                  const isDisallowed =
                    isInlineCodeFlag ||
                    isAttachedInlineCodeFlag ||
                    Boolean(runnerSpec.disallowedFlags?.has(unqTok)) ||
                    hasDisallowedShortChar(unqTok, runnerSpec.disallowedShortChars);
                  if (isDisallowed) {
                    cmdForceMutating = true;
                    if (isInlineCodeFlag) {
                      pendingArgs.push("skip");
                    }
                    continue;
                  }
                  if (runnerSpec.valueFlags?.has(unqTok)) {
                    pendingArgs.push(handlePathCheckNonPathValue);
                    continue;
                  }
                  if (
                    unqTok.length > 2 &&
                    unqTok[1] !== "-" &&
                    runnerSpec.attachedValueShortFlags?.has(unqTok.slice(0, 2))
                  ) {
                    const attached = rawTok.startsWith(unqTok.slice(0, 2)) ? rawTok.slice(2) : unqTok.slice(2);
                    const outcome = handlePathCheckNonPathValue(attached);
                    if (outcome.kind === "skip") continue;
                    candidate = outcome.value;
                    candidateFromPathFlag = true;
                    candidateReadExecOnly = false;
                  } else if (
                    runnerSpec.boolFlags?.has(unqTok) ||
                    isKnownBoolShortCluster(unqTok, runnerSpec.boolShortChars) ||
                    (runnerSpec.allowPrefix && unqTok.startsWith(runnerSpec.allowPrefix) && !unqTok.includes("="))
                  ) {
                    continue;
                  } else {
                    const eq = rawTok.indexOf("=");
                    if (eq !== -1) {
                      const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                      const rawVal = rawTok.slice(eq + 1);
                      if (runnerSpec.disallowedFlags?.has(flagName)) {
                        cmdForceMutating = true;
                        continue;
                      }
                      if (
                        runnerSpec.valueFlags?.has(flagName) ||
                        (runnerSpec.allowPrefix && flagName.startsWith(runnerSpec.allowPrefix))
                      ) {
                        const outcome = handlePathCheckNonPathValue(rawVal);
                        if (outcome.kind === "skip") continue;
                        candidate = outcome.value;
                        candidateFromPathFlag = true;
                        candidateReadExecOnly = false;
                      } else {
                        cmdForceMutating = true;
                        candidate = rawVal;
                      }
                    } else {
                      // Unrecognized option before script positional: fail closed.
                      cmdForceMutating = true;
                      continue;
                    }
                  }
                } else {
                  seenScriptPositional = true;
                  endOfOptions = false;
                  if (unqTok === "-") continue;
                  candidate = rawTok;
                  candidateIsScriptPositional = true;
                  candidateReadExecOnly = subcommandOk && !cmdForceMutating;
                }
              } else {
                // Inline-code interpreter flags for non-runner interpreters (`lua -e`, `php -r`, etc.)
                const inlineFlags = INLINE_CODE_FLAGS[cmdBase];
                if (!endOfOptions && inlineFlags && unqTok.startsWith("-")) {
                  if (
                    inlineFlags.has(unqTok) ||
                    ((cmdBase === "perl" || cmdBase === "ruby") && /^-[a-zA-Z]*[eE]$/.test(unqTok))
                  ) {
                    cmdForceMutating = true;
                    pendingArgs.push("skip");
                    continue;
                  }
                  if (unqTok.length > 2 && unqTok[1] !== "-" && inlineFlags.has(unqTok.slice(0, 2))) {
                    cmdForceMutating = true;
                    continue;
                  }
                }
                // `find` uses `-o`/`-or` as boolean OR (never `--output`), plus mutating/dereference/file-list actions.
                if (cmdBase === "find") {
                  if (unqTok === "-o" || unqTok === "-or") {
                    continue;
                  }
                  if (unqTok.startsWith("-files0-from=") || unqTok.startsWith("--files0-from=")) {
                    cmdForceMutating = true;
                    candidate = rawTok.slice(rawTok.indexOf("=") + 1);
                    candidateFromPathFlag = true;
                    candidateReadExecOnly = false;
                  } else if (
                    FIND_MUTATING_FLAGS.has(unqTok) ||
                    unqTok === "-L" ||
                    unqTok === "-H" ||
                    (/^-[a-zA-Z]+$/.test(unqTok) && /[LH]/.test(unqTok))
                  ) {
                    cmdForceMutating = true;
                    continue;
                  }
                }
                // Dereference & file-list flags on safe read utilities must fail closed (#1780).
                if (candidate === null && !endOfOptions && unqTok.startsWith("-") && SAFE_READ_BINARIES.has(cmdBase)) {
                  const isDereferenceFlag =
                    (cmdBase === "ls" || cmdBase === "stat" || cmdBase === "file" || cmdBase === "diff") &&
                    (unqTok === "-L" ||
                      unqTok === "-H" ||
                      unqTok === "--dereference" ||
                      unqTok === "--dereference-command-line" ||
                      unqTok === "--dereference-command-line-symlink-to-dir" ||
                      unqTok === "--follow" ||
                      (/^-[a-zA-Z]+$/.test(unqTok) && /[LH]/.test(unqTok)));
                  const isRecursiveDiff =
                    cmdBase === "diff" &&
                    (unqTok === "-r" || unqTok === "--recursive" || (/^-[a-zA-Z]+$/.test(unqTok) && unqTok.includes("r")));
                  const isFileListFlag =
                    (cmdBase === "file" &&
                      (unqTok === "-f" ||
                        unqTok === "--files-from" ||
                        unqTok.startsWith("--files-from=") ||
                        (unqTok.startsWith("-f") && unqTok.length > 2) ||
                        (/^-[a-zA-Z]+$/.test(unqTok) && unqTok.includes("f")))) ||
                    (cmdBase === "wc" && (unqTok === "--files0-from" || unqTok.startsWith("--files0-from="))) ||
                    ((cmdBase === "md5sum" || cmdBase === "sha256sum" || cmdBase === "shasum") &&
                      (unqTok === "-c" || unqTok === "--check" || (/^-[a-zA-Z]+$/.test(unqTok) && unqTok.includes("c"))));
                  if (isDereferenceFlag || isRecursiveDiff || isFileListFlag) {
                    cmdForceMutating = true;
                    if (unqTok === "-f" || unqTok === "--files-from" || unqTok === "--files0-from") {
                      pendingArgs.push("path");
                      continue;
                    }
                    if (unqTok.startsWith("--files-from=") || unqTok.startsWith("--files0-from=")) {
                      candidate = rawTok.slice(rawTok.indexOf("=") + 1);
                      candidateFromPathFlag = true;
                      candidateReadExecOnly = false;
                    } else if (cmdBase === "file" && unqTok.startsWith("-f") && unqTok.length > 2) {
                      candidate = rawTok.startsWith("-f") ? rawTok.slice(2) : unqTok.slice(2);
                      candidateFromPathFlag = true;
                      candidateReadExecOnly = false;
                    } else {
                      continue;
                    }
                  }
                }
                if (candidate !== null) {
                  // Candidate already extracted above with fail-closed `candidateReadExecOnly = false`.
                } else if (cmdBase === "dd" && /^(?:if|of)=.+$/.test(unqTok)) {
                  candidate = rawTok.slice(rawTok.indexOf("=") + 1);
                  candidateFromPathFlag = true;
                  candidateReadExecOnly = false;
                } else {
                  // `git rev-parse --resolve-git-dir` / `--git-path` take filesystem paths, not refs.
                  if (
                    !endOfOptions &&
                    cmdBase === "git" &&
                    cmdSubcommand === "rev-parse" &&
                    GIT_REV_PARSE_PATH_FLAGS.has(unqTok)
                  ) {
                    pendingArgs.push("path");
                    continue;
                  }
                  // Subcommand-scoped git text/search flags (`commit -m`, `log -S/-G/--grep` — NOT `commit -S` signing!)
                  const isGitMsgFlag =
                    cmdBase === "git" && GIT_MESSAGE_SUBCOMMANDS.has(cmdSubcommand ?? "") && unqTok === "-m";
                  const isGitPickaxeFlag =
                    cmdBase === "git" && GIT_PICKAXE_SUBCOMMANDS.has(cmdSubcommand ?? "") && GIT_PICKAXE_FLAGS.has(unqTok);
                  // Skip free-form prose & search-pattern flags (`--body "/verified cancel"`, `git log -S "/api"`).
                  if (
                    !endOfOptions &&
                    (GENERAL_TEXT_VALUE_FLAGS.has(unqTok) ||
                      CMD_TEXT_VALUE_FLAGS[cmdBase]?.has(unqTok) ||
                      isGitMsgFlag ||
                      isGitPickaxeFlag)
                  ) {
                    pendingArgs.push("skip");
                    continue;
                  }
                  if (
                    !endOfOptions &&
                    cmdBase === "git" &&
                    ((GIT_MESSAGE_SUBCOMMANDS.has(cmdSubcommand ?? "") && /^-m.+/.test(unqTok)) ||
                      (GIT_PICKAXE_SUBCOMMANDS.has(cmdSubcommand ?? "") && /^-[SG].+/.test(unqTok)))
                  ) {
                    continue;
                  }
                  // Fail-closed on write/output flags (`-o`, `--output`, `--dest`, etc.) even after `--`.
                  if (WRITE_TARGET_FLAGS.has(unqTok)) {
                    pendingArgs.push("path");
                    continue;
                  }
                  if (unqTok.startsWith("-o") && unqTok.length > 2 && unqTok[1] !== "-") {
                    candidate = rawTok.startsWith("-o") ? rawTok.slice(2) : unqTok.slice(2);
                    candidateFromPathFlag = true;
                    candidateReadExecOnly = false;
                  } else if (rawTok.startsWith("-") && rawTok.includes("=")) {
                    const eq = rawTok.indexOf("=");
                    const flagName = stripOuterQuotes(rawTok.slice(0, eq));
                    if (
                      !endOfOptions &&
                      (GENERAL_TEXT_VALUE_FLAGS.has(flagName) ||
                        CMD_TEXT_VALUE_FLAGS[cmdBase]?.has(flagName) ||
                        (cmdBase === "git" &&
                          GIT_PICKAXE_SUBCOMMANDS.has(cmdSubcommand ?? "") &&
                          GIT_PICKAXE_FLAGS.has(flagName)))
                    ) {
                      continue;
                    }
                    candidate = rawTok.slice(eq + 1);
                    if (
                      cmdBase === "git" &&
                      cmdSubcommand === "rev-parse" &&
                      GIT_REV_PARSE_PATH_FLAGS.has(flagName)
                    ) {
                      candidateFromPathFlag = true;
                    }
                    const isWriteFlag = WRITE_TARGET_FLAGS.has(flagName);
                    const isSafeReader = SAFE_READ_BINARIES.has(cmdBase);
                    candidateReadExecOnly =
                      !isWriteFlag && !cmdForceMutating && (isSafeReader || executesExternalScript);
                    candidateFromExternalScriptFallback = !isSafeReader && executesExternalScript;
                  } else if (!endOfOptions && rawTok.startsWith("-")) {
                    // The name can still run the external command (`command git`, a function defined later
                    // or never), so the path in `-C/etc` counts.
                    const attached = callsFunction ? /^-[A-Za-z]((?:~|\/|\.\.?(?:\/|$)).*)$/s.exec(unqTok) : null;
                    if (!attached) continue;
                    candidate = attached[1]!;
                  } else {
                    candidate = rawTok;
                    const isSafeReader = SAFE_READ_BINARIES.has(cmdBase);
                    candidateReadExecOnly = !cmdForceMutating && (isSafeReader || executesExternalScript);
                    candidateFromExternalScriptFallback = !isSafeReader && executesExternalScript;
                  }
                }
              }
            }
          }
        }
      }

      if (!candidate) continue;
      if (isRedirect) candidateReadExecOnly = false;
      const unquoted = stripOuterQuotes(candidate);
      const candidateParts: TokenPart[] =
        candidate === rawTok
          ? tokObj.parts
          : rawTok.endsWith(candidate)
            ? sliceTokenParts(tokObj.parts, tokObj.text.length - candidate.length)
            : [{ kind: "expand", text: unquoted, unquoted: true }];
      let effectiveParts = candidateParts;
      let expandedRes = expandTokenParts(effectiveParts, vars, dynamicVars);

      // Evaluate pure in-cwd `$(basename ...)` substitutions to their exact static filename so
      // local reads like `cat $(basename ./README.md)` are checked as bare filenames (including
      // bare-symlink checks) rather than failing on slashes inside the substitution body.
      if (expandedRes.hasDynamic && !isRedirect) {
        const subRes = replaceSafeCommandSubstsInParts(
          effectiveParts,
          vars,
          dynamicVars,
          activeCwd,
          boundaryRoot,
          homeDir,
        );
        if (subRes.replaced) {
          effectiveParts = subRes.parts;
          expandedRes = expandTokenParts(effectiveParts, vars, dynamicVars);
        }
      }

      // Dynamic redirect targets (`> "$OUTSIDE"`) or path-shaped dynamic expansions (`$OUTSIDE/file`,
      // `/tmp/$NAME`, `cat "$(echo /etc/hosts)"`) cannot be statically verified inside cwd — surface
      // as unresolved (#1732). Only non-path-flag operands of git ref-only plumbing subcommands
      // (e.g. `git merge-base`, `git rev-parse`) collapse `$(...)` bodies since their operands are
      // git refs/SHAs, not host files.
      if (expandedRes.hasDynamic) {
        let shapeToCheck = expandedRes.text;
        if (
          !isRedirect &&
          !candidateFromPathFlag &&
          cmdBase === "git" &&
          GIT_REF_ONLY_SUBCOMMANDS.has(cmdSubcommand ?? "")
        ) {
          for (let prev = ""; prev !== shapeToCheck; ) {
            prev = shapeToCheck;
            shapeToCheck = shapeToCheck.replace(/\$\([^()]*\)/g, "$()");
          }
        }
        if (isRedirect || looksLikePathToken(shapeToCheck)) {
          unresolved.push({ raw: unquoted, reason: `dynamic path or redirect target (${unquoted}) cannot be statically verified inside cwd` });
        }
        continue;
      }

      const varExpanded = expandedRes.text;

      if (isRedirect && BASH_SOCKET_RE.test(varExpanded)) continue;

      if (!looksLikePathToken(varExpanded)) {
        // Even a bare filename without `/` (e.g. `cat escape_link`) may be a symlink in `activeCwd`
        // pointing outside `boundaryRoot` — check `lstatSync` when the bare entry exists (#1732).
        const barePath = resolve(activeCwd, varExpanded);
        try {
          if (lstatSync(barePath).isSymbolicLink()) {
            const canon = resolveCanonicalPath(barePath, activeCwd, homeDir);
            if (!SAFE_DEV_PATH_RE.test(canon) && !isPathInsideFolder(canon, boundaryRoot)) {
              cmdTargets.push({ path: barePath, isDirectoryHint: false, readExecOnly: false, allowBundledAsset: false });
            }
          }
        } catch {
          /* not an existing symlink */
        }
        continue;
      }

      const hasDotDot = HAS_DOTDOT_SEGMENT_RE.test(varExpanded);
      const hasGlob = tokObj.hasUnquotedGlob || expandedRes.expandedUnquotedGlob;
      if (hasDotDot || hasGlob) {
        // Parent `..` segments (which can escape across symlink ancestors) and unquoted
        // shell wildcards — including wildcards introduced via unquoted variable expansion —
        // never get readExecOnly (#1780).
        const isPiGlob =
          !hasDotDot &&
          everyMatch(varExpanded, activeCwd, homeDir, (path) => {
            const lexical = resolve(activeCwd, expandHomePath(path, homeDir));
            return isReadOnlyPiInternalPath(
              resolveCanonicalPath(lexical, activeCwd, homeDir), env, homeDir, lexical, sessionCwd,
            );
          });
        if (!isPiGlob) candidateReadExecOnly = false;
      }

      const resolvedPath = hasDotDot
        ? resolvePathThroughSymlinks(varExpanded, activeCwd, homeDir)
        : resolve(activeCwd, expandHomePath(varExpanded, homeDir));
      const canon = resolveCanonicalPath(resolvedPath, activeCwd, homeDir);
      if (SAFE_DEV_PATH_RE.test(canon)) continue;
      if (isPathInsideFolder(canon, boundaryRoot)) continue;
      if (hasDotDot && hasGlob && isWritablePiPath(resolvedPath, sessionCwd, env, homeDir)) {
        // `skills/*/../x` can leave through a linked skill folder, which the resolved path no longer shows.
        unresolved.push({ raw: varExpanded.slice(0, 80), reason: "a wildcard together with `..` cannot be checked" });
        continue;
      }
      if (
        candidateIsScriptPositional &&
        candidateReadExecOnly &&
        isInstalledSkillPath(canon, env, homeDir, resolvedPath, activeCwd)
      ) {
        executesExternalScript = true;
      }
      cmdTargets.push({
        path: resolvedPath,
        isDirectoryHint: false,
        readExecOnly: candidateReadExecOnly,
        allowBundledAsset: candidateReadExecOnly && !candidateFromExternalScriptFallback,
      });
    }

    flushCmdTargets();

    if (skippedForeignExecArgs > 0) {
      defaultLog.debug("scan_bash_foreign_exec_args_skipped", {
        cmd: cmdBase,
        skippedArgs: skippedForeignExecArgs,
      });
    }

    // 3. Recursively inspect host-level nested `bash -c` / `sh -c` scripts (fail-closed: never exempt skill paths)
    for (const { shell, body } of extractNestedShellBodies(hostTokens)) {
      mergeShellBody(shell, body, activeCwd);
    }

    // Printed text that something else runs or reads back may hold code or file names, so check every
    // word as an operand. `$(...)` and `read` count only for text printed behind a keyword (`do echo`).
    const isInCompound = controlDepth > 0 || seg.depth > 0 || segHasControlKeyword;
    const readsStdinIntoVars = (segText: string): boolean =>
      /^(?:read|mapfile|readarray)$/.test(resolveWriteSegmentCommand(tokenize(segText))?.word ?? "");
    if (
      printedText.length > 0 &&
      (isPrintedTextPipedTo(runsStdinAsCode, segIdx, isInCompound) ||
        (leadingIdx > 0 && (scope.isOutputCaptured || isPrintedTextPipedTo(readsStdinIntoVars, segIdx, isInCompound))))
    ) {
      const text = printedText.join(" ").replace(/\\[nrtvf]/g, " ");
      if (/\\(?:[0-7]{2,}|[xuU][0-9A-Fa-f])/.test(text)) {
        unresolved.push({ raw: text.slice(0, 80), reason: "escaped text passed to another command cannot be statically verified" });
      }
      mergeShellBody("sh", `: ${text}`, activeCwd);
    }

    // 4. Flush command substitutions and heredocs belonging to this segment with its exact cwd & vars
    flushNestedUpTo(seg.start + seg.text.length, activeCwd);
  }

  // Flush any trailing substitutions/heredocs (e.g. at EOF) using the final top-level cwd.
  flushNestedUpTo(command.length, running[0]!);

  // Scan again for each `cd` that may fail, so that a relative path is checked from the folder before it too.
  if (!scope.failedCds && fallibleCds.some((idx) => idx < segments.length - 1)) {
    const combos: number[][] =
      fallibleCds.length > MAX_COMBINED_FAILED_CDS
        ? [fallibleCds, ...fallibleCds.map((idx) => [idx])]
        : fallibleCds.reduce<number[][]>((sets, idx) => [...sets, ...sets.map((set) => [...set, idx])], [[]]).slice(1);
    for (const failed of combos) {
      if (passBudget.left-- <= 0) {
        unresolved.push({ raw: command.slice(0, 80), reason: "too many nested cd commands that may fail" });
        break;
      }
      const pass = scanBashOutsideCwdTargets(
        rawCommand, sessionCwd, boundaryRoot, homeDir, env, parentVars, depth, parentDynamicVars, parentSafeForeignExecVars,
        { ...scope, passBudget, failedCds: new Set(failed) },
      );
      for (const t of pass.targets) recordTarget(t.path, t.isDirectoryHint, t.readExecOnly, t.allowBundledAsset);
      for (const u of pass.unresolved) if (!unresolved.some((known) => known.reason === u.reason)) unresolved.push(u);
    }
  }

  const targets: BashBoundaryTarget[] = [];
  for (const [path, meta] of targetMap) {
    if (meta.isDirectoryHint) {
      const canon = resolveCanonicalPath(path, sessionCwd, homeDir);
      if (isPathInsideFolder(canon, boundaryRoot) || SAFE_DEV_PATH_RE.test(canon)) {
        continue;
      }
    }
    targets.push({
      path,
      isDirectoryHint: meta.isDirectoryHint,
      readExecOnly: meta.readExecOnly,
      allowBundledAsset: meta.allowBundledAsset,
    });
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
  log: Logger,
  loadedSkillPins?: readonly LoadedSkillFilePin[],
  onMatchedLoadedSkillPin?: (pin: LoadedSkillFilePin) => void,
): { outside: OutsideTarget[]; unresolved: Array<{ raw: string; reason: string }> } {
  const outside: OutsideTarget[] = [];
  const unresolved: Array<{ raw: string; reason: string }> = [];

  const checkPath = (
    rawPath: string,
    isDirectoryHint: boolean,
    readExemption: "none" | "pi-internal" | "installed-skill" | "installed-skill-or-bundled",
    command = "",
  ) => {
    const clean = normalizeToolPath(rawPath);
    if (!clean) return;
    // Native Pi tools (`read`/`write`/`edit`/`ls`/`grep`/`find`) resolve paths lexically via
    // Node's `path.resolve()`, whereas `bash` targets are already resolved in kernel order by
    // `scanBashOutsideCwdTargets()`. Always check the lexical destination against `boundaryRoot`
    // so an outside symlink pointing back into `cwd` cannot hide an outside lexical path, and
    // in-boundary lexical reads are not falsely blocked (#1780).
    const canon = resolveCanonicalPath(clean, cwd, homeDir);
    if (isPathInsideFolder(canon, boundaryRoot)) return;
    const escapingSymlink = findEscapingSymlinkInCwd(clean, cwd, boundaryRoot, homeDir);
    if (isAllowedByOutsideAllowlists(canon, escapingSymlink, allowlists, cwd, boundaryRoot, homeDir)) return;
    const kernelPath = HAS_DOTDOT_SEGMENT_RE.test(clean)
      ? resolvePathThroughSymlinks(clean, cwd, homeDir)
      : null;
    const kernelCanon = kernelPath !== null ? resolveCanonicalPath(kernelPath, cwd, homeDir) : null;
    if (
      isWritablePiPath(clean, cwd, env, homeDir, command) &&
      (kernelPath === null || isWritablePiPath(kernelPath, cwd, env, homeDir, command))
    ) {
      log.debug("cwd_boundary_pi_path_allowed", { tool: toolName, target: canon });
      return;
    }
    if (
      readExemption === "pi-internal" &&
      isReadOnlyPiInternalPath(canon, env, homeDir, clean, cwd, loadedSkillPins, onMatchedLoadedSkillPin) &&
      (kernelCanon === null ||
        kernelCanon === canon ||
        isReadOnlyPiInternalPath(kernelCanon, env, homeDir, kernelPath ?? undefined, cwd))
    ) {
      return;
    }
    if (readExemption === "installed-skill" || readExemption === "installed-skill-or-bundled") {
      const includeBundled = readExemption === "installed-skill-or-bundled";
      const isAllowedReadExec = (targetCanon: string, rawPathArg?: string) =>
        isInstalledSkillPath(targetCanon, env, homeDir, rawPathArg, cwd) ||
        (includeBundled &&
          (isBundledPiConfigAssetPath(targetCanon, env, homeDir, rawPathArg, cwd) ||
            isReadOnlyPiInternalPath(targetCanon, env, homeDir, rawPathArg, cwd)));
      if (
        isAllowedReadExec(canon, clean) &&
        (kernelCanon === null || kernelCanon === canon || isAllowedReadExec(kernelCanon, kernelPath ?? undefined))
      ) {
        log.debug("cwd_boundary_installed_skill_read_exec_allowed", {
          tool: toolName,
          target: canon,
        });
        return;
      }
    }
    outside.push({ rawTarget: rawPath, canonicalTarget: canon, isDirectoryHint, escapingSymlink });
  };

  switch (toolName) {
    case "read":
      if (typeof input.path === "string") {
        for (const candidate of expandReadToolPathCandidates(input.path)) {
          checkPath(candidate, false, "pi-internal");
        }
      }
      break;
    case "write":
      if (typeof input.path === "string") checkPath(input.path, false, "none");
      break;
    case "edit":
      if (typeof input.path === "string") {
        for (const candidate of expandReadToolPathCandidates(input.path)) {
          checkPath(candidate, false, "none");
        }
      }
      break;
    case "ls":
    case "grep":
    case "find":
      if (typeof input.path === "string" && input.path.trim() !== "") {
        for (const candidate of expandReadToolPathCandidates(input.path)) {
          checkPath(candidate, true, "installed-skill-or-bundled");
        }
      }
      break;
    case "bash": {
      const cmd = typeof input.command === "string" ? input.command : "";
      if (cmd) {
        const res = scanBashOutsideCwdTargets(cmd, cwd, boundaryRoot, homeDir, env);
        for (const t of res.targets) {
          const exemption = t.readExecOnly
            ? t.allowBundledAsset
              ? "installed-skill-or-bundled"
              : "installed-skill"
            : "none";
          checkPath(t.path, t.isDirectoryHint, exemption, cmd);
        }
        unresolved.push(...res.unresolved);
      }
      break;
    }
    case "subagent": {
      if (typeof input.cwd === "string" && input.cwd.trim()) {
        checkPath(input.cwd, true, "none");
      }
      if (Array.isArray(input.tasks)) {
        for (const t of input.tasks) {
          if (t && typeof t === "object" && typeof (t as any).cwd === "string" && (t as any).cwd.trim()) {
            checkPath((t as any).cwd, true, "none");
          }
        }
      }
      if (Array.isArray(input.chain)) {
        for (const s of input.chain) {
          if (s && typeof s === "object" && typeof (s as any).cwd === "string" && (s as any).cwd.trim()) {
            checkPath((s as any).cwd, true, "none");
          }
        }
      }
      break;
    }
    case "coms_peer_spawn":
      if (typeof input.cwd === "string" && input.cwd.trim()) {
        checkPath(input.cwd, true, "none");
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
        checkPath(item, false, "none");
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

// ── Main Policy Evaluator (Explicit Stage A vs Stage B Split) ──────────────

async function evaluateCwdBoundaryTargets(
  opts: EvaluateCwdBoundaryInput,
  attributionPrefix?: { provider: string; model: string },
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
  const tag = (outcome: string): string =>
    attributionPrefix ? ` ${formatDecisionModelAttribution(attributionPrefix.provider, attributionPrefix.model, outcome)}` : "";

  const { outside, unresolved } = collectOutsideTargets(
    opts.toolName,
    opts.input,
    opts.cwd,
    boundaryRoot,
    allowlists,
    env,
    homeDir,
    log,
    opts.loadedSkillPins,
    opts.onMatchedLoadedSkillPin,
  );

  if (outside.length === 0 && unresolved.length === 0) return undefined;

  // 1. Handle unresolved dynamic bash cd targets
  if (unresolved.length > 0) {
    const first = unresolved[0]!;
    if (mode === "deny") {
      log.info("cwd_boundary_deny_unresolved", { tool: opts.toolName, raw: first.raw });
      return {
        block: true,
        reason: `⛔ Outside working directory access is denied (outside_cwd_access="deny"): ${first.reason}. Working directory: ${boundaryRoot}${tag("denied:outside_cwd")}`,
      };
    }
    if (!opts.ui) {
      log.warn("cwd_boundary_headless_deny_unresolved", { tool: opts.toolName, raw: first.raw });
      return {
        block: true,
        reason: `⛔ Outside working directory access requires interactive approval (outside_cwd_access="ask"), but no interactive UI is available: ${first.reason}${tag("denied:outside_cwd")}`,
      };
    }
    const choice = await opts.ui.select(
      `⚠️ Working-directory boundary (outside_cwd_access="ask")${tag("ask:outside_cwd")}\nTool: ${opts.toolName}\nReason: ${first.reason}\nWorking dir: ${boundaryRoot}`,
      [CWD_CHOICE_DENY, CWD_CHOICE_ALLOW_ONCE],
    );
    if (choice !== CWD_CHOICE_ALLOW_ONCE) {
      return {
        block: true,
        reason: `⛔ User denied outside working directory access for ${opts.toolName} (${first.raw}).${tag("denied:outside_cwd")}`,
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
          `Change via /pi-config-settings (outside_cwd_access) if outside access is needed.${tag("denied:outside_cwd")}`,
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
          `Tool: ${opts.toolName}\nTarget: ${target.canonicalTarget}\nWorking dir: ${boundaryRoot}${tag("denied:outside_cwd")}`,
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
        `🔒 Symlink inside cwd points outside working directory (outside_cwd_access="ask")${tag("ask:outside_cwd")}\n` +
        `Tool: ${opts.toolName}\n` +
        `Symlink: ${relLink} -> ${symlinkInfo.canonicalLinkTarget}\n` +
        `Target: ${target.canonicalTarget}\n` +
        `Working dir: ${boundaryRoot}`;

      const preferredScope: "project" | "global" = projectSettingsTrust(opts.cwd) === "untracked" ? "project" : "global";
      const canBridgePersistLink = !/[\x00-\x1f\x7f]/.test(pinnedEntry);
      let parentPersisted: SelectPersistResult | null = null;
      const choice = await opts.ui.select(title, options, {
        ...(canBridgePersistLink
          ? {
              persistAllowlist: {
                key: "outside_symlinks_cwd_allowlist",
                options: {
                  [CWD_CHOICE_ALWAYS_ALLOW_SYMLINK]: { scope: preferredScope, entry: pinnedEntry },
                },
              },
            }
          : {}),
        onPersisted: (res) => {
          parentPersisted = res;
        },
      });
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
        const persisted = parentPersisted as SelectPersistResult | null;
        if (persisted?.attempted) {
          if (!persisted.ok) {
            await opts.ui.notify?.(
              `Could not save to outside_symlinks_cwd_allowlist (${persisted.error ?? persisted.reason ?? "failed to save setting"}); allowed for this call only.`,
              "warning",
            );
          }
        } else {
          const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_symlinks_cwd_allowlist", pinnedEntry, log);
          if (!saved.ok) {
            await opts.ui.notify?.(`Could not save to outside_symlinks_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
          }
        }
        continue;
      }

      log.info("cwd_boundary_user_denied_symlink", { tool: opts.toolName, symlink: relLink });
      return {
        block: true,
        reason: `⛔ User denied outside symlink access for ${opts.toolName} (${relLink} -> ${symlinkInfo.canonicalLinkTarget}).${tag("denied:outside_cwd")}`,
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
      `🔒 Outside working directory access (outside_cwd_access="ask")${tag("ask:outside_cwd")}\n` +
      `Tool: ${opts.toolName}\n` +
      `Target: ${target.canonicalTarget}\n` +
      `Working dir: ${boundaryRoot}`;

    const preferredScope: "project" | "global" = projectSettingsTrust(opts.cwd) === "untracked" ? "project" : "global";
    const persistCwdOptions: Record<string, { scope: "project" | "global"; entry: string }> = {};
    if (!/[\x00-\x1f\x7f]/.test(target.canonicalTarget)) {
      persistCwdOptions[CWD_CHOICE_ALWAYS_ALLOW_PATH] = { scope: preferredScope, entry: target.canonicalTarget };
    }
    if (!/[\x00-\x1f\x7f]/.test(dirForGrant)) {
      persistCwdOptions[CWD_CHOICE_ALWAYS_ALLOW_DIR] = { scope: preferredScope, entry: dirForGrant };
    }
    let parentPersisted: SelectPersistResult | null = null;
    const choice = await opts.ui.select(title, options, {
      ...(Object.keys(persistCwdOptions).length > 0
        ? {
            persistAllowlist: {
              key: "outside_cwd_allowlist",
              options: persistCwdOptions,
            },
          }
        : {}),
      onPersisted: (res) => {
        parentPersisted = res;
      },
    });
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
      const persisted = parentPersisted as SelectPersistResult | null;
      if (persisted?.attempted) {
        if (!persisted.ok) {
          await opts.ui.notify?.(
            `Could not save to outside_cwd_allowlist (${persisted.error ?? persisted.reason ?? "failed to save setting"}); allowed for this call only.`,
            "warning",
          );
        }
      } else {
        const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_cwd_allowlist", target.canonicalTarget, log);
        if (!saved.ok) {
          await opts.ui.notify?.(`Could not save to outside_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
        }
      }
      continue;
    }
    if (choice === CWD_CHOICE_ALWAYS_ALLOW_DIR) {
      const persisted = parentPersisted as SelectPersistResult | null;
      if (persisted?.attempted) {
        if (!persisted.ok) {
          await opts.ui.notify?.(
            `Could not save to outside_cwd_allowlist (${persisted.error ?? persisted.reason ?? "failed to save setting"}); allowed for this call only.`,
            "warning",
          );
        }
      } else {
        const saved = addOutsideCwdAllowlistEntry(opts.cwd, "outside_cwd_allowlist", dirForGrant, log);
        if (!saved.ok) {
          await opts.ui.notify?.(`Could not save to outside_cwd_allowlist (${saved.error}); allowed for this call only.`, "warning");
        }
      }
      continue;
    }

    log.info("cwd_boundary_user_denied", { tool: opts.toolName, target: target.canonicalTarget });
    return {
      block: true,
      reason: `⛔ User denied outside working directory access for ${opts.toolName} (${target.canonicalTarget}).${tag("denied:outside_cwd")}`,
    };
  }

  return undefined;
}

/**
 * Stage-A deterministic CWD boundary evaluator for direct file/non-bash tools
 * (`read`/`write`/`edit`/`grep`/`find`/`ls`/`subagent`/`coms_peer_spawn`/`fetch_content`).
 * Uses exact OS `realpathSync`, allowlists, and session grants — never routes through the decision model.
 */
export async function evaluateCwdBoundaryStageAForFileTools(
  opts: EvaluateCwdBoundaryInput,
): Promise<CwdBoundaryDecision> {
  return evaluateCwdBoundaryTargets(opts);
}

/**
 * Stage-B static CWD boundary evaluator for `bash` tool calls.
 * Used when `decision_model_enabled` is false or as the seamless fallback when the decision model fails/times out.
 */
export async function evaluateCwdBoundaryBashStatic(
  opts: EvaluateCwdBoundaryInput,
): Promise<CwdBoundaryDecision> {
  return evaluateCwdBoundaryTargets(opts);
}

const INLINE_OR_OBFUSCATED_EXEC_RE =
  /\$\(|`|(?<![A-Za-z0-9_.-])(?:python3?(?:\.\d+)?|node|tsx|perl|ruby|php|lua|deno|bun)(?![A-Za-z0-9_.-])[^\n;|&]*(?:\s-(?:[a-zA-Z]*[ceEr]|-eval|-print)(?![A-Za-z0-9_.-])|\s-m(?![A-Za-z0-9_.-]))|(?<![A-Za-z0-9_.-])(?:ba|z|da|k)?sh\s+-[a-zA-Z]*c(?![A-Za-z0-9_.-])|(?<![A-Za-z0-9_./-])(?:eval|base64|xxd|rev|g?m?n?awk|sed)(?![A-Za-z0-9_.-])|(?<![A-Za-z0-9_.-])printf(?![A-Za-z0-9_.-])[^\n;|&]*\\x|(?:<<|\|)\s*(?:env\s+)?(?:python3?|node|tsx|perl|ruby|php|lua|(?:ba|z|da|k)?sh)(?![A-Za-z0-9_.-])/i;

const SHELL_VAR_TOKEN_RE = /\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*|\d|[@*#?!$-])/g;
const DOTDOT_TRAVERSAL_RE = /(?:^|[\s"'`=:(/<>|;&/])\.\.(?:$|[\s"'`/:;|&)])/;
const TILDE_HOME_RE = /(?:^|[\s"'`=:(/<>|;&])~(?:\/|$|[\s"'`;|&)])/;
const SAFE_DEV_NULL_PATHS = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"]);

/**
 * Strip single-quoted literal spans and escaped `\$` (which do not perform `$VAR` expansion in shell)
 * so variable-resolution checks inspect only expandable regions.
 */
function stripSingleQuotedRegions(command: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\" && !inSingle && i + 1 < command.length) {
      out += command[i + 1] === "$" ? "  " : ch + command[i + 1]!;
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += " ";
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }
    out += inSingle ? " " : ch;
  }
  return out;
}

/**
 * Strip both single-quoted and double-quoted regions (replacing interiors with spaces)
 * so top-level shell control operators (`|`, `||`, `&`, `(`, `)`) can be detected cleanly.
 */
function stripAllQuotedRegions(command: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\" && !inSingle && i + 1 < command.length) {
      out += "  ";
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += " ";
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += " ";
      continue;
    }
    out += inSingle || inDouble ? " " : ch;
  }
  return out;
}

/**
 * Return `true` when `command` either uses no shell variable expansions, or every
 * referenced simple `$VAR`/`${VAR}` is strictly guaranteed to be bound by a prior
 * top-level sequential assignment (`VAR=literal; ...` or `VAR=literal && ...`)
 * inside `command` with NO pipeline (`|`), conditional (`||`), background (`&`),
 * subshell (`(...)`), or prefix-scoped (`VAR=x cmd`) ambiguity AND
 * `scanBashOutsideCwdTargets` resolved concrete target(s) with zero unresolved
 * expansions (e.g. `FILE=/opt/data/input; cat "$FILE"` where `/opt/data` is allowlisted).
 */
function allShellVarsLocallyResolved(
  command: string,
  rawScan: ReturnType<typeof scanBashOutsideCwdTargets>,
): boolean {
  const expandable = stripSingleQuotedRegions(command);
  const referencedVars = new Set<string>();
  let sawUnsupportedVarSyntax = false;
  SHELL_VAR_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SHELL_VAR_TOKEN_RE.exec(expandable)) !== null) {
    const braced = m[1];
    const bare = m[2];
    const name = braced ?? bare ?? "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      sawUnsupportedVarSyntax = true;
      break;
    }
    referencedVars.add(name);
  }
  if (sawUnsupportedVarSyntax) return false;
  if (referencedVars.size === 0) return true;
  if (rawScan.unresolved.length > 0 || rawScan.targets.length === 0) return false;

  const cleaned = stripUnquotedShellComments(preprocessAnsiCQuotes(command));
  const unquotedOps = stripAllQuotedRegions(cleaned);
  // Reject pipelines (`|`, `||`), backgrounding (single `&`), subshells/groups (`(`, `)`, `{`, `}`)
  // whenever variable expansions are present so subshell/pipeline-scoped assignments cannot mask
  // an inherited environment variable (e.g. `FILE=inside.txt | cat "$FILE"`).
  if (/[|(){}]/.test(unquotedOps) || /(?<!&)&(?!&)/.test(unquotedOps)) {
    return false;
  }

  // Walk sequential statements strictly left-to-right; only pure standalone literal assignments
  // (no trailing command word) propagate into subsequent statements.
  const assignedVars = new Set<string>();
  for (const seg of unquotedSegments(cleaned)) {
    const segExpandable = stripSingleQuotedRegions(seg.text);
    SHELL_VAR_TOKEN_RE.lastIndex = 0;
    while ((m = SHELL_VAR_TOKEN_RE.exec(segExpandable)) !== null) {
      const name = m[1] ?? m[2] ?? "";
      if (!assignedVars.has(name)) {
        return false;
      }
    }

    const tokens = tokenize(seg.text);
    if (tokens.length === 0) continue;
    let idx = 0;
    if (tokens[0] === "export") idx = 1;
    if (idx >= tokens.length) continue;

    // A statement propagates assignments only if EVERY remaining token is `VAR=literal`.
    const newlyAssigned: string[] = [];
    let pureAssignmentStmt = true;
    for (let i = idx; i < tokens.length; i++) {
      const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tokens[i]!);
      if (!assign) {
        pureAssignmentStmt = false;
        break;
      }
      let val = assign[2]!;
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (DYNAMIC_EXPANSION_RE.test(val)) {
        pureAssignmentStmt = false;
        break;
      }
      newlyAssigned.push(assign[1]!);
    }
    if (pureAssignmentStmt) {
      for (const name of newlyAssigned) assignedVars.add(name);
    }
  }

  return true;
}

const UNQUOTED_GLOB_OR_BRACE_RE = /[*?[\]{}]/;

const LEADING_KEYWORDS_RE = /^\s*(?:(?:do|then|else|if|while|until|!|\{)\s+)*/;
const SEQ_LOOP_RE = /^\s*for\s+([A-Za-z_]\w*)\s+in\s+\$\(\s*seq(?:\s+-?\d+){1,3}\s*\)\s*$/;
/** Can turn a printed value into a path or a command, or change what `echo` or a plain assignment does. */
const VALUE_ESCAPE_RE = /[()`]|<<|\[\[|(?<![\w./-])(?:export|declare|typeset|readonly|local|set|shopt|alias|function|let|trap)(?![\w./-])/;
const SHELL_CONTROL_VAR_RE = /^(?:PATH|CDPATH|HOME|PWD|OLDPWD|IFS|ENV|BASH.*|SHELLOPTS|LD_.*|GIT_.*|TMPDIR)$/;
/** Read stdin only as data. `xargs`, `sort` and `wc` can read file names from it. */
const DATA_ONLY_PIPE_READERS = new Set(["jq", "grep", "head", "tail", "cut", "tr"]);

/**
 * Take every `$(...)` out of `command` when its output is only printed: `NAME=$(...)`, `for NAME in $(seq N)`,
 * or inside double quotes of `echo`/`printf`. A `NAME` set this way may only be used in such double quotes.
 * Returns the command without them and the commands inside them, or null when the output could become a path,
 * a command or a redirect target.
 */
function takeOutPrintedSubstitutions(
  command: string,
  env: NodeJS.ProcessEnv,
): { rest: string; inner: string[] } | null {
  if (!command.includes("$(")) return { rest: command, inner: [] };
  const cleaned = stripUnquotedShellComments(preprocessAnsiCQuotes(command));
  const inner: string[] = [];
  const printedVars = new Set<string>();
  const segments = unquotedSegments(cleaned, { preserveCommandSubstitutions: true }).map((seg) => {
    const lead = LEADING_KEYWORDS_RE.exec(seg.text)![0];
    const body = seg.text.slice(lead.length).trimEnd();
    const loop = SEQ_LOOP_RE.exec(body);
    if (loop) {
      printedVars.add(loop[1]!);
      return { start: seg.start, length: seg.text.length, lead, body: "for x in 1", prints: false };
    }
    const assign = /^([A-Za-z_]\w*)=("?)(?=\$\()/.exec(body);
    if (assign) {
      const open = assign[0].length;
      const end = findBalancedCommandSubstEnd(body, open);
      if (end !== -1 && body.slice(end + 1) === assign[2]) {
        printedVars.add(assign[1]!);
        inner.push(body.slice(open + 2, end));
        return { start: seg.start, length: seg.text.length, lead, body: "true", prints: false };
      }
    }
    return { start: seg.start, length: seg.text.length, lead, body, prints: /^(?:echo|printf)\s/.test(body) };
  });
  for (const name of printedVars) {
    if (name in env || SHELL_CONTROL_VAR_RE.test(name)) return null;
  }

  let rest = "";
  let cursor = 0;
  for (const seg of segments) {
    rest += cleaned.slice(cursor, seg.start) + seg.lead;
    cursor = seg.start + seg.length;
    const printed = seg.prints ? takeOutOfDoubleQuotes(seg.body, printedVars, inner) : seg.body;
    if (printed !== seg.body) {
      const redirects = stripAllQuotedRegions(printed).replace(/\d?>&\d|\d?>\s*\/dev\/null(?=\s|$)/g, "");
      if (/[<>]/.test(redirects) || tokenize(printed).some((tok) => tok.startsWith("-v"))) return null;
    }
    // What is left must not use a value that only printing may use.
    SHELL_VAR_TOKEN_RE.lastIndex = 0;
    for (const m of stripSingleQuotedRegions(printed).matchAll(SHELL_VAR_TOKEN_RE)) {
      const name = /^[!#]?(\w+)/.exec(m[1] ?? m[2] ?? "")?.[1];
      if (name && printedVars.has(name)) return null;
    }
    rest += printed;
  }
  rest += cleaned.slice(cursor);

  const shellOnly = stripAllQuotedRegions(rest);
  if (rest.includes("$(") || VALUE_ESCAPE_RE.test(shellOnly)) return null;
  for (const m of shellOnly.matchAll(/(?<![|>])\|(?!\|)&?\s*(\S*)/g)) {
    if (!DATA_ONLY_PIPE_READERS.has(m[1]!)) return null;
  }
  // A line break could end a comment inside the parentheses, so the closing one would be a guess.
  if (inner.some((text) => text.startsWith("(") || text.includes("\n"))) return null;
  return { rest, inner };
}

/**
 * Put the text of plain `NAME=text` assignments at the start of `command`, which always run, in place of `$NAME`, so
 * that the checks see the real path. A name that is mentioned in any other way could change, so it stays.
 */
function inlineLeadingAssignments(command: string): string {
  const dollars = (text: string): number => text.split("$").length;
  if (/\bIFS\b/.test(command) || dollars(stripSingleQuotedRegions(command)) !== dollars(command)) return command;
  const assignment = /\s*([A-Za-z_]\w*)=(?:([\w@%+:,./-]+)|"([\w @%+:,./-]+)")[ \t]*(?:;(?!;)|&&|\n)/y;
  let out = command;
  for (let m = assignment.exec(command); m; m = assignment.exec(command)) {
    const name = m[1]!;
    const mentions = command.match(new RegExp(`(?<!\\w|\\$|\\$\\{)${name}(?!\\w)`, "g")) ?? [];
    if (mentions.length !== 1 || SHELL_CONTROL_VAR_RE.test(name)) continue;
    const value = m[2] ?? m[3]!;
    out = out.replace(new RegExp(`\\$(?:\\{${name}\\}|${name}(?!\\w))`, "g"), () => value);
  }
  return out;
}

/** Replace `$(...)` and the `names` inside double quotes with `x`, and add the commands to `inner`. */
function takeOutOfDoubleQuotes(text: string, names: ReadonlySet<string>, inner: string[]): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && quote !== "'") {
      out += text.slice(i, i + 2);
      i++;
      continue;
    }
    if ((ch === '"' || ch === "'") && (quote === "" || quote === ch)) quote = quote ? "" : ch;
    if (ch === "$" && quote === '"') {
      const end = text[i + 1] === "(" ? findBalancedCommandSubstEnd(text, i) : -1;
      if (end !== -1) {
        inner.push(text.slice(i + 2, end));
        out += "x";
        i = end;
        continue;
      }
      const ref = /^\$(?:\{(\w+)(?::?-[\w .,:@%+/-]*)?\}|(\w+))/.exec(text.slice(i));
      if (ref && names.has(ref[1] ?? ref[2]!)) {
        out += "x";
        i += ref[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Deterministic Stage-A verification that every explicit path/token in `command`
 * stays strictly inside `workspace_cwd` (or Stage-A allowlists / read-only installed
 * skills) with zero `..` (except what `parentPathsStayInside` clears), zero unallowlisted outside absolute/`~` paths (including
 * option-attached paths like `-C/etc` or `--dir=/etc`), zero inline/obfuscated exec
 * (`python3 -c`, `node -e`, `bash -c`, `awk`, `sed`, `eval`, `base64`, `xxd`, `rev`),
 * zero unresolved `$VAR` expansions, and zero disallowed escaping symlinks.
 *
 * Prevents speculative classifier false positives on local workspace commands/scripts
 * like `bash ./development/deploy-all.sh`, `git status`, or `node scripts/foo.mjs`,
 * as well as allowlisted local-var commands like `FILE=/opt/data/input; cat "$FILE"`,
 * while keeping `git -C/etc`, `tar -C/etc`, `awk system(...)`, `python3 -c`, `node -e`,
 * unassigned `$VAR`, `..`, escaping symlinks, and outside paths 100% enforced by Stage B.
 * The command inside a `$(...)` that is only printed must pass the same check (#2348).
 */
function isCommandStrictlyInsideWorkspaceOrExempt(
  command: string,
  rawScan: ReturnType<typeof scanBashOutsideCwdTargets>,
  cwd: string,
  boundaryRoot: string,
  allowlists: OutsideCwdAllowlists,
  escapingSymlinks: readonly EscapingSymlinkMapEntry[],
  env: NodeJS.ProcessEnv,
  homeDir: string,
): boolean {
  if (rawScan.unresolved.length > 0) return false;
  if (
    DOTDOT_TRAVERSAL_RE.test(command) &&
    parentPathsStayInside(command, {
      cwd,
      env,
      isRealFolder: (path) => {
        try {
          // A link would make `..` mean two things: `cd` goes back the way it came, programs go to the real parent.
          accessSync(path, fsConstants.X_OK);
          return realpathSync(path) === path && statSync(path).isDirectory();
        } catch {
          return false;
        }
      },
      isInside: (path, from) => {
        if (SAFE_DEV_NULL_PATHS.has(path)) return true;
        // The resolvers trim names and expand `~`, but a quoted name reaches the program as it is.
        if (path.startsWith("~") || normalizeToolPath(path) !== path) return false;
        const real = resolvePathThroughSymlinks(path, from, homeDir);
        if (normalizeToolPath(real) !== real) return false;
        return isPathInsideFolder(resolveCanonicalPath(real, from, homeDir), boundaryRoot);
      },
    })
  ) {
    return true;
  }
  const printed = takeOutPrintedSubstitutions(inlineLeadingAssignments(command), env);
  if (!printed) return false;
  for (const inner of printed.inner) {
    const innerScan = scanBashOutsideCwdTargets(inner, cwd, boundaryRoot, homeDir);
    if (
      !isCommandStrictlyInsideWorkspaceOrExempt(
        inner, innerScan, cwd, boundaryRoot, allowlists, escapingSymlinks, env, homeDir,
      )
    ) {
      return false;
    }
  }
  command = printed.rest;
  if (INLINE_OR_OBFUSCATED_EXEC_RE.test(command)) return false;
  if (!allShellVarsLocallyResolved(command, rawScan)) return false;
  if (DOTDOT_TRAVERSAL_RE.test(command)) return false;

  const isTargetPermitted = (rawPath: string, readExecOnly: boolean, allowBundledAsset: boolean): boolean => {
    const clean = normalizeToolPath(rawPath);
    if (!clean) return true;
    if (SAFE_DEV_NULL_PATHS.has(clean)) return true;
    const canon = resolveCanonicalPath(clean, cwd, homeDir);
    if (isPathInsideFolder(canon, boundaryRoot)) return true;
    const esc = findEscapingSymlinkInCwd(clean, cwd, boundaryRoot, homeDir);
    if (isAllowedByOutsideAllowlists(canon, esc, allowlists, cwd, boundaryRoot, homeDir)) {
      return true;
    }
    if (
      readExecOnly &&
      (isInstalledSkillPath(canon, env, homeDir, clean, cwd) ||
        (allowBundledAsset &&
          (isBundledPiConfigAssetPath(canon, env, homeDir, clean, cwd) ||
            isReadOnlyPiInternalPath(canon, env, homeDir, clean, cwd))))
    ) {
      return true;
    }
    return isWritablePiPath(clean, cwd, env, homeDir, command);
  };

  // Every extracted target (if any) must stay inside workspace_cwd or Stage-A exemptions.
  if (!rawScan.targets.every((t) => isTargetPermitted(t.path, t.readExecOnly, t.allowBundledAsset))) {
    return false;
  }

  // If the command references `~`, allow ONLY when every extracted target was explicitly verified permitted
  // (e.g. `cat ~/.pi/agent/skills/gh-issues/SKILL.md`); reject bare/unextracted `~` tokens.
  if (TILDE_HOME_RE.test(command) && rawScan.targets.length === 0) {
    return false;
  }

  const checkCandidatePath = (candidate: string): boolean => {
    const trimmed = candidate.trim();
    if (!trimmed) return true;
    if (DOTDOT_TRAVERSAL_RE.test(trimmed)) return false;
    if (trimmed === "~" || trimmed.startsWith("~/")) {
      const matchedTarget = rawScan.targets.find(
        (t) => t.path === trimmed || normalizeToolPath(t.path) === normalizeToolPath(trimmed),
      );
      return isTargetPermitted(
        trimmed,
        matchedTarget?.readExecOnly ?? false,
        matchedTarget?.allowBundledAsset ?? false,
      );
    }
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      const matchedTarget = rawScan.targets.find(
        (t) => t.path === trimmed || normalizeToolPath(t.path) === normalizeToolPath(trimmed),
      );
      return isTargetPermitted(
        trimmed,
        matchedTarget?.readExecOnly ?? false,
        matchedTarget?.allowBundledAsset ?? false,
      );
    }
    if (!trimmed.startsWith("-")) {
      const esc = findEscapingSymlinkInCwd(trimmed, cwd, boundaryRoot, homeDir);
      if (esc) {
        const matchedTarget = rawScan.targets.find(
          (t) => t.path === trimmed || normalizeToolPath(t.path) === normalizeToolPath(trimmed),
        );
        return isTargetPermitted(
          trimmed,
          matchedTarget?.readExecOnly ?? false,
          matchedTarget?.allowBundledAsset ?? false,
        );
      }
    }
    return true;
  };

  // Reject any literal token containing an unallowlisted outside absolute path, option-attached
  // path (e.g. `-C/etc`, `--directory=/etc`, `-f/etc/passwd`, `-C../other`), or escaping symlink.
  const cleaned = stripUnquotedShellComments(preprocessAnsiCQuotes(command));
  for (const rawTok of tokenize(cleaned)) {
    let tok = rawTok.trim();
    if (!tok) continue;
    const redirAttached = REDIR_ATTACHED_RE.exec(tok);
    if (redirAttached && redirAttached[1]) {
      tok = redirAttached[1].trim();
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      tok = tok.slice(tok.indexOf("=") + 1).trim();
    }
    if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
      tok = tok.slice(1, -1);
    }
    if (!tok) continue;

    // Inspect option-attached paths: `--flag=/path`, `-C/etc`, `-f../secret`, `-C~/dir`, `-C./link`
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx !== -1 && eqIdx + 1 < tok.length) {
        let rhs = tok.slice(eqIdx + 1).trim();
        if ((rhs.startsWith('"') && rhs.endsWith('"')) || (rhs.startsWith("'") && rhs.endsWith("'"))) {
          rhs = rhs.slice(1, -1);
        }
        if (!checkCandidatePath(rhs)) return false;
      } else {
        const shortAttached = /^-[A-Za-z]((?:\/|~|\.).+)$/.exec(tok);
        if (shortAttached && shortAttached[1] && !checkCandidatePath(shortAttached[1])) {
          return false;
        }
      }
      continue;
    }

    if (!checkCandidatePath(tok)) return false;
  }

  // Guard against wildcard/glob expansion (`cat *`, `cat ?`, `cat [a-z]*`) matching a
  // non-read_write escaping symlink (e.g. `z -> /etc/hostname`) inside the workspace.
  const hasRestrictedEscapingSymlink = escapingSymlinks.some((sym) => sym.allowlist_mode !== "read_write");
  // A brace that stands alone groups commands (`{ a; b; }`) and never expands to file names.
  const globbable = stripAllQuotedRegions(cleaned).replace(/(?<=^|[\s;])[{}](?=[\s;]|$)/g, "");
  if (hasRestrictedEscapingSymlink && UNQUOTED_GLOB_OR_BRACE_RE.test(globbable)) {
    return false;
  }

  // Guard against any not_allowlisted escaping symlink mention or write through a read_only escaping symlink.
  for (const sym of escapingSymlinks) {
    if (!command.includes(sym.symlinkPath)) continue;
    if (sym.allowlist_mode === "not_allowlisted") return false;
    if (sym.allowlist_mode === "read_only") {
      const allReadExec = rawScan.targets.length > 0 && rawScan.targets.every((t) => t.readExecOnly);
      if (!allReadExec) return false;
    }
  }

  return true;
}

/**
 * Stage-B handler invoked when the bundled decision model flags `outside_cwd` on a `bash` call.
 * Preserves Stage-A `outside_cwd_access` (`deny`/`ask`/`allow`), `outside_cwd_allowlist`,
 * `outside_symlinks_cwd_allowlist`, and session grants, avoids speculative false positives on
 * commands whose explicit paths all stay strictly inside `workspace_cwd` (e.g. `bash ./development/deploy-all.sh`),
 * while catching obfuscated/computed outside escapes and writes through `read_only` escaping symlinks.
 * Every verdict carries `formatDecisionModelAttribution(provider, model, outcome)`.
 */
export async function handleDecisionFlaggedOutsideCwd(
  opts: EvaluateCwdBoundaryInput & {
    provider: string;
    model: string;
    probability: number;
    escapingSymlinks?: readonly EscapingSymlinkMapEntry[];
  },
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
  const command = typeof opts.input.command === "string" ? opts.input.command : "";

  // First check whether static target extraction already identified concrete ungranted targets.
  // If so, reuse the full interactive allowlist/session-grant prompt flow WITH decision-model attribution.
  const staticExtracted = collectOutsideTargets(
    "bash",
    opts.input,
    opts.cwd,
    boundaryRoot,
    allowlists,
    env,
    homeDir,
    log,
  );
  if (staticExtracted.outside.length > 0 || staticExtracted.unresolved.length > 0) {
    return evaluateCwdBoundaryTargets(opts, { provider: opts.provider, model: opts.model });
  }

  // Static extraction found zero ungranted targets. Verify deterministically whether every
  // explicit path/token in the command stays strictly inside `workspace_cwd` (or Stage-A
  // allowlists / read-only installed skills) with zero `..`, zero outside absolute/`~` paths,
  // zero dynamic/inline-code/obfuscation constructs, and zero disallowed escaping symlinks.
  const rawScan = scanBashOutsideCwdTargets(command, opts.cwd, boundaryRoot, homeDir);
  if (
    isCommandStrictlyInsideWorkspaceOrExempt(
      command,
      rawScan,
      opts.cwd,
      boundaryRoot,
      allowlists,
      opts.escapingSymlinks ?? [],
      env,
      homeDir,
    )
  ) {
    log.debug("cwd_boundary_decision_honored_local_workspace_command", {
      provider: opts.provider,
      model: opts.model,
      probability: opts.probability,
    });
    return undefined;
  }

  // Obfuscated/computed outside-cwd escape or read_only symlink write flagged by Stage B decision model.
  const denyAttr = formatDecisionModelAttribution(opts.provider, opts.model, "denied:outside_cwd");
  const askAttr = formatDecisionModelAttribution(opts.provider, opts.model, "ask:outside_cwd");
  const confidenceStr = opts.probability.toFixed(2);

  if (mode === "deny") {
    log.info("cwd_boundary_decision_deny", {
      provider: opts.provider,
      model: opts.model,
      probability: opts.probability,
      boundaryRoot,
    });
    return {
      block: true,
      reason:
        `⛔ Access outside working directory is disabled (outside_cwd_access="deny", confidence=${confidenceStr}).\n` +
        `Tool: bash\n` +
        `Allowed root: ${boundaryRoot}\n` +
        `Change via /pi-config-settings (outside_cwd_access) if outside access is needed. ${denyAttr}`,
    };
  }

  // mode === "ask"
  if (!opts.ui) {
    log.warn("cwd_boundary_decision_headless_deny", {
      provider: opts.provider,
      model: opts.model,
      probability: opts.probability,
      boundaryRoot,
    });
    return {
      block: true,
      reason:
        `⛔ Access outside working directory requires user approval (outside_cwd_access="ask", confidence=${confidenceStr}), ` +
        `but this session is headless/non-interactive.\n` +
        `Tool: bash\nWorking dir: ${boundaryRoot} ${denyAttr}`,
    };
  }

  const title =
    `🔒 Outside working directory access flagged (outside_cwd_access="ask", confidence=${confidenceStr}) ${askAttr}\n` +
    `Tool: bash\n` +
    `Command: ${command.length > 200 ? `${command.slice(0, 197)}…` : command}\n` +
    `Working dir: ${boundaryRoot}`;
  const choice = await opts.ui.select(title, [CWD_CHOICE_DENY, CWD_CHOICE_ALLOW_ONCE]);
  if (choice === CWD_CHOICE_ALLOW_ONCE) {
    const approveAttr = formatDecisionModelAttribution(opts.provider, opts.model, "approved:outside_cwd");
    log.info("cwd_boundary_decision_allow_once", {
      provider: opts.provider,
      model: opts.model,
      probability: opts.probability,
      attribution: approveAttr,
    });
    await opts.ui.notify?.(`Allowed outside-cwd bash command once ${approveAttr}`, "info");
    return undefined;
  }

  log.info("cwd_boundary_decision_user_denied", {
    provider: opts.provider,
    model: opts.model,
    probability: opts.probability,
  });
  return {
    block: true,
    reason: `⛔ User denied outside working directory access for bash. ${denyAttr}`,
  };
}

export async function evaluateCwdBoundaryAccess(
  opts: EvaluateCwdBoundaryInput,
): Promise<CwdBoundaryDecision> {
  if (opts.toolName === "bash") {
    return evaluateCwdBoundaryBashStatic(opts);
  }
  return evaluateCwdBoundaryStageAForFileTools(opts);
}
