/**
 * Ledger of extension messages handed to Pi but not yet delivered to the transcript (#2088).
 *
 * `ctx.abort()` in the interactive TUI clears Pi's whole message queue and restores only the
 * user's typed text to the editor, so queued custom messages vanish. When an extension (not the
 * user) aborts a reply, `stream-loop-guard.ts` uses this ledger to re-send what was cleared.
 *
 * Pi loads every extension with its own module copies and its own `pi`, so the ledger lives on
 * `globalThis` and each item remembers the `pi` that sent it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "./logger.js";

const log = createLogger("queued-deliveries");

type Sender = Pick<ExtensionAPI, "sendMessage">;
type SendArgs = Parameters<ExtensionAPI["sendMessage"]>;
export interface QueuedDelivery {
  pi: Sender;
  message: SendArgs[0];
  options: SendArgs[1];
}

export const MAX_TRACKED_DELIVERIES = 64;
const LEDGER = Symbol.for("pi-config.queued-deliveries");

function ledger(): QueuedDelivery[] {
  const store = globalThis as unknown as Record<symbol, QueuedDelivery[] | undefined>;
  return (store[LEDGER] ??= []);
}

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
export function sendTrackedDelivery(pi: Sender, message: SendArgs[0], options: SendArgs[1]): void {
  const items = ledger();
  const item: QueuedDelivery = { pi, message, options };
  // Track first: an idle session may emit `message_start` before sendMessage returns.
  items.push(item);
  if (items.length > MAX_TRACKED_DELIVERIES) {
    items.shift();
    log.warn("queued_deliveries_overflow", { max: MAX_TRACKED_DELIVERIES });
  }
  try {
    return pi.sendMessage(message, options);
  } catch (err) {
    const index = items.indexOf(item);
    if (index !== -1) items.splice(index, 1);
    throw err;
  }
}

/** Forget a delivery once it reached the transcript. */
export function markDeliveryStarted(message: unknown): void {
  const items = ledger();
  const index = items.findIndex((item) => matchesDelivery(item, message));
  if (index !== -1) items.splice(index, 1);
}

/** Snapshot of deliveries still waiting in Pi's queue. */
export function pendingDeliveries(): QueuedDelivery[] {
  return [...ledger()];
}

/** Drop all tracked deliveries (user abort, session switch). */
export function clearDeliveries(reason: string): void {
  const items = ledger();
  if (items.length > 0) log.debug("queued_deliveries_cleared", { reason, count: items.length });
  items.length = 0;
}
