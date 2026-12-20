/**
 * `coms_describe` — the drilldown data, requested from the peer over `pi-ws-server` RPC (#1083).
 *
 * The requester asks; the peer answers from its own memory. There is no fallback: no reply means
 * `unknown`, never a filesystem scan of another process's tasks/crons.
 *
 * The reply is untrusted peer input, so every entry is shape-checked before it can reach a
 * renderer: an invalid element is dropped (and logged), never passed through.
 */
import { createLogger } from "../shared/logger.js";
import { publishedWsHubClient } from "../shared/session-bridge.js";
import type { WsHubClient } from "../shared/ws-hub-client.js";
import { extractWsHubSessionId, isWsHubEndpoint } from "./coms-registry-core.js";
import type {
  DescribeAgent,
  DescribeCron,
  DescribeFailure,
  DescribeTask,
  PeerWorkloadDetail,
  WorkloadTruncation,
} from "./coms-workload.js";

const log = createLogger("coms-workload");

export const DESCRIBE_TIMEOUT_MS = 2_000;
/** A reply line larger than this is not a workload report — refuse it rather than grow the buffer. */
export const DESCRIBE_MAX_REPLY_BYTES = 1024 * 1024;
/** Per-section cap: a peer cannot flood the detail pane with thousands of rows. */
export const DESCRIBE_MAX_ENTRIES = 50;

export interface DescribeReply {
  type: "describe_reply";
  msg_id: string;
  detail: PeerWorkloadDetail | null;
}

/** An answered peer (`ok`, possibly with nothing active) versus a failed drilldown. */
export type DescribeResult =
  | { ok: true; detail: PeerWorkloadDetail; truncated: WorkloadTruncation }
  | { ok: false; reason: DescribeFailure; code?: string };

/**
 * Classify a peer's `nack`. Only "I do not know this request" means the peer cannot report;
 * anything else (a rejected envelope, an internal failure) is an error, and it is reported as a
 * local code — the peer's own text is never echoed into the pane or the log.
 */
export function classifyNack(error: unknown): { ok: false; reason: DescribeFailure; code?: string } {
  const text = typeof error === "string" ? error.toLowerCase() : "";
  if (/unknown (type|request)|unsupported|not supported/.test(text)) return { ok: false, reason: "not-reported" };
  const code = /malformed|envelope/.test(text)
    ? "malformed-envelope"
    : /internal/.test(text)
      ? "internal-error"
      : /hops/.test(text)
        ? "hops-exceeded"
        : "peer-error";
  log.debug("describe_nack", { code });
  return { ok: false, reason: "peer-error", code };
}

/** Ask one peer for its active workload over `pi-ws-server` (`coms.describe`). */
export async function requestDescribe(
  endpoint: string,
  opts: { timeoutMs?: number; msgId?: string; wsHubClient?: WsHubClient | null } = {},
): Promise<DescribeResult> {
  const timeoutMs = opts.timeoutMs ?? DESCRIBE_TIMEOUT_MS;
  const msgId = opts.msgId ?? `describe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  if (!endpoint) {
    log.debug("describe_unknown", { peer: "", reason: "not-reported" });
    return { ok: false, reason: "not-reported" };
  }
  if (!isWsHubEndpoint(endpoint)) {
    log.debug("describe_unknown", { peer: endpoint, reason: "unreachable" });
    return { ok: false, reason: "unreachable" };
  }
  const targetSessionId = extractWsHubSessionId(endpoint);
  if (!targetSessionId) {
    log.debug("describe_unknown", { peer: endpoint, reason: "unreachable" });
    return { ok: false, reason: "unreachable" };
  }
  const client = opts.wsHubClient ?? publishedWsHubClient();
  if (!client || !client.isConnected()) {
    log.debug("describe_unknown", { peer: endpoint, reason: "unreachable" });
    return { ok: false, reason: "unreachable" };
  }
  log.debug("describe_request", { peer: endpoint, timeoutMs });
  let reply: any;
  try {
    reply = await client.rpc(
      "coms",
      "describe",
      {
        type: "describe",
        msg_id: msgId,
        sender_session: client.getSessionId() ?? "",
        sender_endpoint: "",
        hops: 0,
        timestamp: new Date().toISOString(),
        targetSessionId,
      },
      { targetSessionId, timeoutMs },
    );
  } catch (err: any) {
    const code = typeof err?.code === "string" ? err.code : "";
    const msg = err instanceof Error ? err.message : String(err);
    if (code === "timeout" || /timeout/i.test(msg)) {
      log.debug("describe_unknown", { peer: endpoint, reason: "timeout" });
      return { ok: false, reason: "timeout" };
    }
    if (code === "peer_offline" || code === "not_connected" || code === "hub_closed") {
      log.debug("describe_unknown", { peer: endpoint, reason: "unreachable" });
      return { ok: false, reason: "unreachable" };
    }
    return classifyNack(msg);
  }

  let serializedBytes = 0;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(reply ?? null), "utf-8");
  } catch {
    log.debug("describe_reply_invalid", { section: "reply", field: "json" });
    return { ok: false, reason: "malformed" };
  }
  if (serializedBytes > DESCRIBE_MAX_REPLY_BYTES) {
    log.debug("describe_reply_invalid", { section: "reply", field: "size" });
    return { ok: false, reason: "oversize" };
  }
  if (reply?.type === "nack") {
    return classifyNack(reply.error);
  }
  if (reply?.type !== "describe_reply") {
    log.debug("describe_reply_invalid", { section: "reply", field: "type" });
    return { ok: false, reason: "malformed" };
  }
  if (reply.detail === null) {
    log.debug("describe_unknown", { peer: endpoint, reason: "not-reported" });
    return { ok: false, reason: "not-reported" };
  }
  if (!reply.detail || typeof reply.detail !== "object" || Array.isArray(reply.detail)) {
    log.debug("describe_reply_invalid", { section: "reply", field: "detail" });
    return { ok: false, reason: "malformed" };
  }
  const { detail, malformed, truncated } = validateDetail(reply.detail);
  if (malformed) {
    log.debug("describe_unknown", { peer: endpoint, reason: "malformed" });
    return { ok: false, reason: "malformed" };
  }
  log.debug("describe_finished", {
    peer: endpoint,
    reason: "ok",
    agents: detail.agents.length,
    tasks: detail.tasks.length,
    crons: detail.crons.length,
  });
  return { ok: true, detail, truncated };
}

/**
 * Shape-check an untrusted payload: malformed entries are dropped, and a section that arrived
 * non-empty but yielded no valid entry marks the whole reply malformed (the caller renders
 * `unknown`, so missing rows are never mistaken for an idle peer).
 */
export function validateDetail(raw: any): {
  detail: PeerWorkloadDetail;
  malformed: boolean;
  truncated: WorkloadTruncation;
} {
  const agents = readSection<DescribeAgent>("agents", raw?.agents, (entry) =>
    hasStrings(entry, ["id", "state", "elapsed"])
      ? {
          id: entry.id,
          name: typeof entry.name === "string" ? entry.name : "",
          state: entry.state,
          elapsed: entry.elapsed,
          purpose: typeof entry.purpose === "string" ? entry.purpose : "",
        }
      : null,
  );
  const tasks = readSection<DescribeTask>("tasks", raw?.tasks, (entry) =>
    hasStrings(entry, ["id", "status", "subject"])
      ? {
          id: entry.id,
          status: entry.status,
          subject: entry.subject,
          blockedBy: Array.isArray(entry.blockedBy) ? entry.blockedBy.filter((id: unknown) => typeof id === "string") : [],
          ...(typeof entry.owner === "string" ? { owner: entry.owner } : {}),
          ...(typeof entry.description === "string" ? { description: entry.description } : {}),
          ...(typeof entry.assignee === "string" ? { assignee: entry.assignee } : {}),
        }
      : null,
  );
  const crons = readSection<DescribeCron>("crons", raw?.crons, (entry) =>
    hasStrings(entry, ["id", "schedule", "next", "description"])
      ? { id: entry.id, schedule: entry.schedule, next: entry.next, description: entry.description }
      : null,
  );
  // A section of the wrong type, or one that arrived non-empty but yielded no usable entry,
  // makes the reply untrustworthy — the caller renders `unknown` rather than a partial guess.
  const malformed = [agents, tasks, crons].some(
    (section) => section.invalidType || (section.received > 0 && section.items.length === 0),
  );
  return {
    detail: { agents: agents.items, tasks: tasks.items, crons: crons.items },
    // A reply that names none of the three sections is not a workload report at all.
    malformed: malformed || !["agents", "tasks", "crons"].some((key) => key in raw),
    truncated: { agents: agents.truncated, tasks: tasks.truncated, crons: crons.truncated },
  };
}

function readSection<T>(
  section: string,
  value: unknown,
  pick: (entry: any) => T | null,
): { items: T[]; received: number; invalidType: boolean; truncated: number } {
  if (value === undefined) return { items: [], received: 0, invalidType: false, truncated: 0 };
  if (!Array.isArray(value)) {
    log.debug("describe_reply_invalid", { section, field: "type" });
    return { items: [], received: 0, invalidType: true, truncated: 0 };
  }
  const items: T[] = [];
  for (const entry of value.slice(0, DESCRIBE_MAX_ENTRIES)) {
    const item = entry && typeof entry === "object" ? pick(entry) : null;
    if (item) items.push(item);
    else log.debug("describe_entry_invalid", { section, field: "entry" });
  }
  if (value.length > DESCRIBE_MAX_ENTRIES) {
    log.debug("describe_entries_truncated", { section, kept: items.length, received: value.length });
  }
  return {
    items,
    received: Math.min(value.length, DESCRIBE_MAX_ENTRIES),
    invalidType: false,
    truncated: Math.max(0, value.length - DESCRIBE_MAX_ENTRIES),
  };
}

function hasStrings(entry: any, fields: readonly string[]): boolean {
  return fields.every((field) => typeof entry[field] === "string");
}
