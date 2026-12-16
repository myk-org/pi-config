import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Hash, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/components/CopyButton";
import { createLogger } from "@/lib/create-logger";

const log = createLogger("DiscordStatusSection");

export interface DiscordMappedSession {
  sessionId: string;
  channelId: string;
  channelName: string;
  projectName?: string | null;
  categoryId?: string | null;
  headerMessageId?: string | null;
  status: "active" | "archived" | "kept";
  askDelayMinutes?: number;
}

export interface DiscordMappedSubagent {
  sessionId: string;
  parentSessionId: string;
  parentChannelId: string;
  threadId: string | null;
  threadName: string;
  status: "active" | "archived" | "fallback";
}

export interface DiscordStatusData {
  enabled: boolean;
  mode: "disabled" | "guild";
  guildId: string | null;
  activeCategoryId: string | null;
  archiveCategoryId: string | null;
  askChannelId?: string | null;
  askChannelName?: string | null;
  prChannelId?: string | null;
  prChannelName?: string | null;
  prAlertsEnabled?: boolean;
  cleanupMode: "archive" | "delete" | "keep";
  askDelayMinutes?: number;
  voiceSttConfigured?: boolean;
  voiceSttBackend?: "gemini" | "http" | "cli" | null;
  voiceSttModel?: string | null;
  commands?: string[];
  mappedSessions: DiscordMappedSession[];
  mappedSubagents?: DiscordMappedSubagent[];
}

export function formatDiscordStatusCopyText(status: DiscordStatusData | null): string {
  if (!status) return "Discord status unavailable";
  return JSON.stringify(status, null, 2);
}

/**
 * Collapsible Discord bot & guild channel-per-session status section (#1810).
 * Collapsed by default, shows full untruncated data when expanded, and provides
 * a visible Copy button for the entire section.
 */
export function DiscordStatusSection({ activeCwd }: { activeCwd?: string | null } = {}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<DiscordStatusData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const url = activeCwd && activeCwd.trim()
        ? `/api/discord?cwd=${encodeURIComponent(activeCwd.trim())}`
        : "/api/discord";
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const raw = (await res.json()) as Partial<DiscordStatusData> | null;
      if (!raw || typeof raw !== "object" || typeof raw.enabled !== "boolean") {
        setStatus(null);
        return;
      }
      setStatus({
        enabled: raw.enabled,
        mode: raw.mode === "guild" ? "guild" : "disabled",
        guildId: typeof raw.guildId === "string" ? raw.guildId : null,
        activeCategoryId: typeof raw.activeCategoryId === "string" ? raw.activeCategoryId : null,
        archiveCategoryId: typeof raw.archiveCategoryId === "string" ? raw.archiveCategoryId : null,
        askChannelId: typeof raw.askChannelId === "string" ? raw.askChannelId : null,
        askChannelName: typeof raw.askChannelName === "string" ? raw.askChannelName : null,
        prChannelId: typeof raw.prChannelId === "string" ? raw.prChannelId : null,
        prChannelName: typeof raw.prChannelName === "string" ? raw.prChannelName : null,
        prAlertsEnabled: raw.prAlertsEnabled === true,
        cleanupMode:
          raw.cleanupMode === "archive" || raw.cleanupMode === "delete" || raw.cleanupMode === "keep"
            ? raw.cleanupMode
            : "delete",
        askDelayMinutes:
          typeof raw.askDelayMinutes === "number" && Number.isFinite(raw.askDelayMinutes)
            ? raw.askDelayMinutes
            : undefined,
        voiceSttConfigured: raw.voiceSttConfigured === true,
        voiceSttBackend:
          raw.voiceSttBackend === "gemini" || raw.voiceSttBackend === "http" || raw.voiceSttBackend === "cli"
            ? raw.voiceSttBackend
            : null,
        voiceSttModel:
          typeof raw.voiceSttModel === "string" && raw.voiceSttModel.trim()
            ? raw.voiceSttModel.trim()
            : null,
        commands: Array.isArray(raw.commands)
          ? raw.commands.filter((cmd): cmd is string => typeof cmd === "string" && cmd.trim().length > 0)
          : [],
        mappedSessions: Array.isArray(raw.mappedSessions) ? raw.mappedSessions : [],
        mappedSubagents: Array.isArray(raw.mappedSubagents) ? raw.mappedSubagents : [],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      log.debug("failed to fetch /api/discord", { error: message });
    } finally {
      setLoading(false);
    }
  }, [activeCwd]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  const mappedSessions = Array.isArray(status?.mappedSessions) ? status.mappedSessions : [];
  const mappedSubagents = Array.isArray(status?.mappedSubagents) ? status.mappedSubagents : [];
  const slashCommands = Array.isArray(status?.commands) ? status.commands : [];
  const activeCount = mappedSessions.filter((s) => s.status === "active").length;
  const totalMapped = mappedSessions.length;
  const badgeLabel = !status
    ? "…"
    : !status.enabled
      ? "off"
      : `guild (${activeCount}/${totalMapped})`;

  return (
    <div className="border-t border-border mt-1" data-section="discord-status">
      <div className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-muted-foreground hover:bg-accent/30 min-w-0">
        <button
          type="button"
          className="flex items-center gap-1.5 flex-1 min-w-0 text-left focus:outline-none focus:ring-1 focus:ring-primary rounded"
          aria-expanded={open}
          onClick={() => {
            setOpen((prev) => {
              const next = !prev;
              log.debug("discord section toggled", { open: next });
              return next;
            });
          }}
        >
          {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <Hash className="h-3 w-3 shrink-0" />
          <span className="truncate">Discord</span>
          <span
            className={cn(
              "ml-auto text-[10px] font-normal px-1.5 py-0.5 rounded border shrink-0",
              status?.enabled
                ? "text-green-600 dark:text-green-400 border-green-500/30 bg-green-500/10"
                : "text-muted-foreground border-border bg-muted/40",
            )}
          >
            {badgeLabel}
          </span>
        </button>
        <CopyButton
          text={formatDiscordStatusCopyText(status)}
          label="Copy"
          title="Copy Discord status JSON"
        />
      </div>

      {open && (
        <div className="px-3 pb-3 pt-1 space-y-2 text-[11px] bg-muted/10 min-w-0" data-discord-details="true">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">
              Mode: <span className="text-foreground font-medium">{status?.mode ?? "unknown"}</span>
              {status ? ` · Cleanup: ${status.cleanupMode}` : ""}
              {typeof status?.askDelayMinutes === "number"
                ? ` · Ask Delay: ${status.askDelayMinutes === 0 ? "immediate" : `${status.askDelayMinutes}m`}`
                : ""}
            </span>
            <button
              type="button"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted shrink-0"
              onClick={() => void fetchStatus()}
              title="Refresh Discord status"
            >
              <RefreshCw className={cn("h-2.5 w-2.5", loading && "animate-spin")} />
              <span>Refresh</span>
            </button>
          </div>

          {error && (
            <div className="text-[10px] text-red-400 break-all whitespace-pre-wrap">
              Failed to load Discord status: {error}
            </div>
          )}

          {status && !status.enabled && (
            <div className="space-y-1 text-[10px] text-muted-foreground break-words">
              <div>
                Discord bot is disabled. Configure <code className="font-mono">DISCORD_BOT_TOKEN</code>,{" "}
                <code className="font-mono">DISCORD_GUILD_ID</code>, and{" "}
                <code className="font-mono">DISCORD_ALLOWED_USERS</code> in <code className="font-mono">~/.pi/discord.env</code>.
              </div>
              {status.voiceSttConfigured && (
                <div>
                  Voice STT:{" "}
                  <span className="font-mono text-foreground">
                    configured
                    {status.voiceSttBackend
                      ? ` (${status.voiceSttBackend}${status.voiceSttModel ? ` · ${status.voiceSttModel}` : ""})`
                      : ""}
                  </span>
                </div>
              )}
            </div>
          )}

          {status && status.enabled && (
            <div className="space-y-1.5 text-[10px] min-w-0">
              <div className="rounded border border-border bg-card p-2 space-y-1 break-all whitespace-pre-wrap">
                <div>
                  <span className="text-muted-foreground">Enabled: </span>
                  <span className="text-foreground">{String(status.enabled)}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Guild ID: </span>
                  <span className="font-mono text-foreground">{status.guildId ?? "none"}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Active Category ID: </span>
                  <span className="font-mono text-foreground">{status.activeCategoryId ?? "none"}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Archive Category ID: </span>
                  <span className="font-mono text-foreground">{status.archiveCategoryId ?? "none"}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Ask Channel: </span>
                  <span className="font-mono text-foreground">
                    {status.askChannelId
                      ? `${status.askChannelName ? `#${status.askChannelName} ` : ""}(${status.askChannelId})`
                      : "none"}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">PR Ready Channel: </span>
                  <span className="font-mono text-foreground">
                    {!status.prAlertsEnabled
                      ? "disabled"
                      : status.prChannelId
                        ? `${status.prChannelName ? `#${status.prChannelName} ` : ""}(${status.prChannelId})`
                        : "enabled (pending)"}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">Cleanup Mode: </span>
                  <span className="font-mono text-foreground">{status.cleanupMode}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Ask Delay: </span>
                  <span className="font-mono text-foreground">
                    {typeof status.askDelayMinutes === "number"
                      ? status.askDelayMinutes === 0
                        ? "0m (immediate)"
                        : `${status.askDelayMinutes}m`
                      : "1m"}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">Voice STT: </span>
                  <span className="font-mono text-foreground">
                    {status.voiceSttConfigured
                      ? `configured${
                          status.voiceSttBackend
                            ? ` (${status.voiceSttBackend}${status.voiceSttModel ? ` · ${status.voiceSttModel}` : ""})`
                            : ""
                        }`
                      : "not configured"}
                  </span>
                </div>
                {slashCommands.length > 0 && (
                  <div>
                    <span className="text-muted-foreground">Slash Commands ({slashCommands.length}): </span>
                    <span className="font-mono text-foreground">
                      {slashCommands.map((cmd) => `/${cmd}`).join(", ")}
                    </span>
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <div className="text-[10px] font-medium text-muted-foreground">
                  Mapped Session Channels ({mappedSessions.length})
                </div>
                {mappedSessions.length === 0 ? (
                  <div className="text-[10px] text-muted-foreground">No mapped guild channels.</div>
                ) : (
                  <div className="space-y-1">
                    {mappedSessions.map((entry) => (
                      <div
                        key={`${entry.sessionId}:${entry.channelId}`}
                        className="rounded border border-border bg-card p-1.5 space-y-0.5 break-all whitespace-pre-wrap"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-mono font-medium text-foreground">#{entry.channelName}</span>
                          <span
                            className={cn(
                              "px-1 py-0.5 rounded text-[9px] border shrink-0",
                              entry.status === "active"
                                ? "text-green-600 dark:text-green-400 border-green-500/30 bg-green-500/10"
                                : "text-muted-foreground border-border bg-muted/40",
                            )}
                          >
                            {entry.status}
                          </span>
                        </div>
                        <div className="font-mono text-[9px] text-muted-foreground">
                          project: {entry.projectName ?? "none"}
                        </div>
                        <div className="font-mono text-[9px] text-muted-foreground">
                          category: {entry.categoryId ?? "none"}
                        </div>
                        <div className="font-mono text-[9px] text-muted-foreground">
                          channel: {entry.channelId}
                        </div>
                        {entry.headerMessageId && (
                          <div className="font-mono text-[9px] text-muted-foreground">
                            header card: {entry.headerMessageId}
                          </div>
                        )}
                        <div className="font-mono text-[9px] text-muted-foreground">
                          session: {entry.sessionId}
                        </div>
                        {typeof entry.askDelayMinutes === "number" && (
                          <div className="font-mono text-[9px] text-muted-foreground">
                            ask delay:{" "}
                            {entry.askDelayMinutes === 0 ? "0m (immediate)" : `${entry.askDelayMinutes}m`}
                          </div>
                        )}
                        {mappedSubagents
                          .filter((sub) => sub.parentSessionId === entry.sessionId)
                          .map((sub) => (
                            <div
                              key={sub.sessionId}
                              className="mt-1 pl-2 border-l border-border text-[9px] font-mono text-muted-foreground space-y-0.5 break-all whitespace-pre-wrap"
                            >
                              <div className="text-foreground">
                                ⚡ {sub.threadName} ({sub.status})
                              </div>
                              <div>thread: {sub.threadId ?? "parent-channel-fallback"}</div>
                              <div>subagent: {sub.sessionId}</div>
                            </div>
                          ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
