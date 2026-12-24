/**
 * Ledger of async-agent results handed to Pi but not yet delivered to the transcript (#2088).
 *
 * `ctx.abort()` in the interactive TUI clears Pi's whole message queue and restores only the
 * user's typed text to the editor, so queued custom messages vanish. When an extension (not the
 * user) aborts a reply, `stream-loop-guard.ts` uses this ledger to re-send what was cleared.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";

const log = createLogger("orchestrator");

type SendArgs = Parameters<ExtensionAPI["sendMessage"]>;
export interface QueuedDelivery {
  message: SendArgs[0];
  options: SendArgs[1];
}

const MAX_TRACKED = 64;
const ledgers = new WeakMap<object, QueuedDelivery[]>();

/** True when `candidate` is the transcript/queue form of a tracked delivery. */
export function matchesDelivery(item: QueuedDelivery, candidate: unknown): boolean {
  const msg = candidate as { role?: unknown; customType?: unknown; content?: unknown } | null | undefined;
  return (
    msg?.role === "custom" &&
    msg.customType === item.message.customType &&
    msg.content === item.message.content
  );
}

/** Send a message and remember it until Pi emits it into the transcript. */
export function sendTrackedDelivery(
  pi: ExtensionAPI,
  message: SendArgs[0],
  options: SendArgs[1],
): void {
  const items = ledgers.get(pi) ?? [];
  ledgers.set(pi, items);
  const item: QueuedDelivery = { message, options };
  // Track first: an idle session may emit `message_start` before sendMessage returns.
  items.push(item);
  if (items.length > MAX_TRACKED) items.shift();
  try {
    pi.sendMessage(message, options);
  } catch (err) {
    const index = items.indexOf(item);
    if (index !== -1) items.splice(index, 1);
    throw err;
  }
}

/** Forget a delivery once it reached the transcript. */
export function markDeliveryStarted(pi: ExtensionAPI, message: unknown): void {
  const items = ledgers.get(pi);
  if (!items) return;
  const index = items.findIndex((item) => matchesDelivery(item, message));
  if (index !== -1) items.splice(index, 1);
}

/** Snapshot of deliveries still waiting in Pi's queue. */
export function pendingDeliveries(pi: ExtensionAPI): QueuedDelivery[] {
  return [...(ledgers.get(pi) ?? [])];
}

/** Drop all tracked deliveries (user abort, session switch). */
export function clearDeliveries(pi: ExtensionAPI, reason: string): void {
  const count = ledgers.get(pi)?.length ?? 0;
  if (count > 0) log.debug("queued_deliveries_cleared", { reason, count });
  ledgers.delete(pi);
}
