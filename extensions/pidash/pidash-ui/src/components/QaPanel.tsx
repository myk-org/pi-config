import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, GitBranch, CornerDownRight, RefreshCw, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { createLogger } from "@/lib/create-logger";
import { CopyButton } from "@ui/copy-button";

const log = createLogger("QaPanel");

const QA_LIST_TIMEOUT_MS = 10_000;
const QA_JUMP_TIMEOUT_MS = 15_000;

let qaReqSeq = 0;
function nextQaRequestId(prefix: string): string {
  qaReqSeq += 1;
  return `${prefix}-${Date.now()}-${qaReqSeq}`;
}

interface QaSectionItem {
  index: number;
  kind: "heading" | "item" | "reply";
  label: string;
  lineIndex: number;
}

interface QaLaterReplyItem {
  entryId: string;
  text: string;
  timestamp?: string;
}

interface QaPairItem {
  id: string;
  promptEntryId: string;
  answerEntryId: string;
  jumpTargetEntryId?: string;
  hasUnfinishedToolCall?: boolean;
  question: string;
  questionPreview: string;
  answer: string;
  answerTitle: string;
  sections: QaSectionItem[];
  laterReplies?: QaLaterReplyItem[];
  timestamp?: string;
  label?: string;
  onActiveBranch?: boolean;
}

interface Props {
  sendCmd: (command: string, extra?: Record<string, unknown>) => void;
  onMessage: (handler: (data: any) => void) => () => void;
  notify: (msg: string, level?: string) => void;
}

function formatQuote(label: string): string {
  const safe = label.replace(/^["'`]+|["'`]+$/g, "").replace(/"/g, "'").replace(/:+$/, "").trim() || "earlier answer";
  return `Re: "${safe}" — `;
}

function formatShortTime(ts?: string): string {
  if (!ts) return "";
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function laterReplyTitle(reply: QaLaterReplyItem): string {
  const time = formatShortTime(reply.timestamp);
  return `Later reply${time ? ` · ${time}` : ""}`;
}

/**
 * #1597 — PiDash parity for /qa human Q&A reader:
 * active-branch / all-branches toggle, Pi /tree label badges, [branch] markers,
 * live filter, collapsible-by-default untruncated Q&A cards with Copy buttons,
 * bounded request timeouts, session_tree sync, and native ctx.navigateTree() jump.
 */
export function QaPanel({ sendCmd, onMessage, notify }: Props) {
  const [activePairs, setActivePairs] = useState<QaPairItem[] | null>(null);
  const [allPairs, setAllPairs] = useState<QaPairItem[]>([]);
  const [hasOtherBranches, setHasOtherBranches] = useState(false);
  const [otherBranchPairCount, setOtherBranchPairCount] = useState(0);
  const [canNavigateTree, setCanNavigateTree] = useState(false);
  const [scope, setScope] = useState<"active" | "all">("active");
  const [query, setQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jumpingId, setJumpingId] = useState<string | null>(null);

  const listReqRef = useRef<{ requestId: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const jumpReqRef = useRef<{ requestId: string; timer: ReturnType<typeof setTimeout> } | null>(null);

  const clearListTimer = useCallback(() => {
    if (listReqRef.current) {
      clearTimeout(listReqRef.current.timer);
      listReqRef.current = null;
    }
  }, []);

  const clearJumpTimer = useCallback(() => {
    if (jumpReqRef.current) {
      clearTimeout(jumpReqRef.current.timer);
      jumpReqRef.current = null;
    }
  }, []);

  const requestList = useCallback(() => {
    clearListTimer();
    const requestId = nextQaRequestId("qa-list");
    const timer = setTimeout(() => {
      if (listReqRef.current?.requestId !== requestId) return;
      listReqRef.current = null;
      setRefreshing(false);
      setActivePairs((prev) => prev ?? []);
      setError("Timed out loading Q&A history — no response from session.");
      log.warn("qa_list_timeout", { requestId });
    }, QA_LIST_TIMEOUT_MS);
    listReqRef.current = { requestId, timer };
    setRefreshing(true);
    setError(null);
    log.debug("qa_list_request", { requestId });
    sendCmd("qa-list", { requestId });
  }, [sendCmd, clearListTimer]);

  useEffect(() => {
    clearListTimer();
    clearJumpTimer();
    setActivePairs(null);
    setAllPairs([]);
    setHasOtherBranches(false);
    setOtherBranchPairCount(0);
    setCanNavigateTree(false);
    setScope("active");
    setExpandedIds(new Set());
    setJumpingId(null);
    setError(null);
    requestList();

    const unsub = onMessage((ev: any) => {
      if (ev.type === "qa-list") {
        if (!listReqRef.current || ev.requestId !== listReqRef.current.requestId) {
          return;
        }
        clearListTimer();
        setRefreshing(false);
        if (typeof ev.error === "string" && ev.error) {
          setError(ev.error);
          setActivePairs((prev) => prev ?? []);
          return;
        }
        const nextActive: QaPairItem[] = Array.isArray(ev.activePairs) ? ev.activePairs : [];
        const nextAll: QaPairItem[] = Array.isArray(ev.allPairs) ? ev.allPairs : nextActive;
        setError(null);
        setActivePairs(nextActive);
        setAllPairs(nextAll);
        setHasOtherBranches(Boolean(ev.hasOtherBranches));
        setOtherBranchPairCount(typeof ev.otherBranchPairCount === "number" ? ev.otherBranchPairCount : 0);
        setCanNavigateTree(Boolean(ev.canNavigateTree));
        if (nextActive.length === 0 && nextAll.length > 0) {
          setScope("all");
        }
      }
      if (ev.type === "qa-jump-result") {
        if (!jumpReqRef.current || ev.requestId !== jumpReqRef.current.requestId) {
          return;
        }
        clearJumpTimer();
        setJumpingId(null);
        notify(
          String(ev.message || (ev.ok ? "Jumped in session tree." : "Tree navigation failed.")),
          ev.ok ? "info" : "error",
        );
        if (ev.ok) {
          requestList();
        }
      }
      if (ev.type === "agent_end" || ev.type === "session_switch" || ev.type === "session_tree") {
        requestList();
      }
    });

    // Re-sync when returning to the browser tab so silent terminal /tree label edits appear immediately.
    const handleFocus = () => {
      if (!listReqRef.current) {
        requestList();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible" && !listReqRef.current) {
        requestList();
      }
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      unsub();
      clearListTimer();
      clearJumpTimer();
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [requestList, onMessage, notify, clearListTimer, clearJumpTimer]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleJump = (pair: QaPairItem) => {
    clearJumpTimer();
    const requestId = nextQaRequestId("qa-jump");
    const timer = setTimeout(() => {
      if (jumpReqRef.current?.requestId !== requestId) return;
      jumpReqRef.current = null;
      setJumpingId(null);
      notify("Timed out jumping in session tree — no response from session.", "error");
      log.warn("qa_jump_timeout", { pairId: pair.id, requestId });
    }, QA_JUMP_TIMEOUT_MS);
    jumpReqRef.current = { requestId, timer };
    setJumpingId(pair.id);
    log.debug("qa_jump_click", { pairId: pair.id, requestId });
    sendCmd("qa-jump", { pairId: pair.id, requestId });
  };

  const scopedPairs = useMemo(
    () => (scope === "all" ? allPairs : (activePairs ?? [])),
    [scope, allPairs, activePairs],
  );

  const visiblePairs = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return scopedPairs;
    return scopedPairs.filter((pair) => {
      const replies = (pair.laterReplies ?? []).map((reply) => reply.text).join("\n");
      const haystack = `${pair.question}\n${pair.answer}\n${replies}\n${pair.label ?? ""}`.toLowerCase();
      return tokens.every((tok) => haystack.includes(tok));
    });
  }, [scopedPairs, query]);

  return (
    <div className="p-3 space-y-2.5 min-w-0 max-w-full overflow-x-hidden">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">Human Q&amp;A</span>
        <div className="flex items-center gap-1.5">
          {hasOtherBranches && (
            <button
              type="button"
              onClick={() => setScope((s) => (s === "active" ? "all" : "active"))}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border transition-colors",
                scope === "all"
                  ? "border-primary/50 bg-primary/15 text-primary"
                  : "border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted",
              )}
              title={scope === "all" ? "Show active branch only" : "Show all branches"}
            >
              <GitBranch className="h-2.5 w-2.5" />
              <span>{scope === "all" ? "All branches" : `Active (+${otherBranchPairCount})`}</span>
            </button>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted"
            onClick={requestList}
            title="Refresh Q&A history"
          >
            <RefreshCw className={cn("h-2.5 w-2.5", refreshing && "animate-spin")} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      <div className="relative">
        <Search className="h-3 w-3 absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter questions, answers, or labels…"
          className="w-full pl-6 pr-2 py-1 text-xs rounded border border-border bg-background text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
        />
      </div>

      {error && (
        <div className="text-xs text-red-400 p-2 rounded bg-red-500/10 border border-red-500/30 flex items-start justify-between gap-2 min-w-0 overflow-x-hidden">
          <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">{error}</span>
          <CopyButton text={error} title="Copy Q&A error" onCopied={() => notify("Copied Q&A error")} />
        </div>
      )}

      {activePairs === null && !error && (
        <div className="text-xs text-muted-foreground py-4 text-center">Loading…</div>
      )}

      {activePairs !== null && !error && visiblePairs.length === 0 && (
        <div className="text-xs text-muted-foreground py-2">
          {query.trim()
            ? `No Q&A pairs matching "${query.trim()}".`
            : scope === "active" && hasOtherBranches
              ? "No human Q&A pairs on the active branch. Switch to All branches above."
              : "No human Q&A pairs in this session yet."}
        </div>
      )}

      <div className="space-y-1.5 min-w-0">
        {visiblePairs.map((pair) => {
          const isOpen = expandedIds.has(pair.id);
          const time = formatShortTime(pair.timestamp);
          const laterReplies = pair.laterReplies ?? [];
          const fullText = [
            `Q: ${pair.question}\n\nA:\n${pair.answer}`,
            ...laterReplies.map((reply) => `${laterReplyTitle(reply)}:\n${reply.text}`),
          ].join("\n\n");
          const canJump = canNavigateTree && !pair.hasUnfinishedToolCall;
          return (
            <div
              key={pair.id}
              className="rounded border border-border bg-card/50 min-w-0 max-w-full overflow-x-hidden"
            >
              <div className="flex items-start gap-1.5 p-2 min-w-0 max-w-full">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => toggleExpand(pair.id)}
                  className="flex-1 flex items-start gap-1.5 text-left min-w-0 max-w-full hover:text-foreground"
                >
                  {isOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 mt-0.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 mt-0.5 shrink-0 text-muted-foreground" />
                  )}
                  <div className="flex-1 min-w-0 max-w-full space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1 min-w-0 max-w-full">
                      {pair.label && (
                        <span className="px-1 py-0.2 text-[10px] rounded bg-amber-500/15 text-amber-400 border border-amber-500/30 min-w-0 max-w-full [overflow-wrap:anywhere]">
                          [{pair.label}]
                        </span>
                      )}
                      {scope === "all" && pair.onActiveBranch === false && (
                        <span className="px-1 py-0.2 text-[10px] rounded bg-muted text-muted-foreground border border-border shrink-0">
                          [branch]
                        </span>
                      )}
                      <span className="text-xs font-medium text-foreground min-w-0 max-w-full [overflow-wrap:anywhere]">
                        {pair.questionPreview}
                      </span>
                    </div>
                    <div className="text-[11px] text-muted-foreground min-w-0 max-w-full [overflow-wrap:anywhere]">
                      → {pair.answerTitle}
                      {time ? ` · ${time}` : ""}
                      {laterReplies.length > 0 ? ` · +${laterReplies.length} later` : ""}
                    </div>
                  </div>
                </button>
                <div className="flex items-center gap-1 shrink-0">
                  {canJump && (
                    <button
                      type="button"
                      disabled={jumpingId === pair.id}
                      onClick={() => handleJump(pair)}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50"
                      title="Jump to this Q&A in the session tree"
                    >
                      <CornerDownRight className="h-2.5 w-2.5" />
                      <span>{jumpingId === pair.id ? "…" : "Jump"}</span>
                    </button>
                  )}
                  <CopyButton
                    text={fullText}
                    title="Copy Q&A"
                    onCopied={() => notify("Copied Q&A")}
                  />
                </div>
              </div>

              {isOpen && (
                <div className="px-2.5 pb-2.5 pt-1 border-t border-border/60 space-y-2 min-w-0 max-w-full overflow-x-hidden">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                        Question
                      </span>
                      <CopyButton
                        text={pair.question}
                        title="Copy question"
                        onCopied={() => notify("Copied question")}
                      />
                    </div>
                    <pre className="text-xs whitespace-pre-wrap min-w-0 max-w-full [overflow-wrap:anywhere] font-sans text-foreground">
                      {pair.question}
                    </pre>
                  </div>

                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                        Answer
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        <CopyButton
                          text={formatQuote(pair.answerTitle)}
                          label="Copy quote"
                          title="Copy quote prefix"
                          onCopied={() => notify("Copied quote prefix")}
                        />
                        <CopyButton
                          text={pair.answer}
                          title="Copy full answer"
                          onCopied={() => notify("Copied full answer")}
                        />
                      </div>
                    </div>
                    <pre className="text-xs whitespace-pre-wrap min-w-0 max-w-full [overflow-wrap:anywhere] font-sans text-foreground/90">
                      {pair.answer}
                    </pre>
                  </div>

                  {laterReplies.map((reply) => (
                    <div key={reply.entryId} className="space-y-1 pt-1 border-t border-border/40 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                          {laterReplyTitle(reply)}
                        </span>
                        <CopyButton
                          text={reply.text}
                          title="Copy later reply"
                          onCopied={() => notify("Copied later reply")}
                        />
                      </div>
                      <pre className="text-xs whitespace-pre-wrap min-w-0 max-w-full [overflow-wrap:anywhere] font-sans text-foreground/90">
                        {reply.text}
                      </pre>
                    </div>
                  ))}

                  {pair.sections.length > 0 && (
                    <div className="space-y-1 pt-1 border-t border-border/40 min-w-0">
                      <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                        Quotable Sections
                      </span>
                      <div className="space-y-1 min-w-0">
                        {pair.sections.map((sec) => (
                          <div
                            key={`${pair.id}-sec-${sec.index}`}
                            className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground min-w-0"
                          >
                            <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">
                              [{sec.index}] {sec.label}
                            </span>
                            <CopyButton
                              text={formatQuote(sec.label)}
                              label="Copy quote"
                              title={`Copy quote for section ${sec.index}`}
                              onCopied={() => notify(`Copied section ${sec.index} quote`)}
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
