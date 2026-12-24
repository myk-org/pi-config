/**
 * Finds out why a request missed the prompt cache (#2093).
 *
 * Every final provider request is reduced to hashes: one per prompt section, one for the tool list
 * and one per message. Content is never kept or logged. When the provider then reports that most
 * of the repeated input was not cached, the first difference from the previous request is the cause.
 */
import { createHash } from "node:crypto";

import { createLogger } from "./logger.js";

const log = createLogger("cache-miss");

/** Smaller prompts are below, or close to, what providers cache at all. */
export const MIN_CACHEABLE_TOKENS = 4_096;
/** The default prompt cache lifetime of Anthropic and OpenAI. */
export const CACHE_IDLE_MS = 5 * 60_000;
const MAX_SESSIONS = 20;
/** Per session, so an offline session can still report its results after reconnecting. */
const MAX_RESULTS = 1_000;

interface MessageHash {
  role: string;
  hash: string;
  /** Holds a tool result that context trimming replaced by a pointer. */
  trimmed: boolean;
}

export interface RequestSnapshot {
  model: string;
  tools: string;
  sections: Map<string, string>;
  messages: MessageHash[];
  at: number;
}

export interface RequestUsage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** `hit`, or the cause of the miss: `tools`, `section:rules`, `message:user`, `idle`, `provider`, … */
export type CacheResult = string;

interface SessionCacheState {
  previous?: RequestSnapshot & { inputTokens: number };
  current?: RequestSnapshot;
  /** History rewrite since the previous request. */
  rewrite?: "compaction" | "branch";
  /** Providers that reported cached tokens; the others cannot miss. */
  cachingProviders: Set<string>;
  /** Results by session entry id, until the usage record is stored. */
  results: Map<string, CacheResult>;
}

const isMarkerBlock = (item: any): boolean =>
  item !== null && typeof item === "object" && "cachePoint" in item && Object.keys(item).length === 1;

/** Drop Bedrock's separate cache marker blocks. */
function withoutMarkerBlocks(value: unknown): unknown {
  return Array.isArray(value) ? value.filter((item) => !isMarkerBlock(item)) : value;
}

/** JSON without cache markers, which move to the newest message without changing the prefix. */
function serialize(value: unknown): string {
  return JSON.stringify(value, (key, item) => (key === "cache_control" ? undefined : withoutMarkerBlocks(item))) ?? "";
}

function digest(value: unknown): string {
  return createHash("sha256").update(serialize(value)).digest("base64url").slice(0, 16);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).join("\n");
  const part = content as { text?: unknown; parts?: unknown } | null | undefined;
  if (typeof part?.text === "string") return part.text;
  return part?.parts === undefined ? "" : textOf(part.parts);
}

/** Pi wraps each prompt section as `<name>\n…\n</name>`; everything else is the preamble. */
function hashSections(system: string): Map<string, string> {
  const sections = new Map<string, string>();
  const rest = system.replace(/^<([a-z][\w-]*)>\n[^]*?\n<\/\1>$/gm, (section, name: string) => {
    sections.set(name, digest([sections.get(name), section]));
    return "";
  });
  return new Map([["preamble", digest(rest.trim())], ...sections]);
}

function hashMessage(message: any): MessageHash {
  let content = withoutMarkerBlocks(message?.content) as any;
  // A cache marker turns plain text into a one-block list.
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text") content = content[0].text;
  const text = serialize({ ...message, content });
  return {
    role: String(message?.role ?? message?.type ?? "unknown").replace(/[^\w-]/g, "").slice(0, 32),
    hash: digest(text),
    trimmed: text.includes("[toolResult elided:"),
  };
}

/** Hash a provider payload: Anthropic, OpenAI (both APIs), Google and Bedrock shapes. */
export function snapshotRequest(payload: unknown, model: string, at: number): RequestSnapshot | null {
  const body = payload as any;
  const list = body?.messages ?? body?.input ?? body?.contents;
  if (!Array.isArray(list)) return null;
  const system = [textOf(body.system ?? body.instructions ?? body.config?.systemInstruction ?? body.systemInstruction)];
  let start = 0;
  while (["system", "developer"].includes(list[start]?.role)) system.push(textOf(list[start++].content));
  return {
    model,
    tools: digest(body.tools ?? body.config?.tools ?? body.toolConfig ?? null),
    sections: hashSections(system.filter(Boolean).join("\n")),
    messages: list.slice(start).map(hashMessage),
    at,
  };
}

/** Name of the first section that was changed, added, removed or moved. */
function changedSection(previous: Array<[string, string]>, next: Array<[string, string]>): string | null {
  const index = Array.from({ length: Math.max(previous.length, next.length) })
    .findIndex((_, i) => previous[i]?.[0] !== next[i]?.[0] || previous[i]?.[1] !== next[i]?.[1]);
  if (index === -1) return null;
  const [before, after] = [previous[index]?.[0], next[index]?.[0]];
  const removed = before !== undefined && !next.some(([name]) => name === before);
  return (removed ? before : after ?? before)!;
}

/** First difference that breaks the cached prefix, or null when `next` only appends to `previous`. */
export function firstDifference(previous: RequestSnapshot, next: RequestSnapshot): string | null {
  if (previous.model !== next.model) return "model";
  if (previous.tools !== next.tools) return "tools";
  const section = changedSection([...previous.sections], [...next.sections]);
  if (section) return `section:${section}`;
  const index = previous.messages.findIndex((message, i) => message.hash !== next.messages[i]?.hash);
  if (index === -1) return null;
  const changed = next.messages[index];
  if (changed?.trimmed && !previous.messages[index]!.trimmed) return "trimming";
  return `message:${(changed ?? previous.messages[index]!).role}`;
}

/** Survives `/reload`, which is one of the events worth measuring. */
const STATE_SYMBOL = Symbol.for("pi-config.cacheMissSessions");

function sessionState(sessionId: string): SessionCacheState {
  const host = globalThis as { [STATE_SYMBOL]?: Map<string, SessionCacheState> };
  const sessions = (host[STATE_SYMBOL] ??= new Map());
  const state = sessions.get(sessionId) ?? { cachingProviders: new Set(), results: new Map() };
  // Re-insert, so the oldest unused session is dropped first.
  sessions.delete(sessionId);
  sessions.set(sessionId, state);
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
  return state;
}

/** Drop all sessions (tests). */
export function clearCacheMissState(): void {
  delete (globalThis as { [STATE_SYMBOL]?: unknown })[STATE_SYMBOL];
}

/** Remember the request that is about to be sent. */
export function recordRequest(sessionId: string, payload: unknown, model: string, now: number = Date.now()): void {
  sessionState(sessionId).current = snapshotRequest(payload, model, now) ?? undefined;
}

/** Keep a result for the usage record of `entryId`; it survives a reload before that is sent. */
export function storeCacheResult(sessionId: string, entryId: string, result: CacheResult): void {
  const { results } = sessionState(sessionId);
  results.set(entryId, result);
  if (results.size > MAX_RESULTS) results.delete(results.keys().next().value!);
}

export function getCacheResult(sessionId: string, entryId: string): CacheResult | undefined {
  return sessionState(sessionId).results.get(entryId);
}

/** Remember that compaction or `/tree` replaced the history since the last request. */
export function noteHistoryRewrite(sessionId: string, rewrite: "compaction" | "branch"): void {
  sessionState(sessionId).rewrite = rewrite;
}

/**
 * Judge the answered request. Returns null when there is nothing to compare: the first request,
 * a failed one, a small prompt, or a provider that reports no cached tokens.
 */
export function finishRequest(sessionId: string, usage: RequestUsage): CacheResult | null {
  const state = sessionState(sessionId);
  const { current, previous, rewrite } = state;
  state.current = undefined;
  const cacheRead = usage.cacheRead ?? 0;
  const inputTokens = (usage.input ?? 0) + cacheRead + (usage.cacheWrite ?? 0);
  if (!current || inputTokens === 0) return null;
  const provider = current.model.split("/", 1)[0]!;
  const cachingSeen = state.cachingProviders.has(provider);
  if (cacheRead + (usage.cacheWrite ?? 0) > 0) state.cachingProviders.add(provider);
  state.previous = { ...current, inputTokens };
  state.rewrite = undefined;
  if (!previous) return null;

  // New input is never cached, so compare only what both requests could share.
  const shared = Math.min(previous.inputTokens, inputTokens);
  if (shared < MIN_CACHEABLE_TOKENS) return null;
  if (cacheRead * 2 >= shared) return "hit";
  if (!cachingSeen) return null;

  const difference = firstDifference(previous, current);
  const idleMs = current.at - previous.at;
  let cause = difference ?? (idleMs >= CACHE_IDLE_MS ? "idle" : "provider");
  if (rewrite && difference?.startsWith("message:")) cause = rewrite;
  const index = current.messages.findIndex((message, i) => message.hash !== previous.messages[i]?.hash);
  log.info("prompt_cache_miss", {
    sessionId,
    cause,
    ...(difference?.startsWith("message:") || difference === "trimming" ? { messageIndex: index } : {}),
    messages: current.messages.length,
    uncachedTokens: inputTokens - cacheRead,
    inputTokens,
    idleSeconds: Math.round(idleMs / 1000),
    model: current.model,
  });
  return cause;
}
