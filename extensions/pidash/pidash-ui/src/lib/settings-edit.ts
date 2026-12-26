import { createLogger } from "./create-logger";
import { THINKING_LEVELS } from "./model-capabilities";
import type { SettingsKey, SettingsModelOption } from "@/types";

const log = createLogger("settings-edit");

export const CUSTOM_PICKER_OPTION_VALUE = "__pi_custom__";
export const DEFAULT_GOOGLE_DECISION_MODEL_ID = "gemini-decision-2";

export const PAIRED_MODEL_KEYS: Readonly<Record<string, string>> = {
  default_provider: "default_model",
  agent_provider: "agent_model",
  internal_operations_provider: "internal_operations_model",
  decision_model_provider: "decision_model_id",
};

export const PROVIDER_PICKER_KEYS: ReadonlySet<string> = new Set(Object.keys(PAIRED_MODEL_KEYS));

export const MODEL_PICKER_KEYS: ReadonlySet<string> = new Set([
  ...Object.values(PAIRED_MODEL_KEYS),
  "advisor_model",
]);

export const PAIRED_PROVIDER_KEYS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PAIRED_MODEL_KEYS).map(([providerKey, modelKey]) => [modelKey, providerKey]),
);

export interface SettingsPickerOption {
  value: string;
  label: string;
  /** Underlying bare model ID when `value` encodes an unfiltered `(provider, id)` pair. */
  modelValue?: string;
  /** Provider implied by selecting an unfiltered `(provider, id)` fallback model option. */
  impliedProvider?: string;
  /** True for the custom-entry sentinel option that switches the field to text input. */
  isCustom?: boolean;
}

function normalizeModelOptions(raw: readonly SettingsModelOption[] | undefined): Array<{ id: string; provider: string }> {
  if (!raw) return [];
  return raw
    .map((m) => ({
      id: typeof m?.id === "string" ? m.id.trim() : "",
      provider: typeof m?.provider === "string" ? m.provider.trim() : "",
    }))
    .filter((m) => m.id && m.provider);
}

function resolveActiveProvider(
  pairedProviderKey: string | undefined,
  ctx: {
    scope: "project" | "global";
    keys: readonly SettingsKey[];
    draft: Record<string, unknown>;
  },
): string {
  if (!pairedProviderKey) return "";
  if (pairedProviderKey in ctx.draft) {
    return displaySettingValue(ctx.draft[pairedProviderKey]).trim();
  }
  const providerDef = ctx.keys.find((k) => k.key === pairedProviderKey);
  if (!providerDef) return "";
  const raw =
    providerDef.stored !== undefined
      ? displaySettingValue(providerDef.stored)
      : ctx.scope === "project" && providerDef.effective !== undefined
        ? displaySettingValue(providerDef.effective)
        : displaySettingValue(providerDef.default);
  return raw.trim();
}

function buildUnfilteredModelOptions(
  models: readonly { id: string; provider: string }[],
  trimmedCurrent: string,
): SettingsPickerOption[] {
  const byPair = new Map<string, SettingsPickerOption>();
  for (const m of models) {
    const pairKey = `${m.provider}\u0000${m.id}`;
    if (byPair.has(pairKey)) continue;
    byPair.set(pairKey, {
      value: pairKey,
      label: `${m.id} (${m.provider})`,
      modelValue: m.id,
      impliedProvider: m.provider,
    });
  }
  const entries = [...byPair.values()].sort(
    (a, b) =>
      (a.modelValue ?? a.value).localeCompare(b.modelValue ?? b.value) ||
      (a.impliedProvider ?? "").localeCompare(b.impliedProvider ?? ""),
  );
  if (trimmedCurrent && !byPair.has(trimmedCurrent)) {
    entries.push({ value: trimmedCurrent, label: `${trimmedCurrent} (configured)` });
  }
  return entries;
}

/** Resolve picker options for provider/model settings keys; returns null to fall back to text input. */
export function resolveSettingsPickerOptions(
  key: string,
  currentValue: string,
  ctx: {
    scope: "project" | "global";
    keys: readonly SettingsKey[];
    draft: Record<string, unknown>;
    availableProviders?: readonly string[];
    availableModels?: readonly SettingsModelOption[];
    availableDecisionProviders?: readonly string[];
    availableDecisionModels?: readonly SettingsModelOption[];
  },
): SettingsPickerOption[] | null {
  const trimmedCurrent = currentValue.trim();

  if (key === "decision_model_provider") {
    if (ctx.availableDecisionProviders === undefined && ctx.availableDecisionModels === undefined) {
      return null;
    }
    // Google Decisions REST works independently of the model registry.
    const providerSet = new Set<string>(["google"]);
    for (const p of ctx.availableDecisionProviders ?? []) {
      const trimmed = typeof p === "string" ? p.trim() : "";
      if (trimmed) providerSet.add(trimmed);
    }
    for (const m of ctx.availableDecisionModels ?? []) {
      const trimmed = typeof m?.provider === "string" ? m.provider.trim() : "";
      if (trimmed) providerSet.add(trimmed);
    }
    const providers = [...providerSet].sort((a, b) => a.localeCompare(b));
    const options: SettingsPickerOption[] = [
      { value: "", label: "(default)" },
      ...providers.map((p) => ({ value: p, label: p })),
    ];
    if (trimmedCurrent && !providerSet.has(trimmedCurrent)) {
      options.push({ value: trimmedCurrent, label: `${trimmedCurrent} (configured)` });
    }
    options.push({ value: CUSTOM_PICKER_OPTION_VALUE, label: "Custom provider…", isCustom: true });
    return options;
  }

  if (PROVIDER_PICKER_KEYS.has(key)) {
    const rawProviders =
      ctx.availableProviders && ctx.availableProviders.length > 0
        ? ctx.availableProviders
        : (ctx.availableModels ?? []).map((m) => m.provider);
    const providerSet = new Set<string>();
    for (const p of rawProviders) {
      const trimmed = typeof p === "string" ? p.trim() : "";
      if (trimmed) providerSet.add(trimmed);
    }
    const providers = [...providerSet].sort((a, b) => a.localeCompare(b));
    if (providers.length === 0) return null;
    const options: SettingsPickerOption[] = [
      { value: "", label: "(default)" },
      ...providers.map((p) => ({ value: p, label: p })),
    ];
    if (trimmedCurrent && !providerSet.has(trimmedCurrent)) {
      options.push({ value: trimmedCurrent, label: `${trimmedCurrent} (configured)` });
    }
    return options;
  }

  if (key === "decision_model_id") {
    if (ctx.availableDecisionModels === undefined) return null;
    const models = normalizeModelOptions(ctx.availableDecisionModels);
    const activeProvider = resolveActiveProvider(PAIRED_PROVIDER_KEYS[key], ctx);

    if (activeProvider) {
      const filtered = models.filter((m) => m.provider === activeProvider);
      if (activeProvider.toLowerCase() === "google") {
        const ids = new Set<string>([DEFAULT_GOOGLE_DECISION_MODEL_ID]);
        for (const m of filtered) ids.add(m.id);
        const entries: SettingsPickerOption[] = [...ids]
          .sort((a, b) => a.localeCompare(b))
          .map((id) => ({ value: id, label: id }));
        if (trimmedCurrent && !ids.has(trimmedCurrent)) {
          entries.push({ value: trimmedCurrent, label: `${trimmedCurrent} (configured)` });
        }
        return [
          { value: "", label: "(default)" },
          ...entries,
          { value: CUSTOM_PICKER_OPTION_VALUE, label: "Custom model ID…", isCustom: true },
        ];
      }
      if (filtered.length === 0) return null;
      const ids = new Set<string>();
      for (const m of filtered) ids.add(m.id);
      const entries: SettingsPickerOption[] = [...ids]
        .sort((a, b) => a.localeCompare(b))
        .map((id) => ({ value: id, label: id }));
      if (trimmedCurrent && !ids.has(trimmedCurrent)) {
        entries.push({ value: trimmedCurrent, label: `${trimmedCurrent} (configured)` });
      }
      return [{ value: "", label: "(default)" }, ...entries];
    }

    const withBuiltin = [...models];
    if (!withBuiltin.some((m) => m.provider === "google" && m.id === DEFAULT_GOOGLE_DECISION_MODEL_ID)) {
      withBuiltin.push({ id: DEFAULT_GOOGLE_DECISION_MODEL_ID, provider: "google" });
    }
    const entries = buildUnfilteredModelOptions(withBuiltin, trimmedCurrent);
    return [
      { value: "", label: "(default)" },
      ...entries,
      { value: CUSTOM_PICKER_OPTION_VALUE, label: "Custom model ID…", isCustom: true },
    ];
  }

  if (MODEL_PICKER_KEYS.has(key)) {
    const models = normalizeModelOptions(ctx.availableModels);
    if (models.length === 0) return null;

    if (key === "advisor_model") {
      const refs = new Set<string>();
      for (const m of models) refs.add(`${m.provider}/${m.id}`);
      const entries: SettingsPickerOption[] = [...refs].map((ref) => ({ value: ref, label: ref }));
      if (trimmedCurrent && !refs.has(trimmedCurrent)) {
        entries.push({ value: trimmedCurrent, label: `${trimmedCurrent} (configured)` });
      }
      entries.sort((a, b) => a.value.localeCompare(b.value));
      return [{ value: "", label: "(inherit session model)" }, ...entries];
    }

    const activeProvider = resolveActiveProvider(PAIRED_PROVIDER_KEYS[key], ctx);
    const filtered = activeProvider ? models.filter((m) => m.provider === activeProvider) : [];
    const usedProviderFilter = Boolean(activeProvider && filtered.length > 0);

    if (usedProviderFilter) {
      const ids = new Set<string>();
      for (const m of filtered) ids.add(m.id);
      const entries: SettingsPickerOption[] = [...ids]
        .sort((a, b) => a.localeCompare(b))
        .map((id) => ({ value: id, label: id }));
      if (trimmedCurrent && !ids.has(trimmedCurrent)) {
        entries.push({ value: trimmedCurrent, label: `${trimmedCurrent} (configured)` });
      }
      return [{ value: "", label: "(default)" }, ...entries];
    }

    const entries = buildUnfilteredModelOptions(models, trimmedCurrent);
    return [{ value: "", label: "(default)" }, ...entries];
  }

  return null;
}

/** Parse a raw text draft into a typed setting value (#968 G settings page). */
export function parseTypedSetting(raw: string, def: SettingsKey): { value: unknown; error?: string } {
  const t = def.type;
  if (t === "bool" || t === "bool_enable" || t === "bool_or_string") {
    if (raw === "true") return { value: true };
    if (raw === "false") return { value: false };
    if (t === "bool_or_string") return { value: raw };
    return { value: null, error: "must be true/false" };
  }
  if (t === "int" || t === "number") {
    // Strict numeric syntax — parseInt("12abc") would silently save 12 for
    // input the user never intended as a number, and "1.5" is not an int
    // (Qodo R1).
    const pattern = t === "int" ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/;
    if (!pattern.test(raw.trim())) return { value: null, error: "not a number" };
    const n = t === "int" ? Number.parseInt(raw, 10) : Number(raw);
    if (!Number.isFinite(n)) return { value: null, error: "not a number" };
    const allowedZero = def.allow_zero === true && n === 0;
    if (!allowedZero) {
      if (def.min !== undefined && n < def.min) {
        return { value: null, error: def.allow_zero ? `0 or ${def.min}-${def.max ?? "∞"}` : `min ${def.min}` };
      }
      if (def.max !== undefined && n > def.max) {
        return {
          value: null,
          error: def.allow_zero && def.min !== undefined ? `0 or ${def.min}-${def.max}` : `max ${def.max}`,
        };
      }
    }
    return { value: n };
  }
  if (t === "port") {
    if (!/^\d+$/.test(raw.trim())) {
      log.debug("port draft rejected — not a number", { raw: raw.slice(0, 20) });
      return { value: null, error: "not a number" };
    }
    const p = Number(raw);
    if (p < 1 || p > 65535) {
      log.debug("port draft rejected — out of range", { port: p });
      return { value: null, error: "must be 1-65535" };
    }
    return { value: p };
  }
  if (t === "string_list") {
    const trimmed = raw.trim();
    let list: string[];
    if (trimmed.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return { value: null, error: 'invalid JSON string array (e.g. ["entry1", "entry2"])' };
      }
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
        return { value: null, error: 'must be a JSON array of strings (e.g. ["entry1", "entry2"])' };
      }
      list = parsed.map((s) => s.trim()).filter(Boolean);
    } else {
      list = raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
    if (def.key.endsWith("_models")) {
      for (const entry of list) {
        const slashIdx = entry.indexOf("/");
        if (
          /\s/.test(entry)
          || slashIdx <= 0
          || slashIdx === entry.length - 1
          || entry.slice(slashIdx + 1).startsWith("/")
          || entry.slice(slashIdx + 1).endsWith("/")
        ) {
          return { value: null, error: 'entries must be "provider/model-id" (e.g. "anthropic/claude-sonnet-4-5")' };
        }
      }
    }
    return { value: list };
  }
  if (t === "agent_overrides" || t === "tool_permissions") {
    // Structured object settings must parse as a JSON object — sending raw
    // text would report a successful save while persisting an ignored string
    // (Qodo R1).
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return {
          value: null,
          error:
            t === "tool_permissions"
              ? 'must be a JSON object: {"fetch_content": {"*": "ask", "github.com": "allow"}}'
              : 'must be a JSON object: {"agent": {"provider": "...", "model": "...", "thinking": "low"}}',
        };
      }
      if (t === "tool_permissions") {
        const normalizeAction = (v: unknown): "allow" | "ask" | "deny" | null => {
          if (typeof v !== "string") return null;
          const lower = v.trim().toLowerCase();
          return lower === "allow" || lower === "ask" || lower === "deny" ? lower : null;
        };
        const rules: Record<string, "allow" | "ask" | "deny" | Record<string, "allow" | "ask" | "deny">> = {};
        for (const [rawSelector, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
          const selector = rawSelector.trim();
          if (!selector) {
            return { value: null, error: `${def.key} contains an empty rule selector` };
          }
          const action = normalizeAction(rawVal);
          if (action !== null) {
            rules[selector] = action;
            continue;
          }
          if (typeof rawVal === "object" && rawVal !== null && !Array.isArray(rawVal)) {
            const nested: Record<string, "allow" | "ask" | "deny"> = {};
            for (const [rawPattern, rawAction] of Object.entries(rawVal as Record<string, unknown>)) {
              const pattern = rawPattern.trim();
              const nestedAction = normalizeAction(rawAction);
              if (!pattern || nestedAction === null) {
                return {
                  value: null,
                  error: `${def.key}.${selector}.${rawPattern} must map a non-empty pattern to "allow", "ask", or "deny"`,
                };
              }
              nested[pattern] = nestedAction;
            }
            rules[selector] = nested;
            continue;
          }
          return {
            value: null,
            error: `${def.key}.${selector} must be "allow", "ask", "deny", or an object mapping patterns to actions`,
          };
        }
        return { value: rules };
      }
      if (t === "agent_overrides") {
        for (const [name, entry] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            return { value: null, error: `${def.key}.${name} must be an object with {provider?, model?, thinking?}` };
          }
          const e = entry as { provider?: unknown; model?: unknown; thinking?: unknown };
          if (e.provider !== undefined && e.provider !== null && typeof e.provider !== "string") {
            return { value: null, error: `${def.key}.${name}.provider must be a string or null` };
          }
          if (e.model !== undefined && e.model !== null && typeof e.model !== "string") {
            return { value: null, error: `${def.key}.${name}.model must be a string or null` };
          }
          if (e.thinking !== undefined && e.thinking !== null) {
            if (
              typeof e.thinking !== "string" ||
              !(THINKING_LEVELS as readonly string[]).includes(e.thinking.trim())
            ) {
              return {
                value: null,
                error: `${def.key}.${name}.thinking must be one of: ${THINKING_LEVELS.join(", ")}, or null`,
              };
            }
          }
        }
      }
      return { value: parsed };
    } catch {
      return { value: null, error: "invalid JSON object" };
    }
  }
  if (def.enum?.length && !def.enum.includes(raw)) return { value: null, error: `must be one of: ${def.enum.join(", ")}` };
  return { value: raw };
}

/** Summarize `remote_machines` records for display/copy without rendering raw objects or token hashes. */
export function formatRemoteMachinesSummary(raw: unknown): { count: number; aliases: string[]; text: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { count: 0, aliases: [], text: "No remote machines configured" };
  }
  const aliases = raw
    .map((item) =>
      item && typeof item === "object" && typeof (item as { alias?: unknown }).alias === "string"
        ? (item as { alias: string }).alias.trim()
        : "",
    )
    .filter(Boolean);
  const count = raw.length;
  const text = aliases.length > 0 ? `${count} configured: ${aliases.join(", ")}` : `${count} configured`;
  return { count, aliases, text };
}

/** Format a stored setting value for the editor input. */
export function displaySettingValue(v: unknown): string {
  if (v === undefined) return "";
  if (v === null) return "null";
  if (Array.isArray(v)) {
    // Preserve commas and bracket-prefixed entries losslessly across edit round-trips.
    if (v.some((item) => typeof item === "string" && (item.includes(",") || item.trim().startsWith("[")))) {
      return JSON.stringify(v);
    }
    if (v.some((item) => typeof item === "object" && item !== null)) {
      return JSON.stringify(v);
    }
    return v.join(", ");
  }
  if (typeof v === "object") return JSON.stringify(v, null, 2);
  return String(v);
}

export interface SettingsCategoryGroup {
  name: string;
  keys: SettingsKey[];
}

/** Group settings keys into sidebar categories while preserving schema order. */
export function buildSettingsCategories(keys: readonly SettingsKey[]): SettingsCategoryGroup[] {
  const byGroup = new Map<string, SettingsKey[]>();
  for (const k of keys) {
    const group = k.group || "Other";
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group)!.push(k);
  }
  return [...byGroup.entries()].map(([name, groupKeys]) => ({ name, keys: groupKeys }));
}

/** Cross-category search over key name, category/group label, and description. */
export function filterSettingsKeys(keys: readonly SettingsKey[], query: string): SettingsKey[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...keys];

  const exact: SettingsKey[] = [];
  const prefix: SettingsKey[] = [];
  const rest: SettingsKey[] = [];

  for (const k of keys) {
    const keyLower = k.key.toLowerCase();
    const groupLower = (k.group || "Other").toLowerCase();
    const descLower = (k.description || "").toLowerCase();
    if (keyLower === q || groupLower === q) {
      exact.push(k);
    } else if (keyLower.startsWith(q) || keyLower.includes(`_${q}`) || groupLower.startsWith(q)) {
      prefix.push(k);
    } else if (keyLower.includes(q) || groupLower.includes(q) || descLower.includes(q)) {
      rest.push(k);
    }
  }
  return [...exact, ...prefix, ...rest];
}

/** Resolve the copyable text representation for a setting row (draft > stored > effective > default). */
export function getCopyableSettingValue(def: SettingsKey, hasDraft: boolean, draftValue?: unknown): string {
  const raw = hasDraft
    ? draftValue
    : def.stored !== undefined
      ? def.stored
      : def.effective !== undefined
        ? def.effective
        : def.default;
  if (def.type === "remote_machines") return formatRemoteMachinesSummary(raw).text;
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw === "boolean" || typeof raw === "number") return String(raw);
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}
