/**
 * Deep settings store — single source of truth for pi-config settings.
 *
 * Driven directly from `settings-keys.json` (zero parallel key tables or manual
 * per-key overloads). Owns:
 * - Schema validation and parsing (`validateSetting`, `parseSettingInput`, `parseSettingsFile`)
 * - Legacy `.jsonc` one-time migration (`findSettingsFile`, `migrateLegacySettingsFile`)
 * - Single coordinated layer cache (`layerCache`, `clearSettingsCache`, `resolveSetting`, `getSetting`)
 * - Locked atomic persistence with backup rotation and TUI visit snapshots (`readSettingsFile`,
 *   `writeSettingsFile`, `updateSettingsTransaction`, `beginSettingsEditSession`, `endSettingsEditSession`).
 *   All runtime mutations MUST go through `extensions/orchestrator/settings-authority.ts`
 *   (`mutateSetting` / `mutateSettingsTransaction`), mechanically enforced by `scripts/check-architecture.mjs`.
 *
 * Cycle-free by design: imports only Node built-ins and `strip-json-comments` so
 * `extensions/shared/file-logger.ts` can read `log_*` settings through the exact
 * same cache and validator. `extensions/shared/logger.ts` injects a bootstrap logger
 * via `setSettingsLogger`.
 *
 * Resolution order:
 * 1. Project `.pi/pi-config-settings.json` (skipped for `global_only` keys)
 * 2. Environment variable declared in `settings-keys.json`
 * 3. Global `~/.pi/pi-config-settings.json`
 * 4. Default value declared in `settings-keys.json`
 */

import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { cpus as osCpus, homedir, tmpdir, totalmem as osTotalmem, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import stripJsonComments from "strip-json-comments";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_BIND_ADDRESS, parseBindAddress } from "../shared/lan-host.js";
import { resolvePackageRoot } from "../shared/package-root.js";
import {
  mintStaticHubToken,
  normalizeRemoteMachinesList,
  parseRemoteWsUrl,
  type RemoteMachineRecord,
} from "../shared/remote-machines.js";
import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "../shared/thinking-levels.js";
type SettingsKeysSchema = typeof import("../../settings-keys.json");

export type { RemoteMachineRecord };

// ── Injected bootstrap logger (avoids cycle with extensions/shared/logger.ts) ──

export interface SettingsLogger {
  debug(message: string, context?: object): void;
  info(message: string, context?: object): void;
  warn(message: string, context?: object): void;
  error(message: string, context?: object): void;
}

const noop = (): void => {};
let log: SettingsLogger = { debug: noop, info: noop, warn: noop, error: noop };

/** Last audited result per setting key; bounded by the number of known keys. */
const lastAuditedSetting = new Map<string, string>();

/** Audit callers re-resolve every 30s per logger, so an unchanged result is logged once. */
function logResolvedSettingIfChanged(context: { key: string } & Record<string, unknown>, value: unknown): void {
  // The value only decides whether to log; it is never written.
  const line = JSON.stringify([context, value]);
  const last = lastAuditedSetting.get(context.key);
  if (last === line) return;
  lastAuditedSetting.set(context.key, line);
  // A default is not a decision: every process would write one line per setting for it.
  if (last === undefined && context.source === "default") return;
  log.debug("resolved setting", context);
}

/** Inject logger (wired at bootstrap by `extensions/shared/logger.ts` with bypassLevelResolution). */
export function setSettingsLogger(logger: Partial<SettingsLogger>): void {
  lastAuditedSetting.clear();
  log = {
    debug: logger.debug ?? noop,
    info: logger.info ?? noop,
    warn: logger.warn ?? noop,
    error: logger.error ?? noop,
  };
}

// ── Schema & derived types (directly from settings-keys.json) ───────

/** `string_list` settings whose entries are `provider/model-id` specs. */
export function isModelListKey(key: string): boolean {
  return key.endsWith("_models");
}
export type SettingKey = keyof SettingsKeysSchema;
export type AgentOverrideEntry = {
  provider?: string | null;
  model?: string | null;
  thinking?: ThinkingLevel | null;
};
export type AgentOverrides = Record<string, AgentOverrideEntry>;
export type ToolPermissionAction = "allow" | "ask" | "deny";
export type OutsideCwdAccessMode = "allow" | "ask" | "deny";
export type ToolPermissionRuleValue = ToolPermissionAction | Record<string, ToolPermissionAction>;
export type ToolPermissions = Record<string, ToolPermissionRuleValue>;

type SpecialSettingValueMap = {
  commit_trailer: boolean | string;
  dangerous_command_allowlist: string[];
  protected_branches_exclude: string[];
  restricted_folders: string[];
  outside_cwd_access: OutsideCwdAccessMode;
  outside_cwd_allowlist: string[];
  outside_symlinks_cwd_allowlist: string[];
  statuspage_required_checks: string[];
  high_tier_models: string[];
  low_tier_models: string[];
  free_tier_models: string[];
  backup_models: string[];
  tool_permissions: ToolPermissions;
  agent_overrides: AgentOverrides;
  remote_machines: RemoteMachineRecord[];
};

export type SettingValue<K extends SettingKey> =
  K extends keyof SpecialSettingValueMap
    ? SpecialSettingValueMap[K]
    : SettingsKeysSchema[K]["default"] extends boolean
      ? boolean
      : SettingsKeysSchema[K]["default"] extends number
        ? number
        : SettingsKeysSchema[K]["default"] extends string
          ? string
          : unknown;

export type ProjectSettings = { [K in SettingKey]?: SettingValue<K> };
export type AnySettingValue =
  | boolean
  | string
  | number
  | string[]
  | AgentOverrides
  | ToolPermissions
  | RemoteMachineRecord[];
export type SettingsScope = "project" | "global";
export type SettingSource = "P" | "G" | "P+G" | "E" | "D";

/** How people read a source, the same in the TUI, PiDash and Discord. */
export const SOURCE_WORDS: Record<SettingSource, string> = {
  P: "project", G: "global", "P+G": "project + global", E: "environment", D: "default",
};

export interface SettingsKeyDef {
  description: string;
  type: string;
  env?: string;
  default: unknown;
  min?: number;
  max?: number;
  allow_zero?: boolean;
  strict_digits?: boolean;
  per_key_resolution?: boolean;
  global_only?: boolean;
  secret?: boolean;
  enum?: string[];
  group?: string;
}

export const SETTINGS_KEYS: Record<string, SettingsKeyDef> = JSON.parse(
  readFileSync(join(resolvePackageRoot(import.meta.url), "settings-keys.json"), "utf8"),
);

/** Sentinel value displayed for empty strings in the TUI. */
export const EMPTY_VALUE_SENTINEL = "(empty)";

/** The only settings filename — one name, one precedence, project and global alike. */
export const SETTINGS_FILENAMES = ["pi-config-settings.json"];

/** Legacy settings file, no longer read: migrated away once, then ignored (issue #1086). */
export const LEGACY_SETTINGS_FILENAME = "pi-config-settings.jsonc";

/** Suffix the legacy file is moved to — it can never shadow the `.json` again. */
const LEGACY_MIGRATED_SUFFIX = ".migrated";

// ── Path & sandbox helpers ──────────────────────────────────────────

/** `realpath` of the nearest path that exists, so a symlinked parent cannot hide the target. */
export function nearestRealPath(target: string): string {
  const absolute = resolve(target);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(basename(current));
      current = parent;
    }
  }
}

function isWithinDir(targetPath: string, baseDir: string): boolean {
  const realBase = nearestRealPath(baseDir);
  const realTarget = nearestRealPath(targetPath);
  return realTarget === realBase || realTarget.startsWith(realBase + sep);
}

const INITIAL_ISOLATED_TMPDIR =
  process.env.NODE_TEST_CONTEXT !== undefined && process.env.PI_TEST_ISOLATED === "1"
    ? tmpdir()
    : null;

function isInsideTempTree(targetPath: string): boolean {
  if (isWithinDir(targetPath, tmpdir())) return true;
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    if (INITIAL_ISOLATED_TMPDIR && isWithinDir(targetPath, INITIAL_ISOLATED_TMPDIR)) return true;
    if (isWithinDir(targetPath, "/tmp/pi-config-tests")) return true;
    if (typeof process.getuid === "function") {
      return isWithinDir(targetPath, `/tmp/pi-config-tests-${process.getuid()}`);
    }
  }
  return false;
}

/**
 * Under `node:test` (`NODE_TEST_CONTEXT`), when `cwd` lives inside a temp tree
 * (such as `os.tmpdir()` or `/tmp`), return the deepest matching temp root so
 * git discovery cannot walk upward out of a test temp directory into the real
 * repository (for example when `TMPDIR` points inside `.pi/tmp/`).
 */
function getTempTreeCeiling(resolvedCwd: string): string | null {
  if (process.env.NODE_TEST_CONTEXT === undefined) return null;
  const candidates = Array.from(new Set([nearestRealPath(tmpdir()), nearestRealPath("/tmp")]));
  let deepest: string | null = null;
  for (const base of candidates) {
    if (isWithinDir(resolvedCwd, base) && (deepest === null || base.length > deepest.length)) {
      deepest = base;
    }
  }
  return deepest;
}

// ── Canonical repository root resolution (cached, cycle-free) ───────

const REPO_ROOT_CACHE_MAX = 512;
/** Cached main-checkout root per resolved cwd ("" represents "not a git repo"). LRU-evicted. */
const mainCheckoutRootCache = new Map<string, string>();
let repoRootResolverOverride: ((cwd: string) => string) | null = null;
const overrideRepoRootCache = new Map<string, string>();

export function setRepoRootResolverForTests(resolver: ((cwd: string) => string) | null): void {
  repoRootResolverOverride = resolver;
  overrideRepoRootCache.clear();
  mainCheckoutRootCache.clear();
  clearSettingsCache();
}

function tryResolveMainCheckoutRootUncached(cwd: string, ceilingDir: string | null = null): string | null {
  const withinCeiling = (candidate: string): boolean =>
    ceilingDir === null || isWithinDir(candidate, ceilingDir);

  const gitEnv =
    ceilingDir !== null
      ? {
          ...process.env,
          GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES
            ? `${ceilingDir}${delimiter}${process.env.GIT_CEILING_DIRECTORIES}`
            : ceilingDir,
        }
      : undefined;

  const runGit = (args: string[]): string | null => {
    try {
      const out = execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
        ...(gitEnv ? { env: gitEnv } : {}),
      }).trim();
      return out && !out.startsWith("fatal") ? out : null;
    } catch {
      return null;
    }
  };
  const common =
    runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"]) ??
    runGit(["rev-parse", "--git-common-dir"]);
  if (common !== null) {
    const absCommon = resolve(cwd, common);
    // In a git submodule (or linked worktree of a submodule), --git-common-dir lives inside
    // `<superproject>/.git/modules/<name>`. Its parent is Git metadata, not a checkout —
    // resolve the primary submodule checkout via core.worktree (shared across worktrees),
    // falling back to --show-toplevel if core.worktree is unset.
    if (absCommon.split(sep).join("/").includes("/.git/modules/")) {
      const commonCfg = join(absCommon, "config");
      const wtConfigEnabled =
        runGit(["config", "--bool", "--includes", "--file", commonCfg, "--get", "extensions.worktreeConfig"]) ===
        "true";
      const worktreeCfg =
        (wtConfigEnabled
          ? runGit(["config", "--includes", "--file", join(absCommon, "config.worktree"), "--get", "core.worktree"])
          : null) ?? runGit(["config", "--includes", "--file", commonCfg, "--get", "core.worktree"]);
      const subRoot =
        worktreeCfg !== null
          ? resolve(absCommon, worktreeCfg)
          : (() => {
              const topLevel = runGit(["rev-parse", "--show-toplevel"]);
              return topLevel !== null ? resolve(cwd, topLevel) : null;
            })();
      if (subRoot !== null) {
        if (!withinCeiling(subRoot)) {
          log.warn("test_repo_root_escape_blocked", { cwd, resolvedRoot: subRoot, ceilingDir });
          return null;
        }
        return subRoot;
      }
    }
    const resolvedRoot = dirname(absCommon);
    if (!withinCeiling(resolvedRoot)) {
      log.warn("test_repo_root_escape_blocked", { cwd, resolvedRoot, ceilingDir });
      return null;
    }
    return resolvedRoot;
  }

  // Fallback for fake/offline repos or linked worktrees when git CLI fails
  let current = resolve(cwd);
  for (;;) {
    if (!withinCeiling(current)) break;
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      try {
        if (statSync(dotGit).isDirectory()) return current;
        const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
        if (match) {
          const gitDir = resolve(current, match[1].trim());
          if (!gitDir.split(sep).join("/").includes("/.git/modules/")) {
            const commonFile = join(gitDir, "commondir");
            if (existsSync(commonFile)) {
              const commonRoot = dirname(resolve(gitDir, readFileSync(commonFile, "utf8").trim()));
              if (!withinCeiling(commonRoot)) {
                log.warn("test_repo_root_escape_blocked", { cwd, resolvedRoot: commonRoot, ceilingDir });
                return null;
              }
              return commonRoot;
            }
          }
        }
      } catch {
        // Fall through to returning current directory
      }
      return current;
    }
    if (ceilingDir !== null && nearestRealPath(current) === ceilingDir) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Resolve the main checkout root (the repo owning a worktree), or null when
 * `cwd` is not inside a git repository. Single canonical implementation shared
 * by `project-settings.ts` and `utils.ts` so settings, memory, and data dirs
 * always resolve identically (even when git CLI fails).
 */
export function tryResolveMainCheckoutRoot(
  cwd: string,
  options?: { verifyFresh?: boolean },
): string | null {
  const resolvedCwd = resolve(cwd);
  const ceilingDir = getTempTreeCeiling(resolvedCwd);
  const cacheKey = ceilingDir ? `${resolvedCwd}\0${ceilingDir}` : resolvedCwd;
  if (options?.verifyFresh !== true) {
    const cached = mainCheckoutRootCache.get(cacheKey);
    if (cached !== undefined) {
      // Promote to MRU so hot roots like process.cwd() are never evicted by temp-dir bursts.
      mainCheckoutRootCache.delete(cacheKey);
      mainCheckoutRootCache.set(cacheKey, cached);
      return cached === "" ? null : cached;
    }
  }
  const root = tryResolveMainCheckoutRootUncached(resolvedCwd, ceilingDir);
  if (mainCheckoutRootCache.size >= REPO_ROOT_CACHE_MAX) {
    const oldest = mainCheckoutRootCache.keys().next().value;
    if (oldest !== undefined) mainCheckoutRootCache.delete(oldest);
  }
  mainCheckoutRootCache.set(cacheKey, root ?? "");
  return root;
}

/** Main checkout root, or `resolve(cwd)` when not inside a git repo. */
export function resolveMainCheckoutRoot(cwd: string): string {
  return tryResolveMainCheckoutRoot(cwd) ?? resolve(cwd);
}

function resolveRepoRoot(cwd: string): string {
  const resolvedCwd = resolve(cwd);
  if (repoRootResolverOverride) {
    const cached = overrideRepoRootCache.get(resolvedCwd);
    if (cached !== undefined) return cached;
    const root = repoRootResolverOverride(resolvedCwd);
    if (overrideRepoRootCache.size >= REPO_ROOT_CACHE_MAX) {
      const oldest = overrideRepoRootCache.keys().next().value;
      if (oldest !== undefined) overrideRepoRootCache.delete(oldest);
    }
    overrideRepoRootCache.set(resolvedCwd, root);
    return root;
  }
  return resolveMainCheckoutRoot(resolvedCwd);
}

// ── Legacy `.jsonc` one-time migration (issue #1086) ────────────────

/** One warning per directory and reason: settings resolution runs on nearly every tool call, so a
 *  file that stays ignored/refused/corrupt must not re-log on each read. Path only, never values. */
const legacyWarned = new Set<string>();
function warnLegacyOnce(reason: string, message: string, file: string): void {
  const key = `${reason}\0${dirname(file)}`;
  if (legacyWarned.has(key)) return;
  legacyWarned.add(key);
  log.warn(message, { path: file });
}

/** Test processes may only migrate inside the OS temp tree: a test that merely resolves
 *  settings must never rewrite the user's real `~/.pi` — the same safety net `writeSettingsFile`
 *  has. Production runs are unaffected. */
function migrationAllowed(dir: string): boolean {
  if (process.env.NODE_TEST_CONTEXT === undefined) return true;
  return isInsideTempTree(dir);
}

/** Whether git tracks the legacy file, in the repo that owns it. `"unknown"` (git failed for an
 *  unrelated reason) counts as tracked: a migration that MIGHT launder a clone's settings must not
 *  happen. Exit 1 means "not in the index" — the normal, migratable case. */
function legacyTracked(dir: string, legacy: string): boolean {
  try {
    const out = execFileSync("git", ["ls-files", "--error-unmatch", "--", legacy], {
      cwd: dir,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return out !== "";
  } catch (error) {
    const { status, stderr } = error as { status?: number; stderr?: string };
    if (status === 1) return false;
    if (status === 128 && /not a git repository/i.test(String(stderr ?? ""))) return false;
    log.warn("settings_legacy_jsonc_git_check_failed", { path: legacy, fallback: "not migrated" });
    return true;
  }
}

/** Directories whose tracked legacy file was already refused in THIS process. */
const legacyTrackedRefused = new Set<string>();
function legacyTrackedRefusal(dir: string, legacy: string): boolean {
  if (legacyTrackedRefused.has(dirname(legacy))) return true;
  if (!legacyTracked(dir, legacy)) return false;
  legacyTrackedRefused.add(dirname(legacy));
  return true;
}

/** The nearest ancestor (or self) that contains `.git`, lexically — no git exec per resolution. */
function lexicalRepoRoot(dir: string): string | null {
  for (let current = resolve(dir); ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return current;
    if (dirname(current) === current) return null;
  }
}

/** Whether a repo could have SHIPPED the settings dir as a link: the dir itself, or a component
 *  between it and the repo root. Symlinks above the repo root are the user's own layout and must
 *  not block a migration. */
function projectDirShippedAsSymlink(dir: string): boolean {
  const leaf = resolve(dir);
  try {
    if (lstatSync(leaf).isSymbolicLink()) return true;
  } catch {
    return false;
  }
  const root = lexicalRepoRoot(leaf);
  if (root === null || root === leaf) return false;
  for (let current = dirname(leaf); current !== root; current = dirname(current)) {
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** The settings object at `file`, or `null` when it is missing or not a JSON object. */
function readSettingsObjectOrNull(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stripJsonComments(readFileSync(file, "utf8")));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

let publishSettingsFile: (from: string, to: string) => void = renameSync;

export function setPublishSettingsFileForTests(publish: ((from: string, to: string) => void) | null): void {
  publishSettingsFile = publish ?? renameSync;
}

/** A legacy file that exists while its `.json` does not, and cannot be parsed. */
export function legacyMigrationBlocked(dir: string): boolean {
  const legacy = join(dir, LEGACY_SETTINGS_FILENAME);
  if (!existsSync(legacy) || existsSync(join(dir, SETTINGS_FILENAMES[0]))) return false;
  return readLegacySettings(legacy) === null && existsSync(legacy);
}

/** Reads and parses the legacy file; `null` means "nothing to migrate". */
export function readLegacySettings(file: string): Record<string, unknown> | null {
  let data: unknown;
  try {
    data = JSON.parse(stripJsonComments(readFileSync(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    data = null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    warnLegacyOnce("corrupt", "settings_legacy_jsonc_corrupt", file);
    return null;
  }
  return data as Record<string, unknown>;
}

export interface FindSettingsOptions {
  /** Which settings root `dir` is. Defaults to `"project"`. */
  scope?: SettingsScope;
  /** Run one-time legacy `.jsonc` migration before checking `.json`. Defaults to `true`. */
  migrate?: boolean;
}

/** True when `target` is read-only (e.g. a `:ro` Podman bind mount or `0o444`/`0o555` mode). */
function isReadOnlyTarget(target: string): boolean {
  try {
    const st = lstatSync(target);
    if ((st.mode & 0o222) === 0) return true;
  } catch {
    return false;
  }
  try {
    accessSync(target, fsConstants.W_OK);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EROFS" || code === "EACCES" || code === "EPERM";
  }
}

/** ONE-TIME migration away from the legacy `.jsonc` file (issue #1086). */
export function migrateLegacySettingsFile(dir: string, options: FindSettingsOptions = {}): void {
  if (!migrationAllowed(dir)) return;
  const scope = options.scope ?? "project";
  if (scope === "project" && projectDirShippedAsSymlink(dir)) {
    warnLegacyOnce("dir_symlink", "settings_legacy_jsonc_dir_symlink_refused", dir);
    return;
  }
  const legacy = join(dir, LEGACY_SETTINGS_FILENAME);
  let legacyStat;
  try {
    legacyStat = lstatSync(legacy);
  } catch {
    return;
  }
  if (legacyStat.isSymbolicLink()) {
    warnLegacyOnce("symlink", "settings_legacy_jsonc_symlink_refused", legacy);
    return;
  }
  if (scope === "project" && isGlobalSettingsFileAlias(legacy)) {
    warnLegacyOnce("global_alias", "settings_legacy_jsonc_global_alias_refused", legacy);
    return;
  }
  const target = join(dir, SETTINGS_FILENAMES[0]);
  if (existsSync(target)) {
    warnLegacyOnce("ignored", "settings_legacy_jsonc_ignored", legacy);
    return;
  }
  if (isReadOnlyTarget(dir) || isReadOnlyTarget(legacy)) {
    warnLegacyOnce("readonly", "settings_legacy_jsonc_readonly_skipped", legacy);
    return;
  }

  const data = readLegacySettings(legacy);
  if (data === null) return;
  if (scope === "project" && legacyTrackedRefusal(dir, legacy)) {
    warnLegacyOnce("tracked", "settings_legacy_jsonc_tracked_refused", legacy);
    return;
  }

  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch {
    log.warn("settings_legacy_jsonc_migrate_failed", { path: legacy });
    return;
  }
  let publishError: NodeJS.ErrnoException | undefined;
  try {
    if (!existsSync(target)) publishSettingsFile(tmp, target);
  } catch (error) {
    publishError = error as NodeJS.ErrnoException;
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* temp file left behind */
    }
  }

  if (readSettingsObjectOrNull(target) === null) {
    log.warn("settings_legacy_jsonc_migrate_failed", {
      path: legacy,
      code: publishError?.code ?? (existsSync(target) ? "invalid_target" : "ENOENT"),
    });
    return;
  }

  try {
    renameSync(legacy, join(dir, `${LEGACY_SETTINGS_FILENAME}${LEGACY_MIGRATED_SUFFIX}`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn("settings_legacy_jsonc_rename_failed", { path: legacy });
      return;
    }
  }
  log.info("settings_legacy_jsonc_migrated", { path: legacy });
}

export function findSettingsFile(dir: string, options: FindSettingsOptions = {}): string | null {
  // Tests run from the real checkout: its settings must never decide a test's result.
  if (process.env.NODE_TEST_CONTEXT !== undefined && !isInsideTempTree(dir)) return null;
  if (options.migrate !== false) {
    migrateLegacySettingsFile(dir, options);
  }
  for (const name of SETTINGS_FILENAMES) {
    const file = join(dir, name);
    if (existsSync(file)) return file;
  }
  if (options.scope === "global") {
    const legacy = join(dir, LEGACY_SETTINGS_FILENAME);
    try {
      const st = lstatSync(legacy);
      if (
        !st.isSymbolicLink() &&
        st.isFile() &&
        (isReadOnlyTarget(dir) || isReadOnlyTarget(legacy)) &&
        readLegacySettings(legacy) !== null
      ) {
        return legacy;
      }
    } catch {
      /* absent */
    }
  }
  return null;
}

// ── File path resolution ────────────────────────────────────────────

/** Override global settings path for testing. Pass null to restore default. Clears cache. */
let globalSettingsPathOverride: string | null = null;

export function setGlobalSettingsPath(path: string | null): void {
  globalSettingsPathOverride = path;
  inMemoryFallbackHubToken = null;
  clearSettingsCache();
}

/**
 * Repo-root project settings path (`resolveRepoRoot(cwd)/.pi/pi-config-settings.json`).
 * Both project-scope writes and repository-anchored enforcement readers (`loadProjectSettings`,
 * `restricted-folders`, `bash-policy`, `cwd-boundary`, `tool-permissions`) target this path so
 * saved security rules always apply and a subfolder cannot silently drop repo protections.
 */
export function getSettingsPath(cwd: string, options?: { migrate?: boolean }): string {
  const piDir = join(resolveRepoRoot(cwd), ".pi");
  return findSettingsFile(piDir, { migrate: options?.migrate }) ?? join(piDir, SETTINGS_FILENAMES[0]);
}

/**
 * Resolved global settings file path (honors test override).
 *
 * Under `node:test` (`NODE_TEST_CONTEXT`), an unset override with a real (non-temp)
 * `HOME` redirects to a throwaway per-process temp file so a test can never read or
 * mutate the user's real `~/.pi/pi-config-settings.json`. Tests that explicitly point
 * `process.env.HOME` inside the OS temp tree still use `<HOME>/.pi/pi-config-settings.json`.
 */
export function getGlobalSettingsPath(options?: { migrate?: boolean }): string {
  if (globalSettingsPathOverride) return globalSettingsPathOverride;
  const home = process.env.HOME || homedir();
  if (process.env.NODE_TEST_CONTEXT !== undefined && !isInsideTempTree(home)) {
    return join(tmpdir(), `pi-config-test-global-settings-${process.pid}.json`);
  }
  const piDir = join(home, ".pi");
  return (
    findSettingsFile(piDir, { scope: "global", migrate: options?.migrate }) ??
    join(piDir, SETTINGS_FILENAMES[0])
  );
}

export function getFilePathForScope(scope: SettingsScope, cwd: string): string {
  return scope === "project" ? getSettingsPath(cwd) : getGlobalSettingsPath();
}

// ── Unified schema validator & parser (single source of truth) ──────

export type ValidationResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export interface ValidateSettingOptions {
  /** Treat `null` as a valid "clear key" sentinel (used by browser/API edits). */
  allowNull?: boolean;
  /**
   * - `"strict"` (default, writes/TUI/browser): rejects invalid entries inside arrays/objects.
   * - `"lenient"` (file reads): drops malformed entries inside `string_list`/`agent_overrides`
   *   so one bad entry does not discard valid siblings, while still enforcing type/enum/min/max.
   */
  mode?: "strict" | "lenient";
}

function validateAgentOverrides(
  key: string,
  value: unknown,
  mode: "strict" | "lenient",
): ValidationResult<AgentOverrides> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: `${key} must be an object mapping agent name to {provider?, model?, thinking?}` };
  }
  const rawEntries = Object.entries(value as Record<string, unknown>);
  const overrides: AgentOverrides = {};
  for (const [name, val] of rawEntries) {
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      if (mode === "strict") {
        return { ok: false, error: `${key}.${name} must be an object with {provider?, model?, thinking?}` };
      }
      continue;
    }
    const v = val as { provider?: unknown; model?: unknown; thinking?: unknown };
    const entry: AgentOverrideEntry = {};
    if (v.provider === null) {
      entry.provider = null;
    } else if (typeof v.provider === "string") {
      entry.provider = v.provider.trim() || undefined;
    } else if (v.provider !== undefined) {
      if (mode === "strict") {
        return { ok: false, error: `${key}.${name}.provider must be a string or null` };
      }
    }
    if (v.model === null) {
      entry.model = null;
    } else if (typeof v.model === "string") {
      entry.model = v.model.trim() || undefined;
    } else if (v.model !== undefined) {
      if (mode === "strict") {
        return { ok: false, error: `${key}.${name}.model must be a string or null` };
      }
    }
    if (v.thinking === null) {
      entry.thinking = null;
    } else if (typeof v.thinking === "string") {
      const trimmed = v.thinking.trim();
      if (isThinkingLevel(trimmed)) {
        entry.thinking = trimmed;
      } else if (mode === "strict") {
        return {
          ok: false,
          error: `${key}.${name}.thinking must be one of: ${THINKING_LEVELS.join(", ")}, or null`,
        };
      } else {
        log.warn("agent_overrides_invalid_thinking_dropped", { key, agent: name, thinking: trimmed });
      }
    } else if (v.thinking !== undefined) {
      if (mode === "strict") {
        return {
          ok: false,
          error: `${key}.${name}.thinking must be one of: ${THINKING_LEVELS.join(", ")}, or null`,
        };
      }
      log.warn("agent_overrides_invalid_thinking_dropped", { key, agent: name });
    }
    if (entry.provider !== undefined || entry.model !== undefined || entry.thinking !== undefined) {
      overrides[name] = entry;
    } else if (mode === "strict") {
      overrides[name] = entry;
    }
  }
  if (mode === "lenient" && rawEntries.length > 0 && Object.keys(overrides).length === 0) {
    return { ok: false, error: `${key} has no valid override entries` };
  }
  return { ok: true, value: overrides };
}

const TOOL_PERMISSION_ACTIONS = new Set<string>(["allow", "ask", "deny"]);

function normalizeToolPermissionAction(val: unknown): ToolPermissionAction | null {
  if (typeof val !== "string") return null;
  const normalized = val.trim().toLowerCase();
  return TOOL_PERMISSION_ACTIONS.has(normalized) ? (normalized as ToolPermissionAction) : null;
}

function validateToolPermissions(
  key: string,
  value: unknown,
  mode: "strict" | "lenient",
): ValidationResult<ToolPermissions> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    if (mode === "lenient") {
      log.warn("tool_permissions_invalid_type", { key });
    }
    return {
      ok: false,
      error: `${key} must be an object mapping tool/glob/annotation selectors to "allow"|"ask"|"deny" or a nested host rule map`,
    };
  }
  const rawEntries = Object.entries(value as Record<string, unknown>);
  const rules: ToolPermissions = {};
  for (const [rawSelector, rawVal] of rawEntries) {
    const selector = rawSelector.trim();
    if (!selector) {
      if (mode === "strict") return { ok: false, error: `${key} contains an empty rule selector` };
      log.warn("tool_permissions_empty_selector_dropped", { key });
      continue;
    }
    const normalizedAction = normalizeToolPermissionAction(rawVal);
    if (normalizedAction !== null) {
      rules[selector] = normalizedAction;
      continue;
    }
    if (typeof rawVal === "object" && rawVal !== null && !Array.isArray(rawVal)) {
      const nestedEntries = Object.entries(rawVal as Record<string, unknown>);
      const nested: Record<string, ToolPermissionAction> = {};
      for (const [rawPattern, rawAction] of nestedEntries) {
        const pattern = rawPattern.trim();
        const nestedAction = normalizeToolPermissionAction(rawAction);
        if (!pattern) {
          if (mode === "strict") {
            return {
              ok: false,
              error: `${key}.${selector}.${rawPattern} must map a non-empty pattern to "allow", "ask", or "deny"`,
            };
          }
          log.warn("tool_permissions_empty_host_pattern_dropped", { key, selector });
          continue;
        }
        if (nestedAction === null) {
          if (mode === "strict") {
            return {
              ok: false,
              error: `${key}.${selector}.${rawPattern} must map a non-empty pattern to "allow", "ask", or "deny"`,
            };
          }
          // Fail closed on typo'd/malformed host action in settings file rather than
          // silently dropping a rule and falling through to default-allow.
          log.warn("tool_permissions_invalid_action_fail_closed", {
            key,
            selector,
            pattern,
          });
          nested[pattern] = "deny";
          continue;
        }
        nested[pattern] = nestedAction;
      }
      if (Object.keys(nested).length > 0 || (mode === "strict" && nestedEntries.length === 0)) {
        rules[selector] = nested;
      }
      continue;
    }
    if (mode === "strict") {
      return {
        ok: false,
        error: `${key}.${selector} must be "allow", "ask", "deny", or an object mapping patterns to actions`,
      };
    }
    // Fail closed on typo'd/malformed selector action in settings file rather than
    // silently disabling the rule.
    log.warn("tool_permissions_invalid_action_fail_closed", { key, selector });
    rules[selector] = "deny";
  }
  if (mode === "lenient" && rawEntries.length > 0 && Object.keys(rules).length === 0) {
    return { ok: false, error: `${key} has no valid permission entries` };
  }
  return { ok: true, value: rules };
}

/**
 * Validate and normalize a single setting value against `settings-keys.json`.
 * Used consistently across file parsing, env resolution, TUI edits, and browser edits.
 */
export function validateSetting(
  key: string,
  value: unknown,
  options: ValidateSettingOptions = {},
): ValidationResult {
  const def = SETTINGS_KEYS[key];
  if (!def) return { ok: false, error: `unknown setting key: ${key}` };
  if (value === null && options.allowNull) return { ok: true, value: null };
  const mode = options.mode ?? "strict";

  switch (def.type) {
    case "bool":
    case "bool_enable":
      return typeof value === "boolean"
        ? { ok: true, value }
        : { ok: false, error: `${key} must be a boolean` };

    case "bool_or_string":
      if (typeof value === "boolean") return { ok: true, value };
      if (typeof value === "string") return { ok: true, value: value.trim() };
      return { ok: false, error: `${key} must be a boolean or string` };

    case "int": {
      let num: number;
      if (typeof value === "number") {
        if (!Number.isInteger(value)) return { ok: false, error: `${key} must be an integer` };
        num = value;
      } else if (typeof value === "string" && def.strict_digits) {
        const trimmed = value.trim();
        if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) {
          return { ok: false, error: `${key} must be an integer` };
        }
        num = Number(trimmed);
        if (!Number.isSafeInteger(num)) return { ok: false, error: `${key} must be an integer` };
      } else {
        return { ok: false, error: `${key} must be an integer` };
      }
      const allowedZero = def.allow_zero === true && num === 0;
      if (!allowedZero) {
        if (def.min !== undefined && num < def.min) {
          return {
            ok: false,
            error: def.allow_zero
              ? `${key} must be 0 (disabled) or between ${def.min} and ${def.max ?? "∞"}`
              : `${key} must be >= ${def.min}`,
          };
        }
        if (def.max !== undefined && num > def.max) {
          return {
            ok: false,
            error:
              def.allow_zero && def.min !== undefined
                ? `${key} must be 0 (disabled) or between ${def.min} and ${def.max}`
                : `${key} must be <= ${def.max}`,
          };
        }
      }
      return { ok: true, value: num };
    }

    case "port": {
      const min = def.min ?? 1;
      const max = def.max ?? 65535;
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        return { ok: false, error: `${key} must be an integer between ${min} and ${max}` };
      }
      return { ok: true, value };
    }

    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, error: `${key} must be a finite number` };
      }
      if (def.min !== undefined && value < def.min) return { ok: false, error: `${key} must be >= ${def.min}` };
      if (def.max !== undefined && value > def.max) return { ok: false, error: `${key} must be <= ${def.max}` };
      return { ok: true, value };
    }

    case "string": {
      if (typeof value !== "string") return { ok: false, error: `${key} must be a string` };
      const trimmed = value.trim();
      if (key === "advisor_model" && trimmed !== "") {
        const parsed = parseAdvisorModelSpec(trimmed);
        if (!parsed) {
          return {
            ok: false,
            error: `${key} must be empty or "provider/model-id" (e.g. "google/gemini-2.5-flash")`,
          };
        }
        return { ok: true, value: `${parsed.provider}/${parsed.model}` };
      }
      if (key === "coms_peer_sandbox_memory") {
        const parsed = parsePodmanMemorySpec(trimmed);
        if (!parsed) {
          return {
            ok: false,
            error: `${key} must be a memory size like "4g" or "8192m" (128m–512g)`,
          };
        }
        return { ok: true, value: parsed };
      }
      if (key === "pidash_bind" || key === "pidiff_bind" || key === "statuspage_bind" || key === "pi_ws_bind") {
        const parsed = parseBindAddress(trimmed);
        if (!parsed) {
          return {
            ok: false,
            error: `${key} must be a valid IPv4/IPv6/wildcard bind address (e.g. "127.0.0.1", "0.0.0.0", "::1", "::")`,
          };
        }
        return { ok: true, value: parsed };
      }
      if (key === "pi_ws_remote_url" && trimmed !== "") {
        const parsed = parseRemoteWsUrl(trimmed);
        if (!parsed) {
          return {
            ok: false,
            error: `${key} must be empty or a valid ws:// or wss:// URL without credentials or custom path (only "", "/", or "/ws/peer" is allowed)`,
          };
        }
        return { ok: true, value: parsed };
      }
      if (key === "pi_ws_hub_token" && trimmed !== "") {
        if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
          return {
            ok: false,
            error: `${key} must not contain whitespace or control characters`,
          };
        }
        return { ok: true, value: trimmed };
      }
      if (Array.isArray(def.enum) && def.enum.length > 0 && !def.enum.includes(trimmed)) {
        return { ok: false, error: `${key} must be one of: ${def.enum.join(", ")}` };
      }
      return { ok: true, value: trimmed };
    }

    case "string_list": {
      if (!Array.isArray(value)) return { ok: false, error: `${key} must be an array of strings` };
      if (isModelListKey(key)) {
        if (mode === "lenient") {
          const list: string[] = [];
          for (const entry of value) {
            if (typeof entry !== "string") continue;
            const parsed = parseAdvisorModelSpec(entry);
            if (parsed) list.push(`${parsed.provider}/${parsed.model}`);
          }
          if (value.length > 0 && list.length === 0) {
            return { ok: false, error: `${key} has no valid provider/model-id entries` };
          }
          return { ok: true, value: list };
        }
        const normalized: string[] = [];
        for (const entry of value) {
          if (typeof entry !== "string") {
            return { ok: false, error: `${key} entries must be "provider/model-id" (e.g. "anthropic/claude-sonnet-4-5")` };
          }
          const parsed = parseAdvisorModelSpec(entry);
          if (!parsed) {
            return { ok: false, error: `${key} entries must be "provider/model-id" (e.g. "anthropic/claude-sonnet-4-5")` };
          }
          normalized.push(`${parsed.provider}/${parsed.model}`);
        }
        return { ok: true, value: normalized };
      }
      if (mode === "lenient") {
        const list = value.filter((e): e is string => typeof e === "string" && e.length > 0);
        if (value.length > 0 && list.length === 0) {
          return { ok: false, error: `${key} has no valid string entries` };
        }
        return { ok: true, value: list };
      }
      if (!value.every((e) => typeof e === "string" && e.length > 0)) {
        return { ok: false, error: `${key} must be an array of non-empty strings` };
      }
      return { ok: true, value: [...value] };
    }

    case "agent_overrides":
      return validateAgentOverrides(key, value, mode);

    case "tool_permissions":
      return validateToolPermissions(key, value, mode);

    case "remote_machines":
      return normalizeRemoteMachinesList(value, { mode });

    default:
      return { ok: false, error: `${key} has unsupported type ${def.type}` };
  }
}

/**
 * Parse and validate a string input (from TUI or CLI) against `settings-keys.json`.
 * Empty string for numeric types returns `{ ok: true, value: undefined }` (clear/unset).
 */
export function parseSettingInput(key: string, rawValue: string): ValidationResult {
  const def = SETTINGS_KEYS[key];
  if (!def) return { ok: false, error: `unknown setting key: ${key}` };

  switch (def.type) {
    case "bool":
    case "bool_enable":
      if (rawValue === "true") return { ok: true, value: true };
      if (rawValue === "false") return { ok: true, value: false };
      return { ok: false, error: `${key} must be "true" or "false"` };

    case "bool_or_string":
      if (rawValue === "true") return { ok: true, value: true };
      if (rawValue === "false") return { ok: true, value: false };
      return validateSetting(key, rawValue);

    case "int": {
      const trimmed = rawValue.trim();
      if (trimmed === "") return { ok: true, value: undefined };
      if (def.strict_digits) return validateSetting(key, trimmed);
      if (!/^-?\d+$/.test(trimmed)) return { ok: false, error: `${key} must be an integer` };
      return validateSetting(key, Number(trimmed));
    }

    case "port": {
      const trimmed = rawValue.trim();
      if (trimmed === "") return { ok: true, value: undefined };
      if (!/^\d+$/.test(trimmed)) {
        const min = def.min ?? 1;
        const max = def.max ?? 65535;
        return { ok: false, error: `${key} must be an integer between ${min} and ${max}` };
      }
      return validateSetting(key, Number(trimmed));
    }

    case "number": {
      const trimmed = rawValue.trim();
      if (trimmed === "") return { ok: true, value: undefined };
      return validateSetting(key, Number(trimmed));
    }

    case "string": {
      const normalized = rawValue === EMPTY_VALUE_SENTINEL ? "" : rawValue;
      return validateSetting(key, normalized);
    }

    case "string_list": {
      // StringListSubmenu commits JSON; accept a hand-typed single pattern too.
      try {
        const parsed = JSON.parse(rawValue);
        if (Array.isArray(parsed)) {
          if (isModelListKey(key)) return validateSetting(key, parsed);
          const list = parsed.filter((e): e is string => typeof e === "string" && e.length > 0);
          return validateSetting(key, list);
        }
      } catch {
        // Fall through to single-pattern parsing
      }
      const trimmed = rawValue.trim();
      return validateSetting(key, trimmed !== "" ? [trimmed] : []);
    }

    case "agent_overrides":
    case "tool_permissions": {
      try {
        const parsed = JSON.parse(rawValue);
        return validateSetting(key, parsed);
      } catch {
        return { ok: false, error: `${key} must be a valid JSON object` };
      }
    }

    case "remote_machines": {
      try {
        const parsed = JSON.parse(rawValue);
        return validateSetting(key, parsed);
      } catch {
        return { ok: false, error: `${key} must be a valid JSON array of remote machine records` };
      }
    }

    default:
      return { ok: false, error: `${key} has unsupported type ${def.type}` };
  }
}

/**
 * Parse `review_loop_max_cycles` from a raw settings-file or env value.
 * Delegates to the unified schema validator (`strict_digits`, `min: 1`, `max: 10`).
 */
export function parseReviewLoopMaxCycles(raw: unknown): number | undefined {
  const res = validateSetting("review_loop_max_cycles", raw);
  return res.ok ? (res.value as number) : undefined;
}

export const SETTINGS_LAYER_CACHE_SYMBOL = Symbol.for("pi-config:settings-layer-cache");

interface SharedSettingsCacheStore {
  layerCache: Map<string, CachedLayer>;
  warnedInvalidBoolEnvs: Set<string>;
}

function getSharedSettingsCacheStore(): SharedSettingsCacheStore {
  const g = globalThis as Record<PropertyKey, unknown>;
  let store = g[SETTINGS_LAYER_CACHE_SYMBOL] as SharedSettingsCacheStore | undefined;
  if (
    !store ||
    !(store.layerCache instanceof Map) ||
    !(store.warnedInvalidBoolEnvs instanceof Set)
  ) {
    store = {
      layerCache: new Map<string, CachedLayer>(),
      warnedInvalidBoolEnvs: new Set<string>(),
    };
    g[SETTINGS_LAYER_CACHE_SYMBOL] = store;
  }
  return store;
}

const warnedInvalidBoolEnvs = getSharedSettingsCacheStore().warnedInvalidBoolEnvs;

/** Parse and validate an env var for `key` using the unified schema validator. */
function parseEnvSetting(key: string, def: SettingsKeyDef): unknown | undefined {
  if (!def.env) return undefined;
  const raw = process.env[def.env];
  if (raw === undefined || raw === "") return undefined;

  switch (def.type) {
    case "bool": {
      const lower = raw.trim().toLowerCase();
      if (["true", "1", "yes", "on"].includes(lower)) return true;
      if (["false", "0", "no", "off"].includes(lower)) return false;
      const warnKey = `${key}=${raw}`;
      if (!warnedInvalidBoolEnvs.has(warnKey)) {
        if (warnedInvalidBoolEnvs.size >= 64) warnedInvalidBoolEnvs.clear();
        warnedInvalidBoolEnvs.add(warnKey);
        log.warn("settings_bool_env_invalid", {
          key,
          env: def.env,
          value: raw.slice(0, 32),
          fallback: def.default,
        });
      }
      return undefined;
    }
    case "bool_enable":
      return !["false", "0", "no", "off"].includes(raw.trim().toLowerCase());
    case "bool_or_string": {
      const lower = raw.trim().toLowerCase();
      if (["true", "1", "yes", "on"].includes(lower)) return true;
      if (["false", "0", "no", "off"].includes(lower)) return false;
      return raw;
    }
    case "int": {
      const trimmed = raw.trim();
      const res = def.strict_digits
        ? validateSetting(key, trimmed)
        : /^-?\d+$/.test(trimmed)
          ? validateSetting(key, Number(trimmed))
          : { ok: false as const, error: "not an integer" };
      return res.ok ? res.value : undefined;
    }
    case "port": {
      const trimmed = raw.trim();
      if (!/^\d+$/.test(trimmed)) return undefined;
      const res = validateSetting(key, Number(trimmed));
      return res.ok ? res.value : undefined;
    }
    case "number": {
      const trimmed = raw.trim();
      if (trimmed === "") return undefined;
      const res = validateSetting(key, Number(trimmed));
      return res.ok ? res.value : undefined;
    }
    case "string": {
      const res = validateSetting(key, raw);
      return res.ok ? res.value : undefined;
    }
    case "string_list": {
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      let items: unknown[] | undefined;
      if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) items = parsed;
        } catch {
          // Fall through to comma-separated parsing
        }
      }
      if (!items) {
        items = trimmed.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
      }
      const res = validateSetting(key, items, { mode: "lenient" });
      return res.ok ? res.value : undefined;
    }
    default:
      return undefined;
  }
}

const PODMAN_MEMORY_SPEC_RE = /^([1-9]\d*)(k|kb|kib|m|mb|mib|g|gb|gib)$/i;
const PODMAN_MEMORY_UNIT_BYTES: Record<string, number> = {
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
};
const MIN_PODMAN_MEMORY_BYTES = 128 * 1024 ** 2; // 128 MiB
const MAX_PODMAN_MEMORY_BYTES = 512 * 1024 ** 3; // 512 GiB

/**
 * Parse and range-validate a Podman `--memory` size string (e.g. `"4g"`, `"4gb"`, `"4GiB"`, `"8192m"`).
 * Accepts integer quantities with `k`/`kb`/`kib`/`m`/`mb`/`mib`/`g`/`gb`/`gib` suffix in `[128m, 512g]`
 * and returns canonical lowercase form (`<n><k|m|g>`), or `null` when malformed or out of bounds.
 */
export function parsePodmanMemorySpec(raw: string): string | null {
  const trimmed = raw.trim();
  const match = PODMAN_MEMORY_SPEC_RE.exec(trimmed);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2][0].toLowerCase();
  const mult = PODMAN_MEMORY_UNIT_BYTES[unit];
  if (!Number.isSafeInteger(amount) || !mult) return null;
  const bytes = amount * mult;
  if (!Number.isFinite(bytes) || bytes < MIN_PODMAN_MEMORY_BYTES || bytes > MAX_PODMAN_MEMORY_BYTES) {
    return null;
  }
  return `${amount}${unit}`;
}

export interface HostResources {
  cpus: number;
  totalMemoryGb: number;
}

function detectHostResources(): HostResources {
  const cpuList = osCpus();
  const cpus = Array.isArray(cpuList) && cpuList.length > 0 ? cpuList.length : 1;
  const totalBytes = osTotalmem();
  const totalMemoryGb = Number.isFinite(totalBytes) && totalBytes > 0
    ? Math.max(1, Math.round(totalBytes / 1024 ** 3))
    : 1;
  return { cpus, totalMemoryGb };
}

let cachedHostResources: HostResources = detectHostResources();
let hostResourcesOverride: HostResources | null = null;

/** Cached host CPU count & total RAM in GiB (computed once at module load). */
export function getHostResources(): HostResources {
  const src = hostResourcesOverride ?? cachedHostResources;
  return { cpus: src.cpus, totalMemoryGb: src.totalMemoryGb };
}

/** Concise one-line host hardware hint for Settings TUI and PiDash `SettingsPanel`. */
export function formatHostResourcesHint(resources: HostResources = getHostResources()): string {
  const cpuLabel = resources.cpus === 1 ? "CPU" : "CPUs";
  return `Host: ${resources.cpus} ${cpuLabel} · ${resources.totalMemoryGb} GiB RAM`;
}

/** Test-only hook to override or clear cached host hardware resources. */
export function setHostResourcesForTests(override: HostResources | null): void {
  hostResourcesOverride = override
    ? { cpus: override.cpus, totalMemoryGb: override.totalMemoryGb }
    : null;
}

/** Test-only hook to re-detect host hardware resources and clear any override. */
export function resetHostResourcesCacheForTests(): void {
  hostResourcesOverride = null;
  cachedHostResources = detectHostResources();
}

/**
 * Parse and validate an explicit `provider/model-id` string for `advisor_model`.
 * Requires a non-empty provider before the first `/`, a non-empty model id after it,
 * and no whitespace characters. Returns `null` when malformed.
 */
export function parseAdvisorModelSpec(raw: string): { provider: string; model: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slashIdx);
  const model = trimmed.slice(slashIdx + 1);
  if (!provider || !model || model.startsWith("/") || model.endsWith("/")) return null;
  return { provider, model };
}

// ── File reading & schema-driven parsing ────────────────────────────

/**
 * Read raw JSON object from a settings file (preserving unknown keys).
 * Returns `{}` if the file does not exist, or `null` if it exists but cannot be parsed
 * as a JSON object (corrupt/array/primitive).
 */
export function readSettingsFile(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(stripJsonComments(readFileSync(filePath, "utf-8")));
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
    log.warn("settings file is not a JSON object", { path: filePath });
  } catch (error) {
    log.warn("settings read or parse failed", {
      path: filePath,
      error: error instanceof Error ? error.message.slice(0, 120) : String(error),
    });
  }
  return null;
}

/** Read the full raw settings object, returning `{}` when missing or unparseable (non-mutating callers). */
export function readSettingsObject(file: string | null): Record<string, unknown> {
  if (!file) return {};
  return readSettingsFile(file) ?? {};
}

/** Parse and validate all known schema keys from a settings file. */
export function parseSettingsFile(filePath: string): ProjectSettings {
  if (!existsSync(filePath)) return {};
  const raw = readSettingsFile(filePath);
  if (raw === null) return {};
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(SETTINGS_KEYS)) {
    if (!(key in raw)) continue;
    const validated = validateSetting(key, raw[key], { mode: "lenient" });
    if (validated.ok) {
      result[key] = validated.value;
    }
  }
  return result as ProjectSettings;
}

export function loadProjectSettings(cwd: string): ProjectSettings {
  return parseSettingsFile(getSettingsPath(cwd));
}

export function loadGlobalSettings(): ProjectSettings {
  return parseSettingsFile(getGlobalSettingsPath());
}

// ── Single coordinated layer cache ──────────────────────────────────

const SETTINGS_CACHE_TTL_MS = 30_000;
const SETTINGS_CACHE_MAX = 128;

interface CachedLayer {
  checkedAt: number;
  file: string | null;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  dev: bigint;
  parsed: ProjectSettings;
  migrated?: boolean;
}

const layerCache = getSharedSettingsCacheStore().layerCache;
const projectRootsCache = new Map<
  string,
  { checkedAt: number; realStart: string; dotGitKey: string; stopDirsKey: string; roots: string[] }
>();
const INHERITED_LOG_MAX = 512;
const inheritedLogged = new Set<string>();

function logAncestorInheritanceOnce(cwdRoot: string, key: string, inheritedFrom: string | null): void {
  const dedupeKey = `${cwdRoot}\0${key}\0${inheritedFrom ?? ""}`;
  if (inheritedLogged.has(dedupeKey)) return;
  if (inheritedLogged.size >= INHERITED_LOG_MAX) inheritedLogged.clear();
  inheritedLogged.add(dedupeKey);
  log.debug("setting_inherited_from_ancestor", { key, cwd: cwdRoot, inheritedFrom });
}

export interface SettingsWrittenEvent {
  filePath: string;
  changedKey?: string;
  scope?: SettingsScope;
  cwd?: string;
}

const settingsWrittenListeners = new Set<(event: SettingsWrittenEvent) => void>();

/** Subscribe to authorized in-process settings writes (`writeSettingsFile`). */
export function onSettingsWritten(listener: (event: SettingsWrittenEvent) => void): () => void {
  settingsWrittenListeners.add(listener);
  return () => {
    settingsWrittenListeners.delete(listener);
  };
}

/** Clear the unified settings cache (shared by getSetting, file-logger, TUI, and browser-ops). */
export function clearSettingsCache(): void {
  layerCache.clear();
  projectRootsCache.clear();
  warnedInvalidBoolEnvs.clear();
  inheritedLogged.clear();
  untrustedProjectFileCache.clear();
  untrustedProjectFileWarned.clear();
}

function readCachedLayerByKey(
  cacheKey: string,
  resolveFile: () => string | null,
  verifyFresh = false,
  allowMigrate = true,
): CachedLayer {
  const now = Date.now();
  const cached = layerCache.get(cacheKey);
  const needsMigrationRetry = allowMigrate && cached !== undefined && cached.file === null && cached.migrated === false;
  if (!verifyFresh && !needsMigrationRetry && cached && now - cached.checkedAt < SETTINGS_CACHE_TTL_MS) {
    layerCache.delete(cacheKey);
    layerCache.set(cacheKey, cached);
    return cached;
  }

  const file = resolveFile();
  let mtimeNs = 0n;
  let ctimeNs = 0n;
  let size = 0n;
  let ino = 0n;
  let dev = 0n;
  if (file) {
    try {
      const st = statSync(file, { bigint: true });
      mtimeNs = st.mtimeNs;
      ctimeNs = st.ctimeNs;
      size = st.size;
      ino = st.ino;
      dev = st.dev;
    } catch {
      mtimeNs = 0n;
      ctimeNs = 0n;
      size = 0n;
      ino = 0n;
      dev = 0n;
    }
  }
  if (
    cached &&
    cached.file === file &&
    cached.mtimeNs === mtimeNs &&
    cached.ctimeNs === ctimeNs &&
    cached.size === size &&
    cached.ino === ino &&
    cached.dev === dev
  ) {
    cached.checkedAt = now;
    if (allowMigrate) cached.migrated = true;
    layerCache.delete(cacheKey);
    layerCache.set(cacheKey, cached);
    return cached;
  }

  const parsed = file ? parseSettingsFile(file) : {};
  const entry: CachedLayer = {
    checkedAt: now,
    file,
    mtimeNs,
    ctimeNs,
    size,
    ino,
    dev,
    parsed,
    migrated: allowMigrate,
  };
  if (layerCache.size >= SETTINGS_CACHE_MAX) {
    const oldest = layerCache.keys().next().value;
    if (oldest !== undefined) layerCache.delete(oldest);
  }
  layerCache.set(cacheKey, entry);
  return entry;
}

function readCachedLayer(scope: SettingsScope, cwd: string, verifyFresh = false): CachedLayer {
  if (scope === "project") {
    const dir = join(resolveRepoRoot(cwd), ".pi");
    return readCachedLayerByKey(
      `project\0${dir}`,
      () => {
        const found = findSettingsFile(dir);
        return found !== null && !isGlobalSettingsFileAlias(found) ? found : null;
      },
      verifyFresh,
    );
  }
  if (globalSettingsPathOverride) {
    const override = globalSettingsPathOverride;
    return readCachedLayerByKey(
      `global-file\0${override}`,
      () => (existsSync(override) ? override : null),
      verifyFresh,
    );
  }
  const home = process.env.HOME || homedir();
  if (process.env.NODE_TEST_CONTEXT !== undefined && !isInsideTempTree(home)) {
    const testGlobal = join(tmpdir(), `pi-config-test-global-settings-${process.pid}.json`);
    return readCachedLayerByKey(
      `global-file\0${testGlobal}`,
      () => (existsSync(testGlobal) ? testGlobal : null),
      verifyFresh,
    );
  }
  const dir = join(home, ".pi");
  return readCachedLayerByKey(`global\0${dir}`, () => findSettingsFile(dir, { scope: "global" }), verifyFresh);
}

let passwdHomeLookupErrorLogged = false;
let userHomeResolverOverride: (() => string | null) | null = null;

/** Override OS passwd home lookup in tests (null restores `os.userInfo().homedir`). */
export function setUserHomeResolverForTests(resolver: (() => string | null) | null): void {
  userHomeResolverOverride = resolver;
  passwdHomeLookupErrorLogged = false;
  clearSettingsCache();
}

function readPasswdHomeDir(): string | null {
  try {
    const dir = userHomeResolverOverride ? userHomeResolverOverride() : userInfo().homedir;
    return dir && dir.trim() ? dir : null;
  } catch (err) {
    if (!passwdHomeLookupErrorLogged) {
      passwdHomeLookupErrorLogged = true;
      log.warn("passwd_home_lookup_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }
}

function collectHomeStopDirs(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const homes = new Set<string>();
  const add = (dir: string | null | undefined): void => {
    if (!dir || !dir.trim()) return;
    homes.add(nearestRealPath(dir));
  };
  if (env.HOME) add(env.HOME);
  add(homedir());
  add(readPasswdHomeDir());
  return homes;
}

interface AncestorStopSets {
  homeStops: Set<string>;
  tempStops: Set<string>;
  ceilingStops: Set<string>;
}

function collectAncestorStopSets(
  realStart: string,
  homeStops: Set<string>,
  env: NodeJS.ProcessEnv = process.env,
): AncestorStopSets {
  const tempStops = new Set<string>();
  const ceilingStops = new Set<string>();
  const addTo = (set: Set<string>, dir: string | null | undefined): void => {
    if (!dir || !dir.trim()) return;
    set.add(nearestRealPath(dir));
  };

  // Stop strictly before OS temp roots and active test temp ceilings.
  const selectedTmp =
    env !== process.env
      ? (env.TMPDIR || env.TMP || env.TEMP || "/tmp")
      : tmpdir();
  addTo(tempStops, selectedTmp);
  addTo(tempStops, "/tmp");
  addTo(tempStops, getTempTreeCeiling(realStart));

  // Honor GIT_CEILING_DIRECTORIES (same boundary semantics as git / tryResolveMainCheckoutRoot).
  const rawCeiling = env.GIT_CEILING_DIRECTORIES;
  if (rawCeiling) {
    for (const rawEntry of rawCeiling.split(delimiter)) {
      const trimmed = rawEntry.trim();
      if (trimmed && isAbsolute(trimmed)) addTo(ceilingStops, trimmed);
    }
  }

  return { homeStops, tempStops, ceilingStops };
}

/** True when canonical `ancestor` is a strict ancestor directory of canonical `descendant`. */
function isStrictAncestorDir(ancestor: string, descendant: string): boolean {
  const rel = relative(ancestor, descendant);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

type WalkStopReason = "none" | "home" | "dot_pi" | "ceiling" | "temp" | "fs_root";

interface WalkResult {
  stopReason: WalkStopReason;
  stopBoundary: string | null;
}

function classifyStopDir(dir: string, stops: AncestorStopSets): WalkResult | null {
  if (stops.homeStops.has(dir)) return { stopReason: "home", stopBoundary: dir };
  if (basename(dir) === ".pi") return { stopReason: "dot_pi", stopBoundary: dir };
  if (dirname(dir) === dir) return { stopReason: "fs_root", stopBoundary: dir };
  if (stops.ceilingStops.has(dir)) return { stopReason: "ceiling", stopBoundary: dir };
  if (stops.tempStops.has(dir)) return { stopReason: "temp", stopBoundary: dir };
  return null;
}

function walkBoundedUp(
  startReal: string,
  stops: AncestorStopSets,
  visited: Set<string>,
  roots: string[],
  allowStartAtStop = false,
): WalkResult {
  const startStop = classifyStopDir(startReal, stops);
  if (startStop !== null) {
    if (allowStartAtStop && startStop.stopReason !== "home" && startStop.stopReason !== "dot_pi" && startStop.stopReason !== "fs_root") {
      if (!visited.has(startReal)) {
        visited.add(startReal);
        roots.push(startReal);
      }
    }
    return startStop;
  }

  if (!visited.has(startReal)) {
    visited.add(startReal);
    roots.push(startReal);
  }

  let current = startReal;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return { stopReason: "fs_root", stopBoundary: parent };
    const parentStop = classifyStopDir(parent, stops);
    if (parentStop !== null) return parentStop;
    if (!visited.has(parent)) {
      visited.add(parent);
      roots.push(parent);
    }
    current = parent;
  }
}

/** Return the deepest enclosing `.pi` directory ancestor of `dir`, or `null`. */
function enclosingDotPiDir(dir: string): string | null {
  let current = dir;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return null;
    if (basename(parent) === ".pi") return parent;
    current = parent;
  }
}

/**
 * True when jumping from `realStart` to out-of-tree `realMain` would cross any active
 * isolation boundary (`.pi`, `GIT_CEILING_DIRECTORIES`, or OS temp root) that encloses
 * `realStart` — checked independently of `$HOME` so `$HOME` can never mask another stop.
 */
function crossesEnclosingIsolationBoundary(
  realStart: string,
  realMain: string,
  stops: AncestorStopSets,
): boolean {
  const dotPi = enclosingDotPiDir(realStart);
  if (dotPi !== null && !isStrictAncestorDir(dotPi, realMain)) return true;

  for (const ceiling of stops.ceilingStops) {
    if (isStrictAncestorDir(ceiling, realStart) && !isStrictAncestorDir(ceiling, realMain)) {
      return true;
    }
  }
  for (const tempStop of stops.tempStops) {
    if (isStrictAncestorDir(tempStop, realStart) && !isStrictAncestorDir(tempStop, realMain)) {
      return true;
    }
  }
  return false;
}

function canonicalStartDir(cwd: string): string {
  const startDir = repoRootResolverOverride !== null ? resolveRepoRoot(cwd) : resolve(cwd);
  try {
    return realpathSync(startDir);
  } catch {
    return nearestRealPath(startDir);
  }
}

/**
 * Pure-fs probe (zero `git` subprocess spawns) for the nearest `.git` entry along `roots`.
 * - `"dir"`: standard checkout whose root is already in `roots` — no worktree fallback needed.
 * - `"file"`: linked worktree or submodule gitfile — includes stat fingerprint so `verifyFresh`
 *   detects redirected checkout associations immediately.
 * - `"none"`: not inside a git checkout (or `.git` sits behind an isolation stop).
 */
function probeNearestDotGit(roots: readonly string[]): { kind: "dir" | "file" | "none"; key: string } {
  for (const dir of roots) {
    const dotGit = join(dir, ".git");
    try {
      const st = statSync(dotGit, { bigint: true });
      if (st.isDirectory()) {
        return { kind: "dir", key: `dir\0${dir}\0${st.dev}\0${st.ino}` };
      }
      if (st.isFile()) {
        return { kind: "file", key: `file\0${dir}\0${st.dev}\0${st.ino}\0${st.mtimeNs}\0${st.size}` };
      }
    } catch {
      /* absent */
    }
  }
  return { kind: "none", key: "none" };
}

/**
 * Return ordered directories to search bottom-to-top for `.pi/pi-config-settings.json`,
 * starting from canonical `cwd` itself (works for nested folders AND nested git repos alike).
 * Stops strictly before `$HOME` and the OS account home directory (`os.userInfo().homedir`),
 * any `.pi` directory component (isolating `.pi/tmp/`
 * and `.pi/sandboxes/`), OS temp roots, `GIT_CEILING_DIRECTORIES`, and filesystem root.
 * Because walk-up begins from `realpathSync(cwd)` (falling back to nearest canonical path),
 * symlinks escaping a parent directory never inherit that parent's settings.
 *
 * Out-of-tree linked git worktree fallback: if `cwd` is inside a linked worktree whose
 * main checkout root was not visited in `cwd`'s directory chain (and remains within any
 * isolation boundary enclosing `cwd`), appends the main checkout root and its bounded
 * ancestors.
 */
export function resolveProjectSettingsRoots(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { verifyFresh?: boolean },
): string[] {
  const realStart = canonicalStartDir(cwd);

  const homeStops = collectHomeStopDirs(env);
  const stops = collectAncestorStopSets(realStart, homeStops, env);
  const roots: string[] = [];
  const visited = new Set<string>();

  walkBoundedUp(realStart, stops, visited, roots, repoRootResolverOverride !== null);

  // Only invoke git main-checkout discovery when the nearest `.git` in `roots` is a gitfile
  // (linked worktree / submodule); normal `.git` directories are already in `visited` and
  // non-git dirs have no out-of-tree checkout — avoiding git spawns on hot non-git paths (#1194).
  if (repoRootResolverOverride === null && roots.length > 0 && probeNearestDotGit(roots).kind === "file") {
    const mainRoot = tryResolveMainCheckoutRoot(realStart, options);
    if (mainRoot !== null) {
      let realMain: string;
      try {
        realMain = realpathSync(mainRoot);
      } catch {
        realMain = nearestRealPath(mainRoot);
      }
      if (
        !visited.has(realMain) &&
        !isStrictAncestorDir(realMain, realStart) &&
        !crossesEnclosingIsolationBoundary(realStart, realMain, stops)
      ) {
        const mainStops = collectAncestorStopSets(realMain, homeStops, env);
        walkBoundedUp(realMain, mainStops, visited, roots);
      }
    }
  }

  return roots;
}

function serializeStopSets(stops: AncestorStopSets): string {
  return JSON.stringify([
    Array.from(stops.homeStops).sort(),
    Array.from(stops.tempStops).sort(),
    Array.from(stops.ceilingStops).sort(),
  ]);
}

function sameFileIdentity(pathA: string, pathB: string): boolean {
  if (nearestRealPath(pathA) === nearestRealPath(pathB)) return true;
  try {
    const a = statSync(pathA, { bigint: true });
    const b = statSync(pathB, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function isGlobalSettingsFileAlias(candidatePath: string): boolean {
  const globalPath = getGlobalSettingsPath({ migrate: false });
  if (sameFileIdentity(candidatePath, globalPath)) return true;
  const legacyGlobal = join(dirname(globalPath), LEGACY_SETTINGS_FILENAME);
  if (sameFileIdentity(candidatePath, legacyGlobal)) return true;
  const migratedGlobal = join(dirname(globalPath), `${LEGACY_SETTINGS_FILENAME}${LEGACY_MIGRATED_SUFFIX}`);
  return sameFileIdentity(candidatePath, migratedGlobal);
}

function getCachedProjectSettingsRoots(
  cwd: string,
  verifyFresh = false,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const now = Date.now();
  const cacheKey = `${cwd}\0${env.HOME ?? ""}\0${env.TMPDIR ?? ""}\0${env.TMP ?? ""}\0${env.TEMP ?? ""}\0${env.GIT_CEILING_DIRECTORIES ?? ""}\0${repoRootResolverOverride ? "1" : "0"}`;
  const cached = projectRootsCache.get(cacheKey);
  if (cached && now - cached.checkedAt < SETTINGS_CACHE_TTL_MS) {
    if (!verifyFresh) {
      projectRootsCache.delete(cacheKey);
      projectRootsCache.set(cacheKey, cached);
      return cached.roots;
    }
    // On verifyFresh, revalidate canonical start dir, canonical stop boundaries (e.g.
    // retargeted GIT_CEILING_DIRECTORIES symlink), and nearest .git stat identity cheaply
    // without spawning git for standard checkouts / non-git dirs (#1194). For linked worktrees
    // or submodules (`.git` is a gitfile), always re-resolve fresh so metadata edits behind the
    // gitfile take effect immediately.
    const currentRealStart = canonicalStartDir(cwd);
    const currentStops = collectAncestorStopSets(currentRealStart, collectHomeStopDirs(env), env);
    const dotGitProbe = probeNearestDotGit(cached.roots);
    if (
      currentRealStart === cached.realStart &&
      serializeStopSets(currentStops) === cached.stopDirsKey &&
      dotGitProbe.kind !== "file" &&
      dotGitProbe.key === cached.dotGitKey
    ) {
      projectRootsCache.delete(cacheKey);
      projectRootsCache.set(cacheKey, cached);
      return cached.roots;
    }
  }
  const realStart = canonicalStartDir(cwd);
  const stopDirsKey = serializeStopSets(collectAncestorStopSets(realStart, collectHomeStopDirs(env), env));
  const roots = resolveProjectSettingsRoots(cwd, env, { verifyFresh });
  const dotGitKey = probeNearestDotGit(roots).key;
  if (projectRootsCache.size >= SETTINGS_CACHE_MAX) {
    const oldest = projectRootsCache.keys().next().value;
    if (oldest !== undefined) projectRootsCache.delete(oldest);
  }
  projectRootsCache.set(cacheKey, { checkedAt: now, realStart, dotGitKey, stopDirsKey, roots });
  return roots;
}

function readProjectDirLayer(
  root: string,
  allowMigrate: boolean,
  verifyFresh: boolean,
): CachedLayer | null {
  const dir = join(root, ".pi");
  // Migrate legacy `.jsonc` only for `cwd` itself or its own repo root — never for enclosing ancestors.
  // Reject global-file aliases (symlinks or hard links) BEFORE parsing/caching so global migration
  // can never leave a cached global entry masquerading as a project layer.
  const layer = readCachedLayerByKey(
    `project\0${dir}`,
    () => {
      const found = findSettingsFile(dir, allowMigrate ? undefined : { migrate: false });
      return found !== null && !isGlobalSettingsFileAlias(found) ? found : null;
    },
    verifyFresh,
    allowMigrate,
  );
  if (layer.file !== null && isGlobalSettingsFileAlias(layer.file)) {
    return null;
  }
  return layer;
}

function shouldAllowAncestorMigration(
  cwd: string,
  root: string,
  index: number,
  ownRepoRootRealRef: { value: string | undefined },
): boolean {
  if (index === 0) return true;
  // Fast path: skip resolveRepoRoot (and any git spawn) when no legacy `.jsonc` file exists.
  if (!existsSync(join(root, ".pi", LEGACY_SETTINGS_FILENAME))) return false;
  if (ownRepoRootRealRef.value === undefined) {
    ownRepoRootRealRef.value = nearestRealPath(resolveRepoRoot(cwd));
  }
  return nearestRealPath(root) === ownRepoRootRealRef.value;
}

function readCachedProjectLayerChain(
  cwd: string,
  verifyFresh = false,
  env: NodeJS.ProcessEnv = process.env,
): { immediateRoot: string; layers: CachedLayer[] } {
  const roots = getCachedProjectSettingsRoots(cwd, verifyFresh, env);
  const immediateRoot = roots[0] ?? resolve(cwd);
  const ownRepoRootRealRef: { value: string | undefined } = { value: undefined };
  const layers: CachedLayer[] = [];

  for (let i = 0; i < roots.length; i++) {
    const root = roots[i]!;
    const allowMigrate = shouldAllowAncestorMigration(cwd, root, i, ownRepoRootRealRef);
    const layer = readProjectDirLayer(root, allowMigrate, verifyFresh);
    if (layer !== null) layers.push(layer);
  }

  return { immediateRoot, layers };
}

function resolveProjectOutsideCwdAccess(
  layers: CachedLayer[],
): { mode: OutsideCwdAccessMode | null; file: string | null; inherited: boolean } {
  let strongest: OutsideCwdAccessMode | null = null;
  let winningFile: string | null = null;
  let winningIndex = -1;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]!;
    const mode = parseOutsideCwdMode((layer.parsed as Record<string, unknown>).outside_cwd_access);
    if (mode === null) continue;
    if (strongest === null || OUTSIDE_CWD_RANK[mode] > OUTSIDE_CWD_RANK[strongest]) {
      strongest = mode;
      winningFile = layer.file;
      winningIndex = i;
    }
  }
  return { mode: strongest, file: winningFile, inherited: winningIndex > 0 };
}

/**
 * Return parsed global and immediate project settings through the coordinated layer cache
 * (invalidated automatically on `writeSettingsFile` / `clearSettingsCache` / TTL / stat).
 * Pass `{ verifyFresh: true }` for security-sensitive authorization paths so external
 * file edits, replacements, or deletions are detected immediately via stat identity
 * (`file`, `mtimeMs`, `size`, `ino`, `dev`) while keeping JSON parsing cached when unchanged.
 *
 * Note: `project` reflects ONLY the immediate `resolveRepoRoot(cwd)` file so write-side
 * CAS checks and trust-scoped allowlists never mix repos. Use `getEffectiveSettingsLayers`
 * when displaying or inspecting inherited project settings.
 */
export function getCachedSettingsLayers(
  cwd: string,
  options?: { verifyFresh?: boolean },
): { global: ProjectSettings; project: ProjectSettings } {
  const verifyFresh = options?.verifyFresh === true;
  return {
    global: readCachedLayer("global", cwd, verifyFresh).parsed,
    project: readCachedLayer("project", cwd, verifyFresh).parsed,
  };
}

/**
 * Security `string_list` keys whose runtime enforcement anchors strictly to the immediate
 * repository root (`getSettingsPath(cwd)`) and unions with global — never inherited from
 * ancestor repositories or overridden by subfolder `.pi/` files.
 */
const REPO_ANCHORED_UNION_LIST_KEYS: ReadonlySet<string> = new Set([
  "dangerous_command_allowlist",
  "restricted_folders",
  "outside_cwd_allowlist",
  "outside_symlinks_cwd_allowlist",
]);

/**
 * Return parsed global settings and effective project settings merged across the bounded
 * canonical ancestor chain (`nested > parent > grandparent`, `global_only` excluded,
 * repo-anchored unioned security lists read strictly from the immediate repo root, and
 * most-restrictive-wins for `outside_cwd_access`).
 */
export function getEffectiveSettingsLayers(
  cwd: string,
  options?: { verifyFresh?: boolean },
): { global: ProjectSettings; project: ProjectSettings } {
  const verifyFresh = options?.verifyFresh === true;
  const global = readCachedLayer("global", cwd, verifyFresh).parsed;
  const { layers } = readCachedProjectLayerChain(cwd, verifyFresh);

  const merged: Record<string, unknown> = {};
  for (const layer of layers) {
    for (const [key, val] of Object.entries(layer.parsed as Record<string, unknown>)) {
      if (val === undefined) continue;
      if (key === "outside_cwd_access" || REPO_ANCHORED_UNION_LIST_KEYS.has(key)) continue;
      const def = SETTINGS_KEYS[key];
      if (!def || def.global_only) continue;
      if (!(key in merged)) {
        merged[key] = val;
      }
    }
  }

  const immediateProject = readCachedLayer("project", cwd, verifyFresh).parsed as Record<string, unknown>;
  for (const key of REPO_ANCHORED_UNION_LIST_KEYS) {
    if (immediateProject[key] !== undefined) {
      merged[key] = immediateProject[key];
    }
  }

  const outsideCwd = resolveProjectOutsideCwdAccess(layers);
  if (outsideCwd.mode !== null) {
    merged.outside_cwd_access = outsideCwd.mode;
  }

  return { global, project: merged as ProjectSettings };
}

// ── Unified resolution & source detection ───────────────────────────

export interface ResolvedSetting<T = AnySettingValue> {
  value: T;
  source: SettingSource;
  path?: string | null;
}

/** Return a fresh copy of a setting's schema default value (avoids mutating shared arrays/objects). */
export function cloneDefaultValue(def: SettingsKeyDef): AnySettingValue {
  return def.type === "string_list"
    ? (Array.isArray(def.default) ? [...(def.default as string[])] : [])
    : def.type === "remote_machines"
      ? (Array.isArray(def.default) ? (def.default as RemoteMachineRecord[]).map((m) => ({ ...m })) : [])
      : def.type === "agent_overrides"
        ? (typeof def.default === "object" && def.default !== null ? { ...(def.default as AgentOverrides) } : {})
        : def.type === "tool_permissions"
          ? (typeof def.default === "object" && def.default !== null ? { ...(def.default as ToolPermissions) } : {})
          : (def.default as AnySettingValue);
}

/** Return true when `value` is deep-equal to the setting's schema default. */
export function isDefaultSettingValue(def: SettingsKeyDef, value: unknown): boolean {
  return def.type === "tool_permissions"
    ? isOrderSensitiveDeepEqual(value, def.default)
    : isDeepStrictEqual(value, def.default);
}

/** Return the parsed environment-variable value for `key`, or `undefined` when unset/invalid. */
export function getSettingEnvValue(key: string): AnySettingValue | undefined {
  const def = SETTINGS_KEYS[key];
  if (!def) return undefined;
  return parseEnvSetting(key, def) as AnySettingValue | undefined;
}

const UNTRACKED_PROJECT_ONLY_KEYS: ReadonlySet<string> = new Set([
  "decision_model_enabled",
  "decision_model_provider",
  "decision_model_id",
  "decision_model_timeout_ms",
  // A cloned repository must not choose where prompts go.
  "default_provider",
  "default_model",
]);

const untrustedProjectFileCache = new Map<string, { untrusted: boolean; expiresAt: number }>();
const untrustedProjectFileWarned = new Set<string>();
const UNTRUSTED_PROJECT_CACHE_TTL_MS = 30_000;

/**
 * Return `true` when a project settings file is git-tracked, traverses a symlink,
 * or cannot be verified via git (fail-closed). Untracked local files and non-git
 * directories return `false` so local user project overrides still work while
 * cloned repos cannot smuggle `decision_model_*` settings (#1856).
 */
function isProjectSettingsFileUntrusted(root: string, filePath: string): boolean {
  const now = Date.now();
  const cached = untrustedProjectFileCache.get(filePath);
  if (cached && cached.expiresAt > now) {
    return cached.untrusted;
  }
  const dirLstat = (() => {
    try {
      return lstatSync(dirname(filePath));
    } catch {
      return null;
    }
  })();
  const fileLstat = (() => {
    try {
      return lstatSync(filePath);
    } catch {
      return null;
    }
  })();
  if ((dirLstat && dirLstat.isSymbolicLink()) || (fileLstat && fileLstat.isSymbolicLink())) {
    untrustedProjectFileCache.set(filePath, { untrusted: true, expiresAt: now + UNTRUSTED_PROJECT_CACHE_TTL_MS });
    return true;
  }
  try {
    const out = execFileSync("git", ["ls-files", "--error-unmatch", filePath], {
      cwd: root,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (out) {
      untrustedProjectFileCache.set(filePath, { untrusted: true, expiresAt: now + UNTRUSTED_PROJECT_CACHE_TTL_MS });
      return true;
    }
    return false;
  } catch (err: any) {
    const status = typeof err?.status === "number" ? err.status : null;
    const stderr = String(err?.stderr ?? "");
    // Exit 1 (untracked) or exit 128 ("not a git repository") means the file is NOT git-tracked.
    if (status === 1 || (status === 128 && /not a git repository/i.test(stderr))) {
      return false;
    }
    // Transient git failure -> fail closed for this lookup without caching.
    return true;
  }
}

/**
 * Resolve a setting value and its winning source (`P` | `E` | `G` | `D`) through the
 * single coordinated cache and schema validator. Returns `null` for unknown keys.
 *
 * Precedence: Project (`P`, skipped for `global_only`) > Env (`E`) > Global (`G`) > Default (`D`).
 * A Global value deep-equal to `def.default` reports `source: "D"` so seeded global defaults
 * never masquerade as user overrides.
 *
 * Pass `{ audit: true }` only from low-frequency bootstrap callers (e.g. `file-logger.ts`,
 * cached 30s per logger) so hot `getSetting` calls never append to the bypass logger.
 */
export function resolveSetting(
  cwd: string,
  key: string,
  options?: { audit?: boolean; verifyFresh?: boolean },
): ResolvedSetting | null {
  const def = SETTINGS_KEYS[key];
  if (!def) return null;
  const audit = options?.audit === true;
  const verifyFresh = options?.verifyFresh === true;

  if (key === "outside_cwd_access") {
    const envVal = parseOutsideCwdMode(process.env.PI_OUTSIDE_CWD_ACCESS);
    const isInheritedChild =
      process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_COMS_SUPERVISED_PEER === "1";
    const inherited = isInheritedChild ? parseOutsideCwdMode(process.env.PI_CWD_BOUNDARY_MODE) : null;
    let value: OutsideCwdAccessMode;
    let source: SettingSource;
    let filePath: string | undefined;
    if (envVal) {
      value = envVal;
      source = "E";
    } else {
      const { immediateRoot, layers: projectLayers } = readCachedProjectLayerChain(cwd, verifyFresh);
      const projectResolved = resolveProjectOutsideCwdAccess(projectLayers);
      const globalLayer = readCachedLayer("global", cwd, verifyFresh);
      const globalMode = parseOutsideCwdMode((globalLayer.parsed as Record<string, unknown>)[key]);
      const pEff: OutsideCwdAccessMode = projectResolved.mode ?? "allow";
      const gEff: OutsideCwdAccessMode = globalMode ?? "allow";
      if (OUTSIDE_CWD_RANK[gEff] >= OUTSIDE_CWD_RANK[pEff] && globalMode && globalMode !== "allow") {
        value = gEff;
        source = "G";
        filePath = globalLayer.file ?? undefined;
      } else if (projectResolved.mode !== null) {
        value = pEff;
        source = "P";
        filePath = projectResolved.file ?? undefined;
        if (projectResolved.inherited) {
          logAncestorInheritanceOnce(immediateRoot, key, projectResolved.file);
        }
      } else {
        value = "allow";
        source = "D";
      }
    }
    if (inherited && OUTSIDE_CWD_RANK[inherited] > OUTSIDE_CWD_RANK[value]) {
      value = inherited;
      source = "E";
      filePath = undefined;
    }
    if (audit) logResolvedSettingIfChanged({ key, source, value }, value);
    return filePath ? { value, source, path: filePath } : { value, source };
  }

  if (!def.global_only) {
    const roots = getCachedProjectSettingsRoots(cwd, verifyFresh);
    const immediateRoot = roots[0] ?? resolve(cwd);
    const ownRepoRootRealRef: { value: string | undefined } = { value: undefined };
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i]!;
      const allowMigrate = shouldAllowAncestorMigration(cwd, root, i, ownRepoRootRealRef);
      const projectLayer = readProjectDirLayer(root, allowMigrate, verifyFresh);
      if (projectLayer === null) continue;
      const projectVal = (projectLayer.parsed as Record<string, unknown>)[key];
      if (projectVal !== undefined) {
        if (UNTRACKED_PROJECT_ONLY_KEYS.has(key) && projectLayer.file && isProjectSettingsFileUntrusted(root, projectLayer.file)) {
          if (!untrustedProjectFileWarned.has(projectLayer.file)) {
            untrustedProjectFileWarned.add(projectLayer.file);
            log.warn("decision_model_project_setting_ignored_untrusted", {
              key,
              file: projectLayer.file,
              reason: "git-tracked or symlinked project settings file cannot enable/reconfigure decision_model_*",
            });
          }
          continue;
        }
        if (i > 0) {
          logAncestorInheritanceOnce(immediateRoot, key, projectLayer.file);
        }
        if (audit) logResolvedSettingIfChanged({ key, source: "project", path: projectLayer.file }, projectVal);
        return { value: projectVal as AnySettingValue, source: "P", path: projectLayer.file };
      }
    }
  }

  const envVal = parseEnvSetting(key, def);
  if (envVal !== undefined) {
    if (audit) logResolvedSettingIfChanged({ key, source: "environment" }, envVal);
    return { value: envVal as AnySettingValue, source: "E" };
  }

  const globalLayer = readCachedLayer("global", cwd, verifyFresh);
  const globalVal = (globalLayer.parsed as Record<string, unknown>)[key];
  if (globalVal !== undefined) {
    if (isDefaultSettingValue(def, globalVal)) {
      if (audit) logResolvedSettingIfChanged({ key, source: "default", path: globalLayer.file }, globalVal);
      return { value: cloneDefaultValue(def), source: "D" };
    }
    if (audit) logResolvedSettingIfChanged({ key, source: "global", path: globalLayer.file }, globalVal);
    return { value: globalVal as AnySettingValue, source: "G", path: globalLayer.file };
  }

  if (audit) logResolvedSettingIfChanged({ key, source: "default" }, undefined);
  return { value: cloneDefaultValue(def), source: "D" };
}

/**
 * Resolve a setting strictly for the requested editor scope (`global` vs `project`).
 *
 * - `global`: inspects ONLY the Global layer (`G` when set in global and differing from
 *   `def.default`, `D` + default when unset or equal to `def.default` — NEVER leaks Project `P`
 *   overrides).
 * - `project`: inspects Project first (`P` when set), then Env (`E`), inherited Global (`G` when
 *   differing from `def.default`, else `D`), and schema Default (`D`). For `global_only` keys,
 *   skips the Project layer.
 */
export function resolveSettingForScope(
  cwd: string,
  key: string,
  scope: SettingsScope,
  snapshot?: SettingsSourceSnapshot,
): ResolvedSetting | null {
  const def = SETTINGS_KEYS[key];
  if (!def) return null;

  if (scope === "global") {
    const globalParsed = snapshot ? snapshot.global : readCachedLayer("global", cwd).parsed;
    const globalVal = globalParsed ? (globalParsed as Record<string, unknown>)[key] : undefined;
    if (globalVal !== undefined && !isDefaultSettingValue(def, globalVal)) {
      return { value: globalVal as AnySettingValue, source: "G", path: getGlobalSettingsPath() };
    }
    return { value: cloneDefaultValue(def), source: "D" };
  }

  if (key === "outside_cwd_access") {
    const envVal = parseOutsideCwdMode(process.env.PI_OUTSIDE_CWD_ACCESS);
    const isInheritedChild =
      process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_COMS_SUPERVISED_PEER === "1";
    const inherited = isInheritedChild ? parseOutsideCwdMode(process.env.PI_CWD_BOUNDARY_MODE) : null;
    let value: OutsideCwdAccessMode;
    let source: SettingSource;
    let filePath: string | undefined;
    if (envVal) {
      value = envVal;
      source = "E";
    } else {
      const projectParsed = snapshot ? snapshot.project : getEffectiveSettingsLayers(cwd).project;
      const globalParsed = snapshot ? snapshot.global : readCachedLayer("global", cwd).parsed;
      const projectMode = projectParsed ? parseOutsideCwdMode((projectParsed as Record<string, unknown>)[key]) : null;
      const globalMode = globalParsed ? parseOutsideCwdMode((globalParsed as Record<string, unknown>)[key]) : null;
      const pEff: OutsideCwdAccessMode = projectMode ?? "allow";
      const gEff: OutsideCwdAccessMode = globalMode ?? "allow";
      if (OUTSIDE_CWD_RANK[gEff] >= OUTSIDE_CWD_RANK[pEff] && globalMode && globalMode !== "allow") {
        value = gEff;
        source = "G";
        filePath = getGlobalSettingsPath();
      } else if (projectMode !== null) {
        value = pEff;
        source = "P";
        filePath = resolveSetting(cwd, key)?.path ?? getSettingsPath(cwd);
      } else {
        value = "allow";
        source = "D";
      }
    }
    if (inherited && OUTSIDE_CWD_RANK[inherited] > OUTSIDE_CWD_RANK[value]) {
      value = inherited;
      source = "E";
      filePath = undefined;
    }
    return filePath ? { value, source, path: filePath } : { value, source };
  }

  if (!def.global_only) {
    const projectParsed = snapshot ? snapshot.project : getEffectiveSettingsLayers(cwd).project;
    const projectVal = projectParsed ? (projectParsed as Record<string, unknown>)[key] : undefined;
    if (projectVal !== undefined) {
      const winningPath = snapshot ? getSettingsPath(cwd) : (resolveSetting(cwd, key)?.path ?? getSettingsPath(cwd));
      return { value: projectVal as AnySettingValue, source: "P", path: winningPath };
    }
  }

  const envVal = parseEnvSetting(key, def);
  if (envVal !== undefined) {
    return { value: envVal as AnySettingValue, source: "E" };
  }

  const globalParsed = snapshot ? snapshot.global : readCachedLayer("global", cwd).parsed;
  const globalVal = globalParsed ? (globalParsed as Record<string, unknown>)[key] : undefined;
  if (globalVal !== undefined && !isDefaultSettingValue(def, globalVal)) {
    return { value: globalVal as AnySettingValue, source: "G", path: getGlobalSettingsPath() };
  }

  return { value: cloneDefaultValue(def), source: "D" };
}

const OUTSIDE_CWD_RANK: Record<OutsideCwdAccessMode, number> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

function parseOutsideCwdMode(raw: unknown): OutsideCwdAccessMode | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  return norm === "allow" || norm === "ask" || norm === "deny" ? norm : null;
}

function stricterOutsideCwdMode(a: OutsideCwdAccessMode, b: OutsideCwdAccessMode): OutsideCwdAccessMode {
  return OUTSIDE_CWD_RANK[a] >= OUTSIDE_CWD_RANK[b] ? a : b;
}

/**
 * Resolve effective `outside_cwd_access` mode with security-first precedence:
 * - Global and project layers use **most-restrictive-wins** (`deny > ask > allow`)
 *   so a cloned repo's `.pi/pi-config-settings.json` can never weaken a stricter global setting.
 * - Explicit `PI_OUTSIDE_CWD_ACCESS` env var overrides the file layers (operator override).
 * - Inherited `PI_CWD_BOUNDARY_MODE` (propagated to subagent children) can only tighten,
 *   never loosen, the active mode.
 */
export function resolveEffectiveOutsideCwdAccess(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): OutsideCwdAccessMode {
  const envOverride = parseOutsideCwdMode(env.PI_OUTSIDE_CWD_ACCESS);
  let effective: OutsideCwdAccessMode;
  if (envOverride) {
    effective = envOverride;
  } else {
    const globalLayer = readCachedLayer("global", cwd, true);
    const { layers: projectLayers } = readCachedProjectLayerChain(cwd, true, env);
    const globalMode = parseOutsideCwdMode((globalLayer.parsed as Record<string, unknown>).outside_cwd_access) ?? "allow";
    const projectMode = resolveProjectOutsideCwdAccess(projectLayers).mode ?? "allow";
    effective = stricterOutsideCwdMode(globalMode, projectMode);
  }
  const isInheritedChild = env.PI_SUBAGENT_CHILD === "1" || env.PI_COMS_SUPERVISED_PEER === "1";
  const inherited = isInheritedChild ? parseOutsideCwdMode(env.PI_CWD_BOUNDARY_MODE) : null;
  if (inherited) {
    effective = stricterOutsideCwdMode(effective, inherited);
  }
  return effective;
}

/**
 * Get a typed setting value for any key defined in `settings-keys.json`.
 * Resolution: project file → env var → global ~/.pi/pi-config-settings.json → default.
 */
export function getSetting<K extends SettingKey>(cwd: string, key: K): SettingValue<K> {
  const resolved = resolveSetting(cwd, key);
  return (resolved ? resolved.value : false) as SettingValue<K>;
}

/**
 * True when this Pi host is configured in remote-hub mode (`pi_ws_remote_url` set in global
 * settings or `PI_WS_REMOTE_URL` env). In remote-hub mode, Pi connects directly as a `/ws/peer`
 * to the remote hub and skips spawning all local daemons.
 */
export function isRemoteHubMode(cwd: string = process.cwd()): boolean {
  return Boolean(String(getSetting(cwd, "pi_ws_remote_url") || "").trim());
}

/**
 * Return the configured remote-hub target (`{ url, token }`) when `pi_ws_remote_url` is set,
 * or `null` when operating in standard local-hub mode.
 */
export function getRemoteHubConfig(cwd: string = process.cwd()): { url: string; token: string } | null {
  const url = String(getSetting(cwd, "pi_ws_remote_url") || "").trim();
  if (!url) return null;
  const token = String(getSetting(cwd, "pi_ws_remote_token") || "").trim();
  return { url, token };
}

/** Actionable hint shown when `remote_machines_enabled` is off. */
export const REMOTE_MACHINES_DISABLED_HINT =
  "Remote machines pool is disabled. Enable global setting remote_machines_enabled (in /pi-config-settings → Remote Machines, PiDash Settings, or PI_REMOTE_MACHINES_ENABLED=1) to use remote machines.";

/** Return true when the global `remote_machines_enabled` gate is turned on. */
export function isRemoteMachinesEnabled(cwd: string = process.cwd()): boolean {
  return getSetting(cwd, "remote_machines_enabled") === true;
}

/** Return the configured static hub bearer token (`pi_ws_hub_token` / `PI_WS_HUB_TOKEN`), or `""` if unset. */
export function getPiWsHubToken(cwd: string = process.cwd()): string {
  return String(getSetting(cwd, "pi_ws_hub_token") || "").trim();
}

/**
 * Bind address of a server next to the hub: `PI_WS_BIND`, global `pi_ws_bind`, then the server's own variable and
 * global key. `statuspage_server.py` uses the same order.
 *
 * `resolveSetting` reports an explicitly stored default as source "D", and the server treats the presence of a key as
 * a decision, so this looks into the global file itself.
 */
function resolveBindNextToHub(cwd: string, ownKey: "pidash_bind" | "pidiff_bind" | "statuspage_bind"): { bind: string; fromHub: boolean } {
  const globalSettings = readSettingsFile(getGlobalSettingsPath());
  for (const [key, fromHub] of [["pi_ws_bind", true], [ownKey, false]] as const) {
    const env = resolveSetting(cwd, key);
    if (env?.source === "E") return { bind: parseBindAddress(env.value) ?? DEFAULT_BIND_ADDRESS, fromHub };
    if (globalSettings && Object.prototype.hasOwnProperty.call(globalSettings, key)) {
      return { bind: parseBindAddress(globalSettings[key]) ?? DEFAULT_BIND_ADDRESS, fromHub };
    }
  }
  return { bind: DEFAULT_BIND_ADDRESS, fromHub: false };
}

/** `remoteReadOnly`: exposed only through the hub's bind. */
export function resolveStatuspageBind(cwd: string): { bind: string; remoteReadOnly: boolean } {
  const { bind, fromHub } = resolveBindNextToHub(cwd, "statuspage_bind");
  return { bind, remoteReadOnly: fromHub };
}

export const resolvePidashBind = (cwd: string): string => resolveBindNextToHub(cwd, "pidash_bind").bind;
export const resolvePidiffBind = (cwd: string): string => resolveBindNextToHub(cwd, "pidiff_bind").bind;

let inMemoryFallbackHubToken: string | null = null;

function isHeadlessSettingsChildEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_SUBAGENT_CHILD === "1" || env.PI_COMS_SUPERVISED_PEER === "1";
}

/**
 * Return the reusable static hub token (`pi_ws_hub_token`), auto-generating and persisting it
 * ONCE to global `~/.pi/pi-config-settings.json` (`0o600`) when unset.
 */
export function ensurePiWsHubToken(cwd: string = process.cwd()): string {
  clearSettingsCache();
  const existing = getPiWsHubToken(cwd);
  if (existing) {
    inMemoryFallbackHubToken = null;
    return existing;
  }
  const generated = mintStaticHubToken();
  if (isHeadlessSettingsChildEnv()) {
    log.debug("pi_ws_hub_token_persist_skipped", { reason: "headless_child" });
    if (!inMemoryFallbackHubToken) inMemoryFallbackHubToken = generated;
    return inMemoryFallbackHubToken;
  }
  // First attempt CAS insert when key is absent; if key exists as "", replace empty value.
  let saved = updateSettingsTransaction(cwd, "global", [
    { key: "pi_ws_hub_token", value: generated, expected: { exists: false } },
  ]);
  if (!saved.ok && saved.reason === "conflict") {
    clearSettingsCache();
    const raced = getPiWsHubToken(cwd);
    if (raced) return raced;
    saved = updateSettingsTransaction(cwd, "global", [
      { key: "pi_ws_hub_token", value: generated, expected: { exists: true, value: "" } },
    ]);
    if (!saved.ok && saved.reason === "conflict") {
      clearSettingsCache();
      const raced2 = getPiWsHubToken(cwd);
      if (raced2) return raced2;
    }
  }
  if (saved.ok) {
    inMemoryFallbackHubToken = null;
    return generated;
  }
  // E.g. under NODE_TEST_CONTEXT without a temp global settings path — keep a process-local fallback
  // so tests never touch real ~/.pi/pi-config-settings.json.
  log.debug("pi_ws_hub_token_persist_skipped", { reason: saved.reason, error: saved.error });
  if (!inMemoryFallbackHubToken) inMemoryFallbackHubToken = generated;
  return inMemoryFallbackHubToken;
}

/**
 * Dynamic-key variant for callers that build setting keys at runtime (e.g.
 * `rules.ts` `{{SETTINGS:...}}`, `file-logger.ts`). Prefer typed `getSetting`
 * when the key is statically known.
 */
export function getSettingDynamic(cwd: string, key: string): AnySettingValue {
  const resolved = resolveSetting(cwd, key);
  return resolved ? resolved.value : false;
}

export interface SettingsSourceSnapshot {
  project: ProjectSettings | null;
  global: ProjectSettings | null;
}

/** Read effective project and global parsed settings once so per-key source detection avoids N×2 file reads. */
export function loadSettingsSourceSnapshot(cwd: string): SettingsSourceSnapshot {
  const { global, project } = getEffectiveSettingsLayers(cwd, { verifyFresh: true });
  return {
    project: Object.keys(project).length > 0 ? project : null,
    global: Object.keys(global).length > 0 ? global : null,
  };
}

// ── Locked atomic persistence, backups & edit sessions ──────────────

/** Thrown instead of writing when the target file cannot be parsed. */
export class SettingsFileCorruptError extends Error {
  constructor(readonly filePath: string) {
    super(`refusing to overwrite unparseable settings file: ${filePath}`);
    this.name = "SettingsFileCorruptError";
    log.error("settings_write_refused_corrupt", { filePath });
  }
}

/** Thrown when the previous version could not be preserved, so nothing is written. */
export class SettingsBackupError extends Error {
  constructor(readonly filePath: string, readonly cause?: unknown) {
    super(`refusing to write settings without a backup: ${filePath}`);
    this.name = "SettingsBackupError";
  }
}

/** Path of the newest previous-version copy kept next to a settings file. */
export function settingsBackupPath(filePath: string, slot = 1): string {
  return `${filePath}.bak.${slot}`;
}

/** The cwd whose settings govern this file: project root for a project file, null for global. */
function settingCwdFor(filePath: string): string | null {
  const parent = dirname(filePath);
  if (basename(parent) === ".pi") {
    const root = dirname(parent);
    if (root === homedir()) return null;
    return root;
  }
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

/** Backup retention for this file: project setting where owned by a project, env/default for global. */
function backupCountFor(filePath: string): number {
  const def = SETTINGS_KEYS.settings_backup_count;
  const fallback = Number(def?.default ?? 5);
  const min = Number(def?.min ?? 0);
  const max = Number(def?.max ?? 20);
  const accept = (value: number): number | null =>
    Number.isInteger(value) && value >= min && value <= max ? value : null;

  const raw = process.env.PI_SETTINGS_BACKUP_COUNT;
  const envCount = raw !== undefined && raw.trim() !== "" ? accept(Number(raw)) : null;
  if (raw !== undefined && raw.trim() !== "" && envCount === null) {
    log.warn("settings_backup_count_invalid", { raw, min, max, fallback });
  }

  const cwd = settingCwdFor(filePath);
  if (cwd !== null) {
    const resolved = accept(Number(getSetting(cwd, "settings_backup_count")));
    if (resolved !== null) return resolved;
  }
  return envCount ?? fallback;
}

/** Drop slots beyond the configured count, so lowering retention removes old copies. */
function pruneExtraBackups(filePath: string, count: number): void {
  const prefix = `${basename(filePath)}.bak.`;
  let entries: string[] = [];
  try {
    entries = readdirSync(dirname(filePath));
  } catch (e: unknown) {
    log.warn("settings_backup_prune_scan_failed", { filePath, error: e instanceof Error ? e.message : String(e) });
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const slot = Number(name.slice(prefix.length));
    if (!Number.isFinite(slot) || slot <= count) continue;
    try {
      unlinkSync(join(dirname(filePath), name));
    } catch (e: unknown) {
      log.warn("settings_backup_prune_failed", { filePath, slot: name, error: e instanceof Error ? e.message : String(e) });
    }
  }
}

let editSessionDepth = 0;
const backedUpInSession = new Set<string>();
const createdInSession = new Set<string>();
const visitSnapshots = new Set<string>();

function visitSnapshotPath(filePath: string): string {
  return `${filePath}.bak.visit-${process.pid}`;
}

/** Reusable 4-byte buffer for synchronous lock backoff. */
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

/** Serialize read-modify-write and backup-chain mutations across processes with an O_EXCL pid lockfile. */
export function withSettingsFileLock<T>(filePath: string, fn: () => T): T {
  const lockPath = `${filePath}.bak.lock`;
  let locked = false;
  try {
    for (let attempt = 0; attempt < 100 && !locked; attempt++) {
      try {
        writeFileSync(lockPath, String(process.pid), { flag: "wx", mode: 0o600 });
        locked = true;
      } catch {
        let stale = false;
        try {
          const ownerPid = Number(readFileSync(lockPath, "utf-8").trim());
          if (Number.isInteger(ownerPid) && ownerPid > 0) {
            try {
              process.kill(ownerPid, 0);
            } catch {
              stale = true;
            }
          } else {
            stale = Date.now() - statSync(lockPath).mtimeMs > 200;
          }
        } catch {
          // Vanished between failed create and read — retry immediately
        }
        if (stale) {
          const grave = `${lockPath}.stale-${process.pid}-${Date.now()}`;
          try {
            renameSync(lockPath, grave);
            unlinkSync(grave);
          } catch {
            /* another writer claimed it */
          }
        }
        Atomics.wait(sleepBuf, 0, 0, 20);
      }
    }
    if (!locked) {
      log.error("settings_backup_lock_timeout", { filePath });
      throw new SettingsBackupError(filePath, new Error("backup lock timeout"));
    }
    return fn();
  } finally {
    if (locked) {
      try {
        if (readFileSync(lockPath, "utf-8").trim() === String(process.pid)) unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
    }
  }
}

function shiftBackupSlots(filePath: string, count: number): void {
  const oldest = settingsBackupPath(filePath, count);
  if (existsSync(oldest)) unlinkSync(oldest);
  for (let slot = count - 1; slot >= 1; slot--) {
    const from = settingsBackupPath(filePath, slot);
    if (existsSync(from)) renameSync(from, settingsBackupPath(filePath, slot + 1));
  }
}

function promoteSnapshotLocked(snapshotPath: string, filePath: string): void {
  const count = backupCountFor(filePath);
  if (count <= 0) {
    unlinkSync(snapshotPath);
    return;
  }
  shiftBackupSlots(filePath, count);
  renameSync(snapshotPath, settingsBackupPath(filePath, 1));
}

function promoteSnapshot(snapshotPath: string): void {
  const filePath = snapshotPath.replace(/\.bak\.visit-\d+$/, "");
  if (!existsSync(snapshotPath)) return;
  withSettingsFileLock(filePath, () => promoteSnapshotLocked(snapshotPath, filePath));
}

function reapStaleVisitSnapshots(filePath: string, lockHeld = false): void {
  const dir = dirname(filePath);
  const marker = `${basename(filePath)}.bak.visit-`;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(marker)) continue;
    const pid = Number(name.slice(marker.length));
    if (!Number.isInteger(pid)) continue;
    if (pid === process.pid && visitSnapshots.has(join(dir, name))) continue;
    try {
      process.kill(pid, 0);
      continue;
    } catch {
      /* dead owner — promote snapshot */
    }
    try {
      const snapshotPath = join(dir, name);
      if (lockHeld) {
        if (existsSync(snapshotPath)) promoteSnapshotLocked(snapshotPath, filePath);
      } else {
        promoteSnapshot(snapshotPath);
      }
      log.info("settings_visit_snapshot_recovered", { filePath, pid });
    } catch (e: unknown) {
      log.warn("settings_visit_snapshot_recover_failed", {
        filePath,
        pid,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

function promoteVisitSnapshots(): void {
  const failed = new Set<string>();
  for (const snapshot of [...visitSnapshots]) {
    try {
      promoteSnapshot(snapshot);
    } catch (e: unknown) {
      failed.add(snapshot);
      log.warn("settings_visit_snapshot_promote_failed", {
        snapshot,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  visitSnapshots.clear();
  for (const snapshot of failed) visitSnapshots.add(snapshot);
}

export function beginSettingsEditSession(): void {
  editSessionDepth++;
}

export function endSettingsEditSession(): void {
  editSessionDepth = Math.max(0, editSessionDepth - 1);
  if (editSessionDepth === 0) {
    promoteVisitSnapshots();
    backedUpInSession.clear();
    createdInSession.clear();
  }
}

function shouldBackUp(filePath: string, dedupe: boolean): boolean {
  if (!dedupe || editSessionDepth === 0) return true;
  if (createdInSession.has(filePath)) return false;
  return !backedUpInSession.has(filePath);
}

function rotateSettingsBackupsLocked(filePath: string, count: number): void {
  if (count <= 0) return;
  try {
    shiftBackupSlots(filePath, count);
    copyFileSync(filePath, settingsBackupPath(filePath, 1));
  } catch (e: unknown) {
    log.error("settings_backup_failed", { filePath, error: e instanceof Error ? e.message : String(e) });
    throw new SettingsBackupError(filePath, e);
  }
}

function rotateSettingsBackups(filePath: string, count: number): void {
  if (count <= 0) return;
  withSettingsFileLock(filePath, () => rotateSettingsBackupsLocked(filePath, count));
}

/**
 * Atomically write a settings object to `filePath` with sandbox guard, corrupt-file
 * refusal, locked backup rotation / visit snapshots, and automatic cache invalidation.
 * Internal to `project-settings.ts`; bound once by `extensions/orchestrator/settings-authority.ts`.
 */
function writeSettingsFile(
  filePath: string,
  data: Record<string, unknown>,
  options: { dedupeBackup?: boolean; changedKey?: string; scope?: SettingsScope; cwd?: string; lockHeld?: boolean } = {},
): void {
  if (isHeadlessSettingsChildEnv()) {
    log.warn("settings_write_forbidden_headless_child", { filePath });
    throw new Error("Headless subagent and supervised peer sessions are not authorized to write settings");
  }
  const dir = dirname(filePath);

  if (process.env.NODE_TEST_CONTEXT !== undefined && !isInsideTempTree(filePath)) {
    const real = nearestRealPath(filePath);
    throw new Error(`test process refused to write settings outside the temp tree: ${real}`);
  }

  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (SETTINGS_FILENAMES.includes(basename(filePath)) && legacyMigrationBlocked(dir)) {
    throw new SettingsFileCorruptError(join(dir, LEGACY_SETTINGS_FILENAME));
  }

  const existedBefore = existsSync(filePath);
  if (!existedBefore && options.dedupeBackup === true && editSessionDepth > 0) {
    createdInSession.add(filePath);
  }

  if (existedBefore) {
    if (readSettingsFile(filePath) === null) throw new SettingsFileCorruptError(filePath);
    const count = backupCountFor(filePath);
    pruneExtraBackups(filePath, count);
    if (options.dedupeBackup === true && editSessionDepth > 0) {
      if (shouldBackUp(filePath, true) && count > 0) {
        try {
          reapStaleVisitSnapshots(filePath, Boolean(options.lockHeld));
          copyFileSync(filePath, visitSnapshotPath(filePath));
          backedUpInSession.add(filePath);
          visitSnapshots.add(visitSnapshotPath(filePath));
        } catch (e: unknown) {
          log.error("settings_backup_failed", { filePath, error: e instanceof Error ? e.message : String(e) });
          throw new SettingsBackupError(filePath, e);
        }
      }
    } else if (options.lockHeld) {
      rotateSettingsBackupsLocked(filePath, count);
    } else {
      rotateSettingsBackups(filePath, count);
    }
  }

  const content = JSON.stringify(data, null, 2) + "\n";
  const tmpPath = `${filePath}.${process.pid}.${Date.now().toString(36)}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    renameSync(tmpPath, filePath);
  } catch (e) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup failure */
    }
    throw e;
  }

  // Always invalidate the unified cache after a successful write.
  clearSettingsCache();
  const writtenEvent: SettingsWrittenEvent = {
    filePath,
    changedKey: options.changedKey,
    scope: options.scope,
    cwd: options.cwd,
  };
  for (const listener of settingsWrittenListeners) {
    try {
      listener(writtenEvent);
    } catch {
      /* ignore listener errors */
    }
  }
}

export type UpdateSettingResult =
  | { ok: true; file: string; changed?: boolean; clearedPairedKey?: string }
  | {
      ok: false;
      reason: "invalid" | "corrupt" | "write_error" | "conflict" | "forbidden";
      file: string;
      error: string;
      cause?: unknown;
    };

export interface UpdateSettingOptions {
  dedupeBackup?: boolean;
  /** Atomic compare-and-swap guard: fail with reason="conflict" if current stored state differs. */
  expected?: { exists: boolean; value?: unknown };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep equality that also enforces exact key insertion order for nested plain objects (e.g. tool_permissions). */
export function isOrderSensitiveDeepEqual(a: unknown, b: unknown): boolean {
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
      if (keysA[i] !== keysB[i]) return false;
      if (!isOrderSensitiveDeepEqual(a[keysA[i]], b[keysB[i]])) return false;
    }
    return true;
  }
  return isDeepStrictEqual(a, b);
}

export interface SettingMutation {
  key: string;
  value: unknown;
  /** Atomic compare-and-swap guard: fail with reason="conflict" if current stored state differs. */
  expected?: { exists: boolean; value?: unknown };
  /** Paired model key to clear atomically under the settings file lock when a provider key changes/clears. */
  pairedModelKey?: string;
}

/**
 * Validate and atomically persist one or more setting mutations in `scope` under a
 * cross-process lock covering read, compare-and-swap verification, backup rotation,
 * and atomic file replacement.
 */
/**
 * Validate that a project-scope settings write from `cwd` stays inside the session's active
 * settings chain, stays within its own repository root (never following a `.pi` symlink into
 * another project or `~/.pi`), and can be checked BEFORE calling `getFilePathForScope` so
 * refused saves never trigger legacy `.jsonc` migration.
 */
export function validateProjectSettingsWriteTarget(
  cwd: string,
): { ok: true; writeRoot: string; candidateFile: string } | { ok: false; file: string; error: string } {
  const writeRoot = resolveRepoRoot(cwd);
  const piDir = join(writeRoot, ".pi");
  const candidateFile = join(piDir, SETTINGS_FILENAMES[0]);
  // In the home folder (or when `.pi` links to it), both scopes are the same file.
  const isGlobalFolder = nearestRealPath(piDir) === nearestRealPath(dirname(getGlobalSettingsPath({ migrate: false })));
  if (isGlobalFolder || isGlobalSettingsFileAlias(candidateFile)) {
    return {
      ok: false,
      file: candidateFile,
      error: "this folder uses the global settings file, so it has no project settings. Change the setting in the Global scope",
    };
  }
  const allowedRoots = resolveProjectSettingsRoots(cwd, process.env, { verifyFresh: true });
  const realWriteRoot = nearestRealPath(writeRoot);
  if (allowedRoots.length === 0 || !allowedRoots.some((r) => nearestRealPath(r) === realWriteRoot)) {
    return {
      ok: false,
      file: candidateFile,
      error: "project settings target is outside active directory boundary",
    };
  }
  // Never write through a `.pi` symlink pointing outside the repository root (e.g. another project).
  if (!isWithinDir(piDir, realWriteRoot) || !isWithinDir(candidateFile, realWriteRoot)) {
    return {
      ok: false,
      file: candidateFile,
      error: "refusing to write project settings outside repository root",
    };
  }
  return { ok: true, writeRoot, candidateFile };
}

function updateSettingsTransaction(
  cwd: string,
  scope: SettingsScope,
  mutations: readonly SettingMutation[],
  options: { dedupeBackup?: boolean; expectedFilePath?: string; expectedRealPath?: string } = {},
): UpdateSettingResult {
  if (isHeadlessSettingsChildEnv()) {
    const candidateFile =
      scope === "global"
        ? getGlobalSettingsPath({ migrate: false })
        : join(resolveRepoRoot(cwd), ".pi", SETTINGS_FILENAMES[0]);
    log.warn("settings_transaction_forbidden_headless_child", { scope, keys: mutations.map((m) => m.key) });
    return {
      ok: false,
      reason: "forbidden",
      file: candidateFile,
      error: "Headless subagent and supervised peer sessions are not authorized to mutate settings",
    };
  }
  // Check project-scope isolation boundaries BEFORE calling getFilePathForScope so a refused
  // save can never trigger legacy `.jsonc` migration or edit an enclosing/external repository.
  if (scope === "project") {
    const targetCheck = validateProjectSettingsWriteTarget(cwd);
    if (!targetCheck.ok) {
      return {
        ok: false,
        reason: "invalid",
        file: targetCheck.file,
        error: targetCheck.error,
      };
    }
  }

  const filePath = getFilePathForScope(scope, cwd);
  const checkExpectedPath = (): UpdateSettingResult | null => {
    if (options.expectedFilePath !== undefined && filePath !== options.expectedFilePath) {
      return {
        ok: false,
        reason: "conflict",
        file: filePath,
        error: "target settings file changed since approval",
      };
    }
    if (options.expectedRealPath !== undefined && nearestRealPath(filePath) !== options.expectedRealPath) {
      return {
        ok: false,
        reason: "conflict",
        file: filePath,
        error: "target settings file realpath changed since approval",
      };
    }
    return null;
  };
  const preLockMismatch = checkExpectedPath();
  if (preLockMismatch) return preLockMismatch;

  if (mutations.length === 0) return { ok: true, file: filePath, changed: false };

  // Validate every mutation before acquiring the cross-process lock.
  const prepared: Array<{
    key: string;
    clearing: boolean;
    validatedValue: unknown;
    expected?: { exists: boolean; value?: unknown };
    pairedModelKey?: string;
  }> = [];
  for (const mutation of mutations) {
    const { key, value, expected, pairedModelKey } = mutation;
    const clearing = value === undefined || value === null;
    let validatedValue: unknown;
    if (clearing) {
      if (!(key in SETTINGS_KEYS)) {
        return { ok: false, reason: "invalid", file: filePath, error: `unknown setting key: ${key}` };
      }
    } else {
      if (SETTINGS_KEYS[key]?.global_only && scope === "project") {
        return {
          ok: false,
          reason: "invalid",
          file: filePath,
          error: `${key} is global-only and cannot be set in project scope`,
        };
      }
      const validated = validateSetting(key, value);
      if (!validated.ok) {
        return { ok: false, reason: "invalid", file: filePath, error: validated.error };
      }
      validatedValue = validated.value;
    }
    if (pairedModelKey !== undefined) {
      if (!(pairedModelKey in SETTINGS_KEYS)) {
        return { ok: false, reason: "invalid", file: filePath, error: `unknown setting key: ${pairedModelKey}` };
      }
      if (!clearing && SETTINGS_KEYS[pairedModelKey]?.global_only && scope === "project") {
        return {
          ok: false,
          reason: "invalid",
          file: filePath,
          error: `${pairedModelKey} is global-only and cannot be set in project scope`,
        };
      }
    }
    prepared.push({ key, clearing, validatedValue, expected, pairedModelKey });
  }

  const dir = dirname(filePath);
  if (process.env.NODE_TEST_CONTEXT !== undefined && !isInsideTempTree(filePath)) {
    const real = nearestRealPath(filePath);
    return {
      ok: false,
      reason: "write_error",
      file: filePath,
      error: `test process refused to write settings outside the temp tree: ${real}`,
    };
  }

  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return withSettingsFileLock(filePath, (): UpdateSettingResult => {
      const lockedMismatch = checkExpectedPath();
      if (lockedMismatch) return lockedMismatch;
      if (scope === "project") {
        const lockedTargetCheck = validateProjectSettingsWriteTarget(cwd);
        if (!lockedTargetCheck.ok) {
          return {
            ok: false,
            reason: "invalid",
            file: filePath,
            error: lockedTargetCheck.error,
          };
        }
      }
      const current = readSettingsFile(filePath);
      if (current === null) {
        return {
          ok: false,
          reason: "corrupt",
          file: filePath,
          error: `${filePath} is malformed (invalid JSON or not an object) — fix it before saving`,
        };
      }

      for (const m of prepared) {
        if (m.expected !== undefined) {
          const actualExists = m.key in current;
          const actualValue = actualExists ? current[m.key] : undefined;
          const eq = SETTINGS_KEYS[m.key]?.type === "tool_permissions"
            ? isOrderSensitiveDeepEqual
            : isDeepStrictEqual;
          const matches =
            actualExists === m.expected.exists &&
            (!actualExists || eq(actualValue, m.expected.value));
          if (!matches) {
            return {
              ok: false,
              reason: "conflict",
              file: filePath,
              error: `${m.key} changed on disk before saving`,
            };
          }
        }
      }

      let anyChanged = false;
      let clearedPairedKey: string | undefined;
      for (const m of prepared) {
        if (m.pairedModelKey) {
          if (m.clearing) {
            if (m.key in current) {
              delete current[m.key];
              anyChanged = true;
            }
            if (m.pairedModelKey in current) {
              delete current[m.pairedModelKey];
              clearedPairedKey = m.pairedModelKey;
              anyChanged = true;
            }
          } else {
            const prevVal = current[m.key];
            const sameProvider =
              m.key in current &&
              typeof prevVal === "string" &&
              typeof m.validatedValue === "string" &&
              prevVal.trim() === m.validatedValue.trim();
            current[m.key] = m.validatedValue;
            anyChanged = true;
            if (!sameProvider) {
              current[m.pairedModelKey] = "";
              clearedPairedKey = m.pairedModelKey;
              anyChanged = true;
            }
          }
        } else if (m.clearing) {
          if (m.key in current) {
            delete current[m.key];
            anyChanged = true;
          }
        } else {
          current[m.key] = m.validatedValue;
          anyChanged = true;
        }
      }

      if (!anyChanged) {
        return { ok: true, file: filePath, changed: false };
      }

      writeSettingsFile(filePath, current, {
        ...options,
        lockHeld: true,
        changedKey: prepared[0].key,
        scope,
        cwd,
      });
      return { ok: true, file: filePath, changed: true, ...(clearedPairedKey ? { clearedPairedKey } : {}) };
    });
  } catch (error) {
    if (error instanceof SettingsFileCorruptError) {
      return { ok: false, reason: "corrupt", file: filePath, error: error.message, cause: error };
    }
    return {
      ok: false,
      reason: "write_error",
      file: filePath,
      error: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }
}

// ── Single-seal authority binder (Issue #1941) ───────────────────────
// `updateSetting`, `updateSettingsTransaction`, and `writeSettingsFile` are
// intentionally NOT exported from `project-settings.ts`. Only
// `extensions/orchestrator/settings-authority.ts` binds the low-level writers
// once at module load (mechanically enforced by `scripts/check-architecture.mjs`).

let settingsAuthorityWritersBound = false;

export interface BoundSettingsAuthorityWriters {
  updateSettingsTransaction: typeof updateSettingsTransaction;
  writeSettingsFile: typeof writeSettingsFile;
}

/**
 * Bind low-level settings persistence writers ONCE for `settings-authority.ts`.
 * Any subsequent call fails closed by throwing an error.
 */
export function bindSettingsAuthorityWriters(): BoundSettingsAuthorityWriters {
  if (settingsAuthorityWritersBound) {
    log.warn("settings_authority_rebind_rejected");
    throw new Error("Settings authority writers are already bound");
  }
  settingsAuthorityWritersBound = true;
  return { updateSettingsTransaction, writeSettingsFile };
}

// ── Startup global defaults seeding ─────────────────────────────────

export interface EnsureGlobalSettingsDefaultsResult {
  seeded: boolean;
  addedCount: number;
  skippedReason?:
    | "subagent_child"
    | "supervised_peer"
    | "non_interactive"
    | "test_real_home"
    | "corrupt"
    | "up_to_date"
    | "write_error";
  filePath?: string;
}

export interface EnsureGlobalSettingsDefaultsOptions {
  /** Whether the caller is an interactive top-level TUI session (default: true). */
  interactive?: boolean;
  /** Environment variables to inspect (default: `process.env`). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Seed any `settings-keys.json` keys missing from `~/.pi/pi-config-settings.json`
 * with their schema defaults under the cross-process settings lock without modifying
 * or deleting any existing key.
 *
 * Strictly skips when running as a subagent child, supervised COMS peer, non-interactive
 * session, `NODE_TEST_CONTEXT` pointing at real `HOME`, corrupt/malformed existing JSON,
 * or when 0 keys are missing (zero disk/backup churn).
 */
export function ensureGlobalSettingsDefaults(
  options: EnsureGlobalSettingsDefaultsOptions = {},
): EnsureGlobalSettingsDefaultsResult {
  const env = options.env ?? process.env;
  if (env.PI_SUBAGENT_CHILD === "1") {
    log.debug("global_settings_defaults_skipped", { reason: "subagent_child" });
    return { seeded: false, addedCount: 0, skippedReason: "subagent_child" };
  }
  if (env.PI_COMS_SUPERVISED_PEER === "1") {
    log.debug("global_settings_defaults_skipped", { reason: "supervised_peer" });
    return { seeded: false, addedCount: 0, skippedReason: "supervised_peer" };
  }
  if (options.interactive === false) {
    log.debug("global_settings_defaults_skipped", { reason: "non_interactive" });
    return { seeded: false, addedCount: 0, skippedReason: "non_interactive" };
  }

  const isTestEnv = env.NODE_TEST_CONTEXT !== undefined || process.env.NODE_TEST_CONTEXT !== undefined;
  if (isTestEnv && !globalSettingsPathOverride) {
    const home = env.HOME || homedir();
    if (!isInsideTempTree(home)) {
      log.debug("global_settings_defaults_skipped", { reason: "test_real_home" });
      return { seeded: false, addedCount: 0, skippedReason: "test_real_home" };
    }
  }

  const filePath = globalSettingsPathOverride
    ? globalSettingsPathOverride
    : options.env?.HOME
      ? (findSettingsFile(join(options.env.HOME, ".pi"), { scope: "global" }) ??
          join(options.env.HOME, ".pi", SETTINGS_FILENAMES[0]))
      : getGlobalSettingsPath();

  if (isTestEnv && !isInsideTempTree(filePath)) {
    log.debug("global_settings_defaults_skipped", { reason: "test_real_home", filePath });
    return { seeded: false, addedCount: 0, skippedReason: "test_real_home", filePath };
  }

  if (existsSync(filePath)) {
    const pre = readSettingsFile(filePath);
    if (pre === null) {
      log.warn("global_settings_defaults_skipped_corrupt", { filePath });
      return { seeded: false, addedCount: 0, skippedReason: "corrupt", filePath };
    }
    const hasMissing = Object.keys(SETTINGS_KEYS).some((key) => !(key in pre));
    if (!hasMissing) {
      log.debug("global_settings_defaults_up_to_date", { filePath });
      return { seeded: false, addedCount: 0, skippedReason: "up_to_date", filePath };
    }
  }

  try {
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return withSettingsFileLock(filePath, (): EnsureGlobalSettingsDefaultsResult => {
      const current = readSettingsFile(filePath);
      if (current === null) {
        log.warn("global_settings_defaults_skipped_corrupt", { filePath });
        return { seeded: false, addedCount: 0, skippedReason: "corrupt", filePath };
      }
      let addedCount = 0;
      for (const [key, def] of Object.entries(SETTINGS_KEYS)) {
        if (!(key in current)) {
          current[key] = cloneDefaultValue(def);
          addedCount++;
        }
      }
      if (addedCount === 0) {
        log.debug("global_settings_defaults_up_to_date", { filePath });
        return { seeded: false, addedCount: 0, skippedReason: "up_to_date", filePath };
      }
      writeSettingsFile(filePath, current, { lockHeld: true, scope: "global" });
      log.info("global_settings_defaults_seeded", { addedCount });
      return { seeded: true, addedCount, filePath };
    });
  } catch (error) {
    if (error instanceof SettingsFileCorruptError) {
      log.warn("global_settings_defaults_skipped_corrupt", { filePath, error: error.message });
      return { seeded: false, addedCount: 0, skippedReason: "corrupt", filePath };
    }
    log.warn("global_settings_defaults_seed_failed", {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return { seeded: false, addedCount: 0, skippedReason: "write_error", filePath };
  }
}

// ── Pi extension hook ───────────────────────────────────────────────

/**
 * Register project settings — clears cache and syncs env vars for standalone
 * packages on `session_start`.
 */
export function registerProjectSettings(pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  pi.on("session_start", (_event, ctx) => {
    clearSettingsCache();

    const cwd = ctx.cwd;
    const vertexClaude1m = getSetting(cwd, "vertex_claude_1m");
    if (vertexClaude1m) process.env.VERTEX_CLAUDE_1M = "true";
    else delete process.env.VERTEX_CLAUDE_1M;

    const sidecarLogLevel = getSetting(cwd, "sidecar_log_level");
    if (sidecarLogLevel) process.env.PI_SIDECAR_LOG_LEVEL = sidecarLogLevel;
    else delete process.env.PI_SIDECAR_LOG_LEVEL;
  });
}
