import { useCallback, useEffect, useRef, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { CopyButton } from "@/components/CopyButton";
import { cn } from "@/lib/utils";
import { createLogger } from "@/lib/create-logger";

const log = createLogger("HubStatus");

interface LogsInfo {
  sizeMb: number;
  sweptAt: number;
  overLimit: boolean;
}

interface DaemonPiWsInfo {
  running: boolean;
  healthy: boolean;
  status: string;
  port: number | null;
  bind: string;
  pid: number | null;
  sessions: number;
  peers: number;
  clients: number;
  protocolVersion: number | null;
  url: string | null;
  service?: string;
}

const SERVICE_TITLES = { hub: "hub", pidash: "PiDash", statuspage: "Status Page" } as const;

/** One line about `/pi-service`: undefined when the server is too old to say. */
function serviceLine(service: unknown): string | undefined {
  if (service === undefined) return undefined;
  if (!service || typeof service !== "object") return "off (servers start with Pi)";
  const states = service as Record<string, unknown>;
  return Object.entries(SERVICE_TITLES).map(([name, title]) => `${title} ${states[name] === "running" ? "running" : "stopped"}`).join(" · ");
}

/** State of pi-ws-server: a badge that opens the details, or the details alone as a card. */
export function HubStatus({ connected, card = false }: { connected: boolean; card?: boolean }) {
  const [daemonPiWs, setDaemonPiWs] = useState<DaemonPiWsInfo | null>(null);
  const [logsInfo, setLogsInfo] = useState<LogsInfo | null>(null);
  const [piWsOpen, setPiWsOpen] = useState(false);
  const lastPiWsFetchAtRef = useRef<number>(0);
  const piWsFetchSeqRef = useRef<number>(0);
  const piWsAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);

  const fetchPiWs = useCallback((opts?: { minIntervalMs?: number }) => {
    const minIntervalMs = opts?.minIntervalMs ?? 0;
    const now = Date.now();
    if (minIntervalMs > 0 && now - lastPiWsFetchAtRef.current < minIntervalMs) return;
    lastPiWsFetchAtRef.current = now;
    const seq = ++piWsFetchSeqRef.current;
    piWsAbortRef.current?.abort();
    const controller = new AbortController();
    piWsAbortRef.current = controller;
    fetch("/api/daemons", { cache: "no-store", signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!mountedRef.current || seq !== piWsFetchSeqRef.current || !data) return;
        const sweep = data?.logs?.lastSweep;
        setLogsInfo(
          typeof sweep?.afterBytes === "number" && typeof sweep?.at === "number"
            ? { sizeMb: Math.round(sweep.afterBytes / (1024 * 1024)), sweptAt: sweep.at, overLimit: sweep.overLimit === true }
            : null,
        );
        const ws = data?.piWs;
        if (ws && typeof ws === "object") {
          setDaemonPiWs({
            running: Boolean(ws.running),
            healthy: Boolean(ws.healthy),
            status: typeof ws.status === "string" ? ws.status : ws.running ? "ok" : "stopped",
            port: typeof ws.port === "number" ? ws.port : null,
            bind: typeof ws.bind === "string" ? ws.bind : "127.0.0.1",
            pid: typeof ws.pid === "number" ? ws.pid : null,
            sessions: typeof ws.sessions === "number" ? ws.sessions : 0,
            peers: typeof ws.peers === "number" ? ws.peers : 0,
            clients: typeof ws.clients === "number" ? ws.clients : 0,
            protocolVersion: typeof ws.protocolVersion === "number" ? ws.protocolVersion : null,
            url: typeof ws.url === "string" ? ws.url : null,
            service: serviceLine(data.service),
          });
        } else {
          setDaemonPiWs(null);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || (err && typeof err === "object" && (err as { name?: string }).name === "AbortError")) {
          return;
        }
        if (!mountedRef.current || seq !== piWsFetchSeqRef.current) return;
        log.warn("failed to fetch pi-ws-server status", { err: err instanceof Error ? err.message : String(err) });
        setDaemonPiWs(null);
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      piWsAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    fetchPiWs();
    const onFocus = () => fetchPiWs({ minIntervalMs: 1500 });
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        fetchPiWs({ minIntervalMs: 1500 });
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [connected, fetchPiWs]);

  if (!daemonPiWs) return null;

  const details = (
    <div data-testid="pidash-piws-popover" className="text-xs space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-bold text-foreground">pi-ws-server</span>
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "px-1.5 py-0.5 rounded text-[10px] font-medium",
              daemonPiWs.running
                ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                : "bg-muted text-muted-foreground",
            )}
          >
            {daemonPiWs.running ? "running" : "stopped"}
          </span>
          <CopyButton
            text={JSON.stringify(daemonPiWs, null, 2)}
            label="Copy"
            title="Copy pi-ws-server status JSON"
          />
        </div>
      </div>
      <div className="space-y-1 text-[11px] font-mono text-muted-foreground break-all">
        <div>bind: <span className="text-foreground">{daemonPiWs.bind}</span></div>
        <div>port: <span className="text-foreground">{daemonPiWs.port ?? "—"}</span></div>
        {daemonPiWs.url && (
          <div>url: <span className="text-foreground">{daemonPiWs.url}</span></div>
        )}
        <div>
          sessions: <span className="text-foreground">{daemonPiWs.sessions}</span>
          {" · "}peers: <span className="text-foreground">{daemonPiWs.peers}</span>
          {" · "}clients: <span className="text-foreground">{daemonPiWs.clients}</span>
        </div>
        {daemonPiWs.protocolVersion !== null && (
          <div>protocol: <span className="text-foreground">v{daemonPiWs.protocolVersion}</span></div>
        )}
        {daemonPiWs.service && (
          <div data-testid="pidash-service" title="/pi-service on|off keeps the servers running without an open Pi">
            service: <span className="text-foreground">{daemonPiWs.service}</span>
          </div>
        )}
        {logsInfo && (
          <div data-testid="pidash-logs-size" title="Size of ~/.pi/logs after its last daily cleanup">
            logs: <span className="text-foreground">{logsInfo.sizeMb} MB{logsInfo.overLimit ? " (over limit)" : ""}</span>
            {" · "}cleaned: <span className="text-foreground">{new Date(logsInfo.sweptAt).toLocaleString()}</span>
          </div>
        )}
      </div>
    </div>
  );
  if (card) return details;

  return (
    <div
      data-testid="pidash-piws-status"
      className="relative inline-flex items-center shrink-0"
      title={`pi-ws-server: ${daemonPiWs.running ? `running on ${daemonPiWs.bind}:${daemonPiWs.port}` : "stopped"}`}
    >
      <Popover
        open={piWsOpen}
        onOpenChange={(next) => {
          setPiWsOpen(next);
          if (next) fetchPiWs({ minIntervalMs: 1500 });
        }}
      >
        <PopoverTrigger
          className={cn(
            "inline-flex items-center gap-1 text-[11px] leading-none whitespace-nowrap shrink-0 cursor-pointer hover:text-foreground transition-colors",
            daemonPiWs.running ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground/75",
          )}
        >
          <span aria-hidden="true">{daemonPiWs.running ? "●" : "○"}</span>
          <span>ws{daemonPiWs.running ? ` · ${daemonPiWs.sessions}` : ""}</span>
        </PopoverTrigger>
        <PopoverContent side="bottom" className="w-72 whitespace-normal bg-popover text-popover-foreground border border-border shadow-xl">
          {details}
        </PopoverContent>
      </Popover>
    </div>
  );
}
