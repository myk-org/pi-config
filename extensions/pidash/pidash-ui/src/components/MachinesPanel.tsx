import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Download, Pencil, Plus, RefreshCw, Server, Terminal } from "lucide-react";
import { cn } from "@/lib/utils";
import type {
  DiscoveredRexHostSummary,
  PeerPoolCapacitySummary,
  RemoteMachineLivePeer,
  RemoteMachineRexStatusSummary,
  RemoteMachineRexSyncResult,
  RemoteMachineSummary,
  RexDiscoverySummary,
  RexUserAction,
} from "@/types";
import { CopyButton } from "@/components/CopyButton";

interface Props {
  notify: (msg: string, level?: string) => void;
  sendRaw?: (data: object) => void;
  onMessage?: (handler: (data: any) => void) => () => void;
  activeRexBlock?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  focusSignal?: number;
}

interface EditMachineDraft {
  alias: string;
  host: string;
  port: string;
  user: string;
  maxPeers: string;
  identityFile: string;
  clearIdentityFile: boolean;
  enabled: boolean;
}

interface AddMachineDraft {
  alias: string;
  host: string;
  port: string;
  user: string;
  maxPeers: string;
  identityFile: string;
}

const DEFAULT_REX_IMPORT_MAX_PEERS = 2;
const MAX_REMOTE_MAX_PEERS = 128;

interface RexImportPromptHost {
  label: string;
  alias: string;
  host: string;
  port: number;
  user: string;
  maxPeers: string;
}

interface RexImportPromptState {
  hosts: RexImportPromptHost[];
  error: string | null;
}

const EMPTY_ADD_DRAFT: AddMachineDraft = {
  alias: "",
  host: "",
  port: "22",
  user: "",
  maxPeers: "4",
  identityFile: "",
};

function formatRexDiscoveryCopyText(discovery: RexDiscoverySummary | null): string {
  if (!discovery) return "No Rex host discovery data loaded.";
  if (!discovery.ok) return discovery.error ? `Rex discovery failed: ${discovery.error}` : "Rex discovery unavailable.";
  if (discovery.hosts.length === 0) return "No remote Rex hosts discovered.";
  return discovery.hosts
    .map((h) => {
      const status = h.alreadyConfigured ? `configured as ${h.matchedAlias ?? h.alias}` : "importable";
      const fromPart = h.from ? ` · from:${h.from}` : "";
      const srcPart = h.source ? ` · source:${h.source}` : "";
      return `${h.label} (${h.user}@${h.host}:${h.port}${fromPart}${srcPart}) — ${status}`;
    })
    .join("\n");
}

interface PeerLogState {
  loading: boolean;
  text: string | null;
  running: boolean | null;
  lastExit: number | null;
  error: string | null;
}

function buildMachineRexCommand(m: RemoteMachineSummary): string {
  if (typeof m.rexCommand === "string" && m.rexCommand.trim()) {
    return m.rexCommand.trim();
  }
  const target = m.rexTarget || `ssh://${m.user}@${m.host}${m.port === 22 ? "" : `:${m.port}`}`;
  return `rex -S ${target} run --focus=true -- /bin/sh -l`;
}

function formatCapMax(max: number): string {
  return max === 0 ? "∞" : String(max);
}

function formatPoolCapacityCopyText(pool: PeerPoolCapacitySummary): string {
  return [
    `Pool: ${pool.total.active}/${formatCapMax(pool.total.max)} active`,
    `Local: ${pool.local.active}/${formatCapMax(pool.local.max)}`,
    `Remote: ${pool.remote.active}/${pool.remote.max}`,
    `Placement preference: ${pool.placementPreference}`,
  ].join("\n");
}

function formatMachinesCopyText(
  machines: readonly RemoteMachineSummary[],
  podmanTargetImage?: string | null,
  poolCapacity?: PeerPoolCapacitySummary | null,
): string {
  const headerLines = [
    "Transport: rex",
    ...(poolCapacity ? [formatPoolCapacityCopyText(poolCapacity)] : []),
    ...(podmanTargetImage ? [`Target Podman image: ${podmanTargetImage}`] : []),
  ];
  if (machines.length === 0) return `${headerLines.join("\n")}\nNo remote machines configured.`;
  const rows = machines.map((m) => {
    const status = m.enabled ? "enabled" : "disabled";
    const img = m.imageStatus
      ? `, image=${m.imageStatus.syncState}${m.imageStatus.targetImage ? ` (${m.imageStatus.targetImage})` : ""}`
      : "";
    return `${m.alias} (${m.backend}, rex, ${status}, ${m.activePeers}/${m.maxPeers} peers${img}) — ${m.user}@${m.host}:${m.port}`;
  });
  return [...headerLines, ...rows].join("\n");
}

function formatUserActionCopyText(action: RexUserAction): string {
  const lines = [action.title, action.summary];
  if (action.steps.length > 0) {
    lines.push("Steps:");
    action.steps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
  }
  if (action.command) {
    lines.push(`Command: ${action.command}`);
  }
  return lines.join("\n");
}

function imageStateBadgeClass(state: string): string {
  if (state === "ready") return "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400";
  if (state === "missing") return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  if (state === "syncing") return "border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400";
  if (state === "error") return "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400";
  return "border-border bg-muted text-muted-foreground";
}

/**
 * Collapsible-by-default Remote Machines inventory backed by `GET /api/machines` and
 * `pi-ws-server` Rex-only `machines.*` RPCs (#1895, #1928, #1930).
 */
export function MachinesPanel({ notify, sendRaw, onMessage, activeRexBlock, open: controlledOpen, onOpenChange, focusSignal }: Props) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next);
    else setUncontrolledOpen(next);
  };
  const sectionRef = useRef<HTMLDivElement | null>(null);
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [rexImportSupported, setRexImportSupported] = useState(false);
  const [inRex, setInRex] = useState(false);
  const [machines, setMachines] = useState<RemoteMachineSummary[]>([]);
  const [rexDiscovery, setRexDiscovery] = useState<RexDiscoverySummary | null>(null);
  const [rexDiscoveryOpen, setRexDiscoveryOpen] = useState(false);
  const [rexDiscovering, setRexDiscovering] = useState(false);
  const [rexImporting, setRexImporting] = useState(false);
  const [rexImportPrompt, setRexImportPrompt] = useState<RexImportPromptState | null>(null);
  const [togglingAlias, setTogglingAlias] = useState<string | null>(null);
  const [enablePromptAlias, setEnablePromptAlias] = useState<string | null>(null);
  const [enableMaxPeersDraft, setEnableMaxPeersDraft] = useState<string>("");
  const [enablePromptError, setEnablePromptError] = useState<string | null>(null);
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [addDraft, setAddDraft] = useState<AddMachineDraft>(EMPTY_ADD_DRAFT);
  const [addSaving, setAddSaving] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [poolCapacity, setPoolCapacity] = useState<PeerPoolCapacitySummary | null>(null);
  const [podmanTargetImage, setPodmanTargetImage] = useState<string | null>(null);
  const [hubToken, setHubToken] = useState<string | null>(null);
  const [hubWsUrl, setHubWsUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncingAlias, setSyncingAlias] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [editingAlias, setEditingAlias] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditMachineDraft | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [rexStatusByAlias, setRexStatusByAlias] = useState<Record<string, RemoteMachineRexStatusSummary>>({});
  const [rexSyncResultByAlias, setRexSyncResultByAlias] = useState<Record<string, RemoteMachineRexSyncResult>>({});
  const [openUserActionByAlias, setOpenUserActionByAlias] = useState<Record<string, boolean>>({});
  const [pendingForceRestartByAlias, setPendingForceRestartByAlias] = useState<
    Record<string, { activePeers: string[]; summary: string } | undefined>
  >({});
  const [checkingRexAlias, setCheckingRexAlias] = useState<string | null>(null);
  const [syncingRexAlias, setSyncingRexAlias] = useState<string | null>(null);
  const [openPeerLogsKey, setOpenPeerLogsKey] = useState<string | null>(null);
  const [peerLogsByKey, setPeerLogsByKey] = useState<Record<string, PeerLogState>>({});
  const pendingReqsRef = useRef<Map<string, (res: any) => void>>(new Map());
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const autoImportedOnOpenRef = useRef(false);

  const loadMachines = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/machines", controller ? { signal: controller.signal } : undefined);
      if (seq !== loadSeqRef.current) return;
      if (!res.ok) {
        setError(`HTTP ${res.status}`);
        return;
      }
      const data = await res.json();
      if (seq !== loadSeqRef.current) return;
      setEnabled(typeof data?.enabled === "boolean" ? data.enabled : true);
      setRexImportSupported(data?.rexImportSupported === true);
      setInRex(data?.inRex === true);
      const list = Array.isArray(data?.machines) ? (data.machines as RemoteMachineSummary[]) : [];
      setMachines(list);
      if (data?.rexDiscovery && typeof data.rexDiscovery === "object") {
        setRexDiscovery(data.rexDiscovery as RexDiscoverySummary);
      }
      if (
        data?.local &&
        typeof data.local.active === "number" &&
        typeof data.local.max === "number" &&
        data?.remote &&
        typeof data.remote.active === "number" &&
        typeof data.remote.max === "number" &&
        data?.total &&
        typeof data.total.active === "number" &&
        typeof data.total.max === "number"
      ) {
        setPoolCapacity({
          local: { active: data.local.active, max: data.local.max },
          remote: { active: data.remote.active, max: data.remote.max },
          total: { active: data.total.active, max: data.total.max },
          placementPreference: data.placementPreference === "remote" ? "remote" : "local",
        });
      } else {
        setPoolCapacity(null);
      }
      setPodmanTargetImage(
        typeof data?.podmanTargetImage === "string" && data.podmanTargetImage.trim()
          ? data.podmanTargetImage.trim()
          : null,
      );
      setHubToken(typeof data?.hubToken === "string" && data.hubToken.trim() ? data.hubToken.trim() : null);
      setHubWsUrl(typeof data?.hubWsUrl === "string" && data.hubWsUrl.trim() ? data.hubWsUrl.trim() : null);
    } catch (err: any) {
      if (seq !== loadSeqRef.current || err?.name === "AbortError") return;
      setError("Failed to load machines");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const syncMachineImage = useCallback(
    async (alias: string) => {
      setSyncingAlias(alias);
      try {
        const res = await fetch("/api/machines/sync-image", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ alias }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          notify(data?.error || `Image sync failed (HTTP ${res.status})`, "error");
        } else {
          notify(`Synced ${data.targetImage} to ${alias} (${data.method})`);
        }
      } catch {
        notify(`Image sync request failed for ${alias}`, "error");
      } finally {
        setSyncingAlias(null);
        void loadMachines();
      }
    },
    [loadMachines, notify],
  );

  useEffect(() => {
    void loadMachines();
  }, [loadMachines]);

  useEffect(() => {
    if (!focusSignal) return;
    if (typeof sectionRef.current?.scrollIntoView === "function") {
      sectionRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    toggleBtnRef.current?.focus();
  }, [focusSignal]);

  useEffect(() => {
    if (!onMessage) return;
    return onMessage((ev: any) => {
      if (ev?.type === "machines-changed") {
        const pc = ev.poolCapacity;
        if (
          pc?.local &&
          typeof pc.local.active === "number" &&
          typeof pc.local.max === "number" &&
          pc?.remote &&
          typeof pc.remote.active === "number" &&
          typeof pc.remote.max === "number" &&
          pc?.total &&
          typeof pc.total.active === "number" &&
          typeof pc.total.max === "number"
        ) {
          setPoolCapacity({
            local: { active: pc.local.active, max: pc.local.max },
            remote: { active: pc.remote.active, max: pc.remote.max },
            total: { active: pc.total.active, max: pc.total.max },
            placementPreference: pc.placementPreference === "remote" ? "remote" : "local",
          });
        }
        void loadMachines();
        return;
      }
      if (ev?.type === "machines-rex-updated" && typeof ev.alias === "string") {
        if (ev.rexStatus && typeof ev.rexStatus === "object") {
          setRexStatusByAlias((prev) => ({
            ...prev,
            [ev.alias]: ev.rexStatus as RemoteMachineRexStatusSummary,
          }));
          if (ev.rexStatus.ok) {
            setPendingForceRestartByAlias((prev) => ({ ...prev, [ev.alias]: undefined }));
            if (!ev.syncResult) {
              setRexSyncResultByAlias((prev) => {
                if (!(ev.alias in prev)) return prev;
                const next = { ...prev };
                delete next[ev.alias];
                return next;
              });
            }
          }
        }
        if (ev.syncResult && typeof ev.syncResult === "object") {
          setRexSyncResultByAlias((prev) => ({
            ...prev,
            [ev.alias]: ev.syncResult as RemoteMachineRexSyncResult,
          }));
        }
        return;
      }
      if (ev?.type !== "machines-action-result" || typeof ev.requestId !== "string") return;
      const resolver = pendingReqsRef.current.get(ev.requestId);
      if (resolver) {
        pendingReqsRef.current.delete(ev.requestId);
        resolver(ev);
      }
    });
  }, [onMessage, loadMachines]);

  const callMachineAction = useCallback(
    (
      action: string,
      params: Record<string, unknown>,
      timeoutMs = 26_000,
    ): Promise<{ ok: boolean; data?: any; error?: string }> => {
      if (!sendRaw) {
        return Promise.resolve({ ok: false, error: "WebSocket channel unavailable" });
      }
      const requestId = `mach-${action}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingReqsRef.current.delete(requestId);
          resolve({ ok: false, error: "Timed out waiting for hub response" });
        }, timeoutMs);
        pendingReqsRef.current.set(requestId, (ev) => {
          clearTimeout(timer);
          resolve({ ok: ev?.ok === true, data: ev?.data, error: ev?.error });
        });
        sendRaw({ type: "machines-action", requestId, action, params });
      });
    },
    [sendRaw],
  );

  const discoverRexHosts = useCallback(async (): Promise<RexDiscoverySummary | null> => {
    if (!sendRaw) return null;
    setRexDiscovering(true);
    try {
      const res = await callMachineAction("discover_rex", {});
      if (res.ok && res.data && typeof res.data === "object") {
        const summary: RexDiscoverySummary = {
          ok: Boolean(res.data.ok),
          hosts: Array.isArray(res.data.hosts) ? (res.data.hosts as DiscoveredRexHostSummary[]) : [],
          importableCount: typeof res.data.importableCount === "number" ? res.data.importableCount : 0,
          ...(typeof res.data.usedFallback === "boolean" ? { usedFallback: res.data.usedFallback } : {}),
          ...(typeof res.data.error === "string" ? { error: res.data.error } : {}),
        };
        setRexDiscovery(summary);
        return summary;
      }
      const errSummary: RexDiscoverySummary = {
        ok: false,
        hosts: [],
        importableCount: 0,
        error: res.error || "Failed to discover Rex hosts",
      };
      setRexDiscovery(errSummary);
      return errSummary;
    } finally {
      setRexDiscovering(false);
    }
  }, [callMachineAction, sendRaw]);

  const importFromRex = useCallback(
    async (
      optsArg: {
        aliases?: string[];
        silentIfNone?: boolean;
        auto?: boolean;
        maxPeers?: number;
        maxPeersByAlias?: Record<string, number>;
      } = {},
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!sendRaw) return { ok: false, error: "Not connected" };
      setRexImporting(true);
      try {
        const params: Record<string, unknown> = {
          ...(optsArg.aliases ? { aliases: optsArg.aliases } : {}),
          ...(optsArg.auto ? { auto: true } : {}),
          ...(optsArg.maxPeers !== undefined ? { maxPeers: optsArg.maxPeers } : {}),
          ...(optsArg.maxPeersByAlias !== undefined ? { maxPeersByAlias: optsArg.maxPeersByAlias } : {}),
        };
        const res = await callMachineAction("import_rex", params);
        if (!res.ok || !res.data?.ok) {
          const errMsg = res.data?.error || res.error || "Rex import failed";
          if (!optsArg.silentIfNone) {
            notify(errMsg, "error");
          }
          return { ok: false, error: errMsg };
        }
        const imported = Array.isArray(res.data.imported) ? res.data.imported : [];
        const skipped = Array.isArray(res.data.skipped) ? res.data.skipped : [];
        if (imported.length > 0) {
          notify(
            `Imported ${imported.length} remote Rex machine${imported.length === 1 ? "" : "s"} (disabled) — click Enable to activate`,
          );
          void loadMachines();
          void discoverRexHosts();
        } else if (!optsArg.silentIfNone) {
          notify(
            skipped.length > 0
              ? `No new remote Rex machines to import (${skipped.length} already configured)`
              : "No remote Rex machines discovered",
          );
          void discoverRexHosts();
        }
        return { ok: true };
      } finally {
        setRexImporting(false);
      }
    },
    [callMachineAction, discoverRexHosts, loadMachines, notify, sendRaw],
  );

  const openSingleRexImportPrompt = (h: DiscoveredRexHostSummary) => {
    setRexImportPrompt({
      hosts: [
        {
          label: h.label,
          alias: h.alias,
          host: h.host,
          port: h.port,
          user: h.user,
          maxPeers: String(DEFAULT_REX_IMPORT_MAX_PEERS),
        },
      ],
      error: null,
    });
  };

  const openBulkRexImportPrompt = async () => {
    const disc = await discoverRexHosts();
    if (!disc) return;
    if (!disc.ok) {
      notify(disc.error || "Failed to discover Rex hosts", "error");
      return;
    }
    const seenAliases = new Set<string>();
    const importable = disc.hosts.filter((h) => {
      if (!h.importable) return false;
      const key = h.alias.trim().toLowerCase();
      if (seenAliases.has(key)) return false;
      seenAliases.add(key);
      return true;
    });
    if (importable.length === 0) {
      if (disc.hosts.length === 0) {
        notify("No remote Rex machines discovered");
      } else {
        const alreadyConfiguredCount = disc.hosts.filter((h) => h.alreadyConfigured).length;
        const otherSkippedCount = disc.hosts.length - alreadyConfiguredCount;
        const detail =
          alreadyConfiguredCount > 0 && otherSkippedCount > 0
            ? `${alreadyConfiguredCount} already configured, ${otherSkippedCount} skipped`
            : alreadyConfiguredCount > 0
              ? `${alreadyConfiguredCount} already configured`
              : `${otherSkippedCount} skipped`;
        notify(`No new remote Rex machines to import (${detail})`);
      }
      return;
    }
    setRexImportPrompt({
      hosts: importable.map((h) => ({
        label: h.label,
        alias: h.alias,
        host: h.host,
        port: h.port,
        user: h.user,
        maxPeers: String(DEFAULT_REX_IMPORT_MAX_PEERS),
      })),
      error: null,
    });
  };

  const submitRexImportPrompt = async () => {
    if (!rexImportPrompt) return;
    const maxPeersByAlias: Record<string, number> = {};
    const aliases: string[] = [];
    for (const h of rexImportPrompt.hosts) {
      const parsed = Number(h.maxPeers.trim());
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_REMOTE_MAX_PEERS) {
        setRexImportPrompt((prev) =>
          prev
            ? {
                ...prev,
                error: `Max peers for ${h.label} must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}.`,
              }
            : prev,
        );
        return;
      }
      maxPeersByAlias[h.alias] = parsed;
      aliases.push(h.label);
    }
    setRexImportPrompt((prev) => (prev ? { ...prev, error: null } : prev));
    const outcome = await importFromRex({
      aliases,
      maxPeersByAlias,
      silentIfNone: false,
    });
    if (outcome.ok) {
      setRexImportPrompt(null);
    } else {
      setRexImportPrompt((prev) =>
        prev ? { ...prev, error: outcome.error || "Rex import failed" } : prev,
      );
    }
  };

  // Auto-import remote-only Rex hosts (disabled by default) once per open when enabled.
  useEffect(() => {
    if (!open) {
      autoImportedOnOpenRef.current = false;
      return;
    }
    if (!enabled || !rexImportSupported || !sendRaw || autoImportedOnOpenRef.current) return;
    autoImportedOnOpenRef.current = true;
    void importFromRex({ silentIfNone: true, auto: true });
  }, [open, enabled, rexImportSupported, sendRaw, importFromRex]);

  const toggleMachineEnabled = async (m: RemoteMachineSummary) => {
    if (!sendRaw) return;
    const nextEnabled = !m.enabled;
    if (nextEnabled && m.rexImported === true && m.maxPeersConfirmed !== true) {
      if (editingAlias === m.alias) {
        setEditingAlias(null);
        setEditDraft(null);
        setEditError(null);
      }
      setEnablePromptAlias(m.alias);
      setEnableMaxPeersDraft(String(m.maxPeers));
      setEnablePromptError(null);
      return;
    }
    setTogglingAlias(m.alias);
    try {
      const res = await callMachineAction("machines_update", {
        alias: m.alias,
        enabled: nextEnabled,
      });
      if (!res.ok) {
        notify(res.error || `Failed to ${nextEnabled ? "enable" : "disable"} ${m.alias}`, "error");
        return;
      }
      notify(`${nextEnabled ? "Enabled" : "Disabled"} ${m.alias}`);
      void loadMachines();
    } finally {
      setTogglingAlias(null);
    }
  };

  const submitEnableWithMaxPeers = async (m: RemoteMachineSummary) => {
    if (!sendRaw) return;
    const parsedMaxPeers = Number(enableMaxPeersDraft.trim());
    if (!Number.isInteger(parsedMaxPeers) || parsedMaxPeers < 1 || parsedMaxPeers > MAX_REMOTE_MAX_PEERS) {
      setEnablePromptError(`Max peers must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}.`);
      return;
    }
    setTogglingAlias(m.alias);
    setEnablePromptError(null);
    try {
      const res = await callMachineAction("machines_update", {
        alias: m.alias,
        enabled: true,
        maxPeers: parsedMaxPeers,
      });
      if (!res.ok) {
        const msg = res.error || `Failed to enable ${m.alias}`;
        setEnablePromptError(msg);
        notify(msg, "error");
        return;
      }
      setEnablePromptAlias(null);
      setEnablePromptError(null);
      notify(`Enabled ${m.alias} (maxPeers=${parsedMaxPeers})`);
      void loadMachines();
    } finally {
      setTogglingAlias(null);
    }
  };

  const submitAddMachine = async () => {
    const alias = addDraft.alias.trim().toLowerCase();
    const host = addDraft.host.trim();
    const user = addDraft.user.trim();
    const parsedPort = Number(addDraft.port.trim());
    const parsedMaxPeers = Number(addDraft.maxPeers.trim());
    if (!alias) {
      setAddError("Alias is required.");
      return;
    }
    if (!host) {
      setAddError("Host is required.");
      return;
    }
    if (!user) {
      setAddError("SSH user is required.");
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setAddError("Port must be an integer between 1 and 65535.");
      return;
    }
    if (!Number.isInteger(parsedMaxPeers) || parsedMaxPeers < 1 || parsedMaxPeers > 128) {
      setAddError("Max peers must be an integer between 1 and 128.");
      return;
    }
    const identityFile = addDraft.identityFile.trim();
    setAddSaving(true);
    setAddError(null);
    try {
      const res = await callMachineAction("add", {
        alias,
        host,
        port: parsedPort,
        user,
        backend: "podman",
        maxPeers: parsedMaxPeers,
        ...(identityFile ? { identityFile } : {}),
      });
      if (!res.ok) {
        const msg = res.error || `Failed to add ${alias}`;
        setAddError(msg);
        notify(msg, "error");
        return;
      }
      setAddFormOpen(false);
      setAddDraft(EMPTY_ADD_DRAFT);
      setAddError(null);
      notify(`Added remote machine ${alias}`);
      void loadMachines();
    } finally {
      setAddSaving(false);
    }
  };

  const checkRexStatus = async (alias: string) => {
    setCheckingRexAlias(alias);
    try {
      const res = await callMachineAction("rex_status", { alias });
      if (!res.ok) {
        notify(res.error || `Rex status check failed for ${alias}`, "error");
        return;
      }
      const machineStatus = res.data?.machine as RemoteMachineRexStatusSummary | undefined;
      if (machineStatus) {
        setRexStatusByAlias((prev) => ({ ...prev, [alias]: machineStatus }));
        setRexSyncResultByAlias((prev) => {
          if (!(alias in prev)) return prev;
          const next = { ...prev };
          delete next[alias];
          return next;
        });
        notify(
          machineStatus.ok
            ? `Rex ready on both ends for ${alias}`
            : machineStatus.userAction?.reason === "local_outdated"
              ? `Local hub Rex is outdated for ${alias} — upgrade Rex on the local hub host`
              : machineStatus.versionMismatch
                ? `Rex version mismatch on ${alias} (local ${machineStatus.localNormalizedVersion ?? "?"} vs remote ${machineStatus.remoteNormalizedVersion ?? "?"})`
                : machineStatus.missing === "none"
                  ? `Could not reach ${alias}`
                  : `Rex missing (${machineStatus.missing}) for ${alias}`,
          machineStatus.ok ? "info" : "error",
        );
      }
    } finally {
      setCheckingRexAlias(null);
    }
  };

  const syncRex = async (alias: string, forceRestart = false) => {
    setSyncingRexAlias(alias);
    try {
      const res = await callMachineAction(
        "sync_rex",
        { alias, ...(forceRestart ? { forceRestart: true } : {}) },
        250_000,
      );
      if (!res.ok) {
        notify(res.error || `Rex sync failed for ${alias}`, "error");
        return;
      }
      const syncData = res.data as RemoteMachineRexSyncResult | undefined;
      if (!syncData) {
        notify(`Rex sync returned an empty response for ${alias}`, "error");
        return;
      }
      setRexSyncResultByAlias((prev) => ({ ...prev, [alias]: syncData }));
      if (syncData.rexStatus) {
        setRexStatusByAlias((prev) => ({ ...prev, [alias]: syncData.rexStatus! }));
      }
      if (syncData.status === "up_to_date") {
        setPendingForceRestartByAlias((prev) => ({ ...prev, [alias]: undefined }));
        notify(`Rex on ${alias} is already up to date (${syncData.localVersion ?? "matched"})`);
      } else if (syncData.status === "synced") {
        setPendingForceRestartByAlias((prev) => ({ ...prev, [alias]: undefined }));
        notify(
          `Synced Rex on ${alias} (${syncData.remoteVersionBefore ?? "?"} → ${syncData.remoteVersionAfter ?? "?"})`,
        );
      } else if (syncData.status === "restart_required" && syncData.reason === "active_peers") {
        setPendingForceRestartByAlias((prev) => ({
          ...prev,
          [alias]: {
            activePeers: Array.isArray(syncData.activePeers) ? syncData.activePeers : [],
            summary:
              syncData.userAction?.summary ||
              syncData.error ||
              "Active supervised peers are running on this machine.",
          },
        }));
        notify(
          `Active supervised peer(s) on ${alias} — stop peers or confirm Force Restart`,
          "warning",
        );
      } else {
        setPendingForceRestartByAlias((prev) => ({ ...prev, [alias]: undefined }));
        notify(
          syncData.userAction?.title || syncData.error || `Rex sync status: ${syncData.status}`,
          syncData.status === "failed" ? "error" : "warning",
        );
      }
    } finally {
      setSyncingRexAlias(null);
      void loadMachines();
    }
  };

  const loadPeerLogs = async (alias: string, peer: RemoteMachineLivePeer) => {
    if (!peer.rexBlockId) return;
    const key = `${alias}::${peer.project}::${peer.name}`;
    if (openPeerLogsKey === key) {
      setOpenPeerLogsKey(null);
      return;
    }
    setOpenPeerLogsKey(key);
    setPeerLogsByKey((prev) => ({
      ...prev,
      [key]: {
        loading: true,
        text: prev[key]?.text ?? peer.scrollbackTail ?? null,
        running: prev[key]?.running ?? peer.exitStatus?.running ?? null,
        lastExit: prev[key]?.lastExit ?? peer.exitStatus?.lastExit ?? null,
        error: null,
      },
    }));
    const res = await callMachineAction("peer_logs", { alias, blockId: peer.rexBlockId });
    if (!res.ok) {
      setPeerLogsByKey((prev) => ({
        ...prev,
        [key]: { loading: false, text: null, running: null, lastExit: null, error: res.error || "Failed to fetch Rex logs" },
      }));
      return;
    }
    const capture = res.data?.capture;
    const proc = res.data?.process;
    setPeerLogsByKey((prev) => ({
      ...prev,
      [key]: {
        loading: false,
        text: capture?.ok ? String(capture.text ?? "") : null,
        running: proc?.ok ? Boolean(proc.running) : null,
        lastExit: proc?.ok && typeof proc.lastExit === "number" ? proc.lastExit : null,
        error: !capture?.ok ? capture?.error || "Rex capture failed" : !proc?.ok ? proc?.error || null : null,
      },
    }));
  };

  const triggerRexAttach = async (alias: string, peer: RemoteMachineLivePeer, preferMode: "split" | "window") => {
    const res = await callMachineAction("attach", {
      alias,
      containerName: peer.container ?? undefined,
      preferMode,
      ...(activeRexBlock ? { rexBlock: activeRexBlock } : {}),
      execute: true,
    });
    if (res.ok && res.data?.ok) {
      notify(`Opened Rex ${preferMode} for ${peer.name} on ${alias}`);
    } else {
      notify(res.data?.error || res.error || `Rex attach failed for ${peer.name}`, "error");
    }
  };

  const startEditMachine = (m: RemoteMachineSummary) => {
    if (enablePromptAlias === m.alias) {
      setEnablePromptAlias(null);
      setEnablePromptError(null);
    }
    setEditingAlias(m.alias);
    setEditError(null);
    setEditDraft({
      alias: m.alias,
      host: m.host,
      port: String(m.port),
      user: m.user,
      maxPeers: String(m.maxPeers),
      identityFile: m.identityFile ?? "",
      clearIdentityFile: false,
      enabled: m.enabled,
    });
  };

  const cancelEditMachine = () => {
    setEditingAlias(null);
    setEditDraft(null);
    setEditError(null);
  };

  const submitEditMachine = async (m: RemoteMachineSummary) => {
    if (!editDraft) return;
    const nextAlias = editDraft.alias.trim();
    const host = editDraft.host.trim();
    const user = editDraft.user.trim();
    const parsedPort = Number(editDraft.port.trim());
    const parsedMaxPeers = Number(editDraft.maxPeers.trim());
    if (!nextAlias) {
      setEditError("Alias is required.");
      return;
    }
    if (!host) {
      setEditError("Host is required.");
      return;
    }
    if (!user) {
      setEditError("SSH user is required.");
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setEditError("Port must be an integer between 1 and 65535.");
      return;
    }
    if (!Number.isInteger(parsedMaxPeers) || parsedMaxPeers < 1 || parsedMaxPeers > 128) {
      setEditError("Max peers must be an integer between 1 and 128.");
      return;
    }

    const trimmedIdentity = editDraft.identityFile.trim();
    const originalIdentity = m.identityFile ?? "";
    const identityUpdate = editDraft.clearIdentityFile
      ? { identityFile: "" }
      : trimmedIdentity !== originalIdentity
        ? { identityFile: trimmedIdentity }
        : {};
    const params: Record<string, unknown> = {
      alias: m.alias,
      ...(nextAlias !== m.alias ? { nextAlias } : {}),
      host,
      port: parsedPort,
      user,
      maxPeers: parsedMaxPeers,
      enabled: editDraft.enabled,
      ...identityUpdate,
    };

    setEditSaving(true);
    setEditError(null);
    try {
      const res = await callMachineAction("machines_update", params);
      if (!res.ok) {
        const msg = res.error || `Failed to update ${m.alias}`;
        setEditError(msg);
        notify(msg, "error");
        return;
      }
      const updated = res.data?.machine as RemoteMachineSummary | undefined;
      const pc = res.data?.poolCapacity;
      if (
        pc?.local &&
        typeof pc.local.active === "number" &&
        typeof pc.local.max === "number" &&
        pc?.remote &&
        typeof pc.remote.active === "number" &&
        typeof pc.remote.max === "number" &&
        pc?.total &&
        typeof pc.total.active === "number" &&
        typeof pc.total.max === "number"
      ) {
        setPoolCapacity({
          local: { active: pc.local.active, max: pc.local.max },
          remote: { active: pc.remote.active, max: pc.remote.max },
          total: { active: pc.total.active, max: pc.total.max },
          placementPreference: pc.placementPreference === "remote" ? "remote" : "local",
        });
      }
      cancelEditMachine();
      const targetName = updated?.alias ?? nextAlias;
      const syncInfo = res.data?.sync;
      if (syncInfo?.attempted && syncInfo.ok) {
        notify(`Updated ${targetName} and synced remote config via Rex`);
      } else if (syncInfo?.attempted && !syncInfo.ok) {
        notify(`Updated ${targetName}, but Rex config re-sync failed: ${syncInfo.error || "unknown error"}`, "warning");
      } else {
        notify(`Updated ${targetName}`);
      }
      void loadMachines();
    } finally {
      setEditSaving(false);
    }
  };

  const totalActivePeers = machines.reduce((sum, m) => sum + (m.activePeers || 0), 0);

  return (
    <div
      ref={sectionRef}
      data-testid="remote-machines-section"
      className="border-t border-border bg-card/40 shrink-0 min-w-0"
    >
      <div className="px-2.5 py-1.5 flex items-center gap-1.5 min-w-0">
        <button
          ref={toggleBtnRef}
          type="button"
          data-testid="remote-machines-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex items-center gap-1 flex-1 min-w-0 text-left text-[11px] font-medium text-foreground hover:text-primary transition-colors"
        >
          {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <Server className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="truncate">Remote Machines</span>
          <span
            data-testid="remote-machines-backend-badge"
            className="px-1 py-0 rounded border border-cyan-500/40 bg-cyan-500/10 text-[9px] text-cyan-700 dark:text-cyan-300 shrink-0"
          >
            rex
          </span>
          {!enabled && (
            <span className="px-1 py-0 rounded border border-border bg-muted text-[9px] text-muted-foreground shrink-0">
              off
            </span>
          )}
          <span className="text-[10px] text-muted-foreground shrink-0">
            ({machines.length}
            {poolCapacity
              ? ` · pool ${poolCapacity.total.active}/${formatCapMax(poolCapacity.total.max)} · ${poolCapacity.placementPreference}`
              : totalActivePeers > 0
                ? ` · ${totalActivePeers} active`
                : ""}
            )
          </span>
        </button>
        <CopyButton
          text={formatMachinesCopyText(machines, podmanTargetImage, poolCapacity)}
          label="Copy"
          title="Copy remote machines summary"
          onCopied={() => notify("Copied remote machines summary")}
        />
        <button
          type="button"
          title="Refresh remote machines"
          aria-label="Refresh remote machines"
          disabled={loading}
          onClick={() => void loadMachines()}
          className="p-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 disabled:opacity-50"
        >
          <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} />
        </button>
      </div>

      {open && (
        <div className="px-2.5 pb-2 space-y-1.5 max-h-80 overflow-y-auto min-w-0">
          {error && <div className="text-[10px] text-red-400">{error}</div>}
          {!enabled && (
            <div
              data-testid="remote-machines-disabled-hint"
              className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10px] text-amber-700 dark:text-amber-300"
            >
              Remote machine pool is disabled. Enable <code>remote_machines_enabled</code> in Settings → Hub &amp; Remote Machines (or <code>PI_REMOTE_MACHINES_ENABLED=1</code>). Requires <code>rex server</code> on both the local hub and remote machines.
            </div>
          )}

          {poolCapacity && (
            <div
              data-testid="remote-pool-capacity-box"
              className="rounded border border-border bg-card/80 p-1.5 text-[10px] space-y-1 min-w-0"
            >
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <span className="font-medium text-foreground">Peer Pool Capacity</span>
                <div className="flex items-center gap-1 shrink-0">
                  <span
                    data-testid="remote-pool-placement-badge"
                    className="px-1 py-0 rounded border border-border bg-muted/60 text-[9px] text-foreground"
                    title="Default coms_peer_spawn placement preference (tune coms_peer_placement_preference in Settings)"
                  >
                    pref: {poolCapacity.placementPreference}
                  </span>
                  <CopyButton
                    text={formatPoolCapacityCopyText(poolCapacity)}
                    label="Copy"
                    title="Copy combined peer pool capacity summary"
                    onCopied={() => notify("Copied peer pool capacity summary")}
                  />
                </div>
              </div>
              <div
                data-testid="remote-pool-capacity-values"
                className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[9.5px] text-muted-foreground font-mono"
              >
                <span>
                  total {poolCapacity.total.active}/{formatCapMax(poolCapacity.total.max)}
                </span>
                <span>
                  local {poolCapacity.local.active}/{formatCapMax(poolCapacity.local.max)}
                </span>
                <span>
                  remote {poolCapacity.remote.active}/{poolCapacity.remote.max}
                </span>
              </div>
            </div>
          )}

          {podmanTargetImage && (
            <div
              data-testid="remote-podman-target-image-box"
              className="rounded border border-border bg-card/80 p-1.5 text-[10px] space-y-1 min-w-0"
            >
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <span className="font-medium text-foreground">Target Podman Image</span>
                <CopyButton
                  text={podmanTargetImage}
                  label="Copy tag"
                  title="Copy content-hashed target Podman image tag"
                  onCopied={() => notify("Copied target Podman image tag")}
                />
              </div>
              <div
                data-testid="remote-podman-target-image-value"
                className="font-mono text-[9.5px] text-muted-foreground break-all select-all"
              >
                {podmanTargetImage}
              </div>
            </div>
          )}

          {hubToken && (
            <div
              data-testid="remote-hub-token-box"
              className="rounded border border-border bg-card/80 p-1.5 text-[10px] space-y-1 min-w-0"
            >
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <span className="font-medium text-foreground truncate">Hub Token (pi_ws_hub_token)</span>
                <CopyButton
                  text={hubToken}
                  label="Copy token"
                  title="Copy reusable pi_ws_hub_token"
                  onCopied={() => notify("Copied hub token")}
                />
              </div>
              <div
                data-testid="remote-hub-token-value"
                className="font-mono text-[9.5px] text-muted-foreground break-all select-all"
              >
                {hubToken}
              </div>
              {hubWsUrl && (
                <div className="flex items-center justify-between gap-1.5 text-[9.5px] text-muted-foreground min-w-0">
                  <span className="font-mono truncate" title={hubWsUrl}>
                    {hubWsUrl}
                  </span>
                  <CopyButton
                    text={hubWsUrl}
                    label="Copy URL"
                    title="Copy hub WebSocket URL"
                    onCopied={() => notify("Copied hub WebSocket URL")}
                  />
                </div>
              )}
            </div>
          )}

          {enabled && sendRaw && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                data-testid="remote-machines-add-btn"
                onClick={() => {
                  setAddFormOpen((prev) => !prev);
                  setAddError(null);
                }}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-primary/40 bg-primary/10 hover:bg-primary/20 text-[9.5px] font-medium text-primary"
              >
                <Plus className="h-2.5 w-2.5" />
                <span>{addFormOpen ? "Close Add" : "+ Add machine"}</span>
              </button>
              <button
                type="button"
                data-testid="remote-machines-import-rex-btn"
                disabled={rexImporting || rexDiscovering}
                onClick={() => void openBulkRexImportPrompt()}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 text-[9.5px] font-medium text-cyan-700 dark:text-cyan-300 disabled:opacity-50"
                title="Discover & import remote Rex hosts (disabled by default)"
              >
                <Download className={cn("h-2.5 w-2.5", (rexImporting || rexDiscovering) && "animate-bounce")} />
                <span>{rexImporting ? "Importing…" : rexDiscovering ? "Scanning…" : "Import from Rex"}</span>
              </button>
            </div>
          )}

          {enabled && sendRaw && rexImportPrompt && (
            <form
              data-testid="rex-import-max-peers-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitRexImportPrompt();
              }}
              className="rounded border border-cyan-500/40 bg-cyan-500/5 p-1.5 space-y-1.5 text-[9.5px] min-w-0"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="font-medium text-foreground">
                  Import from Rex — set max peers ({rexImportPrompt.hosts.length} host
                  {rexImportPrompt.hosts.length === 1 ? "" : "s"})
                </span>
                <span className="text-[9px] text-muted-foreground">1–{MAX_REMOTE_MAX_PEERS}</span>
              </div>
              <div className="space-y-1">
                {rexImportPrompt.hosts.map((h) => (
                  <label
                    key={h.alias}
                    className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background/70 px-1.5 py-1 min-w-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground truncate">{h.label}</div>
                      <div className="font-mono text-[9px] text-muted-foreground truncate">
                        {h.user}@{h.host}:{h.port}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="text-[9px] text-muted-foreground">Max peers</span>
                      <input
                        type="number"
                        aria-label={`Max peers for ${h.label}`}
                        data-testid={`rex-import-max-peers-input-${h.alias}`}
                        min={1}
                        max={MAX_REMOTE_MAX_PEERS}
                        value={h.maxPeers}
                        onChange={(e) => {
                          const val = e.target.value;
                          setRexImportPrompt((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  error: null,
                                  hosts: prev.hosts.map((item) =>
                                    item.alias === h.alias ? { ...item, maxPeers: val } : item,
                                  ),
                                }
                              : prev,
                          );
                        }}
                        className="w-16 px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                      />
                    </div>
                  </label>
                ))}
              </div>
              {rexImportPrompt.error && (
                <div
                  data-testid="rex-import-max-peers-error"
                  className="rounded border border-red-500/40 bg-red-500/10 p-1.5 text-red-600 dark:text-red-300 flex items-start justify-between gap-1.5 min-w-0"
                >
                  <span className="whitespace-pre-wrap break-words flex-1">{rexImportPrompt.error}</span>
                  <CopyButton
                    text={rexImportPrompt.error}
                    label="Copy"
                    title="Copy Rex import error"
                    onCopied={() => notify("Copied Rex import error")}
                  />
                </div>
              )}
              <div className="flex items-center justify-end gap-1">
                <button
                  type="button"
                  data-testid="rex-import-max-peers-cancel-btn"
                  disabled={rexImporting}
                  onClick={() => setRexImportPrompt(null)}
                  className="px-2 py-0.5 rounded border border-border bg-background hover:bg-muted text-foreground disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  data-testid="rex-import-max-peers-submit-btn"
                  disabled={rexImporting}
                  className="px-2 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-700 dark:text-cyan-300 font-medium disabled:opacity-50"
                >
                  {rexImporting ? "Importing…" : "Import"}
                </button>
              </div>
            </form>
          )}

          {enabled && sendRaw && addFormOpen && (
            <form
              data-testid="remote-machine-add-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitAddMachine();
              }}
              className="rounded border border-border bg-muted/25 p-1.5 space-y-1.5 text-[9.5px] min-w-0"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="font-medium text-foreground">Add Remote Machine</span>
                <span className="text-[9px] text-muted-foreground">🐳 podman · rex</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <label className="space-y-0.5 min-w-0">
                  <span className="text-muted-foreground block">Alias</span>
                  <input
                    type="text"
                    aria-label="New machine alias"
                    data-testid="add-machine-alias"
                    placeholder="e.g. gpu-box"
                    value={addDraft.alias}
                    onChange={(e) => setAddDraft((prev) => ({ ...prev, alias: e.target.value }))}
                    className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                  />
                </label>
                <label className="space-y-0.5 min-w-0">
                  <span className="text-muted-foreground block">Host</span>
                  <input
                    type="text"
                    aria-label="New machine host"
                    data-testid="add-machine-host"
                    placeholder="e.g. 100.64.0.12"
                    value={addDraft.host}
                    onChange={(e) => setAddDraft((prev) => ({ ...prev, host: e.target.value }))}
                    className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                  />
                </label>
                <label className="space-y-0.5 min-w-0">
                  <span className="text-muted-foreground block">Port</span>
                  <input
                    type="number"
                    aria-label="New machine port"
                    data-testid="add-machine-port"
                    min={1}
                    max={65535}
                    value={addDraft.port}
                    onChange={(e) => setAddDraft((prev) => ({ ...prev, port: e.target.value }))}
                    className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                  />
                </label>
                <label className="space-y-0.5 min-w-0">
                  <span className="text-muted-foreground block">SSH User</span>
                  <input
                    type="text"
                    aria-label="New machine SSH user"
                    data-testid="add-machine-user"
                    placeholder="e.g. alice"
                    value={addDraft.user}
                    onChange={(e) => setAddDraft((prev) => ({ ...prev, user: e.target.value }))}
                    className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                  />
                </label>
                <label className="space-y-0.5 min-w-0">
                  <span className="text-muted-foreground block">Max Peers</span>
                  <input
                    type="number"
                    aria-label="New machine max peers"
                    data-testid="add-machine-max-peers"
                    min={1}
                    max={128}
                    value={addDraft.maxPeers}
                    onChange={(e) => setAddDraft((prev) => ({ ...prev, maxPeers: e.target.value }))}
                    className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                  />
                </label>
                <label className="space-y-0.5 min-w-0">
                  <span className="text-muted-foreground block">Identity File (optional)</span>
                  <input
                    type="text"
                    aria-label="New machine identity file"
                    data-testid="add-machine-identity-file"
                    placeholder="ssh-agent / default"
                    value={addDraft.identityFile}
                    onChange={(e) => setAddDraft((prev) => ({ ...prev, identityFile: e.target.value }))}
                    className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                  />
                </label>
              </div>
              {addError && (
                <div
                  data-testid="remote-machine-add-error"
                  className="rounded border border-red-500/40 bg-red-500/10 p-1.5 text-red-600 dark:text-red-300 space-y-1 min-w-0"
                >
                  <div className="flex items-start justify-between gap-1.5 min-w-0">
                    <span className="whitespace-pre-wrap break-words flex-1">{addError}</span>
                    <CopyButton
                      text={addError}
                      label="Copy"
                      title="Copy add machine error"
                      onCopied={() => notify("Copied add error")}
                    />
                  </div>
                </div>
              )}
              <div className="flex items-center justify-end gap-1">
                <button
                  type="button"
                  data-testid="add-machine-cancel-btn"
                  disabled={addSaving}
                  onClick={() => {
                    setAddFormOpen(false);
                    setAddError(null);
                  }}
                  className="px-2 py-0.5 rounded border border-border bg-background hover:bg-muted text-foreground disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  data-testid="add-machine-submit-btn"
                  disabled={addSaving}
                  className="px-2 py-0.5 rounded border border-primary/40 bg-primary/15 hover:bg-primary/25 text-primary font-medium disabled:opacity-50"
                >
                  {addSaving ? "Adding…" : "Add"}
                </button>
              </div>
            </form>
          )}

          {(rexDiscovery || (enabled && sendRaw)) && (
            <div
              data-testid="rex-discovery-section"
              className="rounded border border-border bg-card/80 text-[10px] min-w-0"
            >
              <div className="flex items-center justify-between gap-1 px-1.5 py-1 min-w-0">
                <button
                  type="button"
                  data-testid="rex-discovery-toggle"
                  aria-expanded={rexDiscoveryOpen}
                  onClick={() => {
                    const next = !rexDiscoveryOpen;
                    setRexDiscoveryOpen(next);
                    if (next && !rexDiscovery && sendRaw) {
                      void discoverRexHosts();
                    }
                  }}
                  className="flex items-center gap-1 flex-1 min-w-0 text-left font-medium text-foreground hover:text-primary"
                >
                  {rexDiscoveryOpen ? (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0" />
                  )}
                  <span className="truncate">
                    Rex Discovery
                    {rexDiscovery
                      ? ` (${rexDiscovery.importableCount} importable / ${rexDiscovery.hosts.length} remote)`
                      : ""}
                  </span>
                </button>
                <div className="flex items-center gap-1 shrink-0">
                  <CopyButton
                    text={formatRexDiscoveryCopyText(rexDiscovery)}
                    label="Copy"
                    title="Copy discovered Rex hosts summary"
                    onCopied={() => notify("Copied Rex discovery summary")}
                  />
                  {sendRaw && (
                    <button
                      type="button"
                      data-testid="rex-discovery-scan-btn"
                      disabled={rexDiscovering}
                      onClick={() => void discoverRexHosts()}
                      className="p-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 disabled:opacity-50"
                      title="Scan Rex remote hosts"
                      aria-label="Scan Rex remote hosts"
                    >
                      <RefreshCw className={cn("h-2.5 w-2.5", rexDiscovering && "animate-spin")} />
                    </button>
                  )}
                </div>
              </div>
              {rexDiscoveryOpen && (
                <div className="px-2 pb-1.5 pt-1 border-t border-border/60 space-y-1 text-[9.5px] min-w-0">
                  {rexDiscovering && <div className="text-muted-foreground">Scanning remote Rex hosts…</div>}
                  {!rexDiscovering && rexDiscovery && !rexDiscovery.ok && (
                    <div className="text-amber-700 dark:text-amber-300 break-words whitespace-pre-wrap">
                      {rexDiscovery.error || "Rex host discovery unavailable."}
                    </div>
                  )}
                  {!rexDiscovering && rexDiscovery?.ok && rexDiscovery.hosts.length === 0 && (
                    <div className="text-muted-foreground">No remote Rex hosts discovered.</div>
                  )}
                  {!rexDiscovering &&
                    rexDiscovery?.ok &&
                    rexDiscovery.hosts.map((h) => (
                      <div
                        key={`${h.label}-${h.host}-${h.port}`}
                        data-testid={`rex-discovery-row-${h.label}`}
                        className="rounded border border-border/60 bg-background/60 p-1 space-y-0.5 min-w-0"
                      >
                        <div className="flex items-center justify-between gap-1 flex-wrap min-w-0">
                          <span className="font-medium text-foreground break-all">{h.label}</span>
                          <div className="flex items-center gap-1 shrink-0">
                            {h.from && (
                              <span className="px-1 py-0 rounded border border-border bg-muted/50 text-[8.5px] text-muted-foreground">
                                {h.from}
                              </span>
                            )}
                            <span
                              className={cn(
                                "px-1 py-0 rounded border text-[8.5px]",
                                h.alreadyConfigured
                                  ? "border-border bg-muted text-muted-foreground"
                                  : "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
                              )}
                            >
                              {h.alreadyConfigured ? `configured (${h.matchedAlias ?? h.alias})` : "importable"}
                            </span>
                            {enabled && sendRaw && h.importable && (
                              <button
                                type="button"
                                data-testid={`rex-discovery-import-btn-${h.label}`}
                                disabled={rexImporting}
                                onClick={() => openSingleRexImportPrompt(h)}
                                className="px-1 py-0 rounded border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 text-[8.5px] font-medium text-cyan-700 dark:text-cyan-300 disabled:opacity-50"
                              >
                                Import
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="font-mono text-[9px] text-muted-foreground break-all">
                          {h.user}@{h.host}:{h.port}
                          {h.source ? ` · ${h.source}` : ""}
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {!error && machines.length === 0 && (
            <div className="text-[10px] text-muted-foreground py-1">
              No remote machines configured. Use <strong>+ Add machine</strong>, <strong>Import from Rex</strong>, or <code>/coms-machines</code> in Pi TUI (requires Rex on both ends).
            </div>
          )}

          {machines.map((m) => {
            const rexStatus = rexStatusByAlias[m.alias] ?? m.rexStatus ?? null;
            const syncResult = rexStatus?.ok ? null : (rexSyncResultByAlias[m.alias] ?? null);
            const versionMismatch = Boolean(rexStatus ? rexStatus.versionMismatch : m.versionMismatch);
            const channel = rexStatus?.channel ?? m.channel ?? syncResult?.channel;
            const userAction = rexStatus?.ok
              ? null
              : (syncResult?.userAction ?? rexStatus?.userAction ?? m.userAction ?? null);
            const isLocalOutdated =
              !rexStatus?.ok &&
              (userAction?.reason === "local_outdated" || syncResult?.reason === "local_outdated");
            const userActionOpen = openUserActionByAlias[m.alias] === true;
            const forceRestartPrompt = pendingForceRestartByAlias[m.alias];
            const livePeers = Array.isArray(m.livePeers) ? m.livePeers : [];
            return (
              <div
                key={m.alias}
                data-testid="remote-machine-card"
                data-machine-alias={m.alias}
                className="rounded border border-border bg-card p-1.5 text-[10px] space-y-1 min-w-0"
              >
                <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full shrink-0",
                      m.enabled ? "bg-green-500" : "bg-muted-foreground/50",
                    )}
                    title={m.enabled ? "Enabled" : "Disabled"}
                  />
                  <span className="font-medium text-foreground truncate flex-1">{m.alias}</span>
                  {(versionMismatch || isLocalOutdated) && (
                    <span
                      data-testid={`rex-mismatch-badge-${m.alias}`}
                      className="inline-flex items-center gap-0.5 px-1 py-0 rounded border border-amber-500/40 bg-amber-500/15 text-[9px] text-amber-700 dark:text-amber-300 shrink-0"
                      title={
                        isLocalOutdated
                          ? "Remote Rex API revision is newer than the local hub host supports — upgrade Rex on the local hub host"
                          : rexStatus?.localNormalizedVersion && rexStatus?.remoteNormalizedVersion
                            ? `Local Rex ${rexStatus.localNormalizedVersion} vs remote ${rexStatus.remoteNormalizedVersion}`
                            : "Rex version mismatch"
                      }
                    >
                      <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                      <span>
                        {isLocalOutdated ? "Hub Rex outdated" : "Rex mismatch"}
                        {channel ? ` · ${channel}` : ""}
                      </span>
                    </span>
                  )}
                  <span className="px-1 py-0 rounded border border-border text-[9px] text-cyan-700 dark:text-cyan-400 shrink-0">
                    🐳 podman
                  </span>
                  {m.rexImported && (
                    <span
                      data-testid={`rex-imported-badge-${m.alias}`}
                      className="px-1 py-0 rounded border border-cyan-500/30 bg-cyan-500/10 text-[9px] text-cyan-700 dark:text-cyan-300 shrink-0"
                    >
                      rex-imported
                    </span>
                  )}
                  <span
                    className={cn(
                      "px-1 py-0 rounded border text-[9px] shrink-0",
                      m.enabled
                        ? "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400"
                        : "border-border bg-muted text-muted-foreground",
                    )}
                  >
                    {m.enabled ? "enabled" : "disabled"}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-1.5 text-muted-foreground min-w-0">
                  <span className="truncate font-mono" title={`${m.user}@${m.host}:${m.port}`}>
                    {m.user}@{m.host}:{m.port}
                  </span>
                  <span className="shrink-0">
                    peers: {m.activePeers}/{m.maxPeers}
                  </span>
                </div>

                {(m.imageStatus || podmanTargetImage) && (
                  <div
                    data-testid="remote-machine-image-status"
                    className="rounded border border-border/70 bg-muted/20 px-1.5 py-1 space-y-1 text-[9.5px] min-w-0"
                  >
                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                      <span className="text-muted-foreground">Podman image</span>
                      <span
                        className={cn(
                          "px-1 py-0 rounded border text-[9px] shrink-0",
                          imageStateBadgeClass(syncingAlias === m.alias ? "syncing" : (m.imageStatus?.syncState ?? "idle")),
                        )}
                      >
                        {syncingAlias === m.alias
                          ? "syncing"
                          : m.imageStatus?.imagePresent === true
                            ? "ready"
                            : m.imageStatus?.imagePresent === false && m.imageStatus.syncState === "missing"
                              ? "missing"
                              : (m.imageStatus?.syncState ?? "unchecked")}
                        {m.imageStatus?.syncMethod && syncingAlias !== m.alias ? ` · ${m.imageStatus.syncMethod}` : ""}
                      </span>
                    </div>
                    {(m.imageStatus?.targetImage ?? podmanTargetImage) && (
                      <div className="flex items-start justify-between gap-1.5 min-w-0">
                        <span className="font-mono text-foreground break-all select-all">
                          {m.imageStatus?.targetImage ?? podmanTargetImage}
                        </span>
                        <CopyButton
                          text={m.imageStatus?.targetImage ?? podmanTargetImage ?? ""}
                          label="Copy"
                          title={`Copy target image for ${m.alias}`}
                          onCopied={() => notify(`Copied target image for ${m.alias}`)}
                        />
                      </div>
                    )}
                    {Array.isArray(m.imageStatus?.remoteImages) && m.imageStatus.remoteImages.length > 0 && (
                      <div className="text-muted-foreground break-all">
                        Remote tags: <span className="font-mono">{m.imageStatus.remoteImages.join(", ")}</span>
                      </div>
                    )}
                    {m.imageStatus?.error && (
                      <div className="text-red-500 dark:text-red-400 break-all whitespace-pre-wrap">
                        {m.imageStatus.error}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-end gap-1 flex-wrap min-w-0">
                  {enabled && sendRaw && (
                    <button
                      type="button"
                      data-testid={`remote-machine-toggle-enabled-btn-${m.alias}`}
                      disabled={togglingAlias === m.alias}
                      onClick={() => void toggleMachineEnabled(m)}
                      className={cn(
                        "px-1.5 py-0.5 rounded border text-[9.5px] disabled:opacity-50",
                        m.enabled
                          ? "border-border bg-background hover:bg-muted text-foreground"
                          : "border-green-500/40 bg-green-500/10 hover:bg-green-500/20 text-green-700 dark:text-green-300 font-medium",
                      )}
                      title={m.enabled ? `Disable remote machine ${m.alias}` : `Enable remote machine ${m.alias}`}
                    >
                      {togglingAlias === m.alias ? "…" : m.enabled ? "Disable" : "Enable"}
                    </button>
                  )}
                  {enabled && sendRaw && (
                    <button
                      type="button"
                      data-testid={`remote-machine-edit-btn-${m.alias}`}
                      disabled={editSaving}
                      onClick={() => (editingAlias === m.alias ? cancelEditMachine() : startEditMachine(m))}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-border bg-background hover:bg-muted text-[9.5px] text-foreground disabled:opacity-50"
                      title={`Edit remote machine ${m.alias}`}
                    >
                      <Pencil className="h-2.5 w-2.5" />
                      <span>{editingAlias === m.alias ? "Close" : "Edit"}</span>
                    </button>
                  )}
                  {enabled && hubToken && (
                    <button
                      type="button"
                      data-testid="remote-machine-sync-image-btn"
                      disabled={syncingAlias !== null}
                      onClick={() => void syncMachineImage(m.alias)}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-border bg-background hover:bg-muted text-[9.5px] text-foreground disabled:opacity-50"
                      title={`Build/sync target Podman image on ${m.alias} via Rex`}
                    >
                      <Download className={cn("h-2.5 w-2.5", syncingAlias === m.alias && "animate-bounce")} />
                      <span>{syncingAlias === m.alias ? "Syncing…" : "Sync image"}</span>
                    </button>
                  )}
                  {enabled && sendRaw && !isLocalOutdated && (
                    <button
                      type="button"
                      data-testid="remote-machine-sync-rex-btn"
                      disabled={syncingRexAlias !== null}
                      onClick={() => void syncRex(m.alias, false)}
                      className={cn(
                        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9.5px] disabled:opacity-50",
                        versionMismatch
                          ? "border-amber-500/50 bg-amber-500/15 hover:bg-amber-500/25 text-amber-800 dark:text-amber-200 font-medium"
                          : "border-border bg-muted/40 hover:bg-muted text-foreground",
                      )}
                      title={`Sync remote Rex version on ${m.alias} to match local hub`}
                    >
                      <RefreshCw className={cn("h-2.5 w-2.5", syncingRexAlias === m.alias && "animate-spin")} />
                      <span>{syncingRexAlias === m.alias ? "Syncing Rex…" : "Sync Rex"}</span>
                    </button>
                  )}
                  {sendRaw && (
                    <button
                      type="button"
                      disabled={checkingRexAlias === m.alias}
                      onClick={() => void checkRexStatus(m.alias)}
                      className="px-1.5 py-0.5 rounded border border-border bg-muted/40 hover:bg-muted text-[9.5px] text-foreground disabled:opacity-50"
                    >
                      {checkingRexAlias === m.alias ? "Checking…" : "Check Rex"}
                    </button>
                  )}
                  <CopyButton
                    text={buildMachineRexCommand(m)}
                    label="Copy Rex"
                    title={`Copy Rex connect command for ${m.alias}`}
                    onCopied={() => notify(`Copied Rex command for ${m.alias}`)}
                  />
                </div>

                {enablePromptAlias === m.alias && !m.enabled && (
                  <form
                    data-testid={`remote-machine-enable-form-${m.alias}`}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitEnableWithMaxPeers(m);
                    }}
                    className="rounded border border-green-500/40 bg-green-500/5 p-1.5 space-y-1.5 text-[9.5px] min-w-0"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        Confirm max peers before enabling {m.alias}
                      </span>
                      <input
                        type="number"
                        aria-label={`Confirm max peers for ${m.alias}`}
                        data-testid={`enable-machine-max-peers-${m.alias}`}
                        min={1}
                        max={MAX_REMOTE_MAX_PEERS}
                        value={enableMaxPeersDraft}
                        onChange={(e) => {
                          setEnableMaxPeersDraft(e.target.value);
                          setEnablePromptError(null);
                        }}
                        className="w-16 px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                      />
                    </div>
                    {enablePromptError && (
                      <div
                        data-testid={`enable-machine-error-${m.alias}`}
                        className="text-red-500 dark:text-red-400 break-words"
                      >
                        {enablePromptError}
                      </div>
                    )}
                    <div className="flex items-center justify-end gap-1">
                      <button
                        type="button"
                        data-testid={`enable-machine-cancel-btn-${m.alias}`}
                        disabled={togglingAlias === m.alias}
                        onClick={() => {
                          setEnablePromptAlias(null);
                          setEnablePromptError(null);
                        }}
                        className="px-2 py-0.5 rounded border border-border bg-background hover:bg-muted text-foreground disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        data-testid={`enable-machine-confirm-btn-${m.alias}`}
                        disabled={togglingAlias === m.alias}
                        className="px-2 py-0.5 rounded border border-green-500/40 bg-green-500/15 hover:bg-green-500/25 text-green-700 dark:text-green-300 font-medium disabled:opacity-50"
                      >
                        {togglingAlias === m.alias ? "Enabling…" : "Enable"}
                      </button>
                    </div>
                  </form>
                )}

                {editingAlias === m.alias && editDraft && (
                  <form
                    data-testid={`remote-machine-edit-form-${m.alias}`}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitEditMachine(m);
                    }}
                    className="rounded border border-border bg-muted/25 p-1.5 space-y-1.5 text-[9.5px] min-w-0"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-medium text-foreground">Edit {m.alias}</span>
                      <label className="inline-flex items-center gap-1 text-foreground cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label="Enabled"
                          data-testid="edit-machine-enabled"
                          checked={editDraft.enabled}
                          onChange={(e) => setEditDraft((prev) => (prev ? { ...prev, enabled: e.target.checked } : prev))}
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <label className="space-y-0.5 min-w-0">
                        <span className="text-muted-foreground block">Alias</span>
                        <input
                          type="text"
                          aria-label="Alias"
                          data-testid="edit-machine-alias"
                          value={editDraft.alias}
                          onChange={(e) => setEditDraft((prev) => (prev ? { ...prev, alias: e.target.value } : prev))}
                          className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                        />
                      </label>
                      <label className="space-y-0.5 min-w-0">
                        <span className="text-muted-foreground block">Host</span>
                        <input
                          type="text"
                          aria-label="Host"
                          data-testid="edit-machine-host"
                          value={editDraft.host}
                          onChange={(e) => setEditDraft((prev) => (prev ? { ...prev, host: e.target.value } : prev))}
                          className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                        />
                      </label>
                      <label className="space-y-0.5 min-w-0">
                        <span className="text-muted-foreground block">Port</span>
                        <input
                          type="number"
                          aria-label="Port"
                          data-testid="edit-machine-port"
                          min={1}
                          max={65535}
                          value={editDraft.port}
                          onChange={(e) => setEditDraft((prev) => (prev ? { ...prev, port: e.target.value } : prev))}
                          className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                        />
                      </label>
                      <label className="space-y-0.5 min-w-0">
                        <span className="text-muted-foreground block">SSH User</span>
                        <input
                          type="text"
                          aria-label="SSH User"
                          data-testid="edit-machine-user"
                          value={editDraft.user}
                          onChange={(e) => setEditDraft((prev) => (prev ? { ...prev, user: e.target.value } : prev))}
                          className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                        />
                      </label>
                      <label className="space-y-0.5 min-w-0">
                        <span className="text-muted-foreground block">Max Peers</span>
                        <input
                          type="number"
                          aria-label="Max Peers"
                          data-testid="edit-machine-max-peers"
                          min={1}
                          max={128}
                          value={editDraft.maxPeers}
                          onChange={(e) => setEditDraft((prev) => (prev ? { ...prev, maxPeers: e.target.value } : prev))}
                          className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px]"
                        />
                      </label>
                      <label className="space-y-0.5 min-w-0">
                        <span className="text-muted-foreground block">Identity File (optional)</span>
                        <input
                          type="text"
                          aria-label="Identity File"
                          data-testid="edit-machine-identity-file"
                          placeholder={editDraft.clearIdentityFile ? "will be cleared" : "ssh-agent / unchanged"}
                          disabled={editDraft.clearIdentityFile}
                          value={editDraft.clearIdentityFile ? "" : editDraft.identityFile}
                          onChange={(e) =>
                            setEditDraft((prev) => (prev ? { ...prev, identityFile: e.target.value } : prev))
                          }
                          className="w-full px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[10px] disabled:opacity-50"
                        />
                        <span className="inline-flex items-center gap-1 pt-0.5 text-[9px] text-muted-foreground cursor-pointer">
                          <input
                            type="checkbox"
                            aria-label="Clear stored identity file"
                            data-testid="edit-machine-clear-identity"
                            checked={editDraft.clearIdentityFile}
                            onChange={(e) =>
                              setEditDraft((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      clearIdentityFile: e.target.checked,
                                      ...(e.target.checked ? { identityFile: "" } : {}),
                                    }
                                  : prev,
                              )
                            }
                          />
                          <span>Clear stored identity file</span>
                        </span>
                      </label>
                    </div>
                    {editError && (
                      <div
                        data-testid={`remote-machine-edit-error-${m.alias}`}
                        className="text-red-500 dark:text-red-400 break-words"
                      >
                        {editError}
                      </div>
                    )}
                    <div className="flex items-center justify-end gap-1">
                      <button
                        type="button"
                        data-testid={`remote-machine-cancel-btn-${m.alias}`}
                        disabled={editSaving}
                        onClick={cancelEditMachine}
                        className="px-2 py-0.5 rounded border border-border bg-background hover:bg-muted text-foreground disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        data-testid={`remote-machine-save-btn-${m.alias}`}
                        disabled={editSaving}
                        className="px-2 py-0.5 rounded border border-primary/40 bg-primary/15 hover:bg-primary/25 text-primary font-medium disabled:opacity-50"
                      >
                        {editSaving ? "Saving…" : "Save"}
                      </button>
                    </div>
                  </form>
                )}

                {forceRestartPrompt && (
                  <div
                    data-testid={`rex-force-restart-confirm-${m.alias}`}
                    className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-1 text-[9.5px] space-y-1 text-amber-800 dark:text-amber-200 min-w-0"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-medium">Confirm Force Restart ({m.alias})</span>
                      <CopyButton
                        text={`Active supervised peers on ${m.alias}: ${forceRestartPrompt.activePeers.join(", ")}\n${forceRestartPrompt.summary}`}
                        label="Copy"
                        title="Copy active peers warning"
                        onCopied={() => notify("Copied Force Restart warning")}
                      />
                    </div>
                    <div className="break-words whitespace-pre-wrap">{forceRestartPrompt.summary}</div>
                    {forceRestartPrompt.activePeers.length > 0 && (
                      <div className="font-mono text-[9px] break-all">
                        Active peers: {forceRestartPrompt.activePeers.join(", ")}
                      </div>
                    )}
                    <div className="flex items-center justify-end gap-1 pt-0.5">
                      <button
                        type="button"
                        onClick={() =>
                          setPendingForceRestartByAlias((prev) => ({ ...prev, [m.alias]: undefined }))
                        }
                        className="px-1.5 py-0.5 rounded border border-border bg-background hover:bg-muted text-[9px] text-foreground"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        data-testid={`rex-force-restart-btn-${m.alias}`}
                        disabled={syncingRexAlias !== null}
                        onClick={() => void syncRex(m.alias, true)}
                        className="px-1.5 py-0.5 rounded border border-red-500/50 bg-red-500/15 hover:bg-red-500/25 text-[9px] font-medium text-red-700 dark:text-red-300 disabled:opacity-50"
                      >
                        {syncingRexAlias === m.alias ? "Restarting…" : "Force Restart"}
                      </button>
                    </div>
                  </div>
                )}

                {userAction && (
                  <div
                    data-testid={`rex-user-action-${m.alias}`}
                    className="rounded border border-amber-500/35 bg-amber-500/5 text-[9.5px] min-w-0"
                  >
                    <div className="flex items-center justify-between gap-1 px-1.5 py-1 min-w-0">
                      <button
                        type="button"
                        data-testid={`rex-user-action-toggle-${m.alias}`}
                        aria-expanded={userActionOpen}
                        onClick={() =>
                          setOpenUserActionByAlias((prev) => ({ ...prev, [m.alias]: !userActionOpen }))
                        }
                        className="flex items-center gap-1 flex-1 min-w-0 text-left font-medium text-amber-800 dark:text-amber-200 hover:underline"
                      >
                        {userActionOpen ? (
                          <ChevronDown className="h-3 w-3 shrink-0" />
                        ) : (
                          <ChevronRight className="h-3 w-3 shrink-0" />
                        )}
                        <span className="truncate">{userAction.title}</span>
                      </button>
                      <CopyButton
                        text={formatUserActionCopyText(userAction)}
                        label="Copy"
                        title="Copy user action instructions"
                        onCopied={() => notify("Copied Rex user action instructions")}
                      />
                    </div>
                    {userActionOpen && (
                      <div className="px-2 pb-1.5 pt-0.5 border-t border-amber-500/20 space-y-1.5 text-foreground min-w-0">
                        <div className="break-words whitespace-pre-wrap">{userAction.summary}</div>
                        {userAction.steps.length > 0 && (
                          <ol className="list-decimal list-inside space-y-0.5 break-words">
                            {userAction.steps.map((step, idx) => (
                              <li key={idx} className="whitespace-pre-wrap break-words">
                                {step}
                              </li>
                            ))}
                          </ol>
                        )}
                        {userAction.command && (
                          <div className="rounded border border-border bg-muted/40 p-1 space-y-1 min-w-0">
                            <div className="flex items-center justify-between gap-1 text-[9px] text-muted-foreground">
                              <span>Command</span>
                              <CopyButton
                                text={userAction.command}
                                label="Copy command"
                                title="Copy Rex command"
                                onCopied={() => notify("Copied Rex command")}
                              />
                            </div>
                            <pre className="font-mono text-[9px] whitespace-pre-wrap break-all select-all">
                              {userAction.command}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {rexStatus && (
                  <div
                    data-testid={`rex-status-${m.alias}`}
                    className={cn(
                      "rounded border px-1.5 py-1 text-[9.5px] space-y-0.5 break-words whitespace-pre-wrap",
                      rexStatus.ok
                        ? "border-green-500/30 bg-green-500/10 text-green-700 dark:text-green-300"
                        : versionMismatch || isLocalOutdated
                          ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200"
                          : "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300",
                    )}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span>
                        Rex: local {rexStatus.localOk ? `ok (${rexStatus.localVersion ?? "installed"})` : "MISSING"} · remote{" "}
                        {rexStatus.remoteOk === true
                          ? `ok (${rexStatus.remoteVersion ?? "connected"})`
                          : rexStatus.remoteOk === false
                            ? "MISSING"
                            : "unprobed"}
                        {channel ? ` · ${channel}` : ""}
                      </span>
                      <CopyButton
                        text={rexStatus.error ?? `Rex OK (${rexStatus.target})`}
                        label="Copy"
                        title="Copy Rex probe details"
                        onCopied={() => notify("Copied Rex status")}
                      />
                    </div>
                    {rexStatus.error && <div className="font-mono text-[9px]">{rexStatus.error}</div>}
                  </div>
                )}

                {livePeers.length > 0 && (
                  <div className="pt-1 border-t border-border/60 space-y-1">
                    {livePeers.map((peer) => {
                      const peerKey = `${m.alias}::${peer.project}::${peer.name}`;
                      const logState = peerLogsByKey[peerKey];
                      const logsOpen = openPeerLogsKey === peerKey;
                      return (
                        <div key={peerKey} className="rounded border border-border/60 bg-background/60 p-1 space-y-1">
                          <div className="flex items-center justify-between gap-1 flex-wrap">
                            <span className="font-mono text-[9.5px] text-foreground truncate">
                              {peer.name} ({peer.project})
                            </span>
                            <div className="flex items-center gap-1">
                              {peer.rexBlockId && sendRaw && (
                                <button
                                  type="button"
                                  onClick={() => void loadPeerLogs(m.alias, peer)}
                                  className="px-1 py-0 rounded border border-border bg-muted/40 hover:bg-muted text-[9px] text-foreground"
                                >
                                  {logsOpen ? "Hide logs" : "Logs"}
                                </button>
                              )}
                              {(Boolean(activeRexBlock) || inRex) && sendRaw && (
                                <button
                                  type="button"
                                  onClick={() => void triggerRexAttach(m.alias, peer, "split")}
                                  title="Open live Rex split attached to this remote peer"
                                  className="inline-flex items-center gap-0.5 px-1 py-0 rounded border border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 text-[9px] text-cyan-700 dark:text-cyan-300"
                                >
                                  <Terminal className="h-2.5 w-2.5" />
                                  Attach
                                </button>
                              )}
                              <CopyButton
                                text={peer.attachCommand}
                                label="Copy Rex"
                                title={`Copy Rex attach command for ${peer.name}`}
                                onCopied={() => notify(`Copied Rex attach command for ${peer.name}`)}
                              />
                            </div>
                          </div>
                          {logsOpen && logState && (
                            <div className="rounded border border-border bg-muted/30 p-1 space-y-1">
                              <div className="flex items-center justify-between gap-1 text-[9px] text-muted-foreground">
                                <span>
                                  {logState.loading
                                    ? "Capturing Rex scrollback…"
                                    : logState.running === true
                                      ? "Status: running"
                                      : logState.lastExit !== null
                                        ? `Status: exited (${logState.lastExit})`
                                        : "Status: unknown"}
                                </span>
                                <CopyButton
                                  text={logState.text ?? logState.error ?? ""}
                                  label="Copy logs"
                                  title="Copy full captured Rex scrollback"
                                  onCopied={() => notify("Copied peer scrollback")}
                                />
                              </div>
                              {logState.error && (
                                <div className="text-[9px] text-red-400 whitespace-pre-wrap break-words">
                                  {logState.error}
                                </div>
                              )}
                              {logState.text !== null && (
                                <pre className="text-[9px] font-mono whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                                  {logState.text || "(empty scrollback)"}
                                </pre>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
