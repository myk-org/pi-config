import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, Server, Terminal } from "lucide-react";
import { cn } from "@/lib/utils";
import type {
  RemoteMachineLivePeer,
  RemoteMachineRexStatusSummary,
  RemoteMachineSummary,
  RexRecommendationSummary,
} from "@/types";
import { CopyButton } from "@/components/CopyButton";

interface Props {
  notify: (msg: string, level?: string) => void;
  sendRaw?: (data: object) => void;
  onMessage?: (handler: (data: any) => void) => () => void;
  activeRexBlock?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

interface PeerLogState {
  loading: boolean;
  text: string | null;
  running: boolean | null;
  lastExit: number | null;
  error: string | null;
}

function shellQuotePosix(arg: string): string {
  return /^[A-Za-z0-9._/:=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function buildMachineSshCommand(m: RemoteMachineSummary): string {
  if (typeof m.sshCommand === "string" && m.sshCommand.trim()) {
    return m.sshCommand.trim();
  }
  const host = m.host.startsWith("[") && m.host.endsWith("]") ? m.host.slice(1, -1) : m.host;
  const parts = [
    "ssh",
    "-F",
    "/dev/null",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ConnectTimeout=10",
    "-p",
    String(m.port),
  ];
  if (m.identityFile?.trim()) {
    parts.push("-i", shellQuotePosix(m.identityFile.trim()));
  }
  parts.push(`${m.user}@${host}`);
  return parts.join(" ");
}

function formatMachinesCopyText(
  machines: readonly RemoteMachineSummary[],
  backend: "ssh" | "rex",
): string {
  if (machines.length === 0) return `No remote machines configured (backend: ${backend}).`;
  return [
    `Default transport backend: ${backend}`,
    ...machines.map((m) => {
      const status = m.enabled ? "enabled" : "disabled";
      const eff = m.effectiveTransport ?? m.transport ?? backend;
      return `${m.alias} (${m.backend}, transport: ${eff}, ${status}, ${m.activePeers}/${m.maxPeers} peers) — ${m.user}@${m.host}:${m.port}`;
    }),
  ].join("\n");
}

/**
 * Collapsible-by-default Remote Machines inventory backed by `GET /api/machines` and
 * `pi-ws-server` `machines.*` RPCs (#1895, #1928).
 */
export function MachinesPanel({ notify, sendRaw, onMessage, activeRexBlock, open: controlledOpen, onOpenChange }: Props) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next);
    else setUncontrolledOpen(next);
  };
  const [enabled, setEnabled] = useState(true);
  const [backend, setBackend] = useState<"ssh" | "rex">("ssh");
  const [inRex, setInRex] = useState(false);
  const [rexRecommendation, setRexRecommendation] = useState<RexRecommendationSummary | null>(null);
  const [rexBannerOpen, setRexBannerOpen] = useState(false);
  const [machines, setMachines] = useState<RemoteMachineSummary[]>([]);
  const [hubToken, setHubToken] = useState<string | null>(null);
  const [hubWsUrl, setHubWsUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [rexStatusByAlias, setRexStatusByAlias] = useState<Record<string, RemoteMachineRexStatusSummary>>({});
  const [checkingRexAlias, setCheckingRexAlias] = useState<string | null>(null);
  const [savingTransportAlias, setSavingTransportAlias] = useState<string | null>(null);
  const [openPeerLogsKey, setOpenPeerLogsKey] = useState<string | null>(null);
  const [peerLogsByKey, setPeerLogsByKey] = useState<Record<string, PeerLogState>>({});
  const pendingReqsRef = useRef<Map<string, (res: any) => void>>(new Map());

  const loadMachines = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/machines");
      if (!res.ok) {
        setError(`HTTP ${res.status}`);
        return;
      }
      const data = await res.json();
      setEnabled(typeof data?.enabled === "boolean" ? data.enabled : true);
      setBackend(data?.backend === "rex" ? "rex" : "ssh");
      setInRex(data?.inRex === true);
      setRexRecommendation(data?.rexRecommendation ?? null);
      const list = Array.isArray(data?.machines) ? (data.machines as RemoteMachineSummary[]) : [];
      setMachines(list);
      setHubToken(typeof data?.hubToken === "string" && data.hubToken.trim() ? data.hubToken.trim() : null);
      setHubWsUrl(typeof data?.hubWsUrl === "string" && data.hubWsUrl.trim() ? data.hubWsUrl.trim() : null);
    } catch {
      setError("Failed to load machines");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMachines();
  }, [loadMachines]);

  useEffect(() => {
    if (!onMessage) return;
    return onMessage((ev: any) => {
      if (ev?.type !== "machines-action-result" || typeof ev.requestId !== "string") return;
      const resolver = pendingReqsRef.current.get(ev.requestId);
      if (resolver) {
        pendingReqsRef.current.delete(ev.requestId);
        resolver(ev);
      }
    });
  }, [onMessage]);

  const callMachineAction = useCallback(
    (action: string, params: Record<string, unknown>): Promise<{ ok: boolean; data?: any; error?: string }> => {
      if (!sendRaw) {
        return Promise.resolve({ ok: false, error: "WebSocket channel unavailable" });
      }
      const requestId = `mach-${action}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingReqsRef.current.delete(requestId);
          resolve({ ok: false, error: "Timed out waiting for hub response" });
        }, 26_000);
        pendingReqsRef.current.set(requestId, (ev) => {
          clearTimeout(timer);
          resolve({ ok: ev?.ok === true, data: ev?.data, error: ev?.error });
        });
        sendRaw({ type: "machines-action", requestId, action, params });
      });
    },
    [sendRaw],
  );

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
        notify(
          machineStatus.ok
            ? `Rex ready on both ends for ${alias}`
            : `Rex missing (${machineStatus.missing}) for ${alias}`,
          machineStatus.ok ? "info" : "error",
        );
      }
    } finally {
      setCheckingRexAlias(null);
    }
  };

  const updateMachineTransport = async (alias: string, rawVal: string) => {
    const transport = rawVal === "rex" || rawVal === "ssh" ? rawVal : null;
    setSavingTransportAlias(alias);
    try {
      const res = await callMachineAction("set_transport", { alias, transport });
      if (!res.ok) {
        notify(res.error || `Failed to update transport for ${alias}`, "error");
        return;
      }
      notify(`Transport for ${alias} set to ${transport ?? `default (${backend})`}`);
      await loadMachines();
    } finally {
      setSavingTransportAlias(null);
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
      [key]: { loading: true, text: prev[key]?.text ?? null, running: prev[key]?.running ?? null, lastExit: prev[key]?.lastExit ?? null, error: null },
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

  const totalActivePeers = machines.reduce((sum, m) => sum + (m.activePeers || 0), 0);

  return (
    <div
      data-testid="remote-machines-section"
      className="border-t border-border bg-card/40 shrink-0 min-w-0"
    >
      <div className="px-2.5 py-1.5 flex items-center gap-1.5 min-w-0">
        <button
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
            className={cn(
              "px-1 py-0 rounded border text-[9px] shrink-0",
              backend === "rex"
                ? "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300"
                : "border-border bg-muted text-muted-foreground",
            )}
          >
            {backend}
          </span>
          {!enabled && (
            <span className="px-1 py-0 rounded border border-border bg-muted text-[9px] text-muted-foreground shrink-0">
              off
            </span>
          )}
          <span className="text-[10px] text-muted-foreground shrink-0">
            ({machines.length}{totalActivePeers > 0 ? ` · ${totalActivePeers} active` : ""})
          </span>
        </button>
        <CopyButton
          text={formatMachinesCopyText(machines, backend)}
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
              Remote machine pool is disabled. Enable <code>remote_machines_enabled</code> in Settings → Remote Machines (or <code>PI_REMOTE_MACHINES_ENABLED=1</code>).
            </div>
          )}

          {enabled && rexRecommendation && (
            <div
              data-testid="rex-recommendation-banner"
              className="rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-1.5 text-[10px] space-y-1 min-w-0"
            >
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <button
                  type="button"
                  aria-expanded={rexBannerOpen}
                  onClick={() => setRexBannerOpen(!rexBannerOpen)}
                  className="flex items-center gap-1 flex-1 min-w-0 text-left font-medium text-cyan-800 dark:text-cyan-200"
                >
                  {rexBannerOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                  <span className="truncate">Rex server backend recommended</span>
                </button>
                <CopyButton
                  text={rexRecommendation.message}
                  label="Copy"
                  title="Copy Rex install & switch instructions"
                  onCopied={() => notify("Copied Rex recommendation")}
                />
              </div>
              {rexBannerOpen && (
                <div className="space-y-1 text-muted-foreground whitespace-pre-wrap break-words">
                  <div>{rexRecommendation.headline}</div>
                  <div>
                    1. Local hub CLI:{" "}
                    <a
                      href={rexRecommendation.localInstallUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="underline text-cyan-700 dark:text-cyan-300 break-all"
                    >
                      {rexRecommendation.localInstallUrl}
                    </a>
                  </div>
                  <div className="flex items-center justify-between gap-1.5 min-w-0">
                    <span className="font-mono break-all">
                      2. Remote server: <code>{rexRecommendation.remoteInstallCommand}</code>
                    </span>
                    <CopyButton
                      text={rexRecommendation.remoteInstallCommand}
                      label="Copy cmd"
                      title="Copy rex server install command"
                      onCopied={() => notify("Copied rex server install command")}
                    />
                  </div>
                  <div>3. {rexRecommendation.switchInstructions}</div>
                </div>
              )}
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
          {!error && machines.length === 0 && (
            <div className="text-[10px] text-muted-foreground py-1">
              No remote machines configured. Use <code>/coms-machines</code> in Pi TUI to add one (or connect directly with the Hub Token above).
            </div>
          )}
          {machines.map((m) => {
            const effTransport = m.effectiveTransport ?? m.transport ?? backend;
            const rexStatus = rexStatusByAlias[m.alias] ?? m.rexStatus ?? null;
            const livePeers = Array.isArray(m.livePeers) ? m.livePeers : [];
            return (
              <div
                key={m.alias}
                data-testid="remote-machine-card"
                data-machine-alias={m.alias}
                className="rounded border border-border bg-card p-1.5 text-[10px] space-y-1 min-w-0"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full shrink-0",
                      m.enabled ? "bg-green-500" : "bg-muted-foreground/50",
                    )}
                    title={m.enabled ? "Enabled" : "Disabled"}
                  />
                  <span className="font-medium text-foreground truncate flex-1">{m.alias}</span>
                  <span className="px-1 py-0 rounded border border-border text-[9px] text-cyan-700 dark:text-cyan-400 shrink-0">
                    {m.backend === "podman" ? "🐳 podman" : "💻 native"}
                  </span>
                  <span className="px-1 py-0 rounded border border-border text-[9px] text-muted-foreground shrink-0">
                    {effTransport}
                  </span>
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

                <div className="flex items-center justify-between gap-1.5 flex-wrap min-w-0">
                  <label className="flex items-center gap-1 text-[9.5px] text-muted-foreground">
                    <span>transport:</span>
                    <select
                      aria-label={`Transport override for ${m.alias}`}
                      disabled={!sendRaw || savingTransportAlias === m.alias}
                      value={m.transport ?? ""}
                      onChange={(e) => void updateMachineTransport(m.alias, e.target.value)}
                      className="rounded border border-border bg-background px-1 py-0 text-[9.5px] text-foreground"
                    >
                      <option value="">default ({backend})</option>
                      <option value="rex">rex</option>
                      <option value="ssh">ssh</option>
                    </select>
                  </label>
                  <div className="flex items-center gap-1">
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
                    {effTransport === "rex" ? (
                      <CopyButton
                        text={
                          m.rexCommand?.trim() ||
                          `rex -S ${m.rexTarget || `ssh://${m.user}@${m.host}${m.port === 22 ? "" : `:${m.port}`}`} run --focus=true -- /bin/sh -l`
                        }
                        label="Copy Rex"
                        title={`Copy Rex connect command for ${m.alias}`}
                        onCopied={() => notify(`Copied Rex command for ${m.alias}`)}
                      />
                    ) : (
                      <CopyButton
                        text={buildMachineSshCommand(m)}
                        label="Copy SSH"
                        title={`Copy SSH command for ${m.alias}`}
                        onCopied={() => notify(`Copied SSH command for ${m.alias}`)}
                      />
                    )}
                  </div>
                </div>

                {rexStatus && (
                  <div
                    data-testid={`rex-status-${m.alias}`}
                    className={cn(
                      "rounded border px-1.5 py-1 text-[9.5px] space-y-0.5 break-words whitespace-pre-wrap",
                      rexStatus.ok
                        ? "border-green-500/30 bg-green-500/10 text-green-700 dark:text-green-300"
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
                              {peer.remoteTransport === "rex" && (
                                <span className="ml-1 text-cyan-600 dark:text-cyan-400">[rex]</span>
                              )}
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
                              {peer.remoteTransport === "rex" && (Boolean(activeRexBlock) || inRex) && sendRaw && (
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
                                label={peer.remoteTransport === "rex" ? "Copy Rex" : "Copy SSH"}
                                title={`Copy ${peer.remoteTransport === "rex" ? "Rex" : "SSH"} attach command for ${peer.name}`}
                                onCopied={() => notify(`Copied attach command for ${peer.name}`)}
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
