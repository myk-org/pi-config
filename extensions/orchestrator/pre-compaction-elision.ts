/**
 * Mechanical pre-compaction elision of old bulky tool results (issue #1421).
 *
 * Deterministic, zero-LLM-cost elision integrated into BOTH:
 * 1. `turn_end` boundary drafts (`context_edit` entries) — commits elisions into Pi's
 *    canonical session projection BEFORE Pi's automatic compaction checks
 *    (`_compactBeforeNextAssistantResponse` and `_checkCompaction`), so Pi recalculates
 *    projected context tokens from the reduced messages and avoids expensive LLM compaction.
 * 2. `context` hook — safety-net transform for pre-existing un-edited transcripts or
 *    non-boundary callers, remaining a zero-mutation no-op on ordinary turns below
 *    `pre_compaction_elision_threshold_pct` so prompt caches stay intact.
 *
 * Conservative invariants:
 * - Protects complete recent user turns (`pre_compaction_elision_keep_turns`), so
 *   multi-step assistant/tool exchanges inside the current user request are never elided.
 * - Only elides `toolResult` text blocks outside the protected window and at least
 *   `pre_compaction_elision_min_chars` characters long.
 * - Never touches user messages, assistant prose, thinking/reasoning blocks, images,
 *   small tool results, or message ordering / toolCall-toolResult pairing.
 * - Always backs every elided payload with a durable spill file (reusing a verified
 *   in-process spill record created by `session-spill.ts` for that session/block, never
 *   trusting forged paths embedded in tool output or details) — skips elision if spill
 *   persistence fails.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { createLogger, type Logger } from "../shared/logger.js";
import { getSetting } from "./project-settings.js";
import {
  countLines,
  lookupTrustedSpill,
  resolveSessionSpillDir,
  writeSessionSpill,
  type VerifiedSpillReference,
} from "./session-spill.js";

const defaultLog = createLogger("orchestrator");

const ELIDED_PREFIX = "[toolResult elided:";
const CHARS_PER_TOKEN = 4;
const ESTIMATED_TOKENS_PER_IMAGE = 1000;
const DEFAULT_KEPT_TOOL_RESULT_IMAGES = 4;
const IMAGE_PRUNE_BATCH_SLACK_MIN = 2;
const IMAGE_PRUNE_BATCH_SLACK_MAX = 4;

/** High-water context usage percentage that triggers emergency keepTurns tightening (#1762). */
export const EMERGENCY_ELISION_THRESHOLD_PCT = 90;
/** Tightened protected user-turn window under emergency (>= 90%) context pressure. */
export const EMERGENCY_KEEP_TURNS = 1;
/** Maximum recent assistant steps kept intact inside a single long user turn under emergency pressure. */
export const EMERGENCY_KEEP_RECENT_ASSISTANT_TURNS = 2;

/**
 * Smallest share of the current context a trimming pass must free (#2090). Rewriting an old
 * message re-sends everything after it at the uncached price, so small passes cost more than
 * they save. Ignored under emergency pressure, where headroom matters more than cost.
 */
export const MIN_ELISION_GAIN_FRACTION = 0.1;
/** Approximate placeholder length, used to estimate the gain before writing spill files. */
const PLACEHOLDER_ESTIMATE_CHARS = 250;

/** Compute bounded discrete batch slack (`min(4, max(2, keptImages))`) for prompt-cache stability. */
export function resolveImagePruneBatchSlack(keptImages: number): number {
  return Math.min(IMAGE_PRUNE_BATCH_SLACK_MAX, Math.max(IMAGE_PRUNE_BATCH_SLACK_MIN, Math.floor(keptImages)));
}

export const PRUNED_IMAGE_PLACEHOLDER =
  "An earlier image was removed from context. Take a new screenshot or read the file again if you need it.";

export interface PruneToolResultImagesOptions {
  /** Number of most recent tool-result image blocks to keep (default 4; 0 disables pruning). */
  keptImages?: number;
  /**
   * Optional batch slack for prompt-cache stability: when > 0, new pruning waits until
   * live unpruned tool-result images reach `keptImages + batchSlack`, then prunes in a
   * discrete batch back down to `keptImages`.
   */
  batchSlack?: number;
  /**
   * Optional per-session set of already-pruned image block keys (`toolCallId:blockIndex`)
   * replayed bit-for-bit on subsequent turns so the cached prefix only shifts on batch steps.
   */
  prunedBlocks?: Set<string>;
}

export interface PruneToolResultImagesResult {
  messages: AgentMessage[];
  changed: boolean;
  prunedCount: number;
  newlyPruned: number;
  replayedPruned: number;
  totalImages: number;
  keptCount: number;
}

export interface ElisionOptions {
  sessionKey?: string;
  keepTurns: number;
  /** Optional pre-computed protected window start index (overrides `findProtectedTurnStartIndex`). */
  protectedStartIndex?: number;
  minChars: number;
  spillDir: string;
  elidedBlocks: Map<string, string>;
  allowNewElisions: boolean;
  /** Skip new elisions unless they free at least this share of the context (default 0). */
  minGainFraction?: number;
  /** Context size reported by Pi, when known. */
  contextTokens?: number;
  log?: Logger;
}

export interface ElisionResult {
  messages: AgentMessage[];
  changed: boolean;
  modifiedIndices: number[];
  newlyElided: number;
  replayedElided: number;
  charsReclaimed: number;
}

export interface RegisterPreCompactionElisionOptions {
  log?: Logger;
}

function isToolResultMessage(msg: AgentMessage | undefined): msg is ToolResultMessage {
  return Boolean(msg && typeof msg === "object" && (msg as any).role === "toolResult");
}

function isUserTurnStartMessage(msg: AgentMessage | undefined): boolean {
  if (!msg || typeof msg !== "object") return false;
  switch ((msg as any).role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    default:
      return false;
  }
}

function isAlreadyElidedText(text: string): boolean {
  return text.startsWith(ELIDED_PREFIX);
}

function makeBlockKey(msg: ToolResultMessage, msgIndex: number, blockIndex: number): string {
  const id = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : `idx-${msgIndex}`;
  return `${id}:${blockIndex}`;
}

/**
 * Find the starting index of the protected recent-turn window by walking backwards
 * across user-turn boundaries (matching Pi's `isTurnStartMessage`). Everything at
 * index >= return value is protected, including every assistant/tool exchange inside
 * those recent user turns.
 */
export function findProtectedTurnStartIndex(messages: readonly AgentMessage[], keepTurns: number): number {
  if (keepTurns <= 0) return messages.length;
  let userTurns = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isUserTurnStartMessage(messages[i])) {
      userTurns++;
      if (userTurns >= keepTurns) return i;
    }
  }
  return 0;
}

export interface EffectiveProtectionWindow {
  protectedStartIndex: number;
  effectiveKeepTurns: number;
  emergencyTightened: boolean;
}

/**
 * Resolve the effective protected window start index, engaging emergency high-water
 * tightening when `usagePct >= EMERGENCY_ELISION_THRESHOLD_PCT` (90%):
 * - Tightens `effectiveKeepTurns` down to `min(keepTurns, EMERGENCY_KEEP_TURNS)` (1 user turn).
 * - Within a single massive active user turn with many tool-calling steps, protects only
 *   the last `EMERGENCY_KEEP_RECENT_ASSISTANT_TURNS` (2) assistant steps so long multi-turn
 *   runs cannot snowball past 100% before `agent_settled` fires.
 */
export function resolveEffectiveProtectedStartIndex(
  messages: readonly AgentMessage[],
  keepTurns: number,
  usagePct: number | null,
): EffectiveProtectionWindow {
  if (usagePct === null || !Number.isFinite(usagePct) || usagePct < EMERGENCY_ELISION_THRESHOLD_PCT) {
    return {
      protectedStartIndex: findProtectedTurnStartIndex(messages, keepTurns),
      effectiveKeepTurns: keepTurns,
      emergencyTightened: false,
    };
  }

  const effectiveKeepTurns = Math.min(keepTurns, EMERGENCY_KEEP_TURNS);
  const userProtectedStart = findProtectedTurnStartIndex(messages, effectiveKeepTurns);

  let assistantSteps = 0;
  let assistantProtectedStart = userProtectedStart;
  for (let i = messages.length - 1; i >= userProtectedStart; i--) {
    const msg = messages[i] as any;
    if (msg && typeof msg === "object" && msg.role === "assistant") {
      assistantSteps++;
      if (assistantSteps >= EMERGENCY_KEEP_RECENT_ASSISTANT_TURNS) {
        assistantProtectedStart = i;
        break;
      }
    }
  }

  return {
    protectedStartIndex: Math.max(userProtectedStart, assistantProtectedStart),
    effectiveKeepTurns,
    emergencyTightened: true,
  };
}

/**
 * Rough token estimator for fallback when `ctx.getContextUsage()` returns `tokens: null`.
 * Accounts for already-elided placeholders so fallback estimates reflect the elided transcript.
 */
export function estimateMessagesTokens(
  messages: readonly AgentMessage[],
  elidedBlocks?: ReadonlyMap<string, string>,
): number {
  let chars = 0;
  let imageCount = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as any;
    if (!msg || typeof msg !== "object") continue;

    if (typeof msg.content === "string") {
      chars += msg.content.length;
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    const isTr = msg.role === "toolResult";
    for (let j = 0; j < msg.content.length; j++) {
      const block = msg.content[j];
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        if (isTr && elidedBlocks) {
          const cached = elidedBlocks.get(makeBlockKey(msg, i, j));
          if (cached !== undefined) {
            chars += cached.length;
            continue;
          }
        }
        chars += block.text.length;
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        chars += block.thinking.length;
      } else if (block.type === "toolCall") {
        chars += (block.name?.length ?? 0) + (block.arguments ? JSON.stringify(block.arguments).length : 0);
      } else if (block.type === "image") {
        imageCount++;
      }
    }
  }

  return Math.ceil(chars / CHARS_PER_TOKEN) + imageCount * ESTIMATED_TOKENS_PER_IMAGE;
}

/**
 * Reuse an existing spill file ONLY when it is verified in our authoritative session
 * spill registry (matching session, toolCallId, blockIndex, preview SHA-256, and
 * non-symlink path containment inside `spillDir`). Forged markers in tool output or
 * tool-controlled details are never trusted.
 */
function findVerifiedReusableSpill(
  sessionKey: string,
  msg: ToolResultMessage,
  blockIndex: number,
  text: string,
  spillDir: string,
): VerifiedSpillReference | null {
  return lookupTrustedSpill(sessionKey, msg.toolCallId, blockIndex, text, spillDir);
}

function formatElidedPlaceholder(
  toolName: string,
  originalChars: number,
  originalLines: number,
  spillPath: string,
): string {
  return `[toolResult elided: tool=${toolName} (${originalChars} chars, ${originalLines} lines) — full output saved to: ${spillPath} — use read(path, offset, limit) if needed]`;
}

/** Estimated share of the current context that eliding every eligible block would free. */
function estimateGainFraction(
  messages: readonly AgentMessage[],
  protectedStartIndex: number,
  opts: Pick<ElisionOptions, "elidedBlocks" | "minChars" | "contextTokens">,
): number {
  let chars = 0;
  for (let i = 0; i < Math.min(protectedStartIndex, messages.length); i++) {
    const msg = messages[i];
    if (!isToolResultMessage(msg) || !Array.isArray(msg.content)) continue;
    for (let j = 0; j < msg.content.length; j++) {
      const block = msg.content[j];
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      if (block.text.length < opts.minChars || isAlreadyElidedText(block.text)) continue;
      if (opts.elidedBlocks.has(makeBlockKey(msg, i, j))) continue;
      chars += Math.max(0, block.text.length - PLACEHOLDER_ESTIMATE_CHARS);
    }
  }
  if (chars === 0) return 0;
  // Pi's own count also covers the system prompt, tools and images, which the estimate misses.
  const contextTokens = Math.max(1, opts.contextTokens ?? 0, estimateMessagesTokens(messages, opts.elidedBlocks));
  return chars / CHARS_PER_TOKEN / contextTokens;
}

/**
 * Pure-ish mechanical elision pass over a message list.
 * Never mutates the input array or its elements in place; preserves all non-toolResult
 * messages, images, recent user turns, and toolCall/toolResult pairing invariants.
 */
export function elideStaleToolResults(
  messages: readonly AgentMessage[],
  opts: ElisionOptions,
): ElisionResult {
  const log = opts.log ?? defaultLog;
  const sessionKey = opts.sessionKey ?? "__default__";
  const protectedStartIndex = opts.protectedStartIndex ?? findProtectedTurnStartIndex(messages, opts.keepTurns);

  let allowNewElisions = opts.allowNewElisions;
  const minGain = opts.minGainFraction ?? 0;
  if (allowNewElisions && minGain > 0) {
    const gain = estimateGainFraction(messages, protectedStartIndex, opts);
    if (gain < minGain) {
      allowNewElisions = false;
      if (gain > 0) log.debug("pre_compaction_elision_gain_too_small", { gain, minGain });
    }
  }

  let changed = false;
  let newlyElided = 0;
  let replayedElided = 0;
  let charsReclaimed = 0;
  const modifiedIndices: number[] = [];

  const nextMessages: AgentMessage[] = new Array(messages.length);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isToolResultMessage(msg) || !Array.isArray(msg.content) || msg.content.length === 0) {
      nextMessages[i] = msg;
      continue;
    }

    let msgChanged = false;
    let nextContent: (TextContent | ImageContent)[] | null = null;

    for (let j = 0; j < msg.content.length; j++) {
      const block = msg.content[j];
      if (!block || block.type !== "text" || typeof block.text !== "string") continue;

      const key = makeBlockKey(msg, i, j);
      const cachedPlaceholder = opts.elidedBlocks.get(key);
      if (cachedPlaceholder !== undefined) {
        if (block.text !== cachedPlaceholder) {
          if (!nextContent) nextContent = msg.content.slice();
          nextContent[j] = { type: "text", text: cachedPlaceholder };
          msgChanged = true;
          replayedElided++;
        }
        continue;
      }

      if (
        !allowNewElisions ||
        i >= protectedStartIndex ||
        block.text.length < opts.minChars ||
        isAlreadyElidedText(block.text)
      ) {
        continue;
      }

      const verifiedSpill = findVerifiedReusableSpill(sessionKey, msg, j, block.text, opts.spillDir);
      let spillPath: string;
      let originalChars = block.text.length;
      let originalLines = countLines(block.text);

      if (verifiedSpill) {
        spillPath = verifiedSpill.path;
        originalChars = verifiedSpill.originalChars;
        originalLines = verifiedSpill.originalLines;
      } else {
        try {
          const written = writeSessionSpill(block.text, opts.spillDir);
          spillPath = written.path;
          originalChars = written.chars;
          originalLines = written.lines;
        } catch (err) {
          log.warn("pre_compaction_elision_spill_failed", {
            tool: msg.toolName,
            toolCallId: msg.toolCallId,
            error: err instanceof Error ? err.message : String(err),
          });
          // Never drop data when spill persistence fails.
          continue;
        }
      }

      const placeholder = formatElidedPlaceholder(
        msg.toolName || "unknown",
        originalChars,
        originalLines,
        spillPath,
      );
      if (placeholder.length >= block.text.length) continue;

      opts.elidedBlocks.set(key, placeholder);
      if (!nextContent) nextContent = msg.content.slice();
      nextContent[j] = { type: "text", text: placeholder };
      msgChanged = true;
      newlyElided++;
      charsReclaimed += block.text.length - placeholder.length;
    }

    if (msgChanged && nextContent) {
      nextMessages[i] = { ...msg, content: nextContent };
      modifiedIndices.push(i);
      changed = true;
    } else {
      nextMessages[i] = msg;
    }
  }

  return {
    messages: changed ? nextMessages : (messages as AgentMessage[]),
    changed,
    modifiedIndices,
    newlyElided,
    replayedElided,
    charsReclaimed,
  };
}

/**
 * Keep the most recent `keptImages` image blocks across `toolResult` messages and
 * replace older tool-result image blocks with a short text placeholder.
 *
 * When `batchSlack > 0` (and optional `prunedBlocks` set) is supplied, previously pruned
 * blocks replay bit-for-bit while new pruning waits until live images reach
 * `keptImages + batchSlack` before pruning back to `keptImages` in one discrete step
 * so prompt-cache prefixes stay intact between batch boundaries.
 *
 * Pure and copy-on-write: never mutates the input array or message objects, preserves
 * user-attached images untouched, and disables pruning when `keptImages <= 0`.
 */
export function pruneOldToolResultImages(
  messages: readonly AgentMessage[],
  options: PruneToolResultImagesOptions = {},
): PruneToolResultImagesResult {
  const rawKept = options.keptImages ?? DEFAULT_KEPT_TOOL_RESULT_IMAGES;
  const keptImages = Number.isFinite(rawKept) ? Math.floor(rawKept) : DEFAULT_KEPT_TOOL_RESULT_IMAGES;
  const rawSlack = options.batchSlack ?? 0;
  const batchSlack = Number.isFinite(rawSlack) && rawSlack > 0 ? Math.floor(rawSlack) : 0;
  const prunedBlocks = options.prunedBlocks;

  let totalImages = 0;
  let liveImages = 0;
  let existingReplays = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isToolResultMessage(msg) || !Array.isArray(msg.content)) continue;
    for (let j = 0; j < msg.content.length; j++) {
      const block = msg.content[j];
      if (block && typeof block === "object" && block.type === "image") {
        totalImages++;
        if (prunedBlocks?.has(makeBlockKey(msg, i, j))) {
          existingReplays++;
        } else {
          liveImages++;
        }
      }
    }
  }

  if (keptImages <= 0) {
    return {
      messages: messages as AgentMessage[],
      changed: false,
      prunedCount: 0,
      newlyPruned: 0,
      replayedPruned: 0,
      totalImages,
      keptCount: totalImages,
    };
  }

  const shouldPruneNew =
    batchSlack > 0 ? liveImages >= keptImages + batchSlack : liveImages > keptImages;
  const newToPrune = shouldPruneNew ? liveImages - keptImages : 0;

  if (newToPrune === 0 && existingReplays === 0) {
    return {
      messages: messages as AgentMessage[],
      changed: false,
      prunedCount: 0,
      newlyPruned: 0,
      replayedPruned: 0,
      totalImages,
      keptCount: totalImages,
    };
  }

  let newlyPruned = 0;
  let replayedPruned = 0;
  const nextMessages: AgentMessage[] = new Array(messages.length);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isToolResultMessage(msg) || !Array.isArray(msg.content) || msg.content.length === 0) {
      nextMessages[i] = msg;
      continue;
    }

    let nextContent: (TextContent | ImageContent)[] | null = null;
    for (let j = 0; j < msg.content.length; j++) {
      const block = msg.content[j];
      if (!block || typeof block !== "object" || block.type !== "image") continue;
      const key = makeBlockKey(msg, i, j);
      if (prunedBlocks?.has(key)) {
        if (!nextContent) nextContent = msg.content.slice();
        nextContent[j] = { type: "text", text: PRUNED_IMAGE_PLACEHOLDER };
        replayedPruned++;
      } else if (newlyPruned < newToPrune) {
        if (!nextContent) nextContent = msg.content.slice();
        nextContent[j] = { type: "text", text: PRUNED_IMAGE_PLACEHOLDER };
        prunedBlocks?.add(key);
        newlyPruned++;
      }
    }

    nextMessages[i] = nextContent ? { ...msg, content: nextContent } : msg;
  }

  const prunedCount = newlyPruned + replayedPruned;
  return {
    messages: nextMessages,
    changed: prunedCount > 0,
    prunedCount,
    newlyPruned,
    replayedPruned,
    totalImages,
    keptCount: totalImages - prunedCount,
  };
}

function resolveContextUsagePercent(
  messages: readonly AgentMessage[],
  ctx: any,
  elidedBlocks: ReadonlyMap<string, string>,
): number | null {
  const usage = ctx?.getContextUsage?.();
  const contextWindow =
    typeof usage?.contextWindow === "number" && usage.contextWindow > 0
      ? usage.contextWindow
      : typeof ctx?.model?.contextWindow === "number" && ctx.model.contextWindow > 0
        ? ctx.model.contextWindow
        : 0;

  if (typeof usage?.percent === "number" && Number.isFinite(usage.percent)) {
    return usage.percent;
  }
  if (typeof usage?.tokens === "number" && Number.isFinite(usage.tokens) && contextWindow > 0) {
    return (usage.tokens / contextWindow) * 100;
  }
  if (contextWindow > 0) {
    const estimatedTokens = estimateMessagesTokens(messages, elidedBlocks);
    return (estimatedTokens / contextWindow) * 100;
  }
  return null;
}

function reportedContextTokens(ctx: any): number | undefined {
  const tokens = ctx?.getContextUsage?.()?.tokens;
  return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
}

/** Register mechanical pre-compaction elision (`turn_end` `context_edit` + `context` fallback). */
export function registerPreCompactionElision(
  pi: ExtensionAPI,
  options: RegisterPreCompactionElisionOptions = {},
): void {
  const log = options.log ?? defaultLog;
  const elidedBySession = new Map<string, Map<string, string>>();
  const prunedImagesBySession = new Map<string, { keptImages: number; prunedBlocks: Set<string> }>();

  const sessionKey = (ctx: any): string =>
    ctx?.sessionManager?.getSessionId?.() || "__default__";

  const getElidedBlocks = (key: string): Map<string, string> => {
    let map = elidedBySession.get(key);
    if (!map) {
      map = new Map<string, string>();
      elidedBySession.set(key, map);
    }
    return map;
  };

  const getPrunedImages = (key: string, keptImages: number): Set<string> => {
    const existing = prunedImagesBySession.get(key);
    if (existing && existing.keptImages === keptImages) {
      return existing.prunedBlocks;
    }
    const fresh = new Set<string>();
    prunedImagesBySession.set(key, { keptImages, prunedBlocks: fresh });
    return fresh;
  };

  /**
   * With a lower compaction threshold, LLM compaction usually runs before trimming can help. Equal
   * values are fine: trimming runs on every turn, compaction only once the agent has settled.
   */
  const warnOnThresholdOrder = (reason: string | undefined, ctx: ExtensionContext): void => {
    const cwd = ctx?.cwd || process.cwd();
    const autoCompactPct = getSetting(cwd, "auto_compact_threshold_pct");
    const elisionPct = getSetting(cwd, "pre_compaction_elision_threshold_pct");
    if (!getSetting(cwd, "pre_compaction_elision") || autoCompactPct <= 0 || elisionPct <= autoCompactPct) return;
    log.warn("pre_compaction_elision_threshold_order", { elisionPct, autoCompactPct });
    if (reason !== "startup" || !ctx?.hasUI) return;
    try {
      ctx.ui.notify(
        `Old tool output is trimmed at ${elisionPct}% context usage, but compaction already runs at ${autoCompactPct}%. Set pre_compaction_elision_threshold_pct no higher than auto_compact_threshold_pct.`,
        "warning",
      );
    } catch (err) {
      log.warn("pre_compaction_elision_threshold_notify_failed", { error: String(err) });
    }
  };

  pi.on("session_start", (_event, ctx) => {
    const key = sessionKey(ctx);
    elidedBySession.set(key, new Map<string, string>());
    prunedImagesBySession.delete(key);
    log.debug("pre_compaction_elision_session_reset", { sessionKey: key });
    warnOnThresholdOrder(_event?.reason, ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    const key = sessionKey(ctx);
    elidedBySession.set(key, new Map<string, string>());
    prunedImagesBySession.delete(key);
    log.debug("pre_compaction_elision_cleared_after_compact", { sessionKey: key });
  });

  pi.on("session_shutdown", (_event, ctx) => {
    const key = sessionKey(ctx);
    elidedBySession.delete(key);
    prunedImagesBySession.delete(key);
  });

  // Primary pre-compaction integration: runs at turn_end BEFORE Pi's automatic
  // compaction checks (_compactBeforeNextAssistantResponse and _checkCompaction).
  // Emitting `context_edit` drafts updates the canonical session projection so Pi
  // recalculates projected tokens from the elided messages and avoids LLM compaction.
  pi.on("turn_end", (event, ctx) => {
    const cwd = ctx?.cwd || process.cwd();
    if (!getSetting(cwd, "pre_compaction_elision")) return undefined;

    const projectedEntries = event?.context?.contextEntries;
    if (!Array.isArray(projectedEntries) || projectedEntries.length === 0) return undefined;

    const messages: AgentMessage[] = [];
    const entryIds: (string | null)[] = [];
    for (const proj of projectedEntries) {
      if (!proj || !Array.isArray(proj.messages)) continue;
      const src = proj.sourceEntry;
      const editableId =
        src && src.type === "message" && typeof src.id === "string" && src.id ? src.id : null;
      for (const msg of proj.messages) {
        if (!msg || (msg as any).role === "system") continue;
        messages.push(msg);
        entryIds.push(editableId);
      }
    }
    if (messages.length === 0) return undefined;

    const key = sessionKey(ctx);
    const elidedBlocks = getElidedBlocks(key);
    const thresholdPct = getSetting(cwd, "pre_compaction_elision_threshold_pct");
    const usagePct = resolveContextUsagePercent(messages, ctx, elidedBlocks);
    const crossedThreshold = usagePct !== null && usagePct >= thresholdPct;
    // Blocks the `context` hook already elided live only in memory: commit them even below the
    // threshold, or a reload would bring the full text back and miss the prompt cache.
    if (!crossedThreshold && elidedBlocks.size === 0) return undefined;

    const keepTurns = getSetting(cwd, "pre_compaction_elision_keep_turns");
    const minChars = getSetting(cwd, "pre_compaction_elision_min_chars");
    const protection = resolveEffectiveProtectedStartIndex(
      messages,
      keepTurns,
      crossedThreshold ? usagePct : null,
    );
    const spillLoc = resolveSessionSpillDir({
      sessionFile: ctx?.sessionManager?.getSessionFile?.(),
      sessionId: ctx?.sessionManager?.getSessionId?.(),
      cwd,
    });

    const result = elideStaleToolResults(messages, {
      sessionKey: key,
      keepTurns: protection.effectiveKeepTurns,
      protectedStartIndex: protection.protectedStartIndex,
      minChars,
      spillDir: spillLoc.dir,
      elidedBlocks,
      allowNewElisions: crossedThreshold,
      minGainFraction: protection.emergencyTightened ? 0 : MIN_ELISION_GAIN_FRACTION,
      contextTokens: reportedContextTokens(ctx),
      log,
    });

    if (!result.changed || result.modifiedIndices.length === 0) return undefined;

    const existingEntries: SessionBoundaryDraft[] = Array.isArray(event.entries) ? event.entries : [];
    const drafts: SessionBoundaryDraft[] = [];
    for (const idx of result.modifiedIndices) {
      const targetId = entryIds[idx];
      const updated = result.messages[idx];
      if (!targetId || !updated || !isToolResultMessage(updated)) continue;
      drafts.push({
        type: "context_edit",
        targetId,
        replacement: { content: updated.content },
      });
    }
    if (drafts.length === 0) return undefined;

    log.info("pre_compaction_elision_turn_end_committed", {
      usagePct: usagePct !== null ? Math.round(usagePct * 10) / 10 : null,
      thresholdPct,
      effectiveKeepTurns: protection.effectiveKeepTurns,
      emergencyTightened: protection.emergencyTightened,
      edits: drafts.length,
      newlyElided: result.newlyElided,
      charsReclaimed: result.charsReclaimed,
    });

    return { entries: [...existingEntries, ...drafts] };
  });

  // Complementary request-time guard for pre-existing un-edited transcripts or
  // non-boundary hosts, plus non-destructive pruning of old tool-result images (#1577).
  // Never mutates history on ordinary turns below threshold with <= session_kept_images.
  pi.on("context", (event, ctx) => {
    const messages = event?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;

    const cwd = ctx?.cwd || process.cwd();
    let current: AgentMessage[] = messages;
    let modified = false;

    if (getSetting(cwd, "pre_compaction_elision")) {
      const key = sessionKey(ctx);
      const elidedBlocks = getElidedBlocks(key);
      const thresholdPct = getSetting(cwd, "pre_compaction_elision_threshold_pct");
      const usagePct = resolveContextUsagePercent(current, ctx, elidedBlocks);
      const crossedThreshold = usagePct !== null && usagePct >= thresholdPct;

      // Zero mutation on ordinary turns below the high-water threshold (keeps prompt cache intact).
      if (crossedThreshold || elidedBlocks.size > 0) {
        const keepTurns = getSetting(cwd, "pre_compaction_elision_keep_turns");
        const minChars = getSetting(cwd, "pre_compaction_elision_min_chars");
        const protection = resolveEffectiveProtectedStartIndex(
          current,
          keepTurns,
          crossedThreshold ? usagePct : null,
        );
        const spillLoc = resolveSessionSpillDir({
          sessionFile: ctx?.sessionManager?.getSessionFile?.(),
          sessionId: ctx?.sessionManager?.getSessionId?.(),
          cwd,
        });

        const result = elideStaleToolResults(current, {
          sessionKey: key,
          keepTurns: protection.effectiveKeepTurns,
          protectedStartIndex: protection.protectedStartIndex,
          minChars,
          spillDir: spillLoc.dir,
          elidedBlocks,
          allowNewElisions: crossedThreshold,
          minGainFraction: protection.emergencyTightened ? 0 : MIN_ELISION_GAIN_FRACTION,
          contextTokens: reportedContextTokens(ctx),
          log,
        });

        if (result.changed) {
          current = result.messages;
          modified = true;
          if (result.newlyElided > 0) {
            log.info("pre_compaction_elision_applied", {
              usagePct: usagePct !== null ? Math.round(usagePct * 10) / 10 : null,
              thresholdPct,
              effectiveKeepTurns: protection.effectiveKeepTurns,
              emergencyTightened: protection.emergencyTightened,
              newlyElided: result.newlyElided,
              replayedElided: result.replayedElided,
              charsReclaimed: result.charsReclaimed,
            });
          } else if (result.replayedElided > 0) {
            log.debug("pre_compaction_elision_replayed", {
              replayedElided: result.replayedElided,
            });
          }
        }
      }
    }

    const keptImages = getSetting(cwd, "session_kept_images");
    const key = sessionKey(ctx);
    if (keptImages <= 0) {
      prunedImagesBySession.delete(key);
    } else {
      const prunedBlocks = getPrunedImages(key, keptImages);
      // Bounded batch hysteresis: wait until live images reach keptImages + batchSlack
      // (batchSlack = min(4, max(2, keptImages)), so up to keptImages + batchSlack - 1
      // images stay live transiently) before pruning back down to keptImages in one step,
      // then replay prior pruned blocks bit-for-bit to preserve prompt-cache prefixes.
      const batchSlack = resolveImagePruneBatchSlack(keptImages);
      const pruned = pruneOldToolResultImages(current, {
        keptImages,
        batchSlack,
        prunedBlocks,
      });
      if (pruned.changed) {
        current = pruned.messages;
        modified = true;
        if (pruned.newlyPruned > 0) {
          log.info("session_old_tool_result_images_pruned", {
            keptImages,
            batchSlack,
            newlyPruned: pruned.newlyPruned,
            replayedPruned: pruned.replayedPruned,
            prunedCount: pruned.prunedCount,
            totalImages: pruned.totalImages,
          });
        } else if (pruned.replayedPruned > 0) {
          log.debug("session_old_tool_result_images_replayed", {
            replayedPruned: pruned.replayedPruned,
          });
        }
      }
    }

    return modified ? { messages: current } : undefined;
  });
}
