/**
 * Deep settings store — single source of truth for pi-config settings.
 *
 * Driven directly from `settings-keys.json` (zero parallel key tables or manual
 * per-key overloads). Owns:
 * - Schema validation and parsing (`validateSetting`, `parseSettingInput`, `parseSettingsFile`)
 * - Legacy `.jsonc` one-time migration (`findSettingsFile`, `migrateLegacySettingsFile`)
 * - Single coordinated layer cache (`layerCache`, `clearSettingsCache`, `resolveSetting`, `getSetting`)
 * - Locked atomic persistence with backup rotation and TUI visit snapshots (`readSettingsFile`,
 *   `writeSettingsFile`, `updateSetting`, `beginSettingsEditSession`, `endSettingsEditSession`)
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
import { cpus as osCpus, homedir, tmpdir, totalmem as osTotalmem } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import stripJsonComments from "strip-json-comments";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseBindAddress } from "../shared/lan-host.js";
type SettingsKeysSchema = typeof import("../../settings-keys.json");

// ── Injected bootstrap logger (avoids cycle with extensions/shared/logger.ts) ──

export interface SettingsLogger {
  debug(message: string, context?: object): void;
  info(message: string, context?: object): void;
  warn(message: string, context?: object): void;
  error(message: string, context?: object): void;
}

const noop = (): void => {};
let log: SettingsLogger = { debug: noop, info: noop, warn: noop, error: noop };

/** Inject logger (wired at bootstrap by `extensions/shared/logger.ts` with bypassLevelResolution). */
export function setSettingsLogger(logger: Partial<SettingsLogger>): void {
  log = {
    debug: logger.debug ?? noop,
    info: logger.info ?? noop,
    warn: logger.warn ?? noop,
    error: logger.error ?? noop,
  };
}

// ── Schema & derived types (directly from settings-keys.json) ───────

export type SettingKey = keyof SettingsKeysSchema;
export type AgentOverrideEntry = { provider?: string | null; model?: string | null };
export type AgentOverrides = Record<string, AgentOverrideEntry>;
export type ToolPermissionAction = "allow" | "ask" | "deny";
export type ToolPermissionRuleValue = ToolPermissionAction | Record<string, ToolPermissionAction>;
export type ToolPermissions = Record<string, ToolPermissionRuleValue>;

type SpecialSettingValueMap = {
  commit_trailer: boolean | string;
  dangerous_command_allowlist: string[];
  restricted_folders: string[];
  statuspage_required_checks: string[];
  backup_models: string[];
  tool_permissions: ToolPermissions;
  agent_overrides: AgentOverrides;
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
export type AnySettingValue = boolean | string | number | string[] | AgentOverrides | ToolPermissions;
export type SettingsScope = "project" | "global";
export type SettingSource = "P" | "G" | "E" | "D";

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
  enum?: string[];
  group?: string;
}

export const SETTINGS_KEYS: Record<string, SettingsKeyDef> = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "settings-keys.json"), "utf8"),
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

function isInsideTempTree(targetPath: string): boolean {
  const base = nearestRealPath(tmpdir());
  const target = nearestRealPath(targetPath);
  return target === base || target.startsWith(base + sep);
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

function tryResolveMainCheckoutRootUncached(cwd: string): string | null {
  const runGit = (args: string[]): string | null => {
    try {
      const out = execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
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
    return dirname(resolve(cwd, common));
  }

  // Fallback for fake/offline repos or linked worktrees when git CLI fails
  let current = resolve(cwd);
  for (;;) {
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
              return dirname(resolve(gitDir, readFileSync(commonFile, "utf8").trim()));
            }
          }
        }
      } catch {
        // Fall through to returning current directory
      }
      return current;
    }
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
export function tryResolveMainCheckoutRoot(cwd: string): string | null {
  const resolvedCwd = resolve(cwd);
  const cached = mainCheckoutRootCache.get(resolvedCwd);
  if (cached !== undefined) {
    // Promote to MRU so hot roots like process.cwd() are never evicted by temp-dir bursts.
    mainCheckoutRootCache.delete(resolvedCwd);
    mainCheckoutRootCache.set(resolvedCwd, cached);
    return cached === "" ? null : cached;
  }
  const root = tryResolveMainCheckoutRootUncached(resolvedCwd);
  if (mainCheckoutRootCache.size >= REPO_ROOT_CACHE_MAX) {
    const oldest = mainCheckoutRootCache.keys().next().value;
    if (oldest !== undefined) mainCheckoutRootCache.delete(oldest);
  }
  mainCheckoutRootCache.set(resolvedCwd, root ?? "");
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
  migrateLegacySettingsFile(dir, options);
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
  clearSettingsCache();
}

export function getSettingsPath(cwd: string): string {
  const piDir = join(resolveRepoRoot(cwd), ".pi");
  return findSettingsFile(piDir) ?? join(piDir, SETTINGS_FILENAMES[0]);
}

/**
 * Resolved global settings file path (honors test override).
 *
 * Under `node:test` (`NODE_TEST_CONTEXT`), an unset override with a real (non-temp)
 * `HOME` redirects to a throwaway per-process temp file so a test can never read or
 * mutate the user's real `~/.pi/pi-config-settings.json`. Tests that explicitly point
 * `process.env.HOME` inside the OS temp tree still use `<HOME>/.pi/pi-config-settings.json`.
 */
export function getGlobalSettingsPath(): string {
  if (globalSettingsPathOverride) return globalSettingsPathOverride;
  const home = process.env.HOME || homedir();
  if (process.env.NODE_TEST_CONTEXT !== undefined && !isInsideTempTree(home)) {
    return join(tmpdir(), `pi-config-test-global-settings-${process.pid}.json`);
  }
  const piDir = join(home, ".pi");
  return findSettingsFile(piDir, { scope: "global" }) ?? join(piDir, SETTINGS_FILENAMES[0]);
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
    return { ok: false, error: `${key} must be an object mapping agent name to {provider?, model?}` };
  }
  const rawEntries = Object.entries(value as Record<string, unknown>);
  const overrides: AgentOverrides = {};
  for (const [name, val] of rawEntries) {
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      if (mode === "strict") {
        return { ok: false, error: `${key}.${name} must be an object with {provider?, model?}` };
      }
      continue;
    }
    const v = val as { provider?: unknown; model?: unknown };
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
    if (entry.provider !== undefined || entry.model !== undefined) {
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
      if (key === "pidash_bind" || key === "pidiff_bind" || key === "statuspage_bind") {
        const parsed = parseBindAddress(trimmed);
        if (!parsed) {
          return {
            ok: false,
            error: `${key} must be a valid IPv4/IPv6/wildcard bind address (e.g. "127.0.0.1", "0.0.0.0", "::1", "::")`,
          };
        }
        return { ok: true, value: parsed };
      }
      if (Array.isArray(def.enum) && def.enum.length > 0 && !def.enum.includes(trimmed)) {
        return { ok: false, error: `${key} must be one of: ${def.enum.join(", ")}` };
      }
      return { ok: true, value: trimmed };
    }

    case "string_list": {
      if (!Array.isArray(value)) return { ok: false, error: `${key} must be an array of strings` };
      if (key === "backup_models") {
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
          if (key === "backup_models") return validateSetting(key, parsed);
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
const SETTINGS_CACHE_MAX = 32;

interface CachedLayer {
  checkedAt: number;
  file: string | null;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  dev: bigint;
  parsed: ProjectSettings;
}

const layerCache = getSharedSettingsCacheStore().layerCache;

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
  warnedInvalidBoolEnvs.clear();
}

function readCachedLayer(scope: SettingsScope, cwd: string, verifyFresh = false): CachedLayer {
  const now = Date.now();
  let cacheKey: string;
  let resolveFile: () => string | null;

  if (scope === "project") {
    const dir = join(resolveRepoRoot(cwd), ".pi");
    cacheKey = `project\0${dir}`;
    resolveFile = () => findSettingsFile(dir);
  } else if (globalSettingsPathOverride) {
    const override = globalSettingsPathOverride;
    cacheKey = `global-file\0${override}`;
    resolveFile = () => (existsSync(override) ? override : null);
  } else {
    const home = process.env.HOME || homedir();
    if (process.env.NODE_TEST_CONTEXT !== undefined && !isInsideTempTree(home)) {
      const testGlobal = join(tmpdir(), `pi-config-test-global-settings-${process.pid}.json`);
      cacheKey = `global-file\0${testGlobal}`;
      resolveFile = () => (existsSync(testGlobal) ? testGlobal : null);
    } else {
      const dir = join(home, ".pi");
      cacheKey = `global\0${dir}`;
      resolveFile = () => findSettingsFile(dir, { scope: "global" });
    }
  }

  const cached = layerCache.get(cacheKey);
  if (!verifyFresh && cached && now - cached.checkedAt < SETTINGS_CACHE_TTL_MS) {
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
    layerCache.delete(cacheKey);
    layerCache.set(cacheKey, cached);
    return cached;
  }

  const parsed = file ? parseSettingsFile(file) : {};
  const entry: CachedLayer = { checkedAt: now, file, mtimeNs, ctimeNs, size, ino, dev, parsed };
  if (layerCache.size >= SETTINGS_CACHE_MAX) {
    const oldest = layerCache.keys().next().value;
    if (oldest !== undefined) layerCache.delete(oldest);
  }
  layerCache.set(cacheKey, entry);
  return entry;
}

/**
 * Return parsed global and project settings through the coordinated layer cache
 * (invalidated automatically on `writeSettingsFile` / `clearSettingsCache` / TTL / stat).
 * Pass `{ verifyFresh: true }` for security-sensitive authorization paths so external
 * file edits, replacements, or deletions are detected immediately via stat identity
 * (`file`, `mtimeMs`, `size`, `ino`, `dev`) while keeping JSON parsing cached when unchanged.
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
  options?: { audit?: boolean },
): ResolvedSetting | null {
  const def = SETTINGS_KEYS[key];
  if (!def) return null;
  const audit = options?.audit === true;

  if (!def.global_only) {
    const projectLayer = readCachedLayer("project", cwd);
    const projectVal = (projectLayer.parsed as Record<string, unknown>)[key];
    if (projectVal !== undefined) {
      if (audit) log.debug("resolved setting", { key, source: "project", path: projectLayer.file });
      return { value: projectVal as AnySettingValue, source: "P", path: projectLayer.file };
    }
  }

  const envVal = parseEnvSetting(key, def);
  if (envVal !== undefined) {
    if (audit) log.debug("resolved setting", { key, source: "environment" });
    return { value: envVal as AnySettingValue, source: "E" };
  }

  const globalLayer = readCachedLayer("global", cwd);
  const globalVal = (globalLayer.parsed as Record<string, unknown>)[key];
  if (globalVal !== undefined) {
    if (isDefaultSettingValue(def, globalVal)) {
      if (audit) log.debug("resolved setting", { key, source: "default", path: globalLayer.file });
      return { value: cloneDefaultValue(def), source: "D" };
    }
    if (audit) log.debug("resolved setting", { key, source: "global", path: globalLayer.file });
    return { value: globalVal as AnySettingValue, source: "G", path: globalLayer.file };
  }

  if (audit) log.debug("resolved setting", { key, source: "default" });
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

  if (!def.global_only) {
    const projectParsed = snapshot ? snapshot.project : readCachedLayer("project", cwd).parsed;
    const projectVal = projectParsed ? (projectParsed as Record<string, unknown>)[key] : undefined;
    if (projectVal !== undefined) {
      return { value: projectVal as AnySettingValue, source: "P", path: getSettingsPath(cwd) };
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

/**
 * Get a typed setting value for any key defined in `settings-keys.json`.
 * Resolution: project file → env var → global ~/.pi/pi-config-settings.json → default.
 */
export function getSetting<K extends SettingKey>(cwd: string, key: K): SettingValue<K> {
  const resolved = resolveSetting(cwd, key);
  return (resolved ? resolved.value : false) as SettingValue<K>;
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

/** Read project and global parsed settings once so per-key source detection avoids N×2 file reads. */
export function loadSettingsSourceSnapshot(cwd: string): SettingsSourceSnapshot {
  const projectPath = getSettingsPath(cwd);
  const globalPath = getGlobalSettingsPath();
  return {
    project: existsSync(projectPath) ? parseSettingsFile(projectPath) : null,
    global: existsSync(globalPath) ? parseSettingsFile(globalPath) : null,
  };
}

export function detectSource(
  key: string,
  def: SettingsKeyDef,
  cwd: string,
  snapshot?: SettingsSourceSnapshot,
): SettingSource {
  if (!def.global_only) {
    const project = snapshot
      ? snapshot.project
      : (existsSync(getSettingsPath(cwd)) ? parseSettingsFile(getSettingsPath(cwd)) : null);
    if (project && (project as Record<string, unknown>)[key] !== undefined) return "P";
  }

  if (parseEnvSetting(key, def) !== undefined) return "E";

  const global = snapshot
    ? snapshot.global
    : (existsSync(getGlobalSettingsPath()) ? parseSettingsFile(getGlobalSettingsPath()) : null);
  const globalVal = global ? (global as Record<string, unknown>)[key] : undefined;
  if (globalVal !== undefined && !isDefaultSettingValue(def, globalVal)) return "G";

  return "D";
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
 */
export function writeSettingsFile(
  filePath: string,
  data: Record<string, unknown>,
  options: { dedupeBackup?: boolean; changedKey?: string; scope?: SettingsScope; cwd?: string; lockHeld?: boolean } = {},
): void {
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
  | { ok: true; file: string; changed?: boolean }
  | { ok: false; reason: "invalid" | "corrupt" | "write_error" | "conflict"; file: string; error: string; cause?: unknown };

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
}

/**
 * Validate and atomically persist one or more setting mutations in `scope` under a
 * cross-process lock covering read, compare-and-swap verification, backup rotation,
 * and atomic file replacement.
 */
export function updateSettingsTransaction(
  cwd: string,
  scope: SettingsScope,
  mutations: readonly SettingMutation[],
  options: { dedupeBackup?: boolean } = {},
): UpdateSettingResult {
  const filePath = getFilePathForScope(scope, cwd);
  if (mutations.length === 0) return { ok: true, file: filePath, changed: false };

  // Validate every mutation before acquiring the cross-process lock.
  const prepared: Array<{
    key: string;
    clearing: boolean;
    validatedValue: unknown;
    expected?: { exists: boolean; value?: unknown };
  }> = [];
  for (const mutation of mutations) {
    const { key, value, expected } = mutation;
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
    prepared.push({ key, clearing, validatedValue, expected });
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
      for (const m of prepared) {
        if (m.clearing) {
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

      if (scope === "global") {
        clearSeededProvenanceKeysLocked(
          filePath,
          prepared.map((m) => m.key),
        );
      }

      writeSettingsFile(filePath, current, {
        ...options,
        lockHeld: true,
        changedKey: prepared[0].key,
        scope,
        cwd,
      });
      return { ok: true, file: filePath, changed: true };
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

/**
 * Validate and persist one setting in `scope`. Passing `undefined` or `null` deletes
 * the key from that scope's file. Preserves unknown keys, rotates backups, and
 * invalidates the unified cache under the cross-process settings lock.
 */
export function updateSetting(
  cwd: string,
  scope: SettingsScope,
  key: string,
  value: unknown,
  options: UpdateSettingOptions = {},
): UpdateSettingResult {
  return updateSettingsTransaction(
    cwd,
    scope,
    [{ key, value, expected: options.expected }],
    { dedupeBackup: options.dedupeBackup },
  );
}

// ── Startup global defaults seeding ─────────────────────────────────

/** Sibling provenance file recording untouched defaults inserted by `ensureGlobalSettingsDefaults()`. */
export function settingsSeededProvenancePath(filePath: string): string {
  return `${filePath}.seeded.json`;
}

function parseSemverTuple(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isNewerSemver(candidate: string, baseline: string): boolean {
  const a = parseSemverTuple(candidate);
  const b = parseSemverTuple(baseline);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

const PACKAGE_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" && parseSemverTuple(pkg.version) ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

interface SeededProvenanceRecord {
  version: string;
  defaults: Record<string, unknown>;
}

type SeededProvenanceState =
  | { status: "missing" }
  | { status: "ok"; record: SeededProvenanceRecord }
  | { status: "corrupt" };

function isSettingValueEqual(def: SettingsKeyDef, a: unknown, b: unknown): boolean {
  return def.type === "tool_permissions"
    ? isOrderSensitiveDeepEqual(a, b)
    : isDeepStrictEqual(a, b);
}

function readSeededDefaultsState(seededPath: string): SeededProvenanceState {
  if (!existsSync(seededPath)) return { status: "missing" };
  try {
    const parsed = JSON.parse(readFileSync(seededPath, "utf-8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as { version?: unknown }).version === "string" &&
      parseSemverTuple((parsed as { version: string }).version) !== null &&
      typeof (parsed as { defaults?: unknown }).defaults === "object" &&
      (parsed as { defaults?: unknown }).defaults !== null &&
      !Array.isArray((parsed as { defaults?: unknown }).defaults)
    ) {
      const rec = parsed as SeededProvenanceRecord;
      return { status: "ok", record: { version: rec.version, defaults: { ...rec.defaults } } };
    }
    log.warn("global_settings_seeded_provenance_corrupt", { seededPath });
  } catch (error) {
    log.warn("global_settings_seeded_provenance_corrupt", {
      seededPath,
      error: error instanceof Error ? error.message.slice(0, 120) : String(error),
    });
  }
  return { status: "corrupt" };
}

function writeSeededDefaultsRecordLocked(seededPath: string, record: SeededProvenanceRecord): void {
  const content = JSON.stringify(record, null, 2) + "\n";
  const tmpPath = `${seededPath}.${process.pid}.${Date.now().toString(36)}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    renameSync(tmpPath, seededPath);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup failure */
    }
    throw error;
  }
}

/**
 * Remove mutated keys from the sibling provenance file BEFORE writing global settings.
 * Propagates I/O errors so a global edit can never persist with stale provenance that
 * would later revert the user's change.
 */
function clearSeededProvenanceKeysLocked(filePath: string, keys: readonly string[]): void {
  const seededPath = settingsSeededProvenancePath(filePath);
  if (!existsSync(seededPath)) return;
  const state = readSeededDefaultsState(seededPath);
  if (state.status === "missing") return;
  if (state.status === "corrupt") {
    unlinkSync(seededPath);
    return;
  }
  let changed = false;
  for (const key of keys) {
    if (key in state.record.defaults) {
      delete state.record.defaults[key];
      changed = true;
    }
  }
  if (changed) {
    writeSeededDefaultsRecordLocked(seededPath, state.record);
  }
}

export interface EnsureGlobalSettingsDefaultsResult {
  seeded: boolean;
  addedCount: number;
  updatedCount?: number;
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
  /** Override running package semver (tests). Defaults to `package.json` version. */
  currentVersion?: string;
}

/**
 * Seed any `settings-keys.json` keys missing from `~/.pi/pi-config-settings.json`
 * with their schema defaults under the cross-process settings lock.
 *
 * Untouched seeded defaults are tracked in a versioned sibling `.seeded.json` file so
 * strictly newer package releases (`currentVersion > seeded.version`) can refresh untouched
 * seeded values without freezing users on old defaults, while same-version or older
 * processes never modify existing keys and never downgrade provenance.
 *
 * Strictly skips when running as a subagent child, supervised COMS peer, non-interactive
 * session, `NODE_TEST_CONTEXT` pointing at real `HOME`, corrupt/malformed global JSON,
 * or when 0 keys need seeding, refreshing, or provenance repair (zero disk/backup churn).
 */
export function ensureGlobalSettingsDefaults(
  options: EnsureGlobalSettingsDefaultsOptions = {},
): EnsureGlobalSettingsDefaultsResult {
  const env = options.env ?? process.env;
  if (env.PI_SUBAGENT_CHILD === "1") {
    log.debug("global_settings_defaults_skipped", { reason: "subagent_child" });
    return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "subagent_child" };
  }
  if (env.PI_COMS_SUPERVISED_PEER === "1") {
    log.debug("global_settings_defaults_skipped", { reason: "supervised_peer" });
    return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "supervised_peer" };
  }
  if (options.interactive === false) {
    log.debug("global_settings_defaults_skipped", { reason: "non_interactive" });
    return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "non_interactive" };
  }

  const isTestEnv = env.NODE_TEST_CONTEXT !== undefined || process.env.NODE_TEST_CONTEXT !== undefined;
  if (isTestEnv && !globalSettingsPathOverride) {
    const home = env.HOME || homedir();
    if (!isInsideTempTree(home)) {
      log.debug("global_settings_defaults_skipped", { reason: "test_real_home" });
      return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "test_real_home" };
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
    return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "test_real_home", filePath };
  }

  const currentVersion = options.currentVersion ?? PACKAGE_VERSION;
  const seededPath = settingsSeededProvenancePath(filePath);

  if (existsSync(filePath)) {
    const pre = readSettingsFile(filePath);
    if (pre === null) {
      log.warn("global_settings_defaults_skipped_corrupt", { filePath });
      return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "corrupt", filePath };
    }
    const seededPre = readSeededDefaultsState(seededPath);
    const hasMissing = Object.keys(SETTINGS_KEYS).some((key) => !(key in pre));
    const canRefresh = seededPre.status === "ok" && isNewerSemver(currentVersion, seededPre.record.version);
    const hasStaleSeeded =
      canRefresh &&
      Object.entries(SETTINGS_KEYS).some(
        ([key, def]) =>
          key in pre &&
          key in seededPre.record.defaults &&
          isSettingValueEqual(def, pre[key], seededPre.record.defaults[key]) &&
          !isDefaultSettingValue(def, pre[key]),
      );
    const needsRepair = seededPre.status === "corrupt";
    if (!hasMissing && !hasStaleSeeded && !needsRepair) {
      log.debug("global_settings_defaults_up_to_date", { filePath });
      return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "up_to_date", filePath };
    }
  }

  try {
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return withSettingsFileLock(filePath, (): EnsureGlobalSettingsDefaultsResult => {
      const current = readSettingsFile(filePath);
      if (current === null) {
        log.warn("global_settings_defaults_skipped_corrupt", { filePath });
        return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "corrupt", filePath };
      }

      const seededState = readSeededDefaultsState(seededPath);
      const isCorruptProvenance = seededState.status === "corrupt";
      const seededDefaults: Record<string, unknown> =
        seededState.status === "ok" ? { ...seededState.record.defaults } : {};
      const priorVersion = seededState.status === "ok" ? seededState.record.version : null;
      const allowRefresh = priorVersion !== null && isNewerSemver(currentVersion, priorVersion);
      const nextVersion =
        priorVersion !== null && isNewerSemver(priorVersion, currentVersion) ? priorVersion : currentVersion;

      let addedCount = 0;
      let updatedCount = 0;

      for (const [key, def] of Object.entries(SETTINGS_KEYS)) {
        if (!(key in current)) {
          current[key] = cloneDefaultValue(def);
          seededDefaults[key] = cloneDefaultValue(def);
          addedCount++;
        } else if (isCorruptProvenance) {
          // Rebuild damaged provenance conservatively from keys currently matching schema defaults
          if (isDefaultSettingValue(def, current[key])) {
            seededDefaults[key] = cloneDefaultValue(def);
          }
        } else if (allowRefresh && key in seededDefaults) {
          if (isSettingValueEqual(def, current[key], seededDefaults[key])) {
            if (!isDefaultSettingValue(def, current[key])) {
              current[key] = cloneDefaultValue(def);
              seededDefaults[key] = cloneDefaultValue(def);
              updatedCount++;
            }
          } else {
            delete seededDefaults[key];
          }
        }
      }
      for (const key of Object.keys(seededDefaults)) {
        if (!(key in SETTINGS_KEYS)) delete seededDefaults[key];
      }

      if (addedCount === 0 && updatedCount === 0 && !isCorruptProvenance) {
        log.debug("global_settings_defaults_up_to_date", { filePath });
        return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "up_to_date", filePath };
      }

      if (addedCount > 0 || updatedCount > 0) {
        writeSettingsFile(filePath, current, { lockHeld: true, scope: "global" });
      }
      writeSeededDefaultsRecordLocked(seededPath, { version: nextVersion, defaults: seededDefaults });

      if (addedCount > 0 || updatedCount > 0) {
        log.info("global_settings_defaults_seeded", { addedCount, updatedCount });
        return { seeded: true, addedCount, updatedCount, filePath };
      }
      log.info("global_settings_seeded_provenance_repaired", { filePath });
      return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "up_to_date", filePath };
    });
  } catch (error) {
    if (error instanceof SettingsFileCorruptError) {
      log.warn("global_settings_defaults_skipped_corrupt", { filePath, error: error.message });
      return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "corrupt", filePath };
    }
    log.warn("global_settings_defaults_seed_failed", {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return { seeded: false, addedCount: 0, updatedCount: 0, skippedReason: "write_error", filePath };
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
