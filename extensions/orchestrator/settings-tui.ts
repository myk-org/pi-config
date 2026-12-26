/**
 * Settings TUI — interactive editor for pi-config settings.
 *
 * /pi-config-settings opens a fullscreen overlay with a scrollable left
 * category sidebar, cross-category search, strict Global/Project scope
 * isolation, and fuzzy pickers. The rows are drawn by `settings-tui-view.ts`.
 */

import { createLogger } from "../shared/logger.js";
import { bodyRowsFor, type FrameOptions, maxBodyRows, renderFrame } from "../shared/tui-frame.js";
import {
  DEFAULT_BRIDGE_SESSION_KEY,
  publishedWsHubClient,
  resolveBridgeSessionKey,
} from "../shared/session-bridge.js";
import type { WsHubClient } from "../shared/ws-hub-client.js";
import {
  dismissTooltip,
  showTooltip,
  togglePinnedTooltip,
  triggerRectFromMouseEvent,
  type TooltipContent,
} from "../shared/tui-tooltip.js";
import type { ExtensionAPI, ExtensionCommandContext, KeybindingsManager, ModelRegistry, Theme } from "@earendil-works/pi-coding-agent";
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  type SelectItem,
  SettingsList,
  matchesKey,
  Key,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
  EMPTY_VALUE_SENTINEL,
  SETTINGS_KEYS,
  type AgentOverrides,
  type SettingsKeyDef,
  type SettingSource,
  type SettingsScope,
  type SettingsSourceSnapshot,
  clearSettingsCache,
  cloneDefaultValue,
  isDefaultSettingValue,
  getSettingEnvValue,
  isRemoteMachinesEnabled,
  loadSettingsSourceSnapshot,
  resolveSettingForScope,
  getFilePathForScope,
  readSettingsFile,
  beginSettingsEditSession,
  endSettingsEditSession,
  parseSettingInput,
  isModelListKey,
} from "./project-settings.js";
import {
  authorizeInteractiveTuiSettingsMutation,
  buildSettingsRpcSessionBinding,
  mintSettingsRpcAuth,
  mutateSetting,
  mutateSettingsTransaction,
  type SettingsMutationProof,
} from "./settings-authority.js";
import { discoverAgents } from "./agents.js";
import {
  CATEGORIES,
  type CategoryDef,
  DEFAULT_GOOGLE_DECISION_MODEL_ID,
  GOOGLE_DECISION_PROVIDER,
  computeSidebarWindow,
  filterSettingsAcrossCategories,
  formatHostResourcesHint,
  formatValue,
  getCategoryLabelForKey,
  isSecretNoChange,
  isSecretSettingKey,
  LOCAL_VIEWABLE_TOKEN_KEYS,
  MODEL_PICKER_KEYS,
  PAIRED_MODEL_KEYS,
  PROVIDER_PICKER_KEYS,
  isUnionedSecurityListKey,
  registerSettingsTuiCommand,
  resolveModelKeySubmenu,
  resolveSecretPrefill,
  resolveUnionedSecurityList,
  shouldShowHostResourcesHint,
  type ModelSelectItem,
} from "./settings-tui-helpers.js";
import {
  OVERLAY_OPTS,
  padAnsi,
  type OverlayStackComponent,
} from "./overlay-dashboard.js";
import {
  InputSubmenu,
  NumberInputSubmenu,
  PickerSubmenu,
  AgentOverridesSubmenu,
  StringListSubmenu,
  ModelListSubmenu,
  SelectSubmenu,
} from "./settings-tui-submenus.js";
import { readableName } from "./settings-tui-helpers.js";
import { listWindow, renderSettingDetails, renderSettingRows, scopeTheme, type SettingRow } from "./settings-tui-view.js";

// Re-export helpers for external consumers
const log = createLogger("settings_tui");
log.debug("settings-tui module loaded");

/** Event emitted by `/pi-config-settings` to launch the interactive Remote Machines overlay owned by `coms`. */
export const OPEN_REMOTE_MACHINES_EVENT = "coms:open-machines-overlay";

export interface EmbeddedRemoteMachinesContext {
  tui: TUI;
  theme: Theme;
  keybindings: KeybindingsManager | undefined;
  onClose: () => void;
  onMutated?: () => void;
}

export interface EmbeddedOverlayComponent extends OverlayStackComponent {
  refresh?(): void;
}

export type RemoteMachinesViewFactoryResult =
  | { component: EmbeddedOverlayComponent }
  | { error: string; level?: "warning" | "error" };

export interface OpenRemoteMachinesEventPayload {
  ctx: ExtensionCommandContext;
  handled?: boolean;
  done?: Promise<void>;
  embed?: EmbeddedRemoteMachinesContext;
  component?: EmbeddedOverlayComponent;
  error?: string;
  errorLevel?: "warning" | "error";
}

export interface SettingsOverlayResumeState {
  editScope: SettingsScope;
  categoryIndex: number;
  searchQuery: string;
  selectedId?: string;
}

export {
  CATEGORIES,
  type CategoryDef,
  DEFAULT_GOOGLE_DECISION_MODEL_ID,
  GOOGLE_DECISION_PROVIDER,
  computeSidebarWindow,
  filterSettingsAcrossCategories,
  formatValue,
  getCategoryLabelForKey,
  isSecretSettingKey,
  maskSettingValue,
  PAIRED_MODEL_KEYS,
  parseRawValue,
  registerSettingsTuiCommand,
  isSecretNoChange,
  resolveSecretPrefill,
  filterModelsByProvider,
  resolveModelPickerProvider,
  resolveModelPickerItems,
  resolveModelKeySubmenu,
} from "./settings-tui-helpers.js";
export type { SettingSource };

// ── Provider/Model data helpers ─────────────────────────────────────

interface ProviderModelInfo {
  providers: SelectItem[];
  models: ModelSelectItem[];
  decisionProviders: SelectItem[];
  decisionModels: ModelSelectItem[];
}

function getProviderModelInfo(modelRegistry: ModelRegistry | undefined): ProviderModelInfo {
  if (!modelRegistry) {
    return { providers: [], models: [], decisionProviders: [], decisionModels: [] };
  }

  const models = modelRegistry.getAvailable?.() || modelRegistry.getAll?.() || [];
  log.debug("getProviderModelInfo", { modelCount: models.length });

  const providerSet = new Set<string>();
  for (const m of models) {
    if (m.provider) {
      providerSet.add(m.provider);
    }
  }

  const providers: SelectItem[] = [...providerSet].sort().map((p) => ({
    value: p,
    label: p,
  }));

  const modelItems: ModelSelectItem[] = models.map((m) => ({
    value: m.id,
    label: m.id,
    description: m.provider,
  }));

  // Decision classifier models are strictly separated from chat models.
  const decisionModels: ModelSelectItem[] = [];
  const seenDecisionModels = new Set<string>();
  const addDecisionModel = (id: string, provider: string): void => {
    const trimmedId = id.trim();
    const trimmedProvider = provider.trim();
    if (!trimmedId || !trimmedProvider) return;
    const ref = `${trimmedProvider}/${trimmedId}`;
    if (seenDecisionModels.has(ref)) return;
    seenDecisionModels.add(ref);
    decisionModels.push({
      value: trimmedId,
      label: trimmedId,
      description: trimmedProvider,
    });
  };

  addDecisionModel(DEFAULT_GOOGLE_DECISION_MODEL_ID, GOOGLE_DECISION_PROVIDER);

  try {
    const classifierModels = (modelRegistry as any).getModelsOfType?.("classifier");
    if (Array.isArray(classifierModels)) {
      for (const m of classifierModels) {
        const id = typeof m?.id === "string" ? m.id : "";
        const providerRaw = typeof m?.provider === "string" ? m.provider : m?.provider?.name;
        const provider = typeof providerRaw === "string" ? providerRaw : "";
        addDecisionModel(id, provider);
      }
    }
  } catch (e: any) {
    log.warn("getProviderModelInfo classifier lookup failed", { error: e?.message });
  }

  const decisionProviderSet = new Set<string>();
  for (const m of decisionModels) {
    if (m.description) decisionProviderSet.add(m.description);
  }
  const decisionProviders: SelectItem[] = [...decisionProviderSet]
    .sort((a, b) => a.localeCompare(b))
    .map((p) => ({ value: p, label: p }));

  return { providers, models: modelItems, decisionProviders, decisionModels };
}

// ── Available agent names (for agent_overrides) ─────────────────────

function getAvailableAgentNames(cwd: string): string[] {
  const { agents } = discoverAgents(cwd, "both");
  return agents.map((a) => a.name).sort();
}

// ── In-place refresh (strictly scope-aware) ─────────────────────────

function resolveTuiScopeSetting(
  cwd: string,
  key: string,
  editScope: SettingsScope,
  snapshot?: SettingsSourceSnapshot,
): { value: unknown; source: SettingSource } | null {
  if (editScope === "project" && isUnionedSecurityListKey(key)) {
    const layers = snapshot
      ? {
          global: (snapshot.global ?? {}) as Record<string, unknown>,
          project: (snapshot.project ?? {}) as Record<string, unknown>,
        }
      : undefined;
    const unioned = resolveUnionedSecurityList(cwd, key, layers);
    return { value: unioned.value, source: unioned.source };
  }
  return resolveSettingForScope(cwd, key, editScope, snapshot);
}

/**
 * Build a hover preview tooltip for a `/pi-config-settings` row showing full description,
 * environment variable name, and full `env` / `project` / `global` / `default` scope breakdown.
 * Secret setting values are automatically masked via `formatValue`.
 */
export function buildSettingRowTooltip(
  key: string,
  cwd: string,
  theme?: Theme,
  opts?: { snapshot?: SettingsSourceSnapshot; editScope?: SettingsScope },
): TooltipContent | null {
  const def = SETTINGS_KEYS[key];
  if (!def) return null;
  const fg = (color: Parameters<Theme["fg"]>[0], text: string): string => {
    if (!theme) return text;
    try { return theme.fg(color, text); } catch { return text; }
  };

  const snapshot = opts?.snapshot ?? loadSettingsSourceSnapshot(cwd);
  const editScope = opts?.editScope ?? "project";
  const unioned = editScope === "project" && isUnionedSecurityListKey(key)
    ? resolveUnionedSecurityList(cwd, key, {
        global: (snapshot.global ?? {}) as Record<string, unknown>,
        project: (snapshot.project ?? {}) as Record<string, unknown>,
      })
    : null;
  const resolved = unioned
    ? { value: unioned.value, source: unioned.source }
    : resolveSettingForScope(cwd, key, editScope, snapshot);
  const envVal = getSettingEnvValue(key);
  const projectRaw = def.global_only
    ? undefined
    : (snapshot.project as Record<string, unknown> | null)?.[key];
  const globalRaw = (snapshot.global as Record<string, unknown> | null)?.[key];
  const defaultVal = cloneDefaultValue(def);

  const effectiveSource: SettingSource = resolved?.source ?? "D";

  const fmtLayer = (val: unknown, unsetLabel = "(unset)"): string =>
    val === undefined ? fg("dim", unsetLabel) : formatValue(key, val, def);

  const markActive = (src: SettingSource): string => {
    if (effectiveSource === "P+G" && (src === "P" || src === "G")) {
      return fg("accent", " ← active (unioned)");
    }
    return src === effectiveSource ? fg("accent", " ← active") : "";
  };

  const lines: string[] = [];
  if (def.description) {
    lines.push(def.description);
  }

  const metaParts: string[] = [
    key,
    `type: ${def.type}`,
    `category: ${getCategoryLabelForKey(key)}`,
    ...(def.global_only ? [fg("warning", "global-only")] : []),
  ];
  lines.push(fg("muted", metaParts.join(" · ")));
  lines.push(`${fg("muted", "Env var:")}  ${def.env ? fg("warning", def.env) : fg("dim", "(none)")}`);
  lines.push("");

  const projectText = def.global_only
    ? fg("dim", "(n/a — global-only)")
    : fmtLayer(projectRaw);
  const projectNote =
    unioned && !unioned.projectTrusted && projectRaw !== undefined
      ? fg("warning", " (ignored — tracked)")
      : markActive("P");
  const envLabel = def.env ? `env (${def.env})` : "env";
  lines.push(`${fg("muted", "project:")} ${projectText}${projectNote}`);
  lines.push(`${fg("muted", `${envLabel}:`)} ${fmtLayer(envVal)}${markActive("E")}`);
  lines.push(`${fg("muted", "global:")}  ${fmtLayer(globalRaw)}${markActive("G")}`);
  lines.push(`${fg("muted", "default:")} ${fmtLayer(defaultVal)}${markActive("D")}`);
  if (unioned && effectiveSource === "P+G") {
    lines.push(`${fg("muted", "project + global:")} ${formatValue(key, unioned.value, def)}`);
  }

  return {
    title: def.global_only ? `${readableName(key)} (global only)` : readableName(key),
    lines,
    maxLines: 14,
  };
}

/** The parts of a row that change with the value and the scope. */
function rowState(cwd: string, key: string, def: SettingsKeyDef, editScope: SettingsScope, snapshot?: SettingsSourceSnapshot) {
  const resolved = resolveTuiScopeSetting(cwd, key, editScope, snapshot);
  if (!resolved) return null;
  return {
    currentValue: formatValue(key, resolved.value, def),
    source: resolved.source,
    globalOnly: Boolean(def.global_only && editScope === "project"),
  };
}

export function refreshItem(item: SettingRow, cwd: string, editScope: SettingsScope): void {
  const def = SETTINGS_KEYS[item.id];
  const state = def && rowState(cwd, item.id, def, editScope);
  // Mutate in-place — SettingsList stores items array by reference (verified in pi-tui source)
  if (state) Object.assign(item, state);
}

// ── Build setting items for a single category ───────────────────────

export interface BuildCategoryItemsOptions {
  snapshot?: SettingsSourceSnapshot;
  getProviderModelInfo?: () => Pick<ProviderModelInfo, "providers" | "models"> &
    Partial<Pick<ProviderModelInfo, "decisionProviders" | "decisionModels">>;
  getAvailableAgents?: () => string[];
  categories?: readonly CategoryDef[];
  onOpenRemoteMachines?: () => void;
}

export function buildCategoryItems(
  categoryIndex: number,
  cwd: string,
  editScope: SettingsScope,
  theme: Theme,
  modelRegistry?: ModelRegistry,
  options?: BuildCategoryItemsOptions,
): SettingRow[] {
  const categories = options?.categories ?? CATEGORIES;
  const category = categories[categoryIndex];
  if (!category) return [];

  const items: SettingRow[] = [];
  const snapshot = options?.snapshot ?? loadSettingsSourceSnapshot(cwd);
  let pmInfoCache: ProviderModelInfo | undefined;
  const resolvePmInfo = (): ProviderModelInfo => {
    if (pmInfoCache === undefined) {
      const raw = options?.getProviderModelInfo
        ? options.getProviderModelInfo()
        : getProviderModelInfo(modelRegistry);
      pmInfoCache = {
        providers: raw.providers,
        models: raw.models,
        decisionProviders: raw.decisionProviders ?? [],
        decisionModels: raw.decisionModels ?? [],
      };
    }
    return pmInfoCache;
  };
  let agentsCache: string[] | undefined;
  const resolveAvailableAgents = (): string[] => {
    if (agentsCache === undefined) {
      agentsCache = options?.getAvailableAgents
        ? options.getAvailableAgents()
        : getAvailableAgentNames(cwd);
    }
    return agentsCache;
  };

  for (const key of category.keys) {
    const def = SETTINGS_KEYS[key];
    if (!def) continue;

    // Strictly respect active editScope: Global never leaks Project overrides.
    const state = rowState(cwd, key, def, editScope, snapshot);
    if (!state) continue;

    const item: SettingRow = {
      id: key,
      label: readableName(key),
      ...state,
      description: [
        def.description,
        def.global_only ? "global-only" : "",
        def.env ? `env: ${def.env}` : "",
      ].filter(Boolean).join(" · "),
    };

    // Configure interaction based on type and key
    const isProviderKey = PROVIDER_PICKER_KEYS.has(key);
    const isModelKey = MODEL_PICKER_KEYS.has(key);
    const isDecisionProviderKey = key === "decision_model_provider";
    const isDecisionModelKey = key === "decision_model_id";

    const providerList = isProviderKey
      ? isDecisionProviderKey
        ? resolvePmInfo().decisionProviders
        : resolvePmInfo().providers
      : [];
    const modelList = isModelKey
      ? isDecisionModelKey
        ? resolvePmInfo().decisionModels
        : resolvePmInfo().models
      : [];

    if (isProviderKey && providerList.length > 0) {
      item.submenu = (current: string, done: (val?: string) => void): Component => {
        const normalizedCurrent = current === EMPTY_VALUE_SENTINEL ? "" : current.trim();
        const customInput = isDecisionProviderKey
          ? {
              label: "(custom provider…)",
              description: "Enter a custom provider name",
              hint: "Enter provider name (e.g. google, openrouter, typesafe; empty to clear)",
              initialValue: normalizedCurrent,
            }
          : undefined;
        return new PickerSubmenu(
          `Select provider for ${key}`,
          providerList,
          theme,
          done,
          normalizedCurrent,
          customInput,
        );
      };
    } else if (isModelKey && modelList.length > 0) {
      // Resolve provider/models inside the callback strictly for editScope so
      // Global never picks up Project's provider and refreshes stay fresh.
      item.submenu = (current: string, done: (val?: string) => void): Component => {
        const normalizedCurrent = current === EMPTY_VALUE_SENTINEL ? "" : current.trim();
        const defaultProviderVal = resolveSettingForScope(cwd, "default_provider", editScope)?.value;
        const agentProviderVal = resolveSettingForScope(cwd, "agent_provider", editScope)?.value;
        const internalProviderVal = resolveSettingForScope(cwd, "internal_operations_provider", editScope)?.value;
        const decisionProviderVal = resolveSettingForScope(cwd, "decision_model_provider", editScope)?.value;
        const submenu = resolveModelKeySubmenu(
          key,
          modelList,
          {
            default_provider: typeof defaultProviderVal === "string" ? defaultProviderVal : "",
            agent_provider: typeof agentProviderVal === "string" ? agentProviderVal : "",
            internal_operations_provider: typeof internalProviderVal === "string" ? internalProviderVal : "",
            decision_model_provider: typeof decisionProviderVal === "string" ? decisionProviderVal : "",
          },
          normalizedCurrent,
        );
        if (submenu.mode === "input") {
          log.debug("model picker empty — free-text fallback", { key, provider: submenu.provider });
          const hint = key === "advisor_model"
            ? "Enter provider/model-id (e.g. google/gemini-2.5-flash; empty = session model)"
            : isDecisionModelKey
              ? "Enter decision model ID (e.g. gemini-decision-2; empty to clear)"
              : "Enter new value (empty to clear)";
          return new InputSubmenu(key, current, hint, theme, done);
        }
        if (key === "advisor_model") {
          log.debug("model picker open", {
            key,
            provider: submenu.provider,
            count: submenu.models.length,
          });
        }
        const title = key === "advisor_model"
          ? "Select advisor model (provider/model-id)"
          : `Select model for ${key}`;
        const customInput =
          isDecisionModelKey && (!submenu.provider || submenu.provider.toLowerCase() === GOOGLE_DECISION_PROVIDER)
            ? {
                label: "(custom model ID…)",
                description: "Enter a custom Google Decisions REST model ID",
                hint: "Enter decision model ID (e.g. gemini-decision-2; empty to clear)",
                initialValue: normalizedCurrent,
              }
            : undefined;
        return new PickerSubmenu(title, submenu.models, theme, done, normalizedCurrent, customInput);
      };
    } else {
      switch (def.type) {
        case "bool":
        case "bool_enable":
          item.values = ["true", "false"];
          break;

        case "bool_or_string":
          item.submenu = (current: string, done: (val?: string) => void): Component => {
            return new InputSubmenu(
              `${key} (bool or custom string)`,
              current,
              'Enter "true", "false", or a custom string',
              theme,
              done,
            );
          };
          break;

        case "string": {
          const enumValues = def.enum;

          if (enumValues && enumValues.length > 0) {
            item.submenu = (current: string, done: (val?: string) => void): Component => {
              return new SelectSubmenu(key, enumValues, current, theme, done);
            };
            break;
          }

          const isSecret = isSecretSettingKey(key, def) && !LOCAL_VIEWABLE_TOKEN_KEYS.has(key);
          item.submenu = (current: string, done: (val?: string) => void): Component => {
            // Re-read secret scope info fresh on open so repeated edits never see stale state.
            const secretInfo = isSecret ? resolveSecretPrefill(key, editScope, cwd) : null;
            const prefill = secretInfo ? secretInfo.prefill : current;
            const hint = secretInfo
              ? secretInfo.hint
              : key === "advisor_model"
                ? "Enter provider/model-id (e.g. google/gemini-2.5-flash; empty = session model)"
                : "Enter new value (empty to clear)";
            return new InputSubmenu(key, prefill, hint, theme, (val?: string) => {
              if (isSecret && secretInfo && isSecretNoChange(val, secretInfo.scopeValue !== null)) {
                done(undefined);
                return;
              }
              done(val);
            });
          };
          break;
        }

        case "int":
        case "port":
        case "number":
          item.submenu = (current: string, done: (val?: string) => void): Component => {
            return new NumberInputSubmenu(key, current, def, theme, done);
          };
          break;

        case "string_list": {
          item.submenu = (_current: string, done: (val?: string) => void): Component => {
            // Read the SCOPE'S OWN list fresh at every open — never the merged
            // effective value and never a stale closure captured before a save.
            const scopeFile = getFilePathForScope(editScope, cwd);
            const raw = readSettingsFile(scopeFile);
            const scopeList = raw && Array.isArray(raw[key])
              ? (raw[key] as string[]).filter((e): e is string => typeof e === "string")
              : [];
            log.debug("settings_string_list_open", key, editScope, scopeList.length);
            if (isModelListKey(key)) {
              const { providers, models } = resolvePmInfo();
              return new ModelListSubmenu(`${key} — models in order`, scopeList, providers, models, theme, done);
            }
            const listTitle =
              key === "restricted_folders"
                ? `${key} — folders`
                : key === "outside_cwd_allowlist"
                  ? `${key} — paths`
                  : key === "outside_symlinks_cwd_allowlist"
                    ? `${key} — symlinks`
                    : `${key} — patterns`;
            return new StringListSubmenu(
              listTitle,
              scopeList,
              theme,
              done,
              key,
            );
          };
          break;
        }

        case "agent_overrides": {
          const pmInfo = resolvePmInfo();
          const availableAgents = resolveAvailableAgents();
          item.submenu = (_current: string, done: (val?: string) => void): Component => {
            // Strictly read the target scope's own overrides fresh on open so Project
            // edits never copy Global overrides and Global edits never see Project ones.
            const scopeFile = getFilePathForScope(editScope, cwd);
            const raw = readSettingsFile(scopeFile);
            const scopeOverrides =
              raw && typeof raw[key] === "object" && raw[key] !== null && !Array.isArray(raw[key])
                ? (raw[key] as AgentOverrides)
                : {};
            log.debug("settings_agent_overrides_open", editScope, Object.keys(scopeOverrides).length);
            return new AgentOverridesSubmenu(
              "Agent overrides — per-agent provider/model/thinking",
              scopeOverrides,
              availableAgents,
              theme,
              done,
              pmInfo.providers,
              pmInfo.models,
            );
          };
          break;
        }

        case "tool_permissions": {
          item.submenu = (_current: string, done: (val?: string) => void): Component => {
            const scopeFile = getFilePathForScope(editScope, cwd);
            const raw = readSettingsFile(scopeFile);
            const scopeRules =
              raw && typeof raw[key] === "object" && raw[key] !== null && !Array.isArray(raw[key])
                ? raw[key]
                : {};
            return new InputSubmenu(
              `${key} — JSON rules`,
              JSON.stringify(scopeRules),
              'Enter JSON rules, e.g. {"fetch_content":{"*":"ask","github.com":"allow"}} or {}',
              theme,
              done,
            );
          };
          break;
        }

        case "remote_machines": {
          item.submenu = (_current: string, done: (val?: string) => void): Component => {
            const trigger = options?.onOpenRemoteMachines;
            if (trigger) {
              // Defer close until after SettingsList assigns submenuComponent so it never stays stuck open.
              Promise.resolve().then(() => {
                done(undefined);
                trigger();
              });
              return { render: () => [], invalidate: () => {} };
            }
            return {
              render: () => [
                theme.fg("accent", theme.bold("Remote machines")),
                theme.fg("dim", "  Run /coms-machines to add, import from Rex, edit, probe, toggle, rotate token, or remove remote machines."),
                theme.fg("dim", "  Press Esc or Enter to return"),
              ],
              handleInput: (data: string) => {
                if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
                  done(undefined);
                }
              },
              invalidate: () => {},
            };
          };
          break;
        }
      }
    }

    items.push(item);
  }

  return items;
}

// Keep buildSettingItems for cross-category search and backward compat / tests
export function buildSettingItems(
  cwd: string,
  editScope: SettingsScope,
  theme: Theme,
  modelRegistry?: ModelRegistry,
  options?: Pick<
    BuildCategoryItemsOptions,
    "categories" | "getAvailableAgents" | "getProviderModelInfo" | "onOpenRemoteMachines"
  >,
): SettingRow[] {
  const categories = options?.categories ?? CATEGORIES;
  const snapshot = loadSettingsSourceSnapshot(cwd);
  let pmInfoCache: ProviderModelInfo | undefined;
  let agentsCache: string[] | undefined;
  const sharedOptions: BuildCategoryItemsOptions = {
    snapshot,
    categories,
    getProviderModelInfo: options?.getProviderModelInfo ?? (() => (pmInfoCache ??= getProviderModelInfo(modelRegistry))),
    getAvailableAgents: options?.getAvailableAgents ?? (() => (agentsCache ??= getAvailableAgentNames(cwd))),
    onOpenRemoteMachines: options?.onOpenRemoteMachines,
  };
  const all: SettingRow[] = [];
  for (let i = 0; i < categories.length; i++) {
    all.push(...buildCategoryItems(i, cwd, editScope, theme, modelRegistry, sharedOptions));
  }
  return all;
}

// ── Safe SettingsList state access ──────────────────────────────────
// SettingsList fields are TypeScript-private (compile-time only) — accessible at runtime.

// Exported for tests: the overlay's Tab/category-switch guard keys off
// hasActiveSubmenu (Qodo PR #950 R7 — switching tabs while a StringListSubmenu
// holds dirty edits would drop them).
export function getSettingsListState(list: SettingsList): {
  hasActiveSearch: boolean;
  hasActiveSubmenu: boolean;
  selectedIndex: number;
  displayItems: SettingRow[];
} {
  const raw = list as any;
  const searchInput = raw.searchInput;
  const hasActiveSearch = !!(searchInput && searchInput.getValue && searchInput.getValue().length > 0);
  const hasActiveSubmenu = !!raw.submenuComponent;
  const selectedIndex: number = raw.selectedIndex ?? 0;
  const displayItems: SettingRow[] = raw.searchEnabled ? (raw.filteredItems ?? raw.items) : (raw.items ?? []);
  return { hasActiveSearch, hasActiveSubmenu, selectedIndex, displayItems };
}

// ── Thin save/delete adapters over the unified settings authority ──

function saveChange(
  proof: SettingsMutationProof | undefined,
  key: string,
  value: unknown,
  scope: SettingsScope,
  cwd: string,
) {
  return mutateSetting(proof as SettingsMutationProof, cwd, scope, key, value, { dedupeBackup: true });
}

function deleteFromScope(
  proof: SettingsMutationProof | undefined,
  key: string,
  scope: SettingsScope,
  cwd: string,
) {
  return mutateSetting(proof as SettingsMutationProof, cwd, scope, key, undefined, { dedupeBackup: true });
}

// ── Settings overlay component ──────────────────────────────────

export interface SettingsOverlayOptions {
  categories?: readonly CategoryDef[];
  initialCategoryIndex?: number;
  initialSearchQuery?: string;
  initialSelectedId?: string;
  initialStatusBanner?: { text: string; level: "warning" | "error" | "info" };
  keybindings?: KeybindingsManager;
  createRemoteMachinesView?: (embed: EmbeddedRemoteMachinesContext) => RemoteMachinesViewFactoryResult;
  onOpenRemoteMachines?: (state: SettingsOverlayResumeState) => void;
  /** Non-forgeable interactive TUI authorization proof required for persisting changes. */
  authProof?: SettingsMutationProof;
}

/** The last entry of the sidebar: everything that does not have its default. */
const CHANGED_LABEL = "Changed";

export class SettingsOverlay implements Component {
  private tui: TUI;
  private readonly baseTheme: Theme;
  private keybindings: KeybindingsManager | undefined;
  private cwd: string;
  private modelRegistry: ModelRegistry | undefined;
  private editScope: SettingsScope;
  private categoryIndex: number;
  private focusPane: "sidebar" | "items";
  /** The categories of the settings, each key in one of them. */
  private groups: readonly CategoryDef[];
  /** What the sidebar shows: the groups and `Changed`. */
  private categories: readonly CategoryDef[];
  private done: (value: undefined) => void;
  private notify: (msg: string, level: "info" | "error") => void;
  private onSettingChanged?: (key: string) => void;
  private createRemoteMachinesView?: (embed: EmbeddedRemoteMachinesContext) => RemoteMachinesViewFactoryResult;
  private onOpenRemoteMachines?: (state: SettingsOverlayResumeState) => void;
  private authProof: SettingsMutationProof | undefined;
  private embeddedView: { component: EmbeddedOverlayComponent; mutated: boolean } | null = null;
  private disposed = false;
  private searchInput: Input;
  private settingsList!: SettingsList;
  private currentItems: SettingRow[];
  private allSearchItemsCache: SettingRow[] | null;
  private cachedAvailableAgents?: string[];
  private statusBanner: { text: string; level: "warning" | "error" | "info" } | null = null;
  private pendingExternalRefresh = false;
  private cachedWidth?: number;
  private cachedLines?: string[];
  /** The box does not get lower while the user moves through the categories. */
  private bodyRows = 0;
  private tooltipSnapshot: SettingsSourceSnapshot | null = null;
  /** Maps overlay-local row `y` -> rendered setting key + right-pane column span for mouse hover tooltips. */
  private renderedSettingRows = new Map<number, { key: string; startCol: number; endCol: number }>();

  private get theme(): Theme {
    return scopeTheme(this.baseTheme, this.editScope);
  }

  constructor(
    tui: TUI,
    theme: Theme,
    cwd: string,
    modelRegistry: ModelRegistry | undefined,
    initialScope: SettingsScope,
    done: (value: undefined) => void,
    notify: (msg: string, level: "info" | "error") => void,
    onSettingChanged?: (key: string) => void,
    options?: SettingsOverlayOptions,
  ) {
    this.tui = tui;
    this.baseTheme = theme;
    this.keybindings = options?.keybindings;
    this.cwd = cwd;
    this.modelRegistry = modelRegistry;
    this.editScope = initialScope;
    this.groups = options?.categories && options.categories.length > 0 ? options.categories : CATEGORIES;
    this.categories = this.groups;
    this.findChanged();
    const rawIdx = options?.initialCategoryIndex ?? 0;
    this.categoryIndex = Math.max(0, Math.min(this.categories.length - 1, rawIdx));
    this.focusPane = "items";
    this.done = (value: undefined) => {
      this.disposed = true;
      done(value);
    };
    this.notify = notify;
    this.onSettingChanged = onSettingChanged;
    this.createRemoteMachinesView = options?.createRemoteMachinesView;
    this.onOpenRemoteMachines = options?.onOpenRemoteMachines;
    this.authProof = options?.authProof;
    this.searchInput = new Input();
    if (options?.initialSearchQuery) {
      this.searchInput.setValue(options.initialSearchQuery);
    }
    if (options?.initialStatusBanner) {
      this.statusBanner = options.initialStatusBanner;
    }
    this.currentItems = [];
    this.allSearchItemsCache = null;
    this.rebuild();
    if (options?.initialSelectedId) {
      this.settingsList.selectItem(options.initialSelectedId);
    }
  }

  private captureResumeState(): SettingsOverlayResumeState {
    const state = getSettingsListState(this.settingsList);
    const selectedId = state.displayItems[state.selectedIndex]?.id;
    return {
      editScope: this.editScope,
      categoryIndex: this.categoryIndex,
      searchQuery: this.searchInput.getValue(),
      selectedId,
    };
  }

  public get hasEmbeddedView(): boolean {
    return this.embeddedView !== null;
  }

  private handleOpenRemoteMachines = (): void => {
    if (!this.onOpenRemoteMachines) return;
    this.invalidate();
    this.onOpenRemoteMachines(this.captureResumeState());
  };

  private openEmbeddedRemoteMachines(): void {
    if (this.createRemoteMachinesView) {
      const res = this.createRemoteMachinesView({
        tui: this.tui,
        theme: this.theme,
        keybindings: this.keybindings,
        onClose: () => this.closeEmbeddedRemoteMachines(),
        onMutated: () => {
          if (this.embeddedView) {
            this.embeddedView.mutated = true;
          } else {
            this.onSettingChanged?.("remote_machines");
            if (!this.disposed) {
              this.refreshAfterExternalChange();
            }
          }
        },
      });
      if ("component" in res) {
        dismissTooltip();
        this.clearStatusBanner();
        res.component.setRowsProvider?.(() => this.tui.terminal.rows || 30);
        this.embeddedView = { component: res.component, mutated: false };
        log.debug("settings_embedded_remote_machines_opened");
        this.invalidate();
        this.tui.requestRender(true);
      } else {
        this.setStatusBanner(res.error, res.level ?? "warning");
        this.invalidate();
        this.tui.requestRender(true);
      }
    } else if (this.onOpenRemoteMachines) {
      this.handleOpenRemoteMachines();
    }
  }

  private closeEmbeddedRemoteMachines(): void {
    if (!this.embeddedView) return;
    const { component, mutated } = this.embeddedView;
    this.embeddedView = null;
    try {
      component.dispose?.();
    } catch { /* ignore */ }
    clearSettingsCache();
    this.reread();
    this.pendingExternalRefresh = false;
    const state = getSettingsListState(this.settingsList);
    const selectedId = state.displayItems[state.selectedIndex]?.id;
    this.rebuild();
    if (selectedId) {
      this.settingsList.selectItem(selectedId);
    }
    if (mutated) {
      this.onSettingChanged?.("remote_machines");
    }
    log.debug("settings_embedded_remote_machines_closed", { mutated });
    this.invalidate();
    this.tui.requestRender(true);
  }

  private get searchQuery(): string {
    return this.searchInput.getValue().trim();
  }

  private get hasRawSearch(): boolean {
    return this.searchInput.getValue().length > 0;
  }

  private getCategoryLabelFor(id: string): string {
    for (const cat of this.groups) {
      if (cat.keys.includes(id)) return cat.label;
    }
    return getCategoryLabelForKey(id);
  }

  private findChanged(): void {
    const snapshot = this.getTooltipSnapshot();
    const keys = this.groups.flatMap((group) => group.keys)
      .filter((key) => {
        const resolved = resolveTuiScopeSetting(this.cwd, key, this.editScope, snapshot);
        return resolved !== null && !isDefaultSettingValue(SETTINGS_KEYS[key]!, resolved.value);
      });
    this.categories = [...this.groups, { label: CHANGED_LABEL, keys }];
  }

  /** Resolving every setting reads files and may ask git, so it happens on a change, not on every key press. */
  private reread(): void {
    this.tooltipSnapshot = null;
    this.allSearchItemsCache = null;
    this.findChanged();
  }

  /** Values changed: forget what was read, and drop rows from an open Changed list that are back at their default. */
  private valuesChanged(): void {
    this.reread();
    if (this.searchQuery || this.categories[this.categoryIndex]?.label !== CHANGED_LABEL) return;
    const { displayItems, selectedIndex } = getSettingsListState(this.settingsList);
    const keys = this.categories[this.categoryIndex]!.keys;
    const left = displayItems.filter((item) => keys.includes(item.id));
    if (left.length === displayItems.length && left.length === keys.length) return;
    // Stay on the same setting, or on the one that took its place.
    const next = displayItems.slice(selectedIndex).find((item) => keys.includes(item.id)) ?? left.at(-1);
    this.rebuild();
    if (next) this.settingsList.selectItem(next.id);
  }

  private getAllSearchItems(): SettingRow[] {
    if (!this.allSearchItemsCache) {
      this.allSearchItemsCache = buildSettingItems(
        this.cwd,
        this.editScope,
        this.theme,
        this.modelRegistry,
        {
          categories: this.groups,
          getAvailableAgents: () => (this.cachedAvailableAgents ??= getAvailableAgentNames(this.cwd)),
          onOpenRemoteMachines: (this.createRemoteMachinesView || this.onOpenRemoteMachines)
            ? () => this.openEmbeddedRemoteMachines()
            : undefined,
        },
      );
    }
    return this.allSearchItemsCache;
  }

  private setStatusBanner(text: string, level: "warning" | "error" | "info"): void {
    this.statusBanner = { text, level };
  }

  private clearStatusBanner(): void {
    this.statusBanner = null;
  }

  /** Refresh rendered setting values after a background update (e.g. Rex auto-import) without disrupting the user. */
  public refreshAfterExternalChange(bannerText?: string, level: "warning" | "error" | "info" = "info"): void {
    clearSettingsCache();
    this.reread();
    if (bannerText) {
      this.setStatusBanner(bannerText, level);
    }
    const state = getSettingsListState(this.settingsList);
    if (this.embeddedView || state.hasActiveSubmenu) {
      this.embeddedView?.component.refresh?.();
      this.pendingExternalRefresh = true;
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    const selectedId = state.displayItems[state.selectedIndex]?.id;
    this.pendingExternalRefresh = false;
    this.rebuild();
    if (selectedId) {
      this.settingsList.selectItem(selectedId);
    }
    this.invalidate();
    this.tui.requestRender();
  }

  private createSettingsList(items: SettingRow[]): SettingsList {
    const rows = this.tui.terminal.rows || 30;
    const maxVisible = Math.max(5, Math.min(20, rows - 13));

    return new SettingsList(
      items,
      maxVisible,
      getSettingsListTheme(),
      (id: string, newValue: string) => {
        if (!(id in SETTINGS_KEYS)) return;
        const item = this.currentItems.find((i) => i.id === id);

        if (SETTINGS_KEYS[id]?.global_only && this.editScope === "project") {
          const msg = `${readableName(id)} can only be set globally — press Tab for the global settings`;
          log.debug("settings_global_only_blocked", { key: id, scope: this.editScope, action: "change" });
          this.setStatusBanner(msg, "warning");
          if (item) refreshItem(item, this.cwd, this.editScope);
          this.invalidate();
          this.tui.requestRender();
          return;
        }

        const parsedResult = parseSettingInput(id, newValue);
        if (!parsedResult.ok) {
          const msg = `Invalid value for ${id}: ${parsedResult.error}`;
          this.setStatusBanner(msg, "error");
          this.notify(msg, "error");
          if (item) refreshItem(item, this.cwd, this.editScope);
          this.invalidate();
          this.tui.requestRender();
          return;
        }
        const parsed = parsedResult.value;
        const pairedModelKey = PAIRED_MODEL_KEYS[id];
        const prevProviderVal = pairedModelKey
          ? resolveSettingForScope(this.cwd, id, this.editScope)?.value
          : undefined;
        const isSameProvider =
          pairedModelKey !== undefined &&
          typeof prevProviderVal === "string" &&
          typeof parsed === "string" &&
          prevProviderVal.trim() === parsed.trim();

        const result =
          pairedModelKey && !isSameProvider
            ? mutateSettingsTransaction(
                this.authProof as SettingsMutationProof,
                this.cwd,
                this.editScope,
                [{ key: id, value: parsed, pairedModelKey }],
                { dedupeBackup: true },
              )
            : saveChange(this.authProof, id, parsed, this.editScope, this.cwd);
        if (!result.ok) {
          const msg = result.reason === "corrupt"
            ? `Failed to save: settings file is corrupt (${result.file})`
            : `Failed to write settings: ${result.error || "unknown error"}`;
          this.setStatusBanner(msg, "error");
          this.notify(msg, "error");
          if (item) refreshItem(item, this.cwd, this.editScope);
          this.invalidate();
          this.tui.requestRender();
          return;
        }
        this.clearStatusBanner();
        // Array-valued settings (e.g. dangerous_command_allowlist) log only
        // their entry COUNT — entries may contain inline credentials, and the
        // settings log must not copy them out of the settings file.
        const logValue = Array.isArray(parsed)
          ? `${parsed.length} entr${parsed.length === 1 ? "y" : "ies"} (values not logged)`
          : typeof parsed === "object" && parsed !== null
            ? `${Object.keys(parsed).length} rule(s) (values not logged)`
            : String(parsed).slice(0, 60);
        log.info("settings_changed", id, this.editScope, logValue);

        if (result.clearedPairedKey) {
          const modelItem = this.currentItems.find((i) => i.id === result.clearedPairedKey);
          if (modelItem) {
            refreshItem(modelItem, this.cwd, this.editScope);
          }
        }

        // Invalidate cached cross-category items & tooltip snapshot so hover/search reflect fresh values.
        // Update label + value in-place strictly for the active scope.
        if (item) refreshItem(item, this.cwd, this.editScope);
        this.valuesChanged();
        this.onSettingChanged?.(id);
        this.invalidate();
        this.tui.requestRender();
      },
      () => this.done(undefined),
      { enableSearch: false },
    );
  }

  private rebuild(): void {
    const query = this.searchQuery;
    if (query.length > 0) {
      const allItems = this.getAllSearchItems();
      this.currentItems = filterSettingsAcrossCategories(
        allItems,
        query,
        (id) => this.getCategoryLabelFor(id),
      );
      this.settingsList = this.createSettingsList(this.currentItems);
    } else {
      // Provider/model metadata is resolved lazily per rebuild (never pinned for the whole overlay
      // visit) so models discovered asynchronously while the overlay is open appear on switch.
      this.currentItems = buildCategoryItems(
        this.categoryIndex,
        this.cwd,
        this.editScope,
        this.theme,
        this.modelRegistry,
        {
          categories: this.categories,
          getAvailableAgents: () => (this.cachedAvailableAgents ??= getAvailableAgentNames(this.cwd)),
          onOpenRemoteMachines: (this.createRemoteMachinesView || this.onOpenRemoteMachines)
            ? () => this.openEmbeddedRemoteMachines()
            : undefined,
        },
      );
      this.settingsList = this.createSettingsList(this.currentItems);
    }
    this.invalidate();
  }

  private getTooltipSnapshot(): SettingsSourceSnapshot {
    if (!this.tooltipSnapshot) {
      this.tooltipSnapshot = loadSettingsSourceSnapshot(this.cwd);
    }
    return this.tooltipSnapshot;
  }

  dispose(): void {
    this.disposed = true;
    if (this.embeddedView) {
      const { component } = this.embeddedView;
      this.embeddedView = null;
      try {
        component.dispose?.();
      } catch { /* ignore */ }
    }
    this.tooltipSnapshot = null;
    dismissTooltip();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.embeddedView) {
      return this.embeddedView.component.handleMouse?.(event);
    }
    const state = getSettingsListState(this.settingsList);
    if (state.hasActiveSubmenu) {
      dismissTooltip();
      return this.settingsList.handleMouse?.(event);
    }

    const rowHit = this.renderedSettingRows.get(event.y);
    const matched =
      rowHit && event.x >= rowHit.startCol && event.x < rowHit.endCol
        ? rowHit
        : undefined;
    const originX = event.screenX - event.x;
    const originY = event.screenY - event.y;

    if (event.type === "move") {
      if (!matched) {
        dismissTooltip({ onlyUnpinned: true });
        return undefined;
      }
      const content = buildSettingRowTooltip(matched.key, this.cwd, this.theme, {
        snapshot: this.getTooltipSnapshot(),
        editScope: this.editScope,
      });
      if (!content) {
        dismissTooltip({ onlyUnpinned: true });
        return undefined;
      }
      const shown = showTooltip({
        triggerId: `overlay:settings:${matched.key}`,
        content,
        anchor: {
          screenX: event.screenX,
          screenY: event.screenY,
          triggerRect: triggerRectFromMouseEvent(event, {
            x: originX + matched.startCol,
            y: originY + event.y,
            width: Math.max(1, matched.endCol - matched.startCol),
            height: 1,
          }),
        },
        tui: this.tui,
        theme: this.theme,
      });
      return shown ? { handled: true, render: false } : undefined;
    }

    if (event.type === "click" && event.button === "left" && matched) {
      const content = buildSettingRowTooltip(matched.key, this.cwd, this.theme, {
        snapshot: this.getTooltipSnapshot(),
        editScope: this.editScope,
      });
      if (!content) return undefined;
      togglePinnedTooltip({
        triggerId: `overlay:settings:${matched.key}`,
        content,
        anchor: {
          screenX: event.screenX,
          screenY: event.screenY,
          triggerRect: triggerRectFromMouseEvent(event, {
            x: originX + matched.startCol,
            y: originY + event.y,
            width: Math.max(1, matched.endCol - matched.startCol),
            height: 1,
          }),
        },
        tui: this.tui,
        theme: this.theme,
      });
      return { handled: true };
    }

    return undefined;
  }

  handleInput(data: string): void {
    if (this.embeddedView) {
      this.embeddedView.component.handleInput?.(data);
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    dismissTooltip();
    // While a submenu (e.g. StringListSubmenu) is open, its local edits exist
    // ONLY in the submenu component — rebuilding would silently drop them.
    const state = getSettingsListState(this.settingsList);
    if (state.hasActiveSubmenu) {
      this.settingsList.handleInput?.(data);
      const afterState = getSettingsListState(this.settingsList);
      if (this.pendingExternalRefresh && !afterState.hasActiveSubmenu) {
        const selectedId = afterState.displayItems[afterState.selectedIndex]?.id;
        this.pendingExternalRefresh = false;
        this.reread();
        this.rebuild();
        if (selectedId) {
          this.settingsList.selectItem(selectedId);
        }
      }
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    // Tab switches scope (Project <-> Global) and refreshes all displayed items immediately.
    if (matchesKey(data, Key.tab)) {
      this.editScope = this.editScope === "project" ? "global" : "project";
      this.reread();
      this.clearStatusBanner();
      log.debug("settings_scope_toggled", { scope: this.editScope, query: this.searchQuery });
      this.rebuild();
      this.tui.requestRender();
      return;
    }

    // ── Sidebar focus ──
    if (this.focusPane === "sidebar") {
      if (matchesKey(data, Key.escape)) {
        if (this.hasRawSearch) {
          this.searchInput.setValue("");
          this.clearStatusBanner();
          this.rebuild();
          this.tui.requestRender();
        } else {
          this.done(undefined);
        }
        return;
      }
      if (matchesKey(data, Key.up) || data === "k") {
        this.categoryIndex = (this.categoryIndex - 1 + this.categories.length) % this.categories.length;
        if (this.hasRawSearch) this.searchInput.setValue("");
        this.clearStatusBanner();
        this.rebuild();
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.down) || data === "j") {
        this.categoryIndex = (this.categoryIndex + 1) % this.categories.length;
        if (this.hasRawSearch) this.searchInput.setValue("");
        this.clearStatusBanner();
        this.rebuild();
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.right) || matchesKey(data, Key.enter) || data === "l" || data === "/") {
        this.focusPane = "items";
        this.clearStatusBanner();
        this.invalidate();
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.left) || data === "h") {
        return;
      }
      return;
    }

    // ── Items + cross-category search focus ──
    if (matchesKey(data, Key.escape)) {
      if (this.hasRawSearch) {
        this.searchInput.setValue("");
        this.clearStatusBanner();
        this.rebuild();
        this.tui.requestRender();
      } else {
        this.done(undefined);
      }
      return;
    }

    // Left arrow (when search is empty) switches focus to the left category sidebar.
    if (!this.hasRawSearch && matchesKey(data, Key.left)) {
      this.focusPane = "sidebar";
      this.clearStatusBanner();
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    // Delete key: remove setting from current scope (skip when search is active).
    if (matchesKey(data, Key.delete)) {
      if (!this.hasRawSearch) {
        const selectedItem = state.displayItems[state.selectedIndex];
        if (selectedItem) {
          if (SETTINGS_KEYS[selectedItem.id]?.global_only && this.editScope === "project") {
            const msg = `${readableName(selectedItem.id)} can only be set globally — press Tab for the global settings`;
            log.debug("settings_global_only_blocked", { key: selectedItem.id, scope: this.editScope, action: "delete" });
            this.setStatusBanner(msg, "warning");
            this.invalidate();
            this.tui.requestRender();
            return;
          }
          this.clearStatusBanner();
          const delResult = deleteFromScope(this.authProof, selectedItem.id, this.editScope, this.cwd);
          if (!delResult.ok) {
            const msg = delResult.reason === "corrupt"
              ? `Failed to delete: settings file is corrupt (${delResult.file})`
              : `Failed to delete: ${delResult.error || "unknown error"}`;
            this.setStatusBanner(msg, "error");
            this.notify(msg, "error");
          } else if (delResult.changed === false) {
            this.notify(`${readableName(selectedItem.id)} is not set in the ${this.editScope} settings`, "info");
          } else {
            this.notify(`${readableName(selectedItem.id)} removed from the ${this.editScope} settings`, "info");
            refreshItem(selectedItem, this.cwd, this.editScope);
            this.valuesChanged();
            this.onSettingChanged?.(selectedItem.id);
          }
          this.invalidate();
          this.tui.requestRender();
          return;
        }
      }
    }

    // List activation: block global_only edits directly on Project scope with an inline warning.
    if (matchesKey(data, Key.enter) || (data === " " && !this.hasRawSearch)) {
      const selectedItem = state.displayItems[state.selectedIndex];
      if (selectedItem && SETTINGS_KEYS[selectedItem.id]?.global_only && this.editScope === "project") {
        const msg = `${readableName(selectedItem.id)} can only be set globally — press Tab for the global settings`;
        log.debug("settings_global_only_blocked", { key: selectedItem.id, scope: this.editScope, action: "edit" });
        this.setStatusBanner(msg, "warning");
        this.invalidate();
        this.tui.requestRender();
        return;
      }
      if (selectedItem?.id === "remote_machines" && (this.createRemoteMachinesView || this.onOpenRemoteMachines)) {
        this.openEmbeddedRemoteMachines();
        return;
      }
      this.clearStatusBanner();
      this.settingsList.handleInput?.(data);
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    // List navigation goes directly to SettingsList and clears transient warnings.
    if (
      matchesKey(data, Key.up) ||
      matchesKey(data, Key.down) ||
      matchesKey(data, Key.pageUp) ||
      matchesKey(data, Key.pageDown)
    ) {
      this.clearStatusBanner();
      this.settingsList.handleInput?.(data);
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    // All other input edits the cross-category search query.
    const previousQuery = this.searchInput.getValue();
    this.searchInput.handleInput(data);
    if (this.searchInput.getValue() !== previousQuery) {
      this.clearStatusBanner();
      this.rebuild();
    } else {
      this.invalidate();
    }
    this.tui.requestRender();
  }

  private renderSidebarLines(sidebarWidth: number, bodyHeight: number, isSearchMode: boolean): string[] {
    const theme = this.theme;
    const total = this.categories.length;
    const needsScroll = total > bodyHeight;
    const listRows = needsScroll ? Math.max(1, bodyHeight - 1) : bodyHeight;
    const { start, end } = computeSidebarWindow(total, this.categoryIndex, listRows);

    const matchCounts = new Map<string, number>();
    if (isSearchMode) {
      const changed = new Set(this.categories.find((category) => category.label === CHANGED_LABEL)?.keys);
      for (const item of this.currentItems) {
        const cat = this.getCategoryLabelFor(item.id);
        matchCounts.set(cat, (matchCounts.get(cat) ?? 0) + 1);
        if (changed.has(item.id)) matchCounts.set(CHANGED_LABEL, (matchCounts.get(CHANGED_LABEL) ?? 0) + 1);
      }
    }

    const lines: string[] = [];
    for (let i = start; i < end; i++) {
      const cat = this.categories[i];
      const isSelected = i === this.categoryIndex;
      const count = isSearchMode ? (matchCounts.get(cat.label) ?? 0) : cat.keys.length;
      const countText = isSearchMode && count === 0 ? "" : String(count);
      const cursor = isSelected
        ? (this.focusPane === "sidebar" ? theme.fg("accent", "❯") : theme.fg("dim", "▸"))
        : " ";

      // Layout: " " + cursor(1) + " " + label + padding(at least 1) + countText + " "
      const fixedWidth = 5 + countText.length;
      const maxLabelW = Math.max(4, sidebarWidth - fixedWidth);
      const rawLabel = truncateToWidth(cat.label, maxLabelW, "…");
      const padSpaces = Math.max(1, sidebarWidth - 3 - visibleWidth(rawLabel) - countText.length - 1);

      let styledLabel: string;
      let styledCount: string;
      if (isSelected && this.focusPane === "sidebar") {
        styledLabel = theme.fg("accent", theme.bold(rawLabel));
        styledCount = theme.fg("accent", countText);
      } else if (isSearchMode && count === 0) {
        styledLabel = theme.fg("dim", rawLabel);
        styledCount = theme.fg("dim", countText);
      } else if (isSelected && !isSearchMode) {
        styledLabel = theme.fg("accent", rawLabel);
        styledCount = theme.fg("dim", countText);
      } else if (isSearchMode && count > 0) {
        styledLabel = theme.fg("text", rawLabel);
        styledCount = theme.fg("accent", countText);
      } else {
        styledLabel = theme.fg("text", rawLabel);
        styledCount = theme.fg("dim", countText);
      }

      lines.push(` ${cursor} ${styledLabel}${" ".repeat(padSpaces)}${styledCount} `);
    }

    while (lines.length < listRows) lines.push("");

    if (needsScroll) {
      const upInd = start > 0 ? "▲" : " ";
      const downInd = end < total ? "▼" : " ";
      const status = `  ${upInd} ${this.categoryIndex + 1}/${total} ${downInd}`;
      lines.push(theme.fg("dim", truncateToWidth(status, sidebarWidth)));
    }

    return lines;
  }

  /** The search line, the rows and what the selected setting does. `maxRows` is the height of the box. */
  private renderItems(width: number, maxRows: number, isSearchMode: boolean, startCol: number): string[] {
    const theme = this.theme;
    const search = this.hasRawSearch
      ? (this.searchInput.render(Math.max(8, width - 1))[0] ?? "")
      : theme.fg("dim", this.focusPane === "items" ? "Type to search all settings" : "→ then type to search all settings");
    const head = [truncateToWidth(` ${search}`, width, ""), theme.fg("border", "─".repeat(width))];
    const category = this.categories[this.categoryIndex]?.label;
    if (shouldShowHostResourcesHint(category, this.currentItems.map((item) => item.id), isSearchMode)) {
      head.push(truncateToWidth(`   ${theme.fg("dim", formatHostResourcesHint())}`, width, "…"));
    }
    if (this.currentItems.length === 0) {
      const text = isSearchMode ? `No setting matches "${this.searchQuery}"` : "Nothing is changed here. All settings have their default.";
      return [...head, truncateToWidth(`   ${theme.fg("dim", text)}`, width, "…")];
    }

    const { displayItems, selectedIndex } = getSettingsListState(this.settingsList);
    const selected = displayItems[selectedIndex];
    const details = selected ? renderSettingDetails(theme, selected, width) : [];
    // On a very low screen the rows are more important than the description.
    const showDetails = maxRows - head.length - details.length >= 3;
    const listRows = Math.max(1, maxRows - head.length - (showDetails ? details.length : 0));
    const window = listWindow(displayItems.length, selectedIndex, listRows);
    const rows = renderSettingRows(theme, displayItems, window, {
      width,
      selected: selectedIndex,
      focused: this.focusPane === "items",
      categoryOf: isSearchMode || category === CHANGED_LABEL ? (key) => this.getCategoryLabelFor(key) : undefined,
    });
    rows.forEach((_, i) => {
      this.renderedSettingRows.set(1 + head.length + i, { key: displayItems[window.start + i]!.id, startCol, endCol: startCol + width });
    });
    return [...head, ...rows, ...(showDetails ? details : [])];
  }

  render(width: number): string[] {
    if (this.embeddedView) {
      this.renderedSettingRows.clear();
      return [...this.embeddedView.component.render(width)];
    }
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

    this.renderedSettingRows.clear();
    const theme = this.theme;
    const inner = Math.max(0, width - 2);
    const isSearchMode = this.searchQuery.length > 0;
    const { hasActiveSubmenu, displayItems, selectedIndex } = getSettingsListState(this.settingsList);
    const otherScope = this.editScope === "project" ? "global" : "project";
    const path = ["Settings", isSearchMode ? "Search" : this.categories[this.categoryIndex]?.label ?? ""];
    const selected = displayItems[selectedIndex];
    if (hasActiveSubmenu && selected) path.push(readableName(selected.id));
    const options: FrameOptions = {
      title: theme.bold(theme.fg("accent", path.join(" › "))),
      summary: theme.fg("accent", `\x1b[7m ${this.editScope.toUpperCase()} \x1b[27m`), // a filled badge
      hints: hasActiveSubmenu
        ? "" // the form shows its own
        : this.focusPane === "sidebar"
          ? `↑↓ category · → settings · Tab ${otherScope} settings · Esc close`
          : `↑↓ move · Enter change · Del remove · ← categories · Tab ${otherScope} settings · Esc ${this.hasRawSearch ? "end search" : "close"}`,
      position: !hasActiveSubmenu && displayItems.length > 0 ? `${selectedIndex + 1}/${displayItems.length}` : undefined,
    };
    if (this.statusBanner) {
      const { level, text } = this.statusBanner;
      const mark = { error: "✗", warning: "⚠", info: "✓" }[level];
      options.notice = theme.fg(level === "info" ? "accent" : level, `${mark} ${text}`);
    }

    const maxRows = maxBodyRows(theme, width, this.tui.terminal.rows || 30, options);
    let body: string[];
    if (hasActiveSubmenu) {
      body = [...fitSubmenuLines(this.settingsList.render(inner), maxRows)];
    } else {
      // The sidebar needs room of its own.
      const sidebarWidth = inner < 50 ? 0 : Math.max(20, Math.min(24, Math.floor(inner * 0.25)));
      const itemsStart = sidebarWidth > 0 ? sidebarWidth + 1 : 0;
      const items = this.renderItems(inner - itemsStart, maxRows, isSearchMode, 1 + itemsStart);
      if (sidebarWidth === 0) {
        body = items;
      } else {
        const sidebar = this.renderSidebarLines(sidebarWidth, Math.min(maxRows, this.categories.length), isSearchMode);
        options.dividers = [sidebarWidth];
        const bar = theme.fg("border", "│");
        const height = bodyRowsFor(Math.max(items.length, sidebar.length), maxRows, this.bodyRows);
        body = Array.from({ length: height }, (_, i) => `${padAnsi(sidebar[i] ?? "", sidebarWidth)}${bar}${items[i] ?? ""}`);
      }
    }
    this.bodyRows = bodyRowsFor(body.length, maxRows, this.bodyRows);
    this.cachedLines = renderFrame(theme, width, body, [], this.bodyRows, options);
    this.cachedWidth = width;
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.embeddedView?.component.invalidate?.();
  }
}

/**
 * Fit submenu output into `bodyHeight` while preserving:
 * 1. The submenu title line at the top,
 * 2. A scroll window centered around the active selection (`❯` / `→`) so middle rows never vanish,
 * 3. The trailing wrapped footer hints after the last blank separator line.
 */
export function fitSubmenuLines(
  rawSubmenuLines: readonly string[],
  bodyHeight: number,
): readonly string[] {
  if (bodyHeight <= 0) return [];
  if (rawSubmenuLines.length <= bodyHeight) return rawSubmenuLines;

  // First try dropping blank spacer lines — preserves every content + wrapped footer line on compact forms.
  const compacted = rawSubmenuLines.filter((line) => line.trim().length > 0);
  if (compacted.length <= bodyHeight) return compacted;

  // Identify trailing footer block (lines after the last blank line, else last 1–2 lines).
  let lastBlankIdx = -1;
  for (let i = rawSubmenuLines.length - 1; i >= 0; i--) {
    if (rawSubmenuLines[i].trim().length === 0) {
      lastBlankIdx = i;
      break;
    }
  }
  const maxFooter = Math.min(3, Math.max(1, Math.floor(bodyHeight / 2)));
  let footerLines: string[];
  let bodyContent: string[];
  if (lastBlankIdx >= 0 && lastBlankIdx < rawSubmenuLines.length - 1) {
    const rawFooter = rawSubmenuLines
      .slice(lastBlankIdx + 1)
      .filter((line) => line.trim().length > 0);
    footerLines = rawFooter.slice(Math.max(0, rawFooter.length - maxFooter));
    bodyContent = rawSubmenuLines
      .slice(0, lastBlankIdx)
      .filter((line) => line.trim().length > 0);
  } else {
    const fallbackFooterCount = Math.min(2, maxFooter);
    footerLines = compacted.slice(compacted.length - fallbackFooterCount);
    bodyContent = compacted.slice(0, compacted.length - fallbackFooterCount);
  }

  const head = bodyHeight > footerLines.length + 1 && bodyContent.length > 0
    ? [bodyContent[0]]
    : [];
  const scrollable = bodyContent.slice(head.length);
  const middleBudget = Math.max(0, bodyHeight - head.length - footerLines.length);

  if (middleBudget === 0 || scrollable.length === 0) {
    return [...head, ...footerLines].slice(0, bodyHeight);
  }

  const selectedIdx = scrollable.findIndex((line) => {
    const plain = stripTerminalSequences(line);
    return /^\s*[❯→]/.test(plain);
  });
  let start = 0;
  if (scrollable.length > middleBudget && selectedIdx >= 0) {
    start = Math.min(
      Math.max(0, selectedIdx - Math.floor(middleBudget / 2)),
      scrollable.length - middleBudget,
    );
  }
  return [...head, ...scrollable.slice(start, start + middleBudget), ...footerLines];
}

// ── Background Rex auto-import when opening Settings ────────────

export interface SettingsRexAutoImportOptions {
  cwd: string;
  authProof: SettingsMutationProof;
  /** Optional command context or explicit bridge session key for resolving the session's published WsHubClient. */
  ctx?: unknown;
  sessionKey?: string;
  getWsHubClient?: (sessionKey: string) => Pick<WsHubClient, "isConnected" | "getSessionId" | "rpc"> | null;
  onImported?: (count: number) => void;
  timeoutMs?: number;
}

/**
 * Trigger a non-blocking, best-effort `machines.import_rex` (`auto: true`) over `pi-ws-server`
 * when `/pi-config-settings` opens and `remote_machines_enabled` is true (#2007).
 */
export async function triggerSettingsRexAutoImport(opts: SettingsRexAutoImportOptions): Promise<number> {
  if (!isRemoteMachinesEnabled(opts.cwd)) return 0;
  const sessionKey =
    (typeof opts.sessionKey === "string" && opts.sessionKey.trim()) ||
    (opts.ctx ? resolveBridgeSessionKey(opts.ctx) : DEFAULT_BRIDGE_SESSION_KEY);
  const hub = opts.getWsHubClient
    ? opts.getWsHubClient(sessionKey)
    : (publishedWsHubClient(sessionKey) ??
      (sessionKey !== DEFAULT_BRIDGE_SESSION_KEY ? publishedWsHubClient() : null));
  if (!hub || !hub.isConnected()) return 0;
  let settingsAuth: string;
  try {
    settingsAuth = mintSettingsRpcAuth(opts.authProof, {
      action: "machines.import_rex",
      binding: buildSettingsRpcSessionBinding(hub.getSessionId() ?? ""),
    });
  } catch (err) {
    log.warn("settings_rex_auto_import_auth_skipped", {
      sessionKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
  try {
    const res = await hub.rpc<{ ok?: boolean; imported?: unknown[] }>(
      "machines",
      "import_rex",
      { auto: true, _settingsAuth: settingsAuth },
      { timeoutMs: opts.timeoutMs ?? 4_000 },
    );
    const importedCount = res?.ok && Array.isArray(res.imported) ? res.imported.length : 0;
    if (importedCount > 0) {
      clearSettingsCache();
      log.info("settings_rex_auto_imported", { count: importedCount });
      opts.onImported?.(importedCount);
    }
    return importedCount;
  } catch (err) {
    log.warn("settings_rex_auto_import_failed", {
      sessionKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

// ── Main command handler ────────────────────────────────────────

export async function openSettingsTui(ctx: ExtensionCommandContext, pi?: ExtensionAPI): Promise<void> {
  log.info("settings_opened");
  const auth = authorizeInteractiveTuiSettingsMutation(ctx, "settings-tui");
  if (!auth.ok) {
    if (ctx?.hasUI) ctx.ui.notify("/pi-config-settings requires TUI mode", "error");
    return;
  }

  const cwd = ctx.cwd;
  const modelRegistry = ctx.modelRegistry;
  let initialStatusBanner: { text: string; level: "warning" | "error" | "info" } | undefined;

  // One backup per visit, not per keystroke-saved value.
  beginSettingsEditSession();
  try {
    let activeOverlay: SettingsOverlay | null = null;
    let overlayClosed = false;

    // Non-blocking best-effort Rex auto-import on every Settings open (#2007).
    void triggerSettingsRexAutoImport({
      cwd,
      ctx,
      authProof: auth.proof,
      onImported: (count) => {
        const banner = `Imported ${count} remote Rex machine${count === 1 ? "" : "s"} (disabled) — open Remote Machines to enable`;
        try { pi?.events?.emit?.("orchestrator:settings-changed", { key: "remote_machines", cwd }); } catch {}
        if (!overlayClosed && activeOverlay) {
          activeOverlay.refreshAfterExternalChange(banner, "info");
        } else if (!overlayClosed) {
          initialStatusBanner = { text: banner, level: "info" };
        }
      },
    });

    // Clear cached settings so TUI always shows fresh values on open
    clearSettingsCache();
    await ctx.ui.custom<undefined>(
      (tui, theme, kb, done) => {
        const overlay = new SettingsOverlay(
          tui,
          theme,
          cwd,
          modelRegistry,
          "project",
          (val) => {
            activeOverlay = null;
            done(val);
          },
          (msg, level) => ctx.ui.notify(msg, level),
          (key) => {
            try { pi?.events?.emit?.("orchestrator:settings-changed", { key, cwd }); } catch {}
          },
          {
            initialStatusBanner,
            keybindings: kb,
            authProof: auth.proof,
            createRemoteMachinesView: (embed) => {
              const req: OpenRemoteMachinesEventPayload = { ctx, embed };
              try {
                pi?.events?.emit?.(OPEN_REMOTE_MACHINES_EVENT, req);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return { error: `Remote machines error: ${msg}`, level: "error" };
              }
              if (req.handled && req.component) {
                return { component: req.component };
              }
              if (req.handled && req.error) {
                return { error: req.error, level: req.errorLevel ?? "warning" };
              }
              return {
                error: "Remote machines manager unavailable — enable the coms extension or run /coms-machines",
                level: "warning",
              };
            },
          },
        );
        activeOverlay = overlay;
        return overlay;
      },
      OVERLAY_OPTS,
    );
    activeOverlay = null;
    overlayClosed = true;
  } finally {
    dismissTooltip();
    endSettingsEditSession();
  }
}

// ── Registration ────────────────────────────────────────────

export function registerSettingsTui(pi: ExtensionAPI): void {
  registerSettingsTuiCommand(pi, async (_args, ctx) => {
    await openSettingsTui(ctx, pi);
  });
}
