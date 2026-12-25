/**
 * Queue recovery contracts shared by the P2P queue tools and optional RPC hosts.
 * Recovery is intentionally two-step: callers must retain a previewId from inspect
 * and pass it to a destructive operation. Message text never belongs in a preview.
 */
import { createLogger } from "../shared/logger.js";

const log = createLogger("coms");
export type QueueRecoveryOutcome = "supported" | "unavailable" | "malformed" | "partial" | "failure" | "success" | "invalid_preview" | "stale_preview" | "indeterminate";
export type QueueDeliveryState = "queued" | "processing" | "pending_reply" | "timed_out";

export interface QueueRecoveryItem {
  id: string;
  sender: string;
  target: string;
  /** `null` when the queue source does not expose an enqueue timestamp. */
  queuedAt: string | null;
  position: number;
  deliveryState: QueueDeliveryState;
}

export interface QueuePreviewItem extends QueueRecoveryItem {
  /** `null` when `queuedAt` is unknown. */
  ageMs: number | null;
}

export interface QueueRecoveryPreview {
  outcome: "supported" | "unavailable" | "malformed";
  provider: "local" | "rpc";
  previewId: string;
  items: QueuePreviewItem[];
  reason?: string;
}

/** Body-free audit record returned when a host may have cleared before returning malformed data. */
export interface QueueRecoveryAttempt {
  snapshot: string;
  items: QueueRecoveryItem[];
}

export interface QueueRecoveryResult {
  outcome: Exclude<QueueRecoveryOutcome, "supported">;
  cleared: QueueRecoveryItem[];
  untouched: QueueRecoveryItem[];
  attempted?: QueueRecoveryAttempt;
  reason?: string;
}

export function clearLocalQueue(items: QueueRecoveryItem[], ids: readonly string[]): QueueRecoveryResult {
  const selected = new Set(ids);
  const cleared = items.filter(item => selected.has(item.id));
  const untouched = items.filter(item => !selected.has(item.id));
  const outcome = cleared.length === ids.length ? "success" : "partial";
  log.debug("recovery_local_classified", { requested: ids.length, cleared: cleared.length, outcome });
  return {
    outcome,
    cleared,
    untouched,
    ...(outcome === "success" ? {} : { reason: "Some previewed queue items no longer exist" }),
  };
}

export function buildQueuePreview(provider: "local" | "rpc", items: QueueRecoveryItem[], now = Date.now(), previewId = `queue-preview-${now}`): QueueRecoveryPreview {
  log.debug("recovery_preview_built", { provider, count: items.length });
  return {
    outcome: "supported",
    provider,
    previewId,
    items: items.map(item => ({ ...item, ageMs: item.queuedAt === null ? null : Math.max(0, now - Date.parse(item.queuedAt)) })),
  };
}
