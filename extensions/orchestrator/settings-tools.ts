/**
 * Structured LLM settings tools (`settings_get` and `settings_set`).
 *
 * - `settings_get` (`exposure: "codemode"`, `namespace: runtime`, read-only):
 *   returns exact effective value, per-scope values (`env`, `project`, `global`, `default`),
 *   active `source`, `global_only`, and `description`, with inline credentials redacted
 *   from model-visible output.
 * - `settings_set` (`exposure: "model-only"`, `destructiveHint: true` — NEVER callable
 *   from QuickJS codemode scripts): validates strictly against `settings-keys.json`,
 *   enforces `global_only`, fails closed without a local interactive TUI terminal
 *   (never bridged over unauthenticated browser WebSockets), displays a complete
 *   un-truncated, control-escaped, order-aware diff for explicit user approval via
 *   `ctx.ui.select(..., { blockedKind: "permission" })`, verifies no concurrent
 *   modification occurred across processes via locked `updateSettingsTransaction()`,
 *   and atomically clears paired model keys in the same transaction when providers change.
 */

import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLogger } from "../shared/logger.js";
import { READ_ONLY_LOCAL_ANNOTATIONS, TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import { hasInteractiveTui, isBrowserDispatch } from "../shared/live-ctx.js";
import { resolveBridgeSessionKey } from "../shared/session-bridge.js";
import {
  activateAfk,
  buildAfkDeferredApprovalNote,
  getAfkState,
  startAutoAfkTimer,
} from "./afk-state.js";
import {
  SETTINGS_KEYS,
  type SettingMutation,
  type SettingsKeyDef,
  type SettingsScope,
  cloneDefaultValue,
  getEffectiveSettingsLayers,
  getFilePathForScope,
  isOrderSensitiveDeepEqual,
  nearestRealPath,
  readSettingsFile,
  validateProjectSettingsWriteTarget,
  validateSetting,
} from "./project-settings.js";
import {
  authorizeSettingsSetToolMutation,
  mutateSettingsTransaction,
} from "./settings-authority.js";
import {
  CATEGORIES,
  buildSettingBreakdown,
  maskSettingValue,
  type SettingBreakdown,
} from "./settings-tui-helpers.js";

export { buildSettingBreakdown, type SettingBreakdown };

const log = createLogger("settings_tools");

const DESTRUCTIVE_LOCAL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const SETTINGS_APPROVAL_DENY = "Deny";
export const SETTINGS_APPROVAL_APPROVE = "Approve";

/** Hard ceiling for complete un-truncated approval prompt display (refuse instead of truncating). */
export const MAX_APPROVAL_PROMPT_LINES = 200;
export const MAX_APPROVAL_PROMPT_CHARS = 16_384;

const MAX_CONFLICT_REPROMPTS = 2;

/** Provider keys whose paired model key is automatically cleared on change (matching TUI behavior). */
const PAIRED_MODEL_KEYS: Readonly<Record<string, string>> = {
  agent_provider: "agent_model",
  internal_operations_provider: "internal_operations_model",
};

/** Structured setting types that also accept JSON-encoded string values in `settings_set`. */
const JSON_STRING_SETTING_TYPES: ReadonlySet<SettingsKeyDef["type"]> = new Set([
  "agent_overrides",
  "tool_permissions",
  "string_list",
]);

function isSameProviderValue(hadOld: boolean, oldValue: unknown, newValue: unknown): boolean {
  if (!hadOld) return false;
  if (typeof oldValue === "string" && typeof newValue === "string") {
    return oldValue.trim() === newValue.trim();
  }
  return oldValue === newValue;
}

/** Security-sensitive schema keys that trigger an explicit warning banner in the approval prompt. */
export const PROTECTED_SETTING_KEYS: ReadonlySet<string> = new Set([
  "dangerous_command_allowlist",
  "restricted_folders",
  "outside_cwd_access",
  "outside_cwd_allowlist",
  "outside_symlinks_cwd_allowlist",
  "tool_permissions",
  "orchestrator_edit_write_block",
  "enforce_agent_routing",
  "allow_push_to_protected_branches",
  "protected_branches_exclude",
  "secret_obfuscation",
  "untrusted_tool_fencing",
]);

/**
 * Serialize any value or key as a single-line escaped JSON literal so embedded newlines,
 * ANSI escape sequences, C0/C1 control characters, or bidi overrides can never forge
 * prompt lines or alter terminal rendering.
 */
function safePromptJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function formatScalarPromptValue(key: string, value: unknown, def: SettingsKeyDef, isSet: boolean): string {
  if (!isSet) return "(unset)";
  const masked = maskSettingValue(key, value, def);
  if (typeof masked === "string") return masked === "" ? '""' : safePromptJson(masked);
  if (typeof masked === "boolean" || typeof masked === "number") return String(masked);
  return safePromptJson(masked);
}

/** Build a complete, un-truncated, control-escaped line-by-line diff of a string_list change. */
function formatStringListDiffLines(
  action: "set" | "reset",
  hadOld: boolean,
  oldValue: unknown,
  newValue: unknown,
): string[] {
  const oldList = hadOld && Array.isArray(oldValue)
    ? oldValue.filter((e): e is string => typeof e === "string")
    : [];
  const newList = action === "reset"
    ? []
    : Array.isArray(newValue)
      ? newValue.filter((e): e is string => typeof e === "string")
      : [];

  const oldCounts = new Map<string, number>();
  for (const entry of oldList) oldCounts.set(entry, (oldCounts.get(entry) ?? 0) + 1);
  const newCounts = new Map<string, number>();
  for (const entry of newList) newCounts.set(entry, (newCounts.get(entry) ?? 0) + 1);

  const diffLines: string[] = [];
  const seenRemoved = new Map<string, number>();
  for (const entry of oldList) {
    const keepCount = newCounts.get(entry) ?? 0;
    const alreadyKept = seenRemoved.get(entry) ?? 0;
    if (alreadyKept < keepCount) {
      seenRemoved.set(entry, alreadyKept + 1);
    } else {
      diffLines.push(`  - ${safePromptJson(entry)}`);
    }
  }
  const seenAdded = new Map<string, number>();
  for (const entry of newList) {
    const oldCount = oldCounts.get(entry) ?? 0;
    const alreadyMatched = seenAdded.get(entry) ?? 0;
    if (alreadyMatched < oldCount) {
      seenAdded.set(entry, alreadyMatched + 1);
    } else {
      diffLines.push(`  + ${safePromptJson(entry)}`);
    }
  }

  if (diffLines.length === 0) {
    if (action === "reset") {
      return ["Change: (empty list) -> (unset — inherit/default)"];
    }
    return [`Change: (unchanged ${newList.length} entry/entries)`];
  }

  const header = action === "reset"
    ? `Change (reset ${oldList.length} entry/entries -> unset):`
    : `Change (${hadOld ? `${oldList.length}` : "unset"} -> ${newList.length} entry/entries):`;
  return [header, ...diffLines];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Check whether two key arrays have any relative order difference among shared keys. */
function sharedKeysReordered(oldKeys: readonly string[], newKeys: readonly string[]): boolean {
  const newSet = new Set(newKeys);
  const oldSet = new Set(oldKeys);
  const oldShared = oldKeys.filter((k) => newSet.has(k));
  const newShared = newKeys.filter((k) => oldSet.has(k));
  if (oldShared.length !== newShared.length) return true;
  for (let i = 0; i < oldShared.length; i++) {
    if (oldShared[i] !== newShared[i]) return true;
  }
  return false;
}

/** Format an ordered list of `[key, value]` rule entries with escaped JSON literals. */
function formatOrderedRuleEntries(obj: Record<string, unknown>, indent = "    "): string[] {
  const entries = Object.entries(obj);
  if (entries.length === 0) return [`${indent}(none)`];
  return entries.map(([k, v], idx) => `${indent}${idx + 1}. ${safePromptJson(k)}: ${safePromptJson(v)}`);
}

/**
 * Build a complete, un-truncated, control-escaped diff of an object setting change.
 * For `tool_permissions` (last-match-wins insertion-order semantics), detects reordering
 * at both top-level and nested host-rule objects and displays the full ordered sequences.
 */
function formatObjectDiffLines(
  action: "set" | "reset",
  hadOld: boolean,
  oldValue: unknown,
  newValue: unknown,
  orderSensitive: boolean,
): string[] {
  const oldObj = hadOld && isPlainObject(oldValue) ? oldValue : {};
  const newObj = action === "reset" ? {} : isPlainObject(newValue) ? newValue : {};

  const oldKeys = Object.keys(oldObj);
  const newKeys = Object.keys(newObj);

  if (orderSensitive && action === "set") {
    const topOrderChanged = sharedKeysReordered(oldKeys, newKeys);
    const anyNestedOrderChanged = oldKeys.some((k) => {
      if (!(k in newObj)) return false;
      const ov = oldObj[k];
      const nv = newObj[k];
      return isPlainObject(ov) && isPlainObject(nv) && sharedKeysReordered(Object.keys(ov), Object.keys(nv));
    });

    if (topOrderChanged || anyNestedOrderChanged) {
      return [
        `Change (rule evaluation order changed — last-match-wins, ${hadOld ? `${oldKeys.length}` : "unset"} -> ${newKeys.length} rule(s)):`,
        "  Old order:",
        ...formatOrderedRuleEntries(oldObj),
        "  New order:",
        ...formatOrderedRuleEntries(newObj),
      ];
    }
  }

  // Preserve insertion order for order-sensitive objects, sorted otherwise.
  const allKeys = orderSensitive
    ? [...new Set([...oldKeys, ...newKeys])]
    : [...new Set([...oldKeys, ...newKeys])].sort();

  const diffLines: string[] = [];
  for (const k of allKeys) {
    const inOld = k in oldObj;
    const inNew = k in newObj;
    const keyLiteral = safePromptJson(k);
    if (inOld && !inNew) {
      diffLines.push(`  - ${keyLiteral}: ${safePromptJson(oldObj[k])}`);
    } else if (!inOld && inNew) {
      diffLines.push(`  + ${keyLiteral}: ${safePromptJson(newObj[k])}`);
    } else {
      const equal = orderSensitive
        ? isOrderSensitiveDeepEqual(oldObj[k], newObj[k])
        : isDeepStrictEqual(oldObj[k], newObj[k]);
      if (!equal) {
        diffLines.push(`  ~ ${keyLiteral}: ${safePromptJson(oldObj[k])} -> ${safePromptJson(newObj[k])}`);
      }
    }
  }

  if (diffLines.length === 0) {
    if (action === "reset") return ["Change: {} -> (unset — inherit/default)"];
    return [`Change: ${hadOld ? "(unchanged)" : "(unset) -> {}"}`];
  }

  const header = action === "reset"
    ? `Change (reset ${oldKeys.length} key(s) -> unset):`
    : `Change (${hadOld ? `${oldKeys.length} key(s)` : "unset"} -> ${newKeys.length} key(s)):`;
  return [header, ...diffLines];
}

/** Build the complete, un-truncated, control-escaped user-facing permission prompt for `settings_set`. */
export function buildSettingsApprovalPrompt(params: {
  action: "set" | "reset";
  key: string;
  scope: SettingsScope;
  scopeFile: string;
  def: SettingsKeyDef;
  hadOld: boolean;
  oldValue: unknown;
  newValue: unknown;
  pairedModelState?: { key: string; hadOld: boolean; oldValue: unknown };
  reconfirmNote?: string;
}): string {
  const { action, key, scope, scopeFile, def, hadOld, oldValue, newValue, pairedModelState, reconfirmNote } = params;

  const lines: string[] = [];
  if (PROTECTED_SETTING_KEYS.has(key)) {
    lines.push("⚠️ SECURITY-SENSITIVE SETTING CHANGE — review carefully before approving");
  }
  if (reconfirmNote) {
    lines.push(`⚠️ ${reconfirmNote}`);
  }
  lines.push(`Allow ${action === "reset" ? "resetting" : "updating"} pi-config setting?`);
  lines.push(`Key:    ${key} (${def.group || "Other"})`);
  lines.push(`Scope:  ${scope} (${scopeFile})`);
  lines.push(`Action: ${action}`);

  const isNoOpProviderSet = action === "set" && isSameProviderValue(hadOld, oldValue, newValue);
  const pairedKey = isNoOpProviderSet ? undefined : (pairedModelState?.key ?? PAIRED_MODEL_KEYS[key]);
  if (pairedKey) {
    const pairedDef = SETTINGS_KEYS[pairedKey];
    const pairedOldStr = pairedModelState && pairedDef
      ? formatScalarPromptValue(pairedKey, pairedModelState.oldValue, pairedDef, pairedModelState.hadOld)
      : "(current)";
    lines.push(`Side-effect: also clears ${pairedKey} in ${scope} scope (${pairedOldStr} -> "")`);
  }

  if (def.type === "string_list") {
    lines.push(...formatStringListDiffLines(action, hadOld, oldValue, newValue));
  } else if (def.type === "agent_overrides" || def.type === "tool_permissions") {
    lines.push(...formatObjectDiffLines(action, hadOld, oldValue, newValue, def.type === "tool_permissions"));
  } else {
    const oldStr = formatScalarPromptValue(key, oldValue, def, hadOld);
    const newStr =
      action === "reset"
        ? "(unset — inherit/default)"
        : formatScalarPromptValue(key, newValue, def, true);
    lines.push(`Change: ${oldStr} -> ${newStr}`);
  }

  return lines.join("\n");
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    details: { ok: false, error: message },
    isError: true,
  };
}

/** Register `settings_get` (codemode, runtime) and `settings_set` (model-only, local-terminal approval-gated). */
export function registerSettingsTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "settings_get",
    label: "Get Settings",
    exposure: "codemode",
    namespace: TOOL_NAMESPACES.runtime,
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    description:
      "Inspect pi-config settings (effective value, per-scope project/env/global/default breakdown, active source P/G/P+G/E/D, global_only flag, and description). Query a single key, filter by category, or pass only_overrides=true to list all non-default overrides.",
    parameters: Type.Object({
      key: Type.Optional(
        Type.String({
          description: "Specific setting key to inspect (e.g. 'dco', 'advisor_enabled', 'turn_snapshots').",
        }),
      ),
      category: Type.Optional(
        Type.String({
          description: "Filter settings by category name (case-insensitive, e.g. 'Git', 'Enforcement', 'Session').",
        }),
      ),
      only_overrides: Type.Optional(
        Type.Boolean({
          description: "When true, return only settings whose active source is not default (P, G, or E).",
        }),
      ),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx.cwd || process.cwd();
      const layers = getEffectiveSettingsLayers(cwd, { verifyFresh: true }) as {
        global: Record<string, unknown>;
        project: Record<string, unknown>;
      };

      if (params.key !== undefined) {
        const key = params.key.trim();
        if (!(key in SETTINGS_KEYS)) {
          log.debug("settings_get_unknown_key", { key });
          return errorResult(`Unknown setting key "${key}". Use settings_get() without a key to list valid keys.`);
        }
        const entry = buildSettingBreakdown(cwd, key, layers)!;
        if (params.only_overrides && entry.source === "D") {
          const payload = {
            scope_files: {
              project: getFilePathForScope("project", cwd),
              global: getFilePathForScope("global", cwd),
            },
            settings: [],
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            details: payload,
          };
        }
        const payload = {
          scope_files: {
            project: getFilePathForScope("project", cwd),
            global: getFilePathForScope("global", cwd),
          },
          setting: entry,
        };
        log.debug("settings_get", { key, source: entry.source });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      }

      const categoryFilter = params.category?.trim().toLowerCase();
      if (categoryFilter) {
        const validCategories = CATEGORIES.map((c) => c.label);
        const matchedCat = validCategories.find((c) => c.toLowerCase() === categoryFilter);
        if (!matchedCat) {
          log.debug("settings_get_unknown_category", { category: params.category });
          return errorResult(
            `Unknown category "${params.category}". Valid categories: ${validCategories.join(", ")}.`,
          );
        }
      }

      const results: SettingBreakdown[] = [];
      for (const key of Object.keys(SETTINGS_KEYS)) {
        const entry = buildSettingBreakdown(cwd, key, layers);
        if (!entry) continue;
        if (categoryFilter && entry.category.toLowerCase() !== categoryFilter) continue;
        if (params.only_overrides && entry.source === "D") continue;
        results.push(entry);
      }

      const payload = {
        count: results.length,
        scope_files: {
          project: getFilePathForScope("project", cwd),
          global: getFilePathForScope("global", cwd),
        },
        settings: results,
      };
      log.debug("settings_get", {
        category: params.category ?? null,
        only_overrides: Boolean(params.only_overrides),
        count: results.length,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        details: payload,
      };
    },
  });

  // Serialize concurrent settings_set calls in FIFO invocation order so sibling calls in one
  // turn never overlap ctx.ui.select() dialogs or read stale pre-write snapshots (e.g. provider + model).
  // Queued callers honor AbortSignal immediately without blocking on an unanswered earlier prompt.
  let setExecutionChain: Promise<void> = Promise.resolve();
  const runSerializedSet = async <T>(
    signal: AbortSignal | undefined,
    onAbort: () => T,
    fn: () => Promise<T>,
  ): Promise<T> => {
    if (signal?.aborted) return onAbort();
    const prev = setExecutionChain;
    let release!: () => void;
    setExecutionChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (signal) {
      let onSignalAbort: (() => void) | undefined;
      const abortedWhileQueued = await new Promise<boolean>((resolve) => {
        onSignalAbort = () => resolve(true);
        signal.addEventListener("abort", onSignalAbort, { once: true });
        prev.then(
          () => resolve(false),
          () => resolve(false),
        );
      });
      if (onSignalAbort) signal.removeEventListener("abort", onSignalAbort);
      if (abortedWhileQueued || signal.aborted) {
        prev.then(release, release);
        return onAbort();
      }
    } else {
      await prev;
    }
    try {
      return await fn();
    } finally {
      release();
    }
  };

  pi.registerTool({
    name: "settings_set",
    label: "Update Setting",
    exposure: "model-only",
    annotations: DESTRUCTIVE_LOCAL_ANNOTATIONS,
    description:
      "Update ('set') or clear ('reset') a pi-config setting in 'global' or 'project' scope with code-enforced local terminal approval. Direct edits to pi-config-settings.json remain blocked; always use this tool when the user asks to change a setting. Concurrent calls execute strictly in FIFO order so paired provider+model updates apply cleanly. For structured settings (agent_overrides, tool_permissions, string_list), pass a JSON-encoded string (preferred to avoid untyped-object schema corruption) or a structured value. Fails closed in headless, browser-dispatched, and subagent sessions.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("set"), Type.Literal("reset")], {
        description: "'set' to store a validated value in the target scope; 'reset' to remove the key from the target scope.",
      }),
      key: Type.String({
        description: "Setting key defined in settings-keys.json (e.g. 'dco', 'advisor_enabled').",
      }),
      scope: Type.Union([Type.Literal("global"), Type.Literal("project")], {
        description: "Target scope: 'global' (~/.pi/pi-config-settings.json) or 'project' (.pi/pi-config-settings.json).",
      }),
      value: Type.Optional(
        Type.Unknown({
          description:
            "New value to store (required for action='set'; omit for action='reset'). For structured keys (agent_overrides, tool_permissions, string_list), a JSON-encoded string is accepted and preferred.",
        }),
      ),
    }),
    async execute(_callId, params, signal, _onUpdate, ctx) {
      return await runSerializedSet(
        signal,
        () => errorResult("Cancelled: settings_set request was aborted."),
        async () => {
        if (signal?.aborted) {
          return errorResult("Cancelled: settings_set request was aborted.");
        }
        const cwd = ctx.cwd || process.cwd();
        const action = params.action;
        const scope = params.scope;
        const key = typeof params.key === "string" ? params.key.trim() : "";

        if (action !== "set" && action !== "reset") {
          return errorResult(`Invalid action "${String(action)}". Must be "set" or "reset".`);
        }
        if (scope !== "global" && scope !== "project") {
          return errorResult(`Invalid scope "${String(scope)}". Must be "global" or "project".`);
        }

        const def = SETTINGS_KEYS[key];
        if (!def) {
          log.warn("settings_set_unknown_key", { key });
          return errorResult(`Unknown setting key "${key}". Call settings_get() to inspect valid keys.`);
        }

        if (def.global_only && scope === "project") {
          log.warn("settings_set_global_only_rejected", { key, scope });
          return errorResult(`Refused: "${key}" is global-only and cannot be modified in project scope. Use scope="global".`);
        }

        let validatedValue: unknown;
        if (action === "set") {
          if (params.value === undefined || params.value === null) {
            return errorResult(`Invalid value: "value" is required when action="set" (use action="reset" to unset "${key}").`);
          }
          let candidateValue: unknown = params.value;
          if (JSON_STRING_SETTING_TYPES.has(def.type) && typeof candidateValue === "string") {
            try {
              candidateValue = JSON.parse(candidateValue);
            } catch {
              log.warn("settings_set_json_parse_failed", { key, scope, type: def.type });
              return errorResult(
                `Invalid value for "${key}": string input for ${def.type} must be valid JSON.`,
              );
            }
          }
          const validated = validateSetting(key, candidateValue);
          if (!validated.ok) {
            log.warn("settings_set_validation_failed", { key, scope, error: validated.error });
            return errorResult(`Invalid value for "${key}": ${validated.error}`);
          }
          validatedValue = validated.value;
        } else if (params.value !== undefined) {
          return errorResult(`Invalid parameters: "value" must be omitted when action="reset".`);
        }

        // Require a trusted local interactive TUI terminal — never bridge settings_set approvals
        // over unauthenticated dashboard WebSockets, and fail closed in headless/subagent/non-TUI contexts.
        const mode = (ctx as any).mode;
        const isLocalTui =
          hasInteractiveTui(ctx) &&
          typeof ctx.ui?.select === "function" &&
          !isBrowserDispatch(ctx);
        if (!isLocalTui) {
          log.warn("settings_set_local_tui_required", {
            key,
            scope,
            action,
            hasUI: Boolean(ctx.hasUI),
            mode: mode ?? null,
            browserDispatch: isBrowserDispatch(ctx),
            subagent: process.env.PI_SUBAGENT_CHILD === "1",
            supervisedComsPeer: process.env.PI_COMS_SUPERVISED_PEER === "1",
          });
          return errorResult(
            `Refused: settings_set requires a local interactive terminal UI (TUI) for explicit user approval (headless, browser-dispatched, and subagent sessions cannot modify settings).`,
          );
        }

        const pairedModelKey = PAIRED_MODEL_KEYS[key];

        let reconfirmNote: string | undefined;
        for (let attempt = 0; attempt <= MAX_CONFLICT_REPROMPTS; attempt++) {
          if (scope === "project") {
            const targetCheck = validateProjectSettingsWriteTarget(cwd);
            if (!targetCheck.ok) {
              log.warn("settings_set_project_target_refused", { key, scope, cwd, error: targetCheck.error });
              return errorResult(`Refused: ${targetCheck.error} (${targetCheck.file}).`);
            }
          }
          const scopeFile = getFilePathForScope(scope, cwd);
          const approvedRealPath = nearestRealPath(scopeFile);
          const current = readSettingsFile(scopeFile);
          if (current === null) {
            log.warn("settings_set_corrupt_file", { key, scope, scopeFile });
            return errorResult(`Refused: settings file is malformed (${scopeFile}). Fix it before modifying settings.`);
          }

          const hadOld = key in current;
          const oldValue = hadOld ? current[key] : undefined;
          const isNoOpProviderSet = action === "set" && isSameProviderValue(hadOld, oldValue, validatedValue);

          const pairedModelState =
            pairedModelKey && !isNoOpProviderSet
              ? {
                  key: pairedModelKey,
                  hadOld: pairedModelKey in current,
                  oldValue: pairedModelKey in current ? current[pairedModelKey] : undefined,
                }
              : undefined;

          if (action === "reset" && !hadOld) {
            log.debug("settings_set_reset_noop", { key, scope });
            const resolved = buildSettingBreakdown(cwd, key);
            const payload = {
              ok: true,
              changed: false,
              action,
              key,
              scope,
              file: scopeFile,
              effective: resolved?.effective,
              source: resolved?.source,
              message: `"${key}" is already unset in ${scope} scope — no changes made.`,
            };
            return {
              content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
              details: payload,
            };
          }

          const promptTitle = buildSettingsApprovalPrompt({
            action,
            key,
            scope,
            scopeFile,
            def,
            hadOld,
            oldValue,
            newValue: validatedValue,
            pairedModelState,
            reconfirmNote,
          });

          // Never present a truncated preview — refuse if the complete diff exceeds display bounds.
          const lineCount = promptTitle.split("\n").length;
          if (lineCount > MAX_APPROVAL_PROMPT_LINES || promptTitle.length > MAX_APPROVAL_PROMPT_CHARS) {
            log.warn("settings_set_diff_too_large", {
              key,
              scope,
              action,
              lineCount,
              chars: promptTitle.length,
            });
            return errorResult(
              `Refused: change to "${key}" is too large to display completely for approval (${lineCount} lines, ${promptTitle.length} chars). Edit it via /pi-config-settings instead.`,
            );
          }

          const currentAfk = getAfkState(ctx);
          if (currentAfk.afkActive) {
            log.info("settings_set_denied_afk_active", { key, scope, action });
            return errorResult(
              `Cancelled: settings_set requires local interactive approval for "${key}" in ${scope} scope.\n\n${buildAfkDeferredApprovalNote(currentAfk)}`,
            );
          }

          // Local-terminal-only select (bypasses unauthenticated PiDash WebSocket bridge).
          let timedOutMinutes: number | null = null;
          const ac = new AbortController();
          const onExternalAbort = () => ac.abort();
          if (signal) {
            if (signal.aborted) ac.abort();
            else signal.addEventListener("abort", onExternalAbort, { once: true });
          }
          const autoAfkTimer = startAutoAfkTimer(
            cwd,
            (minutes) => {
              timedOutMinutes = minutes;
              ac.abort();
            },
            { sessionKey: resolveBridgeSessionKey(ctx) },
          );
          const unsubInput =
            autoAfkTimer.active && typeof (ctx.ui as any)?.onTerminalInput === "function"
              ? (ctx.ui as any).onTerminalInput(() => {
                  autoAfkTimer.reset();
                  return undefined;
                })
              : undefined;
          let choice: string | undefined;
          try {
            choice = await (ctx.ui.select as any)(
              promptTitle,
              [SETTINGS_APPROVAL_DENY, SETTINGS_APPROVAL_APPROVE],
              autoAfkTimer.active || signal
                ? { blockedKind: "permission", signal: ac.signal }
                : { blockedKind: "permission" },
            );
          } finally {
            signal?.removeEventListener("abort", onExternalAbort);
            autoAfkTimer.dispose();
            unsubInput?.();
          }

          if (signal?.aborted) {
            return errorResult("Cancelled: settings_set request was aborted.");
          }

          if (timedOutMinutes !== null) {
            const nextAfk = activateAfk(pi, ctx, "auto", timedOutMinutes);
            log.info("settings_set_auto_afk_timeout", { key, scope, action, minutes: timedOutMinutes });
            return errorResult(
              `Cancelled: approval prompt for "${key}" in ${scope} scope timed out.\n\n${buildAfkDeferredApprovalNote(nextAfk)}`,
            );
          }

          if (choice !== SETTINGS_APPROVAL_APPROVE) {
            log.info("settings_set_denied", { key, scope, action, choice: choice ?? "cancelled" });
            return errorResult(
              `Cancelled: user did not approve ${action} for "${key}" in ${scope} scope (${choice ?? "cancelled"}).`,
            );
          }

          // Atomic cross-process locked transaction covering both the target key and any paired model clear.
          const mutations: SettingMutation[] = [
            {
              key,
              value: action === "reset" ? undefined : validatedValue,
              expected: { exists: hadOld, value: oldValue },
            },
          ];
          if (pairedModelState) {
            mutations.push({
              key: pairedModelState.key,
              value: "",
              expected: { exists: pairedModelState.hadOld, value: pairedModelState.oldValue },
            });
          }

          const auth = authorizeSettingsSetToolMutation(
            ctx,
            { choice, approveChoice: SETTINGS_APPROVAL_APPROVE },
            "settings_set",
          );
          if (!auth.ok) {
            log.warn("settings_set_auth_denied", { key, scope, action, error: auth.error });
            return errorResult(`Forbidden: ${auth.error}`);
          }

          const result = mutateSettingsTransaction(auth.proof, cwd, scope, mutations, {
            expectedFilePath: scopeFile,
            expectedRealPath: approvedRealPath,
          });

          if (!result.ok) {
            if (result.reason === "conflict" && attempt < MAX_CONFLICT_REPROMPTS) {
              log.warn("settings_set_concurrent_modification", { key, scope, attempt: attempt + 1 });
              reconfirmNote = "Setting changed while awaiting approval — review the updated diff and re-confirm.";
              continue;
            }
            log.error("settings_set_write_failed", { key, scope, action, reason: result.reason, error: result.error });
            return errorResult(`Failed to ${action} "${key}" in ${scope} scope: ${result.error}`);
          }

          const clearedPairedKey = pairedModelState?.key;
          if (clearedPairedKey) {
            try {
              pi.events.emit("orchestrator:settings-changed", { key: clearedPairedKey, cwd });
            } catch {
              /* ignore listener errors */
            }
          }

          try {
            pi.events.emit("orchestrator:settings-changed", { key, cwd });
          } catch {
            /* ignore listener errors */
          }

          const after = buildSettingBreakdown(cwd, key);
          log.info("settings_set_applied", {
            key,
            scope,
            action,
            changed: result.changed !== false,
            protectedKey: PROTECTED_SETTING_KEYS.has(key),
            ...(clearedPairedKey ? { clearedPairedKey } : {}),
          });

          const payload = {
            ok: true,
            changed: result.changed !== false,
            action,
            key,
            scope,
            file: result.file,
            effective: after?.effective,
            source: after?.source,
            ...(clearedPairedKey ? { cleared_paired_key: clearedPairedKey } : {}),
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            details: payload,
          };
        }

        return errorResult(`Failed to ${action} "${key}" in ${scope} scope: concurrent edits prevented a safe write.`);
      });
    },
  });
}
