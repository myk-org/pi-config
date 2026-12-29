import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { projectName } from "@/components/ProjectTile";
import { sessionRowDisplayLabel } from "@/lib/pidash-ux-helpers";
import { cn } from "@/lib/utils";
import type { SessionInfo } from "@/types";

interface ModelInfo {
  id: string;
  name: string;
  provider: string;
}

interface Props {
  send: (data: object) => void;
  onMessage: (handler: (data: any) => void) => () => void;
  sessionId: string;
  /** The open Pis to choose from; `sessionId` is the chosen one. */
  targets: SessionInfo[];
  onTarget: (session: SessionInfo) => void;
  onCreated: () => void;
  onClose: () => void;
}

/** Tells two sessions of one project apart. */
function targetLabel(s: SessionInfo): string {
  const state = s.activity === "waiting_for_input" ? "waiting for you" : s.activity === "working" ? "working" : "";
  return [sessionRowDisplayLabel(s), s.branch, s.remote && s.machine, state].filter(Boolean).join(" · ");
}

/** #968 D — new session creation: the Pi it runs in, name and initial model. */
export function NewSessionDialog({ send, onMessage, sessionId, targets, onTarget, onCreated, onClose }: Props) {
  const [name, setName] = useState("");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelId, setModelId] = useState("");
  const [filter, setFilter] = useState("");

  const target = targets.find((s) => s.sessionId === sessionId);
  const projects = useMemo(() => {
    const byCwd = new Map<string, SessionInfo[]>();
    for (const s of targets) byCwd.set(s.cwd, [...(byCwd.get(s.cwd) ?? []), s]);
    return [...byCwd].sort(([a], [b]) => projectName(a).localeCompare(projectName(b)));
  }, [targets]);

  useEffect(() => {
    // Each Pi has its own models.
    setModels([]);
    setModelId("");
    send({ type: "pidash-command", command: "list-models", sessionId });
    return onMessage((ev: any) => {
      if (ev.type === "models-list" && ev.models) setModels(ev.models);
    });
  }, [send, onMessage, sessionId]);

  const create = () => {
    if (!target) return;
    send({
      type: "pidash-command",
      sessionId,
      command: "new-session",
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(modelId ? { modelId } : {}),
    });
    onCreated();
  };

  const filtered = models.filter((m) => {
    if (!filter) return true;
    const f = filter.toLowerCase();
    return m.name?.toLowerCase().includes(f) || m.id?.toLowerCase().includes(f) || m.provider?.toLowerCase().includes(f);
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={onClose}>
      <div className="w-[380px] max-w-[90vw] rounded-lg bg-card border border-border shadow-xl p-4 space-y-3" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <span className="text-sm font-bold text-foreground">New session</span>
          <button className="text-muted-foreground hover:text-foreground" onClick={onClose} aria-label="Close"><X className="h-4 w-4" /></button>
        </div>

        <div>
          <label htmlFor="new-session-target" className="text-xs text-muted-foreground">Open it in</label>
          <select
            id="new-session-target"
            className="w-full mt-1 px-2 py-1.5 text-sm rounded bg-background border border-border outline-none focus:border-primary"
            value={target ? sessionId : ""}
            onChange={(e) => { const next = targets.find((s) => s.sessionId === e.target.value); if (next) onTarget(next); }}
          >
            {!target && <option value="" disabled>Choose an open Pi</option>}
            {projects.map(([cwd, sessions]) => (
              <optgroup key={cwd} label={projectName(cwd)}>
                {sessions.map((s) => <option key={s.sessionId} value={s.sessionId}>{targetLabel(s)}</option>)}
              </optgroup>
            ))}
          </select>
          {target && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              The new session takes the place of “{sessionRowDisplayLabel(target)}” in that Pi{target.activity === "working" && ", which is still working"}. The old one stays saved.
            </p>
          )}
        </div>

        <div>
          <label className="text-xs text-muted-foreground">Session name (optional)</label>
          <input
            className="w-full mt-1 px-2 py-1.5 text-sm rounded bg-background border border-border outline-none focus:border-primary"
            placeholder="e.g. issue-973-fix"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
            onKeyDown={(e) => { if (e.key === "Enter") create(); }}
          />
        </div>

        <div>
          <label className="text-xs text-muted-foreground">Initial model (optional)</label>
          <input
            className="w-full mt-1 px-2 py-1.5 text-xs rounded bg-background border border-border outline-none focus:border-primary"
            placeholder="Search models…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="mt-1 max-h-48 overflow-y-auto rounded border border-border">
            {models.length === 0 && <div className="px-2 py-2 text-xs text-muted-foreground">Loading models…</div>}
            {filtered.map((m) => (
              <button
                key={m.id}
                className={cn(
                  "w-full text-left px-2 py-1.5 text-xs hover:bg-accent transition-colors flex justify-between",
                  modelId === m.id && "bg-accent/50",
                )}
                onClick={() => setModelId(m.id)}
              >
                <span className="truncate">{m.name || m.id}</span>
                <span className="text-[10px] text-muted-foreground ml-2 shrink-0">{m.provider}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <button className="px-3 py-1.5 text-xs rounded bg-muted/50 hover:bg-muted" onClick={onClose}>Cancel</button>
          <button className="px-3 py-1.5 text-xs rounded bg-primary text-primary-foreground disabled:opacity-50" disabled={!target} onClick={create}>Create</button>
        </div>
      </div>
    </div>
  );
}
