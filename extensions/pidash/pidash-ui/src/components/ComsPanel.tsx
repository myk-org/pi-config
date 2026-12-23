import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, RotateCw } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ComsPeer, ComsQueueItem, SessionInfo } from "@/types";
import { createLogger } from "@/lib/create-logger";
import { CopyButton } from "@/components/CopyButton";
import { isPeerBusy, isPeerSandboxed } from "../../../../coms/coms-registry-core.ts";

const log = createLogger("ComsPanel");

type ComsScope = "project" | "all";

interface Props {
  sendCmd: (command: string, extra?: Record<string, unknown>) => void;
  sendRaw?: (data: object) => void;
  onMessage: (handler: (data: any) => void) => () => void;
  notify: (msg: string, level?: string) => void;
  /** Sessions known to this daemon — used to jump from a coms peer to its session. */
  sessions?: SessionInfo[];
  onWatch?: (s: SessionInfo) => void;
  sessionId?: string;
  sessionActive?: boolean;
}

function peerKey(p: Pick<ComsPeer, "name" | "project">): string {
  return `${p.project ?? ""}::${p.name}`;
}

function formatPeerModelLabel(provider?: string | null, model?: string | null): string {
  const m = (model ?? "").trim();
  const p = (provider ?? "").trim();
  if (p && m) return `${p}/${m}`;
  return m || p;
}

function formatPeerCopyText(p: ComsPeer): string {
  const busy = isPeerBusy(p);
  const runningAgents = typeof p.workload?.agents === "number" && p.workload.agents > 0 ? p.workload.agents : 0;
  const statusText = busy
    ? (runningAgents > 0 ? `busy (${runningAgents} agent${runningAgents === 1 ? "" : "s"})` : "busy")
    : "idle";
  const container = p.container?.trim() || "";
  const activeModel = formatPeerModelLabel(p.provider, p.model);
  const requestedModel = formatPeerModelLabel(p.requestedProvider, p.requestedModel);
  const lines = [`Peer: ${p.name}${p.project ? ` (${p.project})` : ""}`];
  lines.push(`Status: ${statusText} · ctx ${p.contextUsedPct}% · queue ${p.queueDepth}`);
  lines.push(`Runtime: ${isPeerSandboxed(p) ? (container ? `Podman sandbox (${container})` : "Podman sandbox") : "Host process"}`);
  if (p.resources) {
    lines.push(`Resources: ${p.resources.cpus} CPUs · ${p.resources.memory} RAM · ${p.resources.pidsLimit} PIDs`);
  }
  if (activeModel) lines.push(`Model: ${activeModel}`);
  if (requestedModel && requestedModel !== activeModel) lines.push(`Requested model: ${requestedModel}`);
  if (p.remote) lines.push(`Remote: ${p.machine ? `remote · ${p.machine}` : "remote"}`);
  if (p.attachCommand) lines.push(`Attach: ${p.attachCommand}`);
  if (p.purpose) lines.push(`Purpose: ${p.purpose}`);
  if (p.cwd) lines.push(`CWD: ${p.cwd}`);
  if (p.supervised) lines.push("Supervised: yes");
  return lines.join("\n");
}

function formatQueueItemCopyText(item: ComsQueueItem): string {
  return `From: ${item.sender_name}\nMessage ID: ${item.msg_id}\nStatus: ${item.status}\nPrompt:\n${item.prompt}`;
}

/** #968 C / #1481 — coms peer list with scope toggle, supervised Kill, inbound queue, and Copy buttons. */
export function ComsPanel({ sendCmd, sendRaw, onMessage, notify, sessions = [], onWatch, sessionId, sessionActive }: Props) {
  const [scope, setScope] = useState<ComsScope>("project");
  const [rawPeers, setRawPeers] = useState<ComsPeer[]>([]);
  const [ownProject, setOwnProject] = useState<string>("");
  const [self, setSelf] = useState<{ name?: string; purpose?: string; project?: string } | null>(null);
  const [activeSupervisedPeers, setActiveSupervisedPeers] = useState<number | null>(null);
  const [maxConcurrentPeers, setMaxConcurrentPeers] = useState<number | null>(null);
  const [spawnWaiters, setSpawnWaiters] = useState<number>(0);
  const [buildStatus, setBuildStatus] = useState<{ state: string; targetTag?: string | null; logPath?: string } | null>(null);
  const [confirmKillKey, setConfirmKillKey] = useState<string | null>(null);
  const [killingKey, setKillingKey] = useState<string | null>(null);
  const [reloadingKey, setReloadingKey] = useState<string | null>(null);
  const [reloadingAll, setReloadingAll] = useState(false);
  const [reloadingSelf, setReloadingSelf] = useState(false);
  const [queueItems, setQueueItems] = useState<ComsQueueItem[]>([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [expandedQueueIds, setExpandedQueueIds] = useState<Set<string>>(() => new Set());
  const [cancelingMsgId, setCancelingMsgId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const scopeRef = useRef<ComsScope>(scope);
  scopeRef.current = scope;
  const prevQueueCountRef = useRef(0);
  const userToggledQueueRef = useRef(false);

  const peers = useMemo(() => {
    if (scope === "all") return rawPeers;
    const targetProject = ownProject || self?.project || "";
    if (!targetProject) return rawPeers;
    return rawPeers.filter((p) => !p.project || p.project === targetProject);
  }, [rawPeers, scope, ownProject, self?.project]);

  const busyCount = useMemo(() => peers.filter((p) => isPeerBusy(p)).length, [peers]);
  const remoteCount = useMemo(() => peers.filter((p) => p.remote === true).length, [peers]);
  const localCount = peers.length - remoteCount;

  useEffect(() => {
    sendCmd("coms-peers", { scope, requestId: `peers-${Date.now()}` });
    sendCmd("coms-queue");
  }, [sendCmd, scope]);

  useEffect(() => {
    fetch("/api/podman-build-status")
      .then((r) => (r.ok ? r.json() : null))
      .then((snap) => {
        if (snap && snap.state === "building") setBuildStatus(snap);
      })
      .catch(() => {});
    return onMessage((ev: any) => {
      if (ev.type === "coms-peers") {
        setRefreshing(false);
        const hasAllPeers = Array.isArray(ev.allPeers);
        // If a legacy/partial project-only snapshot arrives from another tab while
        // THIS tab is in "all" scope, ignore it so this tab never loses other projects.
        if (!hasAllPeers && scopeRef.current === "all" && ev.scope === "project") return;
        const nextSource: ComsPeer[] = hasAllPeers
          ? ev.allPeers
          : Array.isArray(ev.peers)
            ? ev.peers
            : [];
        const nextOwnProject =
          typeof ev.ownProject === "string" && ev.ownProject
            ? ev.ownProject
            : typeof ev.self?.project === "string"
              ? ev.self.project
              : "";
        setRawPeers(nextSource);
        if (nextOwnProject) setOwnProject(nextOwnProject);
        setSelf(ev.self || null);
        if (typeof ev.activeSupervisedPeers === "number") {
          setActiveSupervisedPeers(ev.activeSupervisedPeers);
        }
        if (typeof ev.maxConcurrentPeers === "number") {
          setMaxConcurrentPeers(ev.maxConcurrentPeers);
        }
        if (typeof ev.spawnWaiters === "number") {
          setSpawnWaiters(ev.spawnWaiters);
        } else if (typeof ev.waitingForSlot === "boolean") {
          setSpawnWaiters(ev.waitingForSlot ? 1 : 0);
        }
      }
      if (ev.type === "podman-build-status") {
        if (ev.state === "building" || ev.state === "ready") {
          setBuildStatus({ state: ev.state, targetTag: ev.targetTag, logPath: ev.logPath });
        } else {
          setBuildStatus(null);
        }
      }
      if (ev.type === "coms-kill-result") {
        setKillingKey(null);
        setConfirmKillKey(null);
        if (ev.ok) {
          notify(ev.message || `Stopped ${ev.name ?? "peer"}`);
        } else {
          notify(ev.message || "Kill failed", "error");
        }
      }
      if (ev.type === "coms-queue") {
        const items: ComsQueueItem[] = Array.isArray(ev.items) ? ev.items : [];
        setQueueItems(items);
        if (prevQueueCountRef.current === 0 && items.length > 0 && !userToggledQueueRef.current) {
          setQueueOpen(true);
        }
        prevQueueCountRef.current = items.length;
      }
      if (ev.type === "coms-queue-kill-result") {
        setCancelingMsgId(null);
        if (ev.ok) {
          notify(`Cancelled queued message from ${ev.sender_name ?? "peer"}`);
        } else {
          notify(ev.error || "Cancel failed", "error");
        }
      }
      if (ev.type === "session-reload-result") {
        setReloadingKey(null);
        setReloadingAll(false);
        setReloadingSelf(false);
        if (typeof ev.message === "string" && ev.message) {
          notify(ev.message, ev.ok ? "info" : "error");
        }
      }
    });
  }, [onMessage, notify]);

  const refresh = () => {
    setRefreshing(true);
    log.debug("coms_panel_refresh", { scope: scopeRef.current });
    sendCmd("coms-peers", { scope: scopeRef.current });
    sendCmd("coms-queue");
  };

  const changeScope = (nextScope: ComsScope) => {
    if (nextScope === scope) return;
    log.debug("coms_scope_changed", { from: scope, to: nextScope });
    setConfirmKillKey(null);
    setScope(nextScope);
  };

  const confirmKillPeer = (p: ComsPeer) => {
    const key = peerKey(p);
    setKillingKey(key);
    log.debug("coms_peer_kill_dispatched", { name: p.name, project: p.project ?? null });
    sendCmd("coms-kill", {
      name: p.name,
      ...(p.project ? { project: p.project } : {}),
      scope: scopeRef.current,
      requestId: `kill-${Date.now()}`,
    });
  };

  const reloadPeer = (p: ComsPeer, peerSession?: SessionInfo) => {
    if (!sendRaw) return;
    const key = peerKey(p);
    const targetProject = p.project || self?.project;
    setReloadingKey(key);
    log.debug("coms_peer_reload_dispatched", {
      name: p.name,
      project: targetProject ?? null,
      sessionId: peerSession?.sessionId ?? null,
    });
    sendRaw({
      type: "session-reload",
      ...(peerSession ? { sessionId: peerSession.sessionId } : {}),
      name: p.name,
      ...(targetProject ? { project: targetProject } : {}),
      requestId: `reload-${Date.now()}`,
    });
  };

  const reloadSelf = () => {
    if (!sendRaw || !sessionId) return;
    setReloadingSelf(true);
    log.debug("coms_self_reload_dispatched", { sessionId });
    sendRaw({
      type: "session-reload",
      sessionId,
      requestId: `reload-self-${Date.now()}`,
    });
  };

  const reloadAllPeers = (includeSelf = false) => {
    if (!sendRaw) return;
    const targetProject = scopeRef.current === "project" ? (ownProject || self?.project || undefined) : undefined;
    const withSelf = Boolean(includeSelf && sessionId);
    setReloadingAll(true);
    log.debug("coms_peers_reload_all_dispatched", {
      scope: scopeRef.current,
      project: targetProject ?? null,
      includeSelf: withSelf,
    });
    sendRaw({
      type: "session-reload",
      all: true,
      includeSessions: false,
      ...(targetProject ? { project: targetProject } : {}),
      ...(withSelf ? { includeSessionId: sessionId } : {}),
      requestId: `reload-all-${Date.now()}`,
    });
  };

  const cancelQueueItem = (item: ComsQueueItem) => {
    setCancelingMsgId(item.msg_id);
    log.debug("coms_queue_kill_dispatched", { msg_id: item.msg_id });
    sendCmd("coms-queue-kill", {
      msg_id: item.msg_id,
      requestId: `qkill-${Date.now()}`,
    });
  };

  const toggleQueueItem = (msgId: string) => {
    setExpandedQueueIds((prev) => {
      const next = new Set(prev);
      if (next.has(msgId)) next.delete(msgId);
      else next.add(msgId);
      return next;
    });
  };

  return (
    <div className="p-3 space-y-2.5 min-w-0">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-xs font-semibold text-foreground min-w-0 flex items-center flex-wrap gap-1">
          <span>Coms</span>
          {self?.project && (
            <span
              className="px-1.5 py-0.5 rounded border border-border text-[10px] font-normal text-cyan-700 dark:text-cyan-400/90 max-w-full truncate"
              title="Coms project (collaboration namespace, spans repos)"
            >
              ◆ {self.project}
            </span>
          )}
          {self?.name && <span className="text-muted-foreground font-normal truncate">— {self.name}</span>}
          {peers.length > 0 && (
            <span
              data-testid="coms-panel-busy-summary"
              className="text-[10px] font-normal text-muted-foreground shrink-0"
            >
              · {busyCount} busy / {peers.length}
            </span>
          )}
          {peers.length > 0 && (
            <span
              data-testid="coms-panel-location-summary"
              className="text-[10px] font-normal text-muted-foreground shrink-0"
            >
              · {localCount} local · {remoteCount} remote
            </span>
          )}
          {typeof maxConcurrentPeers === "number" && maxConcurrentPeers > 0 && typeof activeSupervisedPeers === "number" && (
            <span
              data-testid="coms-panel-supervised-cap"
              title={`Active supervised peers across projects (${activeSupervisedPeers} / ${maxConcurrentPeers} cap; tune coms_max_concurrent_peers in Settings)`}
              className={cn(
                "px-1.5 py-0.2 rounded border text-[10px] font-normal shrink-0",
                activeSupervisedPeers >= maxConcurrentPeers
                  ? "border-amber-500/40 bg-amber-500/15 text-amber-600 dark:text-amber-400"
                  : "border-border bg-muted/40 text-muted-foreground",
              )}
            >
              cap {activeSupervisedPeers}/{maxConcurrentPeers}
            </span>
          )}
          {spawnWaiters > 0 && (
            <span
              data-testid="coms-panel-spawn-waiters"
              title={`${spawnWaiters} session${spawnWaiters === 1 ? "" : "s"} waiting for a peer slot to open`}
              className="px-1.5 py-0.2 rounded border border-amber-500/40 bg-amber-500/15 text-[10px] font-normal text-amber-600 dark:text-amber-400 shrink-0"
            >
              {spawnWaiters} waiting
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0 flex-wrap">
          {sendRaw && sessionId && sessionActive && (
            <button
              type="button"
              data-testid="coms-reload-self-btn"
              disabled={reloadingSelf || reloadingAll}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50 shrink-0"
              onClick={reloadSelf}
              title="Reload this session via pi-ws-server"
            >
              <RotateCw className={cn("h-2.5 w-2.5", reloadingSelf && "animate-spin")} />
              <span>{reloadingSelf ? "Reloading…" : "Reload self"}</span>
            </button>
          )}
          {sendRaw && peers.length > 0 && (
            <button
              type="button"
              data-testid="coms-reload-all-btn"
              disabled={reloadingAll || reloadingSelf}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50 shrink-0"
              onClick={() => reloadAllPeers(false)}
              title="Reload all connected peers in current scope via pi-ws-server"
            >
              <RotateCw className={cn("h-2.5 w-2.5", reloadingAll && "animate-spin")} />
              <span>{reloadingAll ? "Reloading…" : "Reload all"}</span>
            </button>
          )}
          {sendRaw && peers.length > 0 && sessionId && sessionActive && (
            <button
              type="button"
              data-testid="coms-reload-all-self-btn"
              disabled={reloadingAll || reloadingSelf}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50 shrink-0"
              onClick={() => reloadAllPeers(true)}
              title="Reload all connected peers in current scope plus this session via pi-ws-server"
            >
              <RotateCw className={cn("h-2.5 w-2.5", reloadingAll && "animate-spin")} />
              <span>{reloadingAll ? "Reloading…" : "Reload all + self"}</span>
            </button>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted shrink-0"
            onClick={refresh}
            title="Refresh coms peers and inbound queue"
          >
            <RefreshCw className={cn("h-2.5 w-2.5", refreshing && "animate-spin")} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {buildStatus && (buildStatus.state === "building" || buildStatus.state === "ready") && (
        <div
          data-testid="podman-build-banner"
          className="px-2 py-1 rounded border border-border bg-muted/40 text-[10px] text-foreground flex items-center justify-between gap-2"
          title={buildStatus.logPath ? `Build log: ${buildStatus.logPath}` : undefined}
        >
          <span>{buildStatus.state === "building" ? "🐳 Building peer image…" : "✓ Peer image ready"}</span>
          {buildStatus.targetTag && <span className="text-muted-foreground truncate">{buildStatus.targetTag}</span>}
        </div>
      )}

      <div className="flex items-center gap-1 flex-wrap" role="group" aria-label="Coms project scope">
        <button
          type="button"
          aria-pressed={scope === "project"}
          onClick={() => changeScope("project")}
          className={cn(
            "px-2 py-0.5 text-[10px] rounded-full border transition-colors",
            scope === "project"
              ? "bg-primary text-primary-foreground border-primary"
              : "bg-card text-muted-foreground border-border hover:text-foreground hover:bg-accent/40",
          )}
        >
          This project
        </button>
        <button
          type="button"
          aria-pressed={scope === "all"}
          onClick={() => changeScope("all")}
          className={cn(
            "px-2 py-0.5 text-[10px] rounded-full border transition-colors",
            scope === "all"
              ? "bg-primary text-primary-foreground border-primary"
              : "bg-card text-muted-foreground border-border hover:text-foreground hover:bg-accent/40",
          )}
        >
          All projects
        </button>
      </div>

      {peers.length === 0 && (
        <div className="text-xs text-muted-foreground py-4 text-center">No peers connected</div>
      )}

      <div className="space-y-1.5">
        {peers.map((p) => {
          const key = peerKey(p);
          const peerProject = p.project || self?.project;
          const peerSession =
            sessions.find((s) => s.comsName === p.name && (!peerProject || s.comsProject === peerProject)) ??
            (peerProject ? undefined : sessions.find((s) => s.comsName === p.name));
          if (!peerSession) {
            log.debug("peer has no local session", { peer: p.name, project: peerProject ?? null });
          }
          const isConfirmingKill = confirmKillKey === key;
          const isKilling = killingKey === key;
          const busy = isPeerBusy(p);
          const container = p.container?.trim() || "";
          const resourcesSummary = p.resources
            ? `${p.resources.cpus} CPUs · ${p.resources.memory} RAM · ${p.resources.pidsLimit} PIDs`
            : "";
          const containerTooltip = container
            ? `Podman sandbox: ${container}${resourcesSummary ? ` (${resourcesSummary})` : ""} — podman exec -it ${container} bash`
            : `Podman sandbox${resourcesSummary ? ` (${resourcesSummary})` : ""}`;
          const runningAgents = typeof p.workload?.agents === "number" && p.workload.agents > 0 ? p.workload.agents : 0;
          const busyLabel = runningAgents > 0 ? `busy (${runningAgents} agent${runningAgents === 1 ? "" : "s"})` : "busy";
          const activeModel = formatPeerModelLabel(p.provider, p.model);
          const requestedModel = formatPeerModelLabel(p.requestedProvider, p.requestedModel);
          const displayModel = activeModel || requestedModel;
          const modelMismatch = Boolean(requestedModel && activeModel && requestedModel !== activeModel);
          return (
            <div
              key={key}
              className="rounded-md bg-card border border-border text-xs transition-colors min-w-0"
            >
              <div className="w-full text-left p-2 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className={busy ? "text-yellow-600 dark:text-yellow-400" : undefined} title={busy ? busyLabel : "idle"}>●</span>
                  <span className="font-medium text-foreground flex-1 truncate">{p.name}</span>
                  {isPeerSandboxed(p) ? (
                    <span
                      data-testid="coms-peer-container-badge"
                      data-runtime="podman"
                      className="px-1 py-0.2 rounded border border-border text-[9px] text-cyan-700 dark:text-cyan-400 shrink-0 max-w-[10rem] truncate"
                      title={containerTooltip}
                    >
                      {container ? `🐳 ${container}` : "🐳"}
                    </span>
                  ) : (
                    <span
                      data-testid="coms-peer-host-badge"
                      data-runtime="host"
                      className="px-1 py-0.2 rounded border border-border text-[9px] text-muted-foreground shrink-0"
                      title="Host process"
                    >
                      💻
                    </span>
                  )}
                  {p.remote && (
                    <span
                      data-testid="coms-peer-remote-badge"
                      data-machine={p.machine ?? ""}
                      className="px-1 py-0 text-[9px] rounded border border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 shrink-0 max-w-[9rem] truncate"
                      title={p.machine ? `Remote machine: ${p.machine}` : "Remote peer"}
                    >
                      {p.machine ? `remote · ${p.machine}` : "remote"}
                    </span>
                  )}
                  {p.supervised && (
                    <span className="px-1 py-0 text-[9px] rounded border border-border bg-muted text-muted-foreground shrink-0">
                      supervised
                    </span>
                  )}
                  {busy && <span className="text-[10px] text-yellow-600 dark:text-yellow-400 shrink-0">{busyLabel}</span>}
                </div>
                {scope === "all" && p.project && (
                  <div className="text-[10px] text-cyan-700 dark:text-cyan-400/90 truncate">◆ {p.project}</div>
                )}
                <div className="text-[10px] text-muted-foreground truncate">
                  {displayModel && <span data-testid="coms-peer-model">{displayModel}</span>}
                  {modelMismatch && (
                    <span
                      data-testid="coms-peer-requested-model"
                      className="text-muted-foreground/80"
                      title={`Requested launch model: ${requestedModel}`}
                    >
                      {" "}(req: {requestedModel})
                    </span>
                  )}
                  {p.purpose ? `${displayModel ? " — " : ""}${p.purpose}` : ""}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  ctx {p.contextUsedPct}%
                  {p.queueDepth > 0 && (
                    <span className="text-yellow-600 dark:text-yellow-400"> · queue {p.queueDepth}</span>
                  )}
                  {p.resources && (
                    <span
                      data-testid="coms-peer-resources"
                      className="text-muted-foreground/90"
                      title={`Sandbox limits: ${resourcesSummary}`}
                    >
                      {" "}· {p.resources.cpus}c / {p.resources.memory} / {p.resources.pidsLimit}p
                    </span>
                  )}
                  {!peerSession && <span className="opacity-80"> · no local session</span>}
                </div>
                {p.remote && p.attachCommand && (
                  <div
                    data-testid="coms-peer-remote-attach"
                    className="mt-1 flex items-center gap-1 rounded bg-muted/50 border border-border/70 px-1.5 py-0.5 min-w-0"
                  >
                    <code className="text-[9px] text-muted-foreground truncate flex-1" title={p.attachCommand}>
                      {p.attachCommand}
                    </code>
                    <CopyButton
                      text={p.attachCommand}
                      label="Copy SSH"
                      title={`Copy SSH attach command for ${p.name}`}
                      onCopied={() => notify(`Copied SSH attach command for ${p.name}`)}
                    />
                  </div>
                )}
              </div>

              {isConfirmingKill && p.supervised && (
                <div className="mx-2 mb-1.5 p-1.5 rounded bg-red-500/10 border border-red-500/30 flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[10px] text-red-400 font-medium break-words">Kill {p.name}?</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className="px-1.5 py-0.5 text-[10px] rounded bg-muted/60 hover:bg-muted"
                      disabled={isKilling}
                      onClick={() => setConfirmKillKey(null)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="px-1.5 py-0.5 text-[10px] rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                      disabled={isKilling}
                      onClick={() => confirmKillPeer(p)}
                    >
                      {isKilling ? "Killing…" : "Confirm Kill"}
                    </button>
                  </div>
                </div>
              )}

              <div className="px-2 pb-1.5 flex items-center gap-1 flex-wrap justify-end">
                {peerSession && onWatch && (
                  <button
                    type="button"
                    title={`Watch this peer's session (${peerSession.cwd})`}
                    className="mr-auto text-[10px] text-muted-foreground hover:text-primary px-1.5 py-0.5 rounded border border-border focus:outline-none focus:ring-1 focus:ring-primary"
                    onClick={() => {
                      log.debug("watching peer session", {
                        peer: p.name,
                        sessionId: peerSession.sessionId,
                        cwd: peerSession.cwd,
                      });
                      onWatch(peerSession);
                    }}
                  >
                    ⇢ watch {peerSession.cwd.split("/").pop()}
                  </button>
                )}
                <CopyButton
                  text={formatPeerCopyText(p)}
                  title={`Copy peer ${p.name}`}
                  onCopied={() => notify(`Copied peer ${p.name}`)}
                />
                {sendRaw && (
                  <button
                    type="button"
                    data-reload-peer={p.name}
                    disabled={reloadingKey === key || reloadingAll}
                    title={`Reload peer ${p.name} via pi-ws-server`}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-primary hover:bg-muted disabled:opacity-50"
                    onClick={() => reloadPeer(p, peerSession)}
                  >
                    <RotateCw className={cn("h-2.5 w-2.5", reloadingKey === key && "animate-spin")} />
                    <span>{reloadingKey === key ? "Reloading…" : "Reload"}</span>
                  </button>
                )}
                {p.supervised && !isConfirmingKill && (
                  <button
                    type="button"
                    className="px-1.5 py-0.5 text-[10px] rounded bg-red-500/20 text-red-400 hover:bg-red-500/40"
                    onClick={() => setConfirmKillKey(key)}
                  >
                    Kill
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="pt-2 border-t border-border space-y-1.5 min-w-0">
        <button
          type="button"
          aria-expanded={queueOpen}
          onClick={() => {
            userToggledQueueRef.current = true;
            setQueueOpen((v) => !v);
          }}
          className="w-full flex items-center gap-1 text-[11px] font-semibold text-foreground hover:text-primary"
        >
          {queueOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <span>Inbound Queue ({queueItems.length})</span>
        </button>

        {queueOpen && (
          <div className="space-y-1.5">
            {queueItems.length === 0 ? (
              <div className="text-[11px] text-muted-foreground py-1">No queued inbound messages</div>
            ) : (
              queueItems.map((item) => {
                const isExpanded = expandedQueueIds.has(item.msg_id);
                const shortId = item.msg_id.length > 8 ? item.msg_id.slice(-8) : item.msg_id;
                const isCanceling = cancelingMsgId === item.msg_id;
                return (
                  <div
                    key={item.msg_id}
                    data-queue-msg-id={item.msg_id}
                    className="p-2 rounded-md bg-card border border-border text-xs space-y-1 min-w-0"
                  >
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => toggleQueueItem(item.msg_id)}
                      className="w-full text-left flex items-center gap-1.5 min-w-0"
                    >
                      <span className="text-muted-foreground shrink-0">
                        {isExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                      </span>
                      <span
                        className={cn(
                          "px-1 py-0 text-[9px] rounded border shrink-0",
                          item.status === "processing"
                            ? "bg-yellow-500/20 text-yellow-600 dark:text-yellow-400 border-yellow-500/40"
                            : "bg-muted text-muted-foreground border-border",
                        )}
                      >
                        {item.status}
                      </span>
                      <span className="font-medium text-foreground truncate flex-1">{item.sender_name}</span>
                      <span className="text-[10px] text-muted-foreground font-mono shrink-0">{shortId}</span>
                    </button>
                    {isExpanded && (
                      <pre className="text-[10px] text-foreground whitespace-pre-wrap break-words p-1.5 rounded bg-background border border-border max-h-60 overflow-y-auto">
                        {item.prompt}
                      </pre>
                    )}
                    <div className="flex items-center gap-1 justify-end">
                      <CopyButton
                        text={formatQueueItemCopyText(item)}
                        title={`Copy queued message ${shortId}`}
                        onCopied={() => notify("Copied queued message")}
                      />
                      <button
                        type="button"
                        disabled={isCanceling}
                        className="px-1.5 py-0.5 text-[10px] rounded bg-red-500/20 text-red-400 hover:bg-red-500/40 disabled:opacity-50"
                        onClick={() => cancelQueueItem(item)}
                      >
                        {isCanceling ? "Cancelling…" : "Cancel"}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
}
