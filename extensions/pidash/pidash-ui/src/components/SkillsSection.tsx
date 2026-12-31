import { useCallback, useEffect, useRef, useState } from "react";
import { BookOpen, ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { CopyButton } from "@ui/copy-button";
import { createLogger } from "@/lib/create-logger";

const log = createLogger("SkillsSection");

export interface SkillApiEntry {
  name: string;
  scope: "project" | "user" | "package";
  origin: "top-level" | "package";
  adoptable: boolean;
  adopted: boolean;
  requireBeforeWork: boolean;
  /** Adopted, but not improved with the current version of the skill-builder skill. */
  outdated: boolean;
}

export interface SkillsApiData {
  cwd: string;
  total: number;
  adoptedCount: number;
  unmarkedAdoptableCount: number;
  requireBeforeWorkCount: number;
  loaded: SkillApiEntry[];
  adopted: string[];
  unmarkedAdoptable: string[];
  requireBeforeWork: string[];
  builderVersion: number | null;
  outdatedCount: number;
  outdated: string[];
}

export function formatSkillsCopyText(data: SkillsApiData | null): string {
  if (!data) return "Skills data unavailable";
  return JSON.stringify(data, null, 2);
}

function normalizeSkillEntry(raw: unknown): SkillApiEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== "string" || !r.name) return null;
  const scope = r.scope === "project" || r.scope === "user" || r.scope === "package" ? r.scope : "user";
  const origin = r.origin === "package" ? "package" : "top-level";
  return {
    name: r.name,
    scope,
    origin,
    adoptable: Boolean(r.adoptable),
    adopted: Boolean(r.adopted),
    requireBeforeWork: Boolean(r.requireBeforeWork),
    outdated: Boolean(r.outdated),
  };
}

/**
 * Collapsible Skills sidebar card (#2058).
 * Collapsed by default, shows full untruncated list of loaded skills when expanded,
 * and exposes a visible Copy button for the entire section.
 */
export function SkillsSection({ activeCwd }: { activeCwd?: string | null } = {}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<SkillsApiData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastCwdRef = useRef<string | null | undefined>(activeCwd);

  const fetchSkills = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    if (lastCwdRef.current !== activeCwd) {
      lastCwdRef.current = activeCwd;
      setData(null);
    }
    setLoading(true);
    setError(null);
    try {
      const url =
        activeCwd && activeCwd.trim()
          ? `/api/skills?cwd=${encodeURIComponent(activeCwd.trim())}`
          : "/api/skills";
      const res = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const raw = (await res.json()) as Partial<SkillsApiData> | null;
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      if (!raw || typeof raw !== "object" || !Array.isArray(raw.loaded)) {
        setData(null);
        return;
      }
      const loaded = raw.loaded
        .map(normalizeSkillEntry)
        .filter((entry): entry is SkillApiEntry => entry !== null);
      const adopted = Array.isArray(raw.adopted)
        ? raw.adopted.filter((s): s is string => typeof s === "string")
        : loaded.filter((s) => s.adopted).map((s) => s.name);
      const unmarkedAdoptable = Array.isArray(raw.unmarkedAdoptable)
        ? raw.unmarkedAdoptable.filter((s): s is string => typeof s === "string")
        : loaded.filter((s) => s.adoptable && !s.adopted).map((s) => s.name);
      const requireBeforeWork = Array.isArray(raw.requireBeforeWork)
        ? raw.requireBeforeWork.filter((s): s is string => typeof s === "string")
        : loaded.filter((s) => s.requireBeforeWork).map((s) => s.name);
      const outdated = loaded.filter((s) => s.outdated).map((s) => s.name);

      setData({
        cwd: typeof raw.cwd === "string" ? raw.cwd : activeCwd ?? "",
        total: typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : loaded.length,
        adoptedCount:
          typeof raw.adoptedCount === "number" && Number.isFinite(raw.adoptedCount)
            ? raw.adoptedCount
            : adopted.length,
        unmarkedAdoptableCount:
          typeof raw.unmarkedAdoptableCount === "number" && Number.isFinite(raw.unmarkedAdoptableCount)
            ? raw.unmarkedAdoptableCount
            : unmarkedAdoptable.length,
        requireBeforeWorkCount:
          typeof raw.requireBeforeWorkCount === "number" && Number.isFinite(raw.requireBeforeWorkCount)
            ? raw.requireBeforeWorkCount
            : requireBeforeWork.length,
        loaded,
        adopted,
        unmarkedAdoptable,
        requireBeforeWork,
        builderVersion: typeof raw.builderVersion === "number" ? raw.builderVersion : null,
        outdatedCount: outdated.length,
        outdated,
      });
    } catch (err) {
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      log.debug("failed to fetch /api/skills", { error: message });
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [activeCwd]);

  useEffect(() => {
    void fetchSkills();
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchSkills]);

  const badgeLabel = !data
    ? "…"
    : data.requireBeforeWorkCount > 0
      ? `${data.total} · ${data.requireBeforeWorkCount} req`
      : `${data.total}`;

  return (
    <div className="border-t border-border mt-1" data-section="skills-status">
      <div className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-muted-foreground hover:bg-accent/30 min-w-0">
        <button
          type="button"
          className="flex items-center gap-1.5 flex-1 min-w-0 text-left focus:outline-none focus:ring-1 focus:ring-primary rounded"
          aria-expanded={open}
          onClick={() => {
            const next = !open;
            setOpen(next);
            log.debug("skills section toggled", { open: next });
            if (next) {
              void fetchSkills();
            }
          }}
        >
          {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <BookOpen className="h-3 w-3 shrink-0" />
          <span className="truncate">Skills</span>
          <span
            className={cn(
              "ml-auto text-[10px] font-normal px-1.5 py-0.5 rounded border shrink-0",
              data && data.requireBeforeWorkCount > 0
                ? "text-amber-600 dark:text-amber-400 border-amber-500/30 bg-amber-500/10"
                : "text-muted-foreground border-border bg-muted/40",
            )}
          >
            {badgeLabel}
          </span>
        </button>
        <button
          type="button"
          className="inline-flex items-center justify-center p-1 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0"
          onClick={() => void fetchSkills()}
          title="Refresh skills"
          aria-label="Refresh skills"
        >
          <RefreshCw className={cn("h-2.5 w-2.5", loading && "animate-spin")} />
        </button>
        <CopyButton
          text={formatSkillsCopyText(data)}
          label="Copy"
          title="Copy skills JSON"
        />
      </div>

      {open && (
        <div
          className="px-3 pb-3 pt-1 space-y-2 text-[11px] bg-muted/10 min-w-0"
          data-skills-details="true"
        >
          {error && (
            <div className="text-[10px] text-red-400 break-all whitespace-pre-wrap">
              Failed to load skills: {error}
            </div>
          )}

          {data && (
            <div className="text-[10px] text-muted-foreground break-words">
              Total: <span className="font-mono text-foreground">{data.total}</span>
              {" · "}Adopted: <span className="font-mono text-foreground">{data.adoptedCount}</span>
              {" · "}Require before work:{" "}
              <span className="font-mono text-foreground">{data.requireBeforeWorkCount}</span>
              {" · "}Outdated: <span className="font-mono text-foreground">{data.outdatedCount}</span>
            </div>
          )}

          {data && data.loaded.length === 0 && (
            <div className="text-[10px] text-muted-foreground">No skills loaded</div>
          )}

          {data && data.loaded.length > 0 && (
            <ul className="space-y-1 min-w-0">
              {data.loaded.map((skill) => (
                <li
                  key={`${skill.scope}:${skill.name}`}
                  className="rounded border border-border bg-card px-2 py-1.5 space-y-1 min-w-0"
                >
                  <div className="font-mono text-[10px] text-foreground break-all">{skill.name}</div>
                  <div className="flex flex-wrap items-center gap-1 text-[9px]">
                    <span className="px-1 py-0.5 rounded border border-border bg-muted/40 text-muted-foreground">
                      {skill.scope}
                    </span>
                    {skill.adopted && (
                      <span className="px-1 py-0.5 rounded border border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400">
                        adopted
                      </span>
                    )}
                    {skill.outdated && (
                      <span
                        data-badge="outdated"
                        title={`Not improved with skill-builder version ${data.builderVersion}`}
                        className="px-1 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                      >
                        outdated
                      </span>
                    )}
                    {skill.requireBeforeWork && (
                      <span
                        data-badge="require-before-work"
                        className="px-1 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                      >
                        require-before-work
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {!data && !error && (
            <div className="text-[10px] text-muted-foreground">
              {loading ? "Loading…" : "No skills loaded"}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
