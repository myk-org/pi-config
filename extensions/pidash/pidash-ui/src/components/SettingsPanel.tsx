import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SettingsData, SettingsKey } from "@/types";
import {
  CUSTOM_PICKER_OPTION_VALUE,
  PAIRED_MODEL_KEYS,
  PAIRED_PROVIDER_KEYS,
  buildSettingsCategories,
  displaySettingValue as displayValue,
  filterSettingsKeys,
  formatRemoteMachinesSummary,
  getCopyableSettingValue,
  parseTypedSetting as parseTyped,
  resolveSettingsPickerOptions,
} from "@/lib/settings-edit";
import { copyTextInBrowser } from "@/lib/worktrees-panel-helpers";
import { createLogger } from "@/lib/create-logger";

const log = createLogger("SettingsPanel");

interface Props {
  sendCmd: (command: string, extra?: Record<string, unknown>) => void;
  sendRaw?: (data: object) => void;
  onMessage: (handler: (data: any) => void) => () => void;
  notify: (msg: string, level?: string) => void;
  cwd?: string;
  onOpenRemoteMachines?: () => void;
}

type Draft = Record<string, unknown>;

const ALL_CATEGORY_ID = "__all__";
const HOST_RESOURCES_HINT_KEYS = new Set([
  "coms_peer_sandbox_cpus",
  "coms_peer_sandbox_memory",
  "coms_peer_sandbox_pids_limit",
  "coms_max_concurrent_peers",
]);

function sourceBadgeMeta(source: SettingsKey["source"]): { label: string; className: string; title: string } {
  switch (source) {
    case "P":
      return { label: "P", className: "bg-green-500/20 text-green-400 border-green-500/40", title: "Project override" };
    case "G":
      return { label: "G", className: "bg-blue-500/20 text-blue-400 border-blue-500/40", title: "Global setting" };
    case "P+G":
      return {
        label: "P+G",
        className: "bg-cyan-500/20 text-cyan-400 border-cyan-500/40",
        title: "Unioned project + global setting",
      };
    case "E":
      return { label: "E", className: "bg-amber-500/20 text-amber-400 border-amber-500/40", title: "Environment variable" };
    default:
      return { label: "D", className: "bg-muted/60 text-muted-foreground border-border", title: "Default value" };
  }
}

/** #968 G + #1473 — full /pi-config-settings parity: left category sidebar,
 *  cross-category search, strict project/global scopes, and Copy value button. */
export function SettingsPanel({ sendCmd, sendRaw, onMessage, notify, cwd, onOpenRemoteMachines }: Props) {
  const [scope, setScope] = useState<"project" | "global">("project");
  const [data, setData] = useState<SettingsData | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<string>("");
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [globalOnlyHintKey, setGlobalOnlyHintKey] = useState<string | null>(null);
  const [customInputKeys, setCustomInputKeys] = useState<Record<string, boolean>>({});
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Pending write awaiting the server's ack (refreshed settings-data = ok,
  // settings-error = failed). Success is only announced after the ack — a
  // toast fired at send time would claim success for writes that fail
  // server-side (Qodo R1).
  const pendingOpRef = useRef<{
    key: string;
    kind: "save" | "clear";
    scope: string;
    timer: ReturnType<typeof setTimeout>;
    hasSubmittedDraft: boolean;
    submittedDraft?: unknown;
    pairedClearedKey?: string;
    followUp?: { key: string; value: string };
  } | null>(null);
  // This panel's resolved project settings file path, learned from the first
  // settings-data it accepts — the durable identity of "my settings file"
  // across worktrees/subdirs of one repo (Qodo R5).
  const settingsPathRef = useRef<string | null>(null);
  const settingsChainRef = useRef<string[] | null>(null);
  const hasLoadedRef = useRef<boolean>(false);
  const ancestorRefreshNeededRef = useRef<boolean>(false);
  const rexAutoImportAttemptedRef = useRef<boolean>(false);
  const pendingRexImportReqIdRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      if (pendingOpRef.current) clearTimeout(pendingOpRef.current.timer);
    };
  }, []);

  const settlePending = (ok: boolean | "cancelled", errorText?: string) => {
    const pending = pendingOpRef.current;
    pendingOpRef.current = null;
    setSavingKey(null);
    if (pending) clearTimeout(pending.timer);
    if (!pending) return;
    if (ok === "cancelled") {
      // The command WAS sent — the server may still apply it. Announce the
      // unknown outcome, not a failure (Qodo R3).
      log.info("setting write outcome unknown — scope switched", { key: pending.key, kind: pending.kind });
      notify(`${pending.key}: write sent, result unknown (scope switched)`, "info");
      return;
    }
    if (ok) {
      setCustomInputKeys((m) => {
        if (!m[pending.key]) return m;
        const next = { ...m };
        delete next[pending.key];
        return next;
      });
      if (pending.followUp) {
        const { key: followKey, value: followValue } = pending.followUp;
        log.info("setting saved — sending paired follow-up", {
          key: pending.key,
          followUpKey: followKey,
          scope: pending.scope,
        });
        setDraftValue(followKey, followValue);
        armPending(followKey, "save", followValue, true);
        sendCmd("settings-set", { scope: pending.scope, key: followKey, value: followValue });
        return;
      }
      log.info("setting saved", { key: pending.key, kind: pending.kind, scope });
      notify(`${pending.kind === "clear" ? "Cleared" : "Saved"} ${pending.key} (${scope})`);
    } else {
      // Roll back the optimistic draft ONLY if it still equals the submitted value,
      // preserving any newer edits the user typed while the save was in flight.
      if (pending.hasSubmittedDraft || pending.pairedClearedKey || pending.followUp) {
        setDraft((d) => {
          const rollbackMain =
            pending.hasSubmittedDraft &&
            pending.key in d &&
            Object.is(d[pending.key], pending.submittedDraft);
          const rollbackPaired = Boolean(
            pending.pairedClearedKey &&
              pending.pairedClearedKey in d &&
              Object.is(d[pending.pairedClearedKey], ""),
          );
          const rollbackFollowUp = Boolean(
            pending.followUp &&
              pending.followUp.key in d &&
              Object.is(d[pending.followUp.key], pending.followUp.value),
          );
          if (!rollbackMain && !rollbackPaired && !rollbackFollowUp) return d;
          const next = { ...d };
          if (rollbackMain) delete next[pending.key];
          if (rollbackPaired && pending.pairedClearedKey) delete next[pending.pairedClearedKey];
          if (rollbackFollowUp && pending.followUp) delete next[pending.followUp.key];
          return next;
        });
      }
      log.warn("setting write failed", { key: pending.key, kind: pending.kind, error: errorText });
      notify(`Failed to ${pending.kind} ${pending.key}${errorText ? `: ${errorText}` : ""}`, "error");
    }
    if (ancestorRefreshNeededRef.current) {
      ancestorRefreshNeededRef.current = false;
      sendCmd("settings-get", { scope, refreshReason: "ancestor" });
    }
  };

  const armPending = (
    key: string,
    kind: "save" | "clear",
    submittedDraft?: unknown,
    hasSubmittedDraft = false,
    pairedClearedKey?: string,
    followUp?: { key: string; value: string },
  ) => {
    if (pendingOpRef.current) clearTimeout(pendingOpRef.current.timer);
    const timer = setTimeout(() => {
      log.warn("setting write timed out — no server ack", { key, kind });
      settlePending(false, "no response from server");
    }, 10000);
    pendingOpRef.current = { key, kind, scope, timer, hasSubmittedDraft, submittedDraft, pairedClearedKey, followUp };
    setSavingKey(key);
  };

  // A pending write belongs to the scope it was armed in. Switching scopes
  // re-subscribes the handler; the old scope's ack/error will never arrive on
  // the new subscription, and the new scope's ordinary fetch must NOT be
  // mistaken for the old write's success ack (Qodo R2).
  const cancelPendingIfScopeChanged = () => {
    const pending = pendingOpRef.current;
    if (pending && pending.scope !== scope) {
      settlePending("cancelled");
    }
  };

  useEffect(() => {
    cancelPendingIfScopeChanged();
    // New session cwd = new settings file: drop the learned path and all
    // state so the fresh settings-get reply is accepted and re-learned —
    // otherwise the stale path rejected the new project's payload and the
    // panel stayed blank until remounted (Qodo R6).
    settingsPathRef.current = null;
    settingsChainRef.current = null;
    hasLoadedRef.current = false;
    ancestorRefreshNeededRef.current = false;
    setData(null);
    setDraft({});
    setErrors({});
    setGlobalOnlyHintKey(null);
    setCustomInputKeys({});
    sendCmd("settings-get", { scope });
    return onMessage((ev: any) => {
      if (ev.type === "settings-data" && ev.scope === scope) {
        // Project-scoped payloads must describe THIS panel's settings file and
        // effective inheritance chain. Global scope is machine-wide (Qodo R4/R5).
        const sourceCwd = (ev as any).sourceCwd as string | undefined;
        const evPath = (ev as any).settingsPath as string | undefined;
        const evRoot = ((ev as any).settingsRoot as string | undefined) || (evPath ? evPath.replace(/[/\\]\.pi[/\\][^/\\]+$/, "") : "");
        const evChain = Array.isArray((ev as any).settingsChain) ? ((ev as any).settingsChain as string[]) : undefined;
        const ownPath = settingsPathRef.current;
        const ownChain = settingsChainRef.current;
        const mine = (cwd ?? "").replace(/\/+$/, "");
        const isBroadcast = Boolean(sourceCwd);
        const isAncestorRefresh = (ev as any).refreshReason === "ancestor";
        if (scope === "project") {
          if (!ownPath) {
            if (isBroadcast) {
              log.debug("ignoring broadcast before own settings identity is learned", {});
              return;
            }
          } else if (isBroadcast && ownChain && evChain) {
            if (evChain.join("\0") !== ownChain.join("\0")) {
              if (evRoot && ownChain.includes(evRoot)) {
                if (pendingOpRef.current) {
                  ancestorRefreshNeededRef.current = true;
                  log.debug("ancestor project settings changed — deferring refresh until pending save settles", { evRoot });
                } else {
                  log.debug("ancestor project settings changed — refreshing own effective settings", { evRoot });
                  sendCmd("settings-get", { scope, refreshReason: "ancestor" });
                }
              } else {
                log.debug("ignoring settings broadcast for a different inheritance chain", { evPath, ownPath });
              }
              return;
            }
          } else if (evPath && evPath !== ownPath) {
            log.debug("ignoring settings payload for a different settings file", { evPath, ownPath });
            return;
          } else if (!evPath && sourceCwd && cwd && sourceCwd.replace(/\/+$/, "") !== mine) {
            log.debug("ignoring project-scoped settings broadcast from another project", { sourceCwd });
            return;
          }
        }
        const isInitialLoad = !hasLoadedRef.current;
        hasLoadedRef.current = true;
        if (evPath) settingsPathRef.current = evPath;
        if (evChain && !isBroadcast) settingsChainRef.current = evChain;
        log.debug("settings payload received", { scope, keys: (ev as any).keys?.length });
        const hasPendingForScope = !isAncestorRefresh && pendingOpRef.current?.scope === scope;
        const pendingFollowUp = hasPendingForScope ? pendingOpRef.current?.followUp : undefined;
        setData((prev) => {
          const next = ev as SettingsData;
          if (!prev) return next;
          return {
            ...next,
            availableProviders: next.availableProviders !== undefined ? next.availableProviders : prev.availableProviders,
            availableModels: next.availableModels !== undefined ? next.availableModels : prev.availableModels,
            availableDecisionProviders:
              next.availableDecisionProviders !== undefined
                ? next.availableDecisionProviders
                : prev.availableDecisionProviders,
            availableDecisionModels:
              next.availableDecisionModels !== undefined
                ? next.availableDecisionModels
                : prev.availableDecisionModels,
          };
        });
        // Only clear unsaved drafts on initial load, an exact-chain broadcast (save on this file),
        // or the reply acknowledging this tab's pending save — never on ancestor refreshes or
        // another tab's read-only settings-get reply.
        if (!isAncestorRefresh && (isInitialLoad || isBroadcast || hasPendingForScope)) {
          setDraft(pendingFollowUp ? { [pendingFollowUp.key]: pendingFollowUp.value } : {});
          setErrors({});
        }
        if (hasPendingForScope) settlePending(true);
      }
      if (ev.type === "settings-error") {
        if (ev.scope !== undefined && ev.scope !== scope) return; // other scope's panel handles it
        log.warn("settings error from server", { key: ev.key, error: ev.error });
        if (pendingOpRef.current && (ev.key === undefined || pendingOpRef.current.key === ev.key)) {
          settlePending(false, ev.error);
        } else {
          notify(`Settings error (${ev.key}): ${ev.error}`, "error");
        }
      }
      if (
        ev?.type === "machines-action-result" &&
        typeof ev.requestId === "string" &&
        ev.requestId === pendingRexImportReqIdRef.current
      ) {
        pendingRexImportReqIdRef.current = null;
        if (ev.ok === true && ev.data?.ok === true && Array.isArray(ev.data.imported) && ev.data.imported.length > 0) {
          const count = ev.data.imported.length;
          log.info("settings_panel_rex_auto_imported", { count });
          notify(
            `Imported ${count} remote Rex machine${count === 1 ? "" : "s"} (disabled) — open Remote Machines to enable`,
          );
          sendCmd("settings-get", { scope });
        }
      }
    });
  }, [sendCmd, onMessage, scope, notify, cwd]);

  const remoteMachinesEnabled = useMemo(() => {
    const def = data?.keys?.find((k) => k.key === "remote_machines_enabled");
    return def?.effective === true;
  }, [data]);

  // Non-blocking best-effort Rex auto-import on every Settings open when remote_machines_enabled is true (#2007).
  useEffect(() => {
    if (!remoteMachinesEnabled || !sendRaw || rexAutoImportAttemptedRef.current) return;
    rexAutoImportAttemptedRef.current = true;
    const requestId = `settings-import-rex-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    pendingRexImportReqIdRef.current = requestId;
    sendRaw({ type: "machines-action", requestId, action: "import_rex", params: { auto: true } });
  }, [remoteMachinesEnabled, sendRaw]);

  const categories = useMemo(() => {
    if (!data) return [];
    return buildSettingsCategories(data.keys);
  }, [data]);

  const activeCategory = useMemo(() => {
    if (categories.length === 0) return "";
    if (selectedCategory && categories.some((c) => c.name === selectedCategory)) {
      return selectedCategory;
    }
    return categories[0].name;
  }, [categories, selectedCategory]);

  const trimmedFilter = filter.trim();
  const isSearching = trimmedFilter.length > 0;

  const crossCategoryMatches = useMemo(() => {
    if (!data || !isSearching) return [] as SettingsKey[];
    return filterSettingsKeys(data.keys, trimmedFilter);
  }, [data, isSearching, trimmedFilter]);

  const matchCountsByCategory = useMemo(() => {
    const counts = new Map<string, number>();
    for (const k of crossCategoryMatches) {
      const group = k.group || "Other";
      counts.set(group, (counts.get(group) ?? 0) + 1);
    }
    return counts;
  }, [crossCategoryMatches]);

  const visibleKeys = useMemo(() => {
    if (!data) return [] as SettingsKey[];
    if (isSearching) {
      if (selectedCategory && selectedCategory !== ALL_CATEGORY_ID) {
        return crossCategoryMatches.filter((k) => (k.group || "Other") === selectedCategory);
      }
      return crossCategoryMatches;
    }
    const cat = categories.find((c) => c.name === activeCategory);
    return cat ? cat.keys : [];
  }, [data, isSearching, selectedCategory, crossCategoryMatches, categories, activeCategory]);

  const setDraftValue = (key: string, value: unknown) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => {
      if (!e[key]) return e;
      const next = { ...e };
      delete next[key];
      return next;
    });
  };

  const save = (def: SettingsKey) => {
    if (!(def.key in draft)) return;
    const raw = draft[def.key];
    // Toggle path passes booleans directly; text path parses
    let value: unknown;
    if (typeof raw === "boolean") value = raw;
    else {
      const parsed = parseTyped(String(raw), def);
      if (parsed.error) {
        log.warn("setting draft rejected", { key: def.key, error: parsed.error });
        setErrors((e) => ({ ...e, [def.key]: parsed.error! }));
        return;
      }
      value = parsed.value;
    }
    setSavingKey(def.key);
    armPending(def.key, "save", raw, true);
    sendCmd("settings-set", { scope, key: def.key, value });
  };

  const clearKey = (key: string) => {
    armPending(key, "clear");
    sendCmd("settings-set", { scope, key });
  };

  const handleCopyValue = async (def: SettingsKey) => {
    const text = getCopyableSettingValue(def, def.key in draft, draft[def.key]);
    const ok = await copyTextInBrowser(text);
    if (ok) {
      setCopiedKey(def.key);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
      notify(`Copied ${def.key} value`);
      log.debug("setting value copied", { key: def.key });
    } else {
      notify(`Failed to copy ${def.key} value`, "error");
    }
  };

  if (data?.error) return <div className="text-xs text-red-400 p-4">Settings load failed: {data.error}</div>;
  if (!data) return <div className="text-xs text-muted-foreground p-4 text-center">Loading settings…</div>;

  const rightHeaderLabel = isSearching
    ? selectedCategory && selectedCategory !== ALL_CATEGORY_ID
      ? `${selectedCategory} · "${trimmedFilter}"`
      : `All matches · "${trimmedFilter}"`
    : activeCategory;

  return (
    <div className="h-full flex flex-col min-w-0 overflow-hidden" data-testid="settings-panel">
      {/* Top toolbar: Scope switch + cross-category search */}
      <div className="p-2 border-b border-border flex items-center gap-1.5 min-w-0 shrink-0">
        <div className="flex rounded-md border border-border overflow-hidden text-[11px] shrink-0">
          <button
            className={cn(
              "px-2 py-1 transition-colors",
              scope === "project" ? "bg-accent text-foreground font-medium" : "text-muted-foreground hover:bg-accent/30",
            )}
            onClick={() => setScope("project")}
          >
            Project
          </button>
          <button
            className={cn(
              "px-2 py-1 transition-colors",
              scope === "global" ? "bg-accent text-foreground font-medium" : "text-muted-foreground hover:bg-accent/30",
            )}
            onClick={() => setScope("global")}
          >
            Global
          </button>
        </div>
        <div className="relative flex-1 min-w-0">
          <Search className="h-3 w-3 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            aria-label="Search all settings"
            className="w-full pl-6 pr-6 py-1 text-xs rounded bg-background border border-border outline-none focus:border-primary min-w-0"
            placeholder="Search all categories…"
            value={filter}
            onChange={(e) => {
              const next = e.target.value;
              setFilter(next);
              setGlobalOnlyHintKey(null);
              if (next.trim().length > 0) {
                setSelectedCategory(ALL_CATEGORY_ID);
              } else if (selectedCategory === ALL_CATEGORY_ID) {
                setSelectedCategory(categories[0]?.name ?? "");
              }
            }}
          />
          {filter && (
            <button
              type="button"
              aria-label="Clear search"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              onClick={() => {
                setFilter("");
                setGlobalOnlyHintKey(null);
                if (selectedCategory === ALL_CATEGORY_ID) {
                  setSelectedCategory(categories[0]?.name ?? "");
                }
              }}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Main split body: scrollable left category sidebar + right settings list */}
      <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
        <nav
          aria-label="Settings categories"
          data-testid="settings-category-sidebar"
          className="w-[104px] sm:w-[116px] shrink-0 border-r border-border overflow-y-auto py-1 bg-card/30"
        >
          {isSearching && (
            <button
              type="button"
              className={cn(
                "w-full flex items-center justify-between gap-1 px-2 py-1.5 text-left text-[11px] transition-colors border-l-2",
                selectedCategory === ALL_CATEGORY_ID || !selectedCategory
                  ? "bg-accent text-foreground font-medium border-primary"
                  : "text-muted-foreground hover:bg-accent/40 border-transparent",
              )}
              onClick={() => {
                setSelectedCategory(ALL_CATEGORY_ID);
                setGlobalOnlyHintKey(null);
              }}
            >
              <span className="truncate">All</span>
              <span className="text-[10px] opacity-80 shrink-0">{crossCategoryMatches.length}</span>
            </button>
          )}
          {categories.map((cat) => {
            const count = isSearching ? (matchCountsByCategory.get(cat.name) ?? 0) : cat.keys.length;
            const isActive = isSearching ? selectedCategory === cat.name : activeCategory === cat.name;
            const dimmed = isSearching && count === 0;
            return (
              <button
                key={cat.name}
                type="button"
                title={`${cat.name} (${count})`}
                className={cn(
                  "w-full flex items-center justify-between gap-1 px-2 py-1.5 text-left text-[11px] transition-colors border-l-2",
                  isActive
                    ? "bg-accent text-foreground font-medium border-primary"
                    : dimmed
                      ? "text-muted-foreground/70 hover:bg-accent/20 border-transparent"
                      : "text-muted-foreground hover:text-foreground hover:bg-accent/40 border-transparent",
                )}
                onClick={() => {
                  setSelectedCategory(cat.name);
                  setGlobalOnlyHintKey(null);
                }}
              >
                <span className="truncate">{cat.name}</span>
                <span className="text-[10px] opacity-80 shrink-0">{count}</span>
              </button>
            );
          })}
        </nav>

        <div className="flex-1 min-w-0 overflow-y-auto p-2 space-y-2" data-testid="settings-items-pane">
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground pb-1 border-b border-border/60 min-w-0">
            <span className="font-semibold text-foreground truncate">{rightHeaderLabel}</span>
            <span className="shrink-0">
              {visibleKeys.length} {visibleKeys.length === 1 ? "key" : "keys"} · {scope === "project" ? "Project" : "Global"}
            </span>
          </div>

          {data?.hostResources &&
            ((!isSearching && activeCategory === "Coms") ||
              (isSearching && visibleKeys.some((k) => HOST_RESOURCES_HINT_KEYS.has(k.key)))) && (
              <div
                data-testid="settings-host-resources-hint"
                className="px-2 py-1 rounded border border-border/70 bg-muted/30 text-[10px] text-muted-foreground"
              >
                Host: {data.hostResources.cpus} {data.hostResources.cpus === 1 ? "CPU" : "CPUs"} ·{" "}
                {data.hostResources.totalMemoryGb} GiB RAM
              </div>
            )}

          {visibleKeys.length === 0 && (
            <div className="text-xs text-muted-foreground py-6 text-center">No matching settings</div>
          )}

          {visibleKeys.map((def) => {
            const storedStr = displayValue(def.stored);
            const isSet = def.stored !== undefined;
            const draftVal = draft[def.key];
            const dirty =
              def.key in draft &&
              String(draftVal ?? "") !== storedStr &&
              !(typeof draftVal === "boolean" && def.stored === draftVal);
            const isBool = def.type === "bool" || def.type === "bool_enable";
            const isEnum = Array.isArray(def.enum) && def.enum.length > 0;
            const isJsonObject = def.type === "agent_overrides" || def.type === "tool_permissions";
            const isRemoteMachines = def.type === "remote_machines";
            const remoteSummary = isRemoteMachines
              ? formatRemoteMachinesSummary(def.stored !== undefined ? def.stored : def.effective)
              : null;
            // Strictly scope-aware boolean state: draft > stored > scope effective > default
            const effectiveBoolBase =
              def.stored !== undefined
                ? def.stored === true
                : scope === "project" && def.effective !== undefined
                  ? def.effective === true
                  : def.default === true;
            const boolEffective = typeof draftVal === "boolean" ? draftVal : effectiveBoolBase;
            const enumEffective =
              def.key in draft
                ? displayValue(draftVal)
                : def.stored !== undefined
                  ? displayValue(def.stored)
                  : scope === "project" && def.effective !== undefined
                    ? displayValue(def.effective)
                    : displayValue(def.default);
            const pickerCurrentValue = enumEffective.trim();
            const pickerOptions = isEnum
              ? null
              : resolveSettingsPickerOptions(def.key, pickerCurrentValue, {
                  scope,
                  keys: data.keys,
                  draft,
                  availableProviders: data.availableProviders,
                  availableModels: data.availableModels,
                  availableDecisionProviders: data.availableDecisionProviders,
                  availableDecisionModels: data.availableDecisionModels,
                });
            const isCustomPickerInput = Boolean(pickerOptions !== null && customInputKeys[def.key]);
            const isPicker = pickerOptions !== null && !customInputKeys[def.key];
            const badge = sourceBadgeMeta(def.source ?? (isSet ? (scope === "project" ? "P" : "G") : "D"));
            const showEffectiveUnion =
              scope === "project" &&
              def.type === "string_list" &&
              Array.isArray(def.effective) &&
              (def.source === "P+G" ||
                (isSet && JSON.stringify(def.effective) !== JSON.stringify(def.stored)));
            const globalOnlyBlocked = Boolean(def.globalOnly && scope === "project");
            const editBlocked = globalOnlyBlocked;
            const blockedTitle = globalOnlyBlocked
              ? "Global-only setting — switch to Global scope to edit"
              : undefined;
            const placeholderVal =
              storedStr ||
              (scope === "project" && def.effective !== undefined ? displayValue(def.effective) : displayValue(def.default)) ||
              "—";

            return (
              <div
                key={def.key}
                data-global-only-blocked={globalOnlyBlocked ? "true" : undefined}
                onClick={
                  globalOnlyBlocked
                    ? () => {
                        log.debug("global_only setting row clicked in project scope", { key: def.key });
                        setGlobalOnlyHintKey(def.key);
                      }
                    : undefined
                }
                className={cn(
                  "rounded-md border p-2 space-y-1.5 min-w-0",
                  editBlocked
                    ? "border-border/60 bg-muted/20 cursor-not-allowed"
                    : "border-border bg-background",
                )}
              >
                <div className={cn("flex items-start justify-between gap-1.5 min-w-0", editBlocked && "opacity-70")}>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                      <span
                        title={badge.title}
                        className={cn(
                          "inline-flex items-center justify-center px-1 py-0 text-[9px] font-mono font-semibold rounded border shrink-0",
                          badge.className,
                        )}
                      >
                        {badge.label}
                      </span>
                      <span
                        className={cn(
                          "text-xs font-mono font-medium break-all",
                          editBlocked ? "text-muted-foreground" : "text-foreground",
                        )}
                      >
                        {def.key}
                      </span>
                      {isSearching && (
                        <span className="text-[9px] px-1 py-0 rounded bg-muted text-muted-foreground shrink-0">
                          {def.group}
                        </span>
                      )}
                      {def.globalOnly && (
                        <span className="text-[9px] px-1 py-0 rounded bg-amber-500/15 text-amber-400 border border-amber-500/30 shrink-0">
                          global-only
                        </span>
                      )}
                    </div>
                    <div className="text-[10px] text-muted-foreground break-words mt-0.5">{def.description}</div>
                    {def.type === "agent_overrides" && (
                      <div className="text-[10px] text-muted-foreground/85 break-all mt-0.5 font-mono">
                        {`{"<agent>": {"provider"?: "...", "model"?: "...", "thinking"?: "off|minimal|low|medium|high|xhigh|max|null"}}`}
                      </div>
                    )}
                    {def.type === "tool_permissions" && (
                      <div className="text-[10px] text-muted-foreground/85 break-all mt-0.5 font-mono">
                        {`{"<tool-glob>": "allow|ask|deny", "fetch_content": {"*": "ask", "github.com": "allow"}}`}
                      </div>
                    )}
                    <div className="text-[10px] text-muted-foreground/85 mt-0.5 break-all">
                      default: {displayValue(def.default) || "—"}
                      {def.env && <> · env: <code>{def.env}</code></>}
                      {isSet && <> · <span className="text-primary">set ({scope})</span></>}
                      {showEffectiveUnion && Array.isArray(def.effective) && (
                        <>
                          {" "}·{" "}
                          <span data-testid={`effective-union-${def.key}`} className="text-cyan-400">
                            effective ({def.effective.length}): {displayValue(def.effective) || "(empty)"}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {/* Editor control + Copy button (full width row prevents overflow even in narrow drawers) */}
                <div className={cn("flex gap-1 min-w-0", isJsonObject || isRemoteMachines ? "items-start" : "items-center")}>
                  {isRemoteMachines && remoteSummary ? (
                    <div
                      data-testid={`remote-machines-setting-${def.key}`}
                      className="flex-1 min-w-0 rounded border border-border bg-muted/20 px-2 py-1.5 text-[11px] space-y-1"
                    >
                      <div className="font-mono text-foreground break-words">{remoteSummary.text}</div>
                      <div className="flex items-center justify-between flex-wrap gap-1.5 text-[10px] text-muted-foreground">
                        <span>
                          Manage, import from Rex &amp; edit via{" "}
                          {onOpenRemoteMachines ? (
                            <button
                              type="button"
                              data-testid="settings-open-remote-machines-btn"
                              className="underline font-medium text-primary hover:text-primary/80 cursor-pointer"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenRemoteMachines();
                              }}
                            >
                              Remote Machines panel
                            </button>
                          ) : (
                            <span className="font-medium text-foreground">Remote Machines panel</span>
                          )}{" "}
                          or <code>/coms-machines</code> in TUI
                        </span>
                      </div>
                    </div>
                  ) : isBool ? (
                    <button
                      type="button"
                      className={cn(
                        "flex-1 min-w-0 px-2 py-1 text-[11px] rounded border transition-colors text-left",
                        boolEffective
                          ? "bg-green-500/20 text-green-400 border-green-500/40"
                          : "bg-muted/40 text-muted-foreground border-border",
                        editBlocked && "opacity-50 cursor-not-allowed",
                      )}
                      onClick={(e) => {
                        if (globalOnlyBlocked) {
                          e.stopPropagation();
                          log.debug("global_only bool blocked in project scope", { key: def.key });
                          setGlobalOnlyHintKey(def.key);
                          return;
                        }
                        const nextBool = !boolEffective;
                        setDraftValue(def.key, nextBool);
                        armPending(def.key, "save", nextBool, true);
                        sendCmd("settings-set", { scope, key: def.key, value: nextBool });
                      }}
                      disabled={savingKey === def.key}
                      aria-disabled={editBlocked || savingKey === def.key}
                      title={blockedTitle}
                    >
                      {boolEffective ? "enabled" : "disabled"}
                    </button>
                  ) : isEnum ? (
                    <select
                      aria-label={def.key}
                      className={cn(
                        "flex-1 min-w-0 px-2 py-1 text-[11px] rounded bg-background border outline-none font-mono",
                        errors[def.key] ? "border-red-500" : dirty ? "border-primary" : "border-border",
                        editBlocked && "opacity-50 cursor-not-allowed text-muted-foreground",
                      )}
                      value={enumEffective}
                      onMouseDown={(e) => {
                        if (globalOnlyBlocked) {
                          e.preventDefault();
                          e.stopPropagation();
                          log.debug("global_only enum blocked in project scope", { key: def.key });
                          setGlobalOnlyHintKey(def.key);
                        }
                      }}
                      onClick={(e) => {
                        if (globalOnlyBlocked) {
                          e.stopPropagation();
                          setGlobalOnlyHintKey(def.key);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (globalOnlyBlocked && e.key !== "Tab" && e.key !== "Escape") {
                          e.preventDefault();
                          log.debug("global_only enum keydown blocked in project scope", { key: def.key });
                          setGlobalOnlyHintKey(def.key);
                        }
                      }}
                      onChange={(e) => {
                        if (globalOnlyBlocked) {
                          setGlobalOnlyHintKey(def.key);
                          return;
                        }
                        const nextVal = e.target.value;
                        if (!def.enum?.includes(nextVal)) return;
                        setDraftValue(def.key, nextVal);
                        armPending(def.key, "save", nextVal, true);
                        sendCmd("settings-set", { scope, key: def.key, value: nextVal });
                      }}
                      disabled={savingKey === def.key}
                      aria-disabled={editBlocked || savingKey === def.key}
                      title={blockedTitle}
                    >
                      {def.enum!.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  ) : isPicker ? (
                    <select
                      aria-label={def.key}
                      className={cn(
                        "flex-1 min-w-0 px-2 py-1 text-[11px] rounded bg-background border outline-none font-mono",
                        errors[def.key] ? "border-red-500" : dirty ? "border-primary" : "border-border",
                        editBlocked && "opacity-50 cursor-not-allowed text-muted-foreground",
                      )}
                      value={pickerCurrentValue}
                      onMouseDown={(e) => {
                        if (globalOnlyBlocked) {
                          e.preventDefault();
                          e.stopPropagation();
                          log.debug("global_only picker blocked in project scope", { key: def.key });
                          setGlobalOnlyHintKey(def.key);
                        }
                      }}
                      onClick={(e) => {
                        if (globalOnlyBlocked) {
                          e.stopPropagation();
                          setGlobalOnlyHintKey(def.key);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (globalOnlyBlocked && e.key !== "Tab" && e.key !== "Escape") {
                          e.preventDefault();
                          log.debug("global_only picker keydown blocked in project scope", { key: def.key });
                          setGlobalOnlyHintKey(def.key);
                        }
                      }}
                      onChange={(e) => {
                        if (globalOnlyBlocked) {
                          setGlobalOnlyHintKey(def.key);
                          return;
                        }
                        const nextVal = e.target.value;
                        if (nextVal === CUSTOM_PICKER_OPTION_VALUE) {
                          setCustomInputKeys((m) => ({ ...m, [def.key]: true }));
                          setDraftValue(def.key, pickerCurrentValue);
                          return;
                        }
                        if (nextVal === "") {
                          const pairedModelKey = PAIRED_MODEL_KEYS[def.key];
                          const pairedClearedKey =
                            pairedModelKey && pickerCurrentValue.trim() !== "" ? pairedModelKey : undefined;
                          setDraftValue(def.key, "");
                          if (pairedClearedKey) {
                            setDraftValue(pairedClearedKey, "");
                            log.debug("settings_picker_paired_model_cleared", {
                              key: def.key,
                              pairedModelKey: pairedClearedKey,
                              nextVal,
                            });
                          }
                          armPending(def.key, "clear", "", true, pairedClearedKey);
                          sendCmd("settings-set", { scope, key: def.key });
                          return;
                        }
                        const selectedOpt = pickerOptions!.find((o) => o.value === nextVal);
                        if (
                          selectedOpt?.impliedProvider &&
                          selectedOpt.modelValue !== undefined &&
                          PAIRED_PROVIDER_KEYS[def.key]
                        ) {
                          const pairedProviderKey = PAIRED_PROVIDER_KEYS[def.key];
                          setDraftValue(pairedProviderKey, selectedOpt.impliedProvider);
                          setDraftValue(def.key, selectedOpt.modelValue);
                          armPending(
                            pairedProviderKey,
                            "save",
                            selectedOpt.impliedProvider,
                            true,
                            undefined,
                            { key: def.key, value: selectedOpt.modelValue },
                          );
                          sendCmd("settings-set", { scope, key: pairedProviderKey, value: selectedOpt.impliedProvider });
                          return;
                        }
                        const pairedModelKey = PAIRED_MODEL_KEYS[def.key];
                        const pairedClearedKey =
                          pairedModelKey && nextVal.trim() !== pickerCurrentValue.trim() ? pairedModelKey : undefined;
                        setDraftValue(def.key, nextVal);
                        if (pairedClearedKey) {
                          setDraftValue(pairedClearedKey, "");
                          log.debug("settings_picker_paired_model_cleared", { key: def.key, pairedModelKey: pairedClearedKey, nextVal });
                        }
                        armPending(def.key, "save", nextVal, true, pairedClearedKey);
                        sendCmd("settings-set", { scope, key: def.key, value: nextVal });
                      }}
                      disabled={savingKey === def.key}
                      aria-disabled={editBlocked || savingKey === def.key}
                      title={blockedTitle}
                    >
                      {pickerOptions!.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  ) : isJsonObject ? (
                    <textarea
                      aria-label={def.key}
                      rows={3}
                      className={cn(
                        "flex-1 min-w-0 px-2 py-1 text-[11px] rounded bg-background border outline-none font-mono resize-y",
                        errors[def.key] ? "border-red-500" : dirty ? "border-primary" : "border-border",
                        editBlocked && "opacity-50 cursor-not-allowed text-muted-foreground",
                      )}
                      placeholder={placeholderVal}
                      value={def.key in draft ? displayValue(draftVal) : storedStr}
                      onClick={(e) => {
                        if (globalOnlyBlocked) {
                          e.stopPropagation();
                          log.debug("global_only textarea clicked in project scope", { key: def.key });
                          setGlobalOnlyHintKey(def.key);
                        }
                      }}
                      onChange={(e) => {
                        if (globalOnlyBlocked) {
                          setGlobalOnlyHintKey(def.key);
                          return;
                        }
                        setDraftValue(def.key, e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (globalOnlyBlocked) {
                          if (e.key !== "Tab" && e.key !== "Escape") {
                            log.debug("global_only textarea keydown blocked in project scope", { key: def.key });
                            setGlobalOnlyHintKey(def.key);
                          }
                          return;
                        }
                        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          save(def);
                        }
                      }}
                      readOnly={editBlocked}
                      aria-disabled={editBlocked}
                      title={blockedTitle}
                    />
                  ) : (
                    <input
                      aria-label={def.key}
                      className={cn(
                        "flex-1 min-w-0 px-2 py-1 text-[11px] rounded bg-background border outline-none font-mono",
                        errors[def.key] ? "border-red-500" : dirty ? "border-primary" : "border-border",
                        editBlocked && "opacity-50 cursor-not-allowed text-muted-foreground",
                      )}
                      placeholder={placeholderVal}
                      value={def.key in draft ? displayValue(draftVal) : storedStr}
                      onClick={(e) => {
                        if (globalOnlyBlocked) {
                          e.stopPropagation();
                          log.debug("global_only input clicked in project scope", { key: def.key });
                          setGlobalOnlyHintKey(def.key);
                        }
                      }}
                      onChange={(e) => {
                        if (globalOnlyBlocked) {
                          setGlobalOnlyHintKey(def.key);
                          return;
                        }
                        setDraftValue(def.key, e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (globalOnlyBlocked) {
                          if (e.key !== "Tab" && e.key !== "Escape") {
                            log.debug("global_only input keydown blocked in project scope", { key: def.key });
                            setGlobalOnlyHintKey(def.key);
                          }
                          return;
                        }
                        if (e.key === "Enter") save(def);
                      }}
                      readOnly={editBlocked}
                      aria-disabled={editBlocked}
                      title={blockedTitle}
                    />
                  )}
                  <button
                    type="button"
                    aria-label={`Copy ${def.key} value`}
                    title="Copy value"
                    className="shrink-0 p-1.5 rounded border border-border text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleCopyValue(def);
                    }}
                  >
                    {copiedKey === def.key ? (
                      <Check className="h-3 w-3 text-green-400" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </div>

                {globalOnlyBlocked && globalOnlyHintKey === def.key && (
                  <div
                    role="status"
                    data-testid={`global-only-warning-${def.key}`}
                    className="flex items-center justify-between flex-wrap gap-1.5 rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300 min-w-0"
                  >
                    <span className="break-words min-w-0">
                      Global-only setting — switch to Global scope to edit
                    </span>
                    <button
                      type="button"
                      className="shrink-0 underline font-medium text-amber-200 hover:text-amber-100 cursor-pointer"
                      onClick={(e) => {
                        e.stopPropagation();
                        setGlobalOnlyHintKey(null);
                        setScope("global");
                      }}
                    >
                      Switch to Global
                    </button>
                  </div>
                )}

                {!isBool && !isEnum && !isPicker && !isRemoteMachines && (dirty || errors[def.key] || isCustomPickerInput) && (
                  <div className="flex items-center gap-2 justify-end flex-wrap">
                    {errors[def.key] && <span className="text-[10px] text-red-400 break-words">{errors[def.key]}</span>}
                    {dirty && !errors[def.key] && !editBlocked && (
                      <button
                        type="button"
                        className="px-1.5 py-0.5 text-[10px] rounded bg-primary text-primary-foreground"
                        onClick={() => save(def)}
                      >
                        Save
                      </button>
                    )}
                    <button
                      type="button"
                      className="px-1.5 py-0.5 text-[10px] rounded bg-muted/50 hover:bg-muted text-muted-foreground"
                      onClick={() => {
                        setDraft((d) => { const n = { ...d }; delete n[def.key]; return n; });
                        setErrors((e) => { const n = { ...e }; delete n[def.key]; return n; });
                        if (isCustomPickerInput) {
                          setCustomInputKeys((m) => {
                            if (!m[def.key]) return m;
                            const n = { ...m };
                            delete n[def.key];
                            return n;
                          });
                        }
                      }}
                    >
                      {isCustomPickerInput && !dirty ? "Picker" : "Reset"}
                    </button>
                  </div>
                )}

                {isSet && !dirty && !editBlocked && !isRemoteMachines && (
                  <div className="text-right">
                    <button
                      type="button"
                      className="text-[10px] text-muted-foreground hover:text-red-400"
                      onClick={() => clearKey(def.key)}
                    >
                      clear
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          <div className="text-[10px] text-muted-foreground pt-1">
            Writes go through the live settings module (atomic file write) and apply on next session start or /reload — same semantics as /pi-config-settings.
          </div>
        </div>
      </div>
    </div>
  );
}
