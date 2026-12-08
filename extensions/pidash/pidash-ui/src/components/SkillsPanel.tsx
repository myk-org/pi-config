import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { createLogger } from "@/lib/create-logger";
import { CopyButton } from "@/components/CopyButton";

const log = createLogger("SkillsPanel");

export interface SkillTriggerInfo {
  keywords: string[];
  tools: string[];
  bash: string[];
}

export interface SkillApiItem {
  name: string;
  scope: "project" | "user" | "package";
  origin: "top-level" | "package";
  adoptable: boolean;
  adopted: boolean;
  disableModelInvocation: boolean;
  autoLoadEnabled?: boolean;
  triggers: SkillTriggerInfo;
}

export interface SkillsApiResponse {
  cwd: string;
  projectTrusted?: boolean;
  total: number;
  adoptedCount: number;
  unmarkedAdoptableCount: number;
  triggeredCount: number;
  loaded: SkillApiItem[];
  adopted: string[];
  unmarkedAdoptable: string[];
}

interface Props {
  cwd: string;
  notify?: (msg: string, level?: string) => void;
}

function countTriggers(triggers?: SkillTriggerInfo): number {
  if (!triggers) return 0;
  return triggers.keywords.length + triggers.tools.length + triggers.bash.length;
}

function formatSkillCopyText(skill: SkillApiItem): string {
  const lines = [
    `name: ${skill.name}`,
    `scope: ${skill.scope}`,
    `origin: ${skill.origin}`,
    `adopted: ${skill.adopted}`,
    `disable-model-invocation: ${skill.disableModelInvocation}`,
  ];
  if (skill.triggers.keywords.length > 0) {
    lines.push(`trigger-keywords: ${JSON.stringify(skill.triggers.keywords)}`);
  }
  if (skill.triggers.tools.length > 0) {
    lines.push(`trigger-tools: ${JSON.stringify(skill.triggers.tools)}`);
  }
  if (skill.triggers.bash.length > 0) {
    lines.push(`trigger-bash: ${JSON.stringify(skill.triggers.bash)}`);
  }
  return lines.join("\n");
}

/**
 * #1710 — PiDash Skills & Frontmatter Triggers panel backed by `GET /api/skills`.
 * Every skill card is collapsible by default, renders untruncated trigger lists when
 * expanded, and exposes visible Copy buttons on both the summary section and each skill.
 */
export function SkillsPanel({ cwd, notify }: Props) {
  const [data, setData] = useState<SkillsApiResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const abortRef = useRef<AbortController | null>(null);

  const loadSkills = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      const res = await fetch(`/api/skills${qs}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as SkillsApiResponse;
      if (controller.signal.aborted) return;
      setData(json);
    } catch (err: any) {
      if (err?.name === "AbortError") return;
      const msg = String(err?.message ?? err);
      log.warn("skills_fetch_failed", { cwd, error: msg });
      setError(msg);
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [cwd]);

  useEffect(() => {
    // Clear stale data from the previous workspace immediately so switching sessions
    // never renders or copies another workspace's skills while loading or on error.
    setData(null);
    setError(null);
    setExpanded(new Set());
    void loadSkills();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadSkills]);

  const toggleSkill = (name: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const allCopyText = useMemo(() => {
    if (!data?.loaded?.length) return "";
    return data.loaded.map(formatSkillCopyText).join("\n\n");
  }, [data?.loaded]);

  const header = (
    <div className="flex items-center justify-between gap-2 flex-wrap">
      <span className="text-xs font-semibold text-foreground">Skills</span>
      <div className="flex items-center gap-1">
        {data && data.loaded.length > 0 && (
          <CopyButton
            text={allCopyText}
            label="Copy"
            title="Copy all skills and trigger metadata"
            onCopied={() => notify?.("Copied skills metadata")}
          />
        )}
        <button
          type="button"
          className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted"
          onClick={() => void loadSkills()}
          title="Refresh skills and triggers"
        >
          <RefreshCw className={cn("h-2.5 w-2.5", loading && "animate-spin")} />
          <span>Refresh</span>
        </button>
      </div>
    </div>
  );

  if (error) {
    return (
      <div className="p-3 space-y-2 min-w-0">
        {header}
        <div className="text-xs text-red-400 p-2 rounded bg-red-500/10 border border-red-500/30 space-y-1.5">
          <div className="flex items-center justify-between gap-1">
            <span className="font-medium">Failed to load skills</span>
            <CopyButton
              text={error}
              title="Copy skills error"
              onCopied={() => notify?.("Copied skills error")}
            />
          </div>
          <pre className="text-[10px] whitespace-pre-wrap break-words">{error}</pre>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="p-3 space-y-2 min-w-0">
        {header}
        <div className="text-xs text-muted-foreground py-4 text-center">Loading skills…</div>
      </div>
    );
  }

  return (
    <div className="p-3 space-y-3 min-w-0">
      {header}

      <div className="flex flex-wrap gap-1.5 text-[10px] text-muted-foreground">
        <span className="px-1.5 py-0.5 rounded bg-muted/50 border border-border">
          Total: <strong className="text-foreground">{data.total}</strong>
        </span>
        <span className="px-1.5 py-0.5 rounded bg-muted/50 border border-border">
          Auto-triggered: <strong className="text-foreground">{data.triggeredCount ?? 0}</strong>
        </span>
        <span className="px-1.5 py-0.5 rounded bg-muted/50 border border-border">
          Adopted: <strong className="text-foreground">{data.adoptedCount}</strong>
        </span>
      </div>

      {data.loaded.length === 0 ? (
        <div className="text-xs text-muted-foreground py-4 text-center">No skills discovered for this workspace.</div>
      ) : (
        <div className="space-y-1.5 min-w-0">
          {data.loaded.map((skill) => {
            const isOpen = expanded.has(skill.name);
            const triggerCount = countTriggers(skill.triggers);
            const skillCopy = formatSkillCopyText(skill);
            return (
              <div
                key={skill.name}
                className="rounded border border-border bg-card/40 min-w-0"
                data-skill-name={skill.name}
              >
                <div className="flex items-center justify-between gap-1.5 px-2 py-1.5 min-w-0">
                  <button
                    type="button"
                    className="flex items-center gap-1.5 min-w-0 flex-1 text-left text-xs text-foreground hover:text-primary"
                    onClick={() => toggleSkill(skill.name)}
                    aria-expanded={isOpen}
                  >
                    {isOpen ? (
                      <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                    )}
                    <span className="font-mono text-[11px] font-medium break-all">{skill.name}</span>
                    <span className="px-1 py-0.2 text-[9px] rounded bg-muted text-muted-foreground shrink-0">
                      {skill.scope}
                    </span>
                    {skill.adopted && (
                      <span className="px-1 py-0.2 text-[9px] rounded bg-green-500/15 text-green-600 dark:text-green-400 shrink-0">
                        adopted
                      </span>
                    )}
                    {skill.disableModelInvocation && (
                      <span className="px-1 py-0.2 text-[9px] rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 shrink-0">
                        disabled
                      </span>
                    )}
                    {!skill.disableModelInvocation && triggerCount > 0 && skill.autoLoadEnabled === false && (
                      <span className="px-1 py-0.2 text-[9px] rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 shrink-0">
                        untrusted
                      </span>
                    )}
                    {triggerCount > 0 && (
                      <span className="px-1 py-0.2 text-[9px] rounded bg-primary/15 text-primary shrink-0">
                        {triggerCount} {triggerCount === 1 ? "trigger" : "triggers"}
                      </span>
                    )}
                  </button>
                  <CopyButton
                    text={skillCopy}
                    title={`Copy ${skill.name} metadata`}
                    onCopied={() => notify?.(`Copied ${skill.name}`)}
                  />
                </div>

                {isOpen && (
                  <div className="px-2.5 pb-2.5 pt-1 border-t border-border/60 space-y-2 text-[11px] min-w-0">
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted-foreground">
                      <span>Origin: <strong className="text-foreground">{skill.origin}</strong></span>
                      <span>
                        Maintenance:{" "}
                        <strong className="text-foreground">
                          {skill.adopted ? "adopted" : skill.adoptable ? "unmarked" : "package"}
                        </strong>
                      </span>
                      <span>
                        Auto-load:{" "}
                        <strong className="text-foreground">
                          {skill.disableModelInvocation
                            ? "disabled (disable-model-invocation)"
                            : triggerCount > 0 && skill.autoLoadEnabled === false
                              ? "disabled (untrusted project)"
                              : triggerCount > 0
                                ? "enabled"
                                : "none"}
                        </strong>
                      </span>
                    </div>

                    {triggerCount === 0 ? (
                      <div className="text-[10px] text-muted-foreground italic">
                        No frontmatter triggers configured.
                      </div>
                    ) : (
                      <div className="space-y-1.5 min-w-0">
                        {skill.triggers.keywords.length > 0 && (
                          <div className="space-y-0.5">
                            <div className="text-[10px] font-medium text-muted-foreground">trigger-keywords</div>
                            <div className="flex flex-wrap gap-1">
                              {skill.triggers.keywords.map((kw) => (
                                <code
                                  key={kw}
                                  className="px-1.5 py-0.5 rounded bg-muted/60 text-[10px] font-mono text-foreground break-all whitespace-pre-wrap"
                                >
                                  {kw}
                                </code>
                              ))}
                            </div>
                          </div>
                        )}
                        {skill.triggers.tools.length > 0 && (
                          <div className="space-y-0.5">
                            <div className="text-[10px] font-medium text-muted-foreground">trigger-tools</div>
                            <div className="flex flex-wrap gap-1">
                              {skill.triggers.tools.map((tool) => (
                                <code
                                  key={tool}
                                  className="px-1.5 py-0.5 rounded bg-muted/60 text-[10px] font-mono text-foreground break-all whitespace-pre-wrap"
                                >
                                  {tool}
                                </code>
                              ))}
                            </div>
                          </div>
                        )}
                        {skill.triggers.bash.length > 0 && (
                          <div className="space-y-0.5">
                            <div className="text-[10px] font-medium text-muted-foreground">trigger-bash</div>
                            <div className="flex flex-wrap gap-1">
                              {skill.triggers.bash.map((cmd) => (
                                <code
                                  key={cmd}
                                  className="px-1.5 py-0.5 rounded bg-muted/60 text-[10px] font-mono text-foreground break-all whitespace-pre-wrap"
                                >
                                  {cmd}
                                </code>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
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
}
