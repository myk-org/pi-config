import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, Server } from "lucide-react";
import { cn } from "@/lib/utils";
import type { RemoteMachineSummary } from "@/types";
import { CopyButton } from "@/components/CopyButton";

interface Props {
  notify: (msg: string, level?: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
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

function formatMachinesCopyText(machines: readonly RemoteMachineSummary[]): string {
  if (machines.length === 0) return "No remote machines configured.";
  return machines
    .map((m) => {
      const status = m.enabled ? "enabled" : "disabled";
      return `${m.alias} (${m.backend}, ${status}, ${m.activePeers}/${m.maxPeers} peers) — ${m.user}@${m.host}:${m.port}`;
    })
    .join("\n");
}

/**
 * Collapsible-by-default Remote Machines inventory backed by read-only `GET /api/machines` (#1895).
 */
export function MachinesPanel({ notify, open: controlledOpen, onOpenChange }: Props) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next);
    else setUncontrolledOpen(next);
  };
  const [enabled, setEnabled] = useState(true);
  const [machines, setMachines] = useState<RemoteMachineSummary[]>([]);
  const [hubToken, setHubToken] = useState<string | null>(null);
  const [hubWsUrl, setHubWsUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
          text={formatMachinesCopyText(machines)}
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
        <div className="px-2.5 pb-2 space-y-1.5 max-h-64 overflow-y-auto min-w-0">
          {error && <div className="text-[10px] text-red-400">{error}</div>}
          {!enabled && (
            <div
              data-testid="remote-machines-disabled-hint"
              className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10px] text-amber-700 dark:text-amber-300"
            >
              Remote machine pool is disabled. Enable <code>remote_machines_enabled</code> in Settings → Remote Machines (or <code>PI_REMOTE_MACHINES_ENABLED=1</code>).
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
          {machines.map((m) => (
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
              <div className="flex items-center justify-end">
                <CopyButton
                  text={buildMachineSshCommand(m)}
                  label="Copy SSH"
                  title={`Copy SSH command for ${m.alias}`}
                  onCopied={() => notify(`Copied SSH command for ${m.alias}`)}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
