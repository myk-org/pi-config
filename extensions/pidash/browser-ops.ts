/**
 * browser-ops — pidash browser operations that need config/CLI/git access (#968 D/F/G, #1427).
 *
 * Settings: read/write through the SAME project-settings modules the TUI uses
 * (settings-keys.json is the single source of truth; writeSettingsFile is the
 * atomic writer). Never a direct ad-hoc file write from the daemon.
 * MCP: `pi mcp` CLI (list --json / login / logout).
 * Worktrees: reuse the SAME orchestrator worktree modules (`worktree.ts`,
 * `worktree-helpers.ts`, `git-helpers.ts`) the TUI `/worktree` overlay uses.
 */

import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { createLogger, type Logger } from "../shared/logger.js";
import type {
  WorktreeDetailPayload,
  WorktreeItem,
  WorktreeListPayload,
  WorktreeOpFailure,
  WorktreeOpResult,
} from "../shared/types.js";
import {
  countLinkedWorktrees,
  detectWorktreePresence,
  isInLinkedWorktree,
  listWorktreesCheckedAsync,
} from "../orchestrator/git-helpers.js";
import {
  executeGuardedWorktreeRemove,
  loadWorktreeDetail,
  loadWorktreeViewsChecked,
  runWorktreePrune,
  type WorktreeDeps,
} from "../orchestrator/worktree.js";
import {
  canRemoveWorktree,
  displayWorktreePath,
  formatDirtyText,
  formatWorktreeLabel,
  formatWorktreeTags,
  type WorktreeView,
} from "../orchestrator/worktree-helpers.js";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  getHostResources,
  getSettingsPath,
  loadGlobalSettings,
  loadProjectSettings,
  loadSettingsSourceSnapshot,
  nearestRealPath,
  resolveProjectSettingsRoots,
  resolveSettingForScope,
  validateSetting,
  type HostResources,
  type SettingSource,
  type SettingsScope,
} from "../orchestrator/project-settings.js";
import {
  mutateSetting,
  mutateSettingsTransaction,
  type SettingsMutationProof,
} from "../orchestrator/settings-authority.js";
import {
  DEFAULT_GOOGLE_DECISION_MODEL_ID,
  GOOGLE_DECISION_PROVIDER,
  PAIRED_MODEL_KEYS,
  isSecretSettingKey,
  isUnionedSecurityListKey,
  maskSettingValue,
  resolveUnionedSecurityList,
} from "../orchestrator/settings-tui-helpers.js";

const log = createLogger("pidash-browser-ops");

export type { SettingsScope };

export interface SettingsKeyPayload {
  key: string;
  description: string;
  type: string;
  env?: string;
  default: unknown;
  group: string;
  enum?: string[];
  min?: number;
  max?: number;
  allow_zero?: boolean;
  globalOnly?: boolean;
  /** Value stored in the scope's file (undefined = not set there). */
  stored: unknown;
  /** Scope-aware effective value (Global strictly ignores Project overrides). */
  effective?: unknown;
  /** Scope-aware source indicator (`P` | `G` | `E` | `D`). */
  source?: SettingSource;
}

export interface SettingsModelOption {
  id: string;
  provider: string;
  name?: string;
}

export interface SettingsPayload {
  scope: SettingsScope;
  keys: SettingsKeyPayload[];
  error?: string;
  /** Cached host CPU & RAM capacity for tuning Coms sandbox/concurrency limits (#1562). */
  hostResources?: HostResources;
  /** Sorted unique provider names derived from available models (when supplied). */
  availableProviders?: string[];
  /** Deduplicated normalized models available in the live session registry (when supplied). */
  availableModels?: SettingsModelOption[];
  /** Sorted unique provider names derived from available decision classifier models (when supplied). */
  availableDecisionProviders?: string[];
  /** Deduplicated normalized decision classifier models available in the live session registry (when supplied). */
  availableDecisionModels?: SettingsModelOption[];
  /** Resolved settings file path (project scope) — lets browsers decide
   * whether a broadcast describes THEIR settings file even when their session
   * cwd is a different worktree/subdir of the same repo (Qodo R5). */
  settingsPath?: string;
  /** Canonical root directory of `settingsPath` (project scope only) for symlink-safe ancestor matching. */
  settingsRoot?: string;
  /** Canonical bottom-to-top project settings chain (project scope only) so panels
   * distinguish sessions with different ancestor chains and refresh when an ancestor changes. */
  settingsChain?: string[];
}

function isSettingsScope(v: unknown): v is SettingsScope {
  return v === "project" || v === "global";
}

function normalizeAvailableModels(
  availableModels: readonly SettingsModelOption[],
): { availableProviders: string[]; availableModels: SettingsModelOption[] } {
  const seen = new Set<string>();
  const providers = new Set<string>();
  const normalized: SettingsModelOption[] = [];
  for (const m of availableModels) {
    const id = typeof m?.id === "string" ? m.id.trim() : "";
    const provider = typeof m?.provider === "string" ? m.provider.trim() : "";
    if (!id || !provider) continue;
    const key = `${provider}/${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    providers.add(provider);
    const name = typeof m?.name === "string" ? m.name.trim() : "";
    normalized.push({ id, provider, ...(name ? { name } : {}) });
  }
  return {
    availableProviders: [...providers].sort((a, b) => a.localeCompare(b)),
    availableModels: normalized,
  };
}

function extractRegistryModelOptions(raw: readonly unknown[]): SettingsModelOption[] {
  const models: SettingsModelOption[] = [];
  for (const m of raw as any[]) {
    const id = typeof m?.id === "string" ? m.id.trim() : "";
    const providerRaw = typeof m?.provider === "string" ? m.provider : m?.provider?.name;
    const provider = typeof providerRaw === "string" ? providerRaw.trim() : "";
    if (!id || !provider) continue;
    const name = typeof m?.name === "string" ? m.name.trim() : "";
    models.push({ id, provider, ...(name ? { name } : {}) });
  }
  return models;
}

/** Extract chat model options from a live modelRegistry for settings payloads. */
export function extractAvailableModelsForSettings(modelRegistry: any): SettingsModelOption[] | undefined {
  if (!modelRegistry) return undefined;
  try {
    let raw: unknown;
    if (typeof modelRegistry.getAvailable === "function") {
      const avail = modelRegistry.getAvailable();
      if (Array.isArray(avail) && avail.length > 0) {
        raw = avail;
      } else if (typeof modelRegistry.getAll === "function") {
        const all = modelRegistry.getAll();
        raw = Array.isArray(all) ? all : avail;
      } else {
        raw = avail;
      }
    } else if (typeof modelRegistry.getAll === "function") {
      raw = modelRegistry.getAll();
    }
    if (!Array.isArray(raw)) return undefined;
    return extractRegistryModelOptions(raw);
  } catch (e: any) {
    log.warn("extractAvailableModelsForSettings failed", { error: e?.message });
    return undefined;
  }
}

/**
 * Extract decision classifier model options from a live modelRegistry.
 * Always includes the built-in Google Decisions REST entry and never pulls ordinary chat models.
 */
export function extractAvailableDecisionModelsForSettings(modelRegistry: any): SettingsModelOption[] {
  const entries: SettingsModelOption[] = [
    { id: DEFAULT_GOOGLE_DECISION_MODEL_ID, provider: GOOGLE_DECISION_PROVIDER },
  ];
  if (typeof modelRegistry?.getModelsOfType === "function") {
    try {
      const classifierModels = modelRegistry.getModelsOfType("classifier");
      if (Array.isArray(classifierModels)) {
        entries.push(...extractRegistryModelOptions(classifierModels));
      }
    } catch (e: any) {
      log.warn("extractAvailableDecisionModelsForSettings failed", { error: e?.message });
    }
  }
  return normalizeAvailableModels(entries).availableModels;
}

/** Snapshot of every settings key for a scope, with the value stored in that scope's file. */
export function buildSettingsPayload(
  cwd: string,
  scope: unknown,
  availableModels?: readonly SettingsModelOption[],
  availableDecisionModels?: readonly SettingsModelOption[],
): SettingsPayload {
  if (!isSettingsScope(scope)) return { scope: "project", keys: [], error: "invalid scope" };
  try {
    clearSettingsCache();
    const snapshot = loadSettingsSourceSnapshot(cwd);
    const stored = (
      scope === "project" ? loadProjectSettings(cwd) : loadGlobalSettings()
    ) as Record<string, unknown>;
    const keys: SettingsKeyPayload[] = Object.entries(SETTINGS_KEYS).map(([key, def]) => {
      const resolved =
        scope === "project" && isUnionedSecurityListKey(key)
          ? resolveUnionedSecurityList(cwd, key, {
              global: (snapshot.global ?? {}) as Record<string, unknown>,
              project: (snapshot.project ?? {}) as Record<string, unknown>,
            })
          : resolveSettingForScope(cwd, key, scope, snapshot);
      const rawStored = key in stored ? stored[key] : undefined;
      const rawEffective = resolved?.value;
      const maskedStored = isSecretSettingKey(key, def) ? maskSettingValue(key, rawStored, def) : rawStored;
      const maskedEffective = isSecretSettingKey(key, def) ? maskSettingValue(key, rawEffective, def) : rawEffective;
      return {
        key,
        description: def.description,
        type: def.type,
        env: def.env,
        default: def.default,
        group: def.group ?? "Other",
        enum: def.enum,
        min: def.min,
        max: def.max,
        allow_zero: def.allow_zero,
        ...(def.global_only ? { globalOnly: true } : {}),
        stored: maskedStored,
        effective: maskedEffective,
        source: resolved?.source ?? "D",
      };
    });
    const modelMetadata =
      availableModels !== undefined ? normalizeAvailableModels(availableModels) : undefined;
    const decisionModelMetadata =
      availableDecisionModels !== undefined
        ? (() => {
            const normalized = normalizeAvailableModels(availableDecisionModels);
            return {
              availableDecisionProviders: normalized.availableProviders,
              availableDecisionModels: normalized.availableModels,
            };
          })()
        : undefined;
    log.debug("settings_payload_built", { scope, keys: keys.length });
    // Resolved file path (project scope only) — identity of the settings
    // file being described, independent of the session's cwd (Qodo R5).
    const settingsPath = scope === "project" ? getSettingsPath(cwd) : undefined;
    return {
      scope,
      keys,
      hostResources: getHostResources(),
      ...(modelMetadata ?? {}),
      ...(decisionModelMetadata ?? {}),
      settingsPath,
      settingsRoot: settingsPath ? nearestRealPath(dirname(dirname(settingsPath))) : undefined,
      settingsChain: scope === "project" ? resolveProjectSettingsRoots(cwd) : undefined,
    };
  } catch (e: any) {
    log.warn("settings_payload_failed", { scope, error: e?.message });
    return { scope, keys: [], error: e?.message };
  }
}

/**
 * Validate a browser-supplied value against the unified settings schema
 * and enforce `global_only` scope semantics.
 * Returns an error string, or null when the value is valid.
 */
export function validateSettingValue(key: string, value: unknown, scope?: SettingsScope): string | null {
  if (scope === "project" && value !== null && SETTINGS_KEYS[key]?.global_only) {
    return `${key} is global-only and cannot be set in project scope`;
  }
  const result = validateSetting(key, value, { allowNull: true });
  return result.ok ? null : result.error;
}

/** Apply one setting to a scope's file using a verified authorization proof. value === null removes the key. */
export function applySetting(
  cwd: string,
  scope: unknown,
  key: string,
  value: unknown,
  opts?: { proof?: SettingsMutationProof; pairedValue?: unknown },
): { ok: boolean; error?: string; clearedPairedKey?: string; updatedPairedKey?: string } {
  if (!isSettingsScope(scope)) return { ok: false, error: "invalid scope" };
  const validationError = validateSettingValue(key, value, scope);
  if (validationError) {
    log.warn("browser_setting_rejected", { scope, key, error: validationError });
    return { ok: false, error: validationError };
  }

  const pairedModelKey = PAIRED_MODEL_KEYS[key];
  const hasPairedValue = Boolean(
    pairedModelKey && opts && "pairedValue" in opts && opts.pairedValue !== undefined,
  );
  if (hasPairedValue && pairedModelKey) {
    const pairedValidationError = validateSettingValue(pairedModelKey, opts!.pairedValue, scope);
    if (pairedValidationError) {
      log.warn("browser_setting_rejected", { scope, key: pairedModelKey, error: pairedValidationError });
      return { ok: false, error: pairedValidationError };
    }
  }

  const result =
    hasPairedValue && pairedModelKey
      ? mutateSettingsTransaction(opts?.proof as SettingsMutationProof, cwd, scope, [
          { key, value: value === null ? undefined : value },
          { key: pairedModelKey, value: opts!.pairedValue === null ? undefined : opts!.pairedValue },
        ])
      : pairedModelKey
        ? mutateSettingsTransaction(opts?.proof as SettingsMutationProof, cwd, scope, [
            { key, value: value === null ? undefined : value, pairedModelKey },
          ])
        : mutateSetting(opts?.proof as SettingsMutationProof, cwd, scope, key, value);

  if (!result.ok) {
    if (result.reason === "forbidden") {
      log.warn("browser_setting_forbidden", { scope, key, error: result.error });
    } else if (result.reason === "corrupt") {
      log.warn("browser_setting_save_refused_malformed_file", { scope, key, filePath: result.file });
    } else {
      log.error("browser_setting_apply_failed", { scope, key, error: result.error });
    }
    return { ok: false, error: result.error };
  }
  if (hasPairedValue && pairedModelKey) {
    log.info("browser_setting_applied", {
      scope,
      key,
      cleared: value === null,
      updatedPairedKey: pairedModelKey,
    });
    return { ok: true, updatedPairedKey: pairedModelKey };
  }
  const clearedPairedKey = result.clearedPairedKey;
  log.info("browser_setting_applied", {
    scope,
    key,
    cleared: value === null,
    ...(clearedPairedKey ? { clearedPairedKey } : {}),
  });
  return { ok: true, ...(clearedPairedKey ? { clearedPairedKey } : {}) };
}

/**
 * Run `pi mcp <args>` and resolve stdout (rejects with .stdout attached on failure).
 *
 * Async on purpose: this runs inside the live Pi process's websocket handler,
 * and `pi mcp login` can wait on OAuth browser completion for minutes — a
 * synchronous exec would block the event loop (TUI, agent streaming, timers,
 * every pidash socket) for the whole timeout window.
 */
export async function runMcp(args: string[], cwd: string, timeoutMs = 60000): Promise<string> {
  const { stdout } = await execFileAsync("pi", ["mcp", ...args], {
    cwd,
    encoding: "utf-8",
    timeout: timeoutMs,
    env: { ...process.env, PI_MCP_NO_BROWSER: process.env.PI_MCP_NO_BROWSER },
  });
  return stdout;
}

function isPlainObject(v: unknown): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseMcpServerList(raw: string, allowSingleObject: boolean): unknown[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    return parsed.every(isPlainObject) ? parsed : null;
  }
  if (parsed !== null && typeof parsed === "object") {
    const servers = (parsed as { servers?: unknown }).servers;
    if (Array.isArray(servers)) {
      return servers.every(isPlainObject) ? servers : null;
    }
    if (allowSingleObject) return [parsed];
  }
  return null;
}

/** Parse `pi mcp list --json` output. Returns servers array or error. */
export async function mcpList(
  cwd: string,
  runner: (args: string[], cwd: string) => Promise<string> = runMcp,
  logger: Pick<Logger, "warn"> = log,
): Promise<{ servers?: unknown[]; raw?: string; error?: string }> {
  try {
    const out = await runner(["list", "--json"], cwd);
    const servers = parseMcpServerList(out, true);
    return servers !== null ? { servers } : { raw: out };
  } catch (e: any) {
    // `pi mcp list --json` exits non-zero when any server is errored, while
    // still emitting the full `{ servers: [...] }` payload on stdout.
    const errStdout =
      typeof e?.stdout === "string"
        ? e.stdout
        : Buffer.isBuffer(e?.stdout)
          ? e.stdout.toString("utf-8")
          : "";
    const servers = parseMcpServerList(errStdout, false);
    if (servers !== null && servers.length > 0) {
      const errStderr =
        typeof e?.stderr === "string"
          ? e.stderr.trim()
          : Buffer.isBuffer(e?.stderr)
            ? e.stderr.toString("utf-8").trim()
            : "";
      logger.warn("mcp_list_nonzero_parsed", { count: servers.length, code: e?.code ?? null, stderr: errStderr });
      return { servers };
    }
    logger.warn("mcp_list_failed", { error: e?.message });
    return { error: String(e?.stderr || e?.message || e) };
  }
}

// ── #1427: Worktrees panel operations (single source of truth with TUI /worktree) ──

export const MAX_WORKTREE_STATUS_LINES = 60;

export const WORKTREE_DIRTY_POLL_INTERVAL_MS = 60_000;

export interface WorktreeSummary {
  worktreeCount: number;
  worktreeDirtyCount: number;
  inLinkedWorktree: boolean;
}

export function worktreeSummaryEqual(a: WorktreeSummary | null, b: WorktreeSummary): boolean {
  return (
    a !== null &&
    a.worktreeCount === b.worktreeCount &&
    a.worktreeDirtyCount === b.worktreeDirtyCount &&
    a.inLinkedWorktree === b.inLinkedWorktree
  );
}

/**
 * Fast worktree summary for the InfoBar badge. Uses `detectWorktreePresence` first
 * to avoid spawning git in single-checkout repositories. When `includeDirty` is false
 * (the 10s periodic tick), avoids spawning `git status` across every worktree and
 * preserves `fallbackDirtyCount` (clamped when no linked worktrees exist).
 * Returns `null` on a failed git listing so callers retain the last valid summary
 * instead of overwriting the badge with zeros.
 */
export async function getWorktreeSummary(
  cwd: string,
  deps: Pick<WorktreeDeps, "runGitAsync"> & {
    hasLinkedWorktreesHint?: (dir: string) => boolean | null;
    includeDirty?: boolean;
    fallbackDirtyCount?: number;
  } = {},
): Promise<WorktreeSummary | null> {
  const checkPresence = deps.hasLinkedWorktreesHint ?? detectWorktreePresence;
  const includeDirty = deps.includeDirty ?? false;
  try {
    if (checkPresence(cwd) === false) {
      return { worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false };
    }
    const listed = await listWorktreesCheckedAsync(cwd, {
      includeDirty,
      forceRefresh: false,
      runGitAsync: deps.runGitAsync,
    });
    if (!listed.ok) {
      log.debug("worktree_summary_git_failed", { cwd, error: listed.error });
      return null;
    }
    const entries = listed.entries;
    const worktreeCount = countLinkedWorktrees(entries);
    const worktreeDirtyCount = includeDirty
      ? entries.filter((w) => (w.dirty?.total ?? 0) > 0).length
      : worktreeCount > 0
        ? Math.max(0, deps.fallbackDirtyCount ?? 0)
        : 0;
    return {
      worktreeCount,
      worktreeDirtyCount,
      inLinkedWorktree: isInLinkedWorktree(entries),
    };
  } catch (e: any) {
    log.debug("worktree_summary_failed", { cwd, error: e?.message || String(e) });
    return null;
  }
}

/** Project a `WorktreeView` into the browser wire representation using shared TUI helpers. */
export function buildWorktreeItem(wt: WorktreeView, cwd: string): WorktreeItem {
  const guard = canRemoveWorktree(wt);
  return {
    id: wt.id,
    path: wt.path,
    relativePath: displayWorktreePath(wt.path, cwd),
    label: formatWorktreeLabel(wt),
    head: wt.head,
    branch: wt.branch,
    detached: wt.detached,
    bare: wt.bare,
    isMain: wt.isMain,
    isCurrent: wt.isCurrent,
    locked: wt.locked,
    ...(wt.lockedReason ? { lockedReason: wt.lockedReason } : {}),
    prunable: wt.prunable,
    ...(wt.prunableReason ? { prunableReason: wt.prunableReason } : {}),
    ...(wt.dirty ? { dirty: wt.dirty } : {}),
    dirtyText: formatDirtyText(wt),
    tags: formatWorktreeTags(wt),
    peers: wt.peers.map((p) => ({ ...p })),
    ...(wt.peersUnverifiedReason ? { peersUnverifiedReason: wt.peersUnverifiedReason } : {}),
    ...(wt.pr ? { pr: { number: wt.pr.number, url: wt.pr.url } } : {}),
    canRemove: guard.allowed,
    ...(!guard.allowed && guard.needsForce ? { canForceRemove: true } : {}),
    ...(guard.allowed ? {} : { removeBlockedReason: guard.reason }),
  };
}

/** Load the full worktree list payload for PiDash using `loadWorktreeViewsChecked`. */
export async function loadWorktreesPayload(
  cwd: string,
  opts: {
    forceRefresh?: boolean;
    forceRefreshPrs?: boolean;
    includePrs?: boolean;
    deps?: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "fetchOpenPrs">;
  } = {},
): Promise<WorktreeListPayload> {
  try {
    const res = await loadWorktreeViewsChecked(cwd, opts.deps ?? {}, opts.forceRefresh ?? true, {
      includePrs: opts.includePrs ?? true,
      forceRefreshPrs: opts.forceRefreshPrs ?? false,
      strictPeers: true,
    });
    if (!res.ok) {
      const error = res.error || "Failed to list git worktrees.";
      log.warn("worktrees_payload_git_failed", { cwd, error });
      return {
        cwd,
        linkedCount: 0,
        dirtyCount: 0,
        inLinkedWorktree: false,
        worktrees: [],
        error,
      };
    }
    const views = res.views;
    const linkedCount = countLinkedWorktrees(views);
    const dirtyCount = views.filter((w) => (w.dirty?.total ?? 0) > 0).length;
    const inLinked = isInLinkedWorktree(views);
    const repoRoot = views.find((w) => w.isMain)?.path;
    const worktrees = views.map((w) => buildWorktreeItem(w, cwd));
    log.debug("worktrees_payload_built", { cwd, count: worktrees.length, linkedCount, dirtyCount });
    return {
      cwd,
      ...(repoRoot ? { repoRoot } : {}),
      linkedCount,
      dirtyCount,
      inLinkedWorktree: inLinked,
      worktrees,
    };
  } catch (e: any) {
    const error = e?.message || String(e);
    log.warn("worktrees_payload_failed", { cwd, error });
    return {
      cwd,
      linkedCount: 0,
      dirtyCount: 0,
      inLinkedWorktree: false,
      worktrees: [],
      error,
    };
  }
}

/**
 * Load HEAD subject and `git status --short` (capped at 60 lines) for one registered worktree.
 * Validates the exact registered path via `listWorktreesCheckedAsync` with `includeDirty: false`
 * (avoiding per-worktree status scans) and rejects unregistered paths or git listing failures.
 */
export async function loadWorktreeDetailPayload(
  cwd: string,
  targetPath: unknown,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers"> = {},
): Promise<WorktreeDetailPayload> {
  const pathStr = typeof targetPath === "string" ? targetPath.trim() : "";
  if (!pathStr) {
    return {
      path: "",
      headSubject: "",
      statusLines: [],
      truncatedCount: 0,
      statusOk: false,
      error: "Worktree path is required.",
    };
  }
  try {
    const listed = await listWorktreesCheckedAsync(cwd, {
      includeDirty: false,
      forceRefresh: false,
      runGitAsync: deps.runGitAsync,
    });
    if (!listed.ok) {
      const error = listed.error || "Failed to list git worktrees.";
      log.warn("worktree_detail_list_failed", { cwd, path: pathStr, error });
      return {
        path: pathStr,
        headSubject: "",
        statusLines: [],
        truncatedCount: 0,
        statusOk: false,
        error,
      };
    }
    const entry = listed.entries.find((w) => w.path === pathStr);
    if (!entry) {
      log.warn("worktree_detail_not_found", { cwd, path: pathStr });
      return {
        path: pathStr,
        headSubject: "",
        statusLines: [],
        truncatedCount: 0,
        statusOk: false,
        error: "Worktree not found in this repository.",
      };
    }
    const detail = await loadWorktreeDetail({ ...entry, id: entry.path, peers: [] }, deps.runGitAsync);
    const total = detail.statusLines.length;
    const statusLines = detail.statusLines.slice(0, MAX_WORKTREE_STATUS_LINES);
    const truncatedCount = Math.max(0, total - MAX_WORKTREE_STATUS_LINES);
    log.debug("worktree_detail_loaded", { path: entry.path, lines: statusLines.length, truncatedCount });
    return {
      path: entry.path,
      headSubject: detail.headSubject,
      statusLines,
      truncatedCount,
      statusOk: detail.statusOk !== false,
      ...(detail.statusError ? { statusError: detail.statusError } : {}),
    };
  } catch (e: any) {
    const error = e?.message || String(e);
    log.warn("worktree_detail_failed", { cwd, path: pathStr, error });
    return {
      path: pathStr,
      headSubject: "",
      statusLines: [],
      truncatedCount: 0,
      statusOk: false,
      error,
    };
  }
}

/** Run `git worktree prune -v` and `.worktrees/` ghost cleanup via the shared `runWorktreePrune` helper. */
export async function pruneWorktreesOp(
  cwd: string,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "onWorktreesChanged" | "logger"> = {},
): Promise<WorktreeOpResult> {
  try {
    const res = await runWorktreePrune(cwd, deps);
    log.info("browser_worktree_prune", {
      cwd,
      ok: res.ok,
      pruned: res.pruned.length,
      removedGhosts: res.removedGhosts.length,
      skippedGhosts: res.skippedGhosts.length,
    });
    return {
      op: "prune",
      ok: res.ok,
      message: res.message,
      pruned: res.pruned,
      removedGhosts: res.removedGhosts,
      skippedGhosts: res.skippedGhosts,
    };
  } catch (e: any) {
    const error = e?.message || String(e);
    log.warn("browser_worktree_prune_failed", { cwd, error });
    return {
      op: "prune",
      ok: false,
      message: `Worktree prune failed: ${error}`,
      pruned: [],
      removedGhosts: [],
      skippedGhosts: [],
    };
  }
}

export interface WorktreeExpectedIdentity {
  head?: string;
  branch?: string | null;
}

/**
 * Guarded single or bulk `git worktree remove [--force]` via `executeGuardedWorktreeRemove`.
 * Server-side strictly enforces main, current, locked, active COMS peer, and unverifiable
 * COMS registry protections even when `options.force` is true.
 * When `options.expectedByPath` is provided, verifies each target's HEAD/branch still matches
 * what the user confirmed before removing.
 */
export async function removeWorktreesOp(
  cwd: string,
  rawPaths: unknown,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "onWorktreesChanged"> = {},
  options?: { force?: boolean; expectedByPath?: Record<string, WorktreeExpectedIdentity> },
): Promise<WorktreeOpResult> {
  const force = options?.force === true;
  const expectedByPath = options?.expectedByPath;
  const inputList = Array.isArray(rawPaths)
    ? rawPaths
    : typeof rawPaths === "string"
      ? [rawPaths]
      : [];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const item of inputList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    paths.push(trimmed);
  }

  if (paths.length === 0) {
    return {
      op: "remove",
      ok: false,
      message: "No worktree paths specified.",
      removed: [],
      failed: [],
    };
  }

  const removed: string[] = [];
  const failed: WorktreeOpFailure[] = [];
  let singleMessage = "";

  for (const targetPath of paths) {
    try {
      const expected = expectedByPath?.[targetPath];
      const res = await executeGuardedWorktreeRemove(cwd, targetPath, deps, {
        force,
        ...(expected?.head !== undefined ? { expectedHead: expected.head } : {}),
        ...(expected?.branch !== undefined ? { expectedBranch: expected.branch } : {}),
      });
      if (paths.length === 1) singleMessage = res.message;
      if (res.ok) {
        removed.push(targetPath);
      } else {
        failed.push({
          path: targetPath,
          relativePath: displayWorktreePath(targetPath, cwd),
          reason: res.message,
          ...(res.needsForce ? { needsForce: true } : {}),
        });
      }
    } catch (e: any) {
      const reason = e?.message || String(e);
      if (paths.length === 1) singleMessage = reason;
      failed.push({
        path: targetPath,
        relativePath: displayWorktreePath(targetPath, cwd),
        reason,
      });
    }
  }

  const ok = failed.length === 0 && removed.length > 0;
  const needsForce = failed.some((f) => f.needsForce === true);
  let message: string;
  if (paths.length === 1) {
    message = singleMessage || (ok ? `Removed worktree: ${displayWorktreePath(paths[0], cwd)}` : "Failed to remove worktree.");
  } else if (ok) {
    message = `Removed ${removed.length} worktrees.`;
  } else if (removed.length > 0) {
    message = `Removed ${removed.length}/${paths.length} worktrees (${failed.length} skipped/failed: ${failed.map((f) => f.relativePath).join(", ")}).`;
  } else {
    message = `Cannot remove ${failed.length} worktree${failed.length === 1 ? "" : "s"}: ${failed.map((f) => `${f.relativePath} (${f.reason})`).join("; ")}`;
  }

  log.info("browser_worktree_remove", {
    cwd,
    requested: paths.length,
    removed: removed.length,
    failed: failed.length,
    ...(force ? { force: true } : {}),
    ...(needsForce ? { needsForce: true } : {}),
  });

  return { op: "remove", ok, message, ...(needsForce ? { needsForce: true } : {}), removed, failed };
}
