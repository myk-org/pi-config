import { useMemo, useState } from "react";
import { Box, ChevronsUpDown, GitBranch, Search } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { ProjectTile } from "@ui/project-tile";
import { cn } from "@/lib/utils";
import type { PiSession } from "../types";

export const PILL = "inline-flex items-center gap-1 rounded-[5px] px-1.5 py-px text-[11px] font-medium whitespace-nowrap";

/** A session is often named after its repo, then the name is shown once. */
export function sessionTitle(session: PiSession, repoLabel: string): string {
  return session.peerName && session.peerName !== session.repo ? session.peerName : repoLabel;
}

function SessionLines({ session, repoLabel }: { session: PiSession; repoLabel: string }) {
  const title = sessionTitle(session, repoLabel);
  return (
    <>
      <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <ProjectTile cwd={session.repo || session.cwd} />
        <span className="truncate">{repoLabel}</span>
      </span>
      {title !== repoLabel && <span className="mt-0.5 block truncate font-medium text-foreground">{title}</span>}
      <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
        {session.sandbox === "podman" ? <Box className="size-3 shrink-0" /> : <GitBranch className="size-3 shrink-0" />}
        <span className="truncate">{session.branch || "no branch"}</span>
      </span>
    </>
  );
}

/** All sessions as cards, for the page without a chosen session. */
export function SessionList({ sessions, repoLabelOf, onSelect }: {
  sessions: readonly PiSession[];
  repoLabelOf: (session: PiSession) => string;
  onSelect: (session: PiSession) => void;
}) {
  return (
    <main data-pidiff-session-list="true" className="min-w-0 flex-1 overflow-y-auto px-3 py-4 md:px-6">
      <h2 className="mb-2.5 text-sm font-semibold">Choose a session</h2>
      <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
        {[...sessions].sort((a, b) => repoLabelOf(a).localeCompare(repoLabelOf(b))).map((session) => (
          <button
            key={session.sessionId}
            type="button"
            data-session-id={session.sessionId}
            onClick={() => onSelect(session)}
            className="min-w-0 cursor-pointer rounded-xl border border-border bg-card px-3.5 py-3 text-left hover:border-muted-foreground"
          >
            <SessionLines session={session} repoLabel={repoLabelOf(session)} />
          </button>
        ))}
      </div>
    </main>
  );
}

export function SessionPicker({
  sessions,
  active,
  repoLabelOf,
  onSelect,
}: {
  sessions: readonly PiSession[];
  active: PiSession | null;
  repoLabelOf: (session: PiSession) => string;
  onSelect: (session: PiSession) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const text = query.trim().toLowerCase();
    return sessions
      .map((session) => ({ session, label: [repoLabelOf(session), session.peerName, session.branch].join(" ") }))
      .filter(({ label }) => label.toLowerCase().includes(text))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [sessions, query, repoLabelOf]);

  if (sessions.length <= (active ? 1 : 0)) {
    return (
      <div className="mx-2.5 rounded-xl border border-border bg-card px-2.5 py-2">
        {active ? <SessionLines session={active} repoLabel={repoLabelOf(active)} />
          : <span className="text-muted-foreground">Waiting for session...</span>}
      </div>
    );
  }

  const change = (next: boolean) => {
    setOpen(next);
    setQuery("");
  };
  return (
    <div className="mx-2.5" data-pidiff-session-picker="true">
      <Popover open={open} onOpenChange={change}>
        <PopoverTrigger
          title="Choose a Pi session"
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl border border-border bg-card px-2.5 py-2 text-left hover:border-muted-foreground"
        >
          <span className="min-w-0 flex-1">
            {active ? <SessionLines session={active} repoLabel={repoLabelOf(active)} />
              : <span className="text-muted-foreground">Choose a session</span>}
          </span>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
        </PopoverTrigger>
        <PopoverContent side="bottom" className="w-[300px] max-w-[calc(100vw-8px)] rounded-xl p-1.5 text-[13px]">
          <label className="mb-1 flex h-8 items-center gap-2 rounded-lg border border-border bg-background px-2.5 text-muted-foreground">
            <Search className="size-3.5" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a session"
              aria-label="Find a session"
              className="min-w-0 flex-1 bg-transparent text-foreground outline-none"
            />
          </label>
          <div className="max-h-[60vh] overflow-y-auto">
            {shown.map(({ session }) => (
              <button
                key={session.sessionId}
                type="button"
                data-session-id={session.sessionId}
                aria-current={session.sessionId === active?.sessionId ? "true" : undefined}
                onClick={() => {
                  onSelect(session);
                  change(false);
                }}
                className={cn(
                  "block w-full min-w-0 cursor-pointer rounded-lg px-2 py-1.5 text-left",
                  session.sessionId === active?.sessionId ? "bg-accent" : "hover:bg-accent/50",
                )}
              >
                <SessionLines session={session} repoLabel={repoLabelOf(session)} />
              </button>
            ))}
            {shown.length === 0 && <div className="px-2 py-3 text-muted-foreground">No session found</div>}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
