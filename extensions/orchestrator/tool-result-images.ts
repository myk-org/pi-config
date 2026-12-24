/**
 * Limits the old tool-result images that are sent to the model (`session_kept_images`, #1577).
 *
 * Runs in the `context` hook, so the saved session keeps every image. Images are replaced in
 * batches, because every change to an old message makes the provider miss its prompt cache.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { createLogger, type Logger } from "../shared/logger.js";
import { getSetting } from "./project-settings.js";
import { forgetSeenImage } from "./session-spill.js";

const defaultLog = createLogger("orchestrator");

const DEFAULT_KEPT_TOOL_RESULT_IMAGES = 4;
const IMAGE_PRUNE_BATCH_SLACK_MIN = 2;
const IMAGE_PRUNE_BATCH_SLACK_MAX = 4;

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
  /** Called for every image that this call removes for the first time. */
  onPruned?: (image: ImageContent) => void;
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

function isToolResultMessage(msg: AgentMessage | undefined): msg is ToolResultMessage {
  return Boolean(msg && typeof msg === "object" && (msg as any).role === "toolResult");
}

function makeBlockKey(msg: ToolResultMessage, msgIndex: number, blockIndex: number): string {
  const id = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : `idx-${msgIndex}`;
  return `${id}:${blockIndex}`;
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
        options.onPruned?.(block);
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

/** Register the image limit on the `context` hook. */
export function registerToolResultImagePruning(pi: ExtensionAPI, options: { log?: Logger } = {}): void {
  const log = options.log ?? defaultLog;
  const prunedImagesBySession = new Map<string, { keptImages: number; prunedBlocks: Set<string> }>();

  const sessionKey = (ctx: any): string =>
    ctx?.sessionManager?.getSessionId?.() || "__default__";

  const getPrunedImages = (key: string, keptImages: number): Set<string> => {
    const existing = prunedImagesBySession.get(key);
    if (existing && existing.keptImages === keptImages) {
      return existing.prunedBlocks;
    }
    const fresh = new Set<string>();
    prunedImagesBySession.set(key, { keptImages, prunedBlocks: fresh });
    return fresh;
  };

  const forgetSession = (_event: unknown, ctx: any): void => {
    prunedImagesBySession.delete(sessionKey(ctx));
  };
  pi.on("session_start", forgetSession);
  pi.on("session_compact", forgetSession);
  pi.on("session_shutdown", forgetSession);

  pi.on("context", (event, ctx) => {
    const messages = event?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;

    const keptImages = getSetting(ctx?.cwd || process.cwd(), "session_kept_images");
    const key = sessionKey(ctx);
    if (keptImages <= 0) {
      prunedImagesBySession.delete(key);
      return undefined;
    }
    const prunedBlocks = getPrunedImages(key, keptImages);
    // Bounded batch hysteresis: wait until live images reach keptImages + batchSlack
    // (batchSlack = min(4, max(2, keptImages)), so up to keptImages + batchSlack - 1
    // images stay live transiently) before pruning back down to keptImages in one step,
    // then replay prior pruned blocks bit-for-bit to preserve prompt-cache prefixes.
    const batchSlack = resolveImagePruneBatchSlack(keptImages);
    const pruned = pruneOldToolResultImages(messages, {
      keptImages,
      batchSlack,
      prunedBlocks,
      onPruned: (image) => forgetSeenImage(key, image),
    });
    if (!pruned.changed) return undefined;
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
    return { messages: pruned.messages };
  });
}
