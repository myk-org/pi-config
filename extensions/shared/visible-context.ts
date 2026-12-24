/**
 * What the model can still see of context injected earlier.
 *
 * Injectors skip text they already delivered, but that memory is lost on `/reload` and wrong after
 * `/tree`. Each injected message therefore lists what it delivered in `details` (stored in the
 * session, never sent to the model), and injectors rebuild from the messages still in context.
 */
import { createHash } from "node:crypto";

import { createLogger } from "./logger.js";

const log = createLogger("visible-context");

export interface VisibleMessage {
  role?: string;
  customType?: string;
  toolName?: string;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
}

/** Short stable key for delivered text, so `details` stays small. */
export function deliveryKey(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Messages in the model's context, oldest first, after compaction and context edits. */
export function visibleMessages(ctx: any): VisibleMessage[] {
  try {
    const messages = ctx?.sessionManager?.buildSessionProjection?.()?.messages;
    return Array.isArray(messages) ? messages : [];
  } catch (error) {
    // Without the transcript the injector only repeats itself once.
    log.warn("visible_messages_failed", error);
    return [];
  }
}

/** The string list stored under `details[field]` of an injected message. */
export function deliveredKeys(message: VisibleMessage, field: string): string[] {
  const value = (message.details as Record<string, unknown> | undefined)?.[field];
  return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];
}

/** All text of a message. */
export function messageText(message: VisibleMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}
