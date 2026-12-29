import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@ui/collapsible";
import { Bot, Brain, ChevronRight, ChevronDown, CircleHelp, Copy, Check, FilePen, FileText, Info, Terminal, Wrench, type LucideIcon } from "lucide-react";
import { MessageText } from "@/components/MessageText";
import { PromptRail, type RailPrompt } from "@/components/PromptRail";
import { cn } from "@/lib/utils";
import type { ChatMessage, CompactCustomSummary } from "@/types";
import {
  findActiveSelectHotkeyId,
  formatCompactCustomSearchText,
  formatToolCallSummary,
  isEditableTarget,
  resolvePromptOptionIndex,
  shouldSubmitMultilineAnswer,
  stripToolResultPrefix,
  trimMessageDisplayText,
} from "@/lib/pidash-ux-helpers";

import { createLogger } from "@/lib/create-logger";

const log = createLogger("MessageList");

interface Props {
  messages: ChatMessage[];
  searchQuery?: string;
  searchType?: string;
  streaming?: boolean;
  scrollKey?: number;
  onAskResponse?: (id: string, value: string) => void;
  promptHotkeysPaused?: boolean;
}

function formatClock(ts?: number): string {
  if (ts == null) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const ROLE_ICONS: Record<string, LucideIcon> = {
  thinking: Brain, system: Info, bash: Terminal, read: FileText, edit: FilePen, write: FilePen, subagent: Bot, ask_user: CircleHelp,
};

function RoleIcon({ role }: { role: string }) {
  const Icon = ROLE_ICONS[role] ?? Wrench;
  return <Icon className={cn("size-3.5 shrink-0", role === "thinking" ? "text-violet-500 dark:text-violet-400" : "text-muted-foreground")} aria-hidden="true" />;
}

function fk(n: number): string {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(n);
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m${rem}s` : `${m}m`;
}

function getSearchableMessageText(msg: ChatMessage): string {
  const isOrdinaryChatCard =
    (msg.role === "user" || msg.role === "assistant") &&
    !msg.className?.startsWith("ask|") &&
    !msg.className?.startsWith("ask-answered|");
  return isOrdinaryChatCard ? trimMessageDisplayText(msg.text) : msg.text;
}

type Item = { call: ChatMessage; result: ChatMessage } | ChatMessage;

function isStep(item: Item): boolean {
  if ("call" in item) return true;
  return item.role !== "user" && item.role !== "assistant" && item.role !== "system" && !item.meta?.compactCustom
    && !item.className?.startsWith("ask|") && !item.className?.startsWith("ask-answered|");
}

const MAX_OPEN_STEPS = 6;

/** The steps of one turn. A long turn shows its last ones, and all of them after a click or while searching. */
function Steps({ items, searchQuery }: { items: Item[]; searchQuery?: string }) {
  const [showAll, setShowAll] = useState(false);
  const hidden = showAll || searchQuery || items.length <= MAX_OPEN_STEPS ? 0 : items.length - MAX_OPEN_STEPS;
  return (
    <div data-testid="chat-steps" className="min-w-0 border-y border-border py-1.5">
      {(hidden > 0 || (showAll && items.length > MAX_OPEN_STEPS)) && (
        <button
          type="button"
          aria-expanded={hidden === 0}
          onClick={() => setShowAll(!showAll)}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground"
        >
          {hidden > 0 ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          {hidden > 0 ? `Show ${hidden} earlier step${hidden === 1 ? "" : "s"}` : `Show only the last ${MAX_OPEN_STEPS} steps`}
        </button>
      )}
      {items.slice(hidden).map((item) => "call" in item
        ? <ToolGroup key={item.call.id} call={item.call} result={item.result} searchQuery={searchQuery} />
        : <MessageItem key={item.id} msg={item} searchQuery={searchQuery} />)}
    </div>
  );
}

export function MessageList({ messages, searchQuery, searchType, streaming, scrollKey, onAskResponse, promptHotkeysPaused = false }: Props) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);

  // Grouping memoized: it ran per render — during streaming that is every
  // text delta over the whole (large) history (Qodo UX: slow UI).
  const grouped = useMemo(() => {
    const q = searchQuery?.toLowerCase();
    const filtered = messages.filter((msg) => {
      if (searchType && searchType !== "all" && msg.role !== searchType) return false;
      const searchableText = getSearchableMessageText(msg);
      const compactText = formatCompactCustomSearchText(msg.meta?.compactCustom);
      if (
        q &&
        !searchableText.toLowerCase().includes(q) &&
        !compactText.toLowerCase().includes(q) &&
        !msg.meta?.partialOutput?.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    // Group tool-call + tool-result by correlation ID (callId in meta)
    const resultByCallId = new Map<string, ChatMessage>();
    for (const msg of filtered) {
      if (msg.className === "tool-result" && msg.meta?.callId) {
        resultByCallId.set(msg.meta.callId, msg);
      }
    }
    const usedResults = new Set<string>();
    const out: Item[] = [];
    for (const msg of filtered) {
      if (msg.className === "tool-call" && msg.meta?.callId) {
        const result = resultByCallId.get(msg.meta.callId);
        if (result) {
          out.push({ call: msg, result });
          usedResults.add(result.id);
          continue;
        }
      }
      // Skip results that were already grouped with their call
      if (msg.className === "tool-result" && msg.meta?.callId && usedResults.has(msg.id)) continue;
      out.push(msg);
    }
    return out;
  }, [messages, searchQuery, searchType]);

  // Thinking and tool calls between two messages are the steps of one turn.
  const blocks = useMemo(() => {
    const out: Array<Item | Item[]> = [];
    for (const item of grouped) {
      if (!isStep(item)) { out.push(item); continue; }
      const last = out[out.length - 1];
      if (Array.isArray(last)) last.push(item);
      else out.push([item]);
    }
    return out;
  }, [grouped]);

  const prompts = useMemo(() => {
    const out: RailPrompt[] = [];
    for (const item of blocks) {
      if (Array.isArray(item) || "call" in item) continue;
      const last = out[out.length - 1];
      if (item.role === "user") out.push({ id: item.id, title: trimMessageDisplayText(item.text).split("\n")[0].slice(0, 200), reply: "" });
      else if (item.role === "assistant" && last && !last.reply) last.reply = trimMessageDisplayText(item.text).slice(0, 300);
    }
    return out;
  }, [blocks]);

  const [locallyAnsweredIds, setLocallyAnsweredIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setLocallyAnsweredIds(new Set());
  }, [scrollKey]);

  useEffect(() => {
    setLocallyAnsweredIds((prev) => {
      if (prev.size === 0) return prev;
      const activeAskIds = new Set(
        messages.filter((m) => m.className?.startsWith("ask|")).map((m) => m.id),
      );
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (activeAskIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [messages]);

  const handleLocalAskAnswer = useCallback((msgId: string) => {
    setLocallyAnsweredIds((prev) => {
      if (prev.has(msgId)) return prev;
      const next = new Set(prev);
      next.add(msgId);
      return next;
    });
  }, []);

  // Only the newest unanswered prompt in the unfiltered transcript owns global 1-9
  // hotkeys, and only when that same prompt is a currently visible select card.
  const activeAskHotkeyId = useMemo(() => {
    const visibleIds = new Set<string>();
    for (const item of grouped) {
      if (!("call" in item)) visibleIds.add((item as ChatMessage).id);
    }
    return findActiveSelectHotkeyId(messages, visibleIds, locallyAnsweredIds, promptHotkeysPaused);
  }, [messages, grouped, locallyAnsweredIds, promptHotkeysPaused]);

  const syncAutoScroll = useCallback(() => {
    const el = viewportRef.current;
    if (el) setAutoScroll(el.scrollTop + el.clientHeight >= el.scrollHeight - 50);
  }, []);
  const jumpFrameRef = useRef(0);
  const stopJump = () => cancelAnimationFrame(jumpFrameRef.current);
  const jumpToPrompt = useCallback((id: string) => {
    const target = [...(viewportRef.current?.querySelectorAll<HTMLElement>("[data-prompt-id]") ?? [])].find((el) => el.dataset.promptId === id);
    if (!target) return;
    log.debug("jump to prompt", { id });
    target.scrollIntoView({ block: "start" });
    // Rows outside the view have an estimated height until they are drawn, some frames later: hold the place until then.
    const until = performance.now() + 300;
    const hold = () => {
      target.scrollIntoView({ block: "start" });
      if (performance.now() < until) jumpFrameRef.current = requestAnimationFrame(hold);
    };
    stopJump();
    jumpFrameRef.current = requestAnimationFrame(hold);
    // Now, not at the scroll event: new text before it would pull the chat back to the end.
    syncAutoScroll();
  }, [syncAutoScroll]);

  const [replaying, setReplaying] = useState(false);
  const autoScrollRef = useRef(true);
  useEffect(() => { autoScrollRef.current = autoScroll; }, [autoScroll]);
  const scrollFrameRef = useRef<number | null>(null);
  const replayingRef = useRef(false);
  useEffect(() => { replayingRef.current = replaying; }, [replaying]);

  useEffect(() => {
    if (autoScroll && !replaying) {
      // rAF-throttled direct scrollTop write, deduplicated: multiple deltas
      // before a frame share ONE callback, and the callback re-checks
      // autoScroll so a user scrolling up mid-frame is never yanked back to
      // the bottom (Qodo R3).
      if (scrollFrameRef.current !== null) return;
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = null;
        if (autoScrollRef.current && !replayingRef.current && viewportRef.current) {
          viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
        }
      });
    }
  }, [messages, autoScroll, replaying]);

  // On session switch: show spinner overlay while messages replay invisibly,
  // then scroll to bottom and reveal the messages.
  useLayoutEffect(() => {
    const replayStart = performance.now();
    setAutoScroll(true);
    setReplaying(true);
    const container = viewportRef.current;
    if (container) container.style.visibility = "hidden";
    let revealed = false;
    const reveal = (reason: string) => {
      if (revealed) return;
      revealed = true;
      clearTimeout(fallback);
      if (container) {
        // ONE jump, then one more after a frame: images/code blocks can settle
        // late and change scrollHeight after the first write.
        container.scrollTop = container.scrollHeight;
        requestAnimationFrame(() => {
          if (!container) return;
          container.scrollTop = container.scrollHeight;
          container.style.visibility = "";
        });
      }
      setReplaying(false);
      log.debug("replay revealed", { ms: Math.round(performance.now() - replayStart), reason });
    };
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    // No scrollTop write per mutation: on a large transcript that forced a
    // layout on every appended event and was the visible crawl. Only the settle
    // timer restarts; the single jump happens at reveal.
    const observer = container ? new MutationObserver(() => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => reveal("settled"), 200);
    }) : null;
    if (observer && container) {
      observer.observe(container, { childList: true, subtree: true });
    }
    // Safety net for a session with nothing to replay. It is CANCELLED as soon
    // as the replay settles — previously this fired at 1.5s even mid-replay,
    // which revealed the list while the backlog was still streaming in, so the
    // user watched the rest of the history scroll past.
    const fallback = setTimeout(() => reveal("fallback"), 1500);
    return () => { observer?.disconnect(); clearTimeout(settleTimer); clearTimeout(fallback); };
  }, [scrollKey]);

  return (
    // The user scrolls or clicks: a jump must not pull the chat back.
    <div className="flex-1 relative min-h-0" onWheelCapture={stopJump} onTouchMoveCapture={stopJump} onPointerDownCapture={stopJump} onKeyDownCapture={stopJump}>
      {replaying && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-background">
          <div className="flex flex-col items-center gap-2 text-muted-foreground">
            <div className="flex gap-1">
              <span className="w-2 h-2 bg-ring rounded-full animate-bounce" style={{ animationDelay: "0ms" }} />
              <span className="w-2 h-2 bg-ring rounded-full animate-bounce" style={{ animationDelay: "150ms" }} />
              <span className="w-2 h-2 bg-ring rounded-full animate-bounce" style={{ animationDelay: "300ms" }} />
            </div>
            <span className="text-xs">Loading session...</span>
          </div>
        </div>
      )}
      {!replaying && <PromptRail prompts={prompts} viewportRef={viewportRef} onJump={jumpToPrompt} />}
      <div
        className="h-full overflow-y-auto overflow-x-hidden"
        ref={viewportRef}
      onScroll={syncAutoScroll}
    >
      <div className="w-full space-y-4 px-4 py-5 md:pl-9">
        {blocks.map((item) => {
          if (Array.isArray(item)) {
            const first = item[0];
            return <Steps key={"call" in first ? first.call.id : first.id} items={item} searchQuery={searchQuery} />;
          }
          const msg = item as ChatMessage;
          return (
            <MessageItem
              key={msg.id}
              msg={msg}
              searchQuery={searchQuery}
              onAskResponse={onAskResponse}
              onLocalAskAnswer={handleLocalAskAnswer}
              hotkeyEnabled={msg.id === activeAskHotkeyId}
            />
          );
        })}
        {streaming && (
          <div className="flex items-center gap-2 py-2 text-muted-foreground text-xs">
            <div className="flex gap-1">
              <span className="w-1.5 h-1.5 bg-ring rounded-full animate-bounce" style={{ animationDelay: "0ms" }} />
              <span className="w-1.5 h-1.5 bg-ring rounded-full animate-bounce" style={{ animationDelay: "150ms" }} />
              <span className="w-1.5 h-1.5 bg-ring rounded-full animate-bounce" style={{ animationDelay: "300ms" }} />
            </div>
            AI is working...
          </div>
        )}
        <div ref={bottomRef} />
      </div>
      </div>
    </div>
  );
}

export function CopyOutputButton({
  text,
  compact = false,
  label = "Copy output",
}: {
  text: string;
  compact?: boolean;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      log.debug("copied section content", { label, chars: text.length });
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch (err) {
      log.warn("failed to copy section content", { label, error: String(err) });
    }
  };

  return (
    <button
      type="button"
      className={cn(
        "inline-flex items-center gap-1 rounded text-[11px] font-medium transition-colors cursor-pointer shrink-0",
        compact
          ? "px-1.5 py-1 text-muted-foreground hover:text-foreground hover:bg-accent/60"
          : "px-1.5 py-0.5 bg-background/80 border border-border/70 text-muted-foreground hover:text-foreground hover:bg-accent/60 absolute top-1.5 right-1.5",
        copied && "text-green-500 hover:text-green-500",
      )}
      onClick={handleCopy}
      title={label}
      aria-label={label}
    >
      {copied ? <Check className="h-3 w-3 shrink-0" /> : <Copy className="h-3 w-3 shrink-0" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

export function AskPromptCard({
  msg,
  onAskResponse,
  onLocalAskAnswer,
  hotkeyEnabled = true,
  framed = true,
}: {
  msg: ChatMessage;
  onAskResponse?: (id: string, value: string) => void;
  onLocalAskAnswer?: (msgId: string) => void;
  hotkeyEnabled?: boolean;
  /** Off when the card already stands inside another card. */
  framed?: boolean;
}) {
  const className = msg.className || "";
  const isAnswered = className.startsWith("ask-answered|");
  const parts = className.split("|");
  const askId = parts[1];
  const method = parts[2] || "select";
  const options = useMemo(
    () => (isAnswered ? [] : parts.slice(3).join("|").split("|||").filter(Boolean)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [className, isAnswered],
  );
  const [answered, setAnswered] = useState(isAnswered);
  const [selectedOpt, setSelectedOpt] = useState("");
  const cardRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isDone = answered || isAnswered;

  const submitOption = useCallback((opt: string) => {
    setAnswered(true);
    setSelectedOpt(opt);
    onLocalAskAnswer?.(msg.id);
    log.debug("prompt option selected", { askId, method });
    if (method === "confirm") {
      onAskResponse?.(askId, opt === "Yes" ? "__confirmed__" : "__denied__");
    } else {
      onAskResponse?.(askId, opt);
    }
  }, [askId, method, msg.id, onAskResponse, onLocalAskAnswer]);

  const submitCustomAnswer = useCallback(() => {
    const raw = textareaRef.current?.value ?? "";
    if (!raw.trim()) return;
    setAnswered(true);
    setSelectedOpt(raw);
    onLocalAskAnswer?.(msg.id);
    log.debug("prompt custom answer submitted", { askId, lines: raw.split("\n").length });
    onAskResponse?.(askId, raw);
  }, [askId, msg.id, onAskResponse, onLocalAskAnswer]);

  // Global 1-9 hotkeys apply only to select prompts; confirm prompts handle
  // 1/2 only when focus is explicitly inside the card container.
  useEffect(() => {
    if (isDone || !hotkeyEnabled || method !== "select" || options.length === 0) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target, typeof document !== "undefined" ? document.activeElement : null)) {
        return;
      }
      const idx = resolvePromptOptionIndex(e, options.length);
      if (idx === null) return;
      e.preventDefault();
      submitOption(options[idx]);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isDone, hotkeyEnabled, method, options, submitOption]);

  const handleConfirmCardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isDone || method !== "confirm" || options.length === 0) return;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    if (!cardRef.current?.contains(activeEl as Node | null)) return;
    if (isEditableTarget(e.target, activeEl)) return;
    const idx = resolvePromptOptionIndex(
      {
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        repeat: e.repeat,
        defaultPrevented: e.defaultPrevented,
      },
      options.length,
    );
    if (idx === null) return;
    e.preventDefault();
    submitOption(options[idx]);
  };

  const answerForm = (
    <form
      className="flex flex-col sm:flex-row items-stretch sm:items-end gap-2 mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        submitCustomAnswer();
      }}
    >
      <textarea
        ref={textareaRef}
        name="answer"
        rows={method === "input" ? 2 : 1}
        onKeyDown={(e) => {
          if (
            shouldSubmitMultilineAnswer({
              key: e.key,
              shiftKey: e.shiftKey,
              isComposing: Boolean(e.nativeEvent?.isComposing || e.keyCode === 229),
              keyCode: e.keyCode,
            })
          ) {
            e.preventDefault();
            submitCustomAnswer();
          }
        }}
        placeholder={`${method === "input" ? "Type your answer..." : "Or type your own answer..."} (Enter to send, Shift+Enter for new line)`}
        className="flex-1 min-w-0 px-2.5 py-1.5 text-sm rounded-md bg-background border border-border outline-none focus:border-ring resize-y max-h-40 max-md:text-base"
        aria-label="Your answer"
        autoFocus={framed && method === "input"}
      />
      <button
        type="submit"
        className="px-3 py-1.5 text-sm rounded-md bg-accent/50 hover:bg-accent transition-colors shrink-0 cursor-pointer"
      >
        Submit
      </button>
    </form>
  );

  return (
    <div className={cn("min-w-0", framed && "rounded-xl border bg-card p-3.5", framed && (isDone ? "border-border" : "border-amber-500/50"))}>
      <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
        <CircleHelp className={cn("size-4 shrink-0", !isDone && "text-amber-600 dark:text-amber-400")} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">action required{msg.timestamp ? ` · ${formatClock(msg.timestamp)}` : ""}</span>
        <CopyOutputButton text={msg.text} compact label="Copy prompt" />
      </div>
      <div
        ref={cardRef}
        tabIndex={method === "confirm" && !isDone ? -1 : undefined}
        onKeyDown={method === "confirm" ? handleConfirmCardKeyDown : undefined}
        className="text-sm whitespace-pre-wrap break-words outline-none"
      >
        <div className="mb-3 font-medium">{msg.text}</div>
        {isDone ? (
          <div className="text-xs text-muted-foreground whitespace-pre-wrap break-words">✓ {selectedOpt ? `Answered: ${selectedOpt}` : "Answered or closed outside this page"}</div>
        ) : method === "input" ? (
          answerForm
        ) : (
          <div className={cn("flex gap-1.5", framed ? "flex-col" : "flex-wrap")}>
            {options.map((opt, idx) => (
              <button
                key={opt}
                type="button"
                className="inline-flex items-center gap-2.5 px-3 py-2 text-sm rounded-lg bg-secondary/70 hover:bg-accent focus-visible:bg-accent transition-colors cursor-pointer max-w-full"
                onClick={() => submitOption(opt)}
              >
                {idx < 9 && (
                  <kbd
                    className="inline-flex items-center justify-center min-w-[1.125rem] h-[1.125rem] px-1 text-[10px] font-mono rounded bg-background/70 border border-border/70 text-muted-foreground shrink-0"
                    aria-hidden="true"
                  >
                    {idx + 1}
                  </kbd>
                )}
                <span className="break-words text-left">{opt}</span>
              </button>
            ))}
          </div>
        )}
        {!isDone && method === "select" && msg.meta?.freeText && answerForm}
      </div>
    </div>
  );
}

// Memoized: during streaming every text delta updates ONE message — without
// memo the whole (potentially 1000+ item) list re-rendered per delta.
export const MessageItem = memo(function MessageItem({
  msg,
  searchQuery,
  onAskResponse,
  onLocalAskAnswer,
  hotkeyEnabled = true,
}: {
  msg: ChatMessage;
  searchQuery?: string;
  onAskResponse?: (id: string, value: string) => void;
  onLocalAskAnswer?: (msgId: string) => void;
  hotkeyEnabled?: boolean;
}) {
  // Inline ask_user with clickable options
  if (msg.className?.startsWith("ask|") || msg.className?.startsWith("ask-answered|")) {
    return <AskPromptCard msg={msg} onAskResponse={onAskResponse} onLocalAskAnswer={onLocalAskAnswer} hotkeyEnabled={hotkeyEnabled} />;
  }

  if (msg.meta?.compactCustom) {
    return <CompactCustomMessage msg={msg} compact={msg.meta.compactCustom} searchQuery={searchQuery} />;
  }

  if (msg.role !== "user" && msg.role !== "assistant") {
    return <CollapsibleMessage msg={msg} searchQuery={searchQuery} />;
  }

  const displayText = trimMessageDisplayText(msg.text);
  const isUser = msg.role === "user";

  return (
    <div data-prompt-id={isUser ? msg.id : undefined} className="min-w-0 scroll-mt-4" style={{ contentVisibility: "auto", containIntrinsicSize: "auto 90px" }}>
      <div className={cn(
        "text-sm leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0",
        isUser && "ml-auto w-fit max-w-[85%] rounded-2xl bg-secondary px-4 py-2.5",
      )}>
        <MessageText text={displayText} render={(part) => <HighlightText text={part} query={searchQuery} />} />
        {msg.className === "streaming" && <span aria-hidden="true" className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-ring align-text-bottom" />}
      </div>
      <div className={cn("mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground", isUser && "justify-end")}>
        <span className="sr-only">{msg.role}</span>
        {msg.timestamp && <span>{formatClock(msg.timestamp)}</span>}
        <CopyOutputButton text={displayText} compact label="Copy message" />
      </div>
    </div>
  );
});

export const ToolGroup = memo(function ToolGroup({ call, result, searchQuery }: { call: ChatMessage; result: ChatMessage; searchQuery?: string }) {
  const [open, setOpen] = useState(false);
  const matchesSearch = searchQuery && (
    call.text.toLowerCase().includes(searchQuery.toLowerCase()) ||
    result.text.toLowerCase().includes(searchQuery.toLowerCase())
  );
  const isExpanded = open || !!matchesSearch;
  const isError = result.text.startsWith("✗");
  const borderColor = isError ? "border-red-500" : "border-green-600";
  const cv = { contentVisibility: "auto" as const, containIntrinsicSize: "auto 40px" };

  const meta = result.meta;
  const statusIcon = isError ? "✗" : "✓";
  const statusColor = isError ? "text-red-500" : "text-green-500";
  const callSummary = formatToolCallSummary(call.text, 120);
  const copyableOutput = stripToolResultPrefix(result.text);

  // Build stats string from meta
  let statsStr = "";
  if (meta) {
    const parts: string[] = [];
    if (meta.turns) parts.push(`${meta.turns} turn${meta.turns > 1 ? "s" : ""}`);
    if (meta.input) parts.push(`↑${fk(meta.input)}`);
    if (meta.output) parts.push(`↓${fk(meta.output)}`);
    if (meta.cacheRead) parts.push(`R${fk(meta.cacheRead)}`);
    if (meta.contextTokens) parts.push(`ctx:${fk(meta.contextTokens)}`);
    if (meta.cost) parts.push(`$${meta.cost.toFixed(4)}`);
    if (meta.model) parts.push(meta.model);
    if (meta.startTs && meta.endTs) parts.push(formatDuration(meta.endTs - meta.startTs));
    statsStr = parts.join(" ");
  }

  return (
    <Collapsible open={isExpanded} onOpenChange={setOpen} style={cv}>
      <div className="flex items-center gap-1.5 min-w-0">
        <CollapsibleTrigger className={cn(
          "flex items-center gap-2 rounded-md px-1.5 py-1 text-[13px] cursor-pointer select-none hover:bg-accent/50 flex-1 min-w-0 text-left",
        )}>
          {isExpanded ? <ChevronDown className="h-3 w-3 flex-shrink-0" /> : <ChevronRight className="h-3 w-3 flex-shrink-0" />}
          {call.timestamp && <span className="text-[11px] tabular-nums text-muted-foreground flex-shrink-0">{formatClock(call.timestamp)}</span>}
          <RoleIcon role={call.role} />
          <span className="flex-shrink-0 font-medium">{call.role}</span>
          <span className={cn("flex-shrink-0", statusColor)}>{statusIcon}</span>
          {!isExpanded && statsStr && (
            <span className="text-muted-foreground order-2 max-w-[50%] truncate text-[11px] tabular-nums">
              {statsStr}
            </span>
          )}
          {!isExpanded && callSummary && (
            <span className="text-muted-foreground order-1 flex-1 truncate font-mono text-xs">{callSummary}</span>
          )}
        </CollapsibleTrigger>
        {!isExpanded && <CopyOutputButton text={copyableOutput} compact label="Copy output" />}
      </div>
      <CollapsibleContent>
        <div className={cn(
          "mt-1 rounded-md bg-card p-2.5 font-mono text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-l-2 min-w-0",
          "border-orange-500",
        )}>
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="text-[11px] text-muted-foreground">call</span>
            <CopyOutputButton text={call.text} compact label="Copy call" />
          </div>
          {call.text
            ? <HighlightText text={call.text} query={searchQuery} />
            : <span className="text-muted-foreground italic">(no arguments)</span>}
        </div>
        <div className={cn(
          "mt-1 rounded-md bg-card p-2.5 font-mono text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-l-2 min-w-0",
          borderColor,
        )}>
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="text-[11px] text-muted-foreground">result</span>
            <CopyOutputButton text={copyableOutput} compact label="Copy output" />
          </div>
          <HighlightText text={result.text} query={searchQuery} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
});

const compactToneStyles: Record<CompactCustomSummary["tone"], { icon: string; border: string; summary: string }> = {
  success: { icon: "text-green-500", border: "border-green-600", summary: "text-muted-foreground" },
  error: { icon: "text-red-500", border: "border-red-500", summary: "text-red-400" },
  accent: { icon: "text-ring", border: "border-ring", summary: "text-muted-foreground" },
  warning: { icon: "text-yellow-500", border: "border-yellow-500", summary: "text-muted-foreground" },
  muted: { icon: "text-muted-foreground", border: "border-border", summary: "text-muted-foreground" },
};

export function CompactCustomMessage({
  msg,
  compact,
  searchQuery,
}: {
  msg: ChatMessage;
  compact: CompactCustomSummary;
  searchQuery?: string;
}) {
  const [open, setOpen] = useState(false);
  const q = searchQuery?.toLowerCase();
  const matchesSearch = Boolean(
    q && (
      msg.text.toLowerCase().includes(q) ||
      formatCompactCustomSearchText(compact).toLowerCase().includes(q)
    ),
  );
  const isExpanded = open || matchesSearch;
  const toneStyle = compactToneStyles[compact.tone];
  const cv = { contentVisibility: "auto" as const, containIntrinsicSize: "auto 32px" };

  return (
    <Collapsible
      open={isExpanded}
      onOpenChange={setOpen}
      style={cv}
      data-testid="compact-custom-message"
      data-custom-type={compact.customType}
      data-expanded={isExpanded ? "true" : "false"}
    >
      <div className="flex items-center gap-1.5 min-w-0 py-0.5">
        <CollapsibleTrigger
          className="flex items-center gap-1.5 text-xs cursor-pointer select-none hover:opacity-80 flex-1 min-w-0 overflow-hidden whitespace-nowrap text-left"
          data-testid="compact-custom-trigger"
        >
          {isExpanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
          )}
          {msg.timestamp && (
            <span className="text-[10px] text-muted-foreground shrink-0">{formatClock(msg.timestamp)}</span>
          )}
          <span className={cn("shrink-0 font-semibold", toneStyle.icon)}>{compact.icon}</span>
          <span className={cn(compact.summary ? "shrink-0 max-w-[45%] truncate" : "truncate min-w-0", "font-semibold text-foreground")}>
            <HighlightText text={compact.label} query={searchQuery} />
          </span>
          {compact.metaText && (
            <span className="shrink-0 text-muted-foreground">
              <HighlightText text={compact.metaText} query={searchQuery} />
            </span>
          )}
          {compact.badge && (
            <span className="shrink-0 text-yellow-500 font-medium">
              <HighlightText text={compact.badge} query={searchQuery} />
            </span>
          )}
          {compact.summary && (
            <span className={cn("truncate min-w-0", toneStyle.summary)}>
              {compact.separator ?? " — "}
              <HighlightText text={compact.summary} query={searchQuery} />
            </span>
          )}
        </CollapsibleTrigger>
        <CopyOutputButton text={msg.text} compact label="Copy message" />
      </div>
      <CollapsibleContent>
        <div
          className={cn(
            "mt-1 rounded-md bg-card p-2.5 font-mono text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-l-2 min-w-0",
            toneStyle.border,
          )}
          data-testid="compact-custom-body"
        >
          {msg.text
            ? <HighlightText text={msg.text} query={searchQuery} />
            : <span className="text-muted-foreground italic">(empty)</span>}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function CollapsibleMessage({ msg, searchQuery }: { msg: ChatMessage; searchQuery?: string }) {
  const [open, setOpen] = useState(false);
  const matchesSearch = searchQuery && (
    msg.text.toLowerCase().includes(searchQuery.toLowerCase()) ||
    Boolean(msg.meta?.partialOutput?.toLowerCase().includes(searchQuery.toLowerCase()))
  );
  const isExpanded = open || !!matchesSearch;
  const isResult = msg.className === "tool-result";
  const isCall = msg.className === "tool-call";
  const isError = isResult && msg.text.startsWith("✗");
  const borderColor = msg.role === "thinking" ? "border-purple-500" : isResult ? (isError ? "border-red-500" : "border-green-600") : "border-orange-500";
  // content-visibility: the browser skips layout/paint for offscreen items —
  // with 1000+ history messages this is the difference between janky and
  // instant scrolling.
  const cv = { contentVisibility: "auto" as const, containIntrinsicSize: "auto 40px" };

  const summary = formatToolCallSummary(msg.text, 100);
  const copyableOutput = isResult ? stripToolResultPrefix(msg.text) : msg.text;
  const copyLabel = isResult ? "Copy output" : isCall ? "Copy call" : "Copy content";
  const partialOutput = isCall ? msg.meta?.partialOutput : undefined;

  return (
    <Collapsible open={isExpanded} onOpenChange={setOpen} style={cv}>
      <div className="flex items-center gap-1.5 min-w-0">
        <CollapsibleTrigger className={cn(
          "flex items-center gap-2 rounded-md px-1.5 py-1 text-[13px] cursor-pointer select-none hover:bg-accent/50 flex-1 min-w-0 text-left",
        )}>
          {isExpanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          {msg.timestamp && <span className="text-[11px] tabular-nums text-muted-foreground shrink-0">{formatClock(msg.timestamp)}</span>}
          <RoleIcon role={msg.role} />
          <span className="shrink-0 font-medium">{msg.role}</span>
          {!isExpanded && msg.meta?.startTs && msg.meta?.endTs && (
            <span className="text-muted-foreground order-2 text-[11px] tabular-nums flex-shrink-0">
              {formatDuration(msg.meta.endTs - msg.meta.startTs)}
            </span>
          )}
          {!isExpanded && summary && <span className="text-muted-foreground order-1 flex-1 truncate font-mono text-xs">{summary}</span>}
        </CollapsibleTrigger>
        <CopyOutputButton text={copyableOutput} compact label={copyLabel} />
      </div>
      <CollapsibleContent>
        <div className={cn(
          "mt-1 rounded-md bg-card p-2.5 font-mono text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-l-2 min-w-0",
          borderColor,
          msg.role === "thinking" && "font-sans text-[13px] text-muted-foreground",
                  )}>
          {msg.text
            ? <HighlightText text={msg.text} query={searchQuery} />
            : <span className="text-muted-foreground italic">(empty)</span>}
        </div>
        {partialOutput && (
          <div className="mt-1 rounded-md bg-card p-2.5 font-mono text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-l-2 border-ring min-w-0">
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-[11px] text-muted-foreground">progress</span>
              <CopyOutputButton text={partialOutput} compact label="Copy output" />
            </div>
            <HighlightText text={partialOutput} query={searchQuery} />
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function HighlightText({ text, query }: { text: string; query?: string }) {
  if (!query) return <>{text}</>;
  const regex = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");
  const parts = text.split(regex);
  return (
    <>
      {parts.map((part, i) =>
        regex.test(part) ? (
          <mark key={i} className="bg-yellow-500/30 text-inherit rounded-sm px-0.5">{part}</mark>
        ) : (
          <span key={i}>{part}</span>
        )
      )}
    </>
  );
}
