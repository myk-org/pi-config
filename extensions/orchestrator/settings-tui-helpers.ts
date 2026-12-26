/**
 * Settings TUI presentation & picker helpers — pure functions with no
 * pi-coding-agent or pi-tui dependencies.
 *
 * Persistence, validation, source detection, and caching live in `project-settings.ts`.
 */

import {
  EMPTY_VALUE_SENTINEL,
  SETTINGS_KEYS,
  cloneDefaultValue,
  formatHostResourcesHint,
  getCachedSettingsLayers,
  getEffectiveSettingsLayers,
  getFilePathForScope,
  getHostResources,
  getSettingEnvValue,
  isDefaultSettingValue,
  parseSettingInput,
  readSettingsFile,
  type HostResources,
  type SettingSource,
  type SettingsKeyDef,
} from "./project-settings.js";
import { projectSettingsTrust } from "./bash-policy.js";
import { resolveEffectiveRestrictedFoldersScopesReadOnly } from "./restricted-folders.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("settings_tui");

export { EMPTY_VALUE_SENTINEL, formatHostResourcesHint, getHostResources, type HostResources };

/** Coms resource/concurrency keys that benefit from displaying host CPU/RAM capacity (#1562). */
export const HOST_RESOURCES_HINT_KEYS: ReadonlySet<string> = new Set([
  "coms_peer_sandbox_cpus",
  "coms_peer_sandbox_memory",
  "coms_peer_sandbox_pids_limit",
  "coms_max_concurrent_peers",
]);

/** Whether the Settings UI should render the cached host hardware hint (`Host: N CPUs · M GiB RAM`). */
export function shouldShowHostResourcesHint(
  categoryLabel: string | undefined,
  visibleKeyIds: readonly string[],
  isSearchMode: boolean,
): boolean {
  if (!isSearchMode) return categoryLabel === "Coms";
  return visibleKeyIds.some((id) => HOST_RESOURCES_HINT_KEYS.has(id));
}

// ── Category grouping ───────────────────────────────────────────────

export interface CategoryDef {
  label: string;
  keys: string[];
}

// Build CATEGORIES dynamically from schema `group` field.
// Preserves insertion order from settings-keys.json — groups appear
// in the order their first key is declared.
export const CATEGORIES: CategoryDef[] = (() => {
  const groupMap = new Map<string, string[]>();
  for (const [key, def] of Object.entries(SETTINGS_KEYS)) {
    const group = def.group || "Other";
    if (!groupMap.has(group)) groupMap.set(group, []);
    groupMap.get(group)!.push(key);
  }
  return [...groupMap.entries()].map(([label, keys]) => ({ label, keys }));
})();

// ── Secret detection & masking ──────────────────────────────────────

const SECRET_KEY_PATTERN = /token|secret|password|auth/i;

/**
 * Token keys intentionally viewable & copyable in local TUI and loopback-only local HTTP APIs,
 * while still redacted for non-loopback HTTP callers, WS broadcasts, and model-visible tool output.
 */
export const LOCAL_VIEWABLE_TOKEN_KEYS: ReadonlySet<string> = new Set(["pi_ws_hub_token"]);

/** Return true when a key or its env var looks like a secret that should be masked. */
export function isSecretSettingKey(key: string, def?: SettingsKeyDef): boolean {
  return (
    def?.secret === true ||
    SECRET_KEY_PATTERN.test(key) ||
    (typeof def?.env === "string" && SECRET_KEY_PATTERN.test(def.env))
  );
}

/** Mask secret-like string values while leaving non-secret values untouched. */
export function maskSettingValue(key: string, value: unknown, def?: SettingsKeyDef): unknown {
  if ((!def || def.type === "string") && isSecretSettingKey(key, def) && typeof value === "string" && value !== "") {
    return value.length > 4 ? "••••" + value.slice(-4) : "••••••••";
  }
  return value;
}

const INLINE_CREDENTIAL_RULES: ReadonlyArray<[RegExp, string]> = [
  // Embedded URL credentials: scheme://user:<redacted>@host
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g, "$1[REDACTED]$3"],
  // Authorization headers / bearer / basic tokens
  [/(\b(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{6,})/gi, "$1[REDACTED]"],
  // Well-known API key / PAT prefixes
  [/\b(?:ghp|gho|ghu|ghs|ghr|glpat|npm)_[A-Za-z0-9_]{8,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, "[REDACTED]"],
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]"],
  // Env / query / key=value credential assignments
  [/(\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH|CREDENTIAL)[A-Za-z0-9_]*=)(?:'[^']*'|"[^"]*"|[^\s;&|'"]+)/gi, "$1[REDACTED]"],
  // CLI flags like --token value / --password=value / -p=...
  [/(--?(?:token|password|passwd|secret|api-key|apikey|auth)(?:=|\s+))(?:'[^']*'|"[^"]*"|[^\s;&|'"]+)/gi, "$1[REDACTED]"],
  // curl -u user:pass
  [/(\s-u\s+[^\s:'"]+:)(?:'[^']*'|"[^"]*"|[^\s;&|'"]+)/g, "$1[REDACTED]"],
];

/** Redact inline credentials from command patterns or free-text values before returning to the LLM. */
export function redactInlineCredentials(text: string): string {
  let out = text;
  for (const [pattern, replacement] of INLINE_CREDENTIAL_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Sanitize a setting value for model-visible tool output:
 * - masks secret-named string keys completely
 * - redacts inline credentials inside strings, string arrays (e.g. dangerous_command_allowlist),
 *   and nested object values (e.g. tool_permissions, agent_overrides)
 * Persistence paths must never pass their write payloads through this function.
 */
export function sanitizeSettingValueForModel(key: string, value: unknown, def?: SettingsKeyDef): unknown {
  if ((!def || def.type === "string") && isSecretSettingKey(key, def) && typeof value === "string") {
    return maskSettingValue(key, value, def);
  }
  if (typeof value === "string") {
    return redactInlineCredentials(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) =>
      typeof entry === "string" ? redactInlineCredentials(entry) : sanitizeSettingValueForModel(key, entry),
    );
  }
  if (value !== null && typeof value === "object") {
    const sanitized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "tokenHash" && typeof v === "string") {
        sanitized[k] = v ? "sha256:••••" : "";
        continue;
      }
      sanitized[k] = sanitizeSettingValueForModel(k, v);
    }
    return sanitized;
  }
  return value;
}

/** Return the schema category label for a setting key. */
export function getCategoryLabelForKey(key: string): string {
  return SETTINGS_KEYS[key]?.group || "Other";
}

export interface SettingBreakdown {
  key: string;
  category: string;
  type: string;
  enum?: string[];
  description: string;
  global_only: boolean;
  env_var: string | null;
  source: SettingSource;
  effective: unknown;
  scopes: {
    env: unknown;
    project: unknown;
    global: unknown;
    default: unknown;
  };
  set_in: Array<"project" | "global" | "env">;
}

const OUTSIDE_CWD_RANK: Record<string, number> = { allow: 0, ask: 1, deny: 2 };

/** Security allowlists where global always applies and project applies only when untracked. */
const TRUST_GATED_UNION_LIST_KEYS: ReadonlySet<string> = new Set([
  "outside_cwd_allowlist",
  "outside_symlinks_cwd_allowlist",
  "dangerous_command_allowlist",
]);

/** Security lists where global and project always union unconditionally. */
const UNCONDITIONAL_UNION_LIST_KEYS: ReadonlySet<string> = new Set([
  "restricted_folders",
]);

/** Return true when `key` is a security `string_list` whose runtime value unions global and project scopes. */
export function isUnionedSecurityListKey(key: string): boolean {
  return TRUST_GATED_UNION_LIST_KEYS.has(key) || UNCONDITIONAL_UNION_LIST_KEYS.has(key);
}

function extractStringListEntries(raw: unknown, trim: boolean): string[] {
  if (!Array.isArray(raw)) return [];
  const entries: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = trim ? item.trim() : item;
    if (normalized.length > 0) entries.push(normalized);
  }
  return entries;
}

export interface UnionedSecurityListResolution {
  value: string[];
  source: SettingSource;
  projectTrusted: boolean;
  globalContributes: boolean;
  projectContributes: boolean;
}

/**
 * Compute the exact runtime-effective union for a merged security `string_list` key:
 * - `outside_cwd_allowlist`, `outside_symlinks_cwd_allowlist`, `dangerous_command_allowlist`:
 *   global + project (only when `projectSettingsTrust(cwd) === "untracked"`), deduplicated preserving order.
 * - `restricted_folders`: global + project unconditionally, deduplicated preserving order.
 */
export function resolveUnionedSecurityList(
  cwd: string,
  key: string,
  layers?: { global: Record<string, unknown>; project: Record<string, unknown> },
): UnionedSecurityListResolution {
  const resolvedLayers = layers ?? (getCachedSettingsLayers(cwd, { verifyFresh: true }) as {
    global: Record<string, unknown>;
    project: Record<string, unknown>;
  });
  // `dangerous_command_allowlist` matches raw non-empty glob strings; path/folder lists trim entries.
  const trim = key !== "dangerous_command_allowlist";
  let globalEntries = extractStringListEntries(resolvedLayers.global[key], trim);
  const rawProjectEntries = extractStringListEntries(resolvedLayers.project[key], trim);
  let projectTrusted: boolean;
  let projectEntries: string[];
  if (UNCONDITIONAL_UNION_LIST_KEYS.has(key)) {
    projectTrusted = true;
    // Apply this process's monotonic restricted_folders floor read-only so external unattested
    // file edits cannot make settings_get/PiDash hide folders enforcement still blocks.
    const floored = resolveEffectiveRestrictedFoldersScopesReadOnly(cwd, globalEntries, rawProjectEntries);
    globalEntries = floored.global;
    projectEntries = floored.project;
  } else {
    // Skip the git ls-files trust check when the project file defines no entries for this key.
    projectTrusted = rawProjectEntries.length === 0 || projectSettingsTrust(cwd) === "untracked";
    projectEntries = projectTrusted ? rawProjectEntries : [];
  }

  const seen = new Set<string>();
  const combined: string[] = [];
  for (const entry of [...globalEntries, ...projectEntries]) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    combined.push(entry);
  }

  const globalContributes = globalEntries.length > 0;
  const projectContributes = projectEntries.length > 0;
  const source: SettingSource =
    projectContributes && globalContributes
      ? "P+G"
      : projectContributes
        ? "P"
        : globalContributes
          ? "G"
          : "D";

  log.debug("resolveUnionedSecurityList", {
    key,
    source,
    count: combined.length,
    projectTrusted,
    globalContributes,
    projectContributes,
  });

  return {
    value: combined,
    source,
    projectTrusted,
    globalContributes,
    projectContributes,
  };
}

/** Build a structured per-scope breakdown for a single known setting key (model/API-safe redacted). */
export function buildSettingBreakdown(
  cwd: string,
  key: string,
  layers?: { global: Record<string, unknown>; project: Record<string, unknown> },
  opts?: { revealLocalViewableTokens?: boolean },
): SettingBreakdown | null {
  const def = SETTINGS_KEYS[key];
  if (!def) return null;

  const resolvedLayers = layers ?? (getEffectiveSettingsLayers(cwd, { verifyFresh: true }) as {
    global: Record<string, unknown>;
    project: Record<string, unknown>;
  });

  const hasProject = !def.global_only && resolvedLayers.project[key] !== undefined;
  const hasGlobal = resolvedLayers.global[key] !== undefined;
  const hasGlobalOverride = hasGlobal && !isDefaultSettingValue(def, resolvedLayers.global[key]);
  let envRaw: unknown = getSettingEnvValue(key);
  let hasEnv = envRaw !== undefined;
  const defaultVal = cloneDefaultValue(def);

  let source: SettingSource;
  let effectiveRaw: unknown;
  if (key === "outside_cwd_access") {
    const parseMode = (v: unknown): string | null => {
      if (typeof v !== "string") return null;
      const norm = v.trim().toLowerCase();
      return norm === "allow" || norm === "ask" || norm === "deny" ? norm : null;
    };
    const envMode = parseMode(process.env.PI_OUTSIDE_CWD_ACCESS);
    const isInheritedChild =
      process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_COMS_SUPERVISED_PEER === "1";
    const inheritedMode = isInheritedChild ? parseMode(process.env.PI_CWD_BOUNDARY_MODE) : null;
    if (envMode) {
      envRaw = envMode;
      hasEnv = true;
      source = "E";
      effectiveRaw = envMode;
    } else {
      const projectMode = hasProject ? parseMode(resolvedLayers.project[key]) : null;
      const globalMode = hasGlobal ? parseMode(resolvedLayers.global[key]) : null;
      const pEff = projectMode ?? "allow";
      const gEff = globalMode ?? "allow";
      if (OUTSIDE_CWD_RANK[gEff]! >= OUTSIDE_CWD_RANK[pEff]! && globalMode && globalMode !== "allow") {
        source = "G";
        effectiveRaw = gEff;
      } else if (projectMode !== null) {
        source = "P";
        effectiveRaw = pEff;
      } else {
        source = "D";
        effectiveRaw = "allow";
      }
    }
    if (inheritedMode && OUTSIDE_CWD_RANK[inheritedMode]! > OUTSIDE_CWD_RANK[String(effectiveRaw)]!) {
      envRaw = inheritedMode;
      hasEnv = true;
      source = "E";
      effectiveRaw = inheritedMode;
    }
  } else if (isUnionedSecurityListKey(key)) {
    const unioned = resolveUnionedSecurityList(cwd, key, resolvedLayers);
    source = unioned.source;
    effectiveRaw = unioned.value;
  } else if (hasProject) {
    source = "P";
    effectiveRaw = resolvedLayers.project[key];
  } else if (hasEnv) {
    source = "E";
    effectiveRaw = envRaw;
  } else if (hasGlobalOverride) {
    source = "G";
    effectiveRaw = resolvedLayers.global[key];
  } else {
    source = "D";
    effectiveRaw = defaultVal;
  }

  const setIn: Array<"project" | "global" | "env"> = [];
  if (hasProject) setIn.push("project");
  if (hasEnv) setIn.push("env");
  if (hasGlobalOverride) setIn.push("global");

  const revealValue = opts?.revealLocalViewableTokens === true && LOCAL_VIEWABLE_TOKEN_KEYS.has(key);
  const sanitize = (v: unknown) => (revealValue ? v : sanitizeSettingValueForModel(key, v, def));

  return {
    key,
    category: def.group || "Other",
    type: def.type,
    ...(Array.isArray(def.enum) && def.enum.length > 0 ? { enum: [...def.enum] } : {}),
    description: def.description,
    global_only: def.global_only === true,
    env_var: def.env ?? null,
    source,
    effective: sanitize(effectiveRaw),
    scopes: {
      env: hasEnv ? sanitize(envRaw) : null,
      project: hasProject ? sanitize(resolvedLayers.project[key]) : null,
      global: hasGlobal ? sanitize(resolvedLayers.global[key]) : null,
      default: sanitize(defaultVal),
    },
    set_in: setIn,
  };
}

/** Compute the visible slice `[start, end)` of a scrollable category sidebar. */
export function computeSidebarWindow(
  total: number,
  selectedIndex: number,
  maxVisible: number,
): { start: number; end: number } {
  if (total <= 0 || maxVisible <= 0) return { start: 0, end: 0 };
  if (total <= maxVisible) return { start: 0, end: total };
  const clamped = Math.max(0, Math.min(total - 1, selectedIndex));
  const half = Math.floor(maxVisible / 2);
  const start = Math.max(0, Math.min(clamped - half, total - maxVisible));
  return { start, end: Math.min(total, start + maxVisible) };
}

const WORDS: Record<string, string> = {
  acp: "ACP", afk: "AFK", ai: "AI", cpus: "CPUs", cwd: "working folder", dco: "DCO", dir: "folder", e2e: "E2E", id: "ID", pi: "Pi",
  pidash: "PiDash", pids: "process", pidiff: "PiDiff", pitasks: "Pi tasks", qa: "Q&A", sdk: "SDK", statuspage: "Status Page", tui: "TUI", url: "URL", ws: "hub",
};
const UNITS: Record<string, string> = { ms: "ms", s: "seconds", seconds: "seconds", minutes: "minutes", hours: "hours", days: "days", pct: "%" };

/** `backup_model_failover_cooldown_minutes` → `Backup model failover cooldown (minutes)` */
export function readableName(key: string): string {
  const words = key.split("_");
  const def = SETTINGS_KEYS[key];
  if (def?.group === "Logging" && words[0] === "log") words.push(words.shift()!, "level");
  // The value says on or off. `remote_machines_enabled` stays, because `remote_machines` is a setting too.
  if (words.length > 1 && /^enabled?$/.test(words.at(-1)!) && !SETTINGS_KEYS[words.slice(0, -1).join("_")]) words.pop();
  const unit = words.length > 1 && def?.type !== "string" ? UNITS[words.at(-1)!] : undefined;
  if (unit) words.pop();
  const text = words.map((word) => WORDS[word] ?? word).filter((word, i, all) => word !== all[i - 1]).join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1) + (unit ? ` (${unit})` : "");
}

/** Cross-category search matcher over setting keys, category names, and descriptions. */
export function filterSettingsAcrossCategories<T extends { id: string; description?: string }>(
  items: readonly T[],
  query: string,
  getCategoryLabel: (id: string) => string = getCategoryLabelForKey,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const qId = q.replace(/[\s-]+/g, "_");

  const exactId: T[] = [];
  const prefixOrWordId: T[] = [];
  const substringMatch: T[] = [];
  const fuzzyMatch: T[] = [];

  for (const item of items) {
    const idLower = item.id.toLowerCase();
    const nameLower = readableName(item.id).toLowerCase();
    const catLower = getCategoryLabel(item.id).toLowerCase();
    const descLower = (item.description || "").toLowerCase();

    if (idLower === qId || nameLower === q || catLower === q) {
      exactId.push(item);
    } else if (idLower.startsWith(qId) || idLower.includes(`_${qId}`) || ` ${nameLower}`.includes(` ${q}`) || catLower.startsWith(q)) {
      prefixOrWordId.push(item);
    } else if (idLower.includes(qId) || nameLower.includes(q) || catLower.includes(q) || descLower.includes(q)) {
      substringMatch.push(item);
    } else {
      // Subsequence fuzzy fallback on key + category
      const hay = `${idLower} ${catLower}`;
      let qi = 0;
      for (let hi = 0; hi < hay.length && qi < q.length; hi++) {
        if (hay[hi] === q[qi]) qi++;
      }
      if (qi === q.length) fuzzyMatch.push(item);
    }
  }

  return [...exactId, ...prefixOrWordId, ...substringMatch, ...fuzzyMatch];
}

// ── Value formatting ────────────────────────────────────────────────

export function formatValue(key: string, value: unknown, def: SettingsKeyDef): string {
  if (value === undefined || value === null) return String(def.default);

  // Mask secret-like keys (except locally viewable tokens such as pi_ws_hub_token)
  if (
    def.type === "string" &&
    isSecretSettingKey(key, def) &&
    !LOCAL_VIEWABLE_TOKEN_KEYS.has(key) &&
    typeof value === "string" &&
    value !== ""
  ) {
    return value.length > 4 ? "••••" + value.slice(-4) : "••••••••";
  }

  switch (def.type) {
    case "bool":
    case "bool_enable":
      return value ? "true" : "false";
    case "bool_or_string":
      if (typeof value === "boolean") return value ? "true" : "false";
      return String(value);
    case "int":
    case "port":
    case "number":
      return String(value);
    case "string":
      return value === "" ? EMPTY_VALUE_SENTINEL : String(value);
    case "string_list":
      if (Array.isArray(value)) return value.length > 0 ? `${value.length} ${value.length === 1 ? "entry" : "entries"}` : EMPTY_VALUE_SENTINEL;
      return String(value);
    case "agent_overrides":
      if (typeof value === "object" && value !== null) {
        const entries = Object.entries(value);
        return entries.length > 0 ? `${entries.length} override(s)` : "(none)";
      }
      return "(none)";
    case "tool_permissions":
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const entries = Object.entries(value);
        return entries.length > 0 ? `${entries.length} rule(s)` : "(none)";
      }
      return "(none)";
    case "remote_machines":
      if (Array.isArray(value)) {
        return value.length > 0 ? `${value.length} machine(s)` : "(none)";
      }
      return "(none)";
    default:
      return String(value);
  }
}

// ── Thin TUI string parser delegating to unified schema validator ───

export function parseRawValue(key: string, rawValue: string, _def?: SettingsKeyDef): unknown {
  const parsed = parseSettingInput(key, rawValue);
  if (!parsed.ok) {
    log.debug("parseRawValue rejected invalid input", { key, error: parsed.error });
    return undefined;
  }
  return parsed.value;
}

// ── Secret submit guard (extracted for testability) ─────────────────

/** Check if a secret input should be treated as "no change" (cancel). */
export function isSecretNoChange(val: string | undefined, scopeHasValue: boolean): boolean {
  if (scopeHasValue) return false; // value exists in scope — user is editing, not creating
  return val === undefined || val?.trim() === "" || val?.trim() === EMPTY_VALUE_SENTINEL;
}

/** Resolve the prefill value for a secret key from the current scope's file only. */
export function resolveSecretPrefill(
  key: string,
  editScope: "project" | "global",
  cwd: string,
  preloadedScopeData?: Record<string, unknown> | null,
): { scopeValue: string | null; prefill: string; hint: string } {
  const scopeData = preloadedScopeData !== undefined
    ? preloadedScopeData
    : readSettingsFile(getFilePathForScope(editScope, cwd));
  const scopeValue = scopeData && typeof scopeData[key] === "string" ? (scopeData[key] as string) : null;
  // Never prefill with the raw secret — always start empty to avoid exposing it on screen.
  const prefill = "";
  const hint = scopeValue !== null
    ? "Value set in this scope — enter new value or empty to clear"
    : "Enter new value (not set in this scope)";
  return { scopeValue, prefill, hint };
}

// ── Provider-filtered model items ───────────────────────────────────

/** Default built-in Google Decisions REST classifier model ID & provider. */
export const DEFAULT_GOOGLE_DECISION_MODEL_ID = "gemini-decision-2";
export const GOOGLE_DECISION_PROVIDER = "google";

/** Provider setting keys mapped to their paired model setting key (auto-cleared when provider changes). */
export const PAIRED_MODEL_KEYS: Readonly<Record<string, string>> = {
  default_provider: "default_model",
  agent_provider: "agent_model",
  internal_operations_provider: "internal_operations_model",
  decision_model_provider: "decision_model_id",
};

/** Setting keys backed by a provider picker. */
export const PROVIDER_PICKER_KEYS: ReadonlySet<string> = new Set(Object.keys(PAIRED_MODEL_KEYS));

/** Setting keys backed by a model picker. */
export const MODEL_PICKER_KEYS: ReadonlySet<string> = new Set([
  ...Object.values(PAIRED_MODEL_KEYS),
  "advisor_model",
]);

export type ModelSelectItem = {
  value: string;
  label: string;
  description?: string;
};

export type ModelPickerPairedSettings = {
  default_provider?: string;
  agent_provider?: string;
  internal_operations_provider?: string;
  decision_model_provider?: string;
};

/** Filter model SelectItems by provider. Returns all models if provider is empty/undefined. */
export function filterModelsByProvider(
  allModels: ModelSelectItem[],
  provider?: string,
): ModelSelectItem[] {
  if (!provider) return allModels;
  return allModels.filter((m) => m.description === provider);
}

/** Registry provider used to filter the model picker for a settings key. */
export function resolveModelPickerProvider(
  key: string,
  paired: ModelPickerPairedSettings = {},
): string | undefined {
  if (key === "default_model") return paired.default_provider?.trim() || undefined;
  if (key === "agent_model") {
    const p = paired.agent_provider?.trim();
    log.debug("resolveModelPickerProvider", { key, provider: p || undefined });
    return p || undefined;
  }
  if (key === "internal_operations_model") {
    const p = paired.internal_operations_provider?.trim();
    log.debug("resolveModelPickerProvider", { key, provider: p || undefined });
    return p || undefined;
  }
  if (key === "decision_model_id") {
    const p = paired.decision_model_provider?.trim();
    log.debug("resolveModelPickerProvider", { key, provider: p || undefined });
    return p || undefined;
  }
  log.debug("resolveModelPickerProvider", { key, provider: undefined });
  return undefined;
}

/**
 * Models shown in the settings TUI picker for a key.
 * advisor_model: formats items as explicit `provider/model-id` pairs across all providers,
 *   with a leading empty option to inherit the session model.
 * decision_model_id: filters strictly by provider (no fallback to unrelated providers).
 * agent_model / internal_operations_model: fall back to all models when filter is empty.
 */
export function resolveModelPickerItems(
  key: string,
  allModels: ModelSelectItem[],
  provider?: string,
  currentValue?: string,
): ModelSelectItem[] {
  if (key === "advisor_model") {
    const normalizedCurrent =
      currentValue === undefined || currentValue === EMPTY_VALUE_SENTINEL ? "" : currentValue.trim();
    const qualified: ModelSelectItem[] = [];
    const seen = new Set<string>();
    for (const m of allModels) {
      const prov = m.description?.trim();
      const id = m.value?.trim();
      if (!prov || !id) continue;
      const ref = `${prov}/${id}`;
      if (seen.has(ref)) continue;
      seen.add(ref);
      qualified.push({ value: ref, label: ref, description: prov });
    }
    if (normalizedCurrent !== "" && !seen.has(normalizedCurrent)) {
      qualified.push({
        value: normalizedCurrent,
        label: normalizedCurrent,
        description: "configured",
      });
    }
    qualified.sort((a, b) => a.value.localeCompare(b.value));
    if (qualified.length > 0) {
      qualified.unshift({
        value: "",
        label: "(inherit session model)",
        description: "Use the active session model",
      });
    }
    log.debug("resolveModelPickerItems advisor_model", { count: qualified.length });
    return qualified;
  }
  if (key === "decision_model_id") {
    const trimmedProvider = provider?.trim() || undefined;
    const result = filterModelsByProvider(allModels, trimmedProvider);
    log.debug("resolveModelPickerItems", { key, provider: trimmedProvider, count: result.length });
    return result;
  }
  const filtered = filterModelsByProvider(allModels, provider);
  const result = filtered.length > 0 ? filtered : allModels;
  log.debug("resolveModelPickerItems", { key, provider, count: result.length });
  return result;
}

export type ModelKeySubmenu =
  | { mode: "picker"; models: ModelSelectItem[]; provider?: string }
  | { mode: "input"; provider?: string };

export function resolveModelKeySubmenu(
  key: string,
  allModels: ModelSelectItem[],
  paired: ModelPickerPairedSettings = {},
  currentValue?: string,
): ModelKeySubmenu {
  const provider = resolveModelPickerProvider(key, paired);
  const models = resolveModelPickerItems(key, allModels, provider, currentValue);
  if ((key === "advisor_model" || key === "decision_model_id") && models.length === 0) {
    log.debug("resolveModelKeySubmenu", { key, mode: "input", provider });
    return { mode: "input", provider };
  }
  log.debug("resolveModelKeySubmenu", { key, mode: "picker", count: models.length, provider });
  return { mode: "picker", models, provider };
}

// ── Source glyph (colored) ──────────────────────────────────────────

// ── Registration helper (testable without pi-coding-agent) ──────────

export function registerSettingsTuiCommand(
  pi: { registerCommand: (name: string, opts: { description: string; handler: (...args: any[]) => any }) => void },
  handler: (args: string, ctx: any) => Promise<void>,
): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  pi.registerCommand("pi-config-settings", {
    description: "Interactive settings editor for pi-config",
    handler,
  });
}
