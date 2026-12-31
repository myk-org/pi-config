import { useEffect, useMemo, useState } from "react";
import { FileDiff, GitBranch, Plus } from "lucide-react";
import { Button, buttonVariants } from "@ui/button";
import { AskPromptCard } from "@/components/MessageList";
import { DecisionModelSection } from "@/components/DecisionModelSection";
import { DiscordStatusSection } from "@/components/DiscordStatusSection";
import { HubStatus } from "@/components/HubStatus";
import { buildPidiffUrl } from "@/components/InfoBar";
import { ProjectTile, projectName } from "@ui/project-tile";
import { SkillsSection } from "@/components/SkillsSection";
import { usePendingPrompts } from "@/hooks/usePendingPrompts";
import { isSessionWaitingForInput, sessionRowDisplayLabel, type SidebarSessionPartitions } from "@/lib/pidash-ux-helpers";
import { createLogger } from "@/lib/create-logger";
import { cn } from "@/lib/utils";
import type { MessageRole, SessionInfo } from "@/types";
import { promptMessage } from "../../../../shared/pidash-transcript-reducer.ts";
import { formatSessionCostUsd } from "../../../../shared/session-usage.ts";

const log = createLogger("Overview");

interface Props {
  /** All sessions that are not archived, grouped by state. */
  byState: SidebarSessionPartitions;
  activeCwd: string | null;
  statsRevision: string;
  extraAttentionIds?: ReadonlySet<string>;
  connected: boolean;
  hasSession: boolean;
  hotkeysPaused: boolean;
  onOpen: (s: SessionInfo) => void;
  onAnswer: (sessionId: string, promptId: string, value: string) => void;
  onNewSession?: () => void;
  send: (data: object) => void;
  onMessage: (handler: (data: any) => void) => () => void;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function SessionRow({ s, nested, onOpen }: { s: SessionInfo; nested: boolean; onOpen: Props["onOpen"] }) {
  const cost = typeof s.sessionCostUsd === "number" && s.sessionCostUsd > 0 ? formatSessionCostUsd(s.sessionCostUsd) : "";
  const place = s.machine || s.containerName || (s.container ? "container" : "");
  return (
    <button
      type="button"
      onClick={() => onOpen(s)}
      className={cn(
        "grid w-full cursor-pointer grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_4.5rem] items-center gap-4 border-b border-border px-2.5 py-2.5 text-left text-[13px] hover:bg-accent/50 max-lg:grid-cols-[minmax(0,1fr)_4.5rem]",
        nested && "pl-9",
        !s.active && "text-muted-foreground",
      )}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <ProjectTile cwd={s.projectRoot || s.cwd} />
        <span className="min-w-0">
          <span className="block truncate font-medium">{sessionRowDisplayLabel(s)}</span>
          <span className="block truncate text-xs text-muted-foreground" title={s.cwd}>
            {projectName(s.projectRoot || s.cwd)}{s.subagentChild ? ", subagent" : s.supervisedPeer ? ", peer" : ""}{s.active ? "" : ", offline"}
          </span>
        </span>
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground max-lg:hidden">
        {s.branch && (
          <>
            <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{s.branch}</span>
            {s.gitChanges ? <span className="shrink-0 text-red-600 dark:text-red-400" title={plural(s.gitChanges, "changed file")}>~{s.gitChanges}</span> : null}
          </>
        )}
      </span>
      <span className="truncate text-muted-foreground max-lg:hidden">{s.model}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground max-lg:hidden">
        <span className="truncate" title={place}>{place}</span>
        {s.active && s.afkActive && <span className="shrink-0 rounded bg-amber-500/15 px-1 font-semibold text-amber-700 dark:text-amber-300">AFK</span>}
      </span>
      <span className="text-right tabular-nums text-muted-foreground">{cost}</span>
    </button>
  );
}

/** Opens PiDiff with the list of all sessions. Not shown while PiDiff is off or out of reach. */
function PidiffLink({ connected }: { connected: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const ask = () => {
      fetch("/api/daemons", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (live) setUrl(buildPidiffUrl(null, data?.pidiff?.running ? data.pidiff.port : null, undefined, data?.pidiff?.bind, data?.lanHost));
        })
        .catch((err) => log.warn("failed to ask for the PiDiff address", { err: String(err) }));
    };
    ask();
    window.addEventListener("focus", ask);
    return () => {
      live = false;
      window.removeEventListener("focus", ask);
    };
  }, [connected]);
  if (!url) return null;
  return (
    <a href={url} target="_blank" rel="noreferrer" title="Open PiDiff with all sessions" className={buttonVariants({ size: "sm", variant: "outline" })}>
      <FileDiff className="mr-1 size-4" aria-hidden="true" />PiDiff
    </a>
  );
}

/** All sessions by state, the questions that wait for an answer, and the state of the system. */
export function Overview({
  byState, activeCwd, statsRevision, extraAttentionIds, connected, hasSession, hotkeysPaused,
  onOpen, onAnswer, onNewSession, send, onMessage,
}: Props) {
  const sessions = useMemo(() => [...byState.groups.flatMap((g) => g.sessions), ...byState.orphanSubagents], [byState]);
  const waiting = useMemo(() => sessions.filter((s) => isSessionWaitingForInput(s, extraAttentionIds)), [sessions, extraAttentionIds]);
  // Subagents are read-only in PiDash: they are listed, not answered.
  const answerable = useMemo(() => waiting.filter((s) => s.subagentChild !== true), [waiting]);
  const prompts = usePendingPrompts(connected, answerable, send, onMessage);
  const subagentsOf = (s: SessionInfo) => byState.subagentsByParent.get(s.sessionId) ?? [];
  const size = (id: string) => byState.groups.find((g) => g.id === id)?.nodes.length ?? 0;
  const spent = sessions.reduce((sum, s) => sum + (s.active && !s.subagentChild ? s.sessionCostUsd ?? 0 : 0), 0);
  const hotkeyPrompt = answerable.flatMap((s) => prompts.get(s.sessionId) ?? []).find((r) => r.method === "select")?.id;
  const heading = waiting.length > 0
    ? `${plural(waiting.length, "session")} ${waiting.length === 1 ? "needs" : "need"} you`
    : "Nothing needs you";

  return (
    <main data-testid="pidash-overview" className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-6xl space-y-7 px-7 py-6 max-md:px-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">{heading}</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {size("state:working")} working, {size("state:idle")} idle.
              {spent > 0 && ` ${formatSessionCostUsd(spent)} spent across open sessions.`}
              {!hasSession && " Select a session to open it."}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <PidiffLink connected={connected} />
            {onNewSession && (
              <Button size="sm" className="bg-blue-600 text-white hover:bg-blue-700" onClick={onNewSession}>
                <Plus className="mr-1 size-4" aria-hidden="true" />New session
              </Button>
            )}
          </div>
        </div>

        {waiting.length > 0 && (
          <section aria-label="Questions">
            <h2 className="mb-2 text-sm font-semibold">Needs you</h2>
            <div className="space-y-2.5">
              {waiting.map((s) => (
                <div key={s.sessionId} data-overview-waiting={s.sessionId} className="rounded-xl border border-amber-500/40 bg-card p-3.5">
                  <div className="flex items-center gap-2.5">
                    <ProjectTile cwd={s.projectRoot || s.cwd} />
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                      {sessionRowDisplayLabel(s)} <span className="font-normal text-muted-foreground">{projectName(s.projectRoot || s.cwd)}</span>
                    </span>
                    <Button size="sm" variant="outline" onClick={() => onOpen(s)}>Open chat</Button>
                  </div>
                  {prompts.get(s.sessionId) === null && (
                    <p role="alert" className="mt-2 text-xs text-muted-foreground">The question could not be loaded. Open the chat to see it.</p>
                  )}
                  {(prompts.get(s.sessionId) ?? []).map((req) => (
                    <div key={req.id} className="mt-2.5">
                      <AskPromptCard
                        msg={{ id: req.id, role: "ask_user" as MessageRole, timestamp: req.timestamp, ...promptMessage(req) }}
                        framed={false}
                        hotkeyEnabled={!hotkeysPaused && req.id === hotkeyPrompt}
                        onAskResponse={(id, value) => onAnswer(s.sessionId, id, value)}
                      />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </section>
        )}

        {byState.groups.filter((g) => g.id !== "state:needs-you" || g.sessions.length > g.nodes.length).map((g) => (
          <section key={g.id} aria-label={g.name}>
            <h2 className="mb-1 text-sm font-semibold">{g.id === "state:needs-you" ? "Peers and subagents of these sessions" : g.name}</h2>
            {g.nodes.map((n) => (
              <div key={n.session.sessionId}>
                {g.id !== "state:needs-you" && <SessionRow s={n.session} nested={false} onOpen={onOpen} />}
                {[...subagentsOf(n.session), ...n.children.flatMap((c) => [c, ...subagentsOf(c)])].map((c) => (
                  <SessionRow key={c.sessionId} s={c} nested onOpen={onOpen} />
                ))}
              </div>
            ))}
          </section>
        ))}
        {byState.orphanSubagents.length > 0 && (
          <section aria-label="Subagents">
            <h2 className="mb-1 text-sm font-semibold">Subagents</h2>
            {byState.orphanSubagents.map((s) => <SessionRow key={s.sessionId} s={s} nested={false} onOpen={onOpen} />)}
          </section>
        )}
        {sessions.length === 0 && <p className="text-sm text-muted-foreground">No sessions. Start pi in a project and it shows up here.</p>}

        <section aria-label="System">
          <h2 className="mb-2 text-sm font-semibold">System</h2>
          <div className="grid items-start gap-3 md:grid-cols-2 [&>*]:min-w-0 [&>*]:rounded-xl [&>*]:border [&>*]:border-border [&>*]:bg-card [&_[data-section]]:mt-0 [&_[data-section]]:border-t-0">
            <div className="overflow-hidden"><DecisionModelSection activeCwd={activeCwd} statsRevision={statsRevision} /></div>
            <div className="overflow-hidden"><SkillsSection activeCwd={activeCwd} /></div>
            <div className="overflow-hidden"><DiscordStatusSection activeCwd={activeCwd} /></div>
            <div className="overflow-hidden empty:hidden"><HubStatus connected={connected} card /></div>
          </div>
        </section>
      </div>
    </main>
  );
}
